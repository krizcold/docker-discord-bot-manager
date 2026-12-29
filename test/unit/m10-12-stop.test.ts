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
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', listFails: false, sent: [] as string[], pushed: [] as Array<{ type: string; data: any }>, passGate: null as Promise<void> | null, readGate: null as Promise<void> | null, dumpGate: null as Promise<void> | null, psqlHangs: false };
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
    void Promise.resolve(h.dumpGate).then(() => setTimeout(() => {
      child.stdout.end('PGDMP');
      child.stderr.end('');
      setImmediate(() => child.emit('close', 0));
    }, 1));
    return child;
  };
  const silent = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true });
  const spawn = withDumpHolder((cmd, args, opts) => (args.includes('pg_dump') ? pgDump() : h.psqlHangs && args.includes('psql') ? silent() : mod.spawn(cmd, args, opts)));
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
    listBotContainers: async () => { const seen = listing(); await h.passGate; return seen; },
    listBotContainersAsync: async () => { const seen = listing(); await h.readGate; return seen; },
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
    imageState: async () => 'present',
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: unknown) => { h.sent.push(type); h.pushed.push({ type, data }); } }));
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
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createElement } from 'react';
import YAML from 'yaml';
import { dispatch } from '../../src/cli/commands';
import { parseArgs } from '../../src/cli/args';
import { createApp, offersDatabaseStop, offersStop } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { databaseDown, watchDatabase } from '../../src/instance/dbWatch';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { isFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { removeFleetReplica } from '../../src/instance/fleetReplica';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { provisionManagedRoles } from '../../src/instance/fleetReplication';
import { SWITCH_TIMING } from '../../src/instance/fleetSwitch';
import { reconcileMaintenance, resetMaintenanceState, runMaintenanceOrder } from '../../src/instance/maintenance';
import { stopBoth } from '../../src/instance/stopTexts';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { fakeClient, ok, script } from './m1-fake';
import { COMPANION_URL, FLEET_DB, m, resetMigrate, SETTLED, SMDB } from './migrate-fake';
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
  // The bot says that it is online, which ends the wait after its start.
  await vi.waitFor(() => { recordReport('b1', 'online'); expect(stored()).not.toHaveProperty('onlineWait'); }, { timeout: 15_000, interval: 1 });
  forgetReport('b1');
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
  Object.assign(h, { mode: 'docker', listFails: false, sent: [], pushed: [], passGate: null, readGate: null, dumpGate: null, psqlHangs: false });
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
  it('a Start and a Stop with { database: true } bring both down', async () => {
    await databaseBot();
    await stop();
    expect(running()).toEqual([DB]);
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

  it('kept, and docker does not answer about the container: good, with a warning, and the list has what its listing says', async () => {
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

// M10-12D: the stop of the database of a bot that does not run.

const COPY = 'b1-fleet-postgres-replica';
const ALONE = { database: true, botStopped: true };
const SLOT = 'A backup of its database or another work on it is running, so nothing was stopped; try again when that has ended';
const REPL = { role: 'smdb_join', password: 'pw', slot: 's', publicHost: 'Main.example', certHost: 'main.example', hostPort: 15432 };
type Hook = NonNullable<typeof fake.extra>;
const hooks = (...list: Hook[]) => { fake.extra = (cmd, args, stdin) => { for (const f of list) { const r = f(cmd, args, stdin); if (r) return r; } return undefined; }; };
const refusal = (status: number, error: string) => ({ status, body: { success: false, error } });

/** b1 after a Stop without the tick: only its database runs. */
async function stoppedBot(patch: Record<string, unknown> = {}): Promise<void> {
  await databaseBot();
  expect((await stop()).status).toBe(200);
  if (Object.keys(patch).length > 0) patchRecord(patch);
  expect(running()).toEqual([DB]);
  h.sent = [];
}
const REPLICA = { ...FLEET_DB, slot: 's1', primaryHost: 'main.example', primaryPort: 5432, publicHost: 'copy.example', hostPort: 15433, seededAt: 0 };
async function stoppedPair(): Promise<void> {
  await stoppedBot({ fleetDbReplica: { ...REPLICA, containerName: COPY } });
  fake.containers[COPY] = { ...fake.containers[DB], service: 'fleet-postgres-replica' };
}
/** A compose down that takes only these containers. */
const downTakes = (...gone: string[]): Hook => (cmd, args) => {
  if (cmd !== 'docker' || args[0] !== 'compose' || !args.includes('down')) return undefined;
  fake.calls.push(args.join(' '));
  for (const n of gone) delete fake.containers[n];
  return { code: 0, out: '', err: '' };
};
/** Nothing went to docker that stops a container. */
const untouched = (from: number) => expect([...composeAll(from), ...stops(from)]).toEqual([]);
/** What a refused or failed stop leaves: the outcome of before. */
const kept = () => { const before = JSON.stringify(stored().lastWork); return () => expect(JSON.stringify(stored().lastWork)).toBe(before); };

describe.each(MODES)('M10-12D 64, 65 and 66: the database of a stopped bot (%s mode)', (mode) => {
  beforeEach(() => { h.mode = mode; });

  it.each([['with the flag alone', BOTH], ['with both fields', ALONE]])('64. %s it stops, and what is left equals a stop of both', async (_name, body) => {
    const left = () => { const { lastWork: _w, updatedAt: _u, lastStartAt: _s, ...record } = containerManager.getBot('b1')!; return { record, containers: fake.containers }; };
    await databaseBot();
    expect((await stop(BOTH)).status).toBe(200);
    const both = structuredClone(left());
    await stoppedBot();
    const from = fake.calls.length;
    const r = await stop(body);
    expect(r).toMatchObject({ status: 200, body: { success: true, bot: { id: 'b1', status: 'stopped' } } });
    expect(Object.keys(r.body)).toEqual(['success', 'bot']);
    expect(composeCalls(from, 'down')).toHaveLength(1);
    expect(composeAll(from)).toHaveLength(1);
    expect(stops(from)).toEqual([]);
    expect(await databaseUp()).toBe(false);
    expect(stored().lastWork).toMatchObject({ kind: 'stop', by: 'person', outcome: 'good', text: 'The database of B1 was stopped.', steps: [], log: true });
    expect(containerManager.workLogOf('b1', 'last')!.lines!.map(l => l.message)).toContain(`[Stop] The bot does not run; stopping ${DB}...`);
    expect(h.sent).toEqual(['bot:stopped']);
    expect(left()).toEqual(both);
  }, LONG);

  it('65a. a live copy alone is told as a copy', async () => {
    await stoppedBot({ fleetDb: undefined, fleetDbReplica: REPLICA });
    expect((await stop(BOTH)).status).toBe(200);
    expect(running()).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: 'The copy of the database of B1 was stopped.' });
    expect(await stop(BOTH)).toEqual(refusal(400, 'The bot and its copy of the database are stopped already'));
  }, LONG);

  it('66. with the compose file lost it is stopped by its exact name, and no other name goes to docker', async () => {
    await stoppedBot();
    for (const each of MODES) fs.rmSync(composeFile(each), { force: true });
    dockerStops();
    const from = fake.calls.length;
    expect((await stop(BOTH)).status).toBe(200);
    expect(stops(from)).toEqual([DB]);
    expect(composeAll(from)).toEqual([]);
    expect(running()).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: 'The database of B1 was stopped.' });
  }, LONG);
});

describe('M10-12D 65b: a bot with a main and a copy', () => {
  const PAIR = 'The database of B1 and its copy of another database';
  it('both go', async () => {
    await stoppedPair();
    expect((await stop(BOTH)).status).toBe(200);
    expect(running()).toEqual([]);
    expect(told()).toEqual({ outcome: 'good', text: `${PAIR} are stopped.` });
    expect(await stop(BOTH)).toEqual(refusal(400, 'The bot and its databases are stopped already'));
  }, LONG);
  it.each([[[DB], [COPY], `${COPY} still runs`, true], [[COPY], [DB], `${DB} still runs`, true], [[], [DB, COPY], `${DB} and ${COPY} still run`, true]])('%j go: every one that stays is named', async (gone, left, names, up) => {
    await stoppedPair();
    hooks(downTakes(...gone));
    expect(await stop(BOTH)).toEqual(refusal(400, `Its database and its copy of another database could not both be stopped: ${names}`));
    expect(told()).toEqual({ outcome: 'bad', text: `${PAIR} could not both be stopped: ${names}.` });
    expect(running().sort()).toEqual([...left].sort());
    expect(await databaseUp()).toBe(up);
  }, LONG);
  it.each([[DB], [COPY]])('%s gives no answer afterwards, or before', async (silent) => {
    await stoppedPair();
    let asked = 0;
    const mute = (since: number): Hook => (_cmd, args) => (args[0] === 'inspect' && args.at(-1) === silent && ++asked > since ? { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } : undefined);
    hooks(mute(1));
    expect(await stop(BOTH)).toEqual(refusal(400, "Can't confirm that its database and its copy of another database are stopped: docker did not answer"));
    expect(told()).toEqual({ outcome: 'unsure', text: `Can't confirm that ${PAIR.replace('The', 'the')} are stopped: docker did not answer.` });
    // The other one was gone already.
    expect(await stop(BOTH)).toEqual(refusal(400, 'Docker did not say whether its databases run, so nothing was stopped'));
    expect(told()).toEqual({ outcome: 'bad', text: `${PAIR} could not be stopped: docker did not say whether they run, so nothing was stopped.` });
  }, LONG);
});

describe('M10-12D 67 to 72: what the stop of the database leaves alone, and how it ends', () => {
  it.each([[undefined], [{}], [{ database: false }], [{ database: false, botStopped: true }]])('67. %j on a stopped bot answers as before and asks docker for the listing alone', async (body) => {
    await stoppedBot();
    const same = kept();
    const from = fake.calls.length;
    expect(await stop(body)).toEqual(refusal(400, 'Bot is not running'));
    expect(fake.calls.slice(from)).toEqual([]);
    expect(running()).toEqual([DB]);
    same();
  }, LONG);

  it('68. a database that is stopped already: told so, with no outcome and no work in the note', async () => {
    await stoppedBot();
    await stop(BOTH);
    const same = kept();
    const notes: string[] = [];
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('active-ops.json')) notes.push(String(data));
      return write(file, data, ...rest);
    });
    const from = fake.calls.length;
    for (const body of [BOTH, ALONE]) expect(await stop(body)).toEqual(refusal(400, 'The bot and its database are stopped already'));
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.join()).not.toContain('"work"');
    untouched(from);
    same();
    expect(await databaseUp()).toBe(false);
  }, LONG);

  it.each([[BOTH], [ALONE]])('68. a bot without a database: %j answers "Bot is not running"', async (body) => {
    await plainBot();
    await stop();
    const same = kept();
    expect(await stop(body)).toEqual(refusal(400, 'Bot is not running'));
    // The status can be up to 30 s behind docker.
    patchRecord({ status: 'running' });
    if (body === ALONE) expect(await stop(body)).toEqual(refusal(400, 'Bot is not running'));
    same();
  }, LONG);

  it('69. docker gives no list, or does not answer about the database: nothing is stopped', async () => {
    await stoppedBot();
    const from = fake.calls.length;
    h.listFails = true;
    expect(await stop(BOTH)).toEqual(refusal(400, containerManager.STOP_UNSEEN));
    h.listFails = false;
    fake.silent = ['inspect'];
    expect(await stop(BOTH)).toEqual(refusal(400, 'Docker did not say whether its database runs, so nothing was stopped'));
    expect(told()).toEqual({ outcome: 'bad', text: 'The database of B1 could not be stopped: docker did not say whether it runs, so nothing was stopped.' });
    expect(await databaseUp()).toBe(true);
    untouched(from);
    expect(stored().status).toBe('stopped');
  }, LONG);

  it.each([[0], [1]])("70. no answer after the stop, compose down ending with %i: can't confirm, and the next pass sets the list", async (code) => {
    await stoppedBot();
    hooks((_cmd, args) => {
      if (!args.includes('down')) return undefined;
      fake.silent = ['inspect'];
      h.listFails = true;
      if (code === 0) delete fake.containers[DB];
      return { code, out: '', err: code ? 'down failed' : '' };
    });
    expect(await stop(BOTH)).toEqual(refusal(400, "Can't confirm that its database is stopped: docker did not answer"));
    expect(told()).toEqual({ outcome: 'unsure', text: "Can't confirm that the database of B1 is stopped: docker did not answer." });
    expect(stored().status).toBe('stopped');
    expect(await databaseUp()).toBeNull();
    h.listFails = false;
    await containerManager.syncContainerStates();
    expect(await databaseUp()).toBe(code === 1);
  }, LONG);

  it('71. the container outlives the compose down', async () => {
    await stoppedBot();
    hooks(downTakes());
    expect(await stop(BOTH)).toEqual(refusal(400, `Its database could not be stopped: its container ${DB} still runs`));
    expect(told()).toEqual({ outcome: 'bad', text: `The database of B1 could not be stopped: its container ${DB} still runs.` });
    expect(await databaseUp()).toBe(true);
    expect(stored().status).toBe('stopped');
    expect(h.sent).toEqual([]);
  }, LONG);

  it('71. a compose down that throws ends the same way', async () => {
    await stoppedBot();
    hooks((_cmd, args) => (args.includes('down') ? { code: 1, out: '', err: 'down failed' } : undefined));
    expect(await stop(BOTH)).toEqual(refusal(400, `Its database could not be stopped: its container ${DB} still runs`));
    expect(containerManager.workLogOf('b1', 'last')!.lines!.map(l => l.message).join('\n')).toContain('down failed');
    expect(isFleetBackupBusy('b1')).toBe(false);
  }, LONG);

  it('72. a bot in error stays in error', async () => {
    await stoppedBot({ status: 'error' });
    expect((await stop(BOTH)).status).toBe(200);
    expect(running()).toEqual([]);
    expect(stored().status).toBe('error');
  }, LONG);

  it('72. the manager is cut during the compose down: the stop is told as cut off, and the status stands', async () => {
    await stoppedBot();
    const files = ['instances.json', 'active-ops.json'].map(f => path.join(h.dir, f));
    let cut: string[] = [];
    hooks((_cmd, args) => { if (args.includes('down')) cut = files.map(f => fs.readFileSync(f, 'utf-8')); return undefined; });
    await stop(BOTH);
    expect(cut).toHaveLength(2);
    fs.rmSync(path.join(h.dir, 'work-logs'), { recursive: true, force: true });
    files.forEach((f, i) => fs.writeFileSync(f, cut[i]));
    containerManager.loadOpRecords();
    containerManager.settleCutWork();
    expect(told()).toEqual({ outcome: 'unsure', text: "The stop of B1 was cut off: can't confirm how it ended." });
    expect(stored().status).toBe('stopped');
  }, LONG);
});

