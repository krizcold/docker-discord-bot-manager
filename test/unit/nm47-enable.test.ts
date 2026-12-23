// NM47: Enable keeps the main's server certificate for the same address, uses the kept pair when the database lacks it,
// and says a new one was installed only when the certificate changed. The real Enable and registry run; docker is faked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackLanes } from './lanes';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm47-enable-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (importOriginal) => {
  const lane = (await import('./nm22-lane-fake')).laneChildProcess(await importOriginal<typeof import('child_process')>());
  return (await import('./cert-fake')).diskChildProcess(lane);
});
vi.mock('../../src/instance/fleetJoin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetJoin')>()),
  sendAddresses: async () => ({ state: 'applied' }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { disableFleetReplication as disableInLane, enableFleetReplication as enableInLane, ensureLocalTls, getJoinCode } from '../../src/instance/fleetReplication';
import { decodeJoinCode } from '../../src/config/joinCode';
import { PAIR_READ_SCRIPT, pairFault, type ServerPair } from '../../src/instance/serverCert';
import { disk, fpOf, put, resetDisk, selfSigned } from './cert-fake';
import { lane, resetLane } from './nm22-lane-fake';

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const VOL = 'm-fleet-postgres-data';
const HOST = 'main.invalid';
const replication = { role: 'smdb_join', password: 'Join-Secret-0123456789', hostPort: 15432, publicHost: HOST, certHost: HOST, slotWalKeepMb: 4096 };
const write = (kept?: ServerPair, repl: Record<string, unknown> | undefined = replication): void => {
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { [ID]: {
    id: ID, sanitizedName: 'm', displayName: 'M', titleName: 'M', status: 'running', sourceType: 'git',
    sourceUrl: 'https://example.invalid/fake/super-modular-discord-bot', envVars: { DATA_BACKEND: 'postgres' },
    createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z', fleetLogin: { password: 'Own-Machine-Secret-01' },
    fleetDb: { containerName: 'm-fleet-postgres', user: 'smdb', db: 'smdb', volume: VOL, password: 'Db-Secret,%x', ...(repl ? { replication: repl } : {}) },
    ...(kept ? { fleetServerCert: kept } : {}),
  } } }));
};
const bot = () => containerManager.getBot(ID)!;
const lanes = trackLanes();
const disableFleetReplication = lanes.wrap(disableInLane);
const enableFleetReplication = lanes.wrap(enableInLane);
lanes.settleAfterEach([ID]);
const enable = (host = HOST) => enableFleetReplication(bot(), host, 15432);
const installed = (): ServerPair => ({ cert: disk.vols[VOL]['server.crt'], key: disk.vols[VOL]['server.key'] });
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
const certWarns = () => warn.mock.calls.map(c => String(c[0])).filter(w => w.startsWith('[FleetCert]'));
const registered = () => lane.calls.map(c => c.stdin).find(s => s.includes('CREATE TABLE IF NOT EXISTS smdb_manager.addresses'))!;

