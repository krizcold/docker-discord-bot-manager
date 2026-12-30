import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-12, Start and Restart: a bot in Maintenance or Off is ordered to Running in the same operation. The real
// containerManager, maintenance and dockerClient run; docker is nm72-fake.ts, and the bot's hook is h.hook.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-12-start-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40),
    sent: [] as Array<{ type: string; data: any }>,
    /** The state of each maintenance hook the bot was sent, and what its own file says. */
    hooks: [] as string[],
    file: 'running',
    hook: null as null | ((state: string) => any),
    role: { ok: true } as any,
    fenceWarning: null as string | null,
    imageGone: false,
    buildFails: false,
  };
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
    buildImage: async () => { if (h.buildFails) throw new Error('no space left on device'); },
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
    imageState: async () => (h.imageGone ? 'absent' : 'present'),
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: any) => { h.sent.push({ type, data }); } }));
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
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_inst: unknown, action: string, _method: string, body: any) => {
    if (action !== 'maintenance') return { ok: true, status: 200, body: { success: true } };
    const { fake } = await import('./nm72-fake');
    if (fake.containers['b1-app-1']?.state !== 'running') return { ok: false, error: 'connect ECONNREFUSED' };
    h.hooks.push(body.state);
    const answer = await h.hook?.(body.state);
    if (answer) return answer;
    h.file = body.state;
    return { ok: true, status: 200, body: { success: true, saved: true, restarting: true } };
  },
}));
vi.mock('../../src/instance/dbLogin', async (o) => ({ ...(await import('./migrate-fake')).dbLoginMock(await o()), ensureManagerDbRole: async () => h.role }));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => h.fenceWarning }));
vi.mock('../../src/instance/setAside', async (o) => ({ ...(await o<typeof import('../../src/instance/setAside')>()), noStartCause: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { NO_ADMIN_ERROR } from '../../src/instance/dbLogin';
import { READ_ONLY_REASON } from '../../src/instance/dbImagePin';
import { MAINTENANCE_TIMING, orderMaintenance, OrderResult, reconcileMaintenance, resetMaintenanceState, runMaintenanceOrder, runOrderInOp } from '../../src/instance/maintenance';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { COMPANION_URL, FLEET_DB, m, resetMigrate, SMDB } from './migrate-fake';
import { composeCalls, fake, resetFake } from './nm72-fake';

const DB = FLEET_DB.containerName;
const APP = 'b1-app-1';
const LONG = 60_000;
const OFF_REFUSAL = containerManager.OFF_START_REFUSAL;

const registryPath = path.join(h.dir, 'instances.json');
const registry = (): any => JSON.parse(fs.readFileSync(registryPath, 'utf-8'));
const stored = (): any => registry().instances.b1;
const patchRecord = (patch: Record<string, unknown>) => {
  const reg = registry();
  Object.assign(reg.instances.b1, patch);
  fs.writeFileSync(registryPath, JSON.stringify(reg));
};
const patchDb = (patch: Record<string, unknown>) => patchRecord({ fleetDb: { ...stored().fleetDb, ...patch } });
const running = () => Object.keys(fake.containers).filter(n => fake.containers[n].state === 'running');
const upsFrom = (from: number) => composeCalls(from, 'up');
const touched = (from: number) => ['up', 'rm', 'stop', 'down'].flatMap(sub => composeCalls(from, sub));
const WAITS = ' The manager waits until it says that it is online, 10 minutes at most.';
/** The outcome; 'waits' stands for that of a work that went well and whose bot is waited for, with the text it has without the wait. */
const told = () => {
  const { outcome, text, waits } = stored().lastWork;
  if (!waits) return { outcome, text };
  expect({ outcome, tail: text.slice(-WAITS.length) }).toEqual({ outcome: 'unsure', tail: WAITS });
  return { outcome: 'waits', text: text.slice(0, -WAITS.length) };
};
const steps = () => stored().lastWork.steps.map((s: any) => `${s.id}:${s.state}`);
const state = () => { const { state, settled, login } = stored().maintenance; return { state, settled, login }; };
const RUNNING = { state: 'running', settled: true, login: 'open' };
/** The record without what an outcome writes; each save encrypts its secrets anew. */
const record = () => { const { lastWork, failedWork, updatedAt, ranBeside, updateToken, ...rest } = stored(); return JSON.parse(JSON.stringify(rest).replace(/"v2:[0-9a-f:]+"/g, '"***"')); };

type Kind = 'database' | 'files' | 'plain';
function writeBot(kind: Kind = 'database', over: Record<string, unknown> = {}): void {
  fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
  fs.writeFileSync(registryPath, JSON.stringify({ instances: { b1: {
    id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1',
    sourceUrl: kind === 'plain' ? 'https://github.com/x/plain-bot' : SMDB,
    envVars: kind === 'files' ? { DATA_BACKEND: 'file' } : {}, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
    ...(kind === 'database' ? { fleetDb: { ...FLEET_DB, password: 'pw' } } : {}), ...over,
  } } }));
  envManager.setEnvVars('b1', kind === 'database' ? { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL } : kind === 'files' ? { DATA_BACKEND: 'file' } : {});
}
async function runningBot(kind: Kind = 'database'): Promise<void> {
  writeBot(kind);
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
  expect(running()).toContain(APP);
}
async function botIn(to: 'off' | 'maintenance', kind: Kind = 'database', message = 'Back soon'): Promise<void> {
  await runningBot(kind);
  expect((await runMaintenanceOrder('b1', to, message)).settled).toBe(true);
  h.hooks = [];
  m.events = [];
}
/** Off, and then its app started outside the manager. */
async function offButRuns(): Promise<void> {
  await runningBot();
  const app = { ...fake.containers[APP] };
  expect((await runMaintenanceOrder('b1', 'off', 'Back soon')).settled).toBe(true);
  fake.containers[APP] = { ...app, state: 'running', created: ++fake.seq };
  h.hooks = [];
  m.events = [];
}
const appGone = () => { delete fake.containers[APP]; };
const composeGone = () => fs.rmSync(path.join(h.dir, 'bots', 'b1', 'docker-compose.yml'));
/** The project removed outside the manager: its containers and its compose file. */
const projectGone = () => { fake.containers = {}; composeGone(); };
/** The database's volume exists, which a build that fails asks before it takes a new database's record back. */
const volumeThere = () => { fake.extra = (_cmd, args) => (args[0] === 'volume' && args[1] === 'inspect' ? { code: 0, out: '[]', err: '' } : undefined); };
/** A read-only setting that a restart of the database's container ends, unless it is saved or `again`. */
const readOnly = ({ persisted = false as boolean, again = false, on = true } = {}) => {
  const at = fake.containers[DB]?.created;
  Object.defineProperty(m, 'fence', {
    configurable: true, enumerable: true, set: () => {},
    get: () => (fake.containers[DB]?.state !== 'running' ? { ok: false, cls: 'other', error: 'container is not running' }
      : on && (persisted || again || fake.containers[DB].created === at) ? { ok: true, on: true, owner: null, persisted } : { ok: true, on: false }),
  });
};
/** Refuses the registry writes that match. */
const refuseWrites = (match: (b1: any) => boolean) => {
  const write = storeFile.writeFileAtomic;
  return vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    if (String(file) === registryPath && match(JSON.parse(String(data)).instances.b1)) throw new Error('ENOSPC');
    return write(file, data, ...rest);
  });
};

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods.post);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params: { id: 'b1' }, query: {}, body }, res);
  return { status: res.statusCode, body: res.body };
}
/** The route, run until its operation has told its end. */
async function viaRoute(route: '/:id/start' | '/:id/restart', body?: unknown): Promise<{ status: number; body: any; end: { type: string; data: any } }> {
  h.sent = [];
  const r = await call(route, body);
  const ends = ['bot:started', 'bot:start-failed', 'bot:restarted', 'bot:restart-failed'];
  await vi.waitFor(() => expect(h.sent.some(s => ends.includes(s.type))).toBe(true), { timeout: 30_000, interval: 5 });
  return { ...r, end: h.sent.find(s => ends.includes(s.type))! };
}
const answer = ({ fenceRead, ...rest }: containerManager.LaneResult) => rest;
const start = async (opts: Parameters<typeof containerManager.startBot>[1] = {}) => answer(await containerManager.startBot('b1', opts));
const restart = async () => answer(await containerManager.restartBot('b1'));