describe('M10-12D 73: the state of the bot', () => {
  const OFF = { ...SETTLED, state: 'off' };
  const DOWN = { ...SETTLED };
  const OPEN = { ...SETTLED, login: 'unconfirmed', settled: false };
  const RUNNING = { ...SETTLED, state: 'running', login: 'unconfirmed', settled: false };
  it.each<[string, Record<string, unknown>]>([['Off', OFF], ['Maintenance with the app down', DOWN], ['Maintenance, not settled', OPEN], ['Running, not settled', RUNNING]])('%s: the database stops and stays down over three passes, and only an order that is not settled starts it after a restart', async (_name, rec) => {
    await stoppedBot({ maintenance: rec });
    m.login = { inRecovery: false, canLogin: rec.state === 'running', sessions: 0 };
    resetMaintenanceState();
    // The first pass after a start of the manager runs an open order in full; it has passed here.
    patchRecord({ maintenance: { ...rec, settled: true } });
    await reconcileMaintenance();
    patchRecord({ maintenance: rec, status: 'stopped' });
    expect((await stop(BOTH)).status).toBe(200);
    expect(stored().maintenance).toEqual(rec);
    for (let pass = 0; pass < 3; pass++) await reconcileMaintenance();
    const { lastError: _e, ...after } = stored().maintenance;
    expect(after).toEqual(rec);
    expect(running()).toEqual([]);
    resetMaintenanceState();
    await reconcileMaintenance();
    await vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 20_000 });
    expect(running().includes(DB)).toBe(!rec.settled);
    if (rec.settled) expect(stored().maintenance).toEqual(rec);
  }, LONG);
});

