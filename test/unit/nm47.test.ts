// NM47: a machine's server certificate stays the same for the same address through every lane that rebuilds its database,
// and a member's manager reads the address list where the main moved to. The real registry with its encryption, env
// store, seed, rejoin, watcher and join run here; docker, openssl, psql and the bot's hook are faked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm47-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir,
    /** Per host:port: the peer probe's lines, or the reason the client fails with. */
    peers: {} as Record<string, string[] | { fail: string }>,
    /** Per host:port: the address rows and the generation line the list read answers ('' for none, null for no table). */
    lists: {} as Record<string, { rows: unknown[]; gen?: string | null; fail?: string }>,
    /** Every client run against a database, as `<what> host:port`. */
    runs: [] as string[],
    snaps: {} as Record<string, string>,
    refuseCert: false,
    /** Refuses the registry write that marks the address list due. */
    refuseDue: false,
  };
});

vi.mock('../../src/config/storeFile', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/storeFile')>();
  return {
    ...real,
    writeFileAtomic: (file: string, data: string, mode?: number) => {
      if (h.refuseCert && file.endsWith('instances.json') && data.includes('fleetServerCert')) throw new Error('ENOSPC: no space left on device');
      if (h.refuseDue && file.endsWith('instances.json')) {
        const saved = JSON.parse(data).instances.a?.fleetJoin;
        if (saved && !saved.addressesReadAt) throw new Error('ENOSPC');
      }
      return real.writeFileAtomic(file, data, mode);
    },
  };
});
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const jf = await import('./join-fake');
  const cf = await import('./cert-fake');
  const nodeFs = await import('fs');
  const nodePath = await import('path');
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const base = jf.childProcessMock(real) as any;
  const client = (code: number, out: string, err: string) => {
    const c: any = new EventEmitter();
    c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => true;
    setTimeout(() => { c.stdout.end(out); c.stderr.end(err); setTimeout(() => c.emit('close', code), 2); }, 2);
    return c;
  };
  const spawn = (cmd: string, args: string[], opts?: any) => {
    const text = args.join(' ');
    const to = /postgresql:\/\/[^@]+@([^/]+)\//.exec(text)?.[1] ?? '';
    if (text.includes('-fleet-refresh-probe')) {
      h.runs.push(`peer ${to}`);
      const p = h.peers[to] ?? (to === 'main.invalid:15432' ? ['7001|1|0/5000000|', `${jf.docker.main.inRecovery}`, '0', '16384|', '0||'] : { fail: 'psql: error: connection refused' });
      return 'fail' in p ? client(2, '', p.fail) : client(0, `${p.join('\n')}\n`, '');
    }
    if (text.includes('-fleet-switch-probe')) return client(0, '7001|2|0/5000000|\nfalse\n0\n16384|b1\n2|yundera|2026-12-01T02:05:00Z\n', '');
    if (text.includes('-fleet-replica-seed-probe')) {
      if (text.includes('IDENTIFY_SYSTEM')) return client(0, '7001|2|0/5000000|\n', '');
      if (text.includes('smdb_manager.receive_mark')) return client(0, '0\n', '');
      if (text.includes('smdb_manager.received')) return client(0, 'false\n2|yundera|2026-12-01T02:05:00Z\n1\n', '');
    }
    if (text.includes('FROM smdb_manager.addresses a')) {
      h.runs.push(`list ${to}`);
      const l = h.lists[to];
      if (l) {
        if (l.fail) return client(1, '', l.fail);
        // As json_agg prints rows: a line break after each comma.
        const rows = `[${l.rows.map(r => JSON.stringify(r)).join(', \n ')}]`;
        return l.gen === null ? client(1, `${rows}\n`, 'ERROR:  relation "smdb_manager.generation" does not exist') : client(0, `${rows}\n${l.gen ? `${l.gen}\n` : ''}`, '');
      }
    }
    if (text.includes('set_copy_address(')) h.runs.push(`register ${to}`);
    if (text.includes('IDENTIFY_SYSTEM') && text.includes('-fleet-join-probe')) h.runs.push(`main ${to}`);
    if (text.includes('smdb_manager.add_copy_login')) h.runs.push(`mint ${to}`);
    if (text.includes('-mindepth 1') || args.includes('pg_basebackup')) {
      h.snaps[args.includes('pg_basebackup') ? 'basebackup' : 'wipe'] = nodeFs.readFileSync(nodePath.join(h.dir, 'instances.json'), 'utf-8');
    }
    return base.spawn(cmd, args, opts);
  };
  const execFile = (cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (e: Error | null, out: string, err: string) => void;
    const text = args.join(' ');
    if (cmd === 'docker' && text.includes('pg_control_system()') && !text.includes('pg_stat_wal_receiver')) { setTimeout(() => cb(null, '7001|1\n', ''), 1); return {}; }
    return base.execFile(cmd, args, optsOrCb, maybeCb);
  };
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (cmd.startsWith('docker rm -f')) jf.docker.running = 'false';
    if (cmd.includes('up -d fleet-postgres-replica')) jf.docker.running = 'true';
    done(null, { stdout: '', stderr: '' });
  };
  const execFileSync = (cmd: string, args: string[]) => {
    if (cmd !== 'docker') return '';
    const name = args[args.length - 1];
    if (args[0] === 'volume' && args[1] === 'inspect' && !cf.disk.vols[name]) throw Object.assign(new Error('x'), { stderr: 'Error: No such volume' });
    if (args[0] === 'volume' && args[1] === 'rm') delete cf.disk.vols[name];
    return '';
  };
  const mock = cf.diskChildProcess({ ...base, execFile, spawn });
  const all = { ...mock, exec, execFileSync };
  return { ...all, default: { ...mock.default, exec, execFileSync } };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/instance/fleetBackup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetBackup')>()),
  dumpCopyForRebuild: async () => ({ success: true, file: 'copy-pre-rebuild-x.dump' }),
  fencedSafetyDump: async () => ({ success: true, file: 'pre-reseed-x.dump' }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  capabilityRefusal: () => null,
  callAppHook: async () => ({ ok: false, error: 'no hook' }),
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return { ...real, startFleetDbSidecar: async () => ({ success: true }) };
});

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import YAML from 'yaml';
import { redactSecrets } from '../../src/config/secretText';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as fleetReplica from '../../src/instance/fleetReplica';
import { certSource, COPY_WAIT, computeEnvList, joinFleet, listSourceText, refreshDue, refreshJoin } from '../../src/instance/fleetJoin';
import { heldMessage, heldText, joinView, lastVerdict, runFleetCopyTick } from '../../src/instance/fleetCopyWatch';
import { rejoinComposed, resetSwitchState, switchTick } from '../../src/instance/fleetSwitch';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { joinStateLines } from '../../src/cli/tui/dbtext';
import { keepFound, keepPair, keptPair, newPair, PAIR_READ_SCRIPT, pairFault, parsePair, type ServerPair } from '../../src/instance/serverCert';
import { disk, fpOf, put, resetDisk, selfSigned } from './cert-fake';
import { docker, fakeJoinCode, fakeJoinRecord, resetDocker } from './join-fake';

