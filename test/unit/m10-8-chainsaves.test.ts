import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8, the record of a chain: what a refused write, a cut at the end, a registry that does not read and a second work
// leave of it, and the four places that look at an open one.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-chainsaves-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, up: new Set<string>() };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm31-run')).childProcessMock(await importOriginal(), require('fs')));
vi.mock('fs', async (importOriginal) => (await import('./nm31-run')).fsMock(await importOriginal()));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const { run } = await import('./nm31-run');
  const listing = async () => [...h.up].map(project => ({ id: `${project}-id`, name: `${project}-app`, state: 'running', status: '', ports: [], project, service: 'app' }));
  return {
    ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
    volumeState: (name: string) => run.volumes[name] ?? 'absent',
    listBotContainers: listing,
    listBotContainersAsync: listing,
    listComposeContainers: async () => [],
    listProjectContainers: async () => [],
    composeUp: async (_file: string, project: string) => { h.up.add(project); },
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
  };
});
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => ({ ok: true, body: { saved: true } }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as chains from '../../src/instance/chain';
import * as dbLogin from '../../src/instance/dbLogin';
import * as dbWatch from '../../src/instance/dbWatch';
import { startOnNewDatabase } from '../../src/instance/keptData';
import * as maintenance from '../../src/instance/maintenance';
import { damageTiming, prepareNewDatabase, setAsideOffer } from '../../src/instance/setAside';
import type { ChainRecord, InstanceConfig, WorkOutcome } from '../../src/types';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { docker, resetDocker } from './nm2-docker';
import { clearRegistry, registryPath, seedBot, stored } from './nm2-harness';
import { answerOrders, fwd, keptAfterStart, login, NOW, pressBack, resetBack } from './nm31-back';
import { resetRun, run } from './nm31-run';
import { answerDatabase, CONTAINER, patchRegistry, resetSeed, seedMain } from './nm31-seed';
import { TEST_WAIT_MS } from './wait';

const KIND = 'm10-8-trial';
const WORD = 'trial run';
const LONG = 60_000;
const NOT_SAVED = ' (this result is not saved, and a restart of the manager drops it)';
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const openText = (word: string) => `Its ${word} has not ended. Wait for it; once nothing works on this bot or on its database, the manager goes on with it or ends it by itself within a minute, unless its disk refuses to save; nothing was changed`;
const CLOSED = 'the record was closed while this ran';

const noteFile = path.join(h.dir, 'active-ops.json');
const registryText = () => fs.readFileSync(registryPath(), 'utf-8');
const noteText = () => (fs.existsSync(noteFile) ? fs.readFileSync(noteFile, 'utf-8') : null);
const notes = (): any => JSON.parse(noteText() ?? '{}');
const logFile = (id: string, bot = 'a') => path.join(h.dir, 'work-logs', bot, `${id}.json`);
const disk = () => ({ registry: registryText(), notes: noteText() });
const noTmp = () => expect(fs.readdirSync(h.dir).filter(f => f.includes('.tmp'))).toEqual([]);

let made = 0;
const record = (step = 'copy', kind = KIND): ChainRecord => ({
  id: `00000000-0000-4000-8000-${String(++made).padStart(12, '0')}`, kind, step, startedAt: '2026-12-28T10:00:00.000Z', before: { state: 'running', ran: true },
});

// ─── The made-up kind ───

type Result = { success: boolean; error?: string };
const resume = vi.fn<(botId: string, rec: ChainRecord) => Promise<Result>>();
const rule: chains.ChainRule = {
  word: WORD,
  text: (outcome: WorkOutcome, name: string, reason?: string) => (outcome === 'good' ? `The ${WORD} of ${name} ended.` : `The ${WORD} of ${name} did not end well: ${reason}`),
  resume,
};
const ruled: Array<Map<string, chains.ChainRule>> = [];
const setRule = (rules: Map<string, chains.ChainRule>) => { rules.set(KIND, rule); ruled.push(rules); };

// ─── The writes ───

interface Write { file: string; data: any }
const writes: Write[] = [];
const registryWrites = () => writes.filter(w => w.file === 'instances.json');
/** Records each file of the manager's data folder that is put in place. */
function watchWrites(): void {
  writes.length = 0;
  run.afterRename = (_from, to) => {
    if (path.dirname(to) === path.dirname(registryPath())) writes.push({ file: path.basename(to), data: JSON.parse(fs.readFileSync(to, 'utf-8')) });
  };
}
/** Refuses the registry's writes that match; `before` is the disk as it stood at the first refusal. */
function refuse(match: (a: any) => boolean, atRefusal: () => void = () => {}): { hits: number; before: ReturnType<typeof disk> | null; lift: () => void } {
  const refused = { hits: 0, before: null as ReturnType<typeof disk> | null, lift: () => { run.beforeRename = null; } };
  run.beforeRename = (from, to) => {
    if (path.basename(to) !== 'instances.json' || !match(JSON.parse(fs.readFileSync(from, 'utf-8')).instances.a)) return;
    refused.before ??= disk();
    refused.hits++;
    atRefusal();
    throw new Error('ENOSPC: no space left on device');
  };
  return refused;
}

// ─── The manager's processes ───

const COPY = `${h.dir}-copy`;
const ON_DISK = ['instances.json', 'active-ops.json', 'work-logs'];
let copies = 0;
/** The disk as it is now; the answer puts it back. */
function copyNow(): () => void {
  const dir = path.join(COPY, String(copies++));
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ON_DISK) if (fs.existsSync(path.join(h.dir, name))) fs.cpSync(path.join(h.dir, name), path.join(dir, name), { recursive: true });
  return () => {
    for (const name of ON_DISK) {
      fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
      if (fs.existsSync(path.join(dir, name))) fs.cpSync(path.join(dir, name), path.join(h.dir, name), { recursive: true });
    }
  };
}

