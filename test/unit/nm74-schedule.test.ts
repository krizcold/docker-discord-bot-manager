import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM74: the daily database image run, through dbImageScheduleTick(now) on nm72-fake.ts's docker. The manager's clock
// runs on America/Sao_Paulo (UTC-3), so a run that read UTC hours would fire three hours off.
const h = vi.hoisted(() => {
  process.env.TZ = 'America/Sao_Paulo';
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm74-schedule-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40) };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    buildImage: async () => {},
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
    imageState: async () => 'present',
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { DB_IMAGE_TIMING, IMAGE_SLOT_REFUSAL } from '../../src/instance/dbImage';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { DB_IMAGE_SCHEDULE_TIMING, dbImageScheduleTick, settingFile } from '../../src/instance/dbImageSchedule';
import { listCorruptCopies } from '../../src/config/storeFile';
import { createManagerRoutes } from '../../src/webui/routes/manager';
import { fake, resetFake } from './nm72-fake';
import { COMPANION_URL, SMDB } from './migrate-fake';

const ref = (repo: string, c: string) => `${repo}@sha256:${c.repeat(64)}`;
const PG_OLD = ref('postgres', 'a');
const PG_NEW = ref('postgres', 'b');
const PG_NEWER = ref('postgres', 'c');
const M_OLD = ref('mongo', 'a');
const M_NEW = ref('mongo', 'b');
const MA_OLD = ref('mariadb', 'a');
const MA_NEW = ref('mariadb', 'b');
const PG_TAG = 'postgres:16-alpine';

// Local times of America/Sao_Paulo; 2026-12-19 is day 1.
const at = (day: number, hh: number, mm = 0) => new Date(2026, 11, day, hh, mm).getTime();

function image(id: string, digest: string, version: string): void {
  fake.images[id] = { id, digests: [digest] };
  fake.versions[id] = version;
}

type BotSpec = { id: string; name?: string; main?: { replication?: boolean }; copy?: boolean; mongo?: boolean; mariadb?: boolean };

const registryPath = () => path.join(h.dir, 'instances.json');
const composeOf = (id: string) => path.join(h.dir, 'bots', id, 'docker-compose.yml');
const servicesOf = (id: string): Record<string, any> => YAML.parse(fs.readFileSync(composeOf(id), 'utf-8')).services;
const stored = (id: string): any => JSON.parse(fs.readFileSync(registryPath(), 'utf-8')).instances[id];
const file = (): any => JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
const names = {
  main: (id: string) => `${id}-fleet-postgres`, copy: (id: string) => `${id}-fleet-postgres-replica`,
  mongo: (id: string) => `${id}-mongo`, mariadb: (id: string) => `${id}-mariadb`,
};