beforeEach(() => {
  resetFake();
  resetMigrate();
  Object.defineProperty(m, 'fence', { value: { ok: true, on: false }, writable: true, configurable: true, enumerable: true });
  Object.assign(h, { sent: [], hooks: [], file: 'running', hook: null, role: { ok: true }, fenceWarning: null, imageGone: false, buildFails: false });
  for (const left of ['bots', 'DATA', 'backups', 'work-logs', 'instances.json', 'active-ops.json']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  resetMaintenanceState();
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM node:24\n');
  fake.images['postgres:16-alpine'] = { id: 'sha256:pg', digests: [] };
  Object.assign(containerManager.START_DB_READY, { deadlineMs: 200, pauseMs: 1 });
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  Object.defineProperty(m.sidecar, DB, { get: () => fake.containers[DB]?.state === 'running', enumerable: true, configurable: true });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('M10-12 16: a read-only database', () => {
  const dbMadeAgain = (before: number) => { expect(fake.containers[DB].created).toBeGreaterThan(before); };
  const recreates = (from: number) => upsFrom(from).filter(c => c.includes('--force-recreate') && c.includes('postgres'));

  it.each([
    ['Restart from Running', async () => runningBot(), restart, 'B1 was restarted.'],
    ['Start of a stopped bot whose database runs', async () => { await runningBot(); await containerManager.stopBot('b1', { keepDatabase: true }); }, () => start(), 'B1 was started.'],
    ['Start from Off', async () => botIn('off'), () => start(), 'B1 was started.'],
    ['Restart from Off', async () => botIn('off'), restart, 'B1 was restarted.'],
    ['Start in Maintenance', async () => botIn('maintenance'), () => start(), 'B1 left maintenance.'],
  ])('%s: the container of the database is made again once', async (_name, make, act, text) => {
    await make();
    const before = fake.containers[DB].created;
    readOnly();
    const from = fake.calls.length;
    expect(await act()).toEqual({ success: true });
    dbMadeAgain(before);
    expect(recreates(from)).toHaveLength(1);
    expect(running().sort()).toEqual([APP, DB].sort());
    expect(stored().fleetDb.restartOwed).toBeUndefined();
    expect(told()).toEqual({ outcome: 'waits', text });
  }, LONG);

  it.each([
    ['Restart from Running', async () => runningBot(), restart],
    ['Start from Off', async () => botIn('off'), () => start()],
    ['Start in Maintenance', async () => botIn('maintenance'), () => start()],
  ])('%s, after a lift that only cleaned the files: the owed restart is made though the database reads writable', async (_name, make, act) => {
    await make();
    const before = fake.containers[DB].created;
    patchDb({ restartOwed: READ_ONLY_REASON });
    const from = fake.calls.length;
    expect(await act()).toEqual({ success: true });
    dbMadeAgain(before);
    expect(recreates(from)).toHaveLength(1);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, LONG);

  it('the fence left on the restarted database is told, once', async () => {
    await botIn('maintenance');
    readOnly();
    h.fenceWarning = 'the pg_hba lines still stand';
    expect(await start()).toEqual({ success: true, warning: 'the pg_hba lines still stand' });
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 left maintenance. The pg_hba lines still stand.' });
  }, LONG);

  it.each([['Start', () => start()], ['Restart', restart]])('%s from Off: a database that is read-only again refuses the order', async (_name, act) => {
    await botIn('off');
    readOnly({ again: true });
    const before = stored().maintenance;
    const error = "The manager restarted the bot's database, and it is still READ-ONLY, so Running was refused.";
    expect(await act()).toEqual({ success: false, error });
    expect(stored().maintenance).toEqual(before);
    expect(stored().lane).toBeUndefined();
    expect(running()).toEqual([DB]);
    expect(told().outcome).toBe('bad');
    expect(told().text).toContain(error);
  }, LONG);

  it('one that does not come up refuses it with the reason', async () => {
    await botIn('off');
    readOnly();
    fake.upFail = /postgres/;
    const before = stored().maintenance;
    expect((await start()).error).toMatch(/^The manager restarted the bot's database, and it did not start \(.*compose up failed.*\), so Running was refused\.$/);
    expect(stored().maintenance).toEqual(before);
  }, LONG);

  it('a restart whose record is refused changes nothing', async () => {
    await botIn('off');
    readOnly();
    const db = fake.containers[DB].created;
    refuseWrites(b1 => !!b1.fleetDb.restartOwed);
    expect(await start()).toEqual({ success: false, error: 'The state change was not recorded, so nothing was changed: ENOSPC' });
    expect(fake.containers[DB].created).toBe(db);
    expect(state()).toMatchObject({ state: 'off', settled: true });
  }, LONG);

  it('an intent that is refused after the restart says that the database was restarted', async () => {
    await botIn('off');
    readOnly();
    refuseWrites(b1 => b1.maintenance?.state === 'running');
    expect(await start()).toEqual({ success: false, error: "The manager restarted the bot's database, and it runs, but the state change was not recorded (ENOSPC), so Running was refused." });
  }, LONG);

  it('a start without an order whose restart cannot be recorded says that the database stays read-only', async () => {
    await runningBot();
    await containerManager.stopBot('b1', { keepDatabase: true });
    readOnly();
    refuseWrites(b1 => !!b1.fleetDb.restartOwed);
    expect((await start()).warning).toBe('The database is READ-ONLY until its container restarts, and that restart could not be recorded: ENOSPC');
  }, LONG);

  it('its compose file is gone: it is built before the restart', async () => {
    await botIn('off');
    readOnly();
    composeGone();
    const before = fake.containers[DB].created;
    expect(await start()).toEqual({ success: true });
    dbMadeAgain(before);
    expect(state()).toEqual(RUNNING);
    expect(steps()).toEqual(['ready:done', 'fetch:done', 'build:done', 'start:done', 'online:working']);
  }, LONG);

  it('a build that fails there refuses the order, and no text says that the database was restarted', async () => {
    await botIn('off');
    readOnly();
    composeGone();
    volumeThere();
    h.buildFails = true;
    const db = { ...fake.containers[DB] };
    expect((await start()).error).toMatch(/^The bot's database is READ-ONLY until its container restarts, and the manager could not write the compose file that restart needs \(Build failed: .*no space left on device.*\), so Running was refused\.$/);
    expect(fake.containers[DB]).toEqual(db);
    expect(state()).toMatchObject({ state: 'off', settled: true });
    expect(stored().fleetDb.restartOwed).toBeUndefined();
    // The status is that of any failed build.
    expect(stored().status).toBe('error');
  }, LONG);

  it('a build that fails for a restart that is only owed says so, and not that the database is read-only', async () => {
    await botIn('off');
    patchDb({ restartOwed: READ_ONLY_REASON });
    composeGone();
    volumeThere();
    h.buildFails = true;
    expect((await start()).error).toMatch(/^A restart of the bot's database is owed, and the manager could not write the compose file that restart needs \(Build failed: .*\), so Running was refused\.$/);
    expect(state()).toMatchObject({ state: 'off', settled: true });
  }, LONG);

  it('a restart whose record is refused after a build says that the bot was built', async () => {
    await botIn('off');
    readOnly();
    composeGone();
    refuseWrites(b1 => !!b1.fleetDb.restartOwed);
    expect(await start()).toEqual({ success: false, error: 'The bot was built, but the restart that its database needs could not be recorded, so Running was refused: ENOSPC' });
    expect(state()).toMatchObject({ state: 'off', settled: true });
  }, LONG);

  it('a saved setting refuses the order as before, and the container stays', async () => {
    await botIn('off');
    readOnly({ persisted: true });
    const db = { ...fake.containers[DB] };
    const before = stored().maintenance;
    expect((await start()).error).toMatch(/^The bot's database is READ-ONLY, and this manager cannot tell which step left it so\. Running was refused and nothing was changed$/);
    expect(fake.containers[DB]).toEqual(db);
    expect(stored().maintenance).toEqual(before);
  }, LONG);

  it('Running from the State screen refuses as before, and its text names Start and Restart', async () => {
    await botIn('off');
    readOnly();
    const db = { ...fake.containers[DB] };
    expect(await runMaintenanceOrder('b1', 'running', '')).toEqual({ settled: false, text: "The bot's database is READ-ONLY, and this manager cannot tell which step left it so. Running was refused and nothing was changed; its read-only setting is not saved in the database's configuration, so a Start or a Restart of the bot clears it" });
    expect(fake.containers[DB]).toEqual(db);
    expect(state()).toMatchObject({ state: 'off', settled: true });
  }, LONG);
});

describe('M10-12 18: Start of a stopped bot whose state is Running', () => {
  it('a database that ran on keeps its container, and no order runs', async () => {
    await runningBot();
    await containerManager.stopBot('b1', { keepDatabase: true });
    const db = { ...fake.containers[DB] };
    m.events = [];
    expect(await start()).toEqual({ success: true });
    expect(fake.containers[DB]).toEqual(db);
    expect(running()).toContain(APP);
    expect(stored().maintenance).toBeUndefined();
    expect(m.events).toEqual([]);
    expect(steps()).toEqual(['start:done', 'online:working']);
  }, LONG);

  it('one that was stopped too is made again before the app', async () => {
    await runningBot();
    await containerManager.stopBot('b1', { withDatabase: true });
    expect(running()).toEqual([]);
    expect(await start()).toEqual({ success: true });
    expect(running()).toContain(DB);
    expect(fake.containers[DB].created).toBeLessThan(fake.containers[APP].created);
    expect(stored().maintenance).toBeUndefined();
  }, LONG);
});

describe('M10-12 19 to 22: Start from Off', () => {
  it('19. through the route: one lock from the first write to the last, the order, the start, the hook', async () => {
    await botIn('off');
    const seen: Array<string | null> = [];
    const order: string[] = [];
    const next = (mark: string) => { if (order.at(-1) !== mark) order.push(mark); };
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file) === registryPath) {
        seen.push(containerManager.isBotBusy('b1'));
        const rec = JSON.parse(String(data)).instances.b1.maintenance;
        const mark = `${rec.state}${rec.settled ? ' settled' : ''}`;
        next(mark);
      }
      return write(file, data, ...rest);
    });
    fake.onUp = () => { next(`up, login ${m.login.canLogin ? 'open' : 'blocked'}`); };
    h.hook = (s) => { next(`hook ${s}`); seen.push(containerManager.isBotBusy('b1')); };
    const r = await viaRoute('/:id/start');
    expect(r).toMatchObject({ status: 200, body: { success: true, message: 'Starting bot' }, end: { type: 'bot:started', data: { opId: r.body.opId } } });
    expect(r.end.data).not.toHaveProperty('warning');
    expect(new Set(seen)).toEqual(new Set(['start']));
    expect(order).toEqual(['running', 'up, login open', 'running', 'hook running', 'running', 'running settled']);
    expect(state()).toEqual(RUNNING);
    expect(stored().maintenance.message).toBe('Back soon');
    expect(m.login.canLogin).toBe(true);
    expect(h.hooks).toEqual(['running']);
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 was started.' });
    expect(steps()).toEqual(['ready:done', 'start:done', 'online:working']);
    expect(stored().lastWork.steps[0].label).toBe('Getting ready to run');
  }, LONG);

  it.each([
    ['a bot with files whose compose file is gone', 'files', () => fs.rmSync(path.join(h.dir, 'bots', 'b1', 'docker-compose.yml'))],
    ['a bot whose image is gone', 'database', () => { h.imageGone = true; }],
    ['a bot whose compose file is gone while its database runs', 'database', () => fs.rmSync(path.join(h.dir, 'bots', 'b1', 'docker-compose.yml'))],
  ] as Array<[string, Kind, () => void]>)('20. %s is built in the same operation', async (_name, kind, lose) => {
    await botIn('off', kind);
    lose();
    expect(await start()).toEqual({ success: true });
    expect(steps()).toEqual(['ready:done', 'fetch:done', 'build:done', 'start:done', 'online:working']);
    expect(running()).toContain(APP);
    expect(state()).toEqual({ ...RUNNING, login: kind === 'files' ? 'not-managed' : 'open' });
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 was started.' });
  }, LONG);

  it.each([
    ['Start from Off', () => botIn('off'), () => start(), 'started'],
    ['Restart from Off', () => botIn('off'), restart, 'restarted'],
    ['Start in Maintenance', () => botIn('maintenance'), () => start(), 'started'],
  ] as Array<[string, () => Promise<void>, () => Promise<containerManager.LaneResult>, string]>)('20. %s of a bot whose containers and compose file are gone, its database too: built, then the database, then the app', async (_name, make, act, verb) => {
    await make();
    projectGone();
    expect(await act()).toEqual({ success: true });
    expect(steps()).toEqual(['ready:done', 'fetch:done', 'build:done', 'start:done', 'online:working']);
    expect(running().sort()).toEqual([APP, DB].sort());
    expect(fake.containers[DB].created).toBeLessThan(fake.containers[APP].created);
    expect(state()).toEqual(RUNNING);
    expect(h.hooks).toEqual(['running']);
    expect(told()).toEqual({ outcome: 'waits', text: `B1 was ${verb}.` });
  }, LONG);

  it('20. a build that fails there: bad with its reason, and nothing runs', async () => {
    await botIn('off');
    projectGone();
    volumeThere();
    h.buildFails = true;
    expect((await start()).success).toBe(false);
    expect(told()).toEqual({ outcome: 'bad', text: expect.stringMatching(/^B1 could not be started: the bot's database login could not be restored \(the database did not start \(Build failed: .*no space left on device/) });
    expect(steps()).toEqual(['ready:done', 'fetch:done', 'build:failed']);
    expect(running()).toEqual([]);
    expect(stored().fleetDb).toMatchObject(FLEET_DB);
    h.buildFails = false;
    expect(await start()).toEqual({ success: true });
    expect(running().sort()).toEqual([APP, DB].sort());
  }, LONG);

  it.each([['files', ['running']], ['plain', []]] as Array<[Kind, string[]]>)('21. a bot without a database (%s)', async (kind, hooks) => {
    await botIn('off', kind);
    expect(await start()).toEqual({ success: true });
    expect(h.hooks).toEqual(hooks);
    expect(state()).toEqual({ state: 'running', settled: true, login: 'not-managed' });
    expect(running()).toEqual([APP]);
  }, LONG);

  describe('22. a database without dbm_admin', () => {
    const noAdmin = async () => {
      await runningBot();
      h.role = { ok: false, cls: 'missing-role', error: NO_ADMIN_ERROR };
      expect((await runMaintenanceOrder('b1', 'off', '')).settled).toBe(false);
      expect(stored().maintenance).toMatchObject({ state: 'off', settled: false, login: 'unconfirmed', noAdmin: true });
      expect(h.file).toBe('maintenance');
      h.hooks = [];
      m.events = [];
    };
    const reached = () => {
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'not-managed', hook: 'confirmed', noAdmin: true });
      expect(running()).toContain(APP);
      expect(h.hooks).toEqual(['running']);
      expect(h.file).toBe('running');
      expect(m.events.filter(e => e.startsWith('login-'))).toEqual([]);
    };
    it('one Start starts the bot and tells it to leave', async () => {
      await noAdmin();
      expect(await start()).toEqual({ success: true });
      reached();
      expect(told()).toEqual({ outcome: 'waits', text: 'B1 was started.' });
    }, LONG);
    it('Running from the State screen does the same, and its text says nothing of the login', async () => {
      await noAdmin();
      const r = await runMaintenanceOrder('b1', 'running', '');
      expect(r.settled).toBe(true);
      expect(r.text).toMatch(/^The bot is running normally: it started and it took the order to leave maintenance\./);
      expect(r.text).not.toContain('login');
      reached();
    }, LONG);
    it('another reason for the missing role still fails the order', async () => {
      await botIn('off');
      h.role = { ok: false, cls: 'other', error: 'docker did not answer' };
      expect((await start()).success).toBe(false);
      expect(running()).toEqual([DB]);
      expect(told()).toEqual({ outcome: 'bad', text: "B1 could not be started: the bot's database login could not be restored (the manager's database role dbm_admin could not be confirmed (docker did not answer))." });
    }, LONG);
  });
});

describe('M10-12 23 to 25: Start of a bot in Maintenance', () => {
  it('23. one that runs is told to leave, and keeps its container; a second Start says that it runs', async () => {
    await botIn('maintenance');
    const app = { ...fake.containers[APP] };
    const from = fake.calls.length;
    expect(await start()).toEqual({ success: true });
    expect(m.login.canLogin).toBe(true);
    expect(h.hooks).toEqual(['running']);
    expect(fake.containers[APP]).toEqual(app);
    expect(touched(from)).toEqual([]);
    expect(state()).toEqual(RUNNING);
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 left maintenance.' });
    expect(steps()).toEqual(['ready:done', 'online:working']);
    expect(await start()).toEqual({ success: false, error: 'Bot is already running' });
  }, LONG);

  it('23. its stopped database is started first', async () => {
    await botIn('maintenance');
    fake.containers[DB].state = 'exited';
    expect(await start()).toEqual({ success: true });
    expect(running().sort()).toEqual([APP, DB].sort());
    expect(state()).toEqual(RUNNING);
  }, LONG);

  it('24. one that is down is started and told to leave', async () => {
    await botIn('maintenance');
    appGone();
    expect(h.file).toBe('maintenance');
    expect(await start()).toEqual({ success: true });
    expect(running()).toContain(APP);
    expect(h.hooks).toEqual(['running']);
    expect(h.file).toBe('running');
    expect(state()).toEqual(RUNNING);
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 was started.' });
    expect(steps()).toEqual(['ready:done', 'start:done', 'online:working']);
  }, LONG);

  it.each([
    [{ stays: 'order' }, "It stays in maintenance: the main database holds a maintenance order; it leaves when the main's state is Running."],
    [{ unread: 'timeout' }, "The manager can't confirm the bot left maintenance: it could not read the main database (timeout). It leaves once a read shows nothing holds it."],
  ])('a bot that takes the order and says %j is not told as one that left', async (body, told2) => {
    await botIn('maintenance');
    h.hook = () => ({ ok: true, status: 200, body: { success: true, ...body } });
    const r = await start();
    expect(r.success).toBe(true);
    expect(r.warning).toBe(told2.charAt(0).toLowerCase() + told2.slice(1));
    expect(told()).toEqual({ outcome: 'waits', text: `B1 took the order to leave maintenance. ${told2}` });
  }, LONG);

  describe('an app that ran as the order began and is gone when it ends', () => {
    const DOWN = 'B1 ran when the start began, and it does not run now. Start it again.';
    const gone = { success: false, error: 'the bot ran when the start began, and it does not run now; start it again' };
    it.each([
      ['before the hook answers', () => ({ ok: false, error: 'fetch failed' })],
      ['after it took the order', () => undefined],
    ])('%s: told as down, and the next Start starts it', async (_name, reply) => {
      await botIn('maintenance');
      h.hook = () => { appGone(); return reply(); };
      expect(await start()).toEqual(gone);
      expect(state()).toEqual(RUNNING);
      expect(told()).toEqual({ outcome: 'bad', text: DOWN });
      h.hook = null;
      expect(await start()).toEqual({ success: true });
      expect(running()).toContain(APP);
    }, LONG);
    it('a bot started by hand in Off, through the route', async () => {
      await offButRuns();
      h.hook = () => { appGone(); return { ok: false, error: 'fetch failed' }; };
      expect((await viaRoute('/:id/start')).end.type).toBe('bot:start-failed');
      expect(told()).toEqual({ outcome: 'bad', text: DOWN });
    }, LONG);
    it('docker silent at the end: it is not said that the bot runs', async () => {
      await botIn('maintenance');
      h.hook = () => { fake.silent = ['ps']; };
      expect(await start()).toEqual({ success: false, error: "docker did not answer, so the manager can't confirm that the bot runs" });
      expect(told()).toEqual({ outcome: 'unsure', text: "Can't confirm whether B1 runs: docker did not answer." });
    }, LONG);
  });

  describe('25. with a change that waits', () => {
    const waiting = async () => {
      await botIn('maintenance');
      patchRecord({ pendingApply: true });
    };
    it('a Start ends the maintenance, and the change waits on', async () => {
      await waiting();
      const app = { ...fake.containers[APP] };
      expect(await start()).toEqual({ success: true, warning: 'a change still waits to be applied' });
      expect(state()).toEqual(RUNNING);
      expect(stored().pendingApply).toBe(true);
      expect(fake.containers[APP]).toEqual(app);
      expect(told()).toEqual({ outcome: 'waits', text: 'B1 left maintenance. A change still waits to be applied.' });
    }, LONG);
    it('{ apply: true } applies it, and the state stays Maintenance', async () => {
      await waiting();
      const before = stored().maintenance;
      const r = await viaRoute('/:id/start', { apply: true });
      expect(r.end.type).toBe('bot:started');
      expect(stored().maintenance).toEqual(before);
      expect(stored().pendingApply).not.toBe(true);
      expect(h.hooks).toEqual([]);
      expect(m.login.canLogin).toBe(false);
      expect(told()).toEqual({ outcome: 'waits', text: 'The waiting change was applied to B1.' });
    }, LONG);
    it('{ apply: true } on one whose app went down meanwhile starts it in maintenance', async () => {
      await waiting();
      appGone();
      const before = stored().maintenance;
      expect(await start({ apply: true })).toEqual({ success: true });
      expect(stored().maintenance).toEqual(before);
      expect(running()).toContain(APP);
      expect(h.hooks).toEqual([]);
    }, LONG);
    it('an apply that is no boolean is refused', async () => {
      await waiting();
      for (const apply of ['true', 1, null]) expect(await call('/:id/start', { apply })).toEqual({ status: 400, body: { success: false, error: 'apply must be true or false' } });
      expect(containerManager.isBotBusy('b1')).toBeNull();
      expect(state()).toMatchObject({ state: 'maintenance', settled: true });
    }, LONG);
  });
});

describe('M10-12 26: a record that says Running and is not settled', () => {
  it.each([
    ['the login still blocked', { login: 'unconfirmed', hook: 'confirmed' }, false],
    ['the hook not confirmed', { login: 'open', hook: 'unconfirmed' }, true],
    ['no dbm_admin', { login: 'unconfirmed', hook: 'unconfirmed' }, null],
  ] as Array<[string, Record<string, string>, boolean | null]>)('%s: the start gives no order, and the state check finishes it', async (_name, rec, canLogin) => {
    await runningBot();
    appGone();
    patchRecord({ maintenance: { state: 'running', message: '', orderedAt: '2026-12-28T10:00:00.000Z', settled: false, savedByBot: 'maintenance', prior: { state: 'maintenance', message: '' }, ...rec } });
    if (canLogin === null) h.role = { ok: false, cls: 'missing-role', error: NO_ADMIN_ERROR };
    else m.login.canLogin = canLogin;
    // Seen by an earlier pass, so the next one is a retry.
    h.file = 'maintenance';
    const before = stored().maintenance;
    expect(await start()).toEqual({ success: true });
    expect(stored().maintenance).toEqual(before);
    expect(steps()).toEqual(['start:done', 'online:working']);
    await reconcileMaintenance();
    await vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 15_000, interval: 5 });
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'confirmed', login: canLogin === null ? 'not-managed' : 'open' });
    expect(h.hooks).toEqual(['running']);
    if (canLogin !== null) expect(m.login.canLogin).toBe(true);
  }, LONG);
});

describe('M10-12 27: what refuses the order', () => {
  const REFUSALS: Array<[string, () => void, RegExp]> = [
    ['a restore notice', () => patchRecord({ fleetRestoreError: { file: 'old.dump', text: 't', at: 1, doubt: false } }), /^A restore of old\.dump has not finished cleanly .* Running was refused and nothing was changed/],
    ['a saved read-only setting', () => readOnly({ persisted: true }), /READ-ONLY.*Running was refused and nothing was changed/],
    ['a hand-over', () => patchDb({ handover: { mode: 'stream', phase: 'done', at: '2026-12-28T00:00:00.000Z', machine: 'M2', host: 'm2.example', port: 5432 } }), /^This machine handed its main database to M2/],
    ['a replaced main', () => patchDb({ replacedBy: { machine: 'M2', host: 'm2.example', port: 5432, generation: 3, at: '2026-12-28T00:00:00.000Z' } }), /^M2 replaced this database as the main/],
    ['a database that waits to receive', () => patchDb({ receive: { id: 'r1', at: '2026-12-28T00:00:00.000Z' } }), /waiting to receive a main.*nothing was changed$/],
    ['a silent docker', () => { fake.silent = ['ps']; }, /^Docker did not say whether the bot is running, so nothing was changed/],
  ];
  const WAYS: Array<[string, () => Promise<void>, () => Promise<containerManager.LaneResult>, string]> = [
    ['Start', () => botIn('off'), () => start(), 'started'],
    ['Start in Maintenance, the app down', async () => { await botIn('maintenance'); appGone(); }, () => start(), 'started'],
    ['Restart, the app down', () => botIn('off'), restart, 'restarted'],
    ['Restart, the app running', offButRuns, restart, 'restarted'],
  ];
  it.each(REFUSALS.flatMap(([why, refuse, text]) => WAYS.map(([way, make, act, verb]) => [way, why, make, refuse, act, verb, text] as const)))('%s: %s', async (_way, _why, make, refuse, act, verb, text) => {
    await make();
    refuse();
    const containers = structuredClone(fake.containers);
    const before = record();
    const from = fake.calls.length;
    const r = await act();
    expect(r).toEqual({ success: false, error: expect.stringMatching(text) });
    fake.silent = [];
    expect(told()).toMatchObject({ outcome: 'bad', text: expect.stringMatching(new RegExp(`^B1 could not be ${verb}: `)) });
    expect(told().text).toContain(r.error!);
    expect(touched(from)).toEqual([]);
    expect(fake.containers).toEqual(containers);
    expect(record()).toEqual(before);
    expect(stored()).not.toHaveProperty('lane');
    expect(h.hooks).toEqual([]);
  }, LONG);
});

describe('M10-12 28 and 29: an order that does not settle', () => {
  const NOT_READY = 'the database did not start';
  it('28. the database does not start: bad, with the caller given the order\'s text', async () => {
    await botIn('off');
    fake.containers[DB].state = 'exited';
    fake.upFail = /postgres/;
    const r = await start();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Running is not confirmed: the bot's database login could not be restored \(the database did not start \(.*\)\)\. The bot is stopped\./);
    expect(Object.keys(r)).toEqual(['success', 'error']);
    expect(told().outcome).toBe('bad');
    expect(told().text).toMatch(new RegExp(`^B1 could not be started: the bot's database login could not be restored \\(${NOT_READY} `));
    expect(told().text).toBe(`B1 could not be started: ${stored().maintenance.lastError}.`);
    expect(stored().onlineWait).toBeUndefined();
    expect(steps()).toEqual(['ready:failed']);
  }, LONG);

  it.each([['Start', () => start(), 'started'], ['Restart', restart, 'restarted']] as const)('28. the app does not start, by %s', async (_name, act, verb) => {
    await botIn('off');
    fake.upFail = / app( |$)/;
    const r = await act();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Running is not confirmed: the bot did not start /);
    expect(told()).toEqual({ outcome: 'bad', text: `B1 could not be ${verb}: ${stored().maintenance.lastError}.` });
    expect(running()).toEqual([DB]);
    expect(stored().lane).toBeUndefined();
  }, LONG);

  it('28. the hook gives no answer: the bot runs, and it can\'t be confirmed that it runs normally', async () => {
    await botIn('off');
    h.hook = () => ({ ok: false, error: 'fetch failed' });
    const r = await start();
    expect(r).toEqual({ success: false, error: expect.stringMatching(/^Running is not confirmed: its database login is restored, but the bot did not confirm it left maintenance/) });
    expect(told()).toEqual({ outcome: 'unsure', text: `B1 runs, but can't confirm that it runs normally: ${stored().maintenance.lastError}.` });
    expect(told().text).toContain('the bot did not confirm it left maintenance (the bot could not be reached: fetch failed)');
    expect(running()).toContain(APP);
    expect(state()).toMatchObject({ state: 'running', settled: false });
  }, LONG);

  it('28. docker is silent at the end: it is not said whether the bot runs', async () => {
    await botIn('off');
    h.hook = () => { fake.silent = ['ps']; return { ok: false, error: 'fetch failed' }; };
    expect((await start()).success).toBe(false);
    const { lastError } = stored().maintenance;
    expect(told()).toEqual({ outcome: 'unsure', text: `Can't confirm whether B1 runs: docker did not answer. ${lastError.charAt(0).toUpperCase()}${lastError.slice(1)}.` });
  }, LONG);

  it('28. an order that breaks off on an error asks docker as well', async () => {
    await botIn('off');
    h.hook = () => { throw new Error('boom'); };
    expect(await start()).toEqual({ success: false, error: 'The order stopped on an unexpected error: boom' });
    expect(told()).toEqual({ outcome: 'unsure', text: "B1 runs, but can't confirm that it runs normally: boom." });
  }, LONG);

  it('29. the intent is refused: bad, no docker call that changes anything, the record byte for byte', async () => {
    await botIn('off');
    const text = JSON.stringify(record());
    const from = fake.calls.length;
    const spy = refuseWrites(b1 => b1.maintenance.state === 'running');
    expect(await start()).toEqual({ success: false, error: 'The state change was not recorded, so nothing was changed: ENOSPC' });
    spy.mockRestore();
    expect(JSON.stringify(record())).toBe(text);
    expect(touched(from)).toEqual([]);
    expect(m.login.canLogin).toBe(false);
    expect(told()).toEqual({ outcome: 'bad', text: 'B1 could not be started: The state change was not recorded, so nothing was changed: ENOSPC' });
  }, LONG);

  it('29. a later save is refused: not settled, and said so', async () => {
    await botIn('off');
    refuseWrites(b1 => b1.maintenance.state === 'running' && b1.maintenance.settled);
    const r = await start();
    expect(r.success).toBe(false);
    expect(r.error).toContain('The manager could not record this (ENOSPC)');
    expect(told()).toEqual({ outcome: 'unsure', text: "B1 runs, but can't confirm that it runs normally: the manager could not record how it ended (ENOSPC)." });
    expect(state()).toMatchObject({ state: 'running', settled: false });
  }, LONG);
});

