import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-12, cases 55 to 59 and 62: what the wait for "online" leaves on the disk when a write is refused, when the manager
// stops between two of its writes, and what the manager's next start makes of it. The rig is that of
// m10-8-cutsaves.test.ts, with the maintenance hook of m10-12-cut.test.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-12-saves-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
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
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async () => ({ dm: 'sent' }),
}));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => ({ ok: true, status: 200, body: { success: true, saved: true, restarting: true } }),
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';
import { logCollectors } from '../../src/build/logCollector';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import { forgetReport, recordReport, ReportState } from '../../src/instance/botReport';
import * as chains from '../../src/instance/chain';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { MAINTENANCE_TIMING, runMaintenanceOrder } from '../../src/instance/maintenance';
import type { ChainRecord } from '../../src/types';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { FLEET_DB, m, resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { cutBench } from './nm86-cut';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, runningBot, makeOrigin, moveOrigin, commits, patchRecord, quiet } = bench;
const { boot, idle } = cutBench(h);

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const logFolder = path.join(h.dir, 'work-logs', 'b1');
const DB = FLEET_DB.containerName;
const LONG = 60_000;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const NOT_SAVED = ' (this result is not saved, and a restart of the manager drops it)';
const NOT_KEPT = 'The lines of this work were not kept.';
const STARTED = 'B1 was started.';
const cutText = (kind: string) => `The ${kind} of B1 was cut off: can't confirm how it ended.`;
const waitsText = (base: string) => `${base} The manager waits until it says that it is online, 10 minutes at most.`;
const restartedText = (base: string) => `${base} Can't confirm that it is online: the manager restarted while it waited for that.`;

const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const noteText = () => (fs.existsSync(noteFile) ? fs.readFileSync(noteFile, 'utf-8') : null);
const notes = (): any => JSON.parse(noteText() ?? '{}');
const logFile = (id: string) => path.join(logFolder, `${id}.json`);
const logFiles = (): string[] => (fs.existsSync(logFolder) ? fs.readdirSync(logFolder).sort() : []);
const logOf = (id: string): any => JSON.parse(fs.readFileSync(logFile(id), 'utf-8'));
/** Everything the outcome of a bot is made of. */
const told = () => { const { lastWork, failedWork, ranBeside, backupRunning, onlineWait } = stored(); return { lastWork, failedWork, ranBeside, backupRunning, onlineWait }; };
const noTmp = () => expect([...fs.readdirSync(h.dir), ...logFiles()].filter(f => f.includes('.tmp'))).toEqual([]);
const stepsOf = (work: any): string[] => work.steps.map((s: any) => `${s.id}:${s.state}`);
const consoleLines = (kinds: Array<'log' | 'warn' | 'error'> = ['log', 'warn', 'error']) => kinds.flatMap(k => vi.mocked(console[k]).mock.calls.map(c => c.map(String).join(' ')));
const refusalsLogged = () => consoleLines(['error']).filter(l => /^\[\w+\].*b1.*ENOSPC/.test(l));

// ─── The writes ───

interface Write { file: string; data: any; b1: any }
interface Refused { hits: number; before: string; lift: () => void }
let refusal: { match: (w: Write) => boolean; told: Refused } | null = null;
let cutPoint: { moment: 'before' | 'after'; match: (w: Write) => boolean } | null = null;
let backToCut: (() => void) | null = null;
function watchWrites(): void {
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const parsed = String(file).endsWith('.json') ? JSON.parse(String(data)) : null;
    const w: Write = { file: String(file), data: parsed, b1: String(file) === registryFile ? parsed.instances.b1 : undefined };
    const cut = (moment: 'before' | 'after') => { if (!backToCut && cutPoint?.moment === moment && cutPoint.match(w)) backToCut = copyNow(); };
    cut('before');
    if (refusal?.match(w)) {
      if (refusal.told.hits++ === 0) refusal.told.before = registryText();
      throw new Error('ENOSPC');
    }
    write(file, data, ...rest);
    cut('after');
  });
}
/** Refuses the writes that match; `before` is the registry as it stood at the first refusal. */
function refuse(match: (w: Write) => boolean): Refused {
  const refused: Refused = { hits: 0, before: '', lift: () => { refusal = null; } };
  refusal = { match, told: refused };
  return refused;
}
const ofLog = (w: Write) => w.file.startsWith(logFolder);
const newOutcome = () => { const before = stored().lastWork?.id; return (w: Write) => !!w.b1?.lastWork && w.b1.lastWork.id !== before; };
/** The save that ends the wait for this work. */
const endOf = (id: string) => (w: Write) => w.b1?.lastWork?.id === id && !w.b1.lastWork.waits;
const noteGoes = (w: Write) => w.file === noteFile && !w.data.b1;

