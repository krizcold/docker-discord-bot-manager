import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8, cases 60 to 66: the record of a chain, with a made-up kind. A cut is a copy of the disk and of docker at one
// point of the chain; the chain then runs out, the copy is put back, and the calls of the manager's start run over it.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-chain-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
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
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async () => ({ dm: 'sent' }),
}));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import { logCollectors } from '../../src/build/logCollector';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import type { LaneResult } from '../../src/docker/containerManager';
import { forgetReport } from '../../src/instance/botReport';
import { chainRules, resumeChains, type ChainRule } from '../../src/instance/chain';
import { resetMaintenanceState } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import type { ChainRecord } from '../../src/types';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { fake } from './nm72-fake';
import { cutBench } from './nm86-cut';
import { goingBackBench } from './nm92-bot';

const kindsOfTheProgram = [...chainRules.keys()];

const bench = goingBackBench(h);
const { stored, runningBot, online, makeOrigin, moveOrigin, commits, quiet, patchRecord } = bench;
const disk = cutBench(h);
const { idle } = disk;

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const logFolder = path.join(h.dir, 'work-logs', 'b1');
const LONG = 60_000;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const TOKEN = 'tok-b1-0123456789';
const X = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const BEGAN = '2026-12-01T10:00:00.000Z';

const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const noteText = () => (fs.existsSync(noteFile) ? fs.readFileSync(noteFile, 'utf-8') : null);
const notes = (): any => JSON.parse(noteText() ?? '{}');
const logFiles = (): string[] => (fs.existsSync(logFolder) ? fs.readdirSync(logFolder).sort() : []);
const logOf = (id: string): any => JSON.parse(fs.readFileSync(path.join(logFolder, `${id}.json`), 'utf-8'));

// ─── The made-up kind ───

const KIND = 'test-refit';
const WORD = 'refit';
const GOOD = 'B1 was refitted.';
const CUT = `The ${WORD} of B1 was cut off: can't confirm how it ended.`;
const openText = (word: string) =>
  `Its ${word} has not ended. Wait for it; once nothing works on this bot or on its database, the manager goes on with it or ends it by itself within a minute, unless its disk refuses to save; nothing was changed`;

/** What the rule was called with, and what stood when it was called. */
interface Call { botId: string; rec: ChainRecord; onDisk: ChainRecord; busy: string | null }
let calls: Call[] = [];
let resumed: () => Promise<LaneResult> = async () => ({ success: true });
const rule: ChainRule = {
  word: WORD,
  text: (outcome, name, reason) => (outcome === 'good' ? `${name} was refitted.` : outcome === 'bad' ? `${name} could not be refitted: ${reason}` : `Can't confirm whether ${name} was refitted.`),
  resume: (botId, rec) => {
    calls.push({ botId, rec: structuredClone(rec), onDisk: stored().chain, busy: containerManager.isBotBusy(botId) });
    return resumed();
  },
};
const record = (over: Partial<ChainRecord> = {}): ChainRecord =>
  ({ id: X, kind: KIND, step: 'one', startedAt: BEGAN, before: { state: 'running', ran: true }, commit: 'c0ffee', ...over });

let release: () => void = () => {};
/** The rule waits inside its call until the answer lets it end well. */
function heldRule(): () => void {
  const held = new Promise<void>(r => { release = r; });
  resumed = async () => { await held; return { success: true }; };
  return release;
}

// ─── The writes ───

interface Written { file: string; work?: string; chain?: ChainRecord | null }
let written: Written[] = [];
let onWrite: ((file: string, data: any) => void) | null = null;
function watchWrites(): void {
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const parsed = String(file).endsWith('.json') ? JSON.parse(String(data)) : null;
    if (parsed) onWrite?.(String(file), parsed);
    write(file, data, ...rest);
    const b1 = String(file) === registryFile ? parsed.instances.b1 : null;
    written.push({ file: path.basename(String(file)), ...(b1 ? { work: b1.lastWork?.id, chain: b1.chain ?? null } : {}) });
  });
}
const registryWrites = (from: number) => written.slice(from).filter(w => w.file === 'instances.json');
function refuseRegistry(match: (b1: any) => boolean): { hits: number } {
  const refused = { hits: 0 };
  onWrite = (file, data) => {
    if (file !== registryFile || !match(data.instances.b1)) return;
    refused.hits++;
    throw new Error('ENOSPC');
  };
  return refused;
}

