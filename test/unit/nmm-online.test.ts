import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The wait for "online" and the end of a work whose bot never reports, where docker or instances.json gives an unusual
// answer. The rig is that of m10-12-online.test.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nmm-online-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    pushed: [] as Array<{ type: string; data: any }>,
    hook: null as null | ((state: string) => any),
    pgDump: null as null | (() => any),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const mod: any = (await import('./nm72-fake')).childProcessMock(await importOriginal());
  const { withDumpHolder } = await import('./dump-fake');
  const spawn = withDumpHolder((cmd, args, opts) => (args.includes('pg_dump') ? h.pgDump!() : mod.spawn(cmd, args, opts)));
  return { ...mod, spawn, default: { ...mod, spawn } };
});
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
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: any) => { h.pushed.push({ type, data }); } }));
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async () => ({ dm: 'sent' }),
}));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_inst: unknown, action: string, _method: string, body: any) => {
    if (action !== 'maintenance') return { ok: true, status: 200, body: { success: true } };
    const { fake } = await import('./nm72-fake');
    if (fake.containers['b1-app-1']?.state !== 'running') return { ok: false, error: 'connect ECONNREFUSED' };
    return await h.hook?.(body.state) ?? { ok: true, status: 200, body: { success: true, saved: true, restarting: true } };
  },
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));
vi.mock('../../src/instance/setAside', async (o) => ({ ...(await o<typeof import('../../src/instance/setAside')>()), noStartCause: async () => null }));

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';
import { logCollectors } from '../../src/build/logCollector';
import * as containerManager from '../../src/docker/containerManager';
import type { LaneResult } from '../../src/docker/containerManager';
import { forgetReport, recordReport, ReportState } from '../../src/instance/botReport';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { MAINTENANCE_TIMING, reconcileMaintenance, resetMaintenanceState, runMaintenanceOrder } from '../../src/instance/maintenance';
import { schemaBackup } from '../../src/instance/schemaBackup';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { m, resetMigrate } from './migrate-fake';
import { DB } from './nm72-bot';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { writeBot, makeOrigin, quiet, patchRecord } = bench;

const APP = 'b1-app-1';
const PLAIN = { sourceUrl: 'https://github.com/x/plain-bot' };
const LONG = 90_000;
const SEC = 1000;
const MIN = 60 * SEC;
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const UNSEEN = "The manager can't see whether it answers in Discord.";
const RUNS_UNKNOWN = "Can't confirm whether the bot runs: docker did not answer.";

const registryFile = path.join(h.dir, 'instances.json');
const logFolder = path.join(h.dir, 'work-logs', 'b1');
const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const stored = (): any => JSON.parse(registryText()).instances.b1;
const logText = (id: string) => fs.readFileSync(path.join(logFolder, `${id}.json`), 'utf-8');

// ─── The clock ───

const realTimeout = globalThis.setTimeout;
const breath = (ms = 1) => new Promise<void>(resolve => { realTimeout(resolve, ms); });
const flush = () => breath(15);
async function run<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const end = work.finally(() => { over = true; });
  end.catch(() => {});
  while (!over) {
    await vi.advanceTimersByTimeAsync(10);
    await breath();
  }
  return end;
}
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 4000 && !check(); i++) {
    await vi.advanceTimersByTimeAsync(5);
    await breath();
  }
  expect(check()).toBe(true);
}
async function moveTo(time: number): Promise<void> {
  while (Date.now() < time) {
    await vi.advanceTimersByTimeAsync(Math.min(5 * SEC, time - Date.now()));
    await breath();
  }
  await flush();
}

// ─── The dumps ───

let holdDump = false;
let endDump: (() => void) | null = null;
h.pgDump = () => {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    child.stdout.end('PGDMP');
    child.stderr.end('');
    setImmediate(() => child.emit('close', 0));
  };
  child.kill = () => { end(); return true; };
  endDump = end;
  if (!holdDump) setTimeout(end, 1);
  return child;
};

