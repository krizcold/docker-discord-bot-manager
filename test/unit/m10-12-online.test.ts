import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-12, the wait for "online": who gets it, what counts, how it ends and what ends it early. The real
// containerManager, maintenance, schemaBackup and fleetBackup run on a clock the test moves; docker is nm72-fake.ts, git
// is real, and the bot's hook is h.hook.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-12-online-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    pushed: [] as Array<{ type: string; data: any }>,
    hook: null as null | ((state: string) => any),
    fenceWarning: null as string | null,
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
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => h.fenceWarning }));
vi.mock('../../src/instance/setAside', async (o) => ({ ...(await o<typeof import('../../src/instance/setAside')>()), noStartCause: async () => null }));

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';
import { logCollectors } from '../../src/build/logCollector';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import type { LaneResult } from '../../src/docker/containerManager';
import { forgetReport, recordReport, ReportState } from '../../src/instance/botReport';
import { chainRules } from '../../src/instance/chain';
import { watchDatabase } from '../../src/instance/dbWatch';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { MAINTENANCE_TIMING, reconcileMaintenance, resetMaintenanceState, runMaintenanceOrder } from '../../src/instance/maintenance';
import { lastEnd, schemaBackup } from '../../src/instance/schemaBackup';
import type { ChainRecord } from '../../src/types';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { m, resetMigrate } from './migrate-fake';
import { DB } from './nm72-bot';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { writeBot, onlineBot, makeOrigin, moveOrigin, commits, botSays, quiet, patchRecord } = bench;

const APP = 'b1-app-1';
const PLAIN = { sourceUrl: 'https://github.com/x/plain-bot' };
const TOKEN = 'tok-b1-0123456789';
const LONG = 90_000;
const SEC = 1000;
const MIN = 60 * SEC;
const LOGIN_REFUSED = 'the database refuses the login of the bot';
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const NOT_WITHIN = "Can't confirm that it is online: it has not said so within 10 minutes.";
const UNSEEN = "The manager can't see whether it answers in Discord.";
const GONE = 'It does not run now: docker shows no running container of it.';
const began = (word: string) => `Can't confirm that it is online: its ${word} began before it said so.`;

const registryFile = path.join(h.dir, 'instances.json');
const logFolder = path.join(h.dir, 'work-logs', 'b1');
const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const registry = (): any => JSON.parse(registryText());
const stored = (): any => registry().instances.b1;
const logFile = (id: string) => path.join(logFolder, `${id}.json`);
const logOf = (id: string): any => JSON.parse(fs.readFileSync(logFile(id), 'utf-8'));
const short = (steps: any[]) => steps.map(s => `${s.id}:${s.state}`).join(' ');
const joined = (...parts: string[]) => parts.filter(Boolean).join(' ');

// ─── The clock ───

// Taken before a case replaces it: files, git and imports need real time, in which the clock of a case stands still.
const realTimeout = globalThis.setTimeout;
const breath = (ms = 1) => new Promise<void>(resolve => { realTimeout(resolve, ms); });
const flush = () => breath(15);
/** Runs an operation to its end while the clock moves slowly, so that git does not make a report old. */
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
/** Moves the clock in steps, so that a look at docker has its answer before the next one is due. */
async function moveTo(time: number): Promise<void> {
  while (Date.now() < time) {
    await vi.advanceTimersByTimeAsync(Math.min(5 * SEC, time - Date.now()));
    await breath();
  }
  await flush();
}
const idle = () => until(() => containerManager.isBotBusy('b1') === null);

// ─── The writes ───

interface Written { file: string; at: number; b1?: any; note?: any }
let written: Written[] = [];
function watchWrites(): void {
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    write(file, data, ...rest);
    const name = path.basename(String(file));
    if (!name.endsWith('.json')) return;
    const parsed = JSON.parse(String(data));
    written.push({ file: name, at: Date.now(), ...(name === 'instances.json' ? { b1: parsed.instances.b1 } : name === 'active-ops.json' ? { note: parsed.b1 } : {}) });
  });
}

// ─── The dumps ───

let dumpFails: string | null = null;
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
    child.stdout.end(dumpFails ? '' : 'PGDMP');
    child.stderr.end(dumpFails ? `${dumpFails}\n` : '');
    setImmediate(() => child.emit('close', dumpFails ? 1 : 0));
  };
  child.kill = () => { end(); return true; };
  endDump = end;
  if (!holdDump) setTimeout(end, 1);
  return child;
};

// ─── The routes ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'put' | 'post', route: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await run(Promise.resolve(layer.route.stack.at(-1).handle({ params: { id: 'b1' }, query: {}, body }, res)));
  return { status: res.statusCode, body: res.body };
}
const row = async () => (await call('get', '/')).body.bots[0];

// ─── The bot ───

const says = (state: ReportState, detail?: string) => recordReport('b1', state, detail);
const start = (opts: Parameters<typeof containerManager.startBot>[1] = {}) => containerManager.startBot('b1', opts);
const restart = () => containerManager.restartBot('b1');
const stop = () => containerManager.stopBot('b1');
const build = () => containerManager.buildBot('b1');
const update = () => containerManager.pullAndRebuild('b1');
const order = (to: 'running' | 'maintenance' | 'off') => runMaintenanceOrder('b1', to, 'Back soon');
const appGone = () => { delete fake.containers[APP]; };
async function good(work: Promise<LaneResult>): Promise<LaneResult> {
  const answer = await run(work);
  expect(answer).toMatchObject({ success: true });
  return answer;
}
/** Ends the wait of the bot's first start, and leaves no report on record. */
async function firstOnline(): Promise<void> {
  says('online');
  await flush();
  forgetReport('b1');
}
async function runningBot(database = false): Promise<void> {
  await run(bench.runningBot(database));
  await firstOnline();
}
async function stoppedBot(database = false): Promise<void> {
  await runningBot(database);
  await good(stop());
}
/** The bot runs, and a newer build waits to be applied. */
async function pendingBot(): Promise<void> {
  await runningBot();
  await good(build());
  expect(stored().pendingApply).toBe(true);
}
/** A bot whose app has no hooks and never reports. */
async function plainBot(): Promise<void> {
  writeBot(false, PLAIN);
  await run(bench.runningBot(false));
}
async function botIn(to: 'off' | 'maintenance'): Promise<void> {
  await runningBot(true);
  expect((await run(order(to))).settled).toBe(true);
}
/** An order that never settled names no state before it, or the one before that. */
async function neverSettled(to: 'off' | 'maintenance', prior?: 'running'): Promise<void> {
  await botIn(to);
  const { prior: _, ...record } = stored().maintenance;
  patchRecord({ maintenance: { ...record, settled: false, login: 'unconfirmed', ...(prior ? { prior: { state: prior, message: '' } } : {}) } });
}
/** Off, and then its app started outside the manager. */
async function offButRuns(): Promise<void> {
  await runningBot(true);
  const app = { ...fake.containers[APP] };
  expect((await run(order('off'))).settled).toBe(true);
  fake.containers[APP] = { ...app, state: 'running', created: ++fake.seq };
}
/** Runs once the containers of a start are up, while it still holds the lock. */
const onceStarted = (then: () => void) => {
  logCollectors.get('b1').on('log', (entry: { message: string }) => { if (entry.message === '[Success] B1 is now running!') then(); });
};

// ─── The outcomes ───

/** The work whose bot is waited for: `base` is its own sentence, `steps` its steps before "online". */
interface Waited { id: string; kind: string; by: string; base: string; steps: string; startedAt: string; since: number }
let W: Waited;
let clock = 0;