describe('M10-12 30 and 31: Restart', () => {
  it('30. from Off with the app down: the order starts it, with no stop and no lane', async () => {
    await botIn('off');
    const lanes: unknown[] = [];
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file) === registryPath) lanes.push(JSON.parse(String(data)).instances.b1.lane);
      return write(file, data, ...rest);
    });
    const from = fake.calls.length;
    const r = await viaRoute('/:id/restart');
    expect(r).toMatchObject({ status: 200, end: { type: 'bot:restarted' } });
    expect(lanes.filter(Boolean)).toEqual([]);
    expect(composeCalls(from, 'rm')).toEqual([]);
    expect(state()).toEqual(RUNNING);
    expect(h.hooks).toEqual(['running']);
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 was restarted.' });
    expect(steps()).toEqual(['ready:done', 'start:done', 'online:working']);
  }, LONG);

  it('30. from Off with the app running: the order, then the lane, the stop and the start', async () => {
    await offButRuns();
    const app = fake.containers[APP].created;
    const order: string[] = [];
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      const b1 = String(file) === registryPath ? JSON.parse(String(data)).instances.b1 : null;
      if (b1?.maintenance.settled && b1.maintenance.state === 'running' && !order.includes('settled')) order.push('settled');
      if (b1?.lane && !order.includes('lane')) order.push('lane');
      return write(file, data, ...rest);
    });
    expect(await restart()).toEqual({ success: true });
    expect(order).toEqual(['settled', 'lane']);
    expect(h.hooks).toEqual(['running']);
    expect(fake.containers[APP].created).toBeGreaterThan(app);
    expect(stored().lane).toBeUndefined();
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 was restarted.' });
    expect(steps()).toEqual(['ready:done', 'stop:done', 'start:done', 'online:working']);
  }, LONG);

  it('30. the same with a hook that gives no answer: the bot still gets a new container', async () => {
    await offButRuns();
    const app = fake.containers[APP].created;
    h.hook = () => ({ ok: false, error: 'fetch failed' });
    expect(await restart()).toEqual({ success: true });
    expect(fake.containers[APP].created).toBeGreaterThan(app);
    expect(state()).toMatchObject({ state: 'running', settled: false });
    expect(told()).toEqual({ outcome: 'waits', text: 'B1 was restarted.' });
    expect(steps()).toEqual(['ready:failed', 'stop:done', 'start:done', 'online:working']);
  }, LONG);

  it('30. from Maintenance: no order, and Maintenance stays', async () => {
    await botIn('maintenance');
    const before = stored().maintenance;
    const app = fake.containers[APP].created;
    expect(await restart()).toEqual({ success: true });
    expect(stored().maintenance).toEqual(before);
    expect(h.hooks).toEqual([]);
    expect(m.login.canLogin).toBe(false);
    expect(fake.containers[APP].created).toBeGreaterThan(app);
    expect(steps()).toEqual(['stop:done', 'start:done', 'online:working']);
  }, LONG);

  it('30. a restart that is run again asks for Off before its stop and gives no order', async () => {
    await offButRuns();
    patchRecord({ lane: { op: 'restart', id: 'l1', by: 'person', wasRunning: true, startedAt: '2026-12-28T00:00:00.000Z' } });
    const from = fake.calls.length;
    expect(await containerManager.restartBot('b1', { resume: true })).toEqual({ success: false, error: OFF_REFUSAL });
    expect(touched(from)).toEqual([]);
    expect(state()).toMatchObject({ state: 'off', settled: true });
  }, LONG);

  it('31. docker shows the container from before: not told as restarted', async () => {
    await runningBot();
    const app = { ...fake.containers[APP] };
    fake.extra = (cmd, args) => {
      // Neither the removal nor the up replaces it.
      if (cmd === 'docker' && args[0] === 'compose' && args.includes('up') && args.includes('app')) { fake.containers[APP] = { ...app }; return { code: 0, out: '', err: '' }; }
      return undefined;
    };
    const r = await restart();
    expect(r).toEqual({ success: false, error: "docker still shows the container from before, so the manager can't confirm the restart" });
    expect(told()).toEqual({ outcome: 'unsure', text: "Can't confirm that B1 was restarted: docker still shows the container from before." });
    expect(stored().onlineWait).toBeUndefined();
  }, LONG);
});