describe('M10-12D 74, 75, 84 and 85: a work that the stop of the database would lose', () => {
  const MARK = '2026-12-28T00:00:00.000Z';
  const receive = { startedAt: MARK, expiresAt: MARK, safetyDump: 'd.dump', pushId: 'p', dbOid: '1' };
  const newStart = { op: 'new-start', set: 's1', stamp: 'x', startedAt: MARK, parts: ['db'], dataDir: '/d', outDir: '/o', inDir: '/i', newVolume: 'v2', offMessage: '', sharers: [], step: 'db-up' };
  const WAITS = 'Its database waits to receive the main from another machine, so nothing was stopped; press Stop receiving on the Database screen first';
  const KEPT = 'Start on a new database did not finish on this bot, so a change of its database setup is refused until it does; open the Database screen to run it again; nothing was changed';

  /** Refused for the stop of the database and for the tick on a running bot, with nothing touched. */
  async function refusedBoth(state: () => void, error: string | RegExp, status = 409): Promise<void> {
    for (const app of [false, true]) {
      if (app) expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
      state();
      const same = kept();
      const all = running();
      const from = fake.calls.length;
      for (const body of app ? [BOTH] : [BOTH, ALONE]) {
        const r = await stop(body);
        expect(r.status).toBe(status);
        expect(r.body).toEqual({ success: false, error: typeof error === 'string' ? error : expect.stringMatching(error) });
      }
      untouched(from);
      expect(running()).toEqual(all);
      expect(all.length > 1).toBe(app);
      same();
      expect(isFleetBackupBusy('b1')).toBe(false);
      if (!app) patchRecord({ laneStoppedAt: undefined, keptOp: undefined, fleetDb: { ...FLEET_DB, password: 'pw' } });
    }
  }

  it('74. receive stands: refused, the mark of a lane\'s stop stays, and the running bot stops without the field', async () => {
    await stoppedBot();
    await refusedBoth(() => patchRecord({ laneStoppedAt: MARK, fleetDb: { ...FLEET_DB, password: 'pw', receive } }), WAITS);
    expect(stored().laneStoppedAt).toBe(MARK);
    expect((await stop()).status).toBe(200);
    expect(running()).toEqual([DB]);
  }, LONG);

  it('74. an open Start on a new database: the same', async () => {
    await stoppedBot();
    await refusedBoth(() => patchRecord({ laneStoppedAt: MARK, keptOp: newStart }), KEPT);
    expect(stored().laneStoppedAt).toBe(MARK);
    expect((await stop()).status).toBe(200);
    expect(running()).toEqual([DB]);
  }, LONG);

  it.each([['db-image'], ['restore'], ['decommission'], ['replica-seed'], ['migrate']])('75. the lock of %s', async (op) => {
    await stoppedBot();
    const from = fake.calls.length;
    await containerManager.withExternalBotOp('b1', op, async () => {
      expect(await stop(BOTH)).toEqual(refusal(409, `Operation '${op}' already in progress`));
    });
    untouched(from);
    expect((await stop(BOTH)).status).toBe(200);
  }, LONG);

  /** The schedule dumps once in an hour, and this process keeps the hours it has tried. */
  let hours = 0;
  const hourlyRun = () => { setNow(Date.now() + ++hours * 3_600_000); return tickOnce(fleetBackup, startedWithTick(fleetBackup)); };
  const DUMPS: Array<[string, () => Promise<unknown>]> = [
    ['Back up now', () => fleetBackup.backupNow('b1')],
    ['the hourly dump', hourlyRun],
    ['the dump before a schema change', async () => { const d = fleetBackup.schemaDump('b1', 1, 2, 'smdb'); return 'ended' in d ? d.ended : d; }],
  ];
  it.each(DUMPS.flatMap(([name, dump]) => [false, true].map((app): [string, string, () => Promise<unknown>, boolean] => [name, app ? 'running, with the tick' : 'stopped', dump, app])))('75. during %s (%s): refused, and the dump ends', async (name, _how, dump, app) => {
    if (app) await databaseBot();
    else await stoppedBot();
    let open = () => {};
    h.dumpGate = new Promise(resolve => { open = resolve; });
    const ends = dump();
    await vi.waitFor(() => expect(isFleetBackupBusy('b1')).toBe(true));
    const from = fake.calls.length;
    const before = dumps().length;
    expect(await stop(BOTH)).toEqual(refusal(409, SLOT));
    untouched(from);
    open();
    await ends;
    expect(dumps()).toHaveLength(before + 1);
    expect(running()).toContain(DB);
    if (name === 'Back up now') expect(stored().lastWork).toMatchObject({ kind: 'backup', outcome: 'good' });
    expect(isFleetBackupBusy('b1')).toBe(false);
  }, LONG);

  it('75. a running bot stops without the tick while a dump runs', async () => {
    await databaseBot();
    let open = () => {};
    h.dumpGate = new Promise(resolve => { open = resolve; });
    const ends = fleetBackup.backupNow('b1');
    await vi.waitFor(() => expect(isFleetBackupBusy('b1')).toBe(true));
    expect((await stop()).status).toBe(200);
    open();
    expect(await ends).toMatchObject({ success: true });
    expect(running()).toEqual([DB]);
  }, LONG);

  it.each([[false], [true]])('75. no dump begins during the stop (app running: %s), and the hourly run after it is paused without an alert', async (app) => {
    if (app) await databaseBot();
    else await stoppedBot();
    let late: Promise<unknown> | undefined;
    hooks((_cmd, args) => { if (args.includes('down')) late = fleetBackup.backupNow('b1'); return undefined; });
    expect((await stop(BOTH)).status).toBe(200);
    expect(await late).toMatchObject({ success: false, error: expect.stringContaining('another operation on this database is in progress') });
    expect(isFleetBackupBusy('b1')).toBe(false);
    await hourlyRun();
    expect(dumps()).toEqual([]);
    expect(stored().fleetBackupAlerts).toBeUndefined();
    expect((await call('get', '/')).body.bots[0].fleetBackup.main.paused).toBe(true);
  }, LONG);

  it('75. the slot is free again when the stop throws', async () => {
    await stoppedBot();
    vi.spyOn(containerManager, 'stopBot').mockRejectedValue(new Error('broke'));
    expect(await stop(BOTH)).toEqual(refusal(500, 'Error: broke'));
    expect(isFleetBackupBusy('b1')).toBe(false);
  }, LONG);

  it('75. a manager that shuts down during the read answers so', async () => {
    await stoppedBot();
    const from = fake.calls.length;
    vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true);
    const r = await stop(BOTH);
    if (r.status !== 503) throw new Error(JSON.stringify(r.body).slice(0, 200));
    expect(r.body.error).toBe(containerManager.SHUTDOWN_REFUSAL);
    untouched(from);
  }, LONG);

  describe('84. a base backup from another machine', () => {
    let rows = '';
    let asked: Array<{ args: string[]; sql: string }> = [];
    const pg: Hook = (_cmd, args, stdin) => {
      if (!args.includes('psql') || !stdin.includes('pg_stat_replication')) return undefined;
      asked.push({ args, sql: stdin });
      return rows === 'fails' ? { code: 2, out: '', err: 'psql: error: FATAL:  the database system is starting up' } : { code: 0, out: rows, err: '' };
    };
    const copied = (who: string) => `${who} is copying this bot's database now, and stopping the database would break that off, so nothing was stopped; try again when the copy is made`;
    const withReplication = () => patchRecord({ fleetDb: { ...FLEET_DB, password: 'pw', replication: REPL } });
    beforeEach(() => { rows = ''; asked = []; });

    it.each([['the machine that its slot is listed for', '10.0.0.7|srv\n', 'srv'], ['its address when it is not listed', '10.0.0.7|\n', 'A machine that connects from 10.0.0.7']])('names %s', async (_name, row, who) => {
      await stoppedBot();
      hooks(pg);
      rows = row;
      await refusedBoth(withReplication, copied(who));
      expect(asked[0].args).toEqual(expect.arrayContaining(['-U', 'dbm_meta', '-d', FLEET_DB.db]));
      expect(asked[0].sql).toContain("r.state = 'backup'");
      expect(asked[0].sql).toContain("a.slot = 'fleet_standby_' || pg_catalog.substr(r.usename, 11)");
      expect((await stop()).status).toBe(200);
    }, LONG);

    it.each([['no row', ''], ['no answer', 'fails']])('%s: the stop is made, and a read that failed is a line in the log', async (_name, answer) => {
      await stoppedBot();
      withReplication();
      hooks(pg);
      rows = answer;
      const warn = vi.mocked(console.warn);
      warn.mockClear();
      expect((await stop(BOTH)).status).toBe(200);
      expect(asked).toHaveLength(1);
      expect(running()).toEqual([]);
      expect(warn.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Stop]'))).toEqual(answer ? ['[Stop] b1: whether another machine is copying its database could not be read (FATAL:  the database system is starting up); the stop goes on'] : []);
    }, LONG);

    it('a database that never answers holds the stop for its limit alone, which is 10 s', async () => {
      expect(SWITCH_TIMING.baseBackupMs).toBe(10_000);
      await stoppedBot();
      withReplication();
      h.psqlHangs = true;
      SWITCH_TIMING.baseBackupMs = 60;
      const began = Date.now();
      try {
        expect((await stop(BOTH)).status).toBe(200);
      } finally { SWITCH_TIMING.baseBackupMs = 10_000; }
      expect(Date.now() - began).toBeLessThan(SWITCH_TIMING.readMs - 5_000);
      expect(running()).toEqual([]);
    }, LONG);

    it.each([['a main without replication', () => {}], ['a stop without the field', withReplication]])('%s is not read', async (name, set) => {
      await databaseBot();
      set();
      hooks(pg);
      rows = '10.0.0.7|srv\n';
      expect((await stop(name.startsWith('a stop') ? undefined : BOTH)).status).toBe(200);
      expect(asked).toEqual([]);
    }, LONG);
  });

  describe('85. a copy of another bot of this manager', () => {
    const seed = { purpose: 'provision', phase: 'preparing', startedAt: 1, updatedAt: 1, primaryHost: 'main.example', primaryPort: 15432, slot: 's' };
    const other = (over: Record<string, unknown>) => {
      const reg = registry();
      reg.instances.b2 = { id: 'b2', sanitizedName: 'b2', displayName: 'B2', status: 'stopped', sourceType: 'git', sourceUrl: SMDB, envVars: {}, createdAt: '', updatedAt: '', fleetDbReplicaSeed: { ...seed, ...over } };
      reg.instances.b1.fleetDb = { ...FLEET_DB, password: 'pw', replication: REPL };
      fs.writeFileSync(registryPath, JSON.stringify(reg));
    };
    it.each([['preparing'], ['seeding']])('at %s: refused with its name, also while the main shows the base backup', async (phase) => {
      await stoppedBot();
      hooks((_cmd, args, stdin) => (args.includes('psql') && stdin.includes('pg_stat_replication') ? { code: 0, out: phase === 'seeding' ? '172.18.0.1|\n' : '', err: '' } : undefined));
      await refusedBoth(() => other({ phase }), "The copy of B2 is being made from this bot's database now, and stopping the database would break that off, so nothing was stopped; try again when the copy is made");
    }, LONG);
    it.each([['stopped', { parked: true }], ['from another host', { primaryHost: 'else.example' }], ['from another port', { primaryPort: 15433 }]])('%s: the stop is made', async (_name, over) => {
      await stoppedBot();
      other(over);
      expect((await stop(BOTH)).status).toBe(200);
      expect(running()).toEqual([]);
    }, LONG);
  });
});