/** A manager that knows nothing but the disk: its modules are loaded anew. */
async function manager() {
  vi.resetModules();
  const cm = await import('../../src/docker/containerManager');
  const { chainRules, resumeChains } = await import('../../src/instance/chain');
  const { createBotRoutes: routes } = await import('../../src/webui/routes/bots');
  setRule(chainRules);
  return { cm, resumeChains, list: () => listOf(routes) };
}
type Manager = Awaited<ReturnType<typeof manager>>;

async function listOf(routes: typeof createBotRoutes, id = 'a'): Promise<any> {
  const layer = (routes({ clients: new Set() } as any) as any).stack.find((l: any) => l.route?.path === '/' && l.route.methods.get);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params: {}, query: {}, body: {} }, res);
  expect(res.statusCode).toBe(200);
  return res.body.bots.find((b: any) => b.id === id);
}

/** The manager's start on the disk as it is: what index.ts runs, in its order, until what it handed over has ended. */
async function boot(): Promise<Manager> {
  const m = await manager();
  m.cm.loadOpRecords();
  m.cm.resetTransientStatuses();
  await m.cm.syncContainerStates();
  m.cm.resumeLanes();
  m.resumeChains();
  m.cm.settleCutWork();
  await vi.waitFor(() => expect(m.cm.activeBotOps()).toEqual([]), { timeout: TEST_WAIT_MS, interval: 5 });
  return m;
}

/** A stopped bot from an image, which a start brings up. */
function seedStopped(id = 'a'): void {
  seedBot({ sourceType: 'docker-image', sourceUrl: null, sourceId: null, imageRef: 'example/bot:1', status: 'stopped', envVars: {} }, id);
  fs.mkdirSync(path.join(h.dir, 'bots', id), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'bots', id, 'docker-compose.yml'), `services:\n  app:\n    image: example/bot:1\n    container_name: bot${id}-app\n`);
}

const LINE = '[Trial] the second step ran';
/** What the work of a chain does here: its next step, a line, and its end. */
const steps = (cm: typeof containerManager, rec: ChainRecord, end: () => Promise<Result>) => async (): Promise<Result> => {
  expect(cm.saveChainIf('a', rec.id, { step: 'switch' })).toBeNull();
  cm.getBotLogCollector('a').addLog(LINE, 'info');
  return end();
};
const well = async (): Promise<Result> => ({ success: true });
const badly = async (): Promise<Result> => ({ success: false, error: 'the disk was full' });

const ENDS: Array<['good' | 'bad', () => Promise<Result>, string]> = [
  ['good', well, `The ${WORD} of Bot a ended.`],
  ['bad', badly, `The ${WORD} of Bot a did not end well: the disk was full`],
];

/** A chain that a stop of the manager cut inside its work: the disk is the one that stop left. */
async function cutChain(): Promise<ChainRecord> {
  const { cm } = await manager();
  const rec = record();
  expect(cm.openChainIf('a', rec)).toBeNull();
  let back = () => {};
  await cm.runChain('a', rec, 'person', steps(cm, rec, async () => { back = copyNow(); return { success: true }; }));
  back();
  expect(stored().chain).toEqual({ ...rec, step: 'switch' });
  expect(notes().a).toMatchObject({ op: KIND, work: rec.id });
  return rec;
}

/** A chain whose work ended while the save of its end was refused; writes work again after it. */
async function unsavedEnd(end: () => Promise<Result> = well): Promise<{ m: Manager; rec: ChainRecord }> {
  const m = await manager();
  const rec = record();
  expect(m.cm.openChainIf('a', rec)).toBeNull();
  const refused = refuse(a => a.lastWork?.id === rec.id);
  await m.cm.runChain('a', rec, 'person', steps(m.cm, rec, end));
  refused.lift();
  expect(refused.hits).toBe(1);
  expect(stored().chain?.id).toBe(rec.id);
  return { m, rec };
}