// ─── The stop of the manager ───

const COPY = `${h.dir}-copy`;
const ON_DISK = ['instances.json', 'active-ops.json', 'work-logs', 'bots', 'backups'];
let copies = 0;
/** The disk and docker as they are now; the answer puts them back. */
function copyNow(): () => void {
  const dir = path.join(COPY, String(copies++));
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ON_DISK) if (fs.existsSync(path.join(h.dir, name))) fs.cpSync(path.join(h.dir, name), path.join(dir, name), { recursive: true });
  const docker = structuredClone({ containers: fake.containers, images: fake.images });
  return () => {
    for (const name of ON_DISK) {
      fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
      if (fs.existsSync(path.join(dir, name))) fs.cpSync(path.join(dir, name), path.join(h.dir, name), { recursive: true });
    }
    Object.assign(fake, docker);
  };
}
/** The memory of a manager that ends drops its wait and the outcome it holds: a report ends the wait here, and the disk is put back. */
async function stopManager(back: () => void): Promise<void> {
  await endWait();
  back();
  forgetReport('b1');
}
/** Runs a work, and leaves the disk and docker as they were at the first write that matches. */
async function cutAt(moment: 'before' | 'after', match: (w: Write) => boolean, run: () => Promise<unknown>): Promise<void> {
  backToCut = null;
  cutPoint = { moment, match };
  await run();
  cutPoint = null;
  expect(backToCut, 'the write of the cut never came').not.toBeNull();
  await stopManager(backToCut!);
}
/** The manager stops now, while it waits. */
const cutNow = () => stopManager(copyNow());

/** Another start of the manager with nothing between changes nothing. */
async function expectSettled(): Promise<void> {
  const left = () => ({ registry: registryText(), notes: noteText(), files: logFiles().map(f => [f, fs.readFileSync(path.join(logFolder, f), 'utf-8')]) });
  const before = left();
  await boot();
  expect(containerManager.isBotBusy('b1')).toBeNull();
  expect(left()).toEqual(before);
}

// ─── The routes ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'put', route: string, { body = {}, query = {} }: { body?: unknown; query?: unknown } = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack.at(-1).handle({ params: { id: 'b1' }, query, body }, res);
  return { status: res.statusCode, body: res.body };
}
const served = async () => (await call('get', '/')).body.bots[0];
const readLog = async (which = 'last') => (await call('get', '/:id/work-log', { query: { which } })).body;
const markSeen = (id: string) => call('put', '/:id/last-work/seen', { body: { id } });

// ─── The wait ───

const waitsNow = async () => (await served())?.onlineWait ?? null;
const mustWait = async (id: string) => expect(await waitsNow(), 'nothing waits for this work').toMatchObject({ id });
/** The bot repeats its report until nothing waits for it any more. */
async function endWait(state: ReportState = 'online', detail?: string): Promise<void> {
  await vi.waitFor(async () => {
    if (await waitsNow()) recordReport('b1', state, detail);
    expect(await waitsNow()).toBeNull();
  }, { timeout: 15_000, interval: 5 });
}
const ENDS: Array<[string, [ReportState, string?], 'good' | 'bad', string]> = [
  ['online', ['online'], 'good', `${STARTED} It is online.`],
  ['held', ['held', 'it has no token'], 'bad', `${STARTED} It is not online. It says: it has no token.`],
];

interface Mark { id: string; kind: string; by: string; startedAt: string }
const markOf = ({ id, kind, by, startedAt }: any): Mark => ({ id, kind, by, startedAt });

