import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8, cases 38 to 45: a work that a restart of the manager cut leaves one stored outcome at the manager's next start.
// A cut is a copy of the disk and of docker at one point of the work; the work then runs out, the copy is put back, and
// the calls of the manager's start run over it, twice.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-cut-'));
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
import { forgetReport } from '../../src/instance/botReport';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { resetMaintenanceState } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { cutBench } from './nm86-cut';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, runningBot, online, makeOrigin, moveOrigin, commits, quiet, patchRecord } = bench;
const disk = cutBench(h);
const { idle } = disk;

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const logRoot = path.join(h.dir, 'work-logs');
const logRootCut = `${h.dir}-cut-logs`;
const logFolder = path.join(logRoot, 'b1');
const LONG = 90_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const EARLIER = { id: 'earlier', result: 'updated', startedAt: '2026-11-27T10:00:00.000Z', finishedAt: '2026-11-27T10:05:00.000Z', text: 'Updated to 0a0a0a0 on 2026-11-27 10:05 UTC.' };

const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const notes = (): any => (fs.existsSync(noteFile) ? JSON.parse(fs.readFileSync(noteFile, 'utf-8')) : {});
const logFiles = (): string[] => (fs.existsSync(logFolder) ? fs.readdirSync(logFolder).sort() : []);
const logFile = (id: string) => path.join(logFolder, `${id}.json`);
const logOf = (id: string): any => JSON.parse(fs.readFileSync(logFile(id), 'utf-8'));
const cutText = (kind: string) => `The ${kind} of B1 was cut off: can't confirm how it ended.`;
const unreadText = (kind: string) => `Can't confirm how the ${kind} of B1 ended: the file with its result could not be read.`;

function expectOutcome(work: any, want: { id: string; kind: string; outcome: string; text: string; startedAt: string; by?: string; log?: boolean; endedAt?: string }): void {
  expect(work).toEqual({
    id: want.id, kind: want.kind, by: want.by ?? 'person', outcome: want.outcome, text: want.text,
    startedAt: want.startedAt, endedAt: want.endedAt ?? expect.stringMatching(ISO), seen: false, steps: [], log: want.log ?? false,
  });
  expect(Date.parse(work.startedAt)).toBeLessThanOrEqual(Date.parse(work.endedAt));
}

// ─── The writes ───

/** Sees each write of a JSON file before it is made; one that throws refuses it. */
let onWrite: ((file: string, data: any) => void) | null = null;
/** The files written, in order, and the id of the last work in each registry write. */
let written: Array<{ file: string; work?: string }> = [];
function watchWrites(): void {
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const name = path.basename(String(file));
    const isRegistry = String(file) === registryFile;
    const parsed = name.endsWith('.json') ? JSON.parse(String(data)) : null;
    if (parsed) onWrite?.(String(file), parsed);
    const result = write(file, data, ...rest);
    written.push({ file: name, ...(isRegistry ? { work: parsed.instances.b1?.lastWork?.id } : {}) });
    return result;
  });
}
const refuseRegistry = (match: (b1: any) => boolean) => {
  const refused = { hits: 0 };
  onWrite = (file, data) => {
    if (file !== registryFile || !match(data.instances.b1)) return;
    refused.hits++;
    throw new Error('ENOSPC');
  };
  return refused;
};

// ─── The cut ───

let taken = false;
function takeCut(): void {
  if (taken) return;
  taken = true;
  fs.rmSync(logRootCut, { recursive: true, force: true });
  if (fs.existsSync(logRoot)) fs.cpSync(logRoot, logRootCut, { recursive: true });
  disk.takeCut();
}
function putBack(): void {
  disk.putBack();
  taken = false;
  onWrite = null;
  fs.rmSync(logRoot, { recursive: true, force: true });
  if (fs.existsSync(logRootCut)) fs.cpSync(logRootCut, logRoot, { recursive: true });
  Object.assign(fake, { extra: null, upFail: null, buildFail: null, silent: [] });
  dumpFails = null;
  holdDump = false;
}
/** The message to the owner is saved after the work has ended; that write must not land on the disk put back. */
const ownerTold = () => vi.waitFor(() => expect(stored().ownerMessage?.sent).not.toBe(false), { timeout: 15_000, interval: 5 });

