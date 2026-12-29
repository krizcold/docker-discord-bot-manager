import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-12, the Stop of a bot: its app goes and the container of its recorded database stays, and what is said of the
// database is what docker answered. The real containerManager, dockerClient and casaos/api run; docker is nm72-fake.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-12-stop-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', listFails: false };
});

vi.mock('child_process', async (importOriginal) => {
  const mod: any = (await import('./nm72-fake')).childProcessMock(await importOriginal());
  const { withDumpHolder } = await import('./dump-fake');
  const { EventEmitter } = require('events') as typeof import('events');
  const { PassThrough } = require('stream') as typeof import('stream');
  const pgDump = () => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setTimeout(() => {
      child.stdout.end('PGDMP');
      child.stderr.end('');
      setImmediate(() => child.emit('close', 0));
    }, 1);
    return child;
  };
  const spawn = withDumpHolder((cmd, args, opts) => (args.includes('pg_dump') ? pgDump() : mod.spawn(cmd, args, opts)));
  return { ...mod, spawn, default: { ...mod, spawn } };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => (h.listFails ? null : Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service })));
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
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo,
    readSourceHead: async () => h.head,
    fetchSourceHeld,
    fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./migrate-fake')).hookMock(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));
vi.mock('../../src/instance/backupCheck', async (o) => ({ ...(await o<typeof import('../../src/instance/backupCheck')>()), runTestRestore: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { dispatch } from '../../src/cli/commands';
import { parseArgs } from '../../src/cli/args';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { databaseDown, watchDatabase } from '../../src/instance/dbWatch';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { provisionManagedRoles } from '../../src/instance/fleetReplication';
import { reconcileMaintenance, resetMaintenanceState } from '../../src/instance/maintenance';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { COMPANION_URL, FLEET_DB, m, resetMigrate, SMDB } from './migrate-fake';
import { composeCalls, fake, resetFake } from './nm72-fake';
import { realNow, setNow, startedWithTick, tickOnce } from './nm2-harness';

const DB = FLEET_DB.containerName;
const LONG = 60_000;
const MODES = ['docker', 'casaos'] as const;
const NOT_UP = 'Its database is not running, so nothing is backed up until the bot is started';
const UNSURE_KEPT = "Can't confirm whether its database runs: docker did not answer";
const UNSURE_BOTH = "Can't confirm that its database is stopped: docker did not answer";

const registryPath = path.join(h.dir, 'instances.json');
const registry = (): any => JSON.parse(fs.readFileSync(registryPath, 'utf-8'));
const stored = (): any => registry().instances.b1;
const patchRecord = (patch: Record<string, unknown>) => {
  const reg = registry();
  Object.assign(reg.instances.b1, patch);
  fs.writeFileSync(registryPath, JSON.stringify(reg));
};
const composeFile = (mode = h.mode) => (mode === 'casaos' ? path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml') : path.join(h.dir, 'bots', 'b1', 'docker-compose.yml'));
const services = (): Record<string, any> => YAML.parse(fs.readFileSync(composeFile(), 'utf-8')).services;
const running = () => Object.keys(fake.containers).filter(n => fake.containers[n].state === 'running');
const apps = () => running().filter(n => n !== DB);
/** The containers named to `docker stop` since `from`. */
const stops = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('stop ')).map(c => c.split(' ').pop());
const composeAll = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('compose '));
const dumps = () => { const dir = path.join(h.dir, 'backups', 'b1', 'fleet-postgres'); return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.dump')) : []; };

function writeBot(over: Record<string, unknown> = {}, env: Record<string, string> = { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL }): void {
  fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
  fs.writeFileSync(registryPath, JSON.stringify({ instances: { b1: {
    id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
    envVars: {}, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
    fleetDb: { ...FLEET_DB, password: 'pw' }, ...over,
  } } }));
  envManager.setEnvVars('b1', env);
}
async function startedBot(): Promise<void> {
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
  expect(apps().length).toBeGreaterThan(0);
}
/** b1 with its app and its database running. */
async function databaseBot(): Promise<void> {
  writeBot();
  await startedBot();
  expect(running()).toContain(DB);
}
/** The same containers, with the database recorded as a live copy. */
async function copyBot(): Promise<void> {
  await databaseBot();
  patchRecord({ fleetDb: undefined, fleetDbReplica: { ...FLEET_DB, slot: 's1', primaryHost: 'main.example', primaryPort: 5432, publicHost: 'copy.example', hostPort: 15432, seededAt: 0 } });
}
async function plainBot(): Promise<void> {
  writeBot({ fleetDb: undefined }, { DATA_BACKEND: 'file' });
  await startedBot();
}
/** A bot whose generated compose has a mongo database that no record names; answers the container's name. */
async function mongoBot(): Promise<string> {
  fs.rmSync(path.join(h.repo, 'docker-compose.yml'));
  fs.writeFileSync(path.join(h.repo, 'package.json'), JSON.stringify({ name: 'g', dependencies: { mongodb: '6.0.0' } }));
  writeBot({ fleetDb: undefined, sourceUrl: 'https://github.com/x/generated-bot' }, {});
  await startedBot();
  const name = services().mongo.container_name;
  expect(running()).toContain(name);
  return name;
}

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'post', route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params: { id: 'b1' }, query: {}, body }, res);
  return { status: res.statusCode, body: res.body };
}
const stop = (body?: unknown) => call('post', '/:id/stop', body);
const BOTH = { database: true };
const databaseUp = async () => (await call('get', '/')).body.bots[0].databaseUp;
const told = () => { const { outcome, text } = stored().lastWork; return { outcome, text }; };