/** The outcome of a wait that a restart of the manager ended, whole. */
function expectRestarted(mark: Mark, base: string, { steps, log = true }: { steps?: string[]; log?: boolean } = {}): void {
  const { lastWork } = stored();
  expect(lastWork).toEqual({
    ...mark, outcome: 'unsure', text: restartedText(base), endedAt: expect.stringMatching(ISO), seen: false, steps: expect.any(Array), log,
  });
  expect(Date.parse(lastWork.endedAt)).toBeGreaterThanOrEqual(Date.parse(mark.startedAt));
  if (steps) expect(stepsOf(lastWork)).toEqual(steps);
  else expect(lastWork.steps.at(-1)).toMatchObject({ id: 'online', label: 'Waiting until it is online', state: 'not-reached' });
  expectNothingOwed();
}
/** What stands now stands after two starts of the manager too. */
async function expectStands(): Promise<void> {
  const before = told();
  await boot();
  expect(told()).toEqual(before);
  await expectSettled();
}
/** No mark of a work stands on the disk. */
function expectNothingOwed(): void {
  for (const field of ['onlineWait', 'backupRunning', 'ranBeside', 'chain', 'lane']) expect(stored()).not.toHaveProperty(field);
  expect(notes().b1 ?? {}).not.toHaveProperty('work');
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
const start = () => containerManager.startBot('b1');
const stop = () => containerManager.stopBot('b1');
const backup = async (): Promise<string> => {
  const answer: any = await fleetBackup.backupNow('b1');
  expect(answer).toMatchObject({ success: true });
  return `The backup of B1 is made: ${answer.file}`;
};

/** b1 built, started once and stopped; nothing waits for it and it has said nothing. */
async function stoppedBot(): Promise<void> {
  await quietBot();
  expect(await stop()).toMatchObject({ success: true });
}
async function quietBot(): Promise<void> {
  await runningBot(true);
  await endWait();
  forgetReport('b1');
}
/** A start of the stopped bot; the manager waits for its report. */
async function waitingStart(): Promise<Mark> {
  await stoppedBot();
  expect(await start()).toMatchObject({ success: true });
  return markOf(stored().lastWork);
}

beforeAll(() => { makeOrigin(); }, LONG);
beforeEach(() => {
  bench.reset();
  resetMigrate();
  resetHolder();
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 20, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  Object.defineProperty(m.sidecar, DB, { get: () => fake.containers[DB]?.state === 'running', enumerable: true, configurable: true });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  for (const left of ['active-ops.json', 'backups', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  forgetReport('b1');
  refusal = null;
  cutPoint = null;
  holdDump = false;
  endDump = null;
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  watchWrites();
});
afterEach(async () => {
  quiet();
  refusal = null;
  cutPoint = null;
  // A case that failed must leave neither its work nor its wait to the next one.
  await idle();
  await endWait();
  await vi.waitFor(() => expect(stored()?.ownerMessage?.sent).not.toBe(false), { timeout: 15_000, interval: 5 });
  vi.restoreAllMocks();
  chains.chainRules.delete(KIND);
  logCollectors.remove('b1');
  fs.rmSync(COPY, { recursive: true, force: true });
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('M10-12 55. a refused write of the wait', () => {
  /** What a start of the stopped bot answers when every write works. */
  async function answerWithoutFault(): Promise<unknown> {
    await stoppedBot();
    const answer = await start();
    await endWait();
    expect(await stop()).toMatchObject({ success: true });
    return answer;
  }

  it('none refused: the waiting outcome and the mark are stored in one save, and the end replaces both', async () => {
    await stoppedBot();
    const saves: any[] = [];
    const fresh = newOutcome();
    refuse(w => { if (fresh(w)) saves.push(w.b1); return false; });
    expect(await start()).toMatchObject({ success: true });
    const { lastWork, onlineWait } = stored();
    const mark = markOf(lastWork);
    expect(lastWork).toEqual({
      ...mark, kind: 'start', by: 'person', outcome: 'unsure', text: waitsText(STARTED), endedAt: expect.stringMatching(ISO), seen: false,
      steps: expect.any(Array), log: true, waits: true,
    });
    expect(stepsOf(lastWork)).toEqual(['start:done', 'online:working']);
    expect(onlineWait).toEqual(mark);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ lastWork: { id: mark.id, waits: true }, onlineWait: mark });
    expect(logOf(mark.id).work).toEqual(lastWork);
    expect(notes()).toEqual({});
    await mustWait(mark.id);

    await endWait();
    expect(stored().lastWork).toEqual({ ...mark, outcome: 'good', text: `${STARTED} It is online.`, endedAt: expect.stringMatching(ISO), seen: false, steps: expect.any(Array), log: true });
    expect(stepsOf(stored().lastWork)).toEqual(['start:done', 'online:done']);
    expect(logOf(mark.id).work).toEqual(stored().lastWork);
    expect(saves).toHaveLength(2);
    expectNothingOwed();
  }, LONG);

  it.each(ENDS)('O2.1, the file of the waiting work: the wait goes on, and at its end (%s) there is no file to write again', async (_name, says, outcome, text) => {
    const answer = await answerWithoutFault();
    const refused = refuse(ofLog);
    expect(await start()).toEqual(answer);
    const mark = markOf(stored().lastWork);
    expect(stored().lastWork).toMatchObject({ outcome: 'unsure', text: waitsText(STARTED), waits: true, log: false });
    expect(stored().onlineWait).toEqual(mark);
    expect(refusalsLogged()).toHaveLength(1);
    await mustWait(mark.id);
    noTmp();

    await endWait(...says);
    expect(refused.hits).toBe(1);
    expect(stored().lastWork).toMatchObject({ ...mark, outcome, text, log: false });
    expect(stored().lastWork).not.toHaveProperty('waits');
    // A failure is offered with its lines, and there are none.
    expect(stored()).not.toHaveProperty('failedWork');
    expect(logFiles()).not.toContain(`${mark.id}.json`);
    expect(await readLog()).toEqual({ success: true, work: stored().lastWork, lines: null, why: NOT_KEPT });
    expectNothingOwed();
  }, LONG);

  it('O2.2, the save of the waiting outcome: the registry stays byte for byte, and the wait goes on in memory to a stored end', async () => {
    const answer = await answerWithoutFault();
    const refused = refuse(newOutcome());
    expect(await start()).toEqual(answer);
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    expect(stored()).not.toHaveProperty('onlineWait');
    expect(refusalsLogged()).toHaveLength(1);
    noTmp();
    const { lastWork } = await served();
    const mark = markOf(lastWork);
    expect(lastWork).toMatchObject({ kind: 'start', outcome: 'unsure', text: `${waitsText(STARTED)}${NOT_SAVED}`, waits: true });
    await mustWait(mark.id);
    expect(logOf(mark.id).work).toMatchObject({ id: mark.id, waits: true });

    refused.lift();
    await endWait();
    expect(stored().lastWork).toMatchObject({ ...mark, outcome: 'good', text: `${STARTED} It is online.`, seen: false, log: true });
    expect(stored().lastWork).not.toHaveProperty('waits');
    expect((await served()).lastWork).toEqual(stored().lastWork);
    expect(logOf(mark.id).work).toEqual(stored().lastWork);
    expectNothingOwed();
  }, LONG);

  it('O2.2, and the manager restarts before the end: the wait is lost, and the outcome before it stands', async () => {
    await stoppedBot();
    const before = told();
    const refused = refuse(newOutcome());
    expect(await start()).toMatchObject({ success: true });
    await mustWait((await served()).lastWork.id);
    const back = copyNow();
    refused.lift();
    await stopManager(back);
    for (let i = 0; i < 2; i++) {
      await boot();
      expect(told()).toEqual(before);
      expect(await served()).toMatchObject({ lastWork: before.lastWork, onlineWait: null });
    }
  }, LONG);

  it('O3.1, the second write of the file: the end is stored, and the lines are told with it and not with the old "waits"', async () => {
    const { id, ...mark } = await waitingStart();
    await mustWait(id);
    const refused = refuse(ofLog);
    await endWait();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(refusalsLogged()).toHaveLength(1);
    noTmp();
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ id, ...mark, outcome: 'good', text: `${STARTED} It is online.` });
    expect(lastWork).not.toHaveProperty('waits');
    expectNothingOwed();
    expect(logOf(id).work).toMatchObject({ id, waits: true });
    expect(await readLog()).toEqual({ success: true, work: lastWork, lines: logOf(id).lines });
    await expectStands();
  }, LONG);

  it('O3.1 at a bad end: it is told as the last work, and no later work leaves it as a failure that waits', async () => {
    const { id, ...mark } = await waitingStart();
    await mustWait(id);
    const refused = refuse(ofLog);
    await endWait('held', 'it has no token');
    refused.lift();
    expect(refused.hits).toBe(1);
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ id, ...mark, outcome: 'bad', text: `${STARTED} It is not online. It says: it has no token.` });
    expect(await readLog()).toEqual({ success: true, work: lastWork, lines: logOf(id).lines });
    expect(await stop()).toMatchObject({ success: true });
    expect(stored()).not.toHaveProperty('failedWork');
    expect(await readLog('failed')).toEqual({ success: true, work: null, lines: [] });
    expect(logFiles()).toEqual([`${stored().lastWork.id}.json`]);
    await expectStands();
  }, LONG);

  /** The end of the wait could not be saved: it is served from memory, and the disk still says that the work waits. */
  async function unsavedEnd(says: [ReportState, string?], outcome: string, text: string): Promise<Mark> {
    const mark = await waitingStart();
    await mustWait(mark.id);
    const refused = refuse(endOf(mark.id));
    await endWait(...says);
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    expect(stored()).toMatchObject({ onlineWait: mark, lastWork: { id: mark.id, text: waitsText(STARTED), waits: true } });
    expect(refusalsLogged()).toHaveLength(1);
    noTmp();
    const bot = await served();
    expect(bot).toMatchObject({ onlineWait: null, lastWork: { ...mark, outcome, text: `${text}${NOT_SAVED}` } });
    expect(bot.lastWork).not.toHaveProperty('waits');
    expect(logOf(mark.id).work).toMatchObject({ ...mark, outcome, text });
    return mark;
  }

  it.each(ENDS)("O3.2, the save of the end (%s): it is held in memory, and the manager's start reads the real end from the file", async (_name, says, outcome, text) => {
    const { id } = await unsavedEnd(says, outcome, text);
    const back = copyNow();
    // A manager that stops forgets the outcome it held; here a save of it does that, and the disk is put back.
    expect(await markSeen(id)).toMatchObject({ status: 200, body: { success: true, seen: true } });
    back();
    const { work } = logOf(id);
    await boot();
    expect(stored().lastWork).toEqual(work);
    expect(stored().failedWork).toEqual(outcome === 'bad' ? { id, kind: 'start', endedAt: work.endedAt } : undefined);
    expectNothingOwed();
    await expectSettled();
  }, LONG);

  it('O3.2, then the held outcome is marked seen: that save takes the mark away', async () => {
    const [, says, outcome, text] = ENDS[0];
    const mark = await unsavedEnd(says, outcome, text);
    expect(await markSeen(mark.id)).toMatchObject({ status: 200, body: { success: true, seen: true } });
    expect(stored().lastWork).toMatchObject({ ...mark, outcome, text, seen: true });
    expectNothingOwed();
    await expectStands();
  }, LONG);

  it('O4, the save of an end that a stop makes: the stop goes on, and its own outcome takes the mark away', async () => {
    const mark = await waitingStart();
    await mustWait(mark.id);
    const refused = refuse(endOf(mark.id));
    expect(await stop()).toMatchObject({ success: true });
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(stored()).toMatchObject({ status: 'stopped', lastWork: { kind: 'stop', outcome: 'good', text: 'B1 and its database were stopped.' } });
    expect(logFiles()).toEqual([`${stored().lastWork.id}.json`]);
    expect(await served()).toMatchObject({ onlineWait: null, lastWork: stored().lastWork });
    expectNothingOwed();
    await expectStands();
  }, LONG);

  it("O6, the save of the manager's start: the marks stay, the outcome is served from memory, and the next start stores it", async () => {
    const mark = await waitingStart();
    await cutNow();
    const refused = refuse(w => !!w.b1 && !w.b1.lastWork?.waits);
    await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    expect(refusalsLogged()).toHaveLength(1);
    noTmp();
    expect(stored().onlineWait).toEqual(mark);
    const bot = await served();
    expect(bot).toMatchObject({ onlineWait: null, lastWork: { ...mark, outcome: 'unsure', text: `${restartedText(STARTED)}${NOT_SAVED}` } });
    expect(bot.lastWork).not.toHaveProperty('waits');
    const back = copyNow();
    expect(await markSeen(mark.id)).toMatchObject({ body: { success: true, seen: true } });
    back();

    await boot();
    expectRestarted(mark, STARTED, { steps: ['start:done', 'online:not-reached'] });
    await expectSettled();
  }, LONG);
});