/** Runs a work and takes the state it leaves: it waits, and it says so. */
async function begin(act: () => Promise<LaneResult>, { kind, base, steps, by = 'person' }: { kind: string; base: string | (() => string); steps: string; by?: string }): Promise<LaneResult> {
  written = [];
  h.pushed = [];
  const answer = await good(act());
  await expectWaits({ kind, base, steps, by });
  for (const inner of ['online', 'applied', 'unsure', 'text']) expect(answer).not.toHaveProperty(inner);
  return answer;
}
async function expectWaits({ kind, base, steps, by = 'person' }: { kind: string; base: string | (() => string); steps: string; by?: string }): Promise<void> {
  const { lastWork, onlineWait } = stored();
  const sentence = typeof base === 'string' ? base : base();
  expect(lastWork).toEqual({
    id: expect.any(String), kind, by, outcome: 'unsure', text: `${sentence} ${WAITS}`, waits: true, startedAt: expect.any(String), endedAt: expect.any(String),
    seen: false, steps: expect.any(Array), log: true,
  });
  expect(short(lastWork.steps)).toBe(joined(steps, 'online:working'));
  expect(onlineWait).toEqual({ id: lastWork.id, kind, by, startedAt: lastWork.startedAt });
  expect(logOf(lastWork.id).work).toEqual(lastWork);
  W = { id: lastWork.id, kind, by, base: sentence, steps, startedAt: lastWork.startedAt, since: Date.parse(lastWork.endedAt) };
}
const at = (ms: number) => moveTo(W.since + ms);
function expectStillWaits(): void {
  expect(stored().lastWork).toMatchObject({ id: W.id, outcome: 'unsure', waits: true, text: `${W.base} ${WAITS}` });
  expect(stored().onlineWait).toMatchObject({ id: W.id });
}
/** The wait has ended with this one outcome, without the clock moving on. `online`: the state of the step. */
async function expectEnded(outcome: 'good' | 'bad' | 'unsure', tail: string, online: string): Promise<void> {
  for (let i = 0; i < 100 && stored().onlineWait; i++) await breath(10);
  expectEnd(stored().lastWork, outcome, tail, online);
  expect(stored()).not.toHaveProperty('onlineWait');
  expect(logOf(W.id).work).toEqual(stored().lastWork);
  if (outcome !== 'good') expect(logOf(W.id).lines.at(-1)).toMatchObject({ message: joined(W.base, tail), type: outcome === 'bad' ? 'error' : 'warning' });
}
/** The one outcome of the work that was waited for. */
function expectEnd(work: any, outcome: 'good' | 'bad' | 'unsure', tail: string, online: string): void {
  const text = joined(W.base, tail);
  expect(work).toEqual({ id: W.id, kind: W.kind, by: W.by, outcome, text, startedAt: W.startedAt, endedAt: expect.any(String), seen: false, steps: expect.any(Array), log: true });
  expect(short(work.steps)).toBe(joined(W.steps, `online:${online}`));
}
/** A work that is not waited for. */
function expectNoWait(): void {
  expect(stored().lastWork).not.toHaveProperty('waits');
  expect(stored()).not.toHaveProperty('onlineWait');
}
/** Whether a listener stands for the report that `tell` records: botReport.ts keeps those of a bot in a Set. */
function heardBySomeone(tell: () => void): boolean {
  const { get } = Map.prototype;
  let heard = false;
  Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
    const value = get.call(this, key);
    if (key === 'b1' && value instanceof Set && value.size > 0) heard = true;
    return value;
  };
  try { tell(); } finally { Map.prototype.get = get; }
  return heard;
}
/** No timer of a wait and no listener for a report is left, and a later report changes nothing. */
async function expectNothingLeft(): Promise<void> {
  // simple-git leaves timers of 50 ms behind each call.
  await moveTo(Date.now() + SEC);
  expect(vi.getTimerCount()).toBe(0);
  const before = registryText();
  expect(heardBySomeone(() => says('online'))).toBe(false);
  says('held', 'too late');
  await flush();
  expect(registryText()).toBe(before);
}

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
  Object.assign(h, { pushed: [], hook: null, fenceWarning: null });
  dumpFails = null;
  holdDump = false;
  endDump = null;
  written = [];
  Object.assign(containerManager.UPDATE_CHECK, { boundMs: 10 * MIN, waitingMs: MIN });
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  Object.defineProperty(m.sidecar, DB, { get: () => fake.containers[DB]?.state === 'running', enumerable: true, configurable: true });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  watchWrites();
  // Later than the end of the case before, so that no time a module keeps of it lies ahead.
  clock = Math.max(Date.now(), clock + 10 * MIN);
  vi.useFakeTimers({ now: clock, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  // The push that a start makes 90 s later, for the button of the web UI, is no part of the wait.
  const fakeTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: []) => {
    const timer = fakeTimeout(fn, ms, ...args);
    if (ms === 90 * SEC) clearTimeout(timer);
    return timer;
  }) as typeof setTimeout;
});
afterEach(async () => {
  quiet();
  endDump?.();
  await idle();
  // Ends what still waits, so that no save of it lands in the next case.
  says('online');
  await flush();
  clock = Date.now();
  vi.useRealTimers();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

const START = { kind: 'start', base: 'B1 was started.', steps: 'start:done' };
const RESTART = { kind: 'restart', base: 'B1 was restarted.', steps: 'stop:done start:done' };
const APPLIED = { kind: 'start', base: 'The waiting change was applied to B1.', steps: 'start:done' };
const FROM_OFF = { kind: 'start', base: 'B1 was started.', steps: 'ready:done start:done' };
const LEFT = { kind: 'start', base: 'B1 left maintenance.', steps: 'ready:done' };
const UPDATED = { kind: 'update', base: () => stored().lastUpdate.text, steps: 'fetch:done build:done start:done' };
type Work = Parameters<typeof begin>[1];

/** A started bot that is waited for. */
async function waitedStart(database = false): Promise<void> {
  await stoppedBot(database);
  await begin(() => start(), START);
}

describe('M10-12 37: who gets the wait', () => {
  const cutRestart = async () => {
    await runningBot();
    patchRecord({ lane: { op: 'restart', id: 'l1', by: 'schedule', wasRunning: true, startedAt: '2026-12-28T00:00:00.000Z' } });
  };
  it.each<[string, () => Promise<unknown>, () => Promise<LaneResult>, Work]>([
    ['a start', () => stoppedBot(), () => start(), START],
    ['a restart', () => runningBot(), restart, RESTART],
    ['a restart that is run again after a cut', cutRestart, () => containerManager.restartBot('b1', { resume: true }), { ...RESTART, by: 'schedule' }],
    ['an applied change', pendingBot, () => start(), APPLIED],
    ['a Start from Off', () => botIn('off'), () => start(), FROM_OFF],
    ['a Restart from Off', () => botIn('off'), restart, { ...FROM_OFF, kind: 'restart', base: 'B1 was restarted.' }],
    ['a Restart from Off of a bot started outside the manager', offButRuns, restart, { ...RESTART, steps: 'ready:done stop:done start:done' }],
    ['a Start in Maintenance', () => botIn('maintenance'), () => start(), LEFT],
    ['an update of a bot that was not known to be online', async () => { await runningBot(); moveOrigin(commits.to); }, update, UPDATED],
  ])('%s: told as waiting with the lock free, then as online', async (_name, make, act, work) => {
    await make();
    await begin(act, work);
    expect(containerManager.isBotBusy('b1')).toBeNull();
    const waiting = await row();
    expect(waiting.lastWork).toEqual(stored().lastWork);
    expect(waiting.onlineWait).toEqual({ id: W.id, since: expect.anything(), until: expect.anything() });
    const [since, end] = [waiting.onlineWait.since, waiting.onlineWait.until].map(t => new Date(t).getTime());
    expect(end - since).toBe(10 * MIN);
    expect(Math.abs(since - W.since)).toBeLessThanOrEqual(SEC);

    await at(40 * SEC);
    expectStillWaits();
    h.pushed = [];
    says('online');
    await expectEnded('good', 'It is online.', 'done');
    expect(Date.parse(stored().lastWork.endedAt)).toBe(W.since + 40 * SEC);
    const pushed = h.pushed.filter(p => p.type === 'bot:updated').at(-1);
    expect(pushed?.data).toMatchObject({ id: 'b1', onlineWait: null, lastWork: stored().lastWork });
    expect(await row()).toMatchObject({ onlineWait: null, lastWork: stored().lastWork });
    await expectNothingLeft();
  }, LONG);

  it("the end of the operation is told by the route while the wait goes on", async () => {
    await stoppedBot();
    h.pushed = [];
    expect(await call('post', '/:id/start')).toMatchObject({ status: 200, body: { success: true } });
    await until(() => h.pushed.some(p => p.type === 'bot:started'));
    await idle();
    await expectWaits(START);
    says('online');
    await expectEnded('good', 'It is online.', 'done');
    expect(h.pushed.filter(p => p.type === 'bot:started')).toHaveLength(1);
  }, LONG);

  it("the detail of the bot's online follows as a sentence", async () => {
    await waitedStart();
    says('online', 'in 3 servers');
    await expectEnded('good', 'It is online. In 3 servers.', 'done');
  }, LONG);
});

describe('M10-12 38: which online counts', () => {
  it('one from before the stop and one while the start runs do not, one right after its end does', async () => {
    await runningBot();
    says('online', 'the old container');
    onceStarted(() => says('online', 'before the start returned'));
    await begin(restart, RESTART);
    await at(30 * SEC);
    expectStillWaits();
    says('online', 'the new container');
    await expectEnded('good', 'It is online. The new container.', 'done');
  }, LONG);

  it('one 1 ms after the end of the start counts', async () => {
    await stoppedBot();
    // The clock stands still between the end of the work and this report but for the 1 ms.
    let told = false;
    const write = vi.mocked(storeFile.writeFileAtomic).getMockImplementation()!;
    vi.mocked(storeFile.writeFileAtomic).mockImplementation((file, data, ...rest) => {
      write(file, data, ...rest);
      if (told || !String(file).endsWith('instances.json') || !JSON.parse(String(data)).instances.b1?.lastWork?.waits) return;
      told = true;
      setTimeout(() => says('online'), 1);
    });
    await good(start());
    expect(told, 'no wait began').toBe(true);
    await until(() => !stored().onlineWait);
    expect(stored().lastWork).toMatchObject({ kind: 'start', outcome: 'good', text: 'B1 was started. It is online.' });
  }, LONG);
});

describe('M10-12 39: held and waiting', () => {
  it.each<[string, ReportState, string | undefined, string]>([
    ['held with a detail', 'held', 'it crashed 3 times in 5 minutes', 'It is not online. It says: it crashed 3 times in 5 minutes.'],
    ['held without one', 'held', undefined, 'It is not online. It stopped trying and gave no reason.'],
  ])('%s: bad at once', async (_name, state, detail, tail) => {
    await waitedStart();
    await at(5 * SEC);
    says(state, detail);
    await expectEnded('bad', tail, 'failed');
    await expectNothingLeft();
  }, LONG);

  it.each<[string, () => Promise<unknown>, () => Promise<LaneResult>, Work]>([
    ['a start', () => stoppedBot(), () => start(), START],
    ['a restart', () => runningBot(), restart, RESTART],
    ['an applied change', pendingBot, () => start(), APPLIED],
    ['an update', () => runningBot(), update, UPDATED],
  ])('a waiting that stands 60 s after %s: bad then, and not before', async (_name, make, act, work) => {
    await make();
    await begin(act, work);
    await at(5 * SEC);
    says('waiting', 'no token is set');
    await at(59 * SEC);
    expectStillWaits();
    await at(61 * SEC);
    await expectEnded('bad', 'It is not online. It says: no token is set.', 'failed');
    await expectNothingLeft();
  }, LONG);

  it('a waiting without a detail: bad with the words for it', async () => {
    await waitedStart();
    says('waiting');
    await at(61 * SEC);
    await expectEnded('bad', 'It is not online. It waits for something and did not say what.', 'failed');
  }, LONG);

  it('a waiting that becomes starting at 50 s: the wait goes on', async () => {
    await waitedStart();
    says('waiting', 'no token is set');
    await at(50 * SEC);
    says('starting');
    await at(90 * SEC);
    expectStillWaits();
    says('online');
    await expectEnded('good', 'It is online.', 'done');
  }, LONG);

  describe('after a start whose record says Running and is not settled', () => {
    const FROM_MAINTENANCE = { prior: { state: 'maintenance', message: '' }, savedByBot: 'maintenance' };
    const FROM_RUNNING = { prior: { state: 'running', message: '' }, savedByBot: 'running' };
    async function unsettled(over: Record<string, unknown>): Promise<void> {
      await runningBot(true);
      appGone();
      patchRecord({ maintenance: { state: 'running', message: '', orderedAt: '2026-12-28T10:00:00.000Z', settled: false, login: 'open', hook: 'unconfirmed', ...over } });
      await begin(() => start(), START);
      expect(stored().maintenance.hook).toBe('unconfirmed');
      says('waiting', 'in maintenance');
    }
    /** One pass of the state check; answers when the record was settled and its hook confirmed. */
    async function statePass(): Promise<number> {
      await run(reconcileMaintenance());
      await idle();
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, hook: 'confirmed' });
      expectStillWaits();
      return written.find(w => w.b1?.maintenance?.settled && w.b1.maintenance.hook === 'confirmed' && w.at >= W.since)!.at;
    }

    it.each([
      ['out of Maintenance', FROM_MAINTENANCE],
      ['that ordered Running again', FROM_RUNNING],
      ['that is settled but for its hook', { ...FROM_MAINTENANCE, settled: true }],
    ])('an order %s, finished by the state check at 70 s: the waiting does not end it, online at 125 s does', async (_name, over) => {
      await unsettled(over);
      await at(70 * SEC);
      expectStillWaits();
      await statePass();
      await at(125 * SEC);
      expectStillWaits();
      says('online');
      await expectEnded('good', 'It is online.', 'done');
      await expectNothingLeft();
    }, LONG);

    it.each([
      ['that ordered Running again: 60 s', FROM_RUNNING, 60],
      ['out of Maintenance: 180 s, by ruling 6', FROM_MAINTENANCE, 180],
    ])('without the online, an order %s from the save that settled it', async (_name, over, seconds) => {
      await unsettled(over);
      await at(70 * SEC);
      const settled = await statePass();
      await moveTo(settled + (seconds - 1) * SEC);
      expectStillWaits();
      await moveTo(settled + (seconds + 1) * SEC);
      await expectEnded('bad', 'It is not online. It says: in maintenance.', 'failed');
      await expectNothingLeft();
    }, LONG);

    it('never settled: bad at 10 minutes with what it says', async () => {
      await unsettled(FROM_MAINTENANCE);
      await at(10 * MIN - SEC);
      expectStillWaits();
      await at(10 * MIN + SEC);
      await expectEnded('bad', 'It is not online. It says: in maintenance.', 'failed');
      await expectNothingLeft();
    }, LONG);
  });
});