/** Bots whose databases run on the old builds, every tag still naming the old build. */
function setup(bots: BotSpec[]): void {
  resetFake();
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.rmSync(registryPath(), { force: true });
  for (const f of fs.readdirSync(h.dir)) if (f.startsWith('db-image-updates.json')) fs.rmSync(path.join(h.dir, f), { recursive: true, force: true });
  image('sha256:pg-old', PG_OLD, '16.10');
  image('sha256:m-old', M_OLD, '7.0.12');
  image('sha256:ma-old', MA_OLD, '11.4.5');
  fake.images[PG_TAG] = fake.images['sha256:pg-old'];
  fake.images['mongo:7'] = fake.images['sha256:m-old'];
  fake.images['mariadb:11'] = fake.images['sha256:ma-old'];
  const instances: Record<string, unknown> = {};
  for (const b of bots) {
    const services: Record<string, any> = { app: { image: `${b.id}-app`, container_name: `${b.id}-app` } };
    const inst: Record<string, any> = {
      id: b.id, sanitizedName: b.id, displayName: b.name ?? b.id.toUpperCase(), titleName: b.id, status: 'running', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
      envVars: {}, lastBuiltCommit: 'f'.repeat(40), updateToken: `tok-${b.id}-0123456789`, createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
    };
    const add = (key: string, name: string, img: string, imageId: string, labels?: Record<string, string>) => {
      services[key] = { image: img, container_name: name, volumes: [`${name}-data:/var/lib/data`], ...(labels ? { labels } : {}) };
      fake.containers[name] = { project: b.id, service: key, image: img, imageId, state: 'running', created: ++fake.seq, def: JSON.stringify(services[key]) };
    };
    if (b.main) {
      inst.fleetDb = {
        containerName: names.main(b.id), user: 'smdb', db: 'smdb', volume: `${b.id}-pgdata`, password: 'pw', image: PG_OLD, definitionVersion: 1,
        ...(b.main.replication ? { replication: { role: 'smdb_join', password: 'j', hostPort: 5433, publicHost: 'db.example.test', certHost: 'db.example.test' } } : {}),
      };
      add('fleet-postgres', names.main(b.id), PG_OLD, 'sha256:pg-old');
    }
    if (b.copy) {
      inst.fleetDbReplica = { containerName: names.copy(b.id), volume: `${b.id}-replica-data`, user: 'smdb', db: 'smdb', image: PG_OLD };
      add('fleet-postgres-replica', names.copy(b.id), PG_OLD, 'sha256:pg-old');
    }
    const generated = { 'managed-by': 'discord-bot-manager', 'service-type': 'database' };
    if (b.mongo) add('mongo', names.mongo(b.id), M_OLD, 'sha256:m-old', generated);
    if (b.mariadb) add('mariadb', names.mariadb(b.id), MA_OLD, 'sha256:ma-old', generated);
    fs.mkdirSync(path.dirname(composeOf(b.id)), { recursive: true });
    fs.writeFileSync(composeOf(b.id), YAML.stringify({ services }));
    instances[b.id] = inst;
  }
  fs.writeFileSync(registryPath(), JSON.stringify({ instances }));
}

/** The tag names a new build. */
function newBuild(repo: 'postgres' | 'mongo' | 'mariadb', digest: string, version: string, id = `sha256:${repo}-${version}`): void {
  image(id, digest, version);
  fake.images[{ postgres: PG_TAG, mongo: 'mongo:7', mariadb: 'mariadb:11' }[repo]] = fake.images[id];
}

const forced = () => fake.calls.filter(c => c.startsWith('compose ') && c.includes('--force-recreate')).map(c => c.replace(/^compose -f \S+ -p (\S+) up -d --no-deps --force-recreate (\S+)$/, '$1/$2'));
const pulls = () => fake.calls.filter(c => c.startsWith('pull '));
const results = () => file().lastRun.results as Array<{ container: string; outcome: string; text: string }>;
const resultOf = (container: string) => results().find(r => r.container === container);

/** Calls `fn` once, the first time docker is asked whether `container`'s database answers. */
function onReady(container: string, fn: () => void): void {
  const before = fake.extra;
  let done = false;
  fake.extra = (cmd, args, stdin) => {
    if (!done && cmd === 'docker' && args[0] === 'exec' && args[1] === container && (args.includes('pg_isready') || args.includes('mongosh') || args.includes('mariadb-admin'))) {
      done = true;
      fn();
    }
    return before?.(cmd, args, stdin);
  };
}

