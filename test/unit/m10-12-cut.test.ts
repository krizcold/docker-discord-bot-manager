import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-12, cases 60 and 61: a Start or a Restart that a restart of the manager cut around its order to Running, and what
// the manager's start and its state check then make of it. The rig is that of m10-8-cut.test.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-12-cut-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    hooks: [] as string[], hookFails: false,
  };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_inst: unknown, action: string, _method: string, body: any) => {
    if (action !== 'maintenance') return { ok: true, status: 200, body: { success: true } };
    const { fake } = await import('./nm72-fake');
    if (h.hookFails || fake.containers['b1-app-1']?.state !== 'running') return { ok: false, error: 'connect ECONNREFUSED' };
    h.hooks.push(body.state);
    return { ok: true, status: 200, body: { success: true, saved: true, restarting: true } };
  },
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import { logCollectors } from '../../src/build/logCollector';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { MAINTENANCE_TIMING, reconcileMaintenance, runMaintenanceOrder } from '../../src/instance/maintenance';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { FLEET_DB, m, resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { cutBench } from './nm86-cut';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, runningBot, makeOrigin } = bench;
const disk = cutBench(h);
const { boot, idle } = disk;

const APP = 'b1-app-1';
const DB = FLEET_DB.containerName;
const LONG = 90_000;
const registryFile = path.join(h.dir, 'instances.json');
const running = () => Object.keys(fake.containers).filter(n => fake.containers[n].state === 'running').sort();
const cutText = (kind: string) => `The ${kind} of B1 was cut off: can't confirm how it ended.`;
const waitsText = (base: string) => `${base} The manager waits until it says that it is online, 10 minutes at most.`;
const steps = (work: any): string[] => work.steps.map((s: any) => `${s.id}:${s.state}`);

type Moment = 'before' | 'after';
/** The login that the database has at the cut: it is no part of the disk. */
let loginAtCut: typeof m.login | null = null;
let point: ((b1: any, moment: Moment) => boolean) | null = null;
function watchWrites(): void {
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const b1 = String(file) === registryFile ? JSON.parse(String(data)).instances.b1 : null;
    const cut = (moment: Moment) => {
      if (!b1 || loginAtCut || !point?.(b1, moment)) return;
      loginAtCut = { ...m.login };
      disk.takeCut();
    };
    cut('before');
    write(file, data, ...rest);
    cut('after');
  });
}
const ordered = (b1: any) => b1.maintenance?.state === 'running' && !b1.maintenance.settled;
const beforeIntent = (b1: any, moment: Moment) => moment === 'before' && ordered(b1);
const afterIntent = (b1: any, moment: Moment) => moment === 'after' && ordered(b1);
const afterLane = (b1: any, moment: Moment) => moment === 'after' && !!b1.lane;

const router: any = createBotRoutes({ clients: new Set() } as any);
/** What the list says of a wait for "online": the work waited for, or null. */
async function waitsNow(): Promise<any> {
  const res: any = { status() { return this; }, json(b: unknown) { this.body = b; return this; } };
  await router.stack.find((l: any) => l.route?.path === '/' && l.route.methods.get).route.stack.at(-1).handle({ params: {}, query: {}, body: {} }, res);
  return res.body.bots[0]?.onlineWait ?? null;
}
/** The bot repeats that it is online until nothing waits for it any more. */
async function saysOnline(): Promise<void> {
  await vi.waitFor(async () => {
    if (await waitsNow()) recordReport('b1', 'online');
    expect(await waitsNow()).toBeNull();
  }, { timeout: 15_000, interval: 5 });
  forgetReport('b1');
}