describe('M10-12 ruling 6: a waiting after an order Running out of Maintenance or Off', () => {
  /** When the order's record was settled, by the write that said so. */
  const settledAt = () => written.find(w => w.b1?.maintenance?.state === 'running' && w.b1.maintenance.settled)!.at;
  const WAYS: Array<[string, () => Promise<unknown>, () => Promise<LaneResult>, Work]> = [
    ['Start from Off', () => botIn('off'), () => start(), FROM_OFF],
    ['Restart from Off', () => botIn('off'), restart, { ...FROM_OFF, kind: 'restart', base: 'B1 was restarted.' }],
    ['Restart from Off of a bot started outside the manager', offButRuns, restart, { ...RESTART, steps: 'ready:done stop:done start:done' }],
    ['Start in Maintenance', () => botIn('maintenance'), () => start(), LEFT],
    ['Start in Maintenance with the app down', async () => { await botIn('maintenance'); appGone(); }, () => start(), FROM_OFF],
    ['Start from an Off that never settled', () => neverSettled('off'), () => start(), FROM_OFF],
    ['Restart from one that was ordered from Running', () => neverSettled('off', 'running'), restart, { ...FROM_OFF, kind: 'restart', base: 'B1 was restarted.' }],
    ['Start in a Maintenance that never settled', () => neverSettled('maintenance'), () => start(), LEFT],
  ];

  it.each(WAYS)('%s: waiting at 50 s and online at 110 s after the settling save ends good', async (_name, make, act, work) => {
    await make();
    await begin(act, work);
    await moveTo(settledAt() + 50 * SEC);
    says('waiting', 'its files are not read yet');
    await moveTo(settledAt() + 109 * SEC);
    expectStillWaits();
    await moveTo(settledAt() + 110 * SEC);
    says('online');
    await expectEnded('good', 'It is online.', 'done');
    await expectNothingLeft();
  }, LONG);

  it.each([WAYS[0], WAYS[3]])('%s: one that stands ends it bad at 180 s, and not before', async (_name, make, act, work) => {
    await make();
    await begin(act, work);
    await moveTo(settledAt() + 50 * SEC);
    says('waiting', 'its files are not read yet');
    await moveTo(settledAt() + 179 * SEC);
    expectStillWaits();
    await moveTo(settledAt() + 181 * SEC);
    await expectEnded('bad', 'It is not online. It says: its files are not read yet.', 'failed');
    await expectNothingLeft();
  }, LONG);

  it.each([
    [{ unread: 'timeout' }, "The manager can't confirm the bot left maintenance: it could not read the main database (timeout). It leaves once a read shows nothing holds it."],
    [{ stays: 'order' }, "It stays in maintenance: the main database holds a maintenance order; it leaves when the main's state is Running."],
  ])('Start in Maintenance of a bot that takes the order and says %j: waited for too, 180 s for a waiting, and an online ends that sentence', async (body, why) => {
    await botIn('maintenance');
    h.hook = () => ({ ok: true, status: 200, body: { success: true, ...body } });
    await begin(() => start(), { ...LEFT, base: `B1 took the order to leave maintenance. ${why}` });
    says('waiting', 'in maintenance');
    await at(100 * SEC);
    expectStillWaits();
    says('online');
    W.base = 'B1 took the order to leave maintenance.';
    await expectEnded('good', 'It is online.', 'done');
    await expectNothingLeft();
  }, LONG);

  describe('a Start whose bot answers that it stays in maintenance', () => {
    const WHY = "it stays in maintenance: the main database holds a maintenance order; it leaves when the main's state is Running.";
    const SAID = `I${WHY.slice(1)}`;
    const stays = () => { h.hook = () => ({ ok: true, status: 200, body: { success: true, stays: 'order' } }); };

    it('silent for 10 minutes: unsure, and the sentence is still there', async () => {
      await botIn('maintenance');
      stays();
      await begin(() => start(), { ...LEFT, base: `B1 took the order to leave maintenance. ${SAID}` });
      await at(10 * MIN + SEC);
      await expectEnded('unsure', "Can't confirm that it is online: it has not said so within 10 minutes.", 'not-reached');
    }, LONG);

    it('online, but docker shows no app: the sentence is still there', async () => {
      await botIn('maintenance');
      stays();
      await begin(() => start(), { ...LEFT, base: `B1 took the order to leave maintenance. ${SAID}` });
      appGone();
      says('online');
      await expectEnded('bad', 'It does not run now: docker shows no running container of it.', 'failed');
    }, LONG);

    it('online, with a change that waits: that warning stays alone', async () => {
      await botIn('maintenance');
      patchRecord({ pendingApply: true });
      stays();
      const answer = await begin(() => start(), { ...LEFT, base: `B1 took the order to leave maintenance. ${SAID}; a change still waits to be applied.` });
      expect(answer).toEqual({ success: true, warning: `${WHY}; a change still waits to be applied` });
      says('online');
      W.base = 'B1 took the order to leave maintenance. A change still waits to be applied.';
      await expectEnded('good', 'It is online.', 'done');
    }, LONG);

    it('online, of a bot that was down', async () => {
      await botIn('maintenance');
      appGone();
      stays();
      await begin(() => start(), { ...FROM_OFF, base: `B1 was started. ${SAID}` });
      says('online');
      W.base = 'B1 was started.';
      await expectEnded('good', 'It is online.', 'done');
    }, LONG);
  });

  it('held ends it at once all the same', async () => {
    await botIn('off');
    await begin(() => start(), FROM_OFF);
    says('held', 'no token is set');
    await expectEnded('bad', 'It is not online. It says: no token is set.', 'failed');
  }, LONG);

  it('a restart five minutes after the bot left maintenance has its 60 s', async () => {
    await botIn('maintenance');
    await begin(() => start(), LEFT);
    says('online');
    await at(5 * MIN);
    await begin(restart, RESTART);
    says('waiting', 'no token is set');
    await at(59 * SEC);
    expectStillWaits();
    await at(61 * SEC);
    await expectEnded('bad', 'It is not online. It says: no token is set.', 'failed');
  }, LONG);
});