describe("M10-12 55 and 59. the manager's start could not store a cut wait, and a later stop cuts a backup", () => {
  it("the backup's outcome stands, and the wait's is in the manager's log", async () => {
    const mark = await waitingStart();
    await cutNow();
    const refused = refuse(w => !!w.b1 && !w.b1.lastWork?.waits);
    await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(stored().onlineWait).toEqual(mark);

    holdDump = true;
    const running = fleetBackup.backupNow('b1');
    await vi.waitFor(() => expect(endDump).not.toBeNull(), { timeout: 15_000, interval: 5 });
    const { backupRunning } = stored();
    expect(backupRunning).toMatchObject({ before: mark.id });
    const back = copyNow();
    holdDump = false;
    endDump!();
    expect(await running).toMatchObject({ success: true });
    await stopManager(back);
    vi.mocked(console.warn).mockClear();
    await boot();
    expect(stored().lastWork).toMatchObject({ id: backupRunning.id, kind: 'backup', outcome: 'unsure', text: cutText('backup') });
    expect(consoleLines().join('\n')).toContain(restartedText(STARTED));
    expectNothingOwed();
    await expectSettled();
  }, LONG);
});

describe("M10-12 55 and 57. the manager's start could not store a cut wait, and a later stop is cut between its log file and its save", () => {
  it.each([['the wait alone', false], ['the wait and a backup', true]])('%s: the outcome is the real end of the stop', async (_name, withBackup) => {
    const mark = await waitingStart();
    if (withBackup) {
      holdDump = true;
      const running = fleetBackup.backupNow('b1');
      await vi.waitFor(() => expect(endDump).not.toBeNull(), { timeout: 15_000, interval: 5 });
      const back = copyNow();
      holdDump = false;
      endDump!();
      expect(await running).toMatchObject({ success: true });
      await stopManager(back);
    } else await cutNow();
    const refused = refuse(w => !!w.b1 && !w.b1.lastWork?.waits);
    await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(stored().onlineWait).toEqual(mark);
    expect(!!stored().backupRunning).toBe(withBackup);

    await cutAt('before', newOutcome(), stop);
    expect(stored().onlineWait).toEqual(mark);
    const { work: id } = notes().b1;
    const { work } = logOf(id);
    expect(work).toMatchObject({ id, kind: 'stop', outcome: 'good' });
    vi.mocked(console.warn).mockClear();
    await boot();
    expect(stored().lastWork).toEqual(work);
    expect(consoleLines().join('\n')).toContain(restartedText(STARTED));
    expectNothingOwed();
    await expectSettled();
  }, LONG);
});

