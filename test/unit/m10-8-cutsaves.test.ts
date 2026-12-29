import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8, cut work at the manager's start: what a refused write, a second mark, notes or a registry that do not read and
// a second start of the manager leave of the outcome.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-cutsaves-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    held: null as Promise<void> | null, pgDump: null as null | (() => any),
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
  getDeploymentMode: async () => { await h.held; return h.mode; },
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
import * as dockerClient from '../../src/docker/dockerClient';
import { forgetReport } from '../../src/instance/botReport';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { resetMaintenanceState } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, writeBot, runningBot, online, makeOrigin, quiet } = bench;

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const logFolder = path.join(h.dir, 'work-logs', 'b1');
const LONG = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const NOT_SAVED = ' (this result is not saved, and a restart of the manager drops it)';
const NOT_KEPT = 'The lines of this work were not kept.';
const cutText = (kind: string) => `The ${kind} of B1 was cut off: can't confirm how it ended.`;

const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const noteText = () => fs.readFileSync(noteFile, 'utf-8');
const notes = (): any => (fs.existsSync(noteFile) ? JSON.parse(noteText()) : {});
const logFiles = (): string[] => (fs.existsSync(logFolder) ? fs.readdirSync(logFolder).sort() : []);
/** Everything the outcome of a bot is made of. */
const told = () => { const { lastWork, failedWork, ranBeside, backupRunning } = stored(); return { lastWork, failedWork, ranBeside, backupRunning }; };
const noTmp = () => expect(fs.readdirSync(h.dir).filter(f => f.includes('.tmp'))).toEqual([]);

interface Mark { id: string; startedAt: string }
/** A cut work: its id and start time are the mark's, and it has neither steps nor lines. */
function expectCut(work: any, kind: string, mark: Mark, { seen = false, suffix = '' } = {}): void {
  expect(work).toEqual({
    id: mark.id, kind, by: 'person', outcome: 'unsure', text: `${cutText(kind)}${suffix}`,
    startedAt: mark.startedAt, endedAt: expect.stringMatching(ISO), seen, steps: [], log: false,
  });
  expect(Date.parse(work.endedAt)).toBeGreaterThanOrEqual(Date.parse(work.startedAt));
}
/** The note a settled operation leaves: cutOp still needs it. */
function expectSettledNote(op: string, startedAt: string): void {
  expect(notes().b1).toMatchObject({ op, startedAt });
  expect(notes().b1).not.toHaveProperty('work');
}

// ─── Refused writes ───

/** Refuses the writes that match; `before` is the registry as it stood at the first refusal. */
function refuseWrites(match: (file: string, data: any) => boolean, atRefusal: () => void = () => {}): { hits: number; before: string; lift: () => void } {
  const write = storeFile.writeFileAtomic;
  const refused = { hits: 0, before: '', lift: () => {} };
  const spy = vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    if (match(String(file), JSON.parse(String(data)))) {
      if (refused.hits++ === 0) refused.before = registryText();
      atRefusal();
      throw new Error('ENOSPC');
    }
    return write(file, data, ...rest);
  });
  refused.lift = () => { spy.mockRestore(); };
  return refused;
}
const registryWhere = (match: (b1: any) => boolean) => (file: string, data: any) => file.endsWith('instances.json') && match(data.instances.b1);
const newOutcome = () => { const before = stored().lastWork?.id; return registryWhere(b1 => !!b1?.lastWork && b1.lastWork.id !== before); };
const noteWrite = (file: string) => file.endsWith('active-ops.json');

// ─── The cut, and the manager's start over it ───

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
    // The memory of a manager that ends drops its wait; what this writes is replaced by the copy.
    containerManager.endOnlineWait('b1', 'cut');
    for (const name of ON_DISK) {
      fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
      if (fs.existsSync(path.join(dir, name))) fs.cpSync(path.join(dir, name), path.join(h.dir, name), { recursive: true });
    }
    Object.assign(fake, docker);
  };
}

/** The manager's start: what index.ts runs, in its order. */
async function boot(): Promise<void> {
  forgetReport('b1');
  resetMaintenanceState();
  containerManager.loadOpRecords();
  containerManager.resetTransientStatuses();
  await containerManager.syncContainerStates();
  sourceManager.removeLeftGitLocks();
  containerManager.resumeLanes();
  containerManager.settleCutWork();
}

/** The memory of a manager that ends drops the outcome it holds: here a save that is taken back from the disk does that. */
async function forgetHeld(): Promise<void> {
  const { lastWork } = (await list()).bots[0];
  expect(lastWork.text.endsWith(NOT_SAVED)).toBe(true);
  const back = copyNow();
  expect(await markSeen(lastWork.id)).toMatchObject({ status: 200, body: { success: true, seen: true } });
  back();
  expect((await list()).bots[0].lastWork?.text ?? '').not.toContain(NOT_SAVED);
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
/** A backup that runs until the call `end` lets it. */
async function runningBackup(): Promise<{ mark: Mark; end: () => Promise<any> }> {
  holdDump = true;
  endDump = null;
  const running = fleetBackup.backupNow('b1');
  await vi.waitFor(() => expect(endDump).not.toBeNull(), { timeout: 15_000, interval: 5 });
  const { id, startedAt } = stored().backupRunning;
  return { mark: { id, startedAt }, end: () => { holdDump = false; endDump!(); return running; } };
}
/** A start that has written its note and runs until the call `end` lets it. */
function runningStart(): { mark: Mark; end: () => Promise<any> } {
  let release: () => void = () => {};
  h.held = new Promise<void>(r => { release = r; });
  const running = containerManager.startBot('b1');
  const { work, startedAt } = notes().b1;
  expect(work).toMatch(UUID);
  return { mark: { id: work, startedAt }, end: () => { h.held = null; release(); return running; } };
}

// ─── The routes ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'put', route: string, { id = 'b1', body = {}, query = {} }: { id?: string; body?: unknown; query?: unknown } = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack.at(-1).handle({ params: { id }, query, body }, res);
  return { status: res.statusCode, body: res.body };
}
const list = async () => (await call('get', '/')).body;
const markSeen = (id: string) => call('put', '/:id/last-work/seen', { body: { id } });
const workLog = (which: 'last' | 'failed') => call('get', '/:id/work-log', { query: { which } });