describe('M10-12D 76, 86, 87 and 89: who stops the database, and what a stop of it leaves', () => {
  it('76. a step, a stop under a held lock and a Restart leave it running', async () => {
    await stoppedBot();
    const db = { ...fake.containers[DB] };
    expect(await containerManager.stopBot('b1', { step: true })).toEqual({ success: false, error: 'Bot is not running' });
    expect(await containerManager.withExternalBotOp('b1', 'migrate', () => containerManager.stopBotInOp('b1', 'migrate'))).toEqual({ success: false, error: 'Bot is not running' });
    expect(await containerManager.stopBot('b1')).toEqual({ success: false, error: 'Bot is not running' });
    expect(fake.containers[DB]).toEqual(db);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(fake.containers[DB]).toEqual(db);
  }, LONG);

  it.each([['running'], ['stopped']])('86. botStopped while a part of the bot runs, its status reading %s: nothing is stopped', async (status) => {
    await databaseBot();
    const lane = { op: 'restart', id: 'l', wasRunning: true, startedAt: '2026-12-28T00:00:00.000Z', ended: true };
    patchRecord({ status, laneStoppedAt: '2026-12-28T00:00:00.000Z', lane });
    const same = kept();
    const all = running();
    const from = fake.calls.length;
    expect(await stop(ALONE)).toEqual(refusal(400, `Docker runs ${apps().join(', ')} for this bot now, so nothing was stopped`));
    untouched(from);
    expect(running()).toEqual(all);
    expect(stored()).toMatchObject({ status, laneStoppedAt: '2026-12-28T00:00:00.000Z', lane });
    same();
    h.listFails = true;
    expect(await stop(ALONE)).toEqual(refusal(400, containerManager.STOP_UNSEEN));
    untouched(from);
  }, LONG);

  it('86. a status that still reads running while only the database is left: the database stops', async () => {
    await stoppedBot({ status: 'running' });
    expect((await stop(ALONE)).status).toBe(200);
    expect(told()).toEqual({ outcome: 'good', text: 'The database of B1 was stopped.' });
    expect(running()).toEqual([]);
  }, LONG);

  it('87. the mark of a lane\'s stop stands after the stop of the database, so Running starts both; a stop of the bot ends it', async () => {
    const laneStoppedAt = '2026-12-28T00:00:00.000Z';
    await stoppedBot({ laneStoppedAt });
    expect((await stop(ALONE)).status).toBe(200);
    expect(stored().laneStoppedAt).toBe(laneStoppedAt);
    await runMaintenanceOrder('b1', 'running', '');
    expect(running()).toContain(DB);
    expect(apps().length).toBeGreaterThan(0);
    patchRecord({ laneStoppedAt });
    expect((await stop(BOTH)).status).toBe(200);
    expect(stored().laneStoppedAt).toBeUndefined();
  }, LONG);

  it.each<[string, Record<string, unknown>, boolean]>([['Off', { state: 'off' }, true], ['Maintenance', {}, false]])('87. without the mark, Running from %s', async (_name, over, starts) => {
    await stoppedBot({ maintenance: { ...SETTLED, ...over } });
    m.login = { inRecovery: false, canLogin: false, sessions: 0 };
    expect((await stop(BOTH)).status).toBe(200);
    await runMaintenanceOrder('b1', 'running', '');
    expect(running()).toContain(DB);
    expect(apps().length > 0).toBe(starts);
  }, LONG);

  it('a finished lane is cleared by the stop of the database, as by a Stop', async () => {
    const lane = { op: 'restart', id: 'l', wasRunning: true, startedAt: '2026-12-28T00:00:00.000Z', ended: true };
    await stoppedBot({ lane });
    expect((await stop(BOTH)).status).toBe(200);
    expect(stored().lane).toBeUndefined();
    patchRecord({ lane });
    expect((await stop(BOTH)).status).toBe(400);
    expect(stored().lane).toBeUndefined();
  }, LONG);

  it('a mark that cannot be cleared stops nothing of a running bot', async () => {
    await databaseBot();
    patchRecord({ laneStoppedAt: '2026-12-28T00:00:00.000Z' });
    const all = running();
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && !JSON.parse(String(data)).instances.b1.laneStoppedAt) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    expect(await stop(BOTH)).toEqual(refusal(400, 'The stop could not be recorded, so nothing was stopped: ENOSPC'));
    expect(running()).toEqual(all);
  }, LONG);

  it.each([[{ botStopped: 'yes' }, 'botStopped'], [{ database: true, botStopped: 1 }, 'botStopped'], [{ database: 'yes', botStopped: true }, 'database']])('89. %j answers 400 and stops nothing', async (body, field) => {
    await databaseBot();
    const all = running();
    expect(await stop(body)).toEqual(refusal(400, `${field} must be true or false`));
    expect(running()).toEqual(all);
  }, LONG);

  it('89. botStopped without database changes nothing of a Stop', async () => {
    await databaseBot();
    expect((await stop({ botStopped: true })).status).toBe(200);
    expect(running()).toEqual([DB]);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 was stopped. Its database keeps running.' });
  }, LONG);
});