describe('M10-12 40: silence', () => {
  it.each([['no report at all', false], ['starting, again and again', true]])('%s: unsure at 10 minutes, and not before', async (_name, talks) => {
    await waitedStart();
    for (let minute = 1; minute < 10; minute++) {
      await at(minute * MIN);
      if (talks) says('starting');
    }
    await at(10 * MIN - SEC);
    expectStillWaits();
    await at(10 * MIN + SEC);
    await expectEnded('unsure', NOT_WITHIN, 'not-reached');
    expect(stored()).not.toHaveProperty('failedWork');
    await expectNothingLeft();
  }, LONG);
});

describe('M10-12 41: a bot that never reports', () => {
  const told = (outcome: string, text: string, steps = 'start:done') => {
    const { lastWork } = stored();
    expect({ outcome: lastWork.outcome, text: lastWork.text, steps: short(lastWork.steps) }).toEqual({ outcome, text, steps });
    expectNoWait();
  };

  it('docker shows its app running: good at once, no wait', async () => {
    await plainBot();
    await good(stop());
    await good(start());
    told('good', `B1 was started. ${UNSEEN}`);
    expect((await row()).onlineWait).toBeNull();
    await expectNothingLeft();
  }, LONG);

  it.each<[string, () => Promise<LaneResult>, string, string]>([
    ['start', () => start(), 'B1 was started.', 'start:done'],
    ['restart, which replaced a container that docker had restarted 3 times too', restart, 'B1 was restarted.', 'stop:done start:done'],
  ])('a new container that docker restarted 3 times, by a %s: unsure with the whole count', async (name, act, base, steps) => {
    await plainBot();
    fake.containers[APP].restarts = 3;
    if (name === 'start') await good(stop());
    onceStarted(() => { fake.containers[APP].restarts = 3; });
    await good(act());
    told('unsure', `${base} Docker has restarted it 3 times since.`, steps);
  }, LONG);

  it('docker gives no answer: unsure', async () => {
    await plainBot();
    await good(stop());
    onceStarted(() => { fake.silent = ['ps', 'container', 'inspect']; });
    await run(start());
    fake.silent = [];
    told('unsure', "B1 was started. Can't confirm that it still runs: docker did not answer.");
  }, LONG);

  it('docker shows no container of it: bad', async () => {
    await plainBot();
    await good(stop());
    onceStarted(appGone);
    await good(start());
    told('bad', `B1 was started. ${GONE}`);
  }, LONG);

  it.each([
    [3, 'good', UNSEEN],
    [4, 'unsure', 'Docker has restarted it at least once since.'],
    [5, 'unsure', 'Docker has restarted it at least 2 times since.'],
  ] as const)('an applied change that keeps its container, restarted 3 times before and %i after: %s', async (after, outcome, tail) => {
    await plainBot();
    await good(build());
    fake.containers[APP].restarts = 3;
    const { created } = fake.containers[APP];
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || args[0] !== 'compose' || !args.includes('up')) return undefined;
      if (after > 3) Object.assign(fake.containers[APP], { restarts: after, startedAt: ++fake.starts });
      return { code: 0, out: '', err: '' };
    };
    await good(start());
    expect(fake.containers[APP].created).toBe(created);
    told(outcome, `The waiting change was applied to B1. ${tail}`);
  }, LONG);

  it('an applied change that keeps its container, whose count docker did not give before: the whole count is told as that', async () => {
    await plainBot();
    await good(build());
    fake.containers[APP].restarts = 3;
    let asked = 0;
    fake.extra = (_cmd, args) => {
      if (args.includes('up')) return { code: 0, out: '', err: '' };
      return args.some(a => a.includes('.RestartCount')) && asked++ === 0 ? { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } : undefined;
    };
    await good(start());
    expect(asked).toBeGreaterThan(1);
    told('unsure', "The waiting change was applied to B1. Docker has restarted its container 3 times. Can't confirm whether that was since: docker did not give the count from before.");
  }, LONG);

  it('the same app after it once sent a report: a wait', async () => {
    await plainBot();
    says('starting');
    await begin(restart, RESTART);
    says('online');
    await expectEnded('good', 'It is online.', 'done');
  }, LONG);
});