beforeEach(() => {
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  resetDocker();
  resetRun();
  clearRegistry();
  for (const left of ['active-ops.json', 'work-logs', 'bots']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  h.up.clear();
  process.env.DEPLOYMENT_MODE = 'docker';
  resume.mockReset().mockResolvedValue({ success: true });
});
afterEach(() => {
  for (const rules of ruled.splice(0)) rules.delete(KIND);
  vi.restoreAllMocks();
  fs.rmSync(COPY, { recursive: true, force: true });
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe("M10-8 67. the end of a chain's work is in its log file and not in the registry", () => {
  const RUNS = ['a first run', 'a run that the hook had handed over'];
  const HOW = ['its save was refused', 'the manager stopped between the file and the save'];
  const rows = RUNS.flatMap(run => HOW.flatMap(how => ENDS.map(([outcome, end, text]) => ({ run, how, outcome, end, text }))));

  it.each(rows)('$run, $outcome, and $how: the next start stores the real outcome and calls no rule', async ({ run: which, how, outcome, end, text }) => {
    seedStopped();
    let m = await manager();
    const rec = record();
    expect(m.cm.openChainIf('a', rec)).toBeNull();
    let back = () => {};
    const refused = refuse(a => a.lastWork?.id === rec.id, () => { back = copyNow(); });
    if (which === 'a first run') {
      expect(await m.cm.runChain('a', rec, 'person', steps(m.cm, rec, end))).toEqual(await end());
    } else {
      resume.mockImplementation(async (_id, handed) => {
        // The rule runs in the process that boot() made; its modules are the ones loaded last.
        const { getBotLogCollector, saveChainIf } = await import('../../src/docker/containerManager');
        expect(saveChainIf('a', handed.id, { step: 'switch' })).toBeNull();
        getBotLogCollector('a').addLog(LINE, 'info');
        return end();
      });
      m = await boot();
      expect(resume).toHaveBeenCalledTimes(1);
      resume.mockReset().mockResolvedValue({ success: true });
    }
    refused.lift();
    expect(refused.hits).toBe(1);
    const chain = { ...rec, step: 'switch', ...(which === 'a first run' ? {} : { resumed: true }) };

    expect(registryText()).toBe(refused.before!.registry);
    noTmp();
    expect(await m.list()).toMatchObject({ chain: null, lastWork: { id: rec.id, kind: KIND, outcome, text: `${text}${NOT_SAVED}` } });
    if (how === HOW[1]) {
      back();
      expect(disk()).toEqual(refused.before);
      expect(notes().a.work).toBe(rec.id);
    }
    expect(stored().chain).toEqual(chain);
    expect(stored()).not.toHaveProperty('lastWork');
    const { work, lines } = JSON.parse(fs.readFileSync(logFile(rec.id), 'utf-8'));
    expect(lines.map((l: any) => l.message)).toContain(LINE);

    watchWrites();
    m = await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(registryWrites()).toHaveLength(1);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toEqual(work);
    expect(work).toMatchObject({ id: rec.id, kind: KIND, outcome, text, endedAt: expect.stringMatching(ISO), seen: false, log: true });
    if (outcome === 'bad') expect(stored().failedWork).toEqual({ id: rec.id, kind: KIND, endedAt: work.endedAt });
    else expect(stored()).not.toHaveProperty('failedWork');
    expect(notes().a ?? {}).not.toHaveProperty('work');
    expect(await m.list()).toMatchObject({ chain: null, lastWork: work });

    const settled = disk();
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(disk()).toEqual(settled);
  }, LONG);

  it('its log file does not read: no rule is called, and the outcome says that it cannot be confirmed', async () => {
    seedStopped();
    const { rec } = await unsavedEnd();
    fs.writeFileSync(logFile(rec.id), '{');
    watchWrites();
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(registryWrites()).toHaveLength(1);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: rec.id, kind: KIND, outcome: 'unsure', text: `Can't confirm how the ${WORD} of Bot a ended: the file with its result could not be read.` });
  }, LONG);
});

describe("M10-8 68. the save of a chain's end refused, then another work or another chain", () => {
  const start = async ({ cm }: Manager) => {
    expect(await cm.startBot('a')).toMatchObject({ success: true });
    // The bot never reports, and the docker of this file does not answer whether its app runs.
    return { kind: 'start', outcome: 'unsure', text: "Bot a was started. Can't confirm that it still runs: docker did not answer.", seen: false };
  };
  const seen = async ({ cm }: Manager, rec: ChainRecord) => {
    expect(cm.markWorkSeen('a', rec.id)).toBe(true);
    return { id: rec.id, kind: KIND, outcome: 'good', text: `The ${WORD} of Bot a ended.`, seen: true };
  };
  it.each([['a start of the bot that saves', start], ['its outcome marked seen', seen]] as const)('%s: that save takes the record away, and the next starts call no rule', async (_name, save) => {
    seedStopped();
    const { m, rec } = await unsavedEnd();
    watchWrites();
    const told = await save(m, rec);
    const withOutcome = registryWrites().find(w => w.data.instances.a.lastWork);
    expect(withOutcome!.data.instances.a).not.toHaveProperty('chain');
    // Until an outcome is stored, the record is the only thing that names the ended work.
    for (const w of registryWrites().slice(0, registryWrites().indexOf(withOutcome!))) expect(w.data.instances.a.chain.id).toBe(rec.id);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject(told);
    const settled = disk();
    for (let i = 0; i < 2; i++) {
      const next = await boot();
      expect(resume).not.toHaveBeenCalled();
      expect(disk()).toEqual(settled);
      expect(await next.list()).toMatchObject({ chain: null, lastWork: told });
    }
  }, LONG);

  it('a cut chain whose outcome could not be saved at the start of the manager: a start of the bot then stores its own and takes the record away', async () => {
    seedStopped();
    const rec = await cutChain();
    patchRegistry('a', { chain: { ...rec, step: 'switch', resumed: true } });
    const refused = refuse(a => a.lastWork?.id === rec.id);
    const m = await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before!.registry);
    expect(notes().a.work).toBe(rec.id);
    expect(await m.list()).toMatchObject({ chain: null, lastWork: { id: rec.id, outcome: 'unsure', text: `The ${WORD} of Bot a was cut off: can't confirm how it ended.${NOT_SAVED}` } });
    const told = await start(m);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject(told);
    const settled = disk();
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(disk()).toEqual(settled);
  }, LONG);

  it('the registry did not read at the next start and was repaired: a start of the bot then takes the record of the ended chain away, and its rule is never called', async () => {
    seedStopped();
    await unsavedEnd();
    const good = registryText();
    fs.writeFileSync(registryPath(), '{');
    const m = await boot();
    fs.writeFileSync(registryPath(), good);
    const told = await start(m);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject(told);
    const settled = disk();
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(disk()).toEqual(settled);
  }, LONG);

  /** A start of the manager while instances.json does not read; the file is repaired while that manager runs. */
  async function bootUnread(): Promise<Manager> {
    const good = registryText();
    fs.writeFileSync(registryPath(), '{');
    const m = await boot();
    fs.writeFileSync(registryPath(), good);
    return m;
  }

  it.each(['a first run', 'a run that the hook had handed over'])('%s, the registry repaired after the start, then an earlier outcome marked seen: the next start stores the real outcome of the chain and calls no rule', async (which) => {
    seedStopped();
    await start(await manager());
    const earlier = stored().lastWork.id;
    const { rec } = await unsavedEnd();
    if (which !== 'a first run') patchRegistry('a', { chain: { ...rec, step: 'switch', resumed: true } });
    const m = await bootUnread();
    expect(m.cm.markWorkSeen('a', earlier)).toBe(true);
    expect(stored()).toMatchObject({ lastWork: { id: earlier, seen: true }, chain: { id: rec.id } });
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: rec.id, kind: KIND, outcome: 'good', text: `The ${WORD} of Bot a ended.`, seen: false, log: true });
  }, LONG);

  const START = '33333333-3333-4333-8333-333333333333';
  const START_CUT = "The start of Bot a was cut off: can't confirm how it ended.";
  const noteStart = (startedAt: string, more = {}) => fs.writeFileSync(noteFile, JSON.stringify({ a: { op: 'start', startedAt, work: START, by: 'person', ...more } }));

  const EARLIER = ['its outcome could not be saved', 'the registry did not read', 'the chain was handed over at that start, and neither outcome could be saved'];
  it.each(EARLIER.flatMap(how => ENDS.map(([outcome, end, text]) => ({ how, outcome, end, text }))))('a start cut before the chain ran ($how), and the chain ended $outcome, its save refused: the next start stores the real end of the chain', async ({ how, outcome, end, text }) => {
    seedStopped();
    noteStart('2026-12-02T10:00:00.000Z');
    const rec = record();
    if (how === EARLIER[2]) {
      patchRegistry('a', { chain: rec });
      resume.mockImplementation(end);
    }
    const refused = refuse(a => !!a.lastWork);
    const m = how === EARLIER[1] ? await bootUnread() : await boot();
    if (how !== EARLIER[2]) {
      expect(m.cm.openChainIf('a', rec)).toBeNull();
      await m.cm.runChain('a', rec, 'person', steps(m.cm, rec, end));
    }
    refused.lift();
    expect(refused.hits).toBe(how === EARLIER[1] ? 1 : 2);
    expect(stored().chain.id).toBe(rec.id);
    expect(notes()).toEqual({ a: { owed: expect.objectContaining({ op: 'start', work: START }) } });
    resume.mockClear();
    vi.mocked(console.warn).mockClear();

    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: rec.id, kind: KIND, outcome, text, log: true });
    expect(vi.mocked(console.warn).mock.calls.filter(c => String(c[0]).includes(START_CUT))).toHaveLength(1);
    const settled = disk();
    await boot();
    expect(disk()).toEqual(settled);
  }, LONG);

  it('a start that began after the chain had ended, and was cut: the start stands', async () => {
    seedStopped();
    await unsavedEnd();
    noteStart(new Date().toISOString());
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: START, kind: 'start', outcome: 'unsure', text: START_CUT });
  }, LONG);

  const BACKUP = '44444444-4444-4444-8444-444444444444';
  const BACKUP_CUT = "The backup of Bot a was cut off: can't confirm how it ended.";
  const CHAIN_CUT = `The ${WORD} of Bot a was cut off: can't confirm how it ended.`;
  const toldOnce = (text: string) => expect(vi.mocked(console.warn).mock.calls.filter(c => String(c[0]).includes(text))).toHaveLength(1);

  it.each(EARLIER.flatMap(how => ENDS.map(([outcome, end, text]) => ({ how, outcome, end, text }))))('a backup cut before the chain ran ($how), and the chain ended $outcome, its save refused: the next start stores the real end of the chain', async ({ how, outcome, end, text }) => {
    seedStopped();
    const rec = record();
    patchRegistry('a', { backupRunning: { id: BACKUP, startedAt: '2026-12-02T10:00:00.000Z' }, ...(how === EARLIER[2] ? { chain: rec } : {}) });
    if (how === EARLIER[2]) resume.mockImplementation(end);
    const refused = refuse(a => !!a.lastWork);
    const m = how === EARLIER[1] ? await bootUnread() : await boot();
    if (how !== EARLIER[2]) {
      expect(m.cm.openChainIf('a', rec)).toBeNull();
      await m.cm.runChain('a', rec, 'person', steps(m.cm, rec, end));
    }
    refused.lift();
    expect(refused.hits).toBe(how === EARLIER[1] ? 1 : 2);
    expect(stored()).toMatchObject({ chain: { id: rec.id }, backupRunning: { id: BACKUP } });
    expect(notes()).toEqual({});
    resume.mockClear();
    vi.mocked(console.warn).mockClear();

    const next = await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(stored()).not.toHaveProperty('chain');
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(stored().lastWork).toMatchObject({ id: rec.id, kind: KIND, outcome, text, log: true });
    expect(next.cm.workLogOf('a', 'last')).toEqual({ work: stored().lastWork, lines: expect.any(Array) });
    toldOnce(BACKUP_CUT);
    const settled = disk();
    await boot();
    expect(disk()).toEqual(settled);
  }, LONG);

  it.each(['alone', 'in the place of one cut before the chain'])('a backup that began beside the chain, %s, and was cut after the chain had ended with its save refused: the backup stands', async (which) => {
    seedStopped();
    if (which !== 'alone') patchRegistry('a', { backupRunning: { id: BACKUP, startedAt: '2026-12-02T10:00:00.000Z' } });
    const { cm } = await manager();
    const rec = record();
    expect(cm.openChainIf('a', rec)).toBeNull();
    const refused = refuse(a => !!a.lastWork);
    let beside = '';
    await cm.runChain('a', rec, 'person', async () => {
      beside = cm.beginBackupWork('a')!.id;
      return { success: true };
    });
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(stored()).toMatchObject({ chain: { id: rec.id }, backupRunning: { id: beside } });
    vi.mocked(console.warn).mockClear();
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: beside, kind: 'backup', outcome: 'unsure', text: BACKUP_CUT });
    toldOnce(`The ${WORD} of Bot a ended.`);
  }, LONG);

  it('a start cut before the chain was opened, and neither the log file nor the end of the chain could be saved: the chain stands, as cut off', async () => {
    seedStopped();
    noteStart('2026-12-02T10:00:00.000Z');
    const rec = record();
    const m = await bootUnread();
    expect(m.cm.openChainIf('a', rec)).toBeNull();
    run.beforeRename = (from, to) => {
      const end = path.basename(to) === 'instances.json' && JSON.parse(fs.readFileSync(from, 'utf-8')).instances.a.lastWork;
      if (end || path.basename(to) === `${rec.id}.json`) throw new Error('ENOSPC: no space left on device');
    };
    await m.cm.runChain('a', rec, 'person', well);
    run.beforeRename = null;
    expect(fs.existsSync(logFile(rec.id))).toBe(false);
    patchRegistry('a', { chain: { ...rec, resumed: true } });
    expect(notes()).toEqual({ a: { owed: expect.objectContaining({ op: 'start', work: START }) } });
    vi.mocked(console.warn).mockClear();
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: rec.id, kind: KIND, outcome: 'unsure', text: CHAIN_CUT });
    toldOnce(START_CUT);
  }, LONG);

  const toldAlone = () => vi.mocked(console.warn).mock.calls.map(c => c.join(' ')).filter(l => l.includes('told here alone'));
  const alone = (text: string) => `[Init] a: one outcome is kept for each bot, so this one is told here alone: ${text}`;
  const cutWith = (change: object) => async () => {
    const rec = await cutChain();
    patchRegistry('a', { chain: { ...rec, step: 'switch', ...change } });
    return rec;
  };

  const BEFORE_IT = ['after a refused save of a backup', 'with no save refused before'] as const;
  it.each(([
    ['handed over and cut', cutWith({ resumed: true }), CHAIN_CUT],
    ['of a kind without a rule', cutWith({ kind: 'gone-kind' }), "The gone-kind of Bot a was cut off: can't confirm how it ended."],
    ['whose log file holds its real end', async () => (await unsavedEnd(badly)).rec, ENDS[1][2]],
  ] as const).flatMap(([name, make, text]) => BEFORE_IT.map(when => [name, when, make, text] as const)))("a chain %s, %s, the registry repaired after the start, then a start of the bot: its outcome stands, also after the next start of the manager, and the chain's is told in the log once it is saved", async (_name, when, make, text) => {
    seedStopped();
    const rec = await make();
    const m = await bootUnread();
    vi.mocked(console.warn).mockClear();
    const ended = fs.existsSync(logFile(rec.id));
    if (when === BEFORE_IT[0]) {
      const refused = refuse(a => !!a.lastWork);
      m.cm.endBackupWork(m.cm.beginBackupWork('a'), { file: 'a.dump' });
      refused.lift();
      expect(refused.hits).toBe(1);
    }
    expect(stored().chain.id).toBe(rec.id);
    expect(fs.existsSync(logFile(rec.id))).toBe(ended);
    expect(toldAlone()).toEqual([]);

    const told = await start(m);
    expect(toldAlone()).toEqual([alone(text)]);
    expect(fs.existsSync(logFile(rec.id))).toBe(false);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject(told);
    const settled = disk();
    const { cm } = await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(disk()).toEqual(settled);

    const own = record();
    expect(cm.openChainIf('a', own)).toBeNull();
    await cm.runChain('a', own, 'person', well);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork.id).toBe(own.id);
    expect(toldAlone()).toEqual([alone(text)]);
  }, LONG);

  it('neither the log file nor the end of a chain could be saved, then a start of the bot: its first save stores the real end, which the memory held, and takes the chain away', async () => {
    seedStopped();
    const { m, rec } = await unsavedEnd(badly);
    fs.rmSync(logFile(rec.id));
    watchWrites();
    const told = await start(m);
    const first = registryWrites()[0].data.instances.a;
    expect(first.lastWork).toMatchObject({ id: rec.id, kind: KIND, outcome: 'bad', text: ENDS[1][2] });
    expect(first).not.toHaveProperty('chain');
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject(told);
    expect(toldAlone()).toEqual([]);
  }, LONG);

  it("a cut chain that gave way to a cut start while the save was refused, then a start of the bot: the chain's outcome is told once", async () => {
    seedStopped();
    await cutWith({ resumed: true })();
    noteStart('2026-12-28T11:00:00.000Z');
    const refused = refuse(a => !!a.lastWork);
    const m = await boot();
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(toldAlone()).toEqual([alone(CHAIN_CUT)]);
    await start(m);
    expect(stored()).not.toHaveProperty('chain');
    expect(toldAlone()).toEqual([alone(CHAIN_CUT)]);
  }, LONG);

  it('a waiting chain whose note stands behind that of a cut start: its outcome has the `by` of its own note', async () => {
    seedStopped();
    const rec = record();
    patchRegistry('a', { chain: rec });
    noteStart('2026-12-28T11:00:00.000Z', { owed: { op: KIND, startedAt: rec.startedAt, work: rec.id, by: 'schedule' } });
    await boot();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(stored().lastWork).toMatchObject({ id: rec.id, by: 'schedule', outcome: 'good' });
  }, LONG);

  it('another setting saved while the end is held in memory: the record that its route sends has no chain', async () => {
    seedStopped();
    const { m, rec } = await unsavedEnd();
    const updated = m.cm.updateInstanceAutoUpdate('a', true);
    expect(stored()).toMatchObject({ autoUpdate: true, chain: { id: rec.id } });
    expect(m.cm.withoutRecordSecrets(updated)).toMatchObject({ chain: null, lastWork: { id: rec.id } });
  }, LONG);

  it('a backup ends beside a running chain whose log file cannot be looked at: the record stays until the chain ends', async () => {
    seedStopped();
    const { cm, list } = await manager();
    const rec = record();
    expect(cm.openChainIf('a', rec)).toBeNull();
    await cm.runChain('a', rec, 'person', async () => {
      const backup = cm.beginBackupWork('a');
      // A folder in its place: the read is refused with EISDIR.
      fs.mkdirSync(logFile(rec.id), { recursive: true });
      cm.endBackupWork(backup, { file: 'a.dump' });
      expect(stored()).toMatchObject({ lastWork: { kind: 'backup', outcome: 'good' }, chain: rec });
      expect(await list()).toMatchObject({ chain: { id: rec.id } });
      expect(cm.saveChainIf('a', rec.id, { step: 'switch' })).toBeNull();
      return { success: true };
    });
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: rec.id, outcome: 'good', log: true });
  }, LONG);

  /** A second chain in the place of one whose end was not saved. */
  async function openedInPlace(): Promise<{ m: Manager; old: ChainRecord; next: ChainRecord }> {
    seedStopped();
    const { m, rec: old } = await unsavedEnd();
    const next = record('first');
    expect(m.cm.saveChainIf('a', old.id, { step: 'late' })).toBe(CLOSED);
    const refused = refuse(a => a.chain?.id === next.id);
    expect(() => m.cm.openChainIf('a', next)).toThrow('ENOSPC');
    refused.lift();
    expect(registryText()).toBe(refused.before!.registry);
    watchWrites();
    expect(m.cm.openChainIf('a', next)).toBeNull();
    expect(registryWrites()).toHaveLength(1);
    // The record that goes was the last thing that named the ended work.
    expect(stored().lastWork).toMatchObject({ id: old.id, outcome: 'good', text: `The ${WORD} of Bot a ended.` });
    expect((await m.list()).lastWork).toEqual(stored().lastWork);
    expect(stored().chain).toEqual(next);
    expect((await m.list()).chain).toMatchObject({ id: next.id, kind: KIND, step: 'first' });
    const before = registryText();
    expect(m.cm.saveChainIf('a', old.id, { step: 'late' })).toBe(CLOSED);
    expect(registryText()).toBe(before);
    return { m, old, next };
  }

  it('a new chain opens in its place, and its own end takes it away', async () => {
    const { m, next } = await openedInPlace();
    expect(await m.cm.runChain('a', next, 'person', well)).toEqual({ success: true });
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: next.id, kind: KIND, outcome: 'good', text: `The ${WORD} of Bot a ended.` });
    const settled = disk();
    await boot();
    expect(resume).not.toHaveBeenCalled();
    expect(disk()).toEqual(settled);
  }, LONG);

  it('a new chain opens in its place and is cut: the next start hands over the new one alone', async () => {
    const { next } = await openedInPlace();
    await boot();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith('a', expect.objectContaining({ id: next.id, step: 'first' }));
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: next.id, outcome: 'good' });
  }, LONG);

  it('a chain whose work has not ended stays at the save of a start, and the next start of the manager hands it over', async () => {
    seedStopped();
    const m = await manager();
    const rec = record();
    expect(m.cm.openChainIf('a', rec)).toBeNull();
    expect(await m.cm.startBot('a')).toMatchObject({ success: true });
    expect(stored().lastWork).toMatchObject({ kind: 'start', outcome: 'unsure' });
    expect(m.cm.markWorkSeen('a', stored().lastWork.id)).toBe(true);
    expect(stored().chain).toEqual({ ...rec, passed: true });
    expect(await m.list()).toMatchObject({ chain: { id: rec.id } });
    await boot();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: rec.id, outcome: 'good' });
  }, LONG);
});