// ─── The cut and the start after it ───

/** An update's message to the owner is saved after the update has ended; that write must not land on the disk put back. */
const ownerTold = () => vi.waitFor(() => expect(stored().ownerMessage?.sent).not.toBe(false), { timeout: 15_000, interval: 5 });

/** Runs `work`, which calls disk.takeCut at its cut, and leaves disk and docker as they were there. */
async function cutAt(work: () => Promise<unknown>): Promise<void> {
  await work();
  await ownerTold();
  disk.putBack();
}

/** What index.ts runs, in its order. Answers the files that settleCutWork wrote. */
async function boot(): Promise<string[]> {
  forgetReport('b1');
  resetMaintenanceState();
  containerManager.loadOpRecords();
  containerManager.resetTransientStatuses();
  await containerManager.syncContainerStates();
  sourceManager.removeLeftGitLocks();
  containerManager.resumeLanes();
  resumeChains();
  const before = written.length;
  containerManager.settleCutWork();
  return written.slice(before).map(w => w.file);
}

/** One more start of the manager calls no rule and writes nothing. */
async function expectSettled(): Promise<void> {
  const left = () => ({ registry: registryText(), notes: noteText(), files: logFiles(), calls: calls.length });
  const before = left();
  const from = written.length;
  await boot();
  expect(containerManager.isBotBusy('b1')).toBeNull();
  expect(written.slice(from)).toEqual([]);
  expect(left()).toEqual(before);
}

/** The outcome of a chain that ended, in the save that took its record away. */
function expectEnded(outcome: string, text: string): void {
  expect(stored()).not.toHaveProperty('chain');
  const { lastWork } = stored();
  expect(lastWork).toEqual({ id: X, kind: KIND, by: 'person', outcome, text, startedAt: BEGAN, endedAt: expect.stringMatching(ISO), seen: false, steps: [], log: true });
  expect(Date.parse(lastWork.endedAt)).toBeGreaterThan(Date.parse(BEGAN));
  expect(logOf(X).work).toEqual(lastWork);
}
function expectCut(kind: string, text: string, startedAt = BEGAN): void {
  expect(stored()).not.toHaveProperty('chain');
  expect(stored().lastWork).toEqual({ id: X, kind, by: 'person', outcome: 'unsure', text, startedAt, endedAt: expect.stringMatching(ISO), seen: false, steps: [], log: false });
}

const router: any = createBotRoutes({ clients: new Set() } as any);
async function served(): Promise<any> {
  const layer = router.stack.find((l: any) => l.route?.path === '/' && l.route.methods.get);
  const res: any = {};
  res.status = () => res;
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack.at(-1).handle({ params: {}, query: {}, body: {} }, res);
  return res.body.bots[0];
}

const open = (rec: ChainRecord) => containerManager.openChainIf('b1', rec);
const run = (rec: ChainRecord, fn: () => Promise<LaneResult>) => containerManager.runChain('b1', rec, 'person', fn);

/** A chain that goes to its step two and is cut there. */
async function cutChain(rec = record()): Promise<ChainRecord> {
  await cutAt(async () => {
    expect(open(rec)).toBeNull();
    await run(rec, async () => {
      expect(containerManager.saveChainIf('b1', rec.id, { step: 'two' })).toBeNull();
      disk.takeCut();
      return { success: true };
    });
  });
  const cut = { ...rec, step: 'two' };
  expect(stored().chain).toEqual(cut);
  expect(notes().b1).toMatchObject({ op: rec.kind, work: rec.id });
  expect(logFiles()).not.toContain(`${rec.id}.json`);
  return cut;
}

beforeAll(() => makeOrigin(), LONG);
beforeEach(async () => {
  bench.reset();
  for (const left of ['active-ops.json', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  forgetReport('b1');
  disk.forgetCut();
  onWrite = null;
  written = [];
  calls = [];
  resumed = async () => ({ success: true });
  chainRules.set(KIND, rule);
  Object.assign(containerManager.UPDATE_CHECK, { boundMs: 60_000, waitingMs: 60_000 });
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  watchWrites();
  await runningBot(false);
}, LONG);
afterEach(async () => {
  quiet();
  onWrite = null;
  // A case that failed while its chain ran must not leave it to the next one.
  release();
  await idle();
  vi.restoreAllMocks();
  chainRules.delete(KIND);
  logCollectors.remove('b1');
});
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  disk.removeCut();
});