describe('M10-12 42: docker shows no running app', () => {
  it('at the moment of the online: bad', async () => {
    await waitedStart();
    await at(20 * SEC);
    appGone();
    says('online');
    await expectEnded('bad', GONE, 'failed');
    await expectNothingLeft();
  }, LONG);

  it('docker gives no answer at the online: good', async () => {
    await waitedStart();
    await at(20 * SEC);
    fake.silent = ['ps'];
    says('online');
    await flush();
    fake.silent = [];
    await expectEnded('good', 'It is online.', 'done');
  }, LONG);

  it('at one look and back at the next: the wait goes on; at two looks 60 s apart: bad', async () => {
    await waitedStart();
    const app = { ...fake.containers[APP] };
    await at(70 * SEC);
    appGone();
    await at(130 * SEC);
    expectStillWaits();
    fake.containers[APP] = app;
    await at(190 * SEC);
    expectStillWaits();
    appGone();
    await at(315 * SEC);
    await expectEnded('bad', GONE, 'failed');
    await expectNothingLeft();
  }, LONG);
});

describe('M10-12 43: a schema backup during the wait', () => {
  const ID = '1793097000123456|16384';
  const ask = (from: number) => run(schemaBackup('b1', { from, to: from + 1, database: ID, ask: `ask-${from}` }));
  async function dumpBegins(from: number): Promise<void> {
    endDump = null;
    expect(await ask(from)).toEqual({ state: 'running' });
    await until(() => endDump !== null);
  }

  it('of 15 minutes: the 10 minutes count from its end, and a second one does not move them', async () => {
    const { dumpTimeoutMs } = fleetBackup.dumpTiming;
    fleetBackup.dumpTiming.dumpTimeoutMs = 20 * MIN;
    try {
      await waitedStart(true);
      fake.extra = (_cmd, args) => (args.join(' ').includes('pg_postmaster_start_time') ? { code: 0, out: `${ID}\n`, err: '' } : undefined);
      holdDump = true;
      await at(5 * SEC);
      await dumpBegins(12);
      await at(11 * MIN);
      expectStillWaits();
      await at(15 * MIN);
      endDump!();
      await until(() => !fleetBackup.inFlightLaneBlocker());
      expect(lastEnd('b1')! - (W.since + 15 * MIN)).toBeLessThan(5 * SEC);

      await at(20 * MIN);
      await dumpBegins(13);
      await at(22 * MIN);
      endDump!();
      await until(() => !fleetBackup.inFlightLaneBlocker());
      await at(24 * MIN + 50 * SEC);
      expectStillWaits();
      await at(25 * MIN + 10 * SEC);
      await expectEnded('unsure', NOT_WITHIN, 'not-reached');
      await expectNothingLeft();
    } finally {
      fleetBackup.dumpTiming.dumpTimeoutMs = dumpTimeoutMs;
    }
  }, LONG);

  it('another operation past the 10 minutes, while the backup still runs: it ends the wait, and the end of the backup changes nothing', async () => {
    const { dumpTimeoutMs } = fleetBackup.dumpTiming;
    fleetBackup.dumpTiming.dumpTimeoutMs = 20 * MIN;
    try {
      await waitedStart(true);
      fake.extra = (_cmd, args) => (args.join(' ').includes('pg_postmaster_start_time') ? { code: 0, out: `${ID}\n`, err: '' } : undefined);
      holdDump = true;
      await at(5 * SEC);
      await dumpBegins(12);
      await at(11 * MIN);
      expectStillWaits();
      const from = written.length;
      await good(build());
      const end = written.find((w, i) => i >= from && w.b1?.lastWork?.id === W.id && !w.b1.lastWork.waits)!;
      expectEnd(end.b1.lastWork, 'unsure', began('build'), 'not-reached');
      const { lastWork } = stored();
      expect(lastWork).toMatchObject({ kind: 'build', outcome: 'good' });
      endDump!();
      await until(() => !fleetBackup.inFlightLaneBlocker());
      await expectNothingLeft();
      expect(stored().lastWork).toEqual(lastWork);
    } finally {
      fleetBackup.dumpTiming.dumpTimeoutMs = dumpTimeoutMs;
    }
  }, LONG);

  it('ended while the bot asks for its backup and another dump holds the slot: the wait leaves neither of its two timers', async () => {
    await waitedStart(true);
    fake.extra = (_cmd, args) => (args.join(' ').includes('pg_postmaster_start_time') ? { code: 0, out: `${ID}\n`, err: '' } : undefined);
    holdDump = true;
    await at(10 * MIN - 10 * SEC);
    const other = fleetBackup.backupNow('b1');
    await until(() => endDump !== null);
    expect(await ask(12)).toEqual({ state: 'running' });
    await at(10 * MIN + 5 * SEC);
    expectStillWaits();
    // The look at docker every 60 s, and the look every second whether the slot is free.
    const before = vi.getTimerCount();
    containerManager.endOnlineWait('b1', 'stop');
    await flush();
    expect(before - vi.getTimerCount()).toBe(2);
    holdDump = false;
    endDump!();
    expect(await run(other)).toMatchObject({ success: true });
    // The bot's ask counts for 30 s, also in the next case.
    await moveTo(Date.now() + 31 * SEC);
  }, LONG);
});