type Point = () => void;
const inBuild: Point = () => { fake.onBuild = takeCut; };
const inUp: Point = () => { fake.onUp = takeCut; };
const inDown: Point = () => {
  fake.extra = (cmd, args) => {
    if (cmd === 'docker' && args[0] === 'compose' && args.includes('down')) takeCut();
    return undefined;
  };
};
const beforeLogFile: Point = () => { onWrite = file => { if (file.startsWith(logRoot)) takeCut(); }; };
const beforeOutcome: Point = () => {
  const earlier = stored().lastWork?.id;
  onWrite = (file, data) => { if (file === registryFile && data.instances.b1.lastWork?.id !== earlier) takeCut(); };
};
const beforeNoteGoes: Point = () => { onWrite = (file, data) => { if (file === noteFile && !data.b1) takeCut(); }; };

/** Runs a work, cuts it at the point, and leaves disk and docker as they were there. */
async function cutAt(point: Point, run: () => Promise<unknown>): Promise<void> {
  point();
  await run();
  await ownerTold();
  putBack();
}

// ─── The manager's start ───

/** What index.ts runs, in its order. Answers the files that settleCutWork wrote. */
async function boot(): Promise<string[]> {
  forgetReport('b1');
  resetMaintenanceState();
  containerManager.loadOpRecords();
  containerManager.resetTransientStatuses();
  await containerManager.syncContainerStates();
  sourceManager.removeLeftGitLocks();
  containerManager.resumeLanes();
  const before = written.length;
  containerManager.settleCutWork();
  return written.slice(before).map(w => w.file);
}
const NOTE_AND_OUTCOME = ['instances.json', 'active-ops.json'];

/** A second start with nothing between changes nothing. */
async function expectSettled(): Promise<void> {
  const left = () => ({ registry: registryText(), notes: notes(), files: logFiles() });
  const before = left();
  expect(await boot()).toEqual([]);
  expect(containerManager.isBotBusy('b1')).toBeNull();
  expect(left()).toEqual(before);
}

