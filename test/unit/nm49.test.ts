// NM49: a member's database list names every listed database that runs on this manager by its container, as it names
// the join code's own host there. The real computeEnvList, registry, env store, watcher and refresh run; docker is faked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm49-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, running: false, offers: [] as string[] };
});

vi.mock('child_process', async (importOriginal) => (await import('./join-fake')).childProcessMock(await importOriginal<typeof import('child_process')>()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (i: { id: string }, action: string, _m: string, body: { url?: string }) => {
    if (action === 'addresses' && i.id === 'k') h.offers.push(body.url ?? '');
    return action === 'addresses' ? { ok: true, body: {} } : { ok: false, error: 'no hook' };
  },
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return { ...real, appContainerRunning: async () => h.running, markPendingApplyIfRunning: async () => undefined };
});

import * as fs from 'fs';
import * as path from 'path';
import * as envManager from '../../src/env/manager';
import * as containerManager from '../../src/docker/containerManager';
import { computeEnvList, localDatabaseAt, refreshJoin, writeCertFiles, writeEnvList } from '../../src/instance/fleetJoin';
import { runFleetCopyTick } from '../../src/instance/fleetCopyWatch';
import { certSource } from '../../src/instance/fleetJoin';
import { COPY_FP, COPY_PEM, docker, fakeJoinRecord, FIXTURE_FP, FIXTURE_PEM, fixtureCert, resetDocker } from './join-fake';

const SMDB = 'https://example.invalid/fake/super-modular-discord-bot';
const APP = 'smdb:app%2Cpa%25ss';
const HERE = 'contabo.invalid';
const yRow = { host: 'main.invalid', port: 15432, slot: null, cert: FIXTURE_PEM.trim(), machine: 'yundera' };
const aRow = { host: HERE, port: 15433, slot: 'fleet_standby_a', cert: COPY_PEM.trim(), machine: 'contabo' };
const bRow = { host: HERE, port: 15434, slot: 'fleet_standby_b', cert: COPY_PEM.trim(), machine: 'contabo' };
const aCopy = { containerName: 'a-fleet-postgres-replica', volume: 'a-v', slot: 'fleet_standby_a', primaryHost: 'main.invalid', primaryPort: 15432, publicHost: HERE, hostPort: 15433, certHost: HERE, user: 'smdb', db: 'smdb', seededAt: 1 };
const aMain = { containerName: 'a-fleet-postgres', user: 'smdb', db: 'smdb', volume: 'a-data', password: 'x', replication: { role: 'smdb_join', password: 'j', hostPort: 15433, publicHost: HERE, certHost: HERE } };
const bCopy = { ...aCopy, containerName: 'b-fleet-postgres-replica', volume: 'b-v', slot: 'fleet_standby_b', hostPort: 15434 };
const inst = (id: string, over: Record<string, unknown>) => ({
  id, sanitizedName: id, displayName: id.toUpperCase(), titleName: id, status: 'stopped', sourceType: 'git', sourceUrl: SMDB,
  envVars: { DATA_BACKEND: 'postgres' }, createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z', ...over,
});
const REGISTRY = path.join(h.dir, 'instances.json');
const write = (k: Record<string, unknown>, others: Record<string, Record<string, unknown>> = {}) => {
  const all: Record<string, unknown> = { k: inst('k', k) };
  for (const [id, over] of Object.entries(others)) all[id] = inst(id, over);
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: all }, null, 2));
};
const member = (rows: unknown[], code: Record<string, unknown> = {}) => ({ fleetJoin: fakeJoinRecord({ addresses: rows }, code), fleetLogin: { password: 'Own-Machine-Secret-01' } });
const k = () => containerManager.getBot('k')!;
const local = (container: string) => `postgresql://${APP}@${container}:5432/smdb?sslmode=no-verify`;
const remote = (host: string, port: number, fp: string) => `postgresql://${APP}@${host}:${port}/smdb?sslmode=verify-full&sslrootcert=/data/db-certs/${fp.slice(0, 16)}.crt`;
const env = () => (envManager.getEnvVars('k').DATA_BACKEND_URL ?? '').split(',');
const certFiles = () => { try { return fs.readdirSync(path.join(h.dir, 'bots', 'k', 'data', 'db-certs')).sort(); } catch { return []; } };