it('M10-8 60. the kinds of chain that the program has', () => {
  expect([...kindsOfTheProgram].sort()).toEqual(['add', 'changes', 'restore']);
});

describe('M10-8 60. a chain from its opening to its end', () => {
  it('the record stands at each step, on the disk and in the list; the end takes it away in the one save that stores the outcome', async () => {
    const rec = record();
    const earlier = stored().lastWork;
    expect(await served()).toHaveProperty('chain', null);

    let from = written.length;
    expect(open(rec)).toBeNull();
    expect(written.slice(from)).toEqual([{ file: 'instances.json', work: earlier.id, chain: rec }]);
    expect(stored().chain).toEqual(rec);
    expect((await served()).chain).toEqual(rec);

    const steps: string[] = [];
    const running = run(rec, async () => {
      expect(containerManager.isBotBusy('b1')).toBe(KIND);
      expect(notes().b1).toMatchObject({ op: KIND, work: X, by: 'person' });
      for (const step of ['two', 'three']) {
        from = written.length;
        expect(containerManager.saveChainIf('b1', X, { step })).toBeNull();
        expect(written.slice(from)).toEqual([{ file: 'instances.json', work: earlier.id, chain: { ...rec, step } }]);
        expect(await served()).toMatchObject({ chain: { ...rec, step }, activeOp: KIND, lastWork: earlier });
        steps.push(step);
      }
      from = written.length;
      return { success: true };
    });
    expect(await running).toEqual({ success: true });
    expect(steps).toEqual(['two', 'three']);

    expect(written.slice(from)).toEqual([{ file: `${X}.json` }, { file: 'instances.json', work: X, chain: null }, { file: 'active-ops.json' }]);
    expectEnded('good', GOOD);
    expect(stored()).not.toHaveProperty('failedWork');
    expect(notes()).toEqual({});
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(await served()).toMatchObject({ chain: null, activeOp: null, cutOp: null, lastWork: stored().lastWork });
    expect(calls).toEqual([]);
    await expectSettled();
  }, LONG);

  it.each<[string, LaneResult, string, string]>([
    ['fails', { success: false, error: `Error: the copy broke at ${TOKEN}` }, 'bad', 'B1 could not be refitted: the copy broke at ***'],
    ["can't be confirmed", { success: false, error: 'docker did not answer', unsure: true }, 'unsure', "Can't confirm whether B1 was refitted."],
  ])('one that %s: the sentence of its rule, and the record is gone in the same save', async (_name, result, outcome, text) => {
    const rec = record();
    expect(open(rec)).toBeNull();
    let from = 0;
    const answer = await run(rec, async () => { from = written.length; return result; });
    expect(answer).toEqual({ success: false, error: result.error });
    expect(registryWrites(from)).toEqual([{ file: 'instances.json', work: X, chain: null }]);
    expectEnded(outcome, text);
    expect(registryText()).not.toContain(`at ${TOKEN}`);
  }, LONG);

  it('one that throws: the error reaches the caller, and the record is gone in the save of the bad outcome', async () => {
    const rec = record();
    expect(open(rec)).toBeNull();
    let from = 0;
    await expect(run(rec, async () => { from = written.length; throw new Error('the disk is gone'); })).rejects.toThrow('the disk is gone');
    expect(registryWrites(from)).toEqual([{ file: 'instances.json', work: X, chain: null }]);
    expectEnded('bad', 'B1 could not be refitted: the disk is gone');
  }, LONG);
});