// ─── The four places ───

const FILE = 'daily-2026-12-20T04-00-00-000Z.dump';
const PANIC = 'PANIC:  could not locate a valid checkpoint record';
const asked = () => [...docker.calls.map(a => a.join(' ')), ...run.execCalls];
const stops = () => docker.calls.filter(a => a[0] === 'stop');

/** `free`: what the place does for a bot with no open chain. `held`: what it does while one is open. */
interface Place { name: string; seed: () => Promise<void>; free: () => Promise<void>; held: (text: string) => Promise<void> }

async function unchanged(act: () => Promise<void>): Promise<void> {
  const before = disk();
  docker.calls.length = 0;
  run.execCalls.length = 0;
  await act();
  expect(disk().registry).toBe(before.registry);
  expect(stops()).toEqual([]);
}

let volume = '';
/** The restore's step past a damaged database after the yes, under the restore's lock. */
const prepare = () => containerManager.withExternalBotOp('a', 'restore', () => prepareNewDatabase('a', FILE, true, 'restore'));
const setAside: Place = {
  name: 'a volume set aside for a restore',
  async seed() {
    await seedMain();
    answerDatabase();
    volume = stored().fleetDb.volume;
    run.volumes[volume] = 'exists';
    damageTiming.gapMs = 1;
    docker.running[CONTAINER] = true;
    const damaged = () => stored().fleetDb.volume === volume;
    login.canLogin = false;
    vi.spyOn(dbLogin, 'readBotLogin').mockImplementation(async () => ({ ok: true, login: { inRecovery: false, canLogin: false, sessions: 0 } }));
    vi.spyOn(dbLogin, 'blockBotLogin').mockResolvedValue({ ok: true } as any);
    vi.spyOn(dbLogin, 'endBotSessions').mockResolvedValue({ ok: true });
    docker.overrides.unshift(
      { match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: () => ({ ok: true, stdout: `${docker.running[CONTAINER] === true} ${damaged() && docker.running[CONTAINER] === true}\n` }) },
      { match: a => a[0] === 'inspect' && a.join(' ').includes('.RestartCount'), answer: { ok: true, stdout: '3|1|false|\n' } },
      { match: a => a[0] === 'logs', answer: { ok: true, stderr: `LOG:  starting PostgreSQL 16.4\n${PANIC}\nLOG:  database system is shut down\n` } },
    );
  },
  async free() {
    expect(await setAsideOffer('a', FILE)).toMatchObject({ question: expect.stringContaining(`Its volume ${volume} is then set aside unchanged`) });
    expect(await prepare()).toBeNull();
    expect(stored().keptSets).toMatchObject([{ by: 'restore', db: { volume } }]);
  },
  held: text => unchanged(async () => {
    expect(await setAsideOffer('a', FILE)).toEqual({ why: `The database ends with this error at every start: ${PANIC}. ${text}` });
    expect(await prepare()).toBe(text);
  }),
};