describe('M10-12 44: a bot in Maintenance', () => {
  const pendingInMaintenance = async () => {
    await botIn('maintenance');
    await good(build());
  };
  const AS_BEFORE = 'It is in maintenance, as before.';
  const SET = 'It is set to maintenance, so it does not go online.';
  const TOKEN_REFUSED = 'Discord refused the bot token. Press S Stop, then E Env, correct DISCORD_TOKEN, then S Start.';

  it.each<[string, () => Promise<unknown>, () => Promise<LaneResult>, Work, string]>([
    ['a restart', () => botIn('maintenance'), restart, RESTART, AS_BEFORE],
    ['an applied change', pendingInMaintenance, () => start({ apply: true }), APPLIED, AS_BEFORE],
    ['an update, whose own text says it', () => botIn('maintenance'), update, UPDATED, ''],
  ])('%s, then "in maintenance" with no report known from before: good at 60 s', async (_name, make, act, work, tail) => {
    await make();
    await begin(act, work);
    says('waiting', 'in maintenance');
    await at(59 * SEC);
    expectStillWaits();
    await at(61 * SEC);
    await expectEnded('good', tail, 'not-needed');
    expect(stored().maintenance).toMatchObject({ state: 'maintenance', settled: true, login: 'blocked' });
    await expectNothingLeft();
  }, LONG);

  it.each<[string, string | undefined, string | undefined, string, 'good' | 'unsure', string]>([
    ['"in maintenance", as before the work', 'in maintenance', 'in maintenance', 'blocked', 'good', AS_BEFORE],
    ['the refused login while the manager has blocked it', undefined, LOGIN_REFUSED, 'blocked', 'good', AS_BEFORE],
    ['the refused login of a login the manager does not manage', undefined, LOGIN_REFUSED, 'not-managed', 'unsure', `${SET} It says: ${LOGIN_REFUSED}.`],
    ['a refused token, before the work and after it', TOKEN_REFUSED, TOKEN_REFUSED, 'blocked', 'unsure', `${SET} It says: ${TOKEN_REFUSED}`],
    ['a process that does not answer, before the work and after it', 'the bot process does not answer', 'the bot process does not answer', 'blocked', 'unsure', `${SET} It says: the bot process does not answer.`],
    ['no detail', undefined, undefined, 'blocked', 'unsure', `${SET} It waits for something and did not say what.`],
  ])('a restart, then a standing waiting with %s', async (_name, before, after, login, outcome, tail) => {
    await botIn('maintenance');
    patchRecord({ maintenance: { ...stored().maintenance, login } });
    if (before) says('waiting', before);
    await begin(restart, RESTART);
    says('waiting', after);
    await at(59 * SEC);
    expectStillWaits();
    await at(61 * SEC);
    await expectEnded(outcome, tail, outcome === 'good' ? 'not-needed' : 'not-reached');
  }, LONG);

  it('"in maintenance", and its app is gone when the 60 s end: bad', async () => {
    await botIn('maintenance');
    await begin(restart, RESTART);
    await at(5 * SEC);
    says('waiting', 'in maintenance');
    await at(45 * SEC);
    appGone();
    await at(61 * SEC);
    await expectEnded('bad', GONE, 'failed');
    await expectNothingLeft();
  }, LONG);

  describe('an update that docker did not confirm', () => {
    const UNKNOWN = " Can't confirm whether the bot runs: docker did not answer.";
    const RESTARTED = " The bot's container ran when the update ended; docker had restarted it 3 times since its start.";
    const silent = () => { fake.silent = ['ps']; };
    const restarted = () => { fake.containers[APP].restarts = 3; };
    async function unconfirmed(end: () => void, tail: string): Promise<void> {
      onceStarted(end);
      await begin(update, UPDATED);
      fake.silent = [];
      expect(W.base.endsWith(tail)).toBe(true);
      expect(stored().lastUpdate.unsure).toBe(true);
    }
    const lastUpdateStands = (before: any) => expect(stored().lastUpdate).toEqual(before);

    it.each<[string, () => void, string, boolean, 'good' | 'unsure']>([
      ['docker silent, and it shows the app running after 60 s: good without that sentence', silent, UNKNOWN, false, 'good'],
      ["docker silent then too: still can't confirm", silent, UNKNOWN, true, 'unsure'],
      ["restarted by docker 3 times: still can't confirm", restarted, RESTARTED, false, 'unsure'],
    ])('in Maintenance, %s', async (_name, end, tail, silentAgain, outcome) => {
      await botIn('maintenance');
      await unconfirmed(end, tail);
      const { lastUpdate } = stored();
      says('waiting', 'in maintenance');
      await at(59 * SEC);
      expectStillWaits();
      if (silentAgain) silent();
      await at(61 * SEC);
      fake.silent = [];
      if (outcome === 'good') W.base = W.base.replace(tail, '');
      await expectEnded(outcome, '', 'not-needed');
      lastUpdateStands(lastUpdate);
    }, LONG);

    it.each<[string, () => void, string, string]>([
      ['docker silent: the sentence that the online answers goes', silent, UNKNOWN, ''],
      ['restarted by docker 3 times: that stays told', restarted, RESTARTED, RESTARTED],
    ])('then online, %s', async (_name, end, tail, left) => {
      await runningBot();
      await unconfirmed(end, tail);
      const { lastUpdate } = stored();
      says('online');
      W.base = W.base.replace(tail, left);
      await expectEnded('good', 'It is online.', 'done');
      lastUpdateStands(lastUpdate);
    }, LONG);
  });

  it('held: bad', async () => {
    await botIn('maintenance');
    await begin(restart, RESTART);
    says('held', 'it crashed 3 times in 5 minutes');
    await expectEnded('bad', 'It is not online. It says: it crashed 3 times in 5 minutes.', 'failed');
  }, LONG);
});

describe('M10-12 45: the works without a wait', () => {
  const HELD = ['held', 'no token is set'] as ['held', string];
  const online = async (to: ['online'] | ['held', string]) => {
    await run(onlineBot());
    says('online');
    await flush();
    botSays({ from: ['online'], to });
  };
  it.each<[string, () => Promise<unknown>, () => Promise<any>, string, string | null]>([
    ['an update that waited inside its operation', () => online(['online']), update, 'good', 'updated'],
    ['an update that went back', () => online(HELD), update, 'bad', 'went-back'],
    ['an update that failed', async () => { await runningBot(); fake.buildFail = () => 'error TS2322'; }, update, 'bad', 'failed'],
    ['an update that only built', () => stoppedBot(), update, 'good', 'updated'],
    ['a build', () => runningBot(), build, 'good', null],
    ['a stop', () => runningBot(), stop, 'good', null],
    ['a backup', () => runningBot(true), () => fleetBackup.backupNow('b1'), 'good', null],
    ['a start that fails', async () => { await stoppedBot(); fake.upFail = /./; }, () => start(), 'bad', null],
  ])('%s', async (_name, make, act, outcome, result) => {
    await make();
    await run(act());
    quiet();
    const { lastWork, lastUpdate } = stored();
    expect(lastWork.outcome).toBe(outcome);
    if (result) {
      expect(lastUpdate.result).toBe(result);
      expect(lastWork.text).toBe(lastUpdate.text);
    }
    expectNoWait();
    expect((await row()).onlineWait ?? null).toBeNull();
    await expectNothingLeft();
  }, LONG);
});