/** `docker stop` as docker does it: nm72-fake.ts answers it and leaves the container. */
const dockerStops = (refused: string[] = []) => {
  fake.extra = (cmd, args) => {
    if (cmd !== 'docker' || args[0] !== 'stop') return undefined;
    const name = args[args.length - 1];
    fake.calls.push(args.join(' '));
    if (fake.containers[name] && !refused.includes(name)) fake.containers[name].state = 'exited';
    return { code: 0, out: name, err: '' };
  };
};
/** A compose down that leaves the database's container. */
const downLeavesDatabase = () => {
  fake.extra = (cmd, args) => {
    if (cmd !== 'docker' || args[0] !== 'compose' || !args.includes('down')) return undefined;
    for (const n of Object.keys(fake.containers)) if (n !== DB) delete fake.containers[n];
    return { code: 0, out: '', err: '' };
  };
};

beforeEach(() => {
  resetFake();
  resetMigrate();
  resetHolder();
  Object.assign(h, { mode: 'docker', listFails: false });
  for (const left of ['bots', 'DATA', 'backups', 'work-logs', 'instances.json', 'active-ops.json']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  fs.rmSync(path.join(h.repo, 'package.json'), { force: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM node:24\n');
  fake.images['postgres:16-alpine'] = { id: 'sha256:pg', digests: [] };
  fake.images['mongo:7'] = { id: 'sha256:m1', digests: [] };
  containerManager.START_DB_READY.deadlineMs = 200;
  containerManager.START_DB_READY.pauseMs = 1;
  // What the login reads know of the database container is what docker shows.
  Object.defineProperty(m.sidecar, DB, { get: () => fake.containers[DB]?.state === 'running', enumerable: true, configurable: true });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterEach(() => { realNow(); vi.restoreAllMocks(); });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each(MODES)('M10-12 1, 2 and 4: Stop of a bot with a database (%s mode)', (mode) => {
  it.each([['no body', undefined], ['an empty body', {}], ['database: false', { database: false }]])('1. %s: the app goes, the database keeps its container and runs', async (_name, body) => {
    h.mode = mode;
    await databaseBot();
    const db = { ...fake.containers[DB] };
    const from = fake.calls.length;
    m.events = [];
    const r = await stop(body);
    expect(r).toMatchObject({ status: 200, body: { success: true, bot: { id: 'b1', status: 'stopped' } } });
    expect(Object.keys(r.body)).toEqual(['success', 'bot']);
    expect(apps()).toEqual([]);
    expect(fake.containers[DB]).toEqual(db);
    expect(composeCalls(from, 'down')).toEqual([]);
    expect(composeCalls(from, 'stop')).toEqual([]);
    expect(stored().status).toBe('stopped');
    expect(stored().maintenance).toBeUndefined();
    expect(m.events).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 was stopped. Its database keeps running.' });
    expect(await databaseUp()).toBe(true);
  }, LONG);

  it('2. { database: true }: both go, and the list says so at once', async () => {
    h.mode = mode;
    await databaseBot();
    await containerManager.syncContainerStates();
    expect(await databaseUp()).toBe(true);
    const r = await stop(BOTH);
    expect(r).toMatchObject({ status: 200, body: { success: true } });
    expect(r.body).not.toHaveProperty('warning');
    expect(running()).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 and its database were stopped.' });
    expect(await databaseUp()).toBe(false);
  }, LONG);

  it('4. a live copy is told as a copy, and stays or goes the same way', async () => {
    h.mode = mode;
    await copyBot();
    const copy = { ...fake.containers[DB] };
    expect((await stop()).status).toBe(200);
    expect(apps()).toEqual([]);
    expect(fake.containers[DB]).toEqual(copy);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 was stopped. Its copy of the database keeps running.' });
    await copyBot();
    expect((await stop(BOTH)).status).toBe(200);
    expect(running()).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 and its copy of the database were stopped.' });
  }, LONG);
});

describe('M10-12 2: a bot that is stopped already', () => {
  it('keeps its database at { database: true }, and a Start and that Stop bring both down', async () => {
    await databaseBot();
    await stop();
    const before = stored().lastWork;
    const from = fake.calls.length;
    expect(await stop(BOTH)).toEqual({ status: 400, body: { success: false, error: 'Bot is not running' } });
    expect(running()).toEqual([DB]);
    expect([...composeAll(from), ...stops(from)]).toEqual([]);
    expect(stored().lastWork).toEqual(before);
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect((await stop(BOTH)).status).toBe(200);
    expect(running()).toEqual([]);
  }, LONG);
});

describe('M10-12 3: a database field that is not a boolean', () => {
  it.each([['yes'], [1], [null], ['true']])('%j answers 400 and stops nothing', async (database) => {
    await databaseBot();
    const all = running();
    const from = fake.calls.length;
    expect(await stop({ database })).toEqual({ status: 400, body: { success: false, error: 'database must be true or false' } });
    expect(running()).toEqual(all);
    expect(fake.calls.slice(from)).toEqual([]);
    expect(stored()).toMatchObject({ status: 'running', lastWork: { kind: 'start' } });
  }, LONG);
});

describe('M10-12 5 and 6: a bot without a recorded database', () => {
  it.each([['without the field', undefined], ['with it', BOTH]])('5. a database of a generated compose stops with the bot, %s', async (_name, body) => {
    const mongo = await mongoBot();
    expect((await stop(body)).status).toBe(200);
    expect(running()).toEqual([]);
    expect(fake.containers[mongo]).toBeUndefined();
    expect(told()).toEqual({ outcome: 'good', text: 'B1 was stopped.' });
    await containerManager.syncContainerStates();
    expect(stored().status).toBe('stopped');
    expect((await call('get', '/')).body.bots[0]).toMatchObject({ containersLive: [], databaseUp: null });
  }, LONG);

  it('5. beside a recorded database that stays, it goes', async () => {
    await databaseBot();
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services.store = { image: 'mongo:7', container_name: 'b1-store', labels: { 'managed-by': 'discord-bot-manager', 'service-type': 'database' } };
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    fake.containers['b1-store'] = { ...fake.containers[DB], service: 'store' };
    expect((await stop()).status).toBe(200);
    expect(running()).toEqual([DB]);
  }, LONG);

  it.each([['without the field', undefined], ['with it', BOTH]])("6. a bot without any keeps today's call and text, %s", async (_name, body) => {
    await plainBot();
    const from = fake.calls.length;
    const r = await stop(body);
    expect(r.status).toBe(200);
    expect(r.body).not.toHaveProperty('warning');
    expect(composeAll(from).map(c => c.split(' ').at(-1))).toEqual(['down']);
    expect(fake.calls.slice(from).filter(c => c.startsWith('inspect '))).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 was stopped.' });
    expect(await databaseUp()).toBeNull();
  }, LONG);
});

describe('M10-12 7: what docker says of the database after the stop', () => {
  it('kept, and it did not run before: good, with a warning', async () => {
    await databaseBot();
    fake.containers[DB].state = 'exited';
    const r = await stop();
    expect(r).toMatchObject({ status: 200, body: { success: true, warning: NOT_UP } });
    expect(told()).toEqual({ outcome: 'good', text: `B1 was stopped. ${NOT_UP}.` });
    expect(await databaseUp()).toBe(false);
  }, LONG);

  it('kept, and docker does not answer: good, with a warning, and the list keeps the last answer', async () => {
    await databaseBot();
    await containerManager.syncContainerStates();
    fake.silent = ['inspect'];
    const r = await stop();
    expect(r).toMatchObject({ status: 200, body: { success: true, warning: UNSURE_KEPT } });
    expect(told()).toEqual({ outcome: 'good', text: `B1 was stopped. ${UNSURE_KEPT}.` });
    expect(await databaseUp()).toBe(true);
  }, LONG);

  it('to stop too, and it still runs: bad, and the bot reads stopped', async () => {
    await databaseBot();
    downLeavesDatabase();
    const r = await stop(BOTH);
    expect(r).toEqual({ status: 400, body: { success: false, error: `the bot is stopped, but the container ${DB} of its database still runs` } });
    expect(told()).toEqual({ outcome: 'bad', text: `B1 could not be stopped with its database: its container ${DB} still runs.` });
    expect(stored().status).toBe('stopped');
    expect(await databaseUp()).toBe(true);
  }, LONG);

  it('to stop too, and docker does not answer: unsure', async () => {
    await databaseBot();
    fake.silent = ['inspect'];
    const r = await stop(BOTH);
    expect(r).toMatchObject({ status: 200, body: { success: true, warning: UNSURE_BOTH } });
    expect(r.body).not.toHaveProperty('unsure');
    expect(told()).toEqual({ outcome: 'unsure', text: `B1 was stopped. ${UNSURE_BOTH}.` });
  }, LONG);

  it('a status that cannot be recorded is told beside it', async () => {
    await databaseBot();
    fake.containers[DB].state = 'exited';
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      const b1 = String(file).endsWith('instances.json') ? JSON.parse(String(data)).instances.b1 : null;
      if (b1?.status === 'stopped') throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    expect((await stop()).body.warning).toBe(`${NOT_UP}. The containers were stopped, but the status could not be recorded: ENOSPC`);
  }, LONG);
});

describe('M10-12: a compose call that does not take every container of the app', () => {
  /** A container of the project that the compose file does not name any more. */
  const orphan = () => { fake.containers['b1-old-1'] = { ...fake.containers[DB], service: 'old' }; };

  it.each(MODES)('a container that the compose file does not name is stopped by its name (%s mode)', async (mode) => {
    h.mode = mode;
    await databaseBot();
    orphan();
    dockerStops();
    const from = fake.calls.length;
    expect((await stop()).status).toBe(200);
    expect(stops(from)).toEqual(['b1-old-1']);
    expect(running()).toEqual([DB]);
  }, LONG);

  it('one that stays fails the stop, and the bot reads running', async () => {
    await databaseBot();
    orphan();
    dockerStops(['b1-old-1']);
    expect(await stop()).toEqual({ status: 400, body: { success: false, error: 'The stop failed: 1 container of the project still run' } });
    expect(stored().status).toBe('running');
    expect(running()).toContain(DB);
  }, LONG);

  it('a stop of both whose compose down fails leaves the bot running, so Stop can be pressed again', async () => {
    await databaseBot();
    fake.extra = (cmd, args) => (cmd === 'docker' && args.includes('down') ? { code: 1, out: '', err: 'down failed' } : undefined);
    const from = fake.calls.length;
    expect((await stop(BOTH)).body.error).toBe('The stop failed: 1 container of the project still run (Docker command failed: down failed)');
    expect(stops(from)).toEqual([]);
    expect(stored().status).toBe('running');
    fake.extra = null;
    expect((await stop(BOTH)).status).toBe(200);
    expect(running()).toEqual([]);
  }, LONG);
});

describe.each(MODES)('M10-12 8: the compose file of a bot recorded as running is lost (%s mode)', (mode) => {
  let app: string[] = [];
  beforeEach(async () => {
    h.mode = mode;
    await databaseBot();
    app = apps();
    dockerStops();
    // Without the file of the CasaOS app the manager reads the one it built.
    for (const mode of MODES) fs.rmSync(composeFile(mode), { force: true });
  }, LONG);

  it('kept: the app is stopped by name, and docker is never asked to stop the database', async () => {
    const from = fake.calls.length;
    expect((await stop()).status).toBe(200);
    expect(stops(from)).toEqual(app);
    expect(composeAll(from)).toEqual([]);
    expect(running()).toEqual([DB]);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 was stopped. Its database keeps running.' });
    expect(stored().status).toBe('stopped');
  }, LONG);

  it('both: each is stopped by name', async () => {
    const from = fake.calls.length;
    expect((await stop(BOTH)).status).toBe(200);
    expect(stops(from)).toEqual([...app, DB]);
    expect(composeAll(from)).toEqual([]);
    expect(running()).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 and its database were stopped.' });
  }, LONG);

  it('docker gives no list: nothing is stopped', async () => {
    h.listFails = true;
    const all = running();
    const from = fake.calls.length;
    expect(await stop()).toEqual({ status: 400, body: { success: false, error: containerManager.STOP_UNSEEN } });
    expect([...stops(from), ...composeAll(from)]).toEqual([]);
    expect(running()).toEqual(all);
    expect(stored().status).toBe('running');
  }, LONG);

  it('a step stops both by name and fails when one of them stays', async () => {
    dockerStops([DB]);
    expect(await containerManager.stopBot('b1', { step: true })).toEqual({ success: false, error: 'The stop failed: 1 container of the project still run' });
    dockerStops();
    const from = fake.calls.length;
    expect(await containerManager.stopBot('b1', { step: true })).toEqual({ success: true });
    expect(stops(from)).toEqual([DB]);
    expect(running()).toEqual([]);
  }, LONG);

  it('a Restart never names the database', async () => {
    const from = fake.calls.length;
    await containerManager.restartBot('b1');
    expect(stops(from)).toEqual(app);
    expect(fake.containers[DB].state).toBe('running');
  }, LONG);
});

describe('M10-12 8: a compose file that does not read', () => {
  it('kept: the app is stopped by name and no compose call is made', async () => {
    await databaseBot();
    const app = apps();
    dockerStops();
    fs.writeFileSync(composeFile(), 'services: [unclosed\n  : :');
    const from = fake.calls.length;
    expect((await stop()).status).toBe(200);
    expect(stops(from)).toEqual(app);
    expect(composeAll(from)).toEqual([]);
    expect(running()).toEqual([DB]);
  }, LONG);
});

describe('M10-12 9 to 11: what goes on with a stopped bot whose database runs', () => {
  it('9. Back up now and the hourly backup both write a dump', async () => {
    await databaseBot();
    await stop();
    await tickOnce(fleetBackup, startedWithTick(fleetBackup));
    const [scheduled, ...more] = dumps();
    expect(scheduled).toMatch(/\.dump$/);
    expect(more).toEqual([]);
    expect(await fleetBackup.backupNow('b1')).toMatchObject({ success: true, file: expect.not.stringMatching(scheduled) });
    expect(dumps()).toHaveLength(2);
  }, LONG);

  it.each([['runs', undefined], ['was stopped too', BOTH]])('10. the database watch starts nothing and raises no alert while the database %s', async (_name, body) => {
    await databaseBot();
    await stop(body);
    const before = running();
    const from = fake.calls.length;
    const now = Date.now();
    for (const minute of [0, 1, 2]) {
      setNow(now + minute * 60_000);
      await watchDatabase('b1', () => true);
    }
    expect(composeAll(from)).toEqual([]);
    expect(running()).toEqual(before);
    expect(databaseDown('b1')).toBeNull();
    expect(stored().fleetBackupAlerts).toBeUndefined();
  }, LONG);

  it('11. the state check sets up the roles and gives no order, and the reconciler leaves the bot stopped', async () => {
    await databaseBot();
    await stop();
    resetMaintenanceState();
    m.events = [];
    vi.mocked(provisionManagedRoles).mockClear();
    const from = fake.calls.length;
    await reconcileMaintenance();
    await containerManager.syncContainerStates();
    expect(vi.mocked(provisionManagedRoles)).toHaveBeenCalledTimes(1);
    expect(m.events.filter(e => e !== 'login-read')).toEqual([]);
    expect(composeAll(from)).toEqual([]);
    expect(stored().status).toBe('stopped');
    expect(stored().maintenance).toBeUndefined();
    const [row] = (await call('get', '/')).body.bots;
    expect(row).toMatchObject({ status: 'stopped', servicesUp: [], containersLive: [], databaseUp: true, activeOp: null });
  }, LONG);
});

describe('M10-12 12: databaseUp', () => {
  it('is what the last listing said of the recorded container, in the list and in the push', async () => {
    const pushed: any[] = [];
    containerManager.setContainerBroadcast((type: string, data: any) => { if (type === 'bots:checked') pushed.push(data.b1.databaseUp); });
    await databaseBot();
    await containerManager.syncContainerStates();
    expect(await databaseUp()).toBe(true);
    fake.containers[DB].state = 'exited';
    await containerManager.syncContainerStates();
    expect(await databaseUp()).toBe(false);
    h.listFails = true;
    fake.containers[DB].state = 'running';
    await containerManager.syncContainerStates();
    expect(await databaseUp()).toBe(false);
    h.listFails = false;
    delete fake.containers[DB];
    await containerManager.syncContainerStates();
    expect(await databaseUp()).toBe(false);
    patchRecord({ fleetDb: undefined });
    expect(await databaseUp()).toBeNull();
    await containerManager.syncContainerStates();
    expect(await databaseUp()).toBeNull();
    expect(pushed).toEqual([true, false, false, null]);
  }, LONG);
});

describe('M10-12 13: the stop that a restore, a migration and Off use', () => {
  it.each<[string, () => Promise<{ success: boolean }>]>([
    ['a step of another bot', () => containerManager.stopBot('b1', { step: true })],
    ['a stop under a held lock', () => containerManager.withExternalBotOp('b1', 'migrate', () => containerManager.stopBotInOp('b1', 'migrate'))],
  ])('%s takes the whole project down, live copy included, and a start brings it back', async (_name, run) => {
    await copyBot();
    const from = fake.calls.length;
    const before = stored().lastWork;
    expect(await run()).toEqual({ success: true });
    expect(composeAll(from).map(c => c.split(' ').at(-1))).toEqual(['down']);
    expect(running()).toEqual([]);
    expect(stored().lastWork).toEqual(before);
    // A bot with a copy starts only with a join code, which is not looked at here.
    patchRecord({ fleetDbReplica: undefined, fleetDb: { ...FLEET_DB, password: 'pw' } });
    expect(await containerManager.startBot('b1', { step: true })).toMatchObject({ success: true });
    expect(running()).toContain(DB);
  }, LONG);

  it('and a database that stays fails such a stop, as before', async () => {
    await databaseBot();
    downLeavesDatabase();
    expect(await containerManager.stopBot('b1', { step: true })).toEqual({ success: false, error: 'The stop failed: 1 container of the project still run' });
    expect(stored().status).toBe('running');
  }, LONG);
});

describe('M10-12 17: dbm bots stop', () => {
  it.each<[string[], unknown]>([[['bots', 'stop', 'b1'], undefined], [['bots', 'stop', '--with-database', 'b1'], { database: true }]])('%j', async (argv, body) => {
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const sent: unknown[] = [];
    const client = { request: async (method: string, route: string, opts: { body?: unknown }) => { sent.push([method, route, opts.body]); return { ok: true, status: 200, body: { success: true } }; } };
    const { positionals, flags } = parseArgs(argv);
    await dispatch(client as any, positionals, flags);
    expect(sent).toEqual([['POST', '/api/bots/b1/stop', body]]);
  });
});