beforeEach(() => {
  resetDocker();
  certSource.fetch = fixtureCert;
  Object.assign(h, { running: false, offers: [] });
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  for (const id of ['k', 'a', 'b']) fs.mkdirSync(path.join(h.dir, 'bots', id, 'env'), { recursive: true });
  fs.mkdirSync(path.join(h.dir, 'bots', 'k', 'data'), { recursive: true });
  envManager.setEnvVars('k', { DATA_BACKEND: 'postgres' });
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('the list names a database on this manager by its container', () => {
  it("another machine's main, with the main's copy on this manager", async () => {
    write(member([yRow, aRow]), { a: { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord() } });
    expect(computeEnvList(k())).toEqual([remote('main.invalid', 15432, FIXTURE_FP), local('a-fleet-postgres-replica')]);
    expect((await writeEnvList('k')).changed).toBe(true);
    expect(env()).toEqual([remote('main.invalid', 15432, FIXTURE_FP), local('a-fleet-postgres-replica')]);
  });

  it('the main on this manager, while the join code names the old main elsewhere (found live)', () => {
    write(member([yRow, aRow], {}), { a: { fleetDb: aMain } });
    expect(computeEnvList(k())).toEqual([remote('main.invalid', 15432, FIXTURE_FP), local('a-fleet-postgres')]);
  });

  it('two databases of the bot on this manager (a main and a copy of two instances): both by their containers', () => {
    write(member([yRow, aRow, bRow]), { a: { fleetDb: aMain }, b: { fleetDbReplica: bCopy, fleetJoin: fakeJoinRecord() } });
    expect(computeEnvList(k())).toEqual([remote('main.invalid', 15432, FIXTURE_FP), local('a-fleet-postgres'), local('b-fleet-postgres-replica')]);
  });

  it("the join code's own host on this manager: as before", () => {
    write(member([{ ...aRow, slot: null }, yRow], { host: HERE, port: 15433, fp: COPY_FP }), { a: { fleetDb: aMain } });
    expect(computeEnvList(k())).toEqual([local('a-fleet-postgres'), remote('main.invalid', 15432, FIXTURE_FP)]);
  });

  it("the join code's own host is a copy on this manager now (the main moved off it): by its container too", () => {
    write(member([yRow], { host: HERE, port: 15433, fp: COPY_FP }), { a: { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord() } });
    expect(computeEnvList(k())).toEqual([local('a-fleet-postgres-replica'), remote('main.invalid', 15432, FIXTURE_FP)]);
  });

  it("this machine's own copy stays first and is listed once", () => {
    write({ ...member([yRow, aRow]), fleetDbReplica: { ...aCopy, containerName: 'k-fleet-postgres-replica' } }, {});
    expect(computeEnvList(k())).toEqual([local('k-fleet-postgres-replica'), remote('main.invalid', 15432, FIXTURE_FP)]);
  });

  it.each([
    ['a copy the manager cleared for a re-seed', { fleetDbReplica: { ...aCopy, copyCleared: true }, fleetJoin: fakeJoinRecord() }],
    ['a copy never seeded whole', { fleetDbReplica: { ...aCopy, seededAt: undefined }, fleetJoin: fakeJoinRecord() }],
    ['a copy at another port', { fleetDbReplica: { ...aCopy, hostPort: 15499 }, fleetJoin: fakeJoinRecord() }],
    ["another database name's copy", { fleetDbReplica: { ...aCopy, db: 'other' }, fleetJoin: fakeJoinRecord() }],
    ['a main without replication', { fleetDb: { ...aMain, replication: undefined } }],
    ['a main being retired (its container may be gone)', { fleetDb: { ...aMain, retiringAt: '2026-12-02T01:00:00.000Z' } }],
    ["another app's main", { fleetDb: aMain, sourceUrl: 'https://example.invalid/fake/other-bot' }],
    ["another database name's main", { fleetDb: { ...aMain, db: 'other' } }],
    ["another app's copy", { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord(), sourceUrl: 'https://example.invalid/fake/other-bot' }],
    ["another database's copy (system id)", { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord({ systemId: '9999' }) }],
    ['a copy whose join recorded no system id', { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord({ systemId: undefined }) }],
    ['a copy with no join record', { fleetDbReplica: aCopy }],
  ])('%s keeps its address', (_n, a) => {
    write(member([yRow, aRow]), { a });
    expect(computeEnvList(k())).toEqual([remote('main.invalid', 15432, FIXTURE_FP), remote(HERE, 15433, COPY_FP)]);
    expect(localDatabaseAt(k(), 'smdb', aRow)).toBeNull();
  });

  it('neither join recorded a system id: the copy keeps its address', () => {
    write({ ...member([yRow, aRow]), fleetJoin: fakeJoinRecord({ addresses: [yRow, aRow], systemId: undefined }) }, { a: { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord({ systemId: undefined }) } });
    expect(computeEnvList(k())).toEqual([remote('main.invalid', 15432, FIXTURE_FP), remote(HERE, 15433, COPY_FP)]);
  });

  it.each([
    ['the same app from a URL with .git', 'https://example.invalid/fake/super-modular-discord-bot.git', true],
    ['the same app from a fork', 'https://example.invalid/someone/fully-modular-discord-bot', true],
    ['another app', 'https://example.invalid/fake/other-bot', false],
  ])("%s on this manager", (_n, url, here) => {
    write(member([yRow, aRow]), { a: { fleetDb: aMain, sourceUrl: url } });
    expect(computeEnvList(k())![1]).toBe(here ? local('a-fleet-postgres') : remote(HERE, 15433, COPY_FP));
  });

  it('a row whose certificate does not read stays when it is reached by its container', () => {
    write(member([yRow, { ...aRow, cert: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' }]), { a: { fleetDb: aMain } });
    expect(computeEnvList(k())).toEqual([remote('main.invalid', 15432, FIXTURE_FP), local('a-fleet-postgres')]);
  });

  it('host names compare without case', () => {
    write(member([yRow, { ...aRow, host: 'CONTABO.invalid' }]), { a: { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord() } });
    expect(computeEnvList(k())![1]).toBe(local('a-fleet-postgres-replica'));
  });
});

describe('the rewrite follows a database onto and off this manager', () => {
  it('the watcher rewrites the list and offers it to the running bot; the certificate files stay as written', async () => {
    const files = [`${COPY_FP.slice(0, 16)}.crt`, `${FIXTURE_FP.slice(0, 16)}.crt`].sort();
    write(member([yRow, aRow]), {});
    h.running = true;
    docker.addresses = [yRow, aRow];
    await refreshJoin(k());
    expect(certFiles()).toEqual(files);
    await runFleetCopyTick(Date.now());
    expect(env()).toEqual([remote('main.invalid', 15432, FIXTURE_FP), remote(HERE, 15433, COPY_FP)]);
    expect(h.offers).toEqual([env().join(',')]);
    h.offers.length = 0;
    // A copy of the bot's database starts on this manager under the address the list already names.
    const before = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    before.instances.a = inst('a', { fleetDbReplica: aCopy, fleetJoin: fakeJoinRecord() });
    fs.writeFileSync(REGISTRY, JSON.stringify(before));
    await runFleetCopyTick(Date.now());
    expect(env()[1]).toBe(local('a-fleet-postgres-replica'));
    expect(h.offers).toEqual([env().join(',')]);
    h.offers.length = 1;
    // The copy moves off this manager (Remove replica there): its address comes back at the next check.
    const raw = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    delete raw.instances.a.fleetDbReplica;
    fs.writeFileSync(REGISTRY, JSON.stringify(raw));
    await runFleetCopyTick(Date.now());
    expect(env()).toEqual([remote('main.invalid', 15432, FIXTURE_FP), remote(HERE, 15433, COPY_FP)]);
    expect(h.offers).toHaveLength(2);
    expect(h.offers.at(-1)).toBe(env().join(','));
    expect(certFiles()).toEqual(files);
    await runFleetCopyTick(Date.now());
    expect(h.offers).toHaveLength(2);
  });

  it("NM47's list read elsewhere: the code's host here is reached by its container, and by the newer certificate once it moved off", async () => {
    // The code names A at its old certificate; the list read from Yundera holds A's newer one.
    write(member([yRow, { ...aRow, slot: null }], { host: HERE, port: 15433, fp: FIXTURE_FP }), { a: { fleetDb: aMain } });
    const raw = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    raw.instances.k.fleetJoin.readFrom = { host: 'main.invalid', port: 15432, machine: 'yundera' };
    fs.writeFileSync(REGISTRY, JSON.stringify(raw));
    expect(computeEnvList(k())).toEqual([local('a-fleet-postgres'), remote('main.invalid', 15432, FIXTURE_FP)]);
    expect(await writeCertFiles(k(), [FIXTURE_PEM, COPY_PEM])).toBeNull();
    delete raw.instances.a;
    fs.writeFileSync(REGISTRY, JSON.stringify(raw));
    expect(computeEnvList(k())).toEqual([remote(HERE, 15433, COPY_FP), remote('main.invalid', 15432, FIXTURE_FP)]);
    expect(certFiles()).toContain(`${COPY_FP.slice(0, 16)}.crt`);
  });
});