const ID = 'a';
const REGISTRY = path.join(h.dir, 'instances.json');
const COPY_HOST = 'copy.invalid';
const VOL = 'a-fleet-postgres-replica-data';
const COPY_C = 'a-fleet-postgres-replica';
const MAIN_C = 'a-fleet-postgres';
const MAIN_VOL = 'a-fleet-postgres-data';
const MAIN = selfSigned('main.invalid');
const CODE = { fp: fpOf(MAIN.cert) };
const REPLICA = {
  containerName: COPY_C, volume: VOL, slot: 'fleet_standby_a', primaryHost: 'main.invalid', primaryPort: 15432,
  publicHost: COPY_HOST, hostPort: 15433, certHost: COPY_HOST, user: 'smdb', db: 'smdb', seededAt: 1,
};
const base = (over: Record<string, unknown>) => ({
  id: ID, sanitizedName: 'a', displayName: 'Contabo', titleName: 'Contabo', status: 'stopped', containerIds: [], sourceType: 'git', sourceId: null,
  sourceUrl: 'https://example.invalid/fake/super-modular-discord-bot', envVars: { DATA_BACKEND: 'postgres' }, createdAt: '2026-10-24T00:00:00.000Z',
  updatedAt: '2026-10-24T00:00:00.000Z', lastBuiltCommit: null, fleetBackup: { enabled: false, hour: 4 }, fleetLogin: { password: 'Own-Machine-Secret-01' }, ...over,
});
const copy = (over: Record<string, unknown> = {}, join: Record<string, unknown> = {}) => base({ fleetJoin: fakeJoinRecord(join, CODE), fleetDbReplica: REPLICA, ...over });
const member = (join: Record<string, unknown> = {}) => base({ fleetJoin: fakeJoinRecord(join, CODE) });
const main = (db: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => base({
  fleetDb: {
    containerName: MAIN_C, user: 'smdb', db: 'smdb', volume: MAIN_VOL, password: 'old-db-pw',
    replication: { role: 'smdb_join', password: 'x', hostPort: 15433, publicHost: COPY_HOST, certHost: COPY_HOST },
    handover: { mode: 'stream', phase: 'stopped', at: '2026-12-01T02:00:00.000Z', slot: 'fleet_standby_x', machine: 'yundera', host: 'main.invalid', port: 15432, cert: MAIN.cert, generation: 2 }, ...db,
  }, ...over,
});
const bot = () => containerManager.getBot(ID)!;
const rawText = () => fs.readFileSync(REGISTRY, 'utf-8');
const write = (inst: Record<string, unknown>) => fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { [ID]: inst } }, null, 2));
const installed = (vol = VOL): ServerPair => ({ cert: disk.vols[vol]['server.crt'], key: disk.vols[vol]['server.key'] });
async function settled(): Promise<void> {
  for (let i = 0; i < 1600; i++) {
    const seed = containerManager.getBot(ID)?.fleetDbReplicaSeed;
    if ((!seed || seed.parked) && containerManager.isBotBusy(ID) === null) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error(`the seed did not settle: ${JSON.stringify(bot().fleetDbReplicaSeed)}`);
}
async function seeded(): Promise<void> {
  await settled();
  expect(bot().fleetDbReplicaSeed?.lastError).toBeUndefined();
  expect(bot().fleetDbReplica).toMatchObject({ containerName: COPY_C, publicHost: COPY_HOST });
  expect(bot().fleetDbReplica?.copyCleared).toBeUndefined();
}
/** The same pair on disk and kept, and no other one ever made. */
function expectSame(pair: ServerPair, vol = VOL): void {
  expect(installed(vol)).toEqual(pair);
  expect(bot().fleetServerCert).toEqual(pair);
  expect(disk.made).toEqual([]);
}
const pasted = () => fleetReplica.reseedStalePrimary(bot(), fakeJoinCode(CODE), COPY_HOST, 15433, true);
const reseed = () => fleetReplica.reseedStandby(bot(), { confirm: true });
const warns: string[] = [];
const logs: string[] = [];
for (const [level, into] of [['warn', warns], ['error', warns], ['log', logs]] as const) {
  vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { into.push(a.map(String).join(' ')); });
}

beforeEach(() => {
  resetDocker();
  resetDisk();
  resetSwitchState();
  releaseFleetBackupBusy(ID);
  Object.assign(h, { peers: {}, lists: {}, runs: [], snaps: {}, refuseCert: false, refuseDue: false });
  warns.length = 0;
  logs.length = 0;
  Object.assign(COPY_WAIT, { ms: 30, pauseMs: 5 });
  docker.copy = 'true||7001|1|0/4000000';
  docker.mint.out = 'exists';
  disk.of = { [COPY_C]: VOL, [MAIN_C]: MAIN_VOL };
  disk.mainPair = MAIN;
  certSource.fetch = async () => ({ ok: true, pem: MAIN.cert, fp: CODE.fp });
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', ID, 'env'), { recursive: true });
  fs.mkdirSync(path.join(h.dir, 'bots', ID, 'data'), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'bots', ID, 'docker-compose.yml'), YAML.stringify({
    name: 'a', services: { bot: { image: 'bot:latest', container_name: 'a-bot', environment: {}, labels: { 'bot-id': ID } } },
  }));
  write(copy());
  envManager.setEnvVars(ID, { DATA_BACKEND: 'postgres' });
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('the fixtures', () => {
  it('a made certificate names its host, and only it, and its key matches', () => {
    expect(pairFault(selfSigned('h.invalid'), 'h.invalid')).toBeNull();
    expect(pairFault(selfSigned('h.invalid'), 'H.invalid')).toBeNull();
    expect(pairFault(selfSigned('10.1.2.3'), '10.1.2.3')).toBeNull();
    expect(pairFault(selfSigned('10.1.2.3'), '10.1.2.4')).toBe('it does not name 10.1.2.4');
    expect(pairFault(selfSigned('h.invalid'), 'i.invalid')).toBe('it does not name i.invalid');
    expect(pairFault(selfSigned('h.invalid', -2), 'h.invalid')).toMatch(/^it expired on /);
    expect(pairFault({ ...selfSigned('h.invalid'), key: selfSigned('h.invalid').key }, 'h.invalid')).toBe('its private key does not match it');
    expect(pairFault({ ...selfSigned('h.invalid'), key: 'x' }, 'h.invalid')).toBe('its private key does not read');
    expect(pairFault({ cert: 'x', key: 'x' }, 'h.invalid')).toBe('it does not read as a certificate');
  });
});

describe('F1: each lane keeps the pair', () => {
  // Found in use: nothing is stored before the lane runs, as on an instance that exists today.
  it('the watcher rebuilds a copy', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    await runFleetCopyTick(Date.now());
    await seeded();
    expect(docker.events).toContain('basebackup');
    expectSame(pair);
    expect(disk.reads[0]).toBe(`exec ${COPY_C}`);
  });

  it('Re-seed, twice', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    for (let i = 0; i < 2; i++) {
      expect(await reseed()).toEqual({ success: true, started: true });
      await seeded();
      expectSame(pair);
    }
  });

  it('a copy whose running container does not give it: read from the volume before the wipe', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    disk.of = {};
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expectSame(pair);
    expect(disk.reads).toEqual([`run ${VOL}`]);
  });

  it.each([
    ['a code pasted into Rejoin', () => pasted(), {}],
    ['Rejoin of the recorded hand-over', () => rejoinComposed(ID), {}],
    ['the automatic rejoin of a hand-over', async () => { await switchTick(Date.now()); return { success: true, started: true }; }, {}],
    ['the rejoin of a push', () => rejoinComposed(ID), { handover: { mode: 'push', phase: 'done', machine: 'yundera', host: 'main.invalid', port: 15432, code: fakeJoinCode(CODE), pushId: 'b1', generation: 2, at: 'x' } }],
  ])('an old main rebuilt as a copy by %s', async (_n, run, db) => {
    const pair = selfSigned(COPY_HOST);
    put(MAIN_VOL, pair);
    write(main(db));
    expect(await run()).toEqual({ success: true, started: true });
    await seeded();
    expect(disk.vols[MAIN_VOL]).toBeUndefined();
    expectSame(pair);
  });

  it('an old main whose container does not give it: read from its volume before the volume goes', async () => {
    const pair = selfSigned(COPY_HOST);
    put(MAIN_VOL, pair);
    disk.of = {};
    write(main());
    expect(await pasted()).toEqual({ success: true, started: true });
    await seeded();
    expectSame(pair);
    expect(disk.reads[0]).toBe(`run ${MAIN_VOL}`);
  });

  it('Remove replica, the volume lost, then Add at the same host', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(bot().fleetDbReplica).toBeUndefined();
    expect(bot().fleetServerCert).toEqual(pair);
    delete disk.vols[VOL];
    expect(fleetReplica.provisionFleetReplica(bot(), COPY_HOST, 15433, true)).toEqual({ success: true, started: true });
    await seeded();
    expectSame(pair);
  });

  it('Remove replica of a stopped copy reads its volume; an Add at another host makes a new pair and keeps that one', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    disk.of = {};
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(bot().fleetServerCert).toEqual(pair);
    expect(fleetReplica.provisionFleetReplica(bot(), 'moved.invalid', 15433, true, { confirmVolume: VOL })).toEqual({ success: true, started: true });
    await settled();
    expect(disk.made.map(m => m.host)).toEqual(['moved.invalid']);
    expect(installed()).toEqual({ cert: disk.made[0].cert, key: disk.made[0].key });
    expect(bot().fleetServerCert).toEqual(installed());
    expect(warns.filter(w => w.startsWith('[FleetCert]'))).toEqual(['[FleetCert] Contabo: a new server certificate was made for moved.invalid, because the kept one cannot be used: it does not name moved.invalid']);
  });

  it('a first Add makes a pair and keeps it; the next rebuild installs it again', async () => {
    write(member());
    expect(fleetReplica.provisionFleetReplica(bot(), COPY_HOST, 15433, true)).toEqual({ success: true, started: true });
    await seeded();
    const first = installed();
    expect(disk.made).toHaveLength(1);
    expect(bot().fleetServerCert).toEqual(first);
    expect(warns.filter(w => w.startsWith('[FleetCert]'))).toEqual([]);
    disk.vols[VOL] = {};
    docker.copy = 'true||7001|1|0/4000000';
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expect(installed()).toEqual(first);
    expect(disk.made).toHaveLength(1);
  });

  const { publicHost: _h, hostPort: _p, ...noAddress } = REPLICA;
  it.each([['another kept', true], ['none kept', false]])('a copy without an address gets a new pair that is not kept (%s)', async (_n, withKept) => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, selfSigned(COPY_C));
    write(copy({ fleetDbReplica: { ...noAddress, certHost: COPY_C }, ...(withKept ? { fleetServerCert: pair } : {}) }));
    expect(await reseed()).toEqual({ success: true, started: true });
    await settled();
    expect(bot().fleetDbReplicaSeed?.lastError).toBeUndefined();
    expect(disk.made.map(m => m.host)).toEqual([COPY_C]);
    expect(installed().cert).toBe(disk.made[0].cert);
    expect(bot().fleetServerCert).toEqual(withKept ? pair : undefined);
    expect(warns.filter(w => w.startsWith('[FleetCert]'))).toEqual([]);
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(bot().fleetServerCert).toEqual(withKept ? pair : undefined);
  });

  it('address, Remove replica, Add with no address, Add at the address again: the first pair is back', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(fleetReplica.provisionFleetReplica(bot(), undefined, undefined, true, { confirmVolume: VOL })).toEqual({ success: true, started: true });
    await settled();
    expect(bot().fleetDbReplica).toMatchObject({ certHost: COPY_C });
    expect(bot().fleetDbReplica?.publicHost).toBeUndefined();
    expect(bot().fleetServerCert).toEqual(pair);
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(fleetReplica.provisionFleetReplica(bot(), COPY_HOST, 15433, true, { confirmVolume: VOL })).toEqual({ success: true, started: true });
    await seeded();
    expect(installed()).toEqual(pair);
    expect(bot().fleetServerCert).toEqual(pair);
    expect(disk.made.map(m => m.host)).toEqual([COPY_C]);
  });

  it.each([['found in use', false], ['kept before', true]])("Rejoin with a blank host keeps the old main's pair for its address (%s)", async (_n, before) => {
    const pair = selfSigned(COPY_HOST);
    if (before) disk.unread = true;
    else put(MAIN_VOL, pair);
    write(main({}, before ? { fleetServerCert: pair } : {}));
    expect(await fleetReplica.reseedStalePrimary(bot(), fakeJoinCode(CODE), '', undefined, true)).toEqual({ success: true, started: true });
    await settled();
    expect(bot().fleetDbReplicaSeed?.lastError).toBeUndefined();
    expect(bot().fleetDbReplica?.publicHost).toBeUndefined();
    expect(bot().fleetServerCert).toEqual(pair);
    expect(installed().cert).toBe(disk.made[0].cert);
    disk.unread = false;
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(fleetReplica.provisionFleetReplica(bot(), COPY_HOST, 15433, true, { confirmVolume: VOL })).toEqual({ success: true, started: true });
    await settled();
    expect(installed()).toEqual(pair);
  });

  it("a stopped database's volume is read only when no kept pair can be used", async () => {
    const kept = selfSigned(COPY_HOST);
    put(VOL, selfSigned(COPY_HOST));
    disk.of = {};
    write(copy({ fleetServerCert: kept }));
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expect(disk.reads).toEqual([]);
    expectSame(kept);
  });

  it('openssl that fails is no made pair: the seed names it and nothing is logged as made', async () => {
    disk.vols[VOL] = {};
    disk.opensslFail = 'no entropy';
    write(copy({ fleetServerCert: selfSigned('other.invalid') }));
    expect(await reseed()).toEqual({ success: true, started: true });
    await settled();
    expect(bot().fleetDbReplicaSeed?.lastError).toBe('standby cert generation failed: no entropy');
    expect(warns.filter(w => w.startsWith('[FleetCert]'))).toEqual([]);
  });

  it("the served pair wins over an older kept one", async () => {
    const served = selfSigned(COPY_HOST);
    put(VOL, served);
    write(copy({ fleetServerCert: selfSigned(COPY_HOST) }));
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expectSame(served);
  });

  it("the main's own pair, left in a volume by a seed that stopped, is never kept", async () => {
    const sameHost = selfSigned(COPY_HOST);
    put(VOL, sameHost);
    write(base({ fleetJoin: fakeJoinRecord({}, { fp: fpOf(sameHost.cert) }) }));
    certSource.fetch = async () => ({ ok: true, pem: sameHost.cert, fp: fpOf(sameHost.cert) });
    expect(fleetReplica.provisionFleetReplica(bot(), COPY_HOST, 15433, true, { confirmVolume: VOL })).toEqual({ success: true, started: true });
    await seeded();
    expect(disk.made).toHaveLength(1);
    expect(bot().fleetServerCert?.cert).toBe(disk.made[0].cert);
  });

  it('a cleared copy is not read: its volume can hold a part of the main', async () => {
    const stray = selfSigned(COPY_HOST);
    put(VOL, stray);
    disk.of = {};
    write(copy({ fleetDbReplica: { ...REPLICA, copyCleared: true } }));
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expect(disk.reads).toEqual([]);
    expect(bot().fleetServerCert).not.toEqual(stray);
  });

  it('a registry that refuses the pair stops no lane', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    write(copy());
    h.refuseCert = true;
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(warns.some(w => w === "[FleetCert] Contabo: the database's server certificate could not be kept (ENOSPC: no space left on device)")).toBe(true);
  });
});