describe("M10-8 60. a chain's work", () => {
  it('that ends with a warning tells it as a sentence of its own, cleaned', async () => {
    const rec = record();
    expect(open(rec)).toBeNull();
    const warning = `the old copy at ${TOKEN} stays`;
    expect(await run(rec, async () => ({ success: true, warning }))).toEqual({ success: true, warning });
    expectEnded('good', `${GOOD} The old copy at *** stays.`);
  }, LONG);

  it('has the id of the chain on the frames of its lines, and docker is read once more at its end', async () => {
    const rec = record();
    expect(open(rec)).toBeNull();
    const before = containerManager.getReconcileRead('b1')?.statusCheckedAt ?? '';
    await new Promise(resolve => setTimeout(resolve, 5));
    await run(rec, async () => {
      expect(containerManager.getBotLogCollector('b1').opId).toBe(X);
      expect(containerManager.getReconcileRead('b1')?.statusCheckedAt ?? '').toBe(before);
      return { success: true };
    });
    expect(containerManager.getReconcileRead('b1')!.statusCheckedAt! > before).toBe(true);
  }, LONG);

  it('of a kind without a rule does not begin: it throws, nothing is written, and its record stands', async () => {
    const rec = record({ kind: 'test-unknown' });
    expect(open(rec)).toBeNull();
    const from = written.length;
    const fn = vi.fn(async () => ({ success: true }));
    await expect(run(rec, fn)).rejects.toThrow("There is no rule for a work of the kind 'test-unknown', so it was not begun");
    expect(fn).not.toHaveBeenCalled();
    expect(written.slice(from)).toEqual([]);
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(stored().chain).toEqual(rec);
  }, LONG);
});

describe('M10-8 61. a second begin, and a patch that names another chain', () => {
  it.each([[KIND, WORD], ['test-unknown', 'test-unknown']])('while a chain of the kind %s is open: its text and "closed", and nothing is written', async (kind, word) => {
    const rec = record({ kind });
    expect(open(rec)).toBeNull();
    const before = registryText();
    const from = written.length;
    expect(open(record({ id: OTHER, step: 'other' }))).toBe(openText(word));
    expect(containerManager.saveChainIf('b1', OTHER, { step: 'other' })).toBe('the record was closed while this ran');
    expect(written.slice(from)).toEqual([]);
    expect(registryText()).toBe(before);
    expect(stored().chain).toEqual(rec);
  }, LONG);

  it('a patch after the end: "closed", and the record does not come back', async () => {
    const rec = record();
    expect(open(rec)).toBeNull();
    await run(rec, async () => ({ success: true }));
    const before = registryText();
    expect(containerManager.saveChainIf('b1', X, { step: 'two' })).toBe('the record was closed while this ran');
    expect(registryText()).toBe(before);
    expect(open(record({ id: OTHER }))).toBeNull();
    expect(stored().chain).toEqual(record({ id: OTHER }));
  }, LONG);

  it('a begin and a step whose save is refused throw, and instances.json stays as it was', async () => {
    let before = registryText();
    let refused = refuseRegistry(b1 => !!b1.chain);
    expect(() => open(record())).toThrow('ENOSPC');
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(before);
    onWrite = null;
    expect(open(record())).toBeNull();

    before = registryText();
    refused = refuseRegistry(b1 => b1.chain?.step === 'two');
    expect(() => containerManager.saveChainIf('b1', X, { step: 'two' })).toThrow('ENOSPC');
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(before);
    expect(stored().chain).toEqual(record());
    expect(fs.readdirSync(h.dir).filter(f => f.includes('.tmp'))).toEqual([]);
  }, LONG);

  it('a registry that does not read: both throw and write nothing', async () => {
    expect(open(record())).toBeNull();
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    try {
      expect(() => open(record({ id: OTHER }))).toThrow('cannot be read');
      expect(() => containerManager.saveChainIf('b1', X, { step: 'two' })).toThrow('cannot be read');
      expect(registryText()).toBe('{');
    } finally {
      fs.writeFileSync(registryFile, good);
    }
  }, LONG);
});