describe('M10-12D 81 and 82: the console, and Start afterwards', () => {
  it('81. dbm bots stop on a stopped bot prints the manager\'s sentence and ends with it', async () => {
    await stoppedBot();
    const out: string[] = [];
    const exits: unknown[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code: unknown) => { exits.push(code); }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(String(s)); return true; }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { out.push(String(s)); return true; }) as never);
    const sent: unknown[] = [];
    const client = { request: async (_method: string, _route: string, opts: { body?: unknown }) => { sent.push(opts.body); const r = await stop(opts.body); return { ok: r.status === 200, status: r.status, body: r.body }; } };
    const dbm = async (...argv: string[]) => { out.length = 0; exits.length = 0; const { positionals, flags } = parseArgs(argv); await dispatch(client as any, positionals, flags); return { said: out.join(''), code: exits[0] ?? 0 }; };
    const without = await dbm('bots', 'stop', 'b1');
    expect(without.said).toContain('Bot is not running');
    expect(without.code).toBe(1);
    expect((await dbm('bots', 'stop', 'b1', '--with-database')).code).toBe(0);
    expect(running()).toEqual([]);
    const again = await dbm('bots', 'stop', 'b1', '--with-database');
    expect(again.said).toContain('The bot and its database are stopped already');
    expect(again.code).toBe(1);
    expect(sent).toEqual([undefined, { database: true }, { database: true }]);
  }, LONG);

  it.each([['compose down', false], ['a stop by name', true]])('82. after %s nothing starts the database until Start, which brings it up before the app on its volume', async (_name, lost) => {
    await stoppedBot();
    const file = fs.readFileSync(composeFile(), 'utf-8');
    const volumes = JSON.stringify(YAML.parse(file).services['fleet-postgres']?.volumes ?? JSON.parse(fake.containers[DB].def).volumes);
    if (lost) { fs.rmSync(composeFile()); dockerStops(); }
    expect((await stop(BOTH)).status).toBe(200);
    fake.extra = null;
    const now = Date.now();
    for (const minute of [0, 1, 2]) {
      setNow(now + minute * 60_000);
      await watchDatabase('b1', () => true);
    }
    expect(running()).toEqual([]);
    if (lost) fs.writeFileSync(composeFile(), file);
    fake.started = [];
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(running()).toContain(DB);
    expect(fake.started[0]).toBe(fake.containers[DB].service);
    expect(apps().length).toBeGreaterThan(0);
    expect(JSON.stringify(JSON.parse(fake.containers[DB].def).volumes)).toBe(volumes);
  }, LONG);
});