const lines: string[] = [];
const mgr = createManagerRoutes({} as any);
function route(method: 'get' | 'put', body?: unknown): { status: number; body: any } {
  const layer = (mgr as any).stack.find((l: any) => l.route?.path === '/db-images' && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  layer.route.stack[layer.route.stack.length - 1].handle({ params: {}, query: {}, body, headers: {} }, res);
  return { status: res.statusCode, body: res.body };
}

beforeEach(() => {
  Object.assign(DB_IMAGE_TIMING, { readyMs: 300, pauseMs: 10 });
  Object.assign(DB_IMAGE_SCHEDULE_TIMING, { slotWaitMs: 900_000, slotPollMs: 5000 });
  lines.length = 0;
  const keep = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM74 when the run fires', () => {
  it('1. 04:59 does nothing; 05:00 runs once with one pull; 05:01 and a fresh process at 05:10 do nothing', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    await dbImageScheduleTick(at(19, 4, 59));
    expect(fake.calls).toEqual([]);
    expect(fs.existsSync(settingFile())).toBe(false);
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pulls()).toEqual([`pull -q ${PG_OLD}`, `pull ${PG_TAG}`, `pull -q ${PG_NEW}`, `pull -q ${PG_NEW}`]);
    expect(forced()).toEqual(['a/fleet-postgres', 'b/fleet-postgres']);
    expect(file().lastRun).toMatchObject({ day: '2026-12-19', state: 'done' });
    expect(servicesOf('a')['fleet-postgres'].image).toBe(PG_NEW);
    const n = fake.calls.length;
    await dbImageScheduleTick(at(19, 5, 1));
    expect(fake.calls.length).toBe(n);
    vi.resetModules();
    const fresh = await import('../../src/instance/dbImageSchedule');
    await fresh.dbImageScheduleTick(at(19, 5, 10));
    expect(fake.calls.length).toBe(n);
    expect(lines).toContain('[DatabaseImages] The daily run started (05:00 America/Sao_Paulo): 2 databases on this machine');
    expect(lines).toContain('[DatabaseImages] The run finished: 2 updated, 0 already current, 0 skipped, 0 failed');
  }, 30_000);

  it('2. a first tick at 06:00 does nothing; the next day at 05:00 runs', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    await dbImageScheduleTick(at(19, 6, 0));
    expect(fake.calls).toEqual([]);
    await dbImageScheduleTick(at(20, 5, 0));
    expect(forced()).toEqual(['a/fleet-postgres']);
    expect(file().lastRun.day).toBe('2026-12-20');
  }, 30_000);

  it('3. switched off: no pull and no write at 05:00', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    fs.writeFileSync(settingFile(), JSON.stringify({ enabled: false, hour: 5 }));
    await dbImageScheduleTick(at(19, 5, 0));
    expect(fake.calls).toEqual([]);
    expect(file()).toEqual({ enabled: false, hour: 5 });
  }, 30_000);
});

describe('NM147 the run and an instances.json that cannot be read', () => {
  const FAULT = 'The instance registry (instances.json) cannot be read, so the bot list is unknown and every change is refused.';
  const breakRegistry = () => fs.writeFileSync(registryPath(), '{ not json');

  it('a tick that begins then changes nothing, and the run of that day starts once the file reads', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    const good = fs.readFileSync(registryPath(), 'utf-8');
    breakRegistry();
    await dbImageScheduleTick(at(19, 5, 0));
    expect(fake.calls).toEqual([]);
    expect(fs.existsSync(settingFile())).toBe(false);
    expect(lines.filter(l => l.startsWith('[DatabaseImages]'))).toEqual([expect.stringContaining(`Tick skipped: ${FAULT}`)]);
    fs.writeFileSync(registryPath(), good);
    await dbImageScheduleTick(at(19, 5, 1));
    expect(forced()).toEqual(['a/fleet-postgres']);
  }, 30_000);

  it('a file that stops reading before the first database stops the run: no tag is pulled, and no line says that this machine has no database', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    fake.extra = (_cmd, args) => { if (args[0] === 'pull') breakRegistry(); return undefined; };
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pulls()).toEqual([`pull -q ${PG_OLD}`]);
    expect(forced()).toEqual([]);
    expect(lines.some(l => l.includes('0 databases') || l.includes('The run finished'))).toBe(false);
    expect(lines).toContainEqual(expect.stringContaining(`[DatabaseImages] The run stopped before its first database: ${FAULT}`));
    expect(file().lastRun).toMatchObject({ day: '2026-12-19', state: 'stopped', results: [], stopReason: expect.stringMatching(/^the instance registry \(instances\.json\) cannot be read.*\)$/) });
  }, 30_000);

  it('a file that stops reading while the tag of a database is pulled: its line does not say that nothing was changed', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    fake.extra = (_cmd, args) => { if (args[0] === 'pull' && args.includes(PG_TAG)) breakRegistry(); return undefined; };
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pulls()).toContain(`pull ${PG_TAG}`);
    expect(forced()).toEqual([]);
    expect(resultOf(names.main('a'))).toMatchObject({ outcome: 'skipped', text: expect.stringMatching(/^A: a-fleet-postgres skipped: the instance registry \(instances\.json\) cannot be read[^;]*\); it is tried at the next run$/) });
    expect(resultOf(names.main('a'))!.text).not.toMatch(/nothing was changed/i);
  }, 30_000);

  it('a file that stops reading before the new image is recorded: the line names that and does not say that nothing was changed', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    const before = fake.extra;
    fake.extra = (cmd, args, stdin) => { if (args[0] === 'pull' && args[args.length - 1] === PG_NEW) breakRegistry(); return before?.(cmd, args, stdin); };
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual([]);
    const { outcome, text } = resultOf(names.main('a'))!;
    expect(outcome).toBe('skipped');
    expect(text).toMatch(/^A: a-fleet-postgres skipped: the new image of the database container a-fleet-postgres could not be recorded: .*; it is tried at the next run$/);
    expect(text).not.toMatch(/nothing was changed/i);
  }, 30_000);

  it('a file that stops reading between two databases stops the run there: the tag of the next one is not pulled', async () => {
    setup([{ id: 'b', mongo: true }, { id: 'c', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    newBuild('mongo', M_NEW, '7.0.14');
    onReady(names.mongo('b'), breakRegistry);
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['b/mongo']);
    expect(pulls()).not.toContain(`pull ${PG_TAG}`);
    expect(results().map(r => r.container)).toEqual([names.mongo('b')]);
    expect(lines).toContainEqual(expect.stringContaining(`[DatabaseImages] The run stopped before ${names.main('c')}: ${FAULT}`));
    expect(file().lastRun.state).toBe('stopped');
  }, 30_000);
});