describe('M10-12 56. the end of the wait was not saved, then a backup saves, then the manager starts', () => {
  it("the backup's outcome stands, and no mark is on the disk", async () => {
    const { id } = await waitingStart();
    await mustWait(id);
    const refused = refuse(endOf(id));
    await endWait();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(stored().onlineWait.id).toBe(id);
    const text = await backup();
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ kind: 'backup', outcome: 'good', text });
    expectNothingOwed();
    await expectStands();
    expect((await served()).lastWork).toEqual(lastWork);
  }, LONG);
});

describe('M10-12 57. the manager stops between two writes of the wait', () => {
  const START_STEPS = ['start:done', 'online:not-reached'];

  it.each<[string, 'before' | 'after']>([
    ['the file and the registry', 'before'],
    ['the registry and the note', 'after'],
  ])('between %s', async (_name, moment) => {
    await stoppedBot();
    await cutAt(moment, newOutcome(), start);
    const { work: id, startedAt } = notes().b1;
    const mark = { id, kind: 'start', by: 'person', startedAt };
    expect(stored().lastWork.id === id).toBe(moment === 'after');
    await boot();
    expectRestarted(mark, STARTED, { steps: START_STEPS });
    expect(await served()).toMatchObject({ onlineWait: null, activeOp: null, cutOp: { op: 'start', startedAt } });
    expect(await readLog()).toMatchObject({ success: true, work: stored().lastWork, lines: expect.any(Array) });
    await expectSettled();
  }, LONG);

  it('while it waits', async () => {
    const mark = await waitingStart();
    await cutNow();
    expect(notes()).toEqual({});
    await boot();
    expectRestarted(mark, STARTED, { steps: START_STEPS });
    expect(await served()).toMatchObject({ onlineWait: null, activeOp: null, cutOp: null, lastWork: stored().lastWork });
    expect(await readLog()).toMatchObject({ success: true, work: stored().lastWork, lines: expect.any(Array) });
    await expectSettled();
  }, LONG);

  it('while it waits, and the waiting outcome was marked seen by a program that knows no wait: the end is unseen', async () => {
    const mark = await waitingStart();
    expect(await markSeen(mark.id)).toMatchObject({ status: 200, body: { success: true, seen: false } });
    await cutNow();
    await boot();
    expectRestarted(mark, STARTED, { steps: START_STEPS });
  }, LONG);

  it('while it waits, after a backup had ended: its outcome comes from its file', async () => {
    const mark = await waitingStart();
    const text = await backup();
    expect(stored().lastWork).toMatchObject({ kind: 'backup', text });
    await cutNow();
    await boot();
    expectRestarted(mark, STARTED, { steps: START_STEPS });
    await expectSettled();
  }, LONG);

  it('the same, and its file was refused too: the sentence of its kind', async () => {
    await stoppedBot();
    const refused = refuse(ofLog);
    expect(await start()).toMatchObject({ success: true });
    refused.lift();
    const mark = markOf(stored().lastWork);
    await backup();
    await cutNow();
    await boot();
    expectRestarted(mark, STARTED, { steps: [], log: false });
    await expectSettled();
  }, LONG);

  it.each(ENDS)('between the file and the registry at its end (%s): the end that the file has', async (_name, says, outcome, text) => {
    const { id, ...mark } = await waitingStart();
    await mustWait(id);
    await cutAt('before', endOf(id), () => endWait(...says));
    expect(stored()).toMatchObject({ onlineWait: { id }, lastWork: { id, waits: true } });
    const { work } = logOf(id);
    expect(work).toMatchObject({ id, ...mark, outcome, text });
    await boot();
    expect(stored().lastWork).toEqual(work);
    expect(stored().failedWork).toEqual(outcome === 'bad' ? { id, kind: 'start', endedAt: work.endedAt } : undefined);
    expectNothingOwed();
    await expectSettled();
  }, LONG);

  it('between the end that a stop made and the note of the stop: nothing is left to settle', async () => {
    const { id, ...mark } = await waitingStart();
    await cutAt('before', w => w.file === noteFile && w.data.b1?.op === 'stop', stop);
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ id, ...mark, outcome: 'unsure', text: `${STARTED} Can't confirm that it is online: its stop began before it said so.` });
    expect(lastWork).not.toHaveProperty('waits');
    expect(stepsOf(lastWork)).toEqual(START_STEPS);
    expect(notes()).toEqual({});
    expectNothingOwed();
    await expectStands();
  }, LONG);

  it('the end that a stop made was refused, and the stop was cut: the stop "was cut off"', async () => {
    const mark = await waitingStart();
    await mustWait(mark.id);
    const refused = refuse(endOf(mark.id));
    let back: (() => void) | null = null;
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'compose' && args.includes('down')) back ??= copyNow();
      return undefined;
    };
    expect(await stop()).toMatchObject({ success: true });
    fake.extra = null;
    refused.lift();
    expect(refused.hits).toBe(1);
    await stopManager(back!);
    expect(stored().onlineWait).toEqual(mark);
    const { work, startedAt } = notes().b1;
    await boot();
    expect(stored().lastWork).toEqual({ id: work, kind: 'stop', by: 'person', outcome: 'unsure', text: cutText('stop'), startedAt, endedAt: expect.stringMatching(ISO), seen: false, steps: [], log: false });
    expectNothingOwed();
    await expectSettled();
  }, LONG);

  it("between the save of the manager's start and the note: the next start only clears the note", async () => {
    await stoppedBot();
    await cutAt('after', newOutcome(), start);
    const { work: id, startedAt } = notes().b1;
    const refused = refuse(w => w.file === noteFile);
    await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(stored().lastWork).toMatchObject({ id, text: restartedText(STARTED) });
    expect(stored()).not.toHaveProperty('onlineWait');
    expect(notes().b1.work).toBe(id);
    expect(await markSeen(id)).toMatchObject({ body: { success: true, seen: true } });
    const before = told();
    await boot();
    expect(told()).toEqual(before);
    expect(notes().b1).toEqual({ op: 'start', startedAt });
    await expectSettled();
  }, LONG);
});