const newStart: Place = {
  name: 'Start on a new database',
  async seed() { await seedMain(); answerDatabase(); volume = stored().fleetDb.volume; },
  async free() {
    expect(await startOnNewDatabase('a')).toMatchObject({ success: true });
    expect(stored().keptSets).toMatchObject([{ db: { volume } }]);
  },
  held: text => unchanged(async () => {
    expect(await startOnNewDatabase('a')).toEqual({ success: false, status: 409, error: text });
  }),
};

const putBack: Place = {
  name: 'Put back',
  async seed() { volume = (await keptAfterStart('main')).inst.fleetDb!.volume; },
  async free() {
    expect(stored().fleetDb.volume).toBe(fwd().newVolume);
    expect(await pressBack()).toMatchObject({ success: true });
    expect(stored().fleetDb.volume).toBe(volume);
  },
  held: text => unchanged(async () => {
    expect(await pressBack()).toEqual({ success: false, status: 409, error: text });
  }),
};

let startDatabase: ReturnType<typeof vi.spyOn>;
/** Two looks at the stopped database, the second one after the minute it may be down. */
async function watchTwice(): Promise<void> {
  await dbWatch.watchDatabase('a', () => true);
  vi.mocked(Date.now).mockReturnValue(NOW + dbWatch.watchTiming.downMs);
  await dbWatch.watchDatabase('a', () => true);
}
const watch: Place = {
  name: 'the check of a stopped database',
  async seed() {
    await seedMain('a', { off: false });
    vi.spyOn(dbLogin, 'sidecarState').mockResolvedValue('stopped');
    vi.spyOn(containerManager, 'appContainerRunning').mockResolvedValue(true);
    startDatabase = vi.spyOn(containerManager, 'startFleetDbSidecar').mockResolvedValue({ success: true });
    run.volumes[stored().fleetDb.volume] = 'exists';
  },
  async free() {
    await watchTwice();
    expect(startDatabase).toHaveBeenCalledTimes(1);
  },
  held: () => unchanged(async () => {
    vi.mocked(console.warn).mockClear();
    vi.mocked(console.error).mockClear();
    await watchTwice();
    expect(startDatabase).not.toHaveBeenCalled();
    expect(dbWatch.databaseDown('a')).toBeNull();
    expect(dbLogin.sidecarState).not.toHaveBeenCalled();
    expect(vi.mocked(console.warn).mock.calls).toEqual([]);
    expect(vi.mocked(console.error).mock.calls).toEqual([]);
  }),
};