/** Runs a work, cuts it at the point, and leaves disk, docker and login as they were there. */
async function cutAt(at: NonNullable<typeof point>, run: () => Promise<unknown>): Promise<void> {
  loginAtCut = null;
  point = at;
  await run();
  point = null;
  // The memory of a manager that ends drops its wait.
  await saysOnline();
  disk.putBack();
  m.login = loginAtCut!;
  h.hooks = [];
  m.events = [];
}
const pass = async () => { await reconcileMaintenance(); await idle(); };
const start = () => containerManager.startBot('b1');
const restart = () => containerManager.restartBot('b1');
/** b1 in Off, or in Maintenance with its app gone; with `appRuns` its app was started outside the manager. */
async function down(state: 'off' | 'maintenance', appRuns = false): Promise<void> {
  await runningBot(true);
  const app = { ...fake.containers[APP] };
  expect((await runMaintenanceOrder('b1', state, 'Back soon')).settled).toBe(true);
  if (appRuns) fake.containers[APP] = { ...app, created: ++fake.seq };
  else delete fake.containers[APP];
}
const wasCut = (kind: string) => {
  expect(containerManager.isBotBusy('b1')).toBeNull();
  expect(stored().lastWork).toMatchObject({ kind, outcome: 'unsure', text: cutText(kind) });
  expect(stored()).not.toHaveProperty('lane');
};

beforeAll(() => makeOrigin(), LONG);
beforeEach(() => {
  bench.reset();
  resetMigrate();
  Object.assign(h, { hooks: [], hookFails: false });
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 20, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  Object.defineProperty(m.sidecar, DB, { get: () => fake.containers[DB]?.state === 'running', enumerable: true, configurable: true });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  for (const left of ['active-ops.json', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  disk.forgetCut();
  point = null;
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  watchWrites();
});
afterEach(async () => {
  point = null;
  await idle();
  await saysOnline();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  disk.removeCut();
});

describe('M10-12 60. a Start cut after the intent of its order', () => {
  it('from Off: it was cut off, and the state check runs the order once more, its start included', async () => {
    await down('off');
    await cutAt(afterIntent, start);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: false, prior: { state: 'off' } });
    await boot();
    wasCut('start');
    expect(running()).toEqual([DB]);

    await pass();
    expect(running()).toEqual([APP, DB].sort());
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'confirmed', login: 'open' });
    expect(h.hooks).toEqual(['running']);
    expect(m.login.canLogin).toBe(true);
    // The order of the state check is no work, so the outcome stands.
    wasCut('start');
    await pass();
    expect(h.hooks).toEqual(['running']);
  }, LONG);

  it('from Maintenance with the app down: Running settles, the bot stays down, and after the next Start the check tells it', async () => {
    await down('maintenance');
    await cutAt(afterIntent, start);
    await boot();
    wasCut('start');

    await pass();
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'unconfirmed', login: 'open' });
    expect(running()).toEqual([DB]);
    expect(h.hooks).toEqual([]);

    expect(await start()).toMatchObject({ success: true });
    expect(h.hooks).toEqual([]);
    expect(stored().lastWork.text).toBe(waitsText('B1 was started.'));
    await pass();
    expect(h.hooks).toEqual(['running']);
    expect(stored().maintenance).toMatchObject({ settled: true, hook: 'confirmed' });
  }, LONG);
});

describe('M10-12 60. a cut Start and the wait for "online"', () => {
  it('from Off: the order of the state check starts the bot, and that is no work and has no wait', async () => {
    await down('off');
    await cutAt(afterIntent, start);
    await boot();
    await pass();
    expect(running()).toEqual([APP, DB].sort());
    expect(await waitsNow()).toBeNull();
    recordReport('b1', 'online');
    await pass();
    wasCut('start');
    expect(stored()).not.toHaveProperty('onlineWait');
  }, LONG);

  it('from Maintenance with the app down: the next Start waits, the hook that the check sends does not end that, and the report does', async () => {
    await down('maintenance');
    await cutAt(afterIntent, start);
    await boot();
    await pass();
    expect(await waitsNow()).toBeNull();

    expect(await start()).toMatchObject({ success: true });
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ kind: 'start', outcome: 'unsure', text: waitsText('B1 was started.'), waits: true });
    expect(await waitsNow()).toMatchObject({ id: lastWork.id });
    await pass();
    expect(h.hooks).toEqual(['running']);
    expect(await waitsNow()).toMatchObject({ id: lastWork.id });
    expect(stored().lastWork).toEqual(lastWork);
    await saysOnline();
    expect(stored().lastWork).toMatchObject({ id: lastWork.id, outcome: 'good', text: 'B1 was started. It is online.' });
    expect(stored()).not.toHaveProperty('onlineWait');
  }, LONG);
});