describe('M10-8 62. a chain cut at a step, then the start of the manager', () => {
  it("is handed to its rule once, under the bot's lock, with `resumed` on the disk before the call; its end is the one outcome", async () => {
    const cut = await cutChain();
    const earlier = stored().lastWork;
    const release = heldRule();
    const from = written.length;

    expect(await boot()).toEqual([]);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.botId).toBe('b1');
    expect(call.rec).toMatchObject(cut);
    expect(call.onDisk).toEqual({ ...cut, resumed: true });
    expect(call.busy).toBe(KIND);
    expect(containerManager.isBotBusy('b1')).toBe(KIND);
    expect(registryWrites(from)).toEqual([{ file: 'instances.json', work: earlier.id, chain: { ...cut, resumed: true } }]);
    expect(notes().b1).toMatchObject({ op: KIND, work: X });
    expect(await served()).toMatchObject({ chain: { ...cut, resumed: true }, activeOp: KIND, cutOp: null, lastWork: earlier });

    const end = written.length;
    release();
    await idle();
    expect(registryWrites(end)).toEqual([{ file: 'instances.json', work: X, chain: null }]);
    expectEnded('good', GOOD);
    expect(notes()).toEqual({});
    expect(calls).toHaveLength(1);
    await expectSettled();
  }, LONG);

  it("the lock is taken in the turn of the start: nothing between the hook and the next call can read the bot as free", async () => {
    await cutChain();
    const release = heldRule();
    containerManager.loadOpRecords();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    resumeChains();
    expect(containerManager.isBotBusy('b1')).toBe(KIND);
    expect(calls).toHaveLength(1);
    await expect(containerManager.startBot('b1')).rejects.toThrow(`Operation '${KIND}' is already in progress for this bot`);
    release();
    await idle();
    expectEnded('good', GOOD);
  }, LONG);
});

describe('M10-8 62. who began a cut chain', () => {
  it.each(['handed over', 'not handed over again'])('%s: the outcome has the `by` of its note', async (how) => {
    const rec = record(how === 'handed over' ? {} : { resumed: true });
    await cutAt(async () => {
      expect(open(rec)).toBeNull();
      await containerManager.runChain('b1', rec, 'schedule', async () => { disk.takeCut(); return { success: true }; });
    });
    await boot();
    await idle();
    expect(calls).toHaveLength(how === 'handed over' ? 1 : 0);
    expect(stored().lastWork).toMatchObject({ id: X, by: 'schedule', outcome: how === 'handed over' ? 'good' : 'unsure' });
    await expectSettled();
  }, LONG);
});

describe('M10-8 63. a chain cut inside its rule', () => {
  it.each(['at once', 'after a step of the rule'])('%s: not handed over again; unsure, and the record is gone; a third start changes nothing', async (when) => {
    const cut = await cutChain();
    resumed = async () => {
      if (when !== 'at once') expect(containerManager.saveChainIf('b1', X, { step: 'three' })).toBeNull();
      disk.takeCut();
      return { success: true };
    };
    await cutAt(async () => { await boot(); await idle(); });
    expect(calls).toHaveLength(1);
    expect(stored().chain).toEqual({ ...cut, step: when === 'at once' ? 'two' : 'three', resumed: true });
    expect(stored().lastWork.id).not.toBe(X);

    const from = written.length;
    expect(await boot()).toEqual(['instances.json', 'active-ops.json']);
    expect(calls).toHaveLength(1);
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectCut(KIND, CUT);
    expect(registryWrites(from)).toEqual([{ file: 'instances.json', work: X, chain: null }]);
    expect(notes().b1).toMatchObject({ op: KIND });
    expect(notes().b1).not.toHaveProperty('work');
    expect(await served()).toMatchObject({ chain: null, activeOp: null, lastWork: stored().lastWork });
    await expectSettled();
  }, LONG);
});

describe('M10-8 64. the save of `resumed` is refused at the start of the manager', () => {
  it.each(['with its note', 'without a note'])('a chain %s: not handed over, and nothing changes on the disk; the next start hands it over once', async (note) => {
    const cut = await cutChain();
    if (note === 'without a note') fs.rmSync(noteFile);
    const before = { registry: registryText(), notes: noteText(), files: logFiles() };
    const earlier = stored().lastWork;
    vi.mocked(console.error).mockClear();
    const refused = refuseRegistry(b1 => b1.chain?.resumed === true || b1.lastWork?.id === X);
    const from = written.length;

    await boot();
    onWrite = null;
    expect(refused.hits).toBe(1);
    expect(calls).toEqual([]);
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(written.slice(from)).toEqual([]);
    expect({ registry: registryText(), notes: noteText(), files: logFiles() }).toEqual(before);
    expect(await served()).toMatchObject({ chain: cut, activeOp: null, lastWork: earlier });
    const told = vi.mocked(console.error).mock.calls.map(c => c.map(String).join(' ')).filter(l => l.includes('ENOSPC') && !l.includes('Failed to save registry'));
    expect(told).toEqual([expect.stringMatching(/^\[\w+\] /)]);

    const release = heldRule();
    await boot();
    expect(calls).toHaveLength(1);
    expect(calls[0].onDisk).toEqual({ ...cut, resumed: true });
    expect(stored().lastWork).toEqual(earlier);
    release();
    await idle();
    expectEnded('good', GOOD);
    expect(notes()).toEqual({});
    expect(calls).toHaveLength(1);
    await expectSettled();
  }, LONG);
});