const stateCheck: Place = {
  name: 'the state check',
  async seed() {
    await seedMain();
    patchRegistry('a', { maintenance: { ...stored().maintenance, settled: false, lastError: 'the database did not answer' } });
    answerOrders();
    login.canLogin = true;
    vi.spyOn(dbLogin, 'sidecarRunning').mockResolvedValue(true);
  },
  async free() {
    await maintenance.reconcileMaintenance();
    await vi.waitFor(() => expect(stored().maintenance.settled).toBe(true), { timeout: TEST_WAIT_MS, interval: 5 });
    expect(dbLogin.blockBotLogin).toHaveBeenCalled();
    expect(login.canLogin).toBe(false);
  },
  held: () => unchanged(async () => {
    const app = vi.mocked(containerManager.appContainerRunning).mockClear();
    vi.mocked(dbLogin.sidecarRunning).mockClear();
    for (let i = 0; i < 2; i++) {
      await maintenance.reconcileMaintenance();
      expect(containerManager.isBotBusy('a')).toBeNull();
    }
    expect(asked()).toEqual([]);
    expect(app).not.toHaveBeenCalled();
    expect(dbLogin.sidecarRunning).not.toHaveBeenCalled();
    expect(dbLogin.blockBotLogin).not.toHaveBeenCalled();
    expect(login.canLogin).toBe(true);
  }),
};