describe('M10-12 32 to 35: the other operations', () => {
  it('32. a step start leaves a bot in Off alone', async () => {
    await botIn('off');
    const before = record();
    const from = fake.calls.length;
    expect(await start({ step: true })).toEqual({ success: false, error: OFF_REFUSAL });
    expect(touched(from)).toEqual([]);
    expect(record()).toEqual(before);
    expect(m.events).toEqual([]);
  }, LONG);

  it('32. a step start of a bot in Maintenance gives no order', async () => {
    await botIn('maintenance');
    appGone();
    const before = stored().maintenance;
    expect(await start({ step: true })).toEqual({ success: true });
    expect(stored().maintenance).toEqual(before);
    expect(h.hooks).toEqual([]);
  }, LONG);

  it('33. a second request, the state check and an Update find the bot busy during the whole Start', async () => {
    await botIn('off');
    let seen = 0;
    const probe = async () => {
      seen++;
      const busy = "Operation 'start' already in progress";
      expect(containerManager.isBotBusy('b1')).toBe('start');
      expect(await call('/:id/start')).toEqual({ status: 409, body: { success: false, error: busy } });
      expect(await call('/:id/restart')).toEqual({ status: 409, body: { success: false, error: busy } });
      expect(await orderMaintenance('b1', 'off', '', (_r: OrderResult) => {})).toEqual({ accepted: false, status: 409, error: busy });
      await expect(containerManager.pullAndRebuild('b1', { by: 'schedule' })).rejects.toThrow("Operation 'start' is already in progress for this bot");
      const { maintenance } = stored();
      await reconcileMaintenance();
      expect(stored().maintenance).toEqual(maintenance);
    };
    const probes: Array<Promise<void>> = [];
    fake.onUp = () => { probes.push(probe()); };
    h.hook = async () => { await probe(); };
    expect(await start()).toEqual({ success: true });
    await Promise.all(probes);
    expect(seen).toBeGreaterThan(1);
    expect(state()).toEqual(RUNNING);
  }, LONG);

  it('34. the Running of a migration starts nothing that is down', async () => {
    await botIn('maintenance');
    appGone();
    const from = fake.calls.length;
    const r = await containerManager.withExternalBotOp('b1', 'migrate', () => runOrderInOp('b1', 'running', '', 'migrate'));
    expect(r).toMatchObject({ settled: true, text: "The state is Running, and the bot's database login is restored. The bot is stopped, so it takes the order when it next runs." });
    expect(touched(from)).toEqual([]);
    expect(running()).toEqual([DB]);
    expect(m.events.filter(e => e !== 'login-read')).toEqual(['login-open']);
  }, LONG);

  it('35. an Update of a bot in Off builds and starts nothing', async () => {
    await botIn('off');
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(upsFrom(from)).toEqual([]);
    expect(running()).toEqual([DB]);
    expect(stored().lastWork).toMatchObject({ outcome: 'good', text: `Built ${h.head.slice(0, 7)}. The bot is stopped, as it was before. The new version starts with the next Start.` });
    expect(state()).toMatchObject({ state: 'off', settled: true });
  }, LONG);
});

describe('M10-12B with NM215: the list after an order that started the bot', () => {
  it.each<[string, () => Promise<unknown>]>([['Start', () => start()], ['Restart', () => restart()]])('%s from Off with the app down leaves the read of docker current', async (_name, act) => {
    await botIn('off');
    const before = containerManager.getReconcileRead('b1')?.statusCheckedAt ?? null;
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await act()).toEqual({ success: true });
    const read = containerManager.getReconcileRead('b1');
    expect(read?.statusCheckedAt).not.toBe(before);
    expect(read).toMatchObject({ servicesUp: ['app'], containersLive: ['app'], databaseUp: true });
  }, LONG);
});