describe('NM74 the order and the hold', () => {
  it('4. a copy first, then the generated database, then a main, one at a time', async () => {
    setup([{ id: 'c', main: {} }, { id: 'b', mongo: true }, { id: 'a', copy: true }]);
    newBuild('postgres', PG_NEW, '16.11');
    newBuild('mongo', M_NEW, '7.0.14');
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['a/fleet-postgres-replica', 'b/mongo', 'c/fleet-postgres']);
    const idx = (pred: (c: string) => boolean, from = 0) => fake.calls.findIndex((c, i) => i >= from && pred(c));
    const up = (svc: string) => idx(c => c.includes('--force-recreate') && c.endsWith(` ${svc}`));
    const ready = (name: string, from: number) => idx(c => c.startsWith(`exec ${name} `), from);
    expect(ready(names.copy('a'), up('fleet-postgres-replica'))).toBeLessThan(up('mongo'));
    expect(ready(names.mongo('b'), up('mongo'))).toBeLessThan(up('fleet-postgres'));
    expect(results().map(r => r.outcome)).toEqual(['updated', 'updated', 'updated']);
    expect(stored('a').fleetDbReplica).toMatchObject({ image: PG_NEW, previousImage: PG_OLD });
  }, 30_000);

  it('5. a main with replication waits one day; the next day it moves; a main without replication moves at once', async () => {
    setup([{ id: 'a', name: 'Aurora', main: { replication: true } }, { id: 'b', name: 'Blasty', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['b/fleet-postgres']);
    expect(resultOf(names.main('a'))).toMatchObject({ outcome: 'skipped', text: `Aurora: ${names.main('a')} waits one day, so the copies on other machines can take PostgreSQL 16.11 first; this manager cannot see whether they do` });
    expect(resultOf(names.main('b'))!.text).toBe(`Blasty: ${names.main('b')} moved from PostgreSQL 16.10 (postgres@sha256:${'a'.repeat(12)}) to PostgreSQL 16.11 (postgres@sha256:${'b'.repeat(12)})`);
    expect(file().seen[PG_TAG]).toMatchObject({ digest: PG_NEW });
    await dbImageScheduleTick(at(20, 5, 0));
    expect(forced()).toEqual(['b/fleet-postgres', 'a/fleet-postgres']);
    expect(resultOf(names.main('a'))!.text).toBe(`Aurora: ${names.main('a')} moved from PostgreSQL 16.10 (postgres@sha256:${'a'.repeat(12)}) to PostgreSQL 16.11 (postgres@sha256:${'b'.repeat(12)}); it waited one day for the copies on other machines, and this manager can't confirm which version they run`);
    expect(resultOf(names.main('b'))!.outcome).toBe('current');
  }, 30_000);
});

describe('NM74 skips', () => {
  it('6. an op lock, a held backup slot, a stopped and a missing container: nothing recreated, the pin unchanged', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }, { id: 'c', main: {} }, { id: 'd', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    Object.assign(DB_IMAGE_SCHEDULE_TIMING, { slotWaitMs: 150, slotPollMs: 20 });
    let release: () => void = () => {};
    const held = new Promise<{ success: boolean }>(r => { release = () => r({ success: true }); });
    const op = containerManager.withLoggedExternalBotOp('a', 'update', () => held);
    expect(claimFleetBackupBusy('b')).toBe(true);
    fake.containers[names.main('c')].state = 'exited';
    delete fake.containers[names.main('d')];
    try {
      await dbImageScheduleTick(at(19, 5, 0));
    } finally {
      release();
      await op;
      releaseFleetBackupBusy('b');
    }
    expect(forced()).toEqual([]);
    expect(resultOf(names.main('a'))!.text).toBe(`A: ${names.main('a')} skipped: the operation 'update' is running on this bot; it is tried at the next run`);
    expect(resultOf(names.main('b'))!.text).toBe(`B: ${names.main('b')} skipped: a database backup, restore or replication change is running on this bot; it is tried at the next run`);
    expect(IMAGE_SLOT_REFUSAL).toBe('A database backup, restore or replication change is running on this bot; nothing was changed');
    expect(resultOf(names.main('c'))!.text).toBe(`C: ${names.main('c')} skipped: its database container is stopped; it is tried at the next run`);
    expect(resultOf(names.main('d'))!.text).toBe(`D: ${names.main('d')} skipped: its database container is missing; it is tried at the next run`);
    for (const id of ['a', 'b', 'c', 'd']) {
      expect(stored(id).fleetDb.image).toBe(PG_OLD);
      expect(servicesOf(id)['fleet-postgres'].image).toBe(PG_OLD);
    }
    expect(results().every(r => r.outcome === 'skipped')).toBe(true);
  }, 30_000);

  it('7. a failing pull: one pull per tag, every database of the tag skipped with its line', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }]);
    delete fake.images[PG_TAG];
    await dbImageScheduleTick(at(19, 5, 0));
    expect(pulls()).toEqual([`pull -q ${PG_OLD}`, `pull ${PG_TAG}`]);
    expect(forced()).toEqual([]);
    for (const id of ['a', 'b']) expect(resultOf(names.main(id))!.text).toBe(`${id.toUpperCase()}: ${names.main(id)} skipped: could not pull ${PG_TAG}: Error: pull access denied for ${PG_TAG}; it is tried at the next run`);
  }, 30_000);

  it('8. a build that does not answer: put back, recorded, the other database of the tag skipped; the next day skipped; a new build tried', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11', 'sha256:pg-new');
    fake.unready = ['sha256:pg-new'];
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['a/fleet-postgres', 'a/fleet-postgres']);
    expect(resultOf(names.main('a'))!.outcome).toBe('failed');
    expect(resultOf(names.main('b'))!.text).toBe(`B: ${names.main('b')} skipped: the same build did not answer on ${names.main('a')} in this run; it is tried at the next run`);
    expect(file().failed).toEqual({ [`a ${names.main('a')}`]: { image: PG_NEW, day: '2026-12-19' } });
    expect(file().lastRun.state).toBe('done');
    expect(servicesOf('a')['fleet-postgres'].image).toBe(PG_OLD);
    fake.unready = [];
    await dbImageScheduleTick(at(20, 5, 0));
    expect(forced()).toEqual(['a/fleet-postgres', 'a/fleet-postgres', 'b/fleet-postgres']);
    expect(resultOf(names.main('a'))!.text).toBe(`A: ${names.main('a')} skipped: PostgreSQL 16.11 did not answer on this database at the run of 2026-12-19; the automatic run does not try that build here again; U on the bot's Database screen tries it; it is tried at the next run`);
    newBuild('postgres', PG_NEWER, '16.12');
    await dbImageScheduleTick(at(21, 5, 0));
    expect(forced().slice(3)).toEqual(['a/fleet-postgres', 'b/fleet-postgres']);
    expect(file().failed).toEqual({});
  }, 30_000);

  it('9. another major, another series, another repository and an older build are skipped; 16.9 to 16.10 moves', async () => {
    const cases: Array<{ name: string; prep: () => void; text?: string; moved?: boolean }> = [
      { name: 'tag at 17.2', prep: () => newBuild('postgres', PG_NEW, '17.2'), text: `${PG_TAG} names PostgreSQL 17.2 and the database runs PostgreSQL 16.10, another release series; a move between release series is made only with U on the bot's Database screen` },
      { name: 'record on 15.x', prep: () => { fake.versions['sha256:pg-old'] = '15.8'; newBuild('postgres', PG_NEW, '16.11'); }, text: `${PG_TAG} names PostgreSQL 16.11 and the database runs PostgreSQL 15.8, another release series; a move between release series is made only with U on the bot's Database screen` },
      {
        name: 'a mongo digest for a postgres target',
        prep: () => {
          fake.images['sha256:pg-old'] = { id: 'sha256:pg-old', digests: [] };
          // NM75 names the service's pin by digest before the tag pull; the registry serves it apart from the container's image.
          fake.registry[PG_OLD] = { id: 'sha256:pg-old-registry', digests: [PG_OLD] };
          const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
          reg.instances.a.fleetDb.image = M_OLD;
          fs.writeFileSync(registryPath(), JSON.stringify(reg));
          newBuild('postgres', PG_NEW, '16.11');
        },
        text: `it runs mongo@sha256:${'a'.repeat(12)}, an image of another repository than ${PG_TAG}, so it was not moved`,
      },
      { name: 'an older build', prep: () => { fake.versions['sha256:pg-old'] = '16.11'; newBuild('postgres', PG_NEW, '16.10'); }, text: 'the tag names PostgreSQL 16.10, older than the PostgreSQL 16.11 it runs, so it was not moved' },
      { name: '16.9 to 16.10', prep: () => { fake.versions['sha256:pg-old'] = '16.9'; newBuild('postgres', PG_NEW, '16.10'); }, moved: true },
    ];
    for (const c of cases) {
      setup([{ id: 'a', main: {} }]);
      c.prep();
      await dbImageScheduleTick(at(19, 5, 0));
      if (c.moved) {
        expect(forced(), c.name).toEqual(['a/fleet-postgres']);
        continue;
      }
      expect(forced(), c.name).toEqual([]);
      expect(resultOf(names.main('a'))!.text, c.name).toBe(`A: ${names.main('a')} skipped: ${c.text}; it is tried at the next run`);
    }
    setup([{ id: 'a', mariadb: true }]);
    newBuild('mariadb', MA_NEW, '11.8.2');
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual([]);
    expect(resultOf(names.mariadb('a'))!.text).toBe(`A: ${names.mariadb('a')} skipped: mariadb:11 names MariaDB 11.8.2 and the database runs MariaDB 11.4.5, another release series; a move between release series is made only with U on the bot's Database screen; it is tried at the next run`);
  }, 60_000);
});