describe('M10-12D 83: the way that other texts name', () => {
  it('has both halves with their place, and Stop receiving first where that can be needed', () => {
    expect(stopBoth('')).toBe('stop the bot with "Also stop its database" ticked (if it is stopped already, stop its database)');
    expect(stopBoth(' on srv')).toBe('stop the bot on srv with "Also stop its database" ticked (if it is stopped already, stop its database on srv)');
    expect(stopBoth(' there', true)).toBe('press Stop receiving there if the Database screen shows it, then stop the bot there with "Also stop its database" ticked (if it is stopped already, stop its database there)');
  });

  /** What Remove replica says of a copy that does not answer, and the copy's container. */
  const unread = async () => (await removeFleetReplica(containerManager.getBot('b1')!)).error;
  const LOOPS: Hook = (_cmd, args) => (args[0] === 'inspect' && args.includes('{{.State.Running}}') && fake.containers[args.at(-1)!]?.state === 'restarting' ? { code: 0, out: 'true\n', err: '' } : undefined);
  const mute: Hook = (_cmd, args) => (args.includes('psql') ? { code: 1, out: '', err: 'no response' } : undefined);

  it.each<[string, boolean, boolean, boolean]>([['running', true, false, false], ['stopped', false, false, false], ['stopped, its list of databases owed', false, true, false], ['stopped, the list owed and the copy in a restart loop', false, true, true]])('a copy that cannot be read, of a bot that is %s: the way named ends with the copy down', async (_name, app, owed, loops) => {
    const copy = { fleetDb: undefined, fleetDbReplica: REPLICA, ...(owed ? { fleetJoin: { code: 'x', pending: { since: '2026-12-28T00:00:00.000Z' } } } : {}) };
    if (app) { await databaseBot(); patchRecord(copy); } else await stoppedBot(copy);
    if (loops) (fake.containers[DB] as { state: string }).state = 'restarting';
    hooks(LOOPS, mute);
    const text = await unread();
    expect(text).toContain(`If it keeps not answering, ${stopBoth('')}, then Remove replica`);
    expect(text).not.toMatch(/docker stop|Start the bot/);
    if (loops) {
      await containerManager.syncContainerStates();
      expect(await databaseUp()).toBe('restarting');
    }
    expect((await stop(app ? BOTH : ALONE)).status).toBe(200);
    expect(fake.containers[DB]).toBeUndefined();
  }, LONG);

  it('a bot in Off on which receive stands: the refusal names the press before it, and the stop works after that press', async () => {
    await stoppedBot({ maintenance: { ...SETTLED, state: 'off' }, fleetDb: { ...FLEET_DB, password: 'pw', receive: { startedAt: 'x', expiresAt: 'x', safetyDump: 'd', pushId: 'p', dbOid: '1' } } });
    expect((await stop(ALONE)).body.error).toContain('press Stop receiving on the Database screen first');
    containerManager.updateInstanceFleetDbSwitch('b1', { receive: null });
    expect((await stop(ALONE)).status).toBe(200);
    expect(running()).toEqual([]);
  }, LONG);
});