// ─── The bot ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function row(): Promise<any> {
  const layer = router.stack.find((l: any) => l.route?.path === '/' && l.route.methods.get);
  const res: any = { status() { return this; }, json(b: unknown) { this.body = b; return this; } };
  await run(Promise.resolve(layer.route.stack.at(-1).handle({ params: {}, query: {}, body: {} }, res)));
  return res.body.bots[0];
}
const says = (state: ReportState, detail?: string) => recordReport('b1', state, detail);
const start = () => containerManager.startBot('b1');
async function good(work: Promise<LaneResult>): Promise<LaneResult> {
  const answer = await run(work);
  expect(answer).toMatchObject({ success: true });
  return answer;
}
async function runningBot(database = false): Promise<void> {
  await run(bench.runningBot(database));
  says('online');
  await flush();
  forgetReport('b1');
}
async function botInMaintenance(): Promise<void> {
  await runningBot(true);
  expect((await run(runMaintenanceOrder('b1', 'maintenance', 'Back soon'))).settled).toBe(true);
}
/** A bot whose app has no hooks and never reports. */
async function plainBot(): Promise<void> {
  writeBot(false, PLAIN);
  await run(bench.runningBot(false));
}
/** Runs once the containers of a start are up, while it still holds the lock. */
const onceStarted = (then: () => void) => {
  logCollectors.get('b1').on('log', (entry: { message: string }) => { if (entry.message === '[Success] B1 is now running!') then(); });
};

let W: { id: string; since: number };
async function begin(act: () => Promise<LaneResult>, base: string | (() => string)): Promise<void> {
  await good(act());
  const { lastWork, onlineWait } = stored();
  expect(lastWork).toMatchObject({ waits: true, text: `${typeof base === 'string' ? base : base()} ${WAITS}` });
  expect(onlineWait).toMatchObject({ id: lastWork.id });
  W = { id: lastWork.id, since: Date.parse(lastWork.endedAt) };
}
async function waitedStart(database = false): Promise<void> {
  await runningBot(database);
  await good(containerManager.stopBot('b1'));
  await begin(start, 'B1 was started.');
}
const at = (ms: number) => moveTo(W.since + ms);
const expectStillWaits = () => expect(stored().onlineWait).toMatchObject({ id: W.id });
async function expectEnded(outcome: string, text: string): Promise<void> {
  for (let i = 0; i < 100 && stored().onlineWait; i++) await breath(10);
  expect(stored()).not.toHaveProperty('onlineWait');
  expect(stored().lastWork).toMatchObject({ id: W.id, outcome, text });
}