describe('M10-12 46: an update without a check whose bot stays silent', () => {
  it("ends as can't confirm, and its own record, its lane and the owner's message are as without the wait", async () => {
    await runningBot();
    moveOrigin(commits.to);
    await begin(update, UPDATED);
    const { lastUpdate } = stored();
    expect(lastUpdate).toMatchObject({ result: 'updated', id: W.id, text: expect.stringMatching(new RegExp(`^Updated to ${commits.to.slice(0, 7)} on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\.$`)) });
    await at(10 * MIN + SEC);
    await expectEnded('unsure', NOT_WITHIN, 'not-reached');
    expect(stored().lastUpdate).toEqual(lastUpdate);
    for (const field of ['lane', 'ownerMessage', 'skipCommit', 'failedWork']) expect(stored()).not.toHaveProperty(field);
  }, LONG);
});

describe('M10-12 47: a bot that another operation stops and starts', () => {
  it('as a restore does with the second bot of its database: the call ends with the start, no wait, and its outcome is as before', async () => {
    await runningBot();
    await good(build());
    const { lastWork } = stored();
    await good(containerManager.stopBot('b1', { step: true }));
    const before = Date.now();
    await good(start({ step: true }));
    expect(Date.now() - before).toBeLessThan(MIN);
    expect(stored().lastWork).toEqual(lastWork);
    expectNoWait();
    await expectNothingLeft();
  }, LONG);
});

describe('M10-12 48: another operation during the wait', () => {
  const UPDATE = /^Updated on |^Updated to /;
  /** The end of the wait among the writes since `from`. */
  const endOf = (from: number) => written.findIndex((w, i) => i >= from && w.b1?.lastWork?.id === W.id && !w.b1.lastWork.waits);

  it.each<[string, () => Promise<any>, string, { waits?: true; outcome: string; text: string | RegExp }]>([
    ['a stop', stop, 'stop', { outcome: 'good', text: 'B1 was stopped.' }],
    ['a start that applies a change', () => start(), 'start', { waits: true, outcome: 'unsure', text: `The waiting change was applied to B1. ${WAITS}` }],
    ['a restart', restart, 'restart', { waits: true, outcome: 'unsure', text: `B1 was restarted. ${WAITS}` }],
    ['a build', build, 'build', { outcome: 'good', text: 'B1 was built. Its next start uses the new build.' }],
    ['an update', update, 'update', { waits: true, outcome: 'unsure', text: UPDATE }],
  ])('%s: admitted; the wait ends first and names it, then the new outcome stands', async (name, act, word, end) => {
    await waitedStart();
    await at(20 * SEC);
    if (name.includes('applies')) patchRecord({ pendingApply: true });
    const from = written.length;
    await good(act());

    const ended = endOf(from);
    expectEnd(written[ended].b1.lastWork, 'unsure', began(word), 'not-reached');
    expect(written[ended].b1).not.toHaveProperty('onlineWait');
    const note = written.findIndex((w, i) => i >= from && w.note?.work);
    expect(note).toBeGreaterThan(ended);
    expect(written[note].note.after).toBe(W.id);

    const { lastWork } = stored();
    expect(lastWork.id).not.toBe(W.id);
    expect(lastWork).toMatchObject({ kind: word, outcome: end.outcome, text: typeof end.text === 'string' ? end.text : expect.stringMatching(end.text) });
    expect(lastWork.waits).toBe(end.waits);
    says('online');
    await flush();
    const last = stored().lastWork;
    expect(last.id).toBe(lastWork.id);
    if (end.waits) expect(last).toMatchObject({ outcome: 'good', text: lastWork.text.replace(WAITS, 'It is online.') });
    else expect(last).toEqual(lastWork);
    await expectNothingLeft();
    await moveTo(Date.now() + 11 * MIN);
    expect(stored().lastWork).toEqual(last);
  }, LONG);

  it('a start that is refused inside its operation: the wait names it, and its refusal is the outcome', async () => {
    await waitedStart();
    const from = written.length;
    expect(await run(start())).toEqual({ success: false, error: 'Bot is already running' });
    expectEnd(written[endOf(from)].b1.lastWork, 'unsure', began('start'), 'not-reached');
    expect(stored().lastWork).toMatchObject({ outcome: 'bad', text: 'B1 could not be started: Bot is already running' });
    expectNoWait();
    await expectNothingLeft();
  }, LONG);

  it('a delete: the wait ends before the record goes', async () => {
    await waitedStart();
    const from = written.length;
    expect(await run(containerManager.deleteBot('b1', false, false))).toBe(true);
    expectEnd(written[endOf(from)].b1.lastWork, 'unsure', began('removal'), 'not-reached');
    expect(registry().instances).toEqual({});
  }, LONG);

  it.each<[string, () => Promise<any>, string]>([
    ['an order Maintenance', () => order('maintenance'), 'change of its state'],
    ['an order Off', () => order('off'), 'change of its state'],
    ['a stop that another operation makes', () => containerManager.stopBot('b1', { step: true }), 'stop'],
    ['a start that another operation makes', () => start({ step: true }), 'start'],
    ['a stop that finds nothing to stop', stop, 'stop'],
  ])('%s, which is no work: the outcome of the wait names it and stands', async (name, act, word) => {
    await waitedStart(true);
    if (name.includes('nothing to stop')) {
      appGone();
      patchRecord({ status: 'stopped' });
    }
    await run(act());
    await expectEnded('unsure', began(word), 'not-reached');
    await expectNothingLeft();
  }, LONG);
});

describe('M10-12 49: what does not end the wait', () => {
  it("the state check's hook retry and the database watch", async () => {
    await waitedStart(true);
    patchRecord({ maintenance: { state: 'running', message: '', orderedAt: '2026-12-28T10:00:00.000Z', settled: true, login: 'open', hook: 'unconfirmed', savedByBot: 'maintenance' } });
    await run(reconcileMaintenance());
    expect(stored().maintenance.hook).toBe('confirmed');
    expectStillWaits();

    // Its volume exists, which the watch asks first.
    fake.extra = (_cmd, args) => (args[0] === 'volume' && args[1] === 'inspect' ? { code: 0, out: '[]', err: '' } : undefined);
    fake.containers[DB].state = 'exited';
    await run(watchDatabase('b1', () => true));
    await moveTo(Date.now() + 61 * SEC);
    await run(watchDatabase('b1', () => true));
    expect(fake.containers[DB].state).toBe('running');
    expectStillWaits();
    says('online');
    await expectEnded('good', 'It is online.', 'done');
  }, LONG);

  it.each<[string, string | null, string]>([
    ['ends well', null, 'good'],
    ['fails', 'pg_dump: error: connection lost', 'bad'],
  ])("a backup that %s: its outcome is told, then the wait's end replaces it", async (_name, fails, outcome) => {
    await waitedStart(true);
    dumpFails = fails;
    expect(await run(fleetBackup.backupNow('b1'))).toMatchObject({ success: !fails });
    const during = stored();
    expect(during.lastWork).toMatchObject({ kind: 'backup', outcome });
    expect(during.lastWork).not.toHaveProperty('waits');
    expect(during.onlineWait).toEqual({ id: W.id, kind: W.kind, by: W.by, startedAt: W.startedAt });
    expect(during.ranBeside).toEqual([W.id]);
    expect(await row()).toMatchObject({ onlineWait: { id: W.id }, lastWork: during.lastWork });
    expect(logOf(W.id).work).toMatchObject({ id: W.id, waits: true });

    await at(30 * SEC);
    says('online');
    await expectEnded('good', 'It is online.', 'done');
    expect(stored()).not.toHaveProperty('ranBeside');
    expect(fs.readdirSync(logFolder)).toEqual([`${W.id}.json`]);
    await expectNothingLeft();
  }, LONG);
});