describe('F1: a kept pair that cannot be used is replaced and stops nothing', () => {
  const lost = () => {
    write(copy({ fleetServerCert: selfSigned(COPY_HOST) }));
    containerManager.updateInstanceFleetLogin(ID, { password: 'Own-Machine-Secret-01' });
    const raw = JSON.parse(rawText());
    raw.instances[ID].fleetServerCert.key = 'v2:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    fs.writeFileSync(REGISTRY, JSON.stringify(raw));
    return raw.instances[ID].fleetServerCert.key as string;
  };
  it.each([
    ['a key that no longer decrypts', () => { lost(); }, 'its private key no longer decrypts'],
    ['a key of another certificate', () => write(copy({ fleetServerCert: { cert: selfSigned(COPY_HOST).cert, key: selfSigned(COPY_HOST).key } })), 'its private key does not match it'],
    ['a damaged key', () => write(copy({ fleetServerCert: { cert: selfSigned(COPY_HOST).cert, key: 'damaged' } })), 'its private key does not read'],
    ['a damaged certificate', () => write(copy({ fleetServerCert: { cert: 'damaged', key: selfSigned(COPY_HOST).key } })), 'it does not read as a certificate'],
    ['an expired certificate', () => write(copy({ fleetServerCert: selfSigned(COPY_HOST, -2) })), 'it expired on '],
    ['another host', () => write(copy({ fleetServerCert: selfSigned('other.invalid') })), `it does not name ${COPY_HOST}`],
  ])('%s', async (_n, arrange, why) => {
    disk.vols[VOL] = {};
    arrange();
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expect(disk.made).toHaveLength(1);
    expect(bot().fleetServerCert).toEqual(installed());
    expect(pairFault(bot().fleetServerCert!, COPY_HOST)).toBeNull();
    expect(warns.filter(w => w.startsWith('[FleetCert]'))).toEqual([expect.stringContaining(`a new server certificate was made for ${COPY_HOST}, because the kept one cannot be used: ${why}`)]);
  });

  it('a lost key is replaced by the pair the copy serves, when it serves one', async () => {
    lost();
    const served = selfSigned(COPY_HOST);
    put(VOL, served);
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expectSame(served);
  });

  it('a save in between keeps the ciphertext of a lost key, and the log says what the lanes do', () => {
    const blob = lost();
    containerManager.getBot(ID);
    expect(warns.join(' ')).toMatch(/fleetServerCert\.key for instance a no longer decrypts .*the next Enable, or a rebuild of a copy with an address, keeps the pair the database serves, and makes a new one only when it cannot read it/);
    expect(bot().fleetServerCert?.key).toBe('');
    containerManager.updateInstanceFleetLogin(ID, { password: 'Own-Machine-Secret-02' });
    expect(JSON.parse(rawText()).instances[ID].fleetServerCert.key).toBe(blob);
  });
});

describe('F1: a crash and a manager restart between the clearing and the end of the seed', () => {
  it.each(['wipe', 'basebackup'])('a copy, at the %s', async at => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    // The state a crash there leaves: the registry of that moment, and the main's files in the volume.
    fs.writeFileSync(REGISTRY, h.snaps[at]);
    put(VOL, MAIN);
    docker.running = 'false';
    expect(bot().fleetDbReplica?.copyCleared).toBe(true);
    await fleetReplica.parkInterruptedReplicaSeeds();
    expect(bot().fleetDbReplicaSeed?.parked).toBe(true);
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expectSame(pair);
  });

  it('an old main, after its volume is gone', async () => {
    const pair = selfSigned(COPY_HOST);
    put(MAIN_VOL, pair);
    write(main());
    expect(await pasted()).toEqual({ success: true, started: true });
    await seeded();
    fs.writeFileSync(REGISTRY, h.snaps.basebackup);
    put(VOL, MAIN);
    expect(bot().fleetDb).toBeUndefined();
    await fleetReplica.parkInterruptedReplicaSeeds();
    expect(fleetReplica.provisionFleetReplica(bot(), COPY_HOST, 15433, true, { confirmVolume: VOL })).toEqual({ success: true, started: true });
    await settled();
    expectSame(pair);
  });
});