const PLACES = [setAside, newStart, putBack, watch, stateCheck];

describe('M10-8 the four places that look at an open chain', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    resetSeed();
    resetBack();
    maintenance.resetMaintenanceState();
    containerManager.loadOpRecords();
    setRule(chains.chainRules);
  });
  afterEach(async () => {
    await vi.waitFor(() => expect(containerManager.activeBotOps()).toEqual([]), { timeout: TEST_WAIT_MS, interval: 5 });
    clearRegistry();
    await dbWatch.watchDatabase('a', () => true);
  });

  it.each(PLACES)('71. $name, an open chain: it is left alone, and a refusal names the work', async ({ seed, held }) => {
    await seed();
    expect(containerManager.openChainIf('a', record())).toBeNull();
    await held(openText(WORD));
  }, LONG);

  it.each(PLACES)('71. $name, the same bot without a chain: it goes on', async ({ seed, free }) => {
    await seed();
    await free();
  }, LONG);

  /** The chain's work ended here and the save of its end was refused, so the record still stands on the disk. */
  async function endUnsaved(): Promise<ChainRecord> {
    const rec = record();
    expect(containerManager.openChainIf('a', rec)).toBeNull();
    const refused = refuse(a => a.lastWork?.id === rec.id);
    expect(await containerManager.runChain('a', rec, 'person', well)).toEqual({ success: true });
    refused.lift();
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before!.registry);
    expect(stored().chain).toEqual(rec);
    return rec;
  }

  it.each(PLACES)("69. $name, after the save of the chain's end was refused: it goes on", async ({ seed, free }) => {
    await seed();
    await endUnsaved();
    await free();
  }, LONG);

  it("69. the list, after the save of the chain's end was refused: chain is null", async () => {
    await seedMain();
    const rec = await endUnsaved();
    const bot = await listOf(createBotRoutes);
    expect(bot).toHaveProperty('chain', null);
    expect(bot.lastWork).toMatchObject({ id: rec.id, text: `The ${WORD} of Bot a ended.${NOT_SAVED}` });
    for (const inst of [containerManager.getBot('a')!, containerManager.getAllBots()[0], containerManager.listedBots()![0]]) expect(inst.chain ?? null).toBeNull();
  }, LONG);
});