describe('NM74 the run against the backup slot and the setting', () => {
  it('12. a slot held when the run reaches the main and released later: the main moves in the same run after one wait line', async () => {
    setup([{ id: 'a', name: 'Aurora', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    Object.assign(DB_IMAGE_SCHEDULE_TIMING, { slotPollMs: 20 });
    expect(claimFleetBackupBusy('a')).toBe(true);
    let releasedAt = 0;
    setTimeout(() => { releasedAt = fake.calls.length; releaseFleetBackupBusy('a'); }, 150);
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['a/fleet-postgres']);
    expect(fake.calls.findIndex(c => c.includes('--force-recreate'))).toBeGreaterThanOrEqual(releasedAt);
    expect(lines.filter(l => l.startsWith('[DatabaseImages] Waiting for the backup'))).toEqual([`[DatabaseImages] Waiting for the backup of Aurora to finish before ${names.main('a')} (up to 15 minutes)`]);
    expect(resultOf(names.main('a'))!.outcome).toBe('updated');
  }, 30_000);

  it('12b. turned off while the run waits for the slot: the main is not moved after the slot frees, and the run stops', async () => {
    setup([{ id: 'a', name: 'Aurora', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    Object.assign(DB_IMAGE_SCHEDULE_TIMING, { slotPollMs: 20 });
    expect(claimFleetBackupBusy('a')).toBe(true);
    let put: any = null;
    setTimeout(() => { put = route('put', { enabled: false }); }, 60);
    const freed = setTimeout(() => releaseFleetBackupBusy('a'), 150);
    await dbImageScheduleTick(at(19, 5, 0));
    clearTimeout(freed);
    releaseFleetBackupBusy('a');
    expect(put).toMatchObject({ status: 200, body: { success: true, enabled: false, running: true } });
    expect(forced()).toEqual([]);
    expect(servicesOf('a')['fleet-postgres'].image).toBe(PG_OLD);
    expect(file()).toMatchObject({ enabled: false, lastRun: { state: 'stopped', stopReason: 'the setting was turned off during the run', results: [] } });
    expect(lines).toContain(`[DatabaseImages] The run stopped before ${names.main('a')}: the setting was turned off during the run; the databases not reached were left as they are`);
  }, 30_000);

  it('13. turned off during the run: no second step, stopped, and the PUT kept; an hour change lets it go on', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    let put: any = null;
    onReady(names.main('a'), () => { put = route('put', { enabled: false }); });
    await dbImageScheduleTick(at(19, 5, 0));
    expect(put).toMatchObject({ status: 200, body: { success: true, enabled: false, running: true } });
    expect(forced()).toEqual(['a/fleet-postgres']);
    expect(file()).toMatchObject({ enabled: false, hour: 5, lastRun: { state: 'stopped', stopReason: 'the setting was turned off during the run' } });
    expect(lines).toContain(`[DatabaseImages] The run stopped before ${names.main('b')}: the setting was turned off during the run; the databases not reached were left as they are`);

    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    onReady(names.main('a'), () => { put = route('put', { hour: 7 }); });
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['a/fleet-postgres', 'b/fleet-postgres']);
    expect(file()).toMatchObject({ enabled: true, hour: 7, lastRun: { state: 'done' } });
  }, 30_000);

  it('14. a start record that cannot be written: no docker call, one line over two ticks', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    fs.mkdirSync(`${settingFile()}.tmp`);
    // Day 25: the day a start record could not be written is kept in this process, and no other case runs on it.
    await dbImageScheduleTick(at(25, 5, 0));
    await dbImageScheduleTick(at(25, 5, 1));
    expect(fake.calls).toEqual([]);
    expect(lines.filter(l => l.startsWith('[DatabaseImages] The run of 2026-12-25 did not start: its record could not be saved ('))).toHaveLength(1);
    expect(lines.find(l => l.includes('did not start'))).toMatch(/; nothing was changed$/);
  }, 30_000);

  it('15. a broken setting file: no docker call, a copy kept, and GET answers 500', async () => {
    setup([{ id: 'a', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    fs.writeFileSync(settingFile(), '{"enabled": tru');
    await dbImageScheduleTick(at(19, 5, 0));
    expect(fake.calls).toEqual([]);
    expect(listCorruptCopies(settingFile()).length).toBe(1);
    const g = route('get');
    expect(g.status).toBe(500);
    expect(g.body.success).toBe(false);
    expect(g.body.error).toContain('The database image setting cannot be read (db-image-updates.json:');
  }, 30_000);

  it('16. a fallback that does not answer stops the run: the next database gets no step', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', mongo: true }]);
    newBuild('postgres', PG_NEW, '16.11', 'sha256:pg-new');
    newBuild('mongo', M_NEW, '7.0.14');
    fake.unready = [names.mongo('b')];
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['b/mongo', 'b/mongo']);
    expect(resultOf(names.mongo('b'))!.outcome).toBe('failed');
    expect(resultOf(names.mongo('b'))!.text).toContain('gave no answer either');
    expect(resultOf(names.main('a'))).toBeUndefined();
    expect(file().lastRun.state).toBe('stopped');
  }, 30_000);

  it('17. the op lock taken between the preview and the step: skipped with its text, and the next database moves', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11', 'sha256:pg-new');
    let release: () => void = () => {};
    let op: Promise<unknown> | null = null;
    const before = fake.extra;
    let done = false;
    fake.extra = (cmd, args, stdin) => {
      if (!done && args[0] === 'run' && args.includes('--version') && args.includes(PG_NEW)) {
        done = true;
        op = containerManager.withLoggedExternalBotOp('a', 'restart', () => new Promise<{ success: boolean }>(r => { release = () => r({ success: true }); }));
      }
      return before?.(cmd, args, stdin);
    };
    try {
      await dbImageScheduleTick(at(19, 5, 0));
    } finally {
      release();
      await op;
    }
    expect(forced()).toEqual(['b/fleet-postgres']);
    expect(resultOf(names.main('a'))!.text).toBe(`A: ${names.main('a')} skipped: the operation 'restart' is running on this bot; it is tried at the next run`);
    expect(resultOf(names.main('b'))!.outcome).toBe('updated');
    expect(file().lastRun.state).toBe('done');
  }, 30_000);
});

describe('NM74 the dump and the step', () => {
  it('11. a backup tick while the image step holds the slot takes no dump; the next tick takes it', async () => {
    setup([{ id: 'b1', main: {} }]);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL });
    newBuild('postgres', PG_NEW, '16.11');
    const fb = await import('../../src/instance/fleetBackup');
    let tick: () => void = () => {};
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { tick = fn; return 0; }) as unknown as typeof setInterval);
    fb.startFleetBackupScheduler();
    spy.mockRestore();
    fb.stopFleetBackupScheduler();
    const attempted = () => {
      const s = fb.fleetBackupStatus(containerManager.getBot('b1')!).main!;
      return s.lastFile !== null || s.lastError !== null;
    };
    let heldDuringTick = false;
    let tickDone: Promise<void> | null = null;
    Object.assign(DB_IMAGE_TIMING, { readyMs: 3000, pauseMs: 400 });
    const before = fake.extra;
    let first = true;
    fake.extra = (cmd, args, stdin) => {
      if (first && args[0] === 'exec' && args[1] === names.main('b1') && args.includes('pg_isready') && fake.containers[names.main('b1')]?.imageId === 'sha256:postgres-16.11') {
        first = false;
        heldDuringTick = isFleetBackupBusy('b1');
        tick();
        tickDone = (async () => { while (fb.isTickRunning()) await new Promise(r => setTimeout(r, 10)); })();
        return { code: 1, out: '', err: 'no response' };
      }
      return before?.(cmd, args, stdin);
    };
    await dbImageScheduleTick(at(19, 5, 0));
    await tickDone;
    expect(heldDuringTick).toBe(true);
    expect(resultOf(names.main('b1'))!.outcome).toBe('updated');
    expect(attempted()).toBe(false);
    expect(isFleetBackupBusy('b1')).toBe(false);
    tick();
    await new Promise(r => setTimeout(r, 20));
    while (fb.isTickRunning()) await new Promise(r => setTimeout(r, 10));
    expect(attempted()).toBe(true);
  }, 30_000);
});

describe('NM74 a shutdown during the run', () => {
  it('10. after the first step no second step; the record stays running; a fresh process reads it as cut short and runs nothing', async () => {
    setup([{ id: 'a', main: {} }, { id: 'b', main: {} }]);
    newBuild('postgres', PG_NEW, '16.11');
    onReady(names.main('a'), () => containerManager.beginShutdown());
    await dbImageScheduleTick(at(19, 5, 0));
    expect(forced()).toEqual(['a/fleet-postgres']);
    expect(file().lastRun).toMatchObject({ state: 'running', results: [{ container: names.main('a'), outcome: 'updated' }] });
    expect(lines).toContain(`[DatabaseImages] The run stopped before ${names.main('b')}: the manager is shutting down; the databases not reached are tried at the next run`);
    vi.resetModules();
    const fresh = await import('../../src/instance/dbImageSchedule');
    const status = fresh.dbImageStatus(at(19, 5, 10));
    expect(status.ok && status.value).toMatchObject({ running: false, lastRun: { state: 'running' } });
    const n = fake.calls.length;
    await fresh.dbImageScheduleTick(at(19, 5, 10));
    expect(fake.calls.length).toBe(n);
  }, 30_000);
});