describe('F1: the private key stays in the registry, encrypted', () => {
  const body = (key: string) => key.split('\n').filter(l => l && !l.startsWith('-----'));
  it('absent from the registry text, the API view, the log, the compose and a stored error; the certificate reads back', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    docker.basebackupFail = `ERROR: ${body(pair.key)[0]} then ${JSON.stringify(pair.key)}`;
    expect(await reseed()).toEqual({ success: true, started: true });
    await settled();
    expect(bot().fleetServerCert).toEqual(pair);
    expect(bot().fleetDbReplicaSeed?.lastError).toContain('***');
    const compose = fs.readFileSync(path.join(h.dir, 'bots', ID, 'docker-compose.yml'), 'utf-8');
    const view = JSON.stringify(containerManager.withoutRecordSecrets(bot()));
    for (const text of [rawText(), view, compose, warns.join('\n'), logs.join('\n'), JSON.stringify(await fleetReplica.getFleetReplicaStatus(bot()))]) {
      for (const line of body(pair.key).filter(l => l.length >= 16)) expect(text).not.toContain(line);
    }
    expect(view).not.toContain('fleetServerCert');
    expect(JSON.parse(rawText()).instances[ID].fleetServerCert.key).toMatch(/^v2:/);
    expect(JSON.parse(rawText()).instances[ID].fleetServerCert.cert).toBe(pair.cert);
  });

  it('the scrub covers the key as a whole and each of its lines', () => {
    const pair = selfSigned(COPY_HOST);
    write(copy({ fleetServerCert: pair }));
    const secrets = containerManager.recordSecrets(bot());
    expect(redactSecrets(pair.key, secrets)).toBe('***');
    for (const line of body(pair.key)) if (line.length >= 16) expect(redactSecrets(`x ${line} y`, secrets)).toBe('x *** y');
    expect(redactSecrets(pair.cert, secrets)).toBe(pair.cert);
  });

  it('a decommission ends the kept pair', async () => {
    write(main({ handover: undefined }, { fleetServerCert: selfSigned(COPY_HOST) }));
    expect(await containerManager.retireFleetDbSidecar(ID)).toMatchObject({ success: true });
    expect(JSON.parse(rawText()).instances[ID].fleetServerCert).toBeUndefined();
  });
});

// ─── F2 ───

const C = { host: 'c.invalid', port: 15435 };
const CPAIR = selfSigned(C.host);
const DPAIR = selfSigned('d.invalid');
const cRow = { ...C, slot: null, cert: CPAIR.cert.trim(), machine: 'yundera' };
const cCopyRow = { ...cRow, slot: 'fleet_standby_c' };
const dRow = { host: 'd.invalid', port: 15436, slot: 'fleet_standby_d', cert: DPAIR.cert.trim(), machine: 'dee' };
/** A client's lines: the identity, the recovery flag, the receive mark, the bot's database with its finished pushes, the generation. */
const lines = (gen: number, mark = '0', facts = '16384|', systemId = '7001', rec = 'false') => [`${systemId}|2|0/5000000|`, rec, mark, facts, gen ? `${gen}|yundera|2026-12-01T20:30:00Z` : '0||'];
const writable = (gen: number, systemId = '7001') => lines(gen, '0', '16384|', systemId);
const recovery = (gen: number) => lines(gen, '0', '16384|', '7001', 'true');
/** A database at `gen` with a receive mark over another one: a push into it runs or broke off, finished, or the mark does not read; `waits`: the mark is over this one. */
const marked = (gen: number, mark: 'open' | 'done' | 'waits' | 'unread') => lines(gen, mark === 'unread' ? mark : 'a1|a1|16384', { open: '16999|b2', done: '16999|b2,a1', waits: '16384|b2', unread: '16999|' }[mark]);
const certs: Record<string, ServerPair | null> = {};
const HOUR_AGO = Date.now() - 3600_000;
/** A member that read a list naming these rows more than an hour ago. */
const listOf = (rows: unknown[], join: Record<string, unknown> = {}) => write(member({ addresses: rows, addressesReadAt: HOUR_AGO, ...join }));
const join = () => bot().fleetJoin!;
const envList = () => (envManager.getEnvVars(ID).DATA_BACKEND_URL ?? '').split(',');
const certFiles = () => { try { return fs.readdirSync(path.join(h.dir, 'bots', ID, 'data', 'db-certs')).sort(); } catch { return []; } };
const name16 = (pem: string) => `${fpOf(pem).slice(0, 16)}.crt`;
const peerRuns = () => h.runs.filter(r => r.startsWith('peer '));
const expectKept = (rows: unknown[]) => {
  expect(join().addresses).toEqual(rows);
  expect(join().addressesReadAt).toBe(HOUR_AGO);
  expect(join().readFrom).toBeUndefined();
  expect(h.runs.filter(r => r.startsWith('register') || r.startsWith('mint'))).toEqual([]);
};