// ─── A made-up chain ───

const KIND = 'm10-12-trial';
const WORD = 'trial run';
const resume = vi.fn(async () => ({ success: true }));
/** A chain whose rule asks for the wait. */
async function runTrial(): Promise<void> {
  chains.chainRules.set(KIND, { word: WORD, text: (outcome, name, reason) => (outcome === 'good' ? `The ${WORD} of ${name} ended.` : `The ${WORD} of ${name} did not end well: ${reason}`), resume });
  const rec: ChainRecord = { id: '00000000-0000-4000-8000-000000000012', kind: KIND, step: 'copy', startedAt: new Date().toISOString(), before: { state: 'running', ran: true } };
  expect(containerManager.openChainIf('b1', rec)).toBeNull();
  await containerManager.runChain('b1', rec, 'bot', async () => {
    const result: containerManager.LaneResult = { success: true, online: true };
    return result;
  });
}

describe('M10-12 58. a cut wait of each kind', () => {
  interface Kind { name: string; kind: string; by?: string; make: () => Promise<unknown>; run: () => Promise<unknown>; base: () => string }
  const KINDS: Kind[] = [
    { name: 'a start', kind: 'start', make: stoppedBot, run: start, base: () => STARTED },
    {
      name: 'an applied change', kind: 'start', run: start, base: () => 'The waiting change was applied to B1.',
      make: async () => { await quietBot(); expect(await containerManager.buildBot('b1')).toMatchObject({ success: true }); },
    },
    {
      name: 'a start that ended a maintenance, with its warning', kind: 'start', run: start, base: () => 'B1 left maintenance. A change still waits to be applied.',
      make: async () => {
        await quietBot();
        expect((await runMaintenanceOrder('b1', 'maintenance', 'Back soon')).settled).toBe(true);
        patchRecord({ pendingApply: true });
      },
    },
    { name: 'a restart', kind: 'restart', make: quietBot, run: () => containerManager.restartBot('b1'), base: () => 'B1 was restarted.' },
    {
      name: 'an update by the schedule', kind: 'update', by: 'schedule', run: () => containerManager.pullAndRebuild('b1', { by: 'schedule' }), base: () => stored().lastUpdate.text,
      make: async () => { await quietBot(); moveOrigin(commits.to); },
    },
    { name: 'a chain', kind: KIND, by: 'bot', make: quietBot, run: runTrial, base: () => `The ${WORD} of B1 ended.` },
  ];
  const rows = KINDS.flatMap(k => [{ ...k, after: false }, { ...k, name: `${k.name}, after a backup had ended`, after: true }]);

  it.each(rows)('$name', async ({ kind, by = 'person', make, run, base, after }) => {
    resume.mockClear();
    await make();
    await run();
    const mark = markOf(stored().lastWork);
    expect(mark).toMatchObject({ kind, by });
    const { lastUpdate } = stored();
    const text = base();
    if (after) await backup();
    await cutNow();
    await boot();
    // Nothing of the work runs again: only its report was missing.
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(resume).not.toHaveBeenCalled();
    expectRestarted(mark, text);
    expect(stored().lastUpdate).toEqual(lastUpdate);
    await expectSettled();
  }, LONG);
});