beforeEach(() => {
  resetLane();
  resetDisk();
  warn.mockClear();
  disk.of = { 'm-fleet-postgres': VOL };
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', ID, 'env'), { recursive: true });
  write();
  envManager.setEnvVars(ID, { DATA_BACKEND_URL: 'postgresql://smdb:Db-Secret%2C%25x@m-fleet-postgres:5432/smdb?sslmode=no-verify' });
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('Enable and the kept pair', () => {
  it('a pair found in use is kept and left in place', async () => {
    const pair = selfSigned(HOST);
    put(VOL, pair);
    expect(await enable()).toMatchObject({ success: true, certRotated: false });
    expect(installed()).toEqual(pair);
    expect(bot().fleetServerCert).toEqual(pair);
    expect(disk.made).toEqual([]);
    expect(certWarns()).toEqual([]);
  });

  it('the first Enable makes a pair and keeps it', async () => {
    write(undefined, undefined);
    expect(await enable()).toMatchObject({ success: true, certRotated: false });
    expect(disk.made).toHaveLength(1);
    expect(bot().fleetServerCert).toEqual(installed());
    expect(pairFault(installed(), HOST)).toBeNull();
  });

  it('Disable and Enable at the same address keep the certificate and the fingerprint of the join code', async () => {
    const pair = selfSigned(HOST);
    put(VOL, pair);
    expect((await disableFleetReplication(bot())).success).toBe(true);
    expect(bot().fleetDb?.replication).toBeUndefined();
    expect(await enable()).toMatchObject({ success: true, certRotated: false });
    expect(installed()).toEqual(pair);
    const code = await getJoinCode(bot());
    const d = decodeJoinCode(code.joinCode!);
    expect(d.ok && d.code.fp).toBe(fpOf(pair.cert));
    expect(registered()).toContain(pair.cert.trim());
  });

  it("Start on a new database's interim pair is replaced by the kept one, is never kept itself, and the answer names the new certificate", async () => {
    const pair = selfSigned(HOST);
    write(pair, undefined);
    await ensureLocalTls('m-fleet-postgres');
    expect(disk.made.map(m => m.host)).toEqual(['localhost']);
    expect(bot().fleetServerCert).toEqual(pair);
    expect(await enable()).toMatchObject({ success: true, certRotated: true });
    expect(installed()).toEqual(pair);
    expect(disk.made).toHaveLength(1);
  });

  it('an install that stopped half way is finished with the kept pair, and another certificate in place counts as replaced', async () => {
    const old = selfSigned('before.invalid');
    const pair = selfSigned(HOST);
    disk.vols[VOL] = { 'server.crt': old.cert, 'server.key': pair.key, 'server.crt.new': pair.cert };
    write(pair);
    expect(await enable()).toMatchObject({ success: true, certRotated: true });
    expect(installed()).toEqual(pair);
    expect(disk.made).toEqual([]);
  });

  it('the kept pair put back over its own certificate is no new certificate', async () => {
    const pair = selfSigned(HOST);
    disk.vols[VOL] = { 'server.crt': pair.cert, 'server.key': selfSigned(HOST).key };
    write(pair);
    expect(await enable()).toMatchObject({ success: true, certRotated: false });
    expect(installed()).toEqual(pair);
  });

  it('a changed address makes a new pair, keeps that one and says so', async () => {
    const pair = selfSigned(HOST);
    put(VOL, pair);
    write(pair);
    expect(await enable('next.invalid')).toMatchObject({ success: true, certRotated: true });
    expect(disk.made.map(m => m.host)).toEqual(['next.invalid']);
    expect(bot().fleetServerCert).toEqual(installed());
    expect(certWarns()).toEqual(['[FleetCert] M: a new server certificate was made for next.invalid, because the kept one cannot be used: it does not name next.invalid']);
  });

  it('with nothing kept, a certificate in place that does not serve at the address is the named cause', async () => {
    put(VOL, selfSigned(HOST));
    write();
    expect(await enable('next.invalid')).toMatchObject({ success: true, certRotated: true });
    expect(certWarns()).toEqual(['[FleetCert] M: a new server certificate was made for next.invalid, because the one in place cannot be used: it does not name next.invalid']);
  });

  it('an Enable whose openssl fails logs no made certificate and changes none', async () => {
    const pair = selfSigned(HOST);
    put(VOL, pair);
    write(pair);
    disk.opensslFail = 'no entropy';
    expect(await enable('next.invalid')).toMatchObject({ success: false, error: expect.stringContaining('certificate generation failed: no entropy') });
    expect(certWarns()).toEqual([]);
    expect(installed()).toEqual(pair);
  });

  it('an expired pair, in use and kept, is replaced and the answer says so', async () => {
    const pair = selfSigned(HOST, -2);
    put(VOL, pair);
    write(pair);
    expect(await enable()).toMatchObject({ success: true, certRotated: true });
    expect(pairFault(installed(), HOST)).toBeNull();
    expect(bot().fleetServerCert).toEqual(installed());
    expect(certWarns()[0]).toContain('because the kept one cannot be used: it expired on ');
  });

  it('a kept pair that does not read is replaced by the one the database serves', async () => {
    const pair = selfSigned(HOST);
    put(VOL, pair);
    write({ cert: pair.cert, key: 'damaged' });
    expect(await enable()).toMatchObject({ success: true, certRotated: false });
    expect(bot().fleetServerCert).toEqual(pair);
    expect(disk.made).toEqual([]);
  });

  it('a pair in place that could not be read is left alone', async () => {
    const pair = selfSigned(HOST);
    put(VOL, pair);
    disk.unread = true;
    write(selfSigned(HOST));
    expect(await enable()).toMatchObject({ success: true, certRotated: false });
    expect(installed()).toEqual(pair);
    expect(disk.made).toEqual([]);
  });

  it('the pair in use is read with sh -c in the container', async () => {
    put(VOL, selfSigned(HOST));
    expect((await enable()).success).toBe(true);
    expect(disk.args.filter(a => a.includes(PAIR_READ_SCRIPT))).toEqual([['exec', 'm-fleet-postgres', 'sh', '-c', PAIR_READ_SCRIPT]]);
  });

  it('a certificate in place that does not read counts as another one: the answer says a new one was installed', async () => {
    const pair = selfSigned(HOST);
    disk.vols[VOL] = { 'server.crt': 'damaged\n', 'server.key': pair.key, 'server.crt.new': pair.cert };
    write(pair);
    expect(await enable()).toMatchObject({ success: true, certRotated: true });
    expect(installed()).toEqual(pair);
  });

  it('both new files are moved into place by one sh -c in the container, the key first', async () => {
    write(undefined, undefined);
    expect((await enable()).success).toBe(true);
    const at = '/var/lib/postgresql/data';
    expect(disk.args.filter(a => a.join(' ').includes('mv -f') && a.join(' ').includes('server.key.new'))).toEqual([
      ['exec', 'm-fleet-postgres', 'sh', '-c', `mv -f ${at}/server.key.new ${at}/server.key && mv -f ${at}/server.crt.new ${at}/server.crt`],
    ]);
  });
});