describe('F2: the address list is read where the main moved', () => {
  beforeEach(() => {
    for (const k of Object.keys(certs)) delete certs[k];
    Object.assign(certs, { 'main.invalid:15432': MAIN, 'c.invalid:15435': CPAIR, 'd.invalid:15436': DPAIR });
    certSource.fetch = async (host: string, port: number) => {
      const p = certs[`${host}:${port}`];
      return p ? { ok: true, pem: p.cert, fp: fpOf(p.cert) } : { ok: false, reason: 'connect ECONNREFUSED' };
    };
    h.peers['c.invalid:15435'] = writable(3);
    h.peers['d.invalid:15436'] = recovery(3);
    h.lists['c.invalid:15435'] = { rows: [cRow, dRow], gen: '3|yundera|2026-12-01T20:30:00Z' };
    listOf([cCopyRow, dRow]);
  });

  it("the code's host is still the main: read there alone, as before", async () => {
    h.lists['main.invalid:15432'] = { rows: [dRow], gen: '2|contabo|2026-12-01T06:20:00Z' };
    await runFleetCopyTick(Date.now());
    expect(h.runs).toEqual(['main main.invalid:15432', 'list main.invalid:15432', 'peer main.invalid:15432']);
    expect(join()).toMatchObject({ addresses: [dRow], generation: 2 });
    expect(join().readFrom).toBeUndefined();
    expect(joinView(bot())).not.toHaveProperty('listSource');
  });

  it("the code's host in recovery: the list comes from the main, and reaches the bot's env and certificate files", async () => {
    docker.main.inRecovery = true;
    h.peers['main.invalid:15432'] = recovery(3);
    const before = join();
    await runFleetCopyTick(Date.now());
    expect(join()).toMatchObject({ code: before.code, host: 'main.invalid', port: 15432, fp: CODE.fp, machine: before.machine, joinedAt: before.joinedAt });
    expect(join()).toMatchObject({ addresses: [cRow, dRow], generation: 3, readFrom: { ...C, machine: 'yundera' } });
    expect(join().addressesError).toBeUndefined();
    expect(refreshDue(join())).toBe(false);
    expect(envList()).toHaveLength(3);
    expect(envList()[1]).toContain(`@c.invalid:15435/smdb?sslmode=verify-full&sslrootcert=/data/db-certs/${name16(CPAIR.cert)}`);
    expect(certFiles()).toEqual(expect.arrayContaining([name16(CPAIR.cert), name16(DPAIR.cert)]));
    expect(h.runs.filter(r => /^(register|mint)/.test(r))).toEqual([]);
    expect(logs).toContain('[FleetCopy] Contabo: the address list was read from yundera at c.invalid:15435, the main now; the join code names main.invalid:15432');
    expect(docker.spawns.find(s => s.args.join(' ').includes('-fleet-refresh-probe'))).toBeUndefined();
  });

  it('a new certificate there: the list the moved main gives replaces the old one, and the env names the new file', async () => {
    // The failure found live: D's certificate changed, and the member's list still holds the old one.
    const stale = selfSigned('d.invalid');
    listOf([cCopyRow, { ...dRow, cert: stale.cert.trim() }]);
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    expect(join().addresses).toEqual([cRow, dRow]);
    expect(envList()[2]).toContain(name16(DPAIR.cert));
  });

  it('unreachable', async () => {
    delete certs['main.invalid:15432'];
    await runFleetCopyTick(Date.now());
    expect(join()).toMatchObject({ addresses: [cRow, dRow], readFrom: { ...C, machine: 'yundera' } });
    expect(peerRuns()).toEqual(['peer c.invalid:15435', 'peer d.invalid:15436']);
  });

  it('another fingerprint at the code\'s host', async () => {
    certs['main.invalid:15432'] = selfSigned('main.invalid');
    await runFleetCopyTick(Date.now());
    expect(join().readFrom).toEqual({ ...C, machine: 'yundera' });
  });

  it("the code's own host with the certificate the list gives it now: tried, and the env uses that certificate", async () => {
    const renewed = selfSigned('main.invalid');
    const mRow = { host: 'main.invalid', port: 15432, slot: null, cert: renewed.cert.trim(), machine: 'contabo' };
    certs['main.invalid:15432'] = renewed;
    listOf([cRow, { ...mRow, slot: 'fleet_standby_m' }]);
    h.peers['c.invalid:15435'] = recovery(4);
    h.peers['main.invalid:15432'] = writable(4);
    h.lists['main.invalid:15432'] = { rows: [mRow, cCopyRow], gen: '4|contabo|2026-12-01T22:00:00Z' };
    await runFleetCopyTick(Date.now());
    expect(join()).toMatchObject({ addresses: [mRow, cCopyRow], generation: 4, readFrom: { host: 'main.invalid', port: 15432, machine: 'contabo' }, fp: CODE.fp });
    expect(envList()[0]).toContain(`@main.invalid:15432/smdb?sslmode=verify-full&sslrootcert=/data/db-certs/${name16(renewed.cert)}`);
    expect(listSourceText(join())).toMatch(/^The list of the databases was last read from main\.invalid:15432 on \S+ \S+ UTC, which answered as the main with another certificate than the join code names\. Join with the current main's join code changes the code\.$/);
    expect(logs).toContain('[FleetCopy] Contabo: the address list was read from contabo at main.invalid:15432, the main now; the join code names another certificate there');
  });

  it('two that accept writes: the one with the higher generation is taken', async () => {
    docker.main.inRecovery = true;
    h.peers['d.invalid:15436'] = writable(2);
    await runFleetCopyTick(Date.now());
    expect(join()).toMatchObject({ addresses: [cRow, dRow], generation: 3, readFrom: { ...C, machine: 'yundera' } });
    expect(join().addressesError).toBeUndefined();
    expect(h.runs.filter(r => r.startsWith('list'))).toEqual(['list c.invalid:15435']);
  });

  it('the higher of two that accept writes is not taken below the generation read before; both are named', async () => {
    listOf([cCopyRow, dRow], { generation: 5 });
    delete certs['main.invalid:15432'];
    h.peers['d.invalid:15436'] = writable(2);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toContain('c.invalid:15435 (it accepts writes, but holds generation 3, below the 5 this machine read before); d.invalid:15436 (it accepts writes, but holds generation 2, below the 3 at c.invalid:15435).');
  });

  it('two that accept writes with the same highest generation: neither is taken', async () => {
    docker.main.inRecovery = true;
    h.peers['d.invalid:15436'] = writable(3);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toBe("The database at main.invalid:15432 follows another database itself, so it cannot be joined; copy the join code from the manager of the machine that holds the main database. 2 databases accept writes: c.invalid:15435 (generation 3) and d.invalid:15436 (generation 3). The manager can't confirm which one is the main, so the address list was taken from none of them.");
    expect(h.runs.filter(r => r.startsWith('list'))).toEqual([]);
  });

  it('a main that answers with a lower generation than this machine read before is not taken', async () => {
    listOf([cCopyRow, dRow], { generation: 4 });
    delete certs['main.invalid:15432'];
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toContain('c.invalid:15435 (it accepts writes, but holds generation 3, below the 4 this machine read before)');
  });

  it('a main whose generation is below another answer is not taken, also when that answer follows', async () => {
    delete certs['main.invalid:15432'];
    h.peers['d.invalid:15436'] = recovery(4);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toContain('c.invalid:15435 (it accepts writes, but holds generation 3, below the 4 at d.invalid:15436)');
  });

  it("the generation the code's host replicated counts too", async () => {
    docker.main.inRecovery = true;
    h.peers['main.invalid:15432'] = recovery(5);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toContain('below the 5 at main.invalid:15432');
  });

  it.each([['2|contabo|2026-12-01T06:20:00Z'], [null]])('an old main that answers as a main again below the generation read before (%s) is passed over', async gen => {
    listOf([cCopyRow], { generation: 3 });
    h.lists['main.invalid:15432'] = { rows: [], gen };
    await runFleetCopyTick(Date.now());
    expect(join()).toMatchObject({ addresses: [cRow, dRow], generation: 3, readFrom: { ...C, machine: 'yundera' } });
    expect(join().addressesError).toBeUndefined();
  });

  it('an old main below the generation read before, alone, is refused', async () => {
    listOf([dRow], { generation: 3 });
    h.lists['main.invalid:15432'] = { rows: [], gen: null };
    await runFleetCopyTick(Date.now());
    expectKept([dRow]);
    expect(join().addressesError).toMatch(/^The database at main\.invalid:15432 accepts writes but holds generation 0, below the 3 this machine read before, so the address list was not taken from it\. The manager also tried/);
  });

  it("a generation that was not read at the code's host: neither is taken", async () => {
    listOf([cCopyRow, dRow], { generation: 3 });
    h.lists['main.invalid:15432'] = { rows: [], gen: '' };
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toMatch(/^The database at main\.invalid:15432 accepts writes but did not give its generation, so the address list was not taken from it\. 2 databases accept writes: main\.invalid:15432 \(generation not read\) and c\.invalid:15435 \(generation 3\)\./);
  });

  describe('NM169: a database that a push began to fill and did not finish gives no list', () => {
    const HELD = 'accepts writes, but is receiving a push, or holds one that did not finish';
    const UNREAD = 'accepts writes, but whether it holds a push that did not finish could not be read';

    it.each([['open', HELD, 3], ['unread', UNREAD, 3], ['open', HELD, 2], ['unread', UNREAD, 2]] as const)('the main is gone and the receiver holds its generation (mark %s; this machine read %s): the list stays', async (mark, why, before) => {
      listOf([cCopyRow, dRow], { generation: before });
      delete certs['main.invalid:15432'];
      h.peers['c.invalid:15435'] = marked(3, mark);
      await runFleetCopyTick(Date.now());
      expectKept([cCopyRow, dRow]);
      expect(join().addressesError).toContain(`found the main at none of them: `);
      expect(join().addressesError).toContain(`c.invalid:15435 (it ${why})`);
      expect(h.runs.filter(r => r.startsWith('list'))).toEqual([]);
    });

    it('beside the main that pushed: the list comes from that main, and no second one is named', async () => {
      docker.main.inRecovery = true;
      h.peers['d.invalid:15436'] = marked(3, 'open');
      await runFleetCopyTick(Date.now());
      expect(join()).toMatchObject({ addresses: [cRow, dRow], generation: 3, readFrom: { ...C, machine: 'yundera' } });
      expect(join().addressesError).toBeUndefined();
    });

    it('beside the main that pushed, the mark not read: neither is taken', async () => {
      docker.main.inRecovery = true;
      h.peers['d.invalid:15436'] = marked(3, 'unread');
      await runFleetCopyTick(Date.now());
      expectKept([cCopyRow, dRow]);
      expect(join().addressesError).toContain('2 databases accept writes: c.invalid:15435 (generation 3) and d.invalid:15436 (generation 3).');
    });

    it.each([['done', 2], ['done', 3], ['waits', 2], ['waits', 3]] as const)('its push finished, or it only waits for one (%s; this machine read %s): the list is read there', async (mark, before) => {
      listOf([cCopyRow, dRow], { generation: before });
      delete certs['main.invalid:15432'];
      h.peers['c.invalid:15435'] = marked(3, mark);
      await runFleetCopyTick(Date.now());
      expect(join()).toMatchObject({ generation: 3, readFrom: { ...C, machine: 'yundera' } });
    });

    it.each([['open', HELD, 1], ['open', HELD, 2], ['unread', UNREAD, 1]] as const)("the receiver is the code's own host, where the list was read last (mark %s; this machine read %s): the list is not taken from it", async (mark, why, before) => {
      listOf([dRow], { generation: before });
      h.lists['main.invalid:15432'] = { rows: [], gen: '2|yundera|2026-12-01T20:30:00Z' };
      h.peers['main.invalid:15432'] = marked(2, mark);
      await runFleetCopyTick(Date.now());
      expectKept([dRow]);
      expect(join().generation).toBe(before);
      expect(join().addressesError).toContain(`The database at main.invalid:15432 ${why}, so the address list was not taken from it.`);
    });

    const NO_LIST = { rows: [], fail: 'ERROR:  relation "smdb_manager.addresses" does not exist' };
    it("the receiver is the code's own host and its push broke off before it had a list: the list comes from the main at another address", async () => {
      h.lists['main.invalid:15432'] = NO_LIST;
      h.peers['main.invalid:15432'] = marked(0, 'open');
      await runFleetCopyTick(Date.now());
      expect(join()).toMatchObject({ addresses: [cRow, dRow], generation: 3, readFrom: { ...C, machine: 'yundera' } });
      expect(join().addressesError).toBeUndefined();
    });

    it('the same with no main at another address: the list stays, and that receiver is not called the main', async () => {
      listOf([dRow]);
      h.lists['main.invalid:15432'] = NO_LIST;
      h.peers['main.invalid:15432'] = marked(0, 'open');
      await runFleetCopyTick(Date.now());
      expectKept([dRow]);
      expect(join().addressesError).toBe(`The database at main.invalid:15432 ${HELD}, so the address list was not taken from it. The manager also tried the other databases of the list and found the main at none of them: d.invalid:15436 (it follows another database).`);
    });

    it.each([
      ['no mark', writable(3)],
      ['a mark that only waits', marked(3, 'waits')],
      ['a finished push', marked(3, 'done')],
      ['a mark that did not read', marked(3, 'unread')],
      ['no answer', { fail: 'psql: error: connection refused' }],
    ])("the list does not read at the code's own host (%s): the list stays and no other address is tried", async (_n, peer) => {
      h.lists['main.invalid:15432'] = NO_LIST;
      h.peers['main.invalid:15432'] = peer;
      await runFleetCopyTick(Date.now());
      expectKept([cCopyRow, dRow]);
      expect(peerRuns()).toEqual(['peer main.invalid:15432']);
      expect(join().addressesError).toMatch(/^The list of the other databases could not be read from the main \(.*relation "smdb_manager\.addresses" does not exist.*\); the manager tries again within 5 minutes\.$/);
    });

    it.each([['open', HELD], ['unread', UNREAD]] as const)("the receiver is the code's own host and the main was last read elsewhere (mark %s): the list is not taken from it", async (mark, why) => {
      listOf([cRow, dRow], { generation: 3, readFrom: { ...C, machine: 'yundera' } });
      h.lists['main.invalid:15432'] = { rows: [], gen: '3|yundera|2026-12-01T20:30:00Z' };
      h.peers['main.invalid:15432'] = marked(3, mark);
      h.peers['c.invalid:15435'] = { fail: 'psql: error: connection refused' };
      await runFleetCopyTick(Date.now());
      expect(join()).toMatchObject({ addresses: [cRow, dRow], addressesReadAt: HOUR_AGO });
      expect(join().addressesError).toContain(`The database at main.invalid:15432 ${why}, so the address list was not taken from it.`);
      expect(join().readFrom).toEqual({ ...C, machine: 'yundera' });
    });

    it("the code's own host at that generation without the mark is the main again", async () => {
      listOf([cRow, dRow], { generation: 3, readFrom: { ...C, machine: 'yundera' } });
      h.lists['main.invalid:15432'] = { rows: [dRow], gen: '3|contabo|2026-12-01T20:30:00Z' };
      h.peers['main.invalid:15432'] = writable(3);
      await runFleetCopyTick(Date.now());
      expect(join()).toMatchObject({ addresses: [dRow], generation: 3 });
      expect(join().readFrom).toBeUndefined();
    });
  });

  it('another system id', async () => {
    docker.main.inRecovery = true;
    h.peers['c.invalid:15435'] = writable(9, '9999');
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toContain('c.invalid:15435 (another database answers there, system id 9999); d.invalid:15436 (it follows another database).');
  });

  it('no stored system id: nothing is read from another address', async () => {
    listOf([cCopyRow, dRow], { systemId: undefined });
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(peerRuns()).toEqual([]);
    expect(join().addressesError).toContain("The other databases of the list were not tried, because the main's system id is not on record here");
  });

  it('a certificate that changed there: not read, and named', async () => {
    docker.main.inRecovery = true;
    certs['c.invalid:15435'] = selfSigned(C.host);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(peerRuns()).not.toContain('peer c.invalid:15435');
    expect(join().addressesError).toMatch(/c\.invalid:15435 \(it shows another certificate, fingerprint [0-9a-f]{16}\.\.\.\)/);
  });

  it('a login that is not stored: no other address is tried and none is minted', async () => {
    write({ ...member({ addresses: [cCopyRow], addressesReadAt: HOUR_AGO }), fleetLogin: undefined });
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow]);
    expect(join().addressesError).toMatch(/^This machine's own login to the main is not stored/);
    expect(join().addressesError).not.toContain('also tried');
    expect(h.runs).toEqual([]);
  });

  it('the list read fails there: named with the machine, and kept', async () => {
    docker.main.inRecovery = true;
    h.lists['c.invalid:15435'].fail = 'ERROR:  permission denied';
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toContain('The database at c.invalid:15435 (yundera) is the main now, but its list of the databases could not be read (ERROR:  permission denied); the manager tries again within 5 minutes.');
  });

  it("a list without the main's own row keeps that row, so the next read finds it", async () => {
    docker.main.inRecovery = true;
    h.lists['c.invalid:15435'] = { rows: [], gen: '3|yundera|2026-12-01T20:30:00Z' };
    await runFleetCopyTick(Date.now());
    expect(join().addresses).toEqual([cRow]);
    expect(envList().some(u => u.includes('@c.invalid:15435/'))).toBe(true);
  });

  it("this machine's own copy is registered on the moved main only", async () => {
    write(copy({}, { addresses: [cCopyRow], addressesReadAt: HOUR_AGO }));
    docker.copy = 'true|streaming|7001|1|0/4000000';
    put(VOL, selfSigned(COPY_HOST));
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    expect(h.runs.filter(r => r.startsWith('register'))).toEqual(['register c.invalid:15435']);
    expect(join().readFrom).toEqual({ ...C, machine: 'yundera' });
  });

  it('a join code replaced while the search runs is left alone', async () => {
    write(copy({}, { addresses: [cCopyRow], addressesReadAt: HOUR_AGO }));
    put(VOL, selfSigned(COPY_HOST));
    docker.main.inRecovery = true;
    const start = bot();
    const fetch = certSource.fetch;
    certSource.fetch = async (host: string, port: number) => {
      if (host === C.host) write(copy({}, { addresses: [], addressesReadAt: 5, machine: 'newer' }));
      if (host === C.host) containerManager.updateInstanceFleetJoin(ID, { ...join(), code: fakeJoinCode({ ...CODE, machine: 'newer' }) });
      return fetch(host, port);
    };
    await refreshJoin(start);
    expect(join()).toMatchObject({ addresses: [], addressesReadAt: 5 });
    expect(join().addressesError).toBeUndefined();
    expect(h.runs).toContain('list c.invalid:15435');
    expect(h.runs.filter(r => r.startsWith('register'))).toEqual([]);
  });

  it("the code's host is the main again: read there, and the source line goes", async () => {
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    expect(join().readFrom).toBeDefined();
    docker.main.inRecovery = false;
    h.lists['main.invalid:15432'] = { rows: [cCopyRow], gen: '4|contabo|2026-12-01T23:00:00Z' };
    await refreshJoin(bot());
    expect(join()).toMatchObject({ addresses: [cCopyRow], generation: 4 });
    expect(join().readFrom).toBeUndefined();
  });

  it('the Database screen names the machine the list was read from', async () => {
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    const at = new Date(join().addressesReadAt!).toISOString().slice(0, 16).replace('T', ' ');
    const line = `The list of the databases was last read from yundera (c.invalid:15435) on ${at} UTC, which answered as the main. The join code still names main.invalid:15432; Join with the current main's join code changes that.`;
    expect(joinView(bot())).toMatchObject({ listSource: line, host: 'main.invalid' });
    expect(JSON.stringify(joinStateLines(joinView(bot()) as any))).toContain(line);
    expect(listSourceText({ ...join(), addressesReadAt: undefined })).toContain('(c.invalid:15435), which answered');
  });

  it('Join with a pasted code ends the source line and takes the generation it reads', async () => {
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    docker.main.inRecovery = false;
    h.lists['main.invalid:15432'] = { rows: [], gen: '1|x|2026-12-01T23:00:00Z' };
    expect((await joinFleet(bot(), fakeJoinCode(CODE))).success).toBe(true);
    expect(join().readFrom).toBeUndefined();
    expect(join().generation).toBe(1);
  });

  it('a Join that cannot read the list keeps its source, and no older certificate of the code\'s own address', async () => {
    const old = { host: 'main.invalid', port: 15432, slot: null, cert: selfSigned('main.invalid').cert.trim(), machine: 'contabo' };
    listOf([old, cRow], { readFrom: { ...C, machine: 'yundera' }, generation: 3 });
    expect(computeEnvList(bot())![0]).toContain(name16(old.cert));
    h.lists['main.invalid:15432'] = { rows: [], fail: 'ERROR:  x' };
    expect((await joinFleet(bot(), fakeJoinCode(CODE))).success).toBe(true);
    expect(join()).toMatchObject({ addresses: [cRow], readFrom: { ...C, machine: 'yundera' }, generation: 3 });
    expect(computeEnvList(bot())![0]).toContain(name16(MAIN.cert));
  });

  const MAIN_RECOVERS = 'The database at main.invalid:15432 follows another database itself, so it cannot be joined; copy the join code from the manager of the machine that holds the main database.';
  const FOUND_NONE = ' The manager also tried the other databases of the list and found the main at none of them: ';
  const CANT_CONFIRM = " The manager can't confirm which one is the main, so the address list was taken from none of them.";

  it("a Join that cannot read the list keeps the row of the code's own address when its certificate is the code's", async () => {
    const own = { host: 'main.invalid', port: 15432, slot: null, cert: MAIN.cert.trim(), machine: 'contabo' };
    listOf([own, cRow], { readFrom: { ...C, machine: 'yundera' }, generation: 3 });
    h.lists['main.invalid:15432'] = { rows: [], fail: 'ERROR:  x' };
    expect((await joinFleet(bot(), fakeJoinCode(CODE))).success).toBe(true);
    expect(join().addresses).toEqual([own, cRow]);
  });

  it("the code's host with the same generation as the read before is still the main: read there alone", async () => {
    listOf([cCopyRow, dRow], { generation: 2 });
    h.lists['main.invalid:15432'] = { rows: [cCopyRow, dRow], gen: '2|contabo|2026-12-01T06:20:00Z' };
    await runFleetCopyTick(Date.now());
    expect(h.runs).toEqual(['main main.invalid:15432', 'list main.invalid:15432', 'peer main.invalid:15432']);
    expect(join().addressesReadAt).toBeGreaterThan(HOUR_AGO);
    expect(join().generation).toBe(2);
    expect(join().readFrom).toBeUndefined();
    expect(join().addressesError).toBeUndefined();
  });

  it('a search that finds no main names each database once, with its own reason', async () => {
    listOf([cCopyRow, dRow], { generation: 4 });
    delete certs['main.invalid:15432'];
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toBe(`Can't reach the main at main.invalid:15432 (connect ECONNREFUSED); nothing was changed. The main's machine must accept connections on that port. A machine that cannot open a port can be the main only when it runs alone.${FOUND_NONE}d.invalid:15436 (it follows another database); c.invalid:15435 (it accepts writes, but holds generation 3, below the 4 this machine read before).`);
  });

  it("the code's host that accepts writes and gave no generation is not read a second time", async () => {
    listOf([cCopyRow, dRow], { generation: 3 });
    h.lists['main.invalid:15432'] = { rows: [], gen: '' };
    h.peers['main.invalid:15432'] = writable(2);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(peerRuns()).toEqual(['peer c.invalid:15435', 'peer d.invalid:15436']);
    expect(join().addressesError).toContain('2 databases accept writes: main.invalid:15432 (generation not read) and c.invalid:15435 (generation 3).');
  });

  it.each([
    ['follows', ['9999|2|0/5000000|', 'true', '9|yundera|2026-12-01T20:30:00Z', '0']],
    ['accepts writes', writable(9, '9999')],
  ])("another database that %s at the second read of the code's host does not count", async (_n, answer) => {
    docker.main.inRecovery = true;
    h.peers['main.invalid:15432'] = answer;
    await runFleetCopyTick(Date.now());
    expect(peerRuns()).toContain('peer main.invalid:15432');
    expect(join()).toMatchObject({ addresses: [cRow, dRow], generation: 3, readFrom: { ...C, machine: 'yundera' } });
    expect(join().addressesError).toBeUndefined();
  });

  it("the code's host promoted between its two reads, level with another main: neither is taken", async () => {
    docker.main.inRecovery = true;
    h.peers['main.invalid:15432'] = writable(3);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toBe(`${MAIN_RECOVERS} 2 databases accept writes: main.invalid:15432 (generation 3) and c.invalid:15435 (generation 3).${CANT_CONFIRM}`);
  });

  it("the code's host promoted between its two reads, above the others: the list stays until the next read", async () => {
    docker.main.inRecovery = true;
    h.peers['main.invalid:15432'] = writable(4);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toBe(`${MAIN_RECOVERS}${FOUND_NONE}d.invalid:15436 (it follows another database); c.invalid:15435 (it accepts writes, but holds generation 3, below the 4 at main.invalid:15432).`);
  });

  it("only the code's host accepts writes and it gave no generation: the search names no second main", async () => {
    listOf([cCopyRow, dRow], { generation: 3 });
    h.lists['main.invalid:15432'] = { rows: [], gen: '' };
    h.peers['c.invalid:15435'] = recovery(3);
    await runFleetCopyTick(Date.now());
    expectKept([cCopyRow, dRow]);
    expect(join().addressesError).toBe(`The database at main.invalid:15432 accepts writes but did not give its generation, so the address list was not taken from it.${FOUND_NONE}c.invalid:15435 (it follows another database); d.invalid:15436 (it follows another database).`);
  });

  it('a list of the moved main without a generation records the one its probe gave', async () => {
    docker.main.inRecovery = true;
    h.lists['c.invalid:15435'] = { rows: [cRow, dRow], gen: '' };
    await runFleetCopyTick(Date.now());
    expect(join()).toMatchObject({ addresses: [cRow, dRow], generation: 3, readFrom: { ...C, machine: 'yundera' } });
  });

  it('a generation recorded while a read runs stays when that read gives none', async () => {
    listOf([]);
    h.lists['main.invalid:15432'] = { rows: [], gen: '' };
    const start = bot();
    const fetch = certSource.fetch;
    certSource.fetch = async (host: string, port: number) => {
      containerManager.updateInstanceFleetJoin(ID, { ...join(), generation: 5 });
      return fetch(host, port);
    };
    await refreshJoin(start);
    expect(join().addressesReadAt).toBeGreaterThan(HOUR_AGO);
    expect(join().generation).toBe(5);
  });

  it('a second read from the same moved main is not logged again', async () => {
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    await refreshJoin(bot());
    expect(h.runs.filter(r => r === 'list c.invalid:15435')).toHaveLength(2);
    expect(logs.filter(l => l.includes('the address list was read from'))).toHaveLength(1);
  });
});