describe('M10-12 59. a cut wait and a backup', () => {
  it("both cut: the wait's outcome, and the backup's in the manager's log", async () => {
    const mark = await waitingStart();
    holdDump = true;
    const running = fleetBackup.backupNow('b1');
    await vi.waitFor(() => expect(endDump).not.toBeNull(), { timeout: 15_000, interval: 5 });
    const back = copyNow();
    holdDump = false;
    endDump!();
    expect(await running).toMatchObject({ success: true });
    await stopManager(back);
    expect(stored().backupRunning).toBeDefined();
    vi.mocked(console.warn).mockClear();
    await boot();
    expectRestarted(mark, STARTED);
    expect(consoleLines().join('\n')).toContain(cutText('backup'));
    expect(consoleLines().join('\n')).not.toContain(restartedText(STARTED));
    await expectSettled();
  }, LONG);

  it("the backup had ended: the wait's outcome, and the backup's in the manager's log", async () => {
    const mark = await waitingStart();
    const text = await backup();
    await cutNow();
    for (const kind of ['log', 'warn', 'error'] as const) vi.mocked(console[kind]).mockClear();
    await boot();
    expectRestarted(mark, STARTED);
    expect(consoleLines().join('\n')).toContain(text);
    await expectSettled();
  }, LONG);
});