describe('M10-12 50: secrets', () => {
  // As a sentence of its own a detail begins with a capital, after which a secret at its start matches nothing.
  it.each<[ReportState, string, 'good' | 'bad', string]>([
    ['held', `the key ${TOKEN} was refused`, 'bad', 'It is not online. It says: the key *** was refused.'],
    ['online', `${TOKEN} was refused`, 'good', 'It is online. *** was refused.'],
  ])('a base and the detail of a report %s that name one: in no text, no file and no push', async (state, detail, outcome, tail) => {
    await stoppedBot(true);
    h.fenceWarning = `the fence names ${TOKEN}`;
    await begin(() => start(), { ...START, base: 'B1 was started. The fence names ***.' });
    says(state, detail);
    await expectEnded(outcome, tail, outcome === 'good' ? 'done' : 'failed');
    const served = await row();
    const logs = fs.readdirSync(logFolder).map(name => fs.readFileSync(path.join(logFolder, name), 'utf-8'));
    const writes = written.filter(w => w.b1).map(w => ({ lastWork: w.b1.lastWork, onlineWait: w.b1.onlineWait }));
    expect(h.pushed.length).toBeGreaterThan(0);
    for (const shown of [logs, writes, h.pushed, served]) expect(JSON.stringify(shown)).not.toContain(TOKEN.slice(1));
  }, LONG);
});

describe('M10-12 51: seen', () => {
  it('while it waits: not taken and nothing written; after its end: taken', async () => {
    await waitedStart();
    const mark = () => call('put', '/:id/last-work/seen', { id: W.id });
    const before = registryText();
    const from = written.length;
    expect(await mark()).toEqual({ status: 200, body: { success: true, seen: false } });
    expect(written.slice(from)).toEqual([]);
    expect(registryText()).toBe(before);
    says('online');
    await expectEnded('good', 'It is online.', 'done');
    expect(await mark()).toEqual({ status: 200, body: { success: true, seen: true } });
    expect(stored().lastWork).toMatchObject({ id: W.id, seen: true });
  }, LONG);
});

describe('M10-12 52 and 53: a chain, and the last failure', () => {
  const KIND = 'test-refit';
  const X = '11111111-1111-4111-8111-111111111111';
  const REFIT = { kind: KIND, base: 'B1 was refitted.', steps: '' };
  beforeEach(() => {
    chainRules.set(KIND, {
      word: 'refit',
      text: (outcome, name, reason) => (outcome === 'good' ? `${name} was refitted.` : `${name} could not be refitted: ${reason}`),
      resume: async () => ({ success: true }),
    });
  });
  afterEach(() => { chainRules.delete(KIND); });
  const refit = (result: LaneResult & { online?: true }) => {
    const rec: ChainRecord = { id: X, kind: KIND, step: 'one', startedAt: new Date().toISOString(), before: { state: 'running', ran: true } } as ChainRecord;
    expect(containerManager.openChainIf('b1', rec)).toBeNull();
    return containerManager.runChain('b1', rec, 'person', async () => result);
  };

  it('52. a result that asks for the wait: its own sentence, its record gone when it begins, and no inner field in the answer', async () => {
    await runningBot();
    expect(await begin(() => refit({ success: true, online: true }), REFIT)).toEqual({ success: true });
    expect(W.id).toBe(X);
    expect(stored()).not.toHaveProperty('chain');
    says('online');
    await expectEnded('good', 'It is online.', 'done');
    await expectNothingLeft();
  }, LONG);

  it('52. a result that does not ask for it: no wait', async () => {
    await runningBot();
    expect(await good(refit({ success: true }))).toEqual({ success: true });
    expect(stored().lastWork).toMatchObject({ id: X, outcome: 'good', text: 'B1 was refitted.', steps: [] });
    expectNoWait();
  }, LONG);

  it('48. a chain during a wait ends it with its word', async () => {
    await waitedStart();
    const from = written.length;
    await good(refit({ success: true }));
    const end = written.find((w, i) => i >= from && w.b1?.lastWork?.id === W.id && !w.b1.lastWork.waits)!;
    expectEnd(end.b1.lastWork, 'unsure', began('refit'), 'not-reached');
    expect(stored().lastWork).toMatchObject({ id: X, outcome: 'good', text: 'B1 was refitted.' });
  }, LONG);

  it('53. a bad end of a work with lines in its log is the last failure', async () => {
    await waitedStart();
    says('held', 'no token is set');
    await expectEnded('bad', 'It is not online. It says: no token is set.', 'failed');
    expect(stored().failedWork).toEqual({ id: W.id, kind: 'start', endedAt: stored().lastWork.endedAt });
    expect(logOf(W.id).lines.length).toBeGreaterThan(1);
  }, LONG);

  it('53. one of a work without lines leaves the last failure and its file', async () => {
    await runningBot();
    fake.buildFail = () => 'error TS2322';
    await run(build());
    const { failedWork } = stored();
    expect(failedWork).toMatchObject({ kind: 'build' });
    await begin(() => refit({ success: true, online: true }), REFIT);
    says('held', 'no token is set');
    await expectEnded('bad', 'It is not online. It says: no token is set.', 'failed');
    expect(stored().failedWork).toEqual(failedWork);
    expect(fs.readdirSync(logFolder).sort()).toEqual([`${failedWork.id}.json`, `${X}.json`].sort());
  }, LONG);
});

describe('M10-12 54: the stop of the manager during a wait', () => {
  it('does not wait for it', async () => {
    await waitedStart();
    expect(fleetBackup.inFlightLaneBlocker()).toBeNull();
    const before = Date.now();
    // What index.ts waits for on SIGTERM before it exits.
    expect(await run(fleetBackup.waitForInFlightLanes(2 * MIN))).toBeNull();
    expect(Date.now() - before).toBeLessThan(SEC);
    expectStillWaits();
  }, LONG);
});

describe('M10-12 63: a bot deleted during its wait', () => {
  it.each([[false], [true]])('leaves no entry, no file, no gone work, no timer and no listener (its data kept: %s)', async (keepData) => {
    await waitedStart();
    await at(20 * SEC);
    expect(await run(containerManager.deleteBot('b1', keepData, false))).toBe(true);
    const nothing = () => {
      expect(registry().instances).toEqual({});
      expect(registry()).not.toHaveProperty('goneWork');
      expect(fs.existsSync(logFolder)).toBe(false);
    };
    nothing();
    await expectNothingLeft();
    const from = written.length;
    await moveTo(Date.now() + 11 * MIN);
    expect(written.slice(from)).toEqual([]);
    nothing();
  }, LONG);
});