describe('M10-8 65. a chain of a bot whose cut update is taken up at the same start', () => {
  it('the update runs and the chain waits, without `resumed` and without an outcome; the next start hands it over once', async () => {
    moveOrigin(commits.to);
    const rec = record();
    await cutAt(async () => {
      expect(open(rec)).toBeNull();
      fake.onBuild = disk.takeCut;
      await containerManager.pullAndRebuild('b1', { by: 'schedule' });
    });
    const { lane, lastWork: earlier } = stored();
    expect(lane).toMatchObject({ op: 'update' });
    const passed = { ...rec, passed: true };
    expect(stored().chain).toEqual(passed);

    expect(await boot()).toEqual([]);
    expect(containerManager.isBotBusy('b1')).toBe('update');
    expect(calls).toEqual([]);
    expect(stored().chain).toEqual(passed);
    expect(stored().lastWork).toEqual(earlier);
    await idle();
    await ownerTold();
    await online();
    const update = stored().lastWork;
    expect(update).toMatchObject({ kind: 'update', by: 'schedule', outcome: 'good', text: `${stored().lastUpdate.text} It is online.` });
    expect(stored().lane).toBeUndefined();
    expect(stored().chain).toEqual(passed);
    expect(calls).toEqual([]);
    expect(await served()).toMatchObject({ chain: passed, activeOp: null, lastWork: update });

    const release = heldRule();
    expect(await boot()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ onDisk: { ...rec, resumed: true }, busy: KIND });
    expect(stored().lastWork).toEqual(update);
    release();
    await idle();
    expectEnded('good', GOOD);
    await expectSettled();
  }, LONG);
});

describe('M10-8 66. a record or a note that stands alone', () => {
  it.each(['with its note', 'without a note'])('a kind without a rule, %s: unsure by the name of the kind, and gone', async (note) => {
    const kind = 'test-unknown';
    chainRules.set(kind, rule);
    try {
      await cutChain(record({ kind }));
    } finally {
      chainRules.delete(kind);
    }
    if (note === 'without a note') fs.rmSync(noteFile);
    const from = written.length;
    expect(await boot()).toEqual(note === 'with its note' ? ['instances.json', 'active-ops.json'] : ['instances.json']);
    expect(calls).toEqual([]);
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectCut(kind, `The ${kind} of B1 was cut off: can't confirm how it ended.`);
    expect(registryWrites(from)).toEqual([{ file: 'instances.json', work: X, chain: null }]);
    expect(notes().b1 ?? {}).not.toHaveProperty('work');
    await expectSettled();
  }, LONG);

  it('a record without a note, as a cut between the opening and the begin of the work leaves it: handed over once', async () => {
    const rec = record();
    expect(open(rec)).toBeNull();
    expect(notes()).toEqual({});
    const release = heldRule();
    expect(await boot()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ botId: 'b1', rec, onDisk: { ...rec, resumed: true }, busy: KIND });
    expect(notes().b1).toMatchObject({ op: KIND, work: X });
    release();
    await idle();
    expectEnded('good', GOOD);
    await expectSettled();
  }, LONG);

  it('a note without a record, as a cut between the begin of the work and the opening leaves it: unsure, and no rule is called', async () => {
    const rec = record();
    await cutAt(() => run(rec, async () => {
      disk.takeCut();
      expect(open(rec)).toBeNull();
      return { success: true };
    }));
    expect(stored()).not.toHaveProperty('chain');
    const note = notes().b1;
    expect(note).toMatchObject({ op: KIND, work: X });
    expect(await boot()).toEqual(['instances.json', 'active-ops.json']);
    expect(calls).toEqual([]);
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expectCut(KIND, CUT, note.startedAt);
    expect(notes().b1).not.toHaveProperty('work');
    await expectSettled();
  }, LONG);
});