describe('M10-12D 88: databaseUp', () => {
  const set = (name: string, state: string | null) => { if (state === null) delete fake.containers[name]; else (fake.containers[name] as { state: string }).state = state; };
  it('has the states of docker that are neither running nor stopped', async () => {
    await stoppedBot();
    for (const [state, up] of [['running', true], ['restarting', 'restarting'], ['paused', 'paused'], ['exited', false], [null, false]] as const) {
      set(DB, state);
      await containerManager.syncContainerStates();
      expect(await databaseUp()).toBe(up);
    }
  }, LONG);

  it('is the value of the main, and that of the copy while the main reads false', async () => {
    await stoppedPair();
    for (const [main, copy, up] of [['running', 'exited', true], ['paused', 'running', 'paused'], ['exited', 'restarting', 'restarting'], ['exited', 'exited', false], [null, 'running', true]] as const) {
      set(DB, main);
      set(COPY, copy);
      await containerManager.syncContainerStates();
      expect(await databaseUp()).toBe(up);
    }
  }, LONG);

  it('a Stop that leaves a looping database does not list it as one that runs', async () => {
    await databaseBot();
    set(DB, 'restarting');
    hooks((_cmd, args) => (args[0] === 'inspect' && args.at(-1) === DB && args.includes('{{.State.Running}}') ? { code: 0, out: 'true\n', err: '' } : undefined));
    await containerManager.syncContainerStates();
    expect((await stop()).status).toBe(200);
    expect(await databaseUp()).toBe('restarting');
  }, LONG);
});