describe("M10-12 62. the registry does not read at the manager's start after a cut wait", () => {
  it('repaired while that manager runs: nothing is told as waiting, and the outcome can be marked seen', async () => {
    const mark = await waitingStart();
    await cutNow();
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    await boot();
    fs.writeFileSync(registryFile, good);

    const bot = await served();
    expect(bot).toMatchObject({ onlineWait: null, lastWork: { ...mark, outcome: 'unsure', text: restartedText(STARTED), seen: false } });
    expect(bot.lastWork).not.toHaveProperty('waits');
    expect(stepsOf(bot.lastWork)).toEqual(['start:done', 'online:not-reached']);
    expect(registryText()).toBe(good);
    expect(await markSeen(mark.id)).toMatchObject({ status: 200, body: { success: true, seen: true } });
    expect(stored().lastWork).toEqual({ ...bot.lastWork, seen: true });
    expectNothingOwed();
    await expectStands();
  }, LONG);

  it.each(['the note still names the work', 'the note was gone'])('%s: nothing is written; repaired, the next start settles it', async (which) => {
    let mark: Mark;
    if (which === 'the note was gone') {
      mark = await waitingStart();
      await cutNow();
    } else {
      await stoppedBot();
      await cutAt('after', newOutcome(), start);
      mark = { id: notes().b1.work, kind: 'start', by: 'person', startedAt: notes().b1.startedAt };
    }
    const good = registryText();
    const before = { notes: noteText(), files: logFiles(), log: fs.readFileSync(logFile(mark.id), 'utf-8') };
    fs.writeFileSync(registryFile, '{');
    await boot();
    expect(registryText()).toBe('{');
    expect({ notes: noteText(), files: logFiles(), log: fs.readFileSync(logFile(mark.id), 'utf-8') }).toEqual(before);
    fs.writeFileSync(registryFile, good);

    await boot();
    expectRestarted(mark, STARTED, { steps: ['start:done', 'online:not-reached'] });
    await expectSettled();
  }, LONG);
});