describe('NM48: the lanes that read the main of a copy whose main moved', () => {
  const MOVED = { addresses: [cRow, dRow], readFrom: { ...C, machine: 'yundera' }, generation: 3 };
  const NOT_THERE = 'The main was last read at yundera (c.invalid:15435), not at main.invalid:15432, which the join code here names, so nothing was changed. Join with the current main\'s join code first; when main.invalid:15432 is the main again, Join with its join code records that.';
  const AT = 'the main was last read at yundera (c.invalid:15435)';
  beforeEach(() => {
    Object.assign(certs, { 'main.invalid:15432': MAIN, 'c.invalid:15435': CPAIR });
    certSource.fetch = async (host: string, port: number) => {
      const p = certs[`${host}:${port}`];
      return p ? { ok: true, pem: p.cert, fp: fpOf(p.cert) } : { ok: false, reason: 'connect ECONNREFUSED' };
    };
    put(VOL, selfSigned(COPY_HOST));
    docker.copy = 'true||7001|1|0/4000000';
    write(copy({}, MOVED));
  });

  it('an old main that accepts writes at the code\'s host is not rebuilt from, and the window says what to do', async () => {
    await runFleetCopyTick(Date.now());
    const reason = `${AT}, not at main.invalid:15432, which the join code names`;
    expect(lastVerdict(ID)?.verdict).toEqual({ kind: 'held', reason, join: true });
    expect(lastVerdict(ID)?.text).toBe(`The database in the join code does not keep this copy's place (its slot is gone or was invalidated), so the copy cannot catch up. It was not rebuilt automatically: ${reason}. Join with the current main's join code, then press Re-seed to rebuild it.`);
    expect(bot().fleetDbReplicaSeed).toBeUndefined();
    expect(docker.events).not.toContain('basebackup');
    expect(bot().fleetCopyAlerts?.held?.text).toBe(`The live database copy on ${COPY_HOST} needs a rebuild from the main, and it was not rebuilt automatically: ${reason}. Open that machine's manager to Join with the current main's join code, then press Re-seed.`);
  });

  it('a copy the manager cleared waits too, with its own words', async () => {
    write(copy({ fleetDbReplica: { ...REPLICA, copyCleared: true } }, MOVED));
    await runFleetCopyTick(Date.now());
    expect(docker.events).not.toContain('basebackup');
    const reason = `${AT}, not at main.invalid:15432, which the join code names`;
    expect(lastVerdict(ID)?.text).toBe(heldText(reason, true, true));
    expect(heldText('why', true, true)).toBe("This copy was deleted by a rebuild or Re-seed that stopped, and it was not rebuilt automatically: why. Join with the current main's join code, then press Re-seed.");
    expect(heldMessage(bot(), 'why', true, true)).toBe(`The live database copy on ${COPY_HOST} was deleted by a rebuild or Re-seed that stopped, and it was not rebuilt automatically: why. Open that machine's manager to Join with the current main's join code, then press Re-seed.`);
  });

  it('the code\'s host follows another database: the reason names where the main was last read, when that is known', async () => {
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    expect(lastVerdict(ID)?.text).toContain(`the database at main.invalid:15432 follows another database itself; ${AT}. Join with the current main's join code, then press Re-seed to rebuild it.`);
    write(copy());
    await runFleetCopyTick(Date.now());
    expect(lastVerdict(ID)?.text).toContain("the database at main.invalid:15432 follows another database itself. Join with the current main's join code");
  });

  it('the code\'s host not read: the unknown line names where the main was last read and says to Join first', async () => {
    delete certs['main.invalid:15432'];
    await runFleetCopyTick(Date.now());
    expect(lastVerdict(ID)?.verdict.kind).toBe('unknown');
    expect(lastVerdict(ID)?.text).toBe(`Can't confirm whether the main still keeps this copy's place: connect ECONNREFUSED; ${AT}, not at main.invalid:15432: Join with the current main's join code, then press Re-seed.`);
    expect(docker.events).not.toContain('basebackup');
  });

  it('a list read from the code\'s own address with another certificate holds nothing', async () => {
    write(copy({}, { addresses: [], readFrom: { host: 'main.invalid', port: 15432, machine: 'contabo' } }));
    await runFleetCopyTick(Date.now());
    await seeded();
    expect(docker.events).toContain('basebackup');
  });

  it('Re-seed is refused, and Join with the code of the current main ends that', async () => {
    expect(await reseed()).toEqual({ success: false, error: NOT_THERE });
    expect(bot().fleetDbReplicaSeed).toBeUndefined();
    h.lists['main.invalid:15432'] = { rows: [], gen: '4|contabo|2026-12-01T23:00:00Z' };
    expect((await joinFleet(bot(), fakeJoinCode(CODE))).success).toBe(true);
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
  });

  it('Add a live copy is refused', () => {
    write(member(MOVED));
    expect(fleetReplica.provisionFleetReplica(bot(), COPY_HOST, 15433, true)).toEqual({ success: false, error: NOT_THERE });
  });

  it('Remove replica takes the own row off the moved main\'s list', async () => {
    const r = await fleetReplica.removeFleetReplica(bot());
    expect(r).toEqual({ success: true });
    const drops = docker.spawns.filter(s => s.args.join(' ').includes('drop_copy_address()')).map(s => /@([^/]+)\//.exec(s.args.join(' '))?.[1]);
    expect(drops).toEqual(['c.invalid:15435']);
  });
});

describe('F3: when the list is due', () => {
  it('a failed read is tried again at the next check', async () => {
    write(member({ addresses: [], addressesReadAt: HOUR_AGO }));
    docker.main.inRecovery = true;
    await runFleetCopyTick(Date.now());
    await runFleetCopyTick(Date.now());
    expect(h.runs.filter(r => r.startsWith('main '))).toHaveLength(2);
  });

  it('a rebuild of the copy makes it due at once', async () => {
    const pair = selfSigned(COPY_HOST);
    put(VOL, pair);
    expect(refreshDue(join())).toBe(false);
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expect(refreshDue(join())).toBe(true);
    docker.copy = 'true|streaming|7001|1|0/4000000';
    h.runs.length = 0;
    await runFleetCopyTick(Date.now());
    expect(h.runs).toContain('list main.invalid:15432');
    expect(refreshDue(join())).toBe(false);
  });

  it('a list that could not be marked due is logged with the reason, and the seed ends well', async () => {
    put(VOL, selfSigned(COPY_HOST));
    h.refuseDue = true;
    expect(await reseed()).toEqual({ success: true, started: true });
    await seeded();
    expect(warns).toContain('[FleetReplica] a: the address list could not be marked for a new read (ENOSPC); the hourly read still runs');
    expect(refreshDue(join())).toBe(false);
  });
});

describe('F1: the kept pair in the registry', () => {
  it('the secrets of a record hold the key and its lines of 16 characters or more, without its header and footer', () => {
    write(member());
    expect(containerManager.recordSecrets(bot())).toEqual([fakeJoinCode(CODE), 'Own-Machine-Secret-01', 'replpass', 'app,pa%ss']);
    const key = ['-----BEGIN PRIVATE KEY-----', `${'A'.repeat(17)}\r`, 'B'.repeat(16), 'C'.repeat(15), `${'D'.repeat(20)}-----`, '-----END PRIVATE KEY-----', ''].join('\n');
    write({ ...member(), fleetServerCert: { cert: MAIN.cert, key } });
    expect(containerManager.recordSecrets(bot())).toEqual([
      fakeJoinCode(CODE), 'Own-Machine-Secret-01', key, 'A'.repeat(17), 'B'.repeat(16), `${'D'.repeat(20)}-----`, 'replpass', 'app,pa%ss',
    ]);
  });

  it('a record without the key reads as a key that no longer decrypts', () => {
    write(copy({ fleetServerCert: { cert: selfSigned(COPY_HOST).cert } }));
    expect(bot().fleetServerCert?.key).toBe('');
    expect(keptPair(ID, COPY_HOST)).toEqual({ pair: null, fault: 'its private key no longer decrypts' });
  });

  it('a save into a registry that cannot be read is refused with that reason', () => {
    fs.writeFileSync(REGISTRY, '{');
    expect(() => containerManager.updateInstanceFleetServerCert(ID, MAIN)).toThrow(/^The instance registry \(instances\.json\) cannot be read/);
  });

  it('a save for a bot that is gone is refused with that reason', () => {
    expect(() => containerManager.updateInstanceFleetServerCert('nobody', MAIN)).toThrow(new Error('the bot is no longer in the registry'));
  });

  it('a pair that is kept already is not written again', () => {
    const pair = selfSigned(COPY_HOST);
    keepPair(ID, pair);
    expect(bot().fleetServerCert).toEqual(pair);
    const text = rawText();
    keepPair(ID, { ...pair });
    expect(rawText()).toBe(text);
  });

  it('a found pair that cannot serve at the address is not kept', () => {
    const other = selfSigned('other.invalid');
    expect(keepFound(ID, other.cert + other.key, COPY_HOST)).toBe(false);
    expect(bot().fleetServerCert).toBeUndefined();
  });

  it('a found pair that serves at the address is kept, and the answer says so', () => {
    const pair = selfSigned(COPY_HOST);
    expect(keepFound(ID, pair.cert + pair.key, COPY_HOST)).toBe(true);
    expect(bot().fleetServerCert).toEqual(pair);
  });
});

describe('F1: a pair is read, checked and made', () => {
  const pair = selfSigned(COPY_HOST);
  const never = async () => ({ ok: false, error: 'x' });

  it('a key headed EC PRIVATE KEY is read and can serve', () => {
    const key = crypto.createPrivateKey(pair.key).export({ type: 'sec1', format: 'pem' }) as string;
    expect(key).toMatch(/^-----BEGIN EC PRIVATE KEY-----/);
    expect(parsePair(pair.cert + key)).toEqual({ cert: pair.cert, key });
    expect(pairFault({ cert: pair.cert, key }, COPY_HOST)).toBeNull();
  });

  it('a certificate alone or a key alone is no pair', () => {
    expect(parsePair(pair.cert)).toBeNull();
    expect(parsePair(pair.key)).toBeNull();
  });

  it('a certificate is expired from the moment it ends', () => {
    const { validTo } = new crypto.X509Certificate(pair.cert);
    const end = Date.parse(validTo);
    expect(pairFault(pair, COPY_HOST, end - 1)).toBeNull();
    expect(pairFault(pair, COPY_HOST, end)).toBe(`it expired on ${validTo}`);
  });

  it('a new pair is made in a folder of its own inside the temp folder', async () => {
    let dir = '';
    try {
      await newPair(COPY_HOST, async d => { dir = d; return never(); });
      expect(path.dirname(dir)).toBe(path.resolve(os.tmpdir()));
      expect(path.basename(dir)).toMatch(/^fleet-cert-/);
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([['made', true], ['not made', false]])('the folder with the private key is gone after a pair was %s', async (_n, made) => {
    let dir = '';
    try {
      const answer = await newPair(COPY_HOST, async d => {
        dir = d;
        fs.writeFileSync(path.join(d, 'server.key'), pair.key);
        fs.writeFileSync(path.join(d, 'server.crt'), pair.cert);
        return made ? { ok: true } : never();
      });
      expect(answer).toEqual(made ? { ok: true, pair } : { ok: false, error: 'x' });
      expect(dir).not.toBe('');
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a failure without a text says that no reason was given', async () => {
    expect(await newPair(COPY_HOST, async () => ({ ok: false }))).toEqual({ ok: false, error: 'no reason given' });
  });

  it('a folder that is gone already does not replace the answer', async () => {
    expect(await newPair(COPY_HOST, async d => { fs.rmSync(d, { recursive: true }); return never(); })).toEqual({ ok: false, error: 'x' });
  });
});

describe("F1: how a copy's pair is read and installed", () => {
  it('the pair of a running copy is read with sh -c in its container', async () => {
    put(VOL, selfSigned(COPY_HOST));
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(disk.args.filter(a => a.includes(PAIR_READ_SCRIPT))).toEqual([['exec', COPY_C, 'sh', '-c', PAIR_READ_SCRIPT]]);
  });

  it('Remove replica of a copy whose volume is gone does not run a container on it', async () => {
    disk.of = {};
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(disk.reads).toEqual([]);
  });

  it('a pair read that printed the pair and then failed keeps nothing', async () => {
    put(VOL, selfSigned(COPY_HOST));
    disk.of = {};
    disk.failAfterPrint = true;
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(disk.reads).toEqual([`run ${VOL}`]);
    expect(bot().fleetServerCert).toBeUndefined();
  });

  it('Remove replica of a cleared copy does not read its volume, which can hold a part of the main', async () => {
    put(VOL, selfSigned(COPY_HOST));
    disk.of = {};
    write(copy({ fleetDbReplica: { ...REPLICA, copyCleared: true } }));
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(disk.reads).toEqual([]);
    expect(bot().fleetServerCert).toBeUndefined();
  });

  it('a pair that cannot be written into the volume stops the seed with the file and the reason', async () => {
    put(VOL, selfSigned(COPY_HOST));
    disk.putFail = 'server.key';
    expect(await reseed()).toEqual({ success: true, started: true });
    await settled();
    expect(bot().fleetDbReplicaSeed?.lastError).toBe("standby cert install failed (server.key): sh: can't create /var/lib/postgresql/data/server.key: No space left on device");
    expect(bot().fleetDbReplica?.copyCleared).toBe(true);
  });
});