// NM215: an operation leaves the docker read of its bot fresh, with no pass of the reconciler in between.
describe('NM215: what the list says of docker when an operation has ended', () => {
  const READ = ['statusCheckedAt', 'servicesUp', 'containersLive', 'databaseUp'] as const;
  const readOf = (row: any) => Object.fromEntries(READ.map(k => [k, row[k]]));
  const row = async () => (await call('get', '/')).body.bots[0];
  const pushOf = async (type: string) => { await vi.waitFor(() => expect(h.sent).toContain(type), { timeout: 20_000 }); return h.pushed.filter(p => p.type === type).at(-1)!.data; };
  const NONE = { statusCheckedAt: null, servicesUp: null, containersLive: null, databaseUp: null };
  const APP_DOWN = { servicesUp: [], containersLive: [], databaseUp: true };
  /** b1 with both running, as a pass has read it. */
  async function readBot(): Promise<any> {
    await databaseBot();
    await containerManager.syncContainerStates();
    const before = await row();
    expect(before.containersLive.length).toBeGreaterThan(0);
    expect(before).toMatchObject({ servicesUp: before.containersLive, databaseUp: true });
    h.sent = [];
    h.pushed = [];
    return before;
  }
  const held = () => { let open = () => {}; const gate = new Promise<void>(resolve => { open = resolve; }); return { gate, open }; };
  /** The two lines above the frame's end that name the keys, of the program opened on b1 with this list. */
  async function keyBar(list: unknown): Promise<string> {
    const sc = script({ reply: () => ok(list) });
    const session = new Session(fakeClient(sc), () => Date.now());
    await session.refresh();
    const view = render(createElement(createApp(ink), { machine: 'box1', session, onHandOff: vi.fn(), now: () => Date.now(), databaseOptions: { timeZone: 'UTC' } }));
    const lines = () => (view.lastFrame() ?? '').split('\n').map(l => l.replace(/^\| ?|\s*\|$/g, '').trimEnd()).slice(-3, -1).join('  ');
    await new Promise(resolve => setTimeout(resolve, 50));
    view.stdin.write('\r');
    await vi.waitFor(() => expect(lines()).toMatch(/^S /), { timeout: 10_000 });
    const said = lines();
    view.unmount();
    return said;
  }

  it.each(MODES)('1, 2. a Stop without the tick: the answer, the push and the list say that the app is down, and the program offers Start and Z (%s mode)', async (mode) => {
    h.mode = mode;
    const before = await readBot();
    const r = await stop();
    const listed = await row();
    for (const said of [r.body.bot, await pushOf('bot:stopped'), listed]) expect(said).toMatchObject({ status: 'stopped', ...APP_DOWN });
    expect(offersStop(listed)).toBe(false);
    expect(offersDatabaseStop(listed, false)).toBe(true);
    const list = (await call('get', '/')).body;
    expect(await keyBar(list)).toMatch(/^S Start {2}Z Stop database/);
    expect(await keyBar({ ...list, bots: [{ ...listed, containersLive: before.containersLive }] })).toMatch(/^S Stop {2}R Restart/);
  }, LONG);

  it('3. the stop of the database of a stopped bot: no database and no Z', async () => {
    await readBot();
    await stop();
    h.sent = [];
    const r = await stop(ALONE);
    for (const said of [r.body.bot, await pushOf('bot:stopped'), await row()]) expect(said).toMatchObject({ servicesUp: [], containersLive: [], databaseUp: false });
    expect(await keyBar((await call('get', '/')).body)).toMatch(/^S Start {2}R Restart/);
  }, LONG);

  it('4. a Stop with the tick: nothing of the bot is left', async () => {
    await readBot();
    const r = await stop(BOTH);
    for (const said of [r.body.bot, await pushOf('bot:stopped'), await row()]) expect(said).toMatchObject({ servicesUp: [], containersLive: [], databaseUp: false });
  }, LONG);

  it('5. a Start of a bot whose database was stopped, and a Restart', async () => {
    const { servicesUp, containersLive } = await readBot();
    await stop(BOTH);
    expect((await call('post', '/:id/start')).status).toBe(200);
    for (const said of [await pushOf('bot:started'), await row()]) expect(said).toMatchObject({ status: 'running', servicesUp, containersLive, databaseUp: true });
    // What docker shows changes with no pass to read it, so only the read of the Restart can set it right.
    fake.containers[DB].state = 'exited';
    for (const n of apps()) fake.containers[n].state = 'exited';
    await containerManager.syncContainerStates();
    expect(await row()).toMatchObject({ servicesUp: [], containersLive: [], databaseUp: false });
    expect((await call('post', '/:id/restart')).status).toBe(200);
    for (const said of [await pushOf('bot:restarted'), await row()]) expect(said).toMatchObject({ status: 'running', servicesUp, containersLive, databaseUp: true });
  }, LONG);

  it('a Stop and a Start that fail leave a fresh read too', async () => {
    await readBot();
    fake.containers[DB].state = 'exited';
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && (args.includes('rm') || args.includes('down') || args.includes('stop')) ? { code: 1, out: '', err: 'no' } : undefined);
    expect((await stop()).status).toBe(400);
    expect(await row()).toMatchObject({ status: 'running', databaseUp: false });
    expect((await row()).containersLive.length).toBeGreaterThan(0);
    fake.extra = null;
    await stop();
    fake.containers[DB].state = 'running';
    fake.extra = (cmd, args) => (cmd === 'docker' && args.includes('up') ? { code: 1, out: '', err: 'no' } : undefined);
    expect(await containerManager.startBot('b1')).toMatchObject({ success: false });
    expect(await row()).toMatchObject(APP_DOWN);
  }, LONG);

  it('6. docker gives no list at the end of a Stop: it ends as before, the read is null, and the next pass fills it', async () => {
    await readBot();
    h.listFails = true;
    const r = await stop();
    expect(r).toMatchObject({ status: 200, body: { success: true, bot: { status: 'stopped' } } });
    expect(Object.keys(r.body)).toEqual(['success', 'bot']);
    expect(told()).toEqual({ outcome: 'good', text: 'B1 was stopped. Its database keeps running.' });
    const listed = await row();
    for (const said of [r.body.bot, await pushOf('bot:stopped'), listed]) expect(readOf(said)).toEqual(NONE);
    expect(offersStop(listed)).toBe(false);
    expect(offersDatabaseStop(listed, false)).toBe(false);
    await containerManager.syncContainerStates();
    expect(readOf(await row())).toEqual(NONE);
    h.listFails = false;
    await containerManager.syncContainerStates();
    expect(await row()).toMatchObject({ ...APP_DOWN, status: 'stopped', statusCheckedAt: expect.any(String) });
  }, LONG);

  it.each([
    ['Stop', 'error', () => stop()], ['Stop', 'stopped', () => stop()], ['Restart', 'error', () => containerManager.restartBot('b1')],
  ] as const)('a %s refused because docker gave no list leaves the read of a bot in %s, and the program keeps S Stop', async (_name, status, press) => {
    await readBot();
    const [app] = apps();
    fake.containers['b1-side'] = { ...fake.containers[app], service: 'side' };
    fake.containers[app].state = 'restarting';
    patchRecord({ status });
    await containerManager.syncContainerStates();
    const before = await row();
    expect(before).toMatchObject({ status, servicesUp: ['side'], databaseUp: true });
    expect(before.containersLive).toContain('side');
    h.listFails = true;
    const r: any = await press();
    expect((r.body ?? r).error).toBe(containerManager.STOP_UNSEEN);
    expect(readOf(await row())).toEqual(readOf(before));
    expect(await keyBar((await call('get', '/')).body)).toMatch(/^S Stop {2}R Restart/);
    h.listFails = false;
    fake.containers['b1-side'].state = 'exited';
    fake.containers[app].state = 'exited';
    expect(await stop()).toMatchObject({ status: 400, body: { error: 'Bot is not running' } });
    expect(await row()).toMatchObject(APP_DOWN);
  }, LONG);

  it.each([['answers', false], ['gives no list', true]])('7. a pass that listed docker before the Stop writes nothing of the bot after it, when the read of the Stop %s', async (_name, fails) => {
    await readBot();
    const checked: any[] = [];
    containerManager.setContainerBroadcast((type: string, data: any) => { if (type === 'bots:checked') checked.push(data); });
    // The ids differ from docker's, so a pass that took the bot for running would record it.
    patchRecord({ containerIds: ['old'] });
    const { gate, open } = held();
    h.passGate = gate;
    const pass = containerManager.syncContainerStates();
    h.listFails = fails;
    expect((await stop()).status).toBe(200);
    const after = await row();
    open();
    await pass;
    expect(readOf(await row())).toEqual(readOf(after));
    expect(readOf(after)).toMatchObject(fails ? NONE : APP_DOWN);
    expect(stored().status).toBe('stopped');
    expect(checked).toEqual([]);
    containerManager.setContainerBroadcast(() => {});
  }, LONG);

  it('7. the read of a Stop does not replace that of a pass which began after it', async () => {
    await readBot();
    const { gate, open } = held();
    h.readGate = gate;
    const ends = stop();
    await vi.waitFor(() => expect(stored().status).toBe('stopped'));
    await new Promise(resolve => setTimeout(resolve, 100));
    fake.containers[DB].state = 'exited';
    await containerManager.syncContainerStates();
    open();
    expect((await ends).status).toBe(200);
    expect(await row()).toMatchObject({ servicesUp: [], containersLive: [], databaseUp: false });
  }, LONG);

  it('8. statusCheckedAt is the time of the read', async () => {
    const { statusCheckedAt } = await readBot();
    await new Promise(resolve => setTimeout(resolve, 20));
    const asked = Date.now();
    await stop();
    const at = Date.parse((await row()).statusCheckedAt);
    expect(at).toBeGreaterThan(Date.parse(statusCheckedAt));
    expect(at).toBeGreaterThanOrEqual(asked);
  }, LONG);
});