describe('M10-8 70. two bots with a cut chain', () => {
  it.each([['a', 'b'], ['b', 'a']])('the rule of bot %s rejects: both are called, that one ends bad and bot %s ends good', async (failing, other) => {
    for (const id of ['a', 'b']) seedStopped(id);
    const { cm } = await manager();
    const recs: Record<string, ChainRecord> = { a: record(), b: record() };
    for (const id of ['a', 'b']) expect(cm.openChainIf(id, recs[id])).toBeNull();
    resume.mockImplementation(async (id) => { if (id === failing) throw new Error('the dump was gone'); return { success: true }; });
    vi.mocked(console.error).mockClear();
    await boot();
    expect(resume.mock.calls.map(([id, rec]) => [id, rec.id]).sort()).toEqual([['a', recs.a.id], ['b', recs.b.id]]);
    expect(stored(failing).lastWork).toMatchObject({ id: recs[failing].id, kind: KIND, outcome: 'bad', text: `The ${WORD} of Bot ${failing} did not end well: the dump was gone` });
    expect(stored(other).lastWork).toMatchObject({ id: recs[other].id, kind: KIND, outcome: 'good', text: `The ${WORD} of Bot ${other} ended.` });
    for (const id of ['a', 'b']) expect(stored(id)).not.toHaveProperty('chain');
    const lines = vi.mocked(console.error).mock.calls.map(c => c.map(String).join(' '));
    expect(lines.some(l => new RegExp(`^\\[\\w+\\] .*\\b${failing}\\b.*the dump was gone`).test(l))).toBe(true);

    const settled = disk();
    await boot();
    expect(resume).toHaveBeenCalledTimes(2);
    expect(disk()).toEqual(settled);
  }, LONG);
});

describe('M10-8 72. chainRefusal', () => {
  const inst = (chain?: ChainRecord) => ({ id: 'a', displayName: 'Bot a', ...(chain ? { chain } : {}) }) as InstanceConfig;
  beforeEach(() => { setRule(chains.chainRules); });

  it("null with no chain and with the chain's own id; the text with another id and with none", () => {
    const rec = record();
    expect(chains.chainRefusal(inst())).toBeNull();
    expect(chains.chainRefusal(inst(), rec.id)).toBeNull();
    expect(chains.chainRefusal(inst(rec), rec.id)).toBeNull();
    expect(chains.chainRefusal(inst(rec), record().id)).toBe(openText(WORD));
    expect(chains.chainRefusal(inst(rec))).toBe(openText(WORD));
    expect(chains.chainOpenText(rec)).toBe(openText(WORD));
  });

  it('a kind without a rule is named as it is', () => {
    expect(chains.chainRefusal(inst(record('copy', 'gone-kind')))).toBe(openText('gone-kind'));
  });
});

describe('M10-8 73. a start of the manager that has nothing to store, or cannot', () => {
  it('nothing was cut: it writes nothing', async () => {
    seedStopped();
    const { cm } = await manager();
    expect(await cm.startBot('a')).toMatchObject({ success: true });
    const before = disk();
    expect(JSON.parse(before.registry).instances.a.lastWork).toMatchObject({ kind: 'start', outcome: 'unsure' });
    for (let i = 0; i < 2; i++) {
      watchWrites();
      await boot();
      expect(writes).toEqual([]);
      expect(disk()).toEqual(before);
    }
  }, LONG);

  it('a chain ended and was saved before it: it writes nothing and calls no rule', async () => {
    seedStopped();
    const { cm } = await manager();
    const rec = record();
    expect(cm.openChainIf('a', rec)).toBeNull();
    expect(await cm.runChain('a', rec, 'person', well)).toEqual({ success: true });
    const before = disk();
    watchWrites();
    await boot();
    expect(writes).toEqual([]);
    expect(disk()).toEqual(before);
    expect(resume).not.toHaveBeenCalled();
  }, LONG);

  it('a chain was cut and the registry does not read: nothing is written, and the start where it reads hands the chain over', async () => {
    seedStopped();
    const rec = await cutChain();
    const good = registryText();
    fs.writeFileSync(registryPath(), '{');
    const before = disk();
    watchWrites();
    await boot();
    expect(writes).toEqual([]);
    expect(disk()).toEqual(before);
    expect(resume).not.toHaveBeenCalled();

    fs.writeFileSync(registryPath(), good);
    expect(stored().chain).toEqual({ ...rec, step: 'switch' });
    await boot();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith('a', expect.objectContaining({ id: rec.id, step: 'switch' }));
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ id: rec.id, kind: KIND, outcome: 'good', text: `The ${WORD} of Bot a ended.` });
  }, LONG);
});