let clock = 0;
beforeAll(() => makeOrigin(), LONG);
beforeEach(() => {
  bench.reset();
  resetMigrate();
  resetHolder();
  for (const left of ['active-ops.json', 'backups', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  containerManager.setContainerBroadcast((type, data) => { h.pushed.push({ type, data }); });
  forgetReport('b1');
  resetMaintenanceState();
  Object.assign(h, { pushed: [], hook: null });
  holdDump = false;
  endDump = null;
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  Object.defineProperty(m.sidecar, DB, { get: () => fake.containers[DB]?.state === 'running', enumerable: true, configurable: true });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  clock = Math.max(Date.now(), clock + 10 * MIN);
  vi.useFakeTimers({ now: clock, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  quiet();
  endDump?.();
  await until(() => containerManager.isBotBusy('b1') === null);
  says('online');
  await flush();
  clock = Date.now();
  vi.useRealTimers();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('a waiting report after an order Running', () => {
  it('the state check saves the order and it is still not finished: the waiting does not end the wait before the 10 minutes', async () => {
    await runningBot(true);
    delete fake.containers[APP];
    patchRecord({ maintenance: { state: 'running', message: '', orderedAt: '2026-12-28T10:00:00.000Z', settled: false, login: 'open', hook: 'unconfirmed', prior: { state: 'maintenance', message: '' }, savedByBot: 'maintenance' } });
    await begin(start, 'B1 was started.');
    says('waiting', 'in maintenance');
    await at(70 * SEC);
    h.hook = () => ({ ok: false, error: 'timeout' });
    const before = stored().updatedAt;
    await run(reconcileMaintenance());
    await until(() => containerManager.isBotBusy('b1') === null);
    expect(stored().updatedAt).not.toBe(before);
    expect(stored().maintenance).toMatchObject({ state: 'running', hook: 'unconfirmed' });
    await at(10 * MIN - 5 * SEC);
    expectStillWaits();
    await at(10 * MIN + SEC);
    await expectEnded('bad', 'B1 was started. It is not online. It says: in maintenance.');
  }, LONG);

  it('a Start in Maintenance beside a running backup: the bot has its 180 s to leave maintenance', async () => {
    await botInMaintenance();
    holdDump = true;
    const backup = fleetBackup.backupNow('b1');
    await until(() => endDump !== null);
    await begin(start, 'B1 left maintenance.');
    says('waiting', 'its files are not read yet');
    await at(120 * SEC);
    expectStillWaits();
    says('online');
    await expectEnded('good', 'B1 left maintenance. It is online.');
    endDump!();
    expect(await run(backup)).toMatchObject({ success: true });
  }, LONG);
});

describe('the answer of a start', () => {
  it('of a bot that was down and stays in maintenance: only the warning, and no field for the wait', async () => {
    await botInMaintenance();
    delete fake.containers[APP];
    h.hook = () => ({ ok: true, status: 200, body: { success: true, stays: 'order' } });
    expect(await run(start())).toEqual({ success: true, warning: "it stays in maintenance: the main database holds a maintenance order; it leaves when the main's state is Running." });
  }, LONG);
});

describe('a schema backup during the wait', () => {
  const ID = '1793097000123456|16384';
  const { dumpTimeoutMs } = fleetBackup.dumpTiming;
  beforeEach(() => { fleetBackup.dumpTiming.dumpTimeoutMs = 20 * MIN; });
  afterEach(() => { fleetBackup.dumpTiming.dumpTimeoutMs = dumpTimeoutMs; });
  async function heldDump(): Promise<void> {
    await waitedStart(true);
    fake.extra = (_cmd, args) => (args.join(' ').includes('pg_postmaster_start_time') ? { code: 0, out: `${ID}\n`, err: '' } : undefined);
    holdDump = true;
    await at(5 * SEC);
    expect(await run(schemaBackup('b1', { from: 12, to: 13, database: ID, ask: 'ask-12' }))).toEqual({ state: 'running' });
    await until(() => endDump !== null);
    await at(11 * MIN);
    h.pushed = [];
  }

  it('its end moves the end of the wait that the screen shows, by a push too', async () => {
    await heldDump();
    const ended = Date.now();
    endDump!();
    await until(() => !fleetBackup.inFlightLaneBlocker());
    await until(() => h.pushed.some(p => p.type === 'bot:updated' && Date.parse(p.data?.onlineWait?.until) > W.since + 20 * MIN));
    const left = Date.parse((await row()).onlineWait.until) - ended;
    expect(left).toBeGreaterThanOrEqual(10 * MIN);
    expect(left).toBeLessThan(10 * MIN + 10 * SEC);
  }, LONG);

  it('its end while instances.json does not read: no push without a bot', async () => {
    await heldDump();
    const text = registryText();
    fs.writeFileSync(registryFile, '{');
    endDump!();
    await until(() => !fleetBackup.inFlightLaneBlocker());
    await moveTo(Date.now() + 10 * SEC);
    const pushed = h.pushed.filter(p => p.type === 'bot:updated');
    fs.writeFileSync(registryFile, text);
    expect(Date.parse((await row()).onlineWait.until)).toBeGreaterThan(W.since + 20 * MIN);
    expect(pushed.filter(p => !p.data)).toEqual([]);
  }, LONG);
});

describe('the end of the wait', () => {
  it('online while docker still gives no answer: the bot runs, so the doubt of the update about that goes', async () => {
    await runningBot();
    onceStarted(() => { fake.silent = ['ps']; });
    await begin(() => containerManager.pullAndRebuild('b1'), () => stored().lastUpdate.text);
    const { text } = stored().lastUpdate;
    expect(text.endsWith(` ${RUNS_UNKNOWN}`)).toBe(true);
    says('online');
    await expectEnded('good', `${text.replace(` ${RUNS_UNKNOWN}`, '')} It is online.`);
    fake.silent = [];
  }, LONG);

  it('of a bot that a readable instances.json no longer lists: nothing is written and nothing is logged as an error', async () => {
    await waitedStart();
    const reg = JSON.parse(registryText());
    delete reg.instances.b1;
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    const before = { registry: registryText(), log: logText(W.id) };
    vi.mocked(console.error).mockClear();
    says('online');
    await flush();
    await flush();
    expect({ registry: registryText(), log: logText(W.id) }).toEqual(before);
    expect(vi.mocked(console.error).mock.calls).toEqual([]);
  }, LONG);

  it('while instances.json does not read: its end is kept in the log file and in memory, and no push goes out without a bot', async () => {
    await waitedStart();
    const text = registryText();
    fs.writeFileSync(registryFile, '{');
    h.pushed = [];
    says('online');
    await flush();
    await flush();
    const pushed = [...h.pushed];
    fs.writeFileSync(registryFile, text);
    expect(JSON.parse(logText(W.id)).work).toMatchObject({ outcome: 'good', text: 'B1 was started. It is online.' });
    const bot = await row();
    expect(bot.onlineWait).toBeNull();
    expect(bot.lastWork).toMatchObject({ id: W.id, outcome: 'good', text: expect.stringMatching(/^B1 was started\. It is online\. \(this result is not saved/) });
    expect(pushed.filter(p => p.type === 'bot:updated')).toEqual([]);
  }, LONG);
});

describe('the end of a start whose bot never reports', () => {
  const RESTARTS = '{{.State.Restarting}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}';
  const told = () => { const { outcome, text } = stored().lastWork; return { outcome, text }; };
  /** The next start keeps the container: a waiting change is applied to one that runs, and one that has ended is started again. `unread`: docker gives no answer about it before the start. */
  async function keepsContainer(restarts: number, { state = 'running', unread = false }: { state?: 'running' | 'exited'; unread?: boolean } = {}): Promise<() => number> {
    await plainBot();
    if (state === 'running') await good(containerManager.buildBot('b1'));
    Object.assign(fake.containers[APP], { restarts, state });
    let refused = 0;
    fake.extra = (_cmd, args) => {
      if (args[0] === 'compose' && args.includes('up')) {
        if (state === 'exited') Object.assign(fake.containers[APP], { state: 'running', restarts: 0, startedAt: ++fake.starts });
        return { code: 0, out: '', err: '' };
      }
      return unread && refused === 0 && args[0] === 'ps' && args.includes('-a') && args.includes('-q') && ++refused ? { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } : undefined;
    };
    return () => refused;
  }

  it('its container had ended after 3 restarts and runs again: those 3 are not told as restarts since', async () => {
    await keepsContainer(3, { state: 'exited' });
    await good(start());
    expect(fake.containers[APP].restarts).toBe(0);
    expect(told()).toEqual({ outcome: 'good', text: `B1 was started. ${UNSEEN}` });
  }, LONG);

  it('docker did not show the container before, and it has 3 restarts: whether they came since is not known', async () => {
    const refused = await keepsContainer(3, { unread: true });
    await good(start());
    expect(refused()).toBe(1);
    expect(told()).toEqual({ outcome: 'unsure', text: "The waiting change was applied to B1. Docker has restarted its container 3 times. Can't confirm whether that was since: docker did not give the count from before." });
  }, LONG);

  it('docker did not show the container before, and it was never restarted: good', async () => {
    const refused = await keepsContainer(0, { unread: true });
    await good(start());
    expect(refused()).toBe(1);
    expect(told()).toEqual({ outcome: 'good', text: `The waiting change was applied to B1. ${UNSEEN}` });
  }, LONG);

  it('the container ends between two answers of docker: bad', async () => {
    await plainBot();
    await good(containerManager.stopBot('b1'));
    onceStarted(() => { fake.extra = (_cmd, args) => (args.includes(RESTARTS) ? { code: 0, out: 'false false 0 2026-12-31T10:00:00.5Z', err: '' } : undefined); });
    await good(start());
    expect(told()).toEqual({ outcome: 'bad', text: 'B1 was started. It does not run now: docker shows no running container of it.' });
  }, LONG);

  it('docker restarts it right now for the first time: told as one restart', async () => {
    await plainBot();
    await good(containerManager.stopBot('b1'));
    onceStarted(() => { fake.containers[APP].state = 'restarting'; });
    await good(start());
    expect(told()).toEqual({ outcome: 'unsure', text: 'B1 was started. Docker has restarted it once since.' });
  }, LONG);
});