beforeAll(() => { makeOrigin(); }, LONG);
beforeEach(() => {
  bench.reset();
  resetMigrate();
  resetHolder();
  for (const left of ['active-ops.json', 'backups', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  forgetReport('b1');
  h.held = null;
  holdDump = false;
  endDump = null;
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterEach(async () => {
  quiet();
  await vi.waitFor(() => expect(stored()?.ownerMessage?.sent).not.toBe(false), { timeout: 15_000, interval: 5 });
  vi.restoreAllMocks();
  logCollectors.remove('b1');
  fs.rmSync(COPY, { recursive: true, force: true });
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

const start = () => containerManager.startBot('b1');
const stop = () => containerManager.stopBot('b1');
const backup = () => fleetBackup.backupNow('b1');

/** b1 runs, and a newer build waits to be applied, so that a start has something to do. */
async function pendingBot(database = false): Promise<void> {
  await runningBot(database);
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  expect(stored()).toMatchObject({ status: 'running', pendingApply: true });
}

/** The manager stops while the work runs, before its first effect; the disk is the one it left. */
async function cutWork(kind: string): Promise<Mark> {
  if (kind === 'backup') {
    const running = await runningBackup();
    const back = copyNow();
    expect(await running.end()).toMatchObject({ success: true });
    back();
    expect(stored().backupRunning.id).toBe(running.mark.id);
    return running.mark;
  }
  const running = kind === 'stop' ? stop() : start();
  const { op, work, startedAt } = notes().b1;
  const back = copyNow();
  expect(await running).toMatchObject({ success: true });
  back();
  expect(op).toBe(kind);
  expect(notes().b1.work).toBe(work);
  return { id: work, startedAt };
}

/** A start and a backup of one bot, both cut. */
async function cutBoth(): Promise<{ start: Mark; backup: Mark }> {
  const dump = await runningBackup();
  const starting = runningStart();
  const back = copyNow();
  await Promise.all([dump.end(), starting.end()]);
  back();
  return { start: starting.mark, backup: dump.mark };
}

const consoleText = () => (['log', 'warn', 'error'] as const).flatMap(k => vi.mocked(console[k]).mock.calls.map(c => c.map(String).join(' '))).join('\n');

describe('M10-8 34. an outcome held in memory, after a start of the manager', () => {
  /** A good backup whose end was not saved; writes work again after it. */
  async function heldBackup(): Promise<{ id: string; text: string }> {
    const refused = refuseWrites(newOutcome());
    const answer: any = await backup();
    refused.lift();
    expect(refused.hits).toBe(1);
    const { lastWork } = (await list()).bots[0];
    expect(stored().backupRunning.id).toBe(lastWork.id);
    return { id: lastWork.id, text: `The backup of B1 is made: ${answer.file}` };
  }

  it("a start that saved after it: still the start's outcome", async () => {
    await pendingBot(true);
    await heldBackup();
    expect(await start()).toMatchObject({ success: true });
    await online();
    const before = told();
    expect(before.lastWork).toMatchObject({ kind: 'start', outcome: 'good', text: 'The waiting change was applied to B1. It is online.' });
    for (let i = 0; i < 2; i++) {
      await boot();
      expect(told()).toEqual(before);
      expect(stored()).not.toHaveProperty('backupRunning');
      expect((await list()).bots[0]).toMatchObject({ lastWork: before.lastWork, backupRunning: null });
    }
  }, LONG);

  it("marked seen: the backup's outcome, seen", async () => {
    await runningBot(true);
    const { id, text } = await heldBackup();
    expect(await markSeen(id)).toMatchObject({ body: { success: true, seen: true } });
    const before = told();
    for (let i = 0; i < 2; i++) {
      await boot();
      expect(told()).toEqual(before);
      expect(stored().lastWork).toMatchObject({ id, kind: 'backup', outcome: 'good', text, seen: true });
      expect(stored()).not.toHaveProperty('backupRunning');
    }
  }, LONG);

  it.each([1, 0])('neither, and the manager starts: the outcome is read from its file, not lost (refused again at the first of the starts: %s)', async (again) => {
    await runningBot(true);
    const { id, text } = await heldBackup();
    await forgetHeld();
    if (again) {
      const refused = refuseWrites(newOutcome());
      await boot();
      refused.lift();
      expect(refused.hits).toBe(1);
      expect(registryText()).toBe(refused.before);
      expect(logFiles()).toContain(`${id}.json`);
      expect((await list()).bots[0].lastWork).toMatchObject({ id, outcome: 'good', text: `${text}${NOT_SAVED}` });
      await forgetHeld();
    }
    await boot();
    expect(stored().lastWork).toMatchObject({ id, kind: 'backup', outcome: 'good', text, seen: false, log: true });
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(logFiles()).toEqual([`${id}.json`]);
  }, LONG);
});

describe('M10-8 36. the note of a work that ended, after a start of the manager', () => {
  const refusals: Array<[string, (data: any) => boolean]> = [
    ['refused at the begin, and its removal at the end', () => true],
    ['written, and its removal refused at the end', data => !data.b1],
  ];
  /** A start of a stopped bot that went well while the notes' writes that match are refused. */
  async function startWithNote(match: (data: any) => boolean): Promise<string> {
    await runningBot(true);
    expect(await stop()).toMatchObject({ success: true });
    const refused = refuseWrites((file, data) => noteWrite(file) && match(data));
    expect(await start()).toMatchObject({ success: true });
    refused.lift();
    await online();
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
    expect(notes().b1?.work).toBe(refused.hits === 1 ? lastWork.id : undefined);
    return lastWork.id;
  }

  it.each(refusals)('the note %s: no second outcome', async (_name, match) => {
    const id = await startWithNote(match);
    expect(await markSeen(id)).toMatchObject({ body: { seen: true } });
    const before = told();
    const files = logFiles();
    for (let i = 0; i < 2; i++) {
      await boot();
      expect(told()).toEqual(before);
      expect(logFiles()).toEqual(files);
      expect(notes().b1 ?? {}).not.toHaveProperty('work');
    }
  }, LONG);

  it.each(refusals)("the note %s, then a backup that saves: the backup's outcome stands", async (_name, match) => {
    const id = await startWithNote(match);
    const answer: any = await backup();
    const before = told();
    expect(before.lastWork).toMatchObject({ kind: 'backup', outcome: 'good', text: `The backup of B1 is made: ${answer.file}` });
    expect(before.lastWork.id).not.toBe(id);
    for (let i = 0; i < 2; i++) {
      await boot();
      expect(told()).toEqual(before);
      expect(notes().b1 ?? {}).not.toHaveProperty('work');
    }
  }, LONG);
});

describe('M10-8 36. the note of a stop that found nothing to stop', () => {
  it('written, and its removal refused: the outcome before it stands after a start of the manager', async () => {
    writeBot(false);
    fake.buildFail = () => 'error TS2322';
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false });
    fake.buildFail = null;
    const before = told();
    expect(before.lastWork).toMatchObject({ kind: 'build', outcome: 'bad', seen: false });
    const refused = refuseWrites((file, data) => noteWrite(file) && !data.b1);
    expect(await stop()).toEqual({ success: false, error: 'Bot is not running' });
    refused.lift();
    expect(refused.hits).toBe(1);
    const { startedAt } = notes().b1;
    for (let i = 0; i < 2; i++) {
      await boot();
      expect(told()).toEqual(before);
      expect((await list()).bots[0]).toMatchObject({ lastWork: before.lastWork, cutOp: { op: 'stop', startedAt } });
    }
  }, LONG);

  it('docker did not say whether the bot runs, and neither the end nor the removal is saved: the outcome is read from its file', async () => {
    await runningBot(false);
    expect(await stop()).toMatchObject({ success: true });
    const outcome = newOutcome();
    const refused = refuseWrites((file, data) => outcome(file, data) || (noteWrite(file) && !data.b1));
    const silent = vi.spyOn(dockerClient, 'listBotContainersAsync').mockResolvedValue(null);
    const answer: any = await stop();
    silent.mockRestore();
    refused.lift();
    expect(answer).toMatchObject({ success: false });
    expect(refused.hits).toBe(2);
    await forgetHeld();
    await boot();
    expect(stored().lastWork).toMatchObject({ kind: 'stop', outcome: 'bad', text: `B1 could not be stopped: ${answer.error}`, log: true });
  }, LONG);
});

describe('M10-8 46. the second start of the manager after a cut', () => {
  it.each(['start', 'stop', 'backup'])('a cut %s: nothing changes, also when it was marked seen', async (kind) => {
    await pendingBot(true);
    const mark = await cutWork(kind);
    await boot();
    expectCut(stored().lastWork, kind, mark);
    expect(stored()).not.toHaveProperty('backupRunning');
    if (kind !== 'backup') expectSettledNote(kind, mark.startedAt);
    let before = { registry: registryText(), notes: noteText() };
    await boot();
    expect({ registry: registryText(), notes: noteText() }).toEqual(before);

    expect(await markSeen(mark.id)).toMatchObject({ body: { seen: true } });
    before = { registry: registryText(), notes: noteText() };
    await boot();
    expect({ registry: registryText(), notes: noteText() }).toEqual(before);
    expectCut(stored().lastWork, kind, mark, { seen: true });
  }, LONG);

  it.each(['start', 'stop', 'backup'])("a cut %s, marked seen, and a backup made after it: the backup's outcome stands", async (kind) => {
    await pendingBot(true);
    const mark = await cutWork(kind);
    await boot();
    expectCut(stored().lastWork, kind, mark);
    expect(await markSeen(mark.id)).toMatchObject({ body: { seen: true } });
    const answer: any = await backup();
    const before = told();
    expect(before.lastWork).toMatchObject({ kind: 'backup', outcome: 'good', text: `The backup of B1 is made: ${answer.file}`, seen: false });
    if (kind !== 'backup') expectSettledNote(kind, mark.startedAt);
    await boot();
    expect(told()).toEqual(before);
  }, LONG);
});

describe('M10-8 47. the save of a cut work is refused at the start of the manager', () => {
  /** The first start, which cannot save; the disk stays byte for byte and the list serves the outcome. */
  async function refusedStart(kind: string): Promise<Mark> {
    await pendingBot(true);
    const mark = await cutWork(kind);
    const notesBefore = fs.existsSync(noteFile) ? noteText() : null;
    const before = { last: stored().lastWork, files: logFiles() };
    expect(before.files).toEqual([`${before.last.id}.json`]);
    const refused = refuseWrites(newOutcome());
    await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    expect(stored().lastWork).toEqual(before.last);
    expect(fs.existsSync(noteFile) ? noteText() : null).toBe(notesBefore);
    expect(logFiles()).toEqual(before.files);
    noTmp();
    const [bot] = (await list()).bots;
    expectCut(bot.lastWork, kind, mark, { suffix: NOT_SAVED });
    expect(bot).toMatchObject({ backupRunning: null, activeOp: null, cutOp: kind === 'backup' ? null : { op: kind, startedAt: mark.startedAt } });
    expect(vi.mocked(console.error).mock.calls.map(c => c.map(String).join(' ')).filter(l => /^\[\w+\].*b1.*ENOSPC/.test(l))).toHaveLength(1);
    return mark;
  }

  it.each(['start', 'stop', 'backup'])('a cut %s, then a start where the save works: it is stored once', async (kind) => {
    const mark = await refusedStart(kind);
    await forgetHeld();
    await boot();
    expectCut(stored().lastWork, kind, mark);
    expect((await list()).bots[0].lastWork).toEqual(stored().lastWork);
    expect(stored()).not.toHaveProperty('backupRunning');
    if (kind !== 'backup') expectSettledNote(kind, mark.startedAt);
    const before = registryText();
    await boot();
    expect(registryText()).toBe(before);
  }, LONG);

  it.each(['start', 'stop', 'backup'])("a cut %s, then a backup that saves, then a start where the save works: the backup's outcome stands", async (kind) => {
    const mark = await refusedStart(kind);
    const answer: any = await backup();
    const before = told();
    expect(before.lastWork).toMatchObject({ kind: 'backup', outcome: 'good', text: `The backup of B1 is made: ${answer.file}` });
    expect(before.lastWork.id).not.toBe(mark.id);
    await boot();
    expect(told()).toEqual(before);
    expect((await list()).bots[0].lastWork).toEqual(before.lastWork);
    if (kind !== 'backup') expectSettledNote(kind, mark.startedAt);
  }, LONG);

  it.each(['start', 'backup'])('a cut %s, then it is marked seen, then a start where the save works: still seen', async (kind) => {
    const mark = await refusedStart(kind);
    expect(await markSeen(mark.id)).toMatchObject({ status: 200, body: { success: true, seen: true } });
    const before = told();
    expectCut(before.lastWork, kind, mark, { seen: true });
    await boot();
    expect(told()).toEqual(before);
    if (kind === 'start') expectSettledNote(kind, mark.startedAt);
  }, LONG);

  /** The later work is the one told; nothing of the two is left to settle. */
  async function expectLaterTold(kind: string, later: Mark, end: string, text: string): Promise<void> {
    await boot();
    const { lastWork } = stored();
    if (end === 'cut') expectCut(lastWork, kind, later);
    else expect(lastWork).toMatchObject({ id: later.id, kind, outcome: 'good', text, log: true });
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(notes().b1 ?? {}).not.toHaveProperty('work');
    expect(logFiles()).toEqual(end === 'cut' ? [] : [`${later.id}.json`]);
    const before = registryText();
    await boot();
    expect(registryText()).toBe(before);
  }

  it.each([
    ['cut', 'as it is'], ['cut', 'dismissed'], ['ended, its save refused', 'as it is'], ['ended, its save refused', 'dismissed'],
  ])("a cut start, then a backup that is %s (the note of the start %s): the backup's outcome stands", async (end, note) => {
    await refusedStart('start');
    if (note === 'dismissed') expect(containerManager.dismissCutOp('b1')).toEqual({ success: true, dismissed: true });
    const refused = refuseWrites(newOutcome());
    const dump = await runningBackup();
    const back = copyNow();
    const answer = await dump.end();
    refused.lift();
    if (end === 'cut') back();
    expect(stored().backupRunning.id).toBe(dump.mark.id);
    await forgetHeld();
    await expectLaterTold('backup', dump.mark, end, `The backup of B1 is made: ${answer.file}`);
  }, LONG);

  it.each(['cut', 'ended, its save refused'])("a cut backup, then a start that is %s: the start's outcome stands", async (end) => {
    await refusedStart('backup');
    const outcome = newOutcome();
    const refused = refuseWrites((file, data) => outcome(file, data) || (noteWrite(file) && !data.b1));
    const starting = runningStart();
    const back = copyNow();
    expect(await starting.end()).toMatchObject({ success: true });
    await online();
    refused.lift();
    if (end === 'cut') back();
    expect(notes().b1.work).toBe(starting.mark.id);
    await forgetHeld();
    await expectLaterTold('start', starting.mark, end, 'The waiting change was applied to B1. It is online.');
  }, LONG);

  it('a cut start, then a start and a backup that one stop cut: the later start stands', async () => {
    await refusedStart('start');
    const marks = await cutBoth();
    await expectLaterTold('start', marks.start, 'cut', '');
  }, LONG);

  it('a cut backup, then a start and a backup that one stop cut: the start stands', async () => {
    await refusedStart('backup');
    const marks = await cutBoth();
    await expectLaterTold('start', marks.start, 'cut', '');
  }, LONG);

  it('the save works and the write of the notes after it is refused: the outcome stands, and the next start only clears the note', async () => {
    await pendingBot(false);
    const mark = await cutWork('start');
    const notesBefore = noteText();
    const refused = refuseWrites(noteWrite);
    await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expectCut(stored().lastWork, 'start', mark);
    expect(noteText()).toBe(notesBefore);
    noTmp();
    expect(await markSeen(mark.id)).toMatchObject({ body: { seen: true } });
    const before = told();
    await boot();
    expect(told()).toEqual(before);
    expectSettledNote('start', mark.startedAt);
  }, LONG);
});

describe('M10-8 47. an operation without an outcome between a cut and the start of the manager that can save it', () => {
  const stateOrder = () => containerManager.withExternalBotOp('b1', 'maintenance', async () => {});
  const nothingToStop = async () => { expect(await stop()).toEqual({ success: false, error: 'Bot is not running' }); };
  const dismiss = async () => { expect(containerManager.dismissCutOp('b1')).toEqual({ success: true, dismissed: true }); };
  const between: Array<[string, () => Promise<unknown>]> = [
    ['a Stop on the stopped bot', nothingToStop],
    ['a state order', stateOrder],
    ['the note dismissed', dismiss],
    ['the note dismissed, a state order and two Stops', async () => { await dismiss(); await stateOrder(); await nothingToStop(); await nothingToStop(); }],
  ];
  /** A start of the stopped bot, cut before its first effect. */
  async function cutStart(): Promise<Mark> {
    await runningBot(true);
    expect(await stop()).toMatchObject({ success: true });
    return cutWork('start');
  }

  it.each(between)('the save refused at the first start, then %s: the next start stores the cut start', async (_name, run) => {
    const mark = await cutStart();
    const refused = refuseWrites(newOutcome());
    await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    await run();
    const [bot] = (await list()).bots;
    expect(bot.cutOp).toBeNull();
    expectCut(bot.lastWork, 'start', mark, { suffix: NOT_SAVED });
    await forgetHeld();
    await boot();
    expectCut(stored().lastWork, 'start', mark);
    expect(notes()).toEqual({});
    expect((await list()).bots[0].cutOp).toBeNull();
    const before = registryText();
    await boot();
    expect(registryText()).toBe(before);
  }, LONG);

  it.each(between)('the registry did not read at the first start, then %s: the next start stores the cut start', async (_name, run) => {
    const mark = await cutStart();
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    await boot();
    fs.writeFileSync(registryFile, good);
    await run();
    await boot();
    expectCut(stored().lastWork, 'start', mark);
    expect(notes()).toEqual({});
  }, LONG);

  it('the state order is cut as well: cutOp names it, and the start gets its outcome', async () => {
    const mark = await cutStart();
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    await boot();
    fs.writeFileSync(registryFile, good);
    let back = () => {};
    let startedAt = '';
    await containerManager.withExternalBotOp('b1', 'maintenance', async () => { startedAt = notes().b1.startedAt; back = copyNow(); });
    back();
    await boot();
    expectCut(stored().lastWork, 'start', mark);
    expect(notes()).toEqual({ b1: { op: 'maintenance', startedAt } });
    expect((await list()).bots[0].cutOp).toEqual({ op: 'maintenance', startedAt });
  }, LONG);

  it('a work that saves its end comes after it: the notes name the cut start no more', async () => {
    await cutStart();
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    await boot();
    fs.writeFileSync(registryFile, good);
    await stateOrder();
    expect(await start()).toMatchObject({ success: true });
    await online();
    const before = told();
    expect(before.lastWork).toMatchObject({ kind: 'start', outcome: 'good', text: 'B1 was started. It is online.' });
    expect(notes()).toEqual({});
    await boot();
    expect(told()).toEqual(before);
  }, LONG);

  it('a dismissal that cannot be written leaves the note as it was', async () => {
    const mark = await cutStart();
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    await boot();
    fs.writeFileSync(registryFile, good);
    const before = noteText();
    const refused = refuseWrites(noteWrite);
    expect(containerManager.dismissCutOp('b1')).toMatchObject({ success: false });
    refused.lift();
    expect(noteText()).toBe(before);
    expect(containerManager.cutOpOf('b1')).toEqual({ op: 'start', startedAt: mark.startedAt });
  }, LONG);
});

describe('M10-8 48. notes that name no work, and what cutOp serves', () => {
  const at = '2026-12-01T00:00:00.000Z';
  const X = '11111111-1111-4111-8111-111111111111';

  it.each<[string, string, unknown]>([
    ['a note without a work', JSON.stringify({ b1: { op: 'delete', startedAt: at } }, null, 2), { op: 'delete', startedAt: at }],
    ['notes that cannot be read', '{', { unknown: true }],
    ['a note of the bot that cannot be read', JSON.stringify({ b1: 5 }, null, 2), { unknown: true }],
  ])('%s: no outcome, and nothing is written', async (_name, text, cutOp) => {
    await runningBot(false);
    fs.writeFileSync(noteFile, text);
    const before = registryText();
    await boot();
    expect(registryText()).toBe(before);
    expect(noteText()).toBe(text);
    const [bot] = (await list()).bots;
    expect(bot.cutOp).toEqual(cutOp);
    expect(bot.lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
  }, LONG);

  it('a note with every field of a work: cutOp has the operation and its start time alone, before and after it is settled', async () => {
    await runningBot(false);
    fs.writeFileSync(noteFile, JSON.stringify({ b1: { op: 'update', startedAt: at, work: X, by: 'schedule', after: stored().lastWork.id, lane: 'l1' } }, null, 2));
    containerManager.loadOpRecords();
    expect((await list()).bots[0].cutOp).toEqual({ op: 'update', startedAt: at });
    for (let i = 0; i < 2; i++) {
      await boot();
      expect((await list()).bots[0].cutOp).toEqual({ op: 'update', startedAt: at });
    }
    expect(stored().lastWork).toMatchObject({ id: X, kind: 'update', by: 'schedule', outcome: 'unsure', text: cutText('update'), startedAt: at });
    expectSettledNote('update', at);
  }, LONG);

  it.each(['note', 'backupRunning'])('a %s whose id leads out of the log folder of the bot: the file there is not read', async (mark) => {
    await runningBot(true);
    const id = '../b2/x';
    const decoy = path.join(h.dir, 'work-logs', 'b2', 'x.json');
    const work = { id, kind: 'start', by: 'person', outcome: 'good', text: 'Decoy.', startedAt: at, endedAt: at, seen: false, steps: [], log: true };
    const text = JSON.stringify({ work, lines: [] });
    fs.mkdirSync(path.dirname(decoy), { recursive: true });
    fs.writeFileSync(decoy, text);
    const after = stored().lastWork.id;
    if (mark === 'note') {
      fs.writeFileSync(noteFile, JSON.stringify({ b1: { op: 'start', startedAt: at, work: id, by: 'person', after } }));
    } else {
      const registry = JSON.parse(registryText());
      registry.instances.b1.backupRunning = { id, startedAt: at, after };
      fs.writeFileSync(registryFile, JSON.stringify(registry));
    }
    await boot();
    expectCut(stored().lastWork, mark === 'note' ? 'start' : 'backup', { id, startedAt: at });
    expect(await workLog('last')).toMatchObject({ body: { lines: null } });
    expect(fs.readFileSync(decoy, 'utf-8')).toBe(text);
  }, LONG);

  it('a note of a bot that is gone: it loses its work, and there is no outcome', async () => {
    await runningBot(false);
    fs.writeFileSync(noteFile, JSON.stringify({ gone: { op: 'start', startedAt: at, work: X, by: 'person' } }, null, 2));
    const before = registryText();
    await boot();
    expect(registryText()).toBe(before);
    expect((await list()).goneWork).toEqual([]);
    expect(fs.existsSync(path.join(h.dir, 'work-logs', 'gone'))).toBe(false);
    expect(notes().gone).toMatchObject({ op: 'start', startedAt: at });
    expect(notes().gone).not.toHaveProperty('work');
  }, LONG);

  it('the note of a cut work that a state order left, of a bot that is gone: it goes', async () => {
    await runningBot(false);
    fs.writeFileSync(noteFile, JSON.stringify({ gone: { owed: { op: 'start', startedAt: at, work: X, by: 'person' } } }, null, 2));
    const before = registryText();
    await boot();
    expect(registryText()).toBe(before);
    expect(notes()).toEqual({});
  }, LONG);
});

describe('M10-8 49. the registry does not read at the start after a cut', () => {
  it('nothing is written; repaired, the next start settles the start and the backup', async () => {
    await pendingBot(true);
    const marks = await cutBoth();
    const good = registryText();
    const notesBefore = noteText();
    const files = logFiles();
    fs.writeFileSync(registryFile, '{');
    await boot();
    expect(noteText()).toBe(notesBefore);
    expect(registryText()).toBe('{');
    expect(logFiles()).toEqual(files);
    fs.writeFileSync(registryFile, good);

    await boot();
    expectCut(stored().lastWork, 'start', marks.start);
    expect(stored()).not.toHaveProperty('backupRunning');
    expectSettledNote('start', marks.start.startedAt);
  }, LONG);

  it.each(['start', 'backup'])('repaired, and the outcome before the cut %s marked seen: the next start still settles it, from its file when it had ended', async (kind) => {
    await pendingBot(true);
    const mark = await cutWork(kind);
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    await boot();
    fs.writeFileSync(registryFile, good);
    const { lastWork } = stored();
    expect(await markSeen(lastWork.id)).toMatchObject({ status: 200, body: { success: true, seen: true } });
    expect(stored().lastWork).toEqual({ ...lastWork, seen: true });
    const back = copyNow();
    await boot();
    expectCut(stored().lastWork, kind, mark);
    expect(stored()).not.toHaveProperty('backupRunning');

    back();
    const work = { id: mark.id, kind, by: 'person', outcome: 'good', text: 'It ended well.', startedAt: mark.startedAt, endedAt: new Date().toISOString(), seen: false, steps: [], log: true };
    fs.writeFileSync(path.join(logFolder, `${mark.id}.json`), JSON.stringify({ work, lines: [] }));
    fs.writeFileSync(registryFile, '{');
    await boot();
    fs.writeFileSync(registryFile, good);
    expect(await markSeen(lastWork.id)).toMatchObject({ body: { success: true, seen: true } });
    expect(logFiles()).toEqual([`${lastWork.id}.json`, `${mark.id}.json`].sort());
    await boot();
    expect(stored().lastWork).toEqual(work);
  }, LONG);

  it('it stops reading while the manager settles: the note keeps its work', async () => {
    await pendingBot(false);
    const mark = await cutWork('start');
    const before = noteText();
    containerManager.loadOpRecords();
    const state = storeFile.storeFileState;
    let reads = 0;
    const spy = vi.spyOn(storeFile, 'storeFileState').mockImplementation(file => (String(file) === registryFile && reads++ > 0 ? { kind: 'broken', error: 'EIO' } : state(file)));
    containerManager.settleCutWork();
    spy.mockRestore();
    expect(reads).toBeGreaterThan(1);
    expect(noteText()).toBe(before);
    await boot();
    expectCut(stored().lastWork, 'start', mark);
  }, LONG);
});

describe('M10-8 50. the notes do not read at the start after a cut', () => {
  it("a stop that ends before they read again: the stop's outcome stands", async () => {
    await pendingBot(false);
    const mark = await cutWork('start');
    const good = noteText();
    const earlier = told();
    fs.writeFileSync(noteFile, '{');
    await boot();
    expect(told()).toEqual(earlier);
    expect(noteText()).toBe('{');
    expect(await stop()).toMatchObject({ success: true });
    const before = told();
    expect(before.lastWork).toMatchObject({ kind: 'stop', outcome: 'good', text: 'B1 was stopped.' });
    fs.writeFileSync(noteFile, good);

    for (let i = 0; i < 2; i++) {
      await boot();
      expect(told()).toEqual(before);
      expectSettledNote('start', mark.startedAt);
    }
  }, LONG);
});

describe('M10-8 51. a start and a backup of one bot', () => {
  /** Nothing of the two is left to settle, and a second start changes nothing. */
  async function expectSettled(winner: Mark, files: string[]): Promise<void> {
    expect(stored().lastWork.id).toBe(winner.id);
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(stored()).not.toHaveProperty('ranBeside');
    expect(notes().b1 ?? {}).not.toHaveProperty('work');
    expect(logFiles()).toEqual(files);
    const before = { registry: registryText(), notes: noteText() };
    await boot();
    expect({ registry: registryText(), notes: noteText() }).toEqual(before);
  }

  it("both cut: the start's text, and the backup's in the manager's log", async () => {
    await pendingBot(true);
    const marks = await cutBoth();
    vi.mocked(console.warn).mockClear();
    await boot();
    expectCut(stored().lastWork, 'start', marks.start);
    expect(consoleText()).toContain(cutText('backup'));
    await expectSettled(marks.start, []);
  }, LONG);

  it('the backup had ended and was saved, the start was cut: the start "was cut off"', async () => {
    await pendingBot(true);
    const dump = await runningBackup();
    const starting = runningStart();
    expect(await dump.end()).toMatchObject({ success: true });
    expect(stored()).toMatchObject({ lastWork: { id: dump.mark.id, outcome: 'good' }, ranBeside: [starting.mark.id] });
    const back = copyNow();
    await starting.end();
    back();
    await boot();
    expectCut(stored().lastWork, 'start', starting.mark);
    await expectSettled(starting.mark, []);
  }, LONG);

  it('the start had ended and was saved, the backup was cut: the backup "was cut off"', async () => {
    await pendingBot(true);
    const dump = await runningBackup();
    expect(await start()).toMatchObject({ success: true });
    await online();
    expect(stored()).toMatchObject({ lastWork: { kind: 'start', outcome: 'good' }, ranBeside: [dump.mark.id] });
    const back = copyNow();
    await dump.end();
    back();
    await boot();
    expectCut(stored().lastWork, 'backup', dump.mark);
    await expectSettled(dump.mark, []);
  }, LONG);

  /** Both ends are in their files alone: no save of an outcome worked, nor the removal of the note. */
  async function endedUnsaved(order: 'start first' | 'backup first'): Promise<{ start: Mark; backup: Mark; file: string }> {
    await pendingBot(true);
    const dump = await runningBackup();
    const starting = runningStart();
    const outcome = newOutcome();
    const refused = refuseWrites((file, data) => outcome(file, data) || (noteWrite(file) && !data.b1));
    const later = () => new Promise(r => setTimeout(r, 20));
    let answer: any;
    if (order === 'start first') {
      expect(await starting.end()).toMatchObject({ success: true });
      await online();
      await later();
      answer = await dump.end();
    } else {
      answer = await dump.end();
      await later();
      expect(await starting.end()).toMatchObject({ success: true });
      await online();
    }
    refused.lift();
    // The outcome of the start as it waits and as it ends, that of the backup, and the note.
    expect(refused.hits).toBe(4);
    await forgetHeld();
    expect(notes().b1.work).toBe(starting.mark.id);
    expect(stored().backupRunning.id).toBe(dump.mark.id);
    for (const { id } of [starting.mark, dump.mark]) expect(logFiles()).toContain(`${id}.json`);
    return { start: starting.mark, backup: dump.mark, file: answer.file };
  }

  it("both had ended and neither was saved, the backup last: the backup's outcome", async () => {
    const works = await endedUnsaved('start first');
    await boot();
    expect(stored().lastWork).toMatchObject({ id: works.backup.id, kind: 'backup', outcome: 'good', text: `The backup of B1 is made: ${works.file}`, log: true });
    await expectSettled(works.backup, [`${works.backup.id}.json`]);
  }, LONG);

  it("both had ended and neither was saved, the start last: the start's outcome", async () => {
    const works = await endedUnsaved('backup first');
    await boot();
    expect(stored().lastWork).toMatchObject({ id: works.start.id, kind: 'start', outcome: 'good', text: 'The waiting change was applied to B1. It is online.', log: true });
    await expectSettled(works.start, [`${works.start.id}.json`]);
  }, LONG);

  it('the start had ended and was not saved, the backup was cut: the backup "was cut off", since it ran until the manager stopped', async () => {
    const works = await endedUnsaved('start first');
    fs.rmSync(path.join(logFolder, `${works.backup.id}.json`));
    await boot();
    expectCut(stored().lastWork, 'backup', works.backup);
    expect(consoleText()).toContain('The waiting change was applied to B1.');
    await expectSettled(works.backup, []);
  }, LONG);

  it("the start had failed with lines and was not saved, the backup was cut: the start's failure still stands with its lines", async () => {
    await pendingBot(true);
    const marks = await cutBoth();
    const work = { id: marks.start.id, kind: 'start', by: 'person', outcome: 'bad', text: 'B1 could not be started: exit 1', startedAt: marks.start.startedAt, endedAt: new Date().toISOString(), seen: false, steps: [], log: true };
    const lines = ['[Start] ...', work.text].map(message => ({ message, type: 'error', timestamp: 1 }));
    fs.mkdirSync(logFolder, { recursive: true });
    fs.writeFileSync(path.join(logFolder, `${work.id}.json`), JSON.stringify({ work, lines }));
    await boot();
    expectCut(stored().lastWork, 'backup', marks.backup);
    expect(stored().failedWork).toEqual({ id: work.id, kind: 'start', endedAt: work.endedAt });
    expect(consoleText()).toContain(work.text);
    expect(await workLog('failed')).toEqual({ status: 200, body: { success: true, work, lines } });
    await expectSettled(marks.backup, [`${work.id}.json`]);
  }, LONG);

  it("the outcome that is not stored goes into the manager's log without a secret", async () => {
    const PASSWORD = 'platform-pass-998877';
    const TOKEN = 'tok-b1-0123456789';
    await pendingBot(true);
    const marks = await cutBoth();
    const work = { id: marks.backup.id, kind: 'backup', by: 'person', outcome: 'bad', text: `The backup of B1 failed: refused for ${TOKEN} and ${PASSWORD}`, startedAt: marks.backup.startedAt, endedAt: new Date().toISOString(), seen: false, steps: [], log: true };
    fs.mkdirSync(logFolder, { recursive: true });
    fs.writeFileSync(path.join(logFolder, `${work.id}.json`), JSON.stringify({ work, lines: [] }));
    vi.stubEnv('APP_DEFAULT_PASSWORD', PASSWORD);
    try {
      await boot();
      expectCut(stored().lastWork, 'start', marks.start);
      expect(consoleText()).toContain('The backup of B1 failed: refused for *** and ***');
      expect(consoleText()).not.toContain(TOKEN);
      expect(consoleText()).not.toContain(PASSWORD);
    } finally {
      vi.unstubAllEnvs();
    }
  }, LONG);
});

describe('M10-8 52. the lines of a failed build after a start of the manager', () => {
  it.each(['nothing was cut', 'a start was cut'])('%s, then a start of the bot: they still read through the route', async (cut) => {
    writeBot(false);
    fake.buildFail = () => 'error TS2322';
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false });
    fake.buildFail = null;
    const read = await workLog('failed');
    expect(read).toMatchObject({ status: 200, body: { success: true, work: { kind: 'build', outcome: 'bad' } } });
    expect(read.body.lines.some((l: any) => l.message.includes('error TS2322'))).toBe(true);
    const failure = `${read.body.work.id}.json`;

    if (cut === 'a start was cut') {
      const mark = await cutWork('start');
      await boot();
      const { lastWork } = stored();
      expectCut(lastWork, 'start', mark);
      expect(await workLog('last')).toEqual({ status: 200, body: { success: true, work: lastWork, lines: null, why: NOT_KEPT } });
    } else {
      await boot();
    }
    expect(logFiles()).toEqual([failure]);
    expect(await workLog('failed')).toEqual(read);
    expect(await start()).toMatchObject({ success: true });
    expect(logFiles()).toEqual([failure, `${stored().lastWork.id}.json`].sort());
    expect(await workLog('failed')).toEqual(read);
  }, LONG);
});