describe('M10-12 61. a Restart that runs again after a cut and the wait for "online"', () => {
  it.each([['settled', false], ['did not settle', true]])('its order %s before the cut: it gets a wait of its own, which the state check does not end', async (_name, hookFails) => {
    await down('off', true);
    h.hookFails = hookFails;
    await cutAt(afterLane, restart);
    const { id: first } = stored().lane;
    h.hookFails = false;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBe('restart');
    expect(await waitsNow()).toBeNull();
    await idle();

    const { lastWork, onlineWait } = stored();
    const { id, kind, by, startedAt } = lastWork;
    expect(id).not.toBe(first);
    expect(lastWork).toMatchObject({ kind: 'restart', by: 'person', outcome: 'unsure', text: waitsText('B1 was restarted.'), waits: true });
    expect(steps(lastWork)).toEqual(['stop:done', 'start:done', 'online:working']);
    expect(onlineWait).toEqual({ id, kind, by, startedAt });
    expect(await waitsNow()).toMatchObject({ id });
    expect(stored()).not.toHaveProperty('lane');

    await pass();
    expect(h.hooks).toEqual(hookFails ? ['running'] : []);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'confirmed', login: 'open' });
    expect(m.login.canLogin).toBe(true);
    expect(await waitsNow()).toMatchObject({ id });
    expect(stored().onlineWait).toEqual(onlineWait);

    await saysOnline();
    expect(stored().lastWork).toMatchObject({ id, outcome: 'good', text: 'B1 was restarted. It is online.' });
    expect(steps(stored().lastWork)).toEqual(['stop:done', 'start:done', 'online:done']);
    expect(stored().lastWork).not.toHaveProperty('waits');
    expect(stored()).not.toHaveProperty('onlineWait');
  }, LONG);
});

describe('M10-12 61. a Restart from Off that was cut', () => {
  it('before the intent of its order: the state is still Off and nothing starts', async () => {
    await down('off');
    await cutAt(beforeIntent, restart);
    await boot();
    wasCut('restart');
    await pass();
    expect(stored().maintenance).toMatchObject({ state: 'off', settled: true, login: 'blocked' });
    expect(running()).toEqual([DB]);
    expect(m.login.canLogin).toBe(false);
    expect(h.hooks).toEqual([]);
  }, LONG);

  it('after it: one order more, and the bot runs', async () => {
    await down('off');
    await cutAt(afterIntent, restart);
    await boot();
    wasCut('restart');
    await pass();
    expect(running()).toEqual([APP, DB].sort());
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'confirmed', login: 'open' });
    expect(h.hooks).toEqual(['running']);
  }, LONG);

  it.each([['settled', false], ['did not settle', true]])('after the lane of a bot that ran, whose order %s: it runs again without an order', async (_name, hookFails) => {
    await down('off', true);
    h.hookFails = hookFails;
    await cutAt(afterLane, restart);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: !hookFails });
    const app = fake.containers[APP].created;
    h.hookFails = false;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBe('restart');
    await idle();
    expect(fake.containers[APP].created).toBeGreaterThan(app);
    expect(stored().lastWork).toMatchObject({ kind: 'restart', outcome: 'unsure', text: waitsText('B1 was restarted.') });
    expect(stored().lastWork.steps.map((s: any) => s.id)).toEqual(['stop', 'start', 'online']);
    expect(stored()).not.toHaveProperty('lane');
    expect(h.hooks).toEqual([]);

    await pass();
    expect(h.hooks).toEqual(hookFails ? ['running'] : []);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'confirmed', login: 'open' });
    expect(m.login.canLogin).toBe(true);
    expect(running()).toEqual([APP, DB].sort());
  }, LONG);
});