describe('M10-8 63. a chain cut inside its rule, beside other marks of its bot', () => {
  const START = '33333333-3333-4333-8333-333333333333';
  const BACKUP = '44444444-4444-4444-8444-444444444444';
  const at = '2026-12-02T10:00:00.000Z';
  const cutText = (word: string) => `The ${word} of B1 was cut off: can't confirm how it ended.`;

  it.each([
    ['a cut start and a cut backup', true, true, START, 'start', [CUT, cutText('backup')]],
    ['a cut start', true, false, START, 'start', [CUT]],
    ['a cut backup', false, true, X, WORD, [cutText('backup')]],
  ])("%s: of the note, the chain and the backup the first stands, the others go to the manager's log, and all marks are settled in one save", async (_name, note, backup, winner, word, others) => {
    const after = stored().lastWork.id;
    patchRecord({ chain: record({ resumed: true }), ...(backup ? { backupRunning: { id: BACKUP, startedAt: at, after } } : {}) });
    if (note) fs.writeFileSync(noteFile, JSON.stringify({ b1: { op: 'start', startedAt: at, work: START, by: 'person', after } }));
    vi.mocked(console.warn).mockClear();
    const from = written.length;
    await boot();
    expect(calls).toEqual([]);
    expect(registryWrites(from)).toEqual([{ file: 'instances.json', work: winner, chain: null }]);
    expect(stored().lastWork).toMatchObject({ id: winner, outcome: 'unsure', text: cutText(word) });
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(notes().b1 ?? {}).not.toHaveProperty('work');
    const told = vi.mocked(console.warn).mock.calls.map(c => c.map(String).join(' '));
    for (const text of others) expect(told.filter(l => l.includes(text))).toHaveLength(1);
    expect(told.filter(l => l.includes(cutText(word)))).toEqual([]);
    await expectSettled();
  }, LONG);

  it('a start that began after the chain was cut, and that had ended: its real outcome stands', async () => {
    const after = stored().lastWork.id;
    const work = { id: START, kind: 'start', by: 'person', outcome: 'good', text: 'B1 was started.', startedAt: at, endedAt: '2026-12-02T10:01:00.000Z', seen: false, steps: [], log: true };
    patchRecord({ chain: record({ resumed: true }) });
    fs.writeFileSync(noteFile, JSON.stringify({ b1: { op: 'start', startedAt: at, work: START, by: 'person', after } }));
    fs.mkdirSync(logFolder, { recursive: true });
    fs.writeFileSync(path.join(logFolder, `${START}.json`), JSON.stringify({ work, lines: [] }));
    await boot();
    expect(stored().lastWork).toEqual(work);
    expect(stored()).not.toHaveProperty('chain');
    await expectSettled();
  }, LONG);

  it('a chain that is handed over beside a cut start: the start gets its outcome while the rule runs, and the end of the chain replaces it', async () => {
    const after = stored().lastWork.id;
    patchRecord({ chain: record() });
    fs.writeFileSync(noteFile, JSON.stringify({ b1: { op: 'start', startedAt: at, work: START, by: 'person', after } }));
    const release = heldRule();
    await boot();
    expect(calls).toHaveLength(1);
    expect(stored().lastWork).toMatchObject({ id: START, outcome: 'unsure', text: cutText('start') });
    expect(stored().chain).toEqual(record({ resumed: true }));
    expect(notes().b1).toMatchObject({ op: KIND, work: X });
    expect(notes().b1).not.toHaveProperty('owed');
    release();
    await idle();
    expectEnded('good', GOOD);
    await expectSettled();
  }, LONG);

  it('a chain that waits, since `resumed` could not be saved, beside a cut backup: the backup gets its outcome, and the note of the chain keeps its work', async () => {
    const cut = await cutChain();
    patchRecord({ backupRunning: { id: BACKUP, startedAt: at, after: stored().lastWork.id } });
    const noted = noteText();
    refuseRegistry(b1 => b1.chain?.resumed === true);
    await boot();
    onWrite = null;
    expect(calls).toEqual([]);
    expect(stored().lastWork).toMatchObject({ id: BACKUP, outcome: 'unsure', text: cutText('backup') });
    expect(stored().chain).toEqual(cut);
    expect(noteText()).toBe(noted);
    await boot();
    await idle();
    expect(calls).toHaveLength(1);
    expectEnded('good', GOOD);
  }, LONG);
});