/** The note says that the operation was cut, as before this job, and names no work any more. */
function expectNoteSettled(note: { op: string; startedAt: string }): void {
  expect(notes().b1).toMatchObject({ op: note.op, startedAt: note.startedAt });
  expect(notes().b1).not.toHaveProperty('work');
  expect(containerManager.cutOpOf('b1')).toEqual({ op: note.op, startedAt: note.startedAt });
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
async function call(method: 'get' | 'put', route: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack.at(-1).handle({ params: { id: 'b1' }, query: {}, body }, res);
  return { status: res.statusCode, body: res.body };
}
const served = async () => (await call('get', '/')).body.bots[0];
const readLog = async () => (await call('get', '/:id/work-log')).body;
const markSeen = async (id: string) => expect(await call('put', '/:id/last-work/seen', { id })).toEqual({ status: 200, body: { success: true, seen: true } });

const start = () => containerManager.startBot('b1');
const stop = () => containerManager.stopBot('b1');
const restart = () => containerManager.restartBot('b1');
const build = () => containerManager.buildBot('b1');
const backup = () => fleetBackup.backupNow('b1');
const update = () => containerManager.pullAndRebuild('b1', { by: 'schedule' });
async function heldBackup(): Promise<void> {
  holdDump = true;
  endDump = null;
  const running = backup();
  await vi.waitFor(() => expect(endDump).not.toBeNull(), { timeout: 15_000, interval: 5 });
  takeCut();
  endDump!();
  await running;
}

/** b1 built, started once and stopped. */
async function stoppedBot(): Promise<void> {
  await runningBot(false);
  expect(await stop()).toMatchObject({ success: true });
}
/** b1 runs, and its source has a newer commit. */
async function behindBot(): Promise<void> {
  await runningBot(false);
  moveOrigin(commits.to);
}

beforeAll(() => makeOrigin(), LONG);
beforeEach(() => {
  bench.reset();
  resetMigrate();
  resetHolder();
  for (const left of ['active-ops.json', 'backups', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  forgetReport('b1');
  disk.forgetCut();
  taken = false;
  onWrite = null;
  written = [];
  dumpFails = null;
  holdDump = false;
  endDump = null;
  Object.assign(containerManager.UPDATE_CHECK, { boundMs: 60_000, waitingMs: 60_000 });
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  watchWrites();
});
afterEach(async () => {
  quiet();
  onWrite = null;
  // A case that failed while its work ran must not leave it to the next one.
  await idle();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(() => {
  for (const dir of [h.dir, logRootCut]) fs.rmSync(dir, { recursive: true, force: true });
  disk.removeCut();
});

describe('M10-8 38. a work cut before its end', () => {
  it.each<[string, () => Promise<unknown>, Point, () => Promise<unknown>]>([
    ['start', stoppedBot, inUp, start],
    ['stop', () => runningBot(false), inDown, stop],
  ])('%s', async (kind, before, point, run) => {
    await before();
    await cutAt(point, run);
    const note = notes().b1;
    expect(note).toMatchObject({ op: kind, work: expect.stringMatching(UUID), after: stored().lastWork.id });

    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    const { lastWork } = stored();
    expectOutcome(lastWork, { id: note.work, kind, outcome: 'unsure', text: cutText(kind), startedAt: note.startedAt });
    expect(wrote).toEqual(NOTE_AND_OUTCOME);
    expect(stored()).not.toHaveProperty('failedWork');
    expect(stored()).not.toHaveProperty('ranBeside');
    expectNoteSettled(note);
    expect(logFiles()).toEqual([]);
    expect(await served()).toMatchObject({ lastWork, activeOp: null, cutOp: { op: kind, startedAt: note.startedAt } });
    expect(await readLog()).toEqual({ success: true, work: lastWork, lines: null, why: 'The lines of this work were not kept.' });
    await expectSettled();
  }, LONG);

  it('backup: it no longer runs in the list, nor on the disk', async () => {
    await runningBot(true);
    await heldBackup();
    putBack();
    const { backupRunning } = stored();
    expect(backupRunning).toEqual({ id: expect.stringMatching(UUID), startedAt: expect.stringMatching(ISO), after: stored().lastWork.id });

    const wrote = await boot();
    const { lastWork } = stored();
    expectOutcome(lastWork, { id: backupRunning.id, kind: 'backup', outcome: 'unsure', text: cutText('backup'), startedAt: backupRunning.startedAt });
    expect(wrote).toEqual(['instances.json']);
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(stored()).not.toHaveProperty('failedWork');
    expect(logFiles()).toEqual([]);
    expect(await served()).toMatchObject({ lastWork, backupRunning: null, cutOp: null });
    await expectSettled();
  }, LONG);
});

describe('M10-8 39. a cut work with a lane', () => {
  it('a restart cut after its start had cleared the lane: it is not run again, and unsure', async () => {
    await runningBot(false);
    await cutAt(beforeLogFile, restart);
    expect(stored().lane).toBeUndefined();
    const note = notes().b1;
    expect(note).toMatchObject({ op: 'restart', work: expect.stringMatching(UUID) });

    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectOutcome(stored().lastWork, { id: note.work, kind: 'restart', outcome: 'unsure', text: cutText('restart'), startedAt: note.startedAt });
    expect(wrote).toEqual(NOTE_AND_OUTCOME);
    expectNoteSettled(note);
    await expectSettled();
  }, LONG);

  it.each<[string, Point, () => Promise<unknown>, () => string]>([
    ['restart', inUp, restart, () => 'B1 was restarted.'],
    ['update', inBuild, update, () => stored().lastUpdate.text],
    ['build', inBuild, build, () => 'B1 was built. Its next start uses the new build.'],
  ])('a cut %s is run again: it ends once, as a run of its own, for whoever its lane names', async (kind, point, run, text) => {
    await behindBot();
    await cutAt(point, run);
    const first = notes().b1;
    const { lane, lastWork: earlier } = stored();
    expect(lane).toMatchObject({ op: kind, id: first.work, by: first.by });
    patchRecord({ lane: { ...lane, by: 'bot' } });

    const from = written.length;
    expect(await boot()).toEqual([]);
    expect(containerManager.isBotBusy('b1')).toBe(kind);
    expect(stored().lastWork).toEqual(earlier);
    const second = notes().b1;
    expect(second).toEqual({ op: kind, startedAt: expect.stringMatching(ISO), work: expect.stringMatching(UUID), by: 'bot', after: earlier.id, lane: lane.id });
    expect(second.work).not.toBe(first.work);
    await idle();

    const { lastWork } = stored();
    const waits = kind === 'build' ? {} : { waits: true, outcome: 'unsure', text: `${text()} The manager waits until it says that it is online, 1 minutes at most.` };
    expect(lastWork).toMatchObject({ id: second.work, kind, by: 'bot', outcome: 'good', text: text(), ...waits, startedAt: second.startedAt, seen: false, log: true });
    expect([...new Set(written.slice(from).filter(w => w.file === 'instances.json').map(w => w.work))]).toEqual([earlier.id, second.work]);
    expect(logFiles()).toEqual([`${second.work}.json`]);
    expect(stored().lane).toBeUndefined();
    expect(notes()).toEqual({});
    await online();
    await expectSettled();
  }, LONG);
});

describe('M10-8 40. a cut work that is not run again', () => {
  const works = [['update', update, 'schedule'], ['build', build, 'person']] as const;

  it.each(works)('%s, cut a second time', async (kind, run, by) => {
    await behindBot();
    patchRecord({ lastUpdate: EARLIER });
    await cutAt(inBuild, run);
    const first = notes().b1;
    await cutAt(inBuild, async () => { await boot(); await idle(); });
    const { lane } = stored();
    expect(lane).toMatchObject({ op: kind, interrupted: true, resumed: true });
    const note = notes().b1;
    expect(note).toMatchObject({ op: kind, work: expect.stringMatching(UUID), lane: lane.id });
    expect(note.work).not.toBe(first.work);

    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectOutcome(stored().lastWork, { id: note.work, kind, by, outcome: 'unsure', text: cutText(kind), startedAt: note.startedAt });
    expect(wrote).toEqual(NOTE_AND_OUTCOME);
    expect(stored().lane).toEqual(lane);
    expect(stored().lastUpdate).toEqual(EARLIER);
    expectNoteSettled(note);
    await expectSettled();
  }, LONG);

  it.each(works)('%s, of a bot with an open migration', async (kind, run, by) => {
    await behindBot();
    await cutAt(inBuild, run);
    patchRecord({ migrate: { to: 'postgres', phase: 'waiting' } });
    const { lane } = stored();
    const note = notes().b1;

    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectOutcome(stored().lastWork, { id: note.work, kind, by, outcome: 'unsure', text: cutText(kind), startedAt: note.startedAt });
    expect(wrote).toEqual(NOTE_AND_OUTCOME);
    expect(stored().lane).toEqual({ ...lane, interrupted: true, resumed: true });
    expectNoteSettled(note);
    await expectSettled();
  }, LONG);
});

describe('M10-8 41. a cut update by the updater whose second run cannot be recorded', () => {
  it('is unsure at that start; at the next one it runs again for the updater, and its own outcome replaces the first', async () => {
    await behindBot();
    await cutAt(inBuild, update);
    const note = notes().b1;
    expect(note.by).toBe('schedule');

    const refused = refuseRegistry(b1 => b1.lane?.resumed === true);
    await boot();
    expect(refused.hits).toBe(1);
    onWrite = null;
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectOutcome(stored().lastWork, { id: note.work, kind: 'update', by: 'schedule', outcome: 'unsure', text: cutText('update'), startedAt: note.startedAt });
    expect(stored().lane).toMatchObject({ op: 'update', by: 'schedule', interrupted: true });
    expect(stored().lane).not.toHaveProperty('resumed');
    expectNoteSettled(note);

    expect(await boot()).toEqual([]);
    expect(containerManager.isBotBusy('b1')).toBe('update');
    const second = notes().b1;
    expect(second).toMatchObject({ op: 'update', by: 'schedule', after: note.work, lane: stored().lane.id });
    await idle();
    await online();
    const { lastWork, lastUpdate } = stored();
    expect(second.work).not.toBe(note.work);
    expect(lastWork).toMatchObject({ id: second.work, kind: 'update', by: 'schedule', outcome: 'good', text: `${lastUpdate.text} It is online.`, seen: false });
    expect(lastUpdate).toMatchObject({ id: note.work, result: 'updated', to: commits.to });
    await expectSettled();
  }, LONG);
});

describe('M10-8 42. an update whose end could not be saved, run again and cut in that run', () => {
  /** The second run's cut, the start after it, and its outcome. */
  async function cutSecondRun(point: Point, firstId: string): Promise<void> {
    await cutAt(point, async () => {
      expect(await boot()).toEqual([]);
      expect(containerManager.isBotBusy('b1')).toBe('update');
      await idle();
    });
    const note = notes().b1;
    expect(note).toMatchObject({ op: 'update', by: 'schedule', lane: firstId, after: stored().lastWork.id });
    expect(note.work).not.toBe(firstId);
    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectOutcome(stored().lastWork, { id: note.work, kind: 'update', by: 'schedule', outcome: 'unsure', text: cutText('update'), startedAt: note.startedAt });
    expect(wrote).toEqual(NOTE_AND_OUTCOME);
    expectNoteSettled(note);
  }

  it('the registry took neither end: the file of the first run says good, and the second run is unsure', async () => {
    await behindBot();
    const earlier = stored().lastWork.id;
    const refused = refuseRegistry(b1 => !!b1.lastUpdate || b1.lastWork?.id !== earlier);
    expect(await update()).toMatchObject({ success: true });
    await online();
    // The end of the update, its waiting outcome, and the end of the wait.
    expect(refused.hits).toBe(3);
    onWrite = null;
    const firstId = stored().lane.id;
    expect(stored().lane).not.toHaveProperty('ended');
    expect(stored().lastWork.id).toBe(earlier);
    expect(logOf(firstId).work).toMatchObject({ id: firstId, kind: 'update', outcome: 'good' });
    // A manager that stops forgets the outcome it held; here a save of it does that, and the disk is put back.
    takeCut();
    await markSeen(firstId);
    putBack();
    expect(stored().lastWork.id).toBe(earlier);

    await cutSecondRun(inUp, firstId);
    expect(logFiles()).toEqual([]);
    await expectSettled();
  }, LONG);

  it('only the save of the update itself was refused, and its outcome stands: the second run is unsure', async () => {
    await behindBot();
    const refused = refuseRegistry(b1 => !!b1.lastUpdate);
    expect(await update()).toMatchObject({ success: true });
    await online();
    expect(refused.hits).toBe(1);
    onWrite = null;
    const firstId = stored().lane.id;
    expect(stored().lastWork).toMatchObject({ id: firstId, outcome: 'good' });

    await cutSecondRun(inUp, firstId);
    expect(logFiles()).toEqual([]);
    await expectSettled();
  }, LONG);

  it('the same with a first run that failed: its file is not written over', async () => {
    await behindBot();
    fake.buildFail = () => 'error TS2322';
    const refused = refuseRegistry(b1 => !!b1.lastUpdate);
    expect(await update()).toMatchObject({ success: false });
    expect(refused.hits).toBe(1);
    onWrite = null;
    fake.buildFail = null;
    const { failedWork, lane } = stored();
    expect(failedWork).toMatchObject({ id: lane.id, kind: 'update' });
    const file = fs.readFileSync(logFile(lane.id), 'utf-8');
    expect(file).toContain('error TS2322');

    await cutSecondRun(inBuild, lane.id);
    expect(stored().failedWork).toEqual(failedWork);
    expect(logFiles()).toEqual([`${lane.id}.json`]);
    expect(fs.readFileSync(logFile(lane.id), 'utf-8')).toBe(file);
    await expectSettled();
  }, LONG);
});

describe('M10-8 43. a cut between the log file and the registry', () => {
  const badBuild = async () => { await runningBot(false); fake.buildFail = () => 'error TS2322'; };
  const badBackup = async () => { await runningBot(true); dumpFails = 'pg_dump: error: connection lost'; };
  const mark = () => (notes().b1 ? { ...notes().b1, id: notes().b1.work } : stored().backupRunning);

  it.each<[string, string, () => Promise<unknown>, () => Promise<unknown>, string, RegExp]>([
    ['a good stop', 'stop', () => runningBot(false), stop, 'good', /^B1 was stopped\.$/],
    ['a failed build', 'build', badBuild, build, 'bad', /^B1 could not be built: .*error TS2322/s],
    ['a good backup', 'backup', () => runningBot(true), backup, 'good', /^The backup of B1 is made: \S+\.dump$/],
    ['a failed backup', 'backup', badBackup, backup, 'bad', /^The backup of B1 failed: pg_dump exited with code 1: pg_dump: error: connection lost$/],
  ])('%s: its real outcome with its lines', async (_name, kind, before, run, outcome, text) => {
    await before();
    await cutAt(beforeOutcome, run);
    const { id } = mark();
    const kept = logOf(id);
    expect(kept.work).toMatchObject({ id, kind, outcome, text: expect.stringMatching(text), seen: false, log: true });
    expect(stored().lastWork.id).not.toBe(id);

    vi.mocked(console.warn).mockClear();
    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(stored().lastWork).toEqual(kept.work);
    expect(vi.mocked(console.warn).mock.calls.join('\n')).not.toContain("can't be confirmed");
    expect(wrote).toEqual(kind === 'backup' ? ['instances.json'] : NOTE_AND_OUTCOME);
    expect(stored()).not.toHaveProperty('backupRunning');
    // A backup has no log of its own, so its failure has no lines to keep.
    expect(stored().failedWork).toEqual(kind === 'build' ? { id, kind, endedAt: kept.work.endedAt } : undefined);
    if (kind !== 'backup') expect(notes().b1).not.toHaveProperty('work');
    expect(logFiles()).toEqual([`${id}.json`]);
    expect(await readLog()).toEqual({ success: true, ...kept });
    await expectSettled();
  }, LONG);

  const damaged = {
    'is not JSON': () => '{',
    'has a work without a text': (id: string) => JSON.stringify({ work: { id }, lines: [] }),
    'has a work with an outcome of no kind': (id: string) => JSON.stringify({ work: { ...logOf(id).work, outcome: 'fine' }, lines: [] }),
  };
  it.each<[string, () => Promise<unknown>, () => Promise<unknown>, keyof typeof damaged]>([
    ['start', stoppedBot, start, 'is not JSON'],
    ['build', badBuild, build, 'is not JSON'],
    ['backup', () => runningBot(true), backup, 'is not JSON'],
    ['start', stoppedBot, start, 'has a work without a text'],
    ['backup', () => runningBot(true), backup, 'has a work with an outcome of no kind'],
  ])('a %s whose file does not read (%4$s)', async (kind, before, run, how) => {
    await before();
    await cutAt(beforeOutcome, run);
    const { id, startedAt } = mark();
    fs.writeFileSync(logFile(id), damaged[how](id));

    await boot();
    const { lastWork } = stored();
    expectOutcome(lastWork, { id, kind, outcome: 'unsure', text: unreadText(kind), startedAt, log: true });
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(stored()).not.toHaveProperty('failedWork');
    if (kind !== 'backup') expect(notes().b1).not.toHaveProperty('work');
    expect(await readLog()).toEqual({ success: true, work: lastWork, lines: null, why: 'The lines of this work could not be read (its file is damaged).' });
    await expectSettled();
  }, LONG);
});

describe("M10-8 44. a cut between the save of an update's end and its log file", () => {
  const good = () => {};
  const unsure = () => {
    fake.extra = (_cmd, args) => (args.some(a => a.includes('.State.Restarting')) ? { code: 0, out: 'false true 3 2026-12-31T10:00:00.5Z', err: '' } : undefined);
  };
  const bad = () => { fake.buildFail = () => 'error TS2322'; };

  async function expectOutcomeOfUpdate(outcome: string): Promise<void> {
    const note = notes().b1;
    const { lastUpdate } = stored();
    expect(lastUpdate.id).toBe(note.lane ?? note.work);
    expect(lastUpdate.unsure).toBe(outcome === 'unsure' ? true : undefined);
    expect(logFiles()).not.toContain(`${note.work}.json`);

    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectOutcome(stored().lastWork, { id: note.work, kind: 'update', by: 'schedule', outcome, text: lastUpdate.text, startedAt: note.startedAt, endedAt: lastUpdate.finishedAt });
    expect(wrote).toEqual(NOTE_AND_OUTCOME);
    expect(stored().lastUpdate).toEqual(lastUpdate);
    expect(stored()).not.toHaveProperty('failedWork');
    expectNoteSettled(note);
    await expectSettled();
  }

  it.each<[string, () => void]>([['good', good], ['unsure', unsure], ['bad', bad]])('the first run, %s', async (outcome, how) => {
    await behindBot();
    how();
    await cutAt(beforeLogFile, update);
    expect(notes().b1).not.toHaveProperty('lane');
    await expectOutcomeOfUpdate(outcome);
  }, LONG);

  it.each<[string, () => void]>([['good', good], ['unsure', unsure], ['bad', bad]])('a run after a cut, %s', async (outcome, how) => {
    await behindBot();
    await cutAt(inBuild, update);
    how();
    await cutAt(beforeLogFile, async () => { await boot(); await idle(); });
    expect(notes().b1.lane).not.toBe(notes().b1.work);
    await expectOutcomeOfUpdate(outcome);
  }, LONG);
});

describe('M10-8 45. a cut between the registry and the note, the outcome marked seen before the start', () => {
  it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
    ['stop', () => runningBot(false), stop],
    ['build', behindBot, build],
  ])('%s: still seen, still the real outcome', async (kind, before, run) => {
    await before();
    await cutAt(beforeNoteGoes, run);
    const note = notes().b1;
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ id: note.work, kind, outcome: 'good', seen: false });
    await markSeen(note.work);

    const wrote = await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(stored().lastWork).toEqual({ ...lastWork, seen: true });
    expect(wrote).toEqual(['active-ops.json']);
    expectNoteSettled(note);
    expect(logFiles()).toEqual([`${note.work}.json`]);
    await expectSettled();
  }, LONG);
});
