import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14, cases 62 to 69, 76, 81 to 83, 85 and 88: a stop of the manager cuts a save between two of its writes, in its build
// or around its start. A cut is a copy of the disk and of docker at that point; the save then runs out, the copy is put
// back, and the calls of the manager's start run over it. The cases on a version run over the real git clone of nm92-bot.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-cut-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, clone: false, hooks: [] as string[], onCheck: null as null | (() => void) };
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
    verifyComposeProjectRunning: async () => { h.onCheck?.(); return { allRunning: true, problems: [] }; },
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('simple-git', async (importOriginal) => {
  const real: any = await importOriginal();
  const make = (...args: unknown[]) => {
    if (h.clone) return real.simpleGit(...args);
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const { SMDB } = await import('./migrate-fake');
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  const getSource = (id: string) => (id === 'src1' ? { id, url: SMDB, branch: 'main', lastCommitHash: h.head, lastChecked: '2026-12-22T00:00:00.000Z' } : null);
  const made: Record<string, (...args: any[]) => unknown> = {
    getSource, getAllSources: () => [getSource('src1')], sourceHoldsCommit: async () => true,
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
  return { ...real, ...Object.fromEntries(Object.entries(made).map(([name, fn]) => [name, (...args: any[]) => (h.clone ? (real as any)[name] : fn)(...args)])) };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_inst: unknown, action: string, _method: string, body: any) => {
    if (action !== 'maintenance') return { ok: true, status: 200, body: { success: true } };
    const { fake } = await import('./nm72-fake');
    if (fake.containers['b1-app-1']?.state !== 'running') return { ok: false, error: 'connect ECONNREFUSED' };
    h.hooks.push(body.state);
    return { ok: true, status: 200, body: { success: true, saved: true, restarting: true } };
  },
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import { format } from 'util';
import YAML from 'yaml';
import * as casaosApi from '../../src/casaos/api';
import * as configFileManager from '../../src/config/configFileManager';
import { redactSecrets } from '../../src/config/secretText';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { cutOpBadges, cutOpText } from '../../src/cli/tui/dbtext';
import { workNow } from '../../src/cli/tui/one/words';
import { forgetReport } from '../../src/instance/botReport';
import { chainOpenText, resumeChains } from '../../src/instance/chain';
import { saveChanges } from '../../src/instance/changeChain';
import { checkChanges } from '../../src/instance/changes';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as maintenance from '../../src/instance/maintenance';
import * as pcsProcessing from '../../src/templates/pcsProcessing';
import { m, resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { buildBench } from './nm86-bot';
import { cutBench } from './nm86-cut';
import { git, goingBackBench } from './nm92-bot';

const bench = buildBench(h);
const { stored, services, botCompose, deployedCompose, reset, writeBot, runningBot, online } = bench;
const cut = cutBench(h);
const back = goingBackBench(h);

const LONG = 60_000;
const P = '/app/settings.json';
const OLD = '{"key":"one"}';
const NEW = '{"key":"two"}';
const registryFile = path.join(h.dir, 'instances.json');
const CUT = "Can't confirm which of your last changes to B1 are saved: the manager stopped while it saved them. Open its settings and save again what is missing.";
/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;

let afterWrite: ((name: string, b1: any) => void) | null = null;
let refuse: ((name: string, b1: any, all: any) => boolean) | null = null;
let written = 0;
let printed: string[] = [];

const env = () => envManager.getEnvVars('b1');
const environment = () => services().app.environment as Record<string, string>;
const body = () => configFileManager.getConfigFiles('b1')[0]?.body;
const web = { webAuth: 'public' };
const change = (over: Record<string, unknown> = {}) => ({ settings: { LOG_LEVEL: 'debug', API_KEY: 'a-new-secret' }, files: [{ path: P, body: NEW, was: configFileManager.textHash(OLD) }], ...over });

async function neverBuilt(over: Record<string, unknown> = {}): Promise<void> {
  writeBot(false, over);
  await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', COLOUR: 'red', DISCORD_TOKEN: 'the-old-token' } });
  configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }]);
}
async function running(): Promise<void> {
  await neverBuilt();
  await runningBot(false);
}
async function stopped(): Promise<void> {
  await running();
  expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
}

type Write = 'the chain' | 'the settings files' | 'the settings';
const IS: Record<Write, (name: string, b1: any) => boolean> = {
  'the chain': (name, b1) => name === 'instances.json' && b1?.chain?.step === 'save',
  'the settings files': name => name === 'configFiles.json',
  'the settings': name => name === 'storage.json',
};
/** The save of the registry that stores the changes: with it goes the next step of the chain. */
const theStore = (name: string, b1: any) => name === 'instances.json' && !!b1?.chain && b1.chain.step !== 'save';

/** Saves the changes and leaves disk and docker as they stood right after this write. */
async function cutAfter(write: Write, changes: unknown): Promise<void> {
  afterWrite = (name, b1) => { if (IS[write](name, b1)) cut.takeCut(); };
  expect(await saveChanges('b1', changes)).toMatchObject({ status: 200 });
  await cut.idle();
  afterWrite = null;
  cut.putBack();
  expect(stored().chain).toMatchObject({ kind: 'changes', step: 'save' });
}
/** The manager's start, which neither builds nor starts anything. */
async function boot(): Promise<void> {
  const from = fake.calls.length;
  await cut.boot();
  await cut.idle();
  expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
}
/** One more start of the manager finds nothing to do. */
async function expectSettled(): Promise<void> {
  const before = [written, fs.readFileSync(registryFile, 'utf-8'), structuredClone(fake.containers)];
  await boot();
  expect([written, fs.readFileSync(registryFile, 'utf-8'), fake.containers]).toEqual(before);
}
function expectEnded(outcome: 'good' | 'unsure', text: string): void {
  expect(stored().lastWork).toMatchObject({ kind: 'changes', by: 'person', outcome, text });
  expect(stored()).not.toHaveProperty('chain');
}

/** The app has these settings and nothing waits: the save itself started it. */
async function expectUsed(settings: Record<string, string>): Promise<void> {
  expect(stored()).not.toHaveProperty('pendingApply');
  expect(stored().lastWork).toMatchObject({ kind: 'changes', waits: true });
  await online();
  expect(JSON.parse(fake.containers['b1-app-1'].def).environment).toMatchObject(settings);
}

beforeAll(() => fs.mkdirSync(h.repo, { recursive: true }));
beforeEach(() => {
  printed = [];
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation((...args) => { printed.push(format(...args)); });
  afterWrite = null;
  refuse = null;
  Object.assign(h, { clone: false, repo: path.join(h.dir, 'repo'), hooks: [], onCheck: null });
  reset();
  cut.forgetCut();
  for (const left of ['active-ops.json', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const name = path.basename(String(file));
    const all = String(file) === registryFile ? JSON.parse(String(data)).instances : null;
    const b1 = all && all.b1;
    if (refuse?.(name, b1, all)) throw new Error('ENOSPC: no space left on device, write');
    write(file, data, ...rest);
    written++;
    afterWrite?.(name, b1);
  });
});
afterEach(async () => {
  afterWrite = null;
  refuse = null;
  await cut.idle();
  vi.restoreAllMocks();
});
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  cut.removeCut();
});

describe('M10-14 62: a save that a stop of the manager cuts', () => {
  it.each<[Write, string, string]>([
    ['the chain', OLD, 'info'],
    ['the settings files', NEW, 'info'],
    ['the settings', NEW, 'debug'],
  ])("after %s, on a running bot: can't confirm, the mark stands, the two copies of a setting agree, and nothing is built or started", async (write, text, level) => {
    await running();
    await cutAfter(write, change(web));
    expect(stored()).not.toHaveProperty('pendingApply');
    await boot();
    expectEnded('unsure', CUT);
    expect(stored()).toMatchObject({ pendingApply: true, envVars: { LOG_LEVEL: level, COLOUR: 'red' } });
    expect(stored()).not.toHaveProperty('webAuth');
    expect([body(), env().LOG_LEVEL]).toEqual([text, level]);
    expect(containerManager.settingsApart('b1')).toEqual([]);
    await expectSettled();
  }, LONG);

  it.each<[string, () => Promise<void>, string[], true | undefined]>([
    ['a stopped bot gets no mark', stopped, [], undefined],
    ['docker says nothing: the bot may run, so it gets the mark', running, ['ps'], true],
  ])('after the settings, %s', async (_what, bot, silent, mark) => {
    await bot();
    await cutAfter('the settings', change());
    fake.silent = silent;
    await boot();
    expectEnded('unsure', CUT);
    expect(stored().pendingApply).toBe(mark);
    expect(stored().envVars.LOG_LEVEL).toBe('debug');
  }, LONG);

  it('after the record, a stopped bot with a settings file that is on and no longer decrypts: the end is the one that the save would have had', async () => {
    const Q = '/app/second.json';
    await neverBuilt();
    configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }, { path: Q, body: 'A' }]);
    await runningBot(false);
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    const store = path.join(h.dir, 'bots', 'b1', 'env', 'configFiles.json');
    const files = JSON.parse(fs.readFileSync(store, 'utf-8')).files.map((f: any) => (f.path === Q ? { ...f, body: 'v2:00:00:00' } : f));
    fs.writeFileSync(store, JSON.stringify({ files }));
    afterWrite = (name, b1) => { if (theStore(name, b1)) cut.takeCut(); };
    expect(await saveChanges('b1', { settings: { LOG_LEVEL: 'debug' } })).toMatchObject({ status: 200 });
    await cut.idle();
    afterWrite = null;
    cut.putBack();
    expect(stored().chain).toMatchObject({ step: 'saved' });
    await boot();
    expectEnded('good', `Your changes are saved. The stored text of ${Q} no longer decrypts. Until every such file has its text again, is turned off or is removed, a start leaves out all settings files of B1 and a build fails. B1 uses any other change from its next start.`);
    await expectSettled();
  }, LONG);

  it('a second time, inside the run after the first cut: it is not run again', async () => {
    await running();
    await cutAfter('the settings', change());
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    reg.instances.b1.chain.resumed = true;
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    await boot();
    expectEnded('unsure', "The use of the saved changes of B1 was cut off: can't confirm how it ended.");
  }, LONG);
});

describe('M10-14 76: a cut between the settings and the record', () => {
  const changes = { settings: { LOG_LEVEL: 'debug' }, removed: ['COLOUR'] };
  const composes = () => [...new Set([botCompose(), deployedCompose()])].filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf-8'));
  async function expectInUse(): Promise<void> {
    expect(await containerManager.restartBot('b1')).not.toHaveProperty('notApplied');
    await online();
    expect(environment()).toMatchObject({ LOG_LEVEL: 'debug' });
    expect(environment()).not.toHaveProperty('COLOUR');
    expect(stored()).not.toHaveProperty('pendingApply');
  }
  const agree = () => {
    expect(env()).toMatchObject({ LOG_LEVEL: 'debug' });
    expect(env()).not.toHaveProperty('COLOUR');
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'debug' });
    expect(stored().envVars).not.toHaveProperty('COLOUR');
    for (const text of composes()) expect(text).not.toContain('COLOUR');
  };

  it.each(['docker', 'casaos'] as const)("the manager's start brings both copies and the compose files in line, and a Restart gives them to the container (%s)", async (mode) => {
    h.mode = mode;
    await running();
    await cutAfter('the settings', changes);
    expect([env().LOG_LEVEL, stored().envVars.LOG_LEVEL, stored().envVars.COLOUR]).toEqual(['debug', 'info', 'red']);
    await boot();
    expectEnded('unsure', CUT);
    agree();
    await expectInUse();
  }, LONG);

  it('the save of that is refused: it is logged, and the next save of another setting does it', async () => {
    await running();
    await cutAfter('the settings', changes);
    refuse = (name, b1) => name === 'instances.json' && !!b1?.pendingApply;
    await boot();
    refuse = null;
    expectEnded('unsure', CUT);
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'info', COLOUR: 'red' });
    expect(printed.filter(l => /^\[Error\] b1: a save was cut, .*ENOSPC/.test(l))).toHaveLength(1);
    expect(await saveChanges('b1', { settings: { MOOD: 'calm' } })).toMatchObject({ status: 200, body: { need: 'start' } });
    await cut.idle();
    agree();
    await expectInUse();
    expect(environment()).toMatchObject({ MOOD: 'calm' });
  }, LONG);

  it('the same, and the next save puts the setting into the container by itself and takes the removed one out', async () => {
    await running();
    await cutAfter('the settings', changes);
    refuse = (name, b1) => name === 'instances.json' && !!b1?.pendingApply;
    await boot();
    refuse = null;
    const container = fake.containers['b1-app-1'].created;
    expect(await saveChanges('b1', { settings: { MOOD: 'calm' } })).toMatchObject({ status: 200, body: { need: 'start' } });
    await cut.idle();
    agree();
    await expectUsed({ LOG_LEVEL: 'debug', MOOD: 'calm' });
    expect(fake.containers['b1-app-1'].created).toBeGreaterThan(container);
    expect(JSON.parse(fake.containers['b1-app-1'].def).environment).not.toHaveProperty('COLOUR');
  }, LONG);

  it('a secret among the settings, and the save of that is refused: the next save, an empty one, does what the log promised', async () => {
    await running();
    await cutAfter('the settings', { ...changes, settings: { ...changes.settings, API_KEY: 'a-new-secret' } });
    refuse = (name, b1) => name === 'instances.json' && !!b1?.pendingApply;
    await boot();
    refuse = null;
    expectEnded('unsure', CUT);
    expect(printed.filter(l => /^\[Error\] b1: a save was cut, .*; the next save tries again: /.test(l))).toHaveLength(1);
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'info', COLOUR: 'red' });
    expect(await saveChanges('b1', {})).toMatchObject({ status: 200, body: { need: 'start' } });
    await cut.idle();
    agree();
    await expectUsed({ LOG_LEVEL: 'debug', API_KEY: 'a-new-secret' });
  }, LONG);

  it.each<[string, () => Promise<void>, true | undefined]>([['a running bot has the mark', running, true], ['a stopped bot gets none, since its next start reads the stores', stopped, undefined]])("the env store does not read at the manager's start: can't confirm, the record and the damaged file stay as they are, and %s", async (_what, bot, mark) => {
    await bot();
    await cutAfter('the settings', changes);
    const file = path.join(h.dir, 'bots', 'b1', 'env', 'storage.json');
    const [whole, compose] = [fs.readFileSync(file, 'utf-8'), fs.readFileSync(deployedCompose(), 'utf-8')];
    fs.writeFileSync(file, '{');
    await boot();
    expectEnded('unsure', CUT);
    expect(stored().pendingApply).toBe(mark);
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'info', COLOUR: 'red' });
    expect([fs.readFileSync(file, 'utf-8'), fs.readFileSync(deployedCompose(), 'utf-8')]).toEqual(['{', compose]);
    expect(await saveChanges('b1', {})).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^The env store cannot be read .* Nothing was saved\.$/) } });
    fs.writeFileSync(file, whole);
    expect(await saveChanges('b1', {})).toMatchObject({ status: 200, body: { opId: expect.any(String) } });
    await cut.idle();
    agree();
  }, LONG);

  it('a secret, and every save of the mark is refused: the next save uses the setting, though no store shows that something waits', async () => {
    await running();
    const secret = { settings: { API_KEY: 'a-new-secret' } };
    await cutAfter('the settings', secret);
    refuse = (name, b1) => name === 'instances.json' && !!b1?.pendingApply;
    await boot();
    refuse = null;
    expectEnded('unsure', CUT);
    expect(stored()).not.toHaveProperty('pendingApply');
    expect(environment()).not.toHaveProperty('API_KEY');
    expect(await saveChanges('b1', secret)).toMatchObject({ status: 200, body: { need: 'start' } });
    await cut.idle();
    await expectUsed({ API_KEY: 'a-new-secret' });
  }, LONG);

  it('the mode key that the env store alone has, with another value: the record gets it', async () => {
    writeBot(true);
    await runningBot(true);
    expect(stored().envVars).not.toHaveProperty('DATA_BACKEND');
    await cutAfter('the settings', { settings: { DATA_BACKEND: 'file' }, accept: ['version', 'unsaved'] });
    expect([env().DATA_BACKEND, stored().envVars.DATA_BACKEND]).toEqual(['file', undefined]);
    await boot();
    expectEnded('unsure', CUT);
    expect(stored().envVars.DATA_BACKEND).toBe('file');
    expect(containerManager.settingsApart('b1')).toEqual([]);
  }, LONG);

  it('a compose file that cannot be changed: the record keeps the setting that is still in it, and the bot has the mark', async () => {
    await running();
    await cutAfter('the settings', changes);
    fs.appendFileSync(deployedCompose(), 'x-note: *nowhere\n');
    const text = fs.readFileSync(deployedCompose(), 'utf-8');
    await boot();
    expectEnded('unsure', CUT);
    expect(stored()).toMatchObject({ pendingApply: true, envVars: { LOG_LEVEL: 'info', COLOUR: 'red' } });
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toBe(text);
  }, LONG);
});

describe('M10-14: the mark Not applied, saved on the record or kept in memory', () => {
  const secret = { settings: { API_KEY: 'a-new-secret' } };
  const marks = (b1: any) => !!b1?.pendingApply;
  const listed = () => containerManager.withoutRecordSecrets(containerManager.getBot('b1'))!.pendingApply;
  const asked = async () => (await checkChanges('b1', {})).body;
  /** The record of the save and the put-back of the settings are refused, so a secret stays in the env store alone. */
  async function savedInPart(value = 'a-new-secret'): Promise<void> {
    let seen = 0;
    refuse = (name, b1) => theStore(name, b1) || (name === 'storage.json' && ++seen === 2);
    expect(await saveChanges('b1', { settings: { API_KEY: value } })).toMatchObject({ status: 500 });
    await cut.idle();
    refuse = null;
    expect(env()).toHaveProperty('API_KEY', value);
  }
  async function savedWhole(): Promise<void> {
    await savedAlone({ settings: { API_KEY: 'an-earlier-secret' } });
  }
  /** The start of the save fails before it reaches the container, so the changes wait. */
  async function savedAlone(changes: unknown): Promise<void> {
    fake.upFail = /./;
    expect(await saveChanges('b1', changes)).toMatchObject({ status: 200 });
    await cut.idle();
    fake.upFail = null;
  }
  type Kind = 'a saved mark' | 'a mark in memory';
  const KINDS: Array<[Kind]> = [['a saved mark'], ['a mark in memory']];
  async function marked(kind: Kind, bot = running): Promise<void> {
    await bot();
    await (kind === 'a saved mark' ? savedWhole() : savedInPart());
    expect([stored().pendingApply, listed()]).toEqual([kind === 'a saved mark' ? true : undefined, true]);
    expect(await asked()).toMatchObject({ need: 'start', waits: true });
  }
  const none = async () => {
    expect([stored().pendingApply, listed()]).toEqual([undefined, false]);
    expect(await asked()).toMatchObject({ need: 'none', waits: false });
  };
  const onRecord = async (need: string) => {
    expect([stored().pendingApply, listed()]).toEqual([true, true]);
    expect(await asked()).toMatchObject({ need, waits: true });
  };

  it.each(KINDS)('a save that stores the mark, over %s: it is saved, and an empty request needs a start', async (kind) => {
    await marked(kind);
    await savedAlone({ settings: { MOOD: 'calm' } });
    await onRecord('start');
  }, LONG);

  it.each<[string, boolean]>([['no mark', false], ['a saved mark', true]])('a save whose write of the mark is refused, over %s: the mark stands, and an empty request needs a start', async (_what, before) => {
    await running();
    if (before) await savedWhole();
    await savedInPart();
    expect([stored().pendingApply, listed()]).toEqual([before || undefined, true]);
    expect(await asked()).toMatchObject({ need: 'start', waits: true });
  }, LONG);

  it('a save whose write of the mark is refused, over a mark in memory: it stays there, and an empty request needs a start', async () => {
    await marked('a mark in memory');
    await savedInPart('another-secret');
    expect([stored().pendingApply, listed()]).toEqual([undefined, true]);
    expect(await asked()).toMatchObject({ need: 'start', waits: true });
  }, LONG);

  it.each(KINDS)('a save whose write of the mark is refused and whose stores are put back, over %s: it stays as it was, and an empty request needs a start', async (kind) => {
    await marked(kind);
    const before = stored().pendingApply;
    refuse = theStore;
    expect(await saveChanges('b1', { settings: { API_KEY: 'another-secret' } })).toMatchObject({ status: 500 });
    await cut.idle();
    refuse = null;
    expect([stored().pendingApply, listed()]).toEqual([before, true]);
    expect(await asked()).toMatchObject({ need: 'start', waits: true });
  }, LONG);

  it('a save whose write of the mark is refused and whose stores are put back, over no mark: there is none', async () => {
    await running();
    refuse = (name, b1) => name === 'instances.json' && marks(b1);
    expect(await saveChanges('b1', secret)).toMatchObject({ status: 500 });
    await cut.idle();
    refuse = null;
    await none();
  }, LONG);

  it.each<[string, boolean, boolean]>([
    ['its second write of the mark is good, over no mark: it is saved, and nothing is kept in memory', false, false],
    ['its second write of the mark is good, over a saved mark: it stays, and nothing is kept in memory', true, false],
    ['both of its writes of the mark are refused, over no mark: it is kept in memory', false, true],
    ['both of its writes of the mark are refused, over a saved mark: it stays', true, true],
  ])('the rule for a cut save, %s; an empty request needs a start', async (_what, before, both) => {
    await running();
    if (before) await savedWhole();
    await cutAfter('the settings', secret);
    const remember = vi.spyOn(containerManager, 'rememberMark');
    let seen = 0;
    // The write that hands the chain to its rule comes first and has a saved mark in it too.
    refuse = (name, b1) => name === 'instances.json' && b1?.chain?.step === 'save' && marks(b1) && !!stored().chain.resumed && (both || ++seen === 1);
    await boot();
    refuse = null;
    expectEnded('unsure', CUT);
    expect(printed.filter(l => l.startsWith('[Error] b1: a save was cut, '))).toEqual([`[Error] b1: a save was cut, and its settings could not be brought in line; the next save tries again: ${Array(both ? 2 : 1).fill('ENOSPC: no space left on device, write').join('; ')}`]);
    expect(remember.mock.calls).toEqual(both ? [['b1']] : []);
    expect([stored().pendingApply, listed()]).toEqual([before || !both || undefined, true]);
    expect(await asked()).toMatchObject({ need: 'start', waits: true });
  }, LONG);

  it.each(KINDS)('a start of a bot without settings files, over %s, that leaves nothing out: the mark ends, and an empty request needs nothing', async (kind) => {
    await marked(kind, async () => {
      await neverBuilt();
      configFileManager.setConfigFiles('b1', []);
      await runningBot(false);
    });
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    await online();
    expect(stored()).not.toHaveProperty('filesInUse');
    await none();
  }, LONG);

  describe.each(KINDS)('over %s', (kind) => {
    beforeEach(() => marked(kind), LONG);

    it('a start that docker confirms and that leaves nothing out: the mark ends, and an empty request needs nothing', async () => {
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
      await online();
      expect(environment()).toHaveProperty('API_KEY');
      await none();
    }, LONG);

    it('a start that leaves out what only a build brings in: the mark is saved, and an empty request needs the build', async () => {
      containerManager.updateInstanceWebAuth('b1', 'public');
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true, notApplied: [expect.any(String)] });
      await online();
      await onRecord('build');
    }, LONG);

    it('a start after which docker is silent: the mark is saved, and an empty request needs a start', async () => {
      fake.onUp = () => { fake.silent = ['ps']; };
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true, warning: expect.stringContaining('docker did not answer') });
      fake.silent = [];
      await online();
      await onRecord('start');
    }, LONG);

    it("a start that can't confirm that every change is in use: it says so, the mark is saved, and an empty request needs a build", async () => {
      const { 'x-dbm-built': _dropped, ...compose } = YAML.parse(fs.readFileSync(deployedCompose(), 'utf-8'));
      fs.writeFileSync(deployedCompose(), YAML.stringify(compose));
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true, warning: expect.stringContaining("can't confirm that every saved change is in use: no build has recorded what it used") });
      await online();
      await onRecord('build');
    }, LONG);

    it('a start that fails while the app runs on: the mark is saved, and an empty request needs a start', async () => {
      fake.upFail = /./;
      expect(await containerManager.startBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('compose up failed') });
      fake.upFail = null;
      await onRecord('start');
    }, LONG);

    it('a build of a bot that is down: the mark ends, and an empty request needs nothing once it runs again', async () => {
      for (const [name, c] of Object.entries(fake.containers)) if (c.state === 'running') delete fake.containers[name];
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
      expect([stored().pendingApply, listed()]).toEqual([undefined, false]);
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
      await online();
      await none();
    }, LONG);

    it('an order to leave Maintenance, which starts nothing: it says that a change still waits', async () => {
      vi.spyOn(maintenance, 'runOrderInOp').mockResolvedValue({ settled: true, text: '', ran: true, runs: true } as any);
      const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
      reg.instances.b1.maintenance = { state: 'maintenance', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', held: { state: 'yes' } };
      fs.writeFileSync(registryFile, JSON.stringify(reg));
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true, warning: expect.stringContaining('a change still waits to be applied') });
      expect(listed()).toBe(true);
    }, LONG);
  });
});

describe('M10-14: the words for a save in the terminal program', () => {
  it('"saving now" while it runs, and "A save of changes" for one that a restart cut', () => {
    const cutOp = { op: 'changes', startedAt: '2026-12-30T10:00:00.000Z' };
    expect(workNow('changes')).toBe('saving now');
    expect(cutOpText(cutOp, () => 'today')).toMatch(/^A save of changes started today was running when the manager restarted/);
    expect(cutOpBadges({ id: 'b1', cutOp } as any, () => 'today')[0].text).toBe('Save of changes cut by restart');
  });
});

describe('M10-14: settings that an open migration holds', () => {
  it('two copies of one that differ do not make an empty request a work, and stay as they are', async () => {
    await stopped();
    envManager.setEnvVars('b1', { PGPORT: '5433' });
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    reg.instances.b1.migrate = { to: 'postgres', from: 'file', destination: null, companion: false, jobId: 'j1', jobIds: ['j1'], posted: false, started: 0, kept: 0, phase: 'waiting', loginOpened: false, sharers: [], sharersStopped: [], openedAt: '2026-12-22T00:00:00.000Z' };
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    expect(containerManager.settingsApart('b1')).toEqual(['PGPORT']);
    const from = written;
    expect(await saveChanges('b1', {})).toEqual({ status: 200, body: { success: true, need: 'none', saved: { settings: [], removed: [], files: [] } } });
    expect(written).toBe(from);
  }, LONG);
});

describe('M10-14: a bot whose env store is gone', () => {
  it('its record has the only copy of the plain settings: a save keeps them and gives them to the new store', async () => {
    await running();
    fs.rmSync(path.join(h.dir, 'bots', 'b1', 'env', 'storage.json'));
    expect(await saveChanges('b1', { settings: { MOOD: 'calm' }, removed: ['COLOUR'] })).toMatchObject({ status: 200 });
    await cut.idle();
    const left = { DATA_BACKEND: 'file', LOG_LEVEL: 'info', MOOD: 'calm' };
    expect([stored().envVars, env()]).toEqual([left, left]);
  }, LONG);
});

describe('M10-14: what a partly stored save leaves for the next one', () => {
  it('a secret alone that stayed after a refused put-back: it is told as saved, and an empty request puts it into the container', async () => {
    await running();
    let seen = 0;
    refuse = (name, b1) => theStore(name, b1) || (name === 'storage.json' && ++seen === 2);
    const r = await saveChanges('b1', { settings: { API_KEY: 'a-new-secret' } });
    await cut.idle();
    refuse = null;
    expect(r).toMatchObject({ status: 500, body: { success: false, saved: { settings: ['API_KEY'] }, notSaved: { settings: [] } } });
    const text = 'Your changes are saved, but the save could not be finished: ENOSPC: no space left on device, write. Save again.';
    expect(r.body).toHaveProperty('error', text);
    expect(stored().lastWork).toMatchObject({ outcome: 'bad', text });
    expect(stored()).not.toHaveProperty('pendingApply');
    expect(await saveChanges('b1', {})).toMatchObject({ status: 200, body: { need: 'start' } });
    await cut.idle();
    await expectUsed({ API_KEY: 'a-new-secret' });
    expect(await saveChanges('b1', {})).toMatchObject({ status: 200, body: { need: 'none' } });
  }, LONG);

  it('plain settings alone: none is told as saved, and the text says that the bot still gets what it had before', async () => {
    await running();
    let seen = 0;
    refuse = (name, b1) => theStore(name, b1) || (name === 'storage.json' && ++seen === 2);
    const r = await saveChanges('b1', { settings: { LOG_LEVEL: 'debug' }, removed: ['COLOUR'] });
    await cut.idle();
    refuse = null;
    expect(r.body).toHaveProperty('error', 'Your changes are not saved whole. Not saved: LOG_LEVEL and the removal of COLOUR. The settings show the change of LOG_LEVEL and COLOUR already, but B1 still gets what it had before. The reason: ENOSPC: no space left on device, write. Save again.');
  }, LONG);

  it('a compose file with a syntax error, of which a parser can read a part: it is not written over, and nothing is saved', async () => {
    await running();
    const text = `${fs.readFileSync(deployedCompose(), 'utf-8')}x-note: "no end\n`;
    fs.writeFileSync(deployedCompose(), text);
    const r = await saveChanges('b1', { removed: ['COLOUR'], accept: ['version'] });
    await cut.idle();
    expect(r).toMatchObject({ status: 500, body: { error: expect.stringMatching(/^Nothing was saved: \S*docker-compose\.yml could not be changed\.$/) } });
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toBe(text);
    expect([env().COLOUR, stored().envVars.COLOUR]).toEqual(['red', 'red']);
  }, LONG);

  it('a typed text with half a character is refused, since the env store would hold another one', async () => {
    await running();
    expect(await saveChanges('b1', { settings: { API_KEY: 'half \ud800 of it' } })).toMatchObject({ status: 400, body: { problems: [{ key: 'API_KEY' }] } });
    expect(env()).not.toHaveProperty('API_KEY');
    expect(redactSecrets('not half \ud800 of it', ['half \ud800 of it'])).toBe('not ***');
  }, LONG);
});

// ─── The use of the saved changes, cut ───

describe('M10-14D: a cut in the use of the saved changes', () => {
  const IMAGE = 'example/bot:1';
  const { commits, app, runs, builtCommits, patchRecord, moveOrigin } = back;
  /** Every up but one of the database alone. */
  const upsOfApp = (from: number) => fake.calls.slice(from).filter(c => /^compose .* up /.test(c) && !/ [\w-]*postgres$/.test(c));
  const fork = path.join(h.dir, 'fully-modular-discord-bot');
  const forkClone = path.join(h.dir, 'fork-clone');
  let forkHead = '';

  const WITH = 'Your changes are saved and B1 was restarted with them.';
  const STARTED = 'Your changes are saved and B1 was started with them.';
  const WAITS = ' The manager waits until it says that it is online, 10 minutes at most.';
  const UNSEEN = " The manager can't see whether it answers in Discord.";
  const PASSED = "Your changes are saved. The manager stopped before it had used them all, and B1 was worked on since, so nothing more was done. Can't confirm that B1 uses them all. Restart B1 to use them.";
  const CUT_OFF = "The use of the saved changes of B1 was cut off: can't confirm how it ended.";
  const OPEN = 'Its use of the saved changes has not ended. Wait for it; once nothing works on this bot or on its database, the manager goes on with it or ends it by itself within a minute, unless its disk refuses to save; nothing was changed';
  const NO_ROOM = 'ENOSPC: no space left on device, write';

  const SETTING = { settings: { LOG_LEVEL: 'debug' } };
  /** A build is needed for who can open the web page. */
  const BUILD = { ...SETTING, webAuth: 'public' };
  const SITE_VARS = { DEVS: '1,2', CLIENT_ID: '111222333444555666', DISCORD_CLIENT_SECRET: 'the-client-secret' };
  const ON = { devSite: 'on' };

  beforeAll(() => {
    back.makeOrigin();
    git(h.dir, 'clone', '-q', '-c', 'core.autocrlf=false', back.origin, fork);
    fs.writeFileSync(path.join(fork, 'fork.txt'), 'fork');
    git(fork, 'add', '.');
    git(fork, 'commit', '-q', '-m', 'fork');
    forkHead = git(fork, 'rev-parse', 'HEAD');
    git(h.dir, 'clone', '-q', '-c', 'core.autocrlf=false', '--branch', 'main', '--single-branch', fork, forkClone);
  }, LONG);
  beforeEach(() => {
    Object.assign(h, { clone: true, repo: path.join(h.dir, 'sources', 'src1', 'repo') });
    back.reset();
    resetMigrate();
    m.login = { inRecovery: false, canLogin: true, sessions: 0 };
    fs.cpSync(forkClone, path.join(h.dir, 'sources', 'src2', 'repo'), { recursive: true });
    const list = path.join(h.dir, 'sources.json');
    const { sources } = JSON.parse(fs.readFileSync(list, 'utf-8'));
    fs.writeFileSync(list, JSON.stringify({ sources: { ...sources, src2: { ...sources.src1, id: 'src2', url: fork, lastCommitHash: forkHead } } }));
    fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
    Object.assign(maintenance.MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  });
  afterEach(() => {
    back.quiet();
    forgetReport('b1');
    delete process.env.BOT_DOMAIN_BASE;
  });

  // ─── The bots ───

  /** Runs the commit `from`, while the source has the newer `to`. */
  async function runningAt(vars: Record<string, string> = {}, database = false): Promise<void> {
    writeBot(database);
    await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', COLOUR: 'red', ...vars } });
    await runningBot(database);
    expect(runs()).toBe(commits.from);
    moveOrigin(commits.to);
  }
  const plainBot = () => runningAt();
  async function stop(): Promise<void> {
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    expect(app()).toBeUndefined();
  }
  const downBot = async () => { await plainBot(); await stop(); };
  /** Has its dev site in the compose, no settings files, and does not run. */
  async function downWithSite(state: 'running' | 'maintenance' | 'off' = 'running'): Promise<void> {
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    await runningAt(SITE_VARS);
    if (state !== 'running') expect(await maintenance.runMaintenanceOrder('b1', state, 'Back soon')).toMatchObject({ settled: true });
    if (state !== 'off') await stop();
    expect(app()).toBeUndefined();
    h.hooks = [];
  }
  async function siteComesOn(): Promise<void> {
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    writeBot(false, { devSiteChoice: 'off' });
    await containerManager.updateBot('b1', { envVars: SITE_VARS });
    await runningBot(false);
    await stop();
  }
  async function offButRuns(): Promise<void> {
    await plainBot();
    patchRecord({ maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', held: { state: 'yes' } } });
  }
  const IN_MAINTENANCE = { state: 'maintenance', message: 'Back soon', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'none', login: 'blocked', savedByBot: 'maintenance' };
  /** From a ready image, with one settings file, running while its State is Maintenance. */
  async function imageInMaintenance(): Promise<void> {
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: IMAGE });
    configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }]);
    await runningBot(false);
    m.login.canLogin = false;
    patchRecord({ maintenance: IN_MAINTENANCE });
  }
  const imageApp = () => Object.entries(fake.containers).find(([, c]) => c.image === IMAGE);
  const newText = { files: [{ path: P, body: NEW, was: configFileManager.textHash(OLD) }] };

  // ─── The cuts ───

  type Cut = (name: string, b1: any) => boolean;
  const at = (step: string): Cut => (name, b1) => name === 'instances.json' && b1?.chain?.step === step;
  /** Where the manager stops; each arms its hook and leaves disk and docker as they are there. */
  const stops = {
    'after the store': () => { afterWrite = (name, b1) => { if (theStore(name, b1)) cut.takeCut(); }; },
    'in the build': () => { fake.onBuild = () => cut.takeCut(); },
    'after the compose file of the build': () => {
      const stage = storeFile.stageFileKeepingOwner;
      vi.spyOn(storeFile, 'stageFileKeepingOwner').mockImplementation((file, ...rest) => {
        const staged = stage(file, ...rest);
        return { drop: staged.drop, put: () => { staged.put(); if (file === deployedCompose()) cut.takeCut(); } };
      });
    },
    'after the step start': () => { afterWrite = (name, b1) => { if (at('start')(name, b1)) cut.takeCut(); }; },
    'before the up': () => { fake.onUp = () => cut.takeCut(); },
    'between the up and the check of the start': () => {
      h.onCheck = () => cut.takeCut();
    },
    'after the end of the start': () => {
      let marked = false;
      afterWrite = (name, b1) => {
        if (!at('start')(name, b1)) return;
        if (b1.pendingApply) marked = true;
        else if (marked) cut.takeCut();
      };
    },
    'between the stop and the start of the restart for the text': () => { fake.onUp = () => { if (!imageApp()) cut.takeCut(); }; },
    'before the order': () => { afterWrite = (name, b1) => { if (at('start')(name, b1) && b1.chain.orderedAt) cut.takeCut(); }; },
    'after the order was recorded': () => { afterWrite = (name, b1) => { if (at('start')(name, b1) && b1.maintenance?.state === 'running') cut.takeCut(); }; },
    'after the order settled': () => { afterWrite = (name, b1) => { if (at('start')(name, b1) && b1.maintenance?.state === 'running' && b1.maintenance.settled) cut.takeCut(); }; },
  };
  type Stop = keyof typeof stops;
  function disarm(): void {
    afterWrite = null;
    h.onCheck = null;
    Object.assign(fake, { onBuild: null, onUp: null });
  }
  /** One save, which the manager's stop cuts there. */
  async function cutSave(stopAt: Stop, changes: Record<string, unknown>): Promise<any> {
    stops[stopAt]();
    expect(await saveChanges('b1', { accept: ['version', 'unsaved'], ...changes })).toMatchObject({ status: 200 });
    await cut.idle();
    disarm();
    cut.putBack();
    h.hooks = [];
    expect(stored().chain).toMatchObject({ kind: 'changes', before: expect.anything() });
    expect(stored().chain).not.toHaveProperty('resumed');
    return stored().chain;
  }
  /** The manager's start; answers how many docker calls came before it. */
  async function startManager(): Promise<number> {
    const from = fake.calls.length;
    await cut.boot();
    await cut.idle();
    return from;
  }
  /** The manager's start while the disk refuses to record that the chain goes on, so that it waits. */
  async function startWaiting(): Promise<void> {
    refuse = (name, b1) => name === 'instances.json' && !!b1?.chain?.resumed;
    await cut.boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    refuse = null;
    expect(stored().chain).toMatchObject({ kind: 'changes' });
    expect(stored().chain).not.toHaveProperty('resumed');
  }
  /** What src/index.ts calls every 30 s. */
  async function call30(): Promise<void> {
    resumeChains();
    await cut.idle();
  }
  function expectDocker(from: number, builds: Array<string | undefined>, starts: number): void {
    expect({ builds: builtCommits(from), starts: upsOfApp(from).length }).toEqual({ builds, starts });
  }
  /** The good end: a wait of its own, then "online", then a start of the manager that finds nothing to do. */
  async function expectWaited(text: string, settled = expectSettled): Promise<void> {
    const { lastWork, onlineWait } = stored();
    expect(lastWork).toMatchObject({ kind: 'changes', by: 'person', outcome: 'unsure', waits: true, text: `${text}${WAITS}` });
    expect(onlineWait).toMatchObject({ id: lastWork.id, kind: 'changes', by: 'person' });
    expect(stored()).not.toHaveProperty('chain');
    expect(stored()).not.toHaveProperty('pendingApply');
    await online();
    expectEnded('good', `${text} It is online.`);
    await settled();
  }
  /** expectSettled for a bot with a database, whose list of containers the manager's start writes anew. */
  async function expectNothingDone(): Promise<void> {
    const seen = () => { const { chain, lastWork, maintenance: record, pendingApply, onlineWait } = stored(); return [chain, lastWork, record, pendingApply, onlineWait, containers()]; };
    const before = seen();
    await boot();
    expect(seen()).toEqual(before);
  }
  /** An end without a wait, and a start of the manager that finds nothing to do. */
  async function expectOver(outcome: 'good' | 'bad' | 'unsure', text: unknown): Promise<void> {
    expect(stored().lastWork).toMatchObject({ kind: 'changes', by: 'person', outcome, text });
    expect(stored().lastWork).not.toHaveProperty('waits');
    expect(stored()).not.toHaveProperty('onlineWait');
    expect(stored()).not.toHaveProperty('chain');
    await expectSettled();
  }
  const steps = () => stored().lastWork.steps.map((s: any) => `${s.id}:${s.state}`);
  /** Docker's containers without the numbers that a later start gives out. */
  const containers = () => structuredClone(fake.containers);

  // ─── 63 ───

  describe('63, table: everything is stored, and the manager stops right after it', () => {
    it.each<[string, () => Promise<void>, Record<string, unknown>, string, Array<'from' | 'to'>, string]>([
      ['a running bot, a start needed', plainBot, SETTING, 'start', [], WITH],
      ['a running bot, a build needed', plainBot, BUILD, 'build', ['from'], WITH],
      ['a stopped bot whose dev site is turned on', () => downWithSite(), ON, 'start', [], STARTED],
      ['a bot that was never built and whose dev site is turned on', async () => {
        process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
        writeBot(false);
        await containerManager.updateBot('b1', { envVars: SITE_VARS });
        moveOrigin(commits.to);
      }, ON, 'start', ['to'], STARTED],
    ])('%s: used once', async (_what, bot, changes, step, builds, text) => {
      await bot();
      const chain = await cutSave('after the store', changes);
      expect(chain).toMatchObject({ step });
      expect(stored().pendingApply).toBe(true);
      expect(chain.commit).toBe(step === 'build' ? commits.from : chain.commit);
      const from = await startManager();
      expectDocker(from, builds.map(b => commits[b]), 1);
      expect(app()).toMatchObject({ state: 'running' });
      expect(runs()).toBe(commits[builds[0] ?? 'from']);
      if ('settings' in changes) expect(JSON.parse(app().def).environment).toMatchObject({ LOG_LEVEL: 'debug' });
      await expectWaited(text);
    }, LONG);

    it('a stopped bot whose dev site comes on with a build: built, then started once', async () => {
      await siteComesOn();
      const chain = await cutSave('after the store', ON);
      expect(chain).toMatchObject({ step: 'build', commit: commits.from });
      expect(stored().pendingApply).toBe(true);
      const from = await startManager();
      expectDocker(from, [commits.from], 1);
      await online();
      expect(stored().lastWork).toMatchObject({ outcome: 'good', by: 'person', text: expect.stringMatching(/^Your changes are saved and B1 was started with them\.( The address of its dev site is https:\/\/b1\.dev\.dbot\.example\.com\.)? It is online\.$/) });
      expect(stored()).not.toHaveProperty('chain');
      await expectSettled();
    }, LONG);

    it.each<[string, () => Promise<void>, Record<string, unknown>, string, true | undefined]>([
      ['a stopped bot', downBot, BUILD, 'Your changes are saved and B1 was built with them. It uses them from its next start.', undefined],
      ['an app that runs under Off', offButRuns, BUILD, 'Your changes are saved and B1 was built with them. It is Off, so it was not restarted. It uses them from its next start.', true],
    ])('%s, a build needed: built once at the same commit, not started, no wait', async (_what, bot, changes, text, mark) => {
      await bot();
      const chain = await cutSave('after the store', changes);
      expect(chain).toMatchObject({ step: 'build-only', commit: commits.from });
      expect(chain).not.toHaveProperty('orderedAt');
      expect(stored().pendingApply).toBe(mark);
      const before = containers();
      const from = await startManager();
      expectDocker(from, [commits.from], 0);
      expect(containers()).toEqual(before);
      expect(stored().pendingApply).toBe(mark);
      await expectOver('good', text);
    }, LONG);

    it.each<[string, () => Promise<void>, Record<string, unknown>, string]>([
      ['a running bot that has no use for it', plainBot, { devSite: 'none' }, 'Your changes are saved. B1 needs no restart for them.'],
      ['a stopped bot', downBot, SETTING, 'Your changes are saved. B1 uses them from its next start.'],
      ['a bot that was never built', async () => { writeBot(false); await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info' } }); }, BUILD, 'Your changes are saved. B1 uses them from its next start.'],
      ['an app that runs under Off', offButRuns, SETTING, 'Your changes are saved. B1 is Off, so it was not restarted. It uses them from its next start.'],
    ])('%s: the end is the one that the save would have had, and docker is left alone', async (_what, bot, changes, text) => {
      await bot();
      expect(await cutSave('after the store', changes)).toMatchObject({ step: 'saved' });
      const { chain, lastWork, ranBeside, updatedAt, updateToken, ...record } = stored();
      await boot();
      expect(stored()).toMatchObject(record);
      await expectOver('good', text);
    }, LONG);
  });

  // ─── 64 ───

  describe('64: a cut in and behind the build, while newer code waits', () => {
    it.each<[Stop, string, number]>([
      ['in the build', 'build', 1],
      ['after the compose file of the build', 'build', 1],
      ['after the step start', 'start', 0],
    ])('table: built, the manager stops %s: the same commit, started once', async (stopAt, step, builds) => {
      await plainBot();
      const chain = await cutSave(stopAt, BUILD);
      expect(chain).toMatchObject({ step, commit: commits.from });
      expect(chain).not.toHaveProperty('orderedAt');
      expect(stored().pendingApply).toBe(true);
      const from = await startManager();
      expectDocker(from, Array(builds).fill(commits.from), 1);
      expect(runs()).toBe(commits.from);
      await expectWaited(WITH);
    }, LONG);

    it.each<[Stop, string, number]>([
      ['in the build', 'build', 1],
      ['after the compose file of the build', 'build', 1],
      ['after the step start', 'start', 0],
    ])('table: built from a changed source, the manager stops %s: the newest code of the new source, started once', async (stopAt, step, builds) => {
      await plainBot();
      const chain = await cutSave(stopAt, { source: 'src2' });
      expect(chain.step).toBe(step);
      expect(chain.commit).toBe(step === 'build' ? undefined : forkHead);
      const from = await startManager();
      expectDocker(from, Array(builds).fill(forkHead), 1);
      expect(runs()).toBe(forkHead);
      expect(stored()).toMatchObject({ sourceId: 'src2', lastBuiltCommit: forkHead });
      await expectWaited(WITH);
    }, LONG);

    it('a changed source that does not answer after the cut: its newest fetched code is built', async () => {
      await plainBot();
      await cutSave('in the build', { source: 'src2' });
      git(path.join(h.dir, 'sources', 'src2', 'repo'), 'remote', 'set-url', 'origin', path.join(h.dir, 'unreachable'));
      const from = await startManager();
      expectDocker(from, [forkHead], 1);
      expect(runs()).toBe(forkHead);
      expect(stored().lastWork).toMatchObject({ waits: true, text: expect.stringMatching(/^Your changes are saved and B1 was restarted with them\./) });
    }, LONG);

    it.each<[Stop, Record<string, unknown>, () => Promise<void>, string]>([
      ['in the build', BUILD, plainBot, 'build'],
      ['after the compose file of the build', { source: 'src2' }, plainBot, 'build'],
      ['after the compose file of the build', BUILD, downBot, 'build-only'],
    ])("ruling 10: cut %s of %j: the manager's start takes back the commit of the last build, as after a cut Build", async (stopAt, changes, bot, step) => {
      await bot();
      expect(await cutSave(stopAt, changes)).toMatchObject({ step });
      await startWaiting();
      expect(stored().lastBuiltCommit).toBeNull();
      await call30();
      expect(stored().lastBuiltCommit).toBe('source' in changes ? forkHead : commits.from);
    }, LONG);

    it('ruling 10: a build whose end is in its log file and whose outcome the registry refused before the manager stopped: it is not run again, and its commit stays', async () => {
      await downBot();
      refuse = (name, b1) => {
        if (name !== 'instances.json' || b1?.lastWork?.kind !== 'changes') return false;
        cut.takeCut();
        return true;
      };
      expect(await saveChanges('b1', BUILD)).toMatchObject({ status: 200 });
      await cut.idle();
      refuse = null;
      cut.putBack();
      expect(stored()).toMatchObject({ chain: { step: 'build-only' }, lastBuiltCommit: commits.from });
      expectDocker(await startManager(), [], 0);
      expect(stored().lastBuiltCommit).toBe(commits.from);
      await expectOver('good', 'Your changes are saved and B1 was built with them. It uses them from its next start.');
    }, LONG);

    it('ruling 10: cut after the step start: the commit of the last build stays', async () => {
      await plainBot();
      await cutSave('after the step start', BUILD);
      await startWaiting();
      expect(stored().lastBuiltCommit).toBe(commits.from);
    }, LONG);
  });

  // ─── 65 ───

  describe('65: a cut around the start', () => {
    const bots: Array<[string, () => Promise<void>, Record<string, unknown>, string]> = [
      ['a running bot', plainBot, SETTING, WITH],
      ['a stopped bot without settings files whose dev site is turned on', () => downWithSite(), ON, STARTED],
    ];
    const cuts: Array<[Stop, true | undefined, number]> = [
      ['before the up', true, 1],
      ['between the up and the check of the start', true, 1],
      ['after the end of the start', undefined, 0],
    ];
    it.each(bots.flatMap(([who, bot, changes, text]) => cuts.map(([stopAt, mark, starts]) => [who, stopAt, starts, bot, changes, text, mark] as const)))('table: started, %s, the manager stops %s: %i more start', async (_who, stopAt, starts, bot, changes, text, mark) => {
      await bot();
      expect(await cutSave(stopAt, changes)).toMatchObject({ step: 'start' });
      expect(stored().pendingApply).toBe(mark);
      const from = await startManager();
      expectDocker(from, [], starts);
      expect(app()).toMatchObject({ state: 'running' });
      await expectWaited(text);
    }, LONG);
  });

  describe('a cut in the wait for "online"', () => {
    it("is told as such, and no rule starts the bot again", async () => {
      await plainBot();
      afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.lastWork?.kind === 'changes') cut.takeCut(); };
      expect(await saveChanges('b1', SETTING)).toMatchObject({ status: 200 });
      await cut.idle();
      disarm();
      cut.putBack();
      expect(stored()).toMatchObject({ onlineWait: { kind: 'changes' } });
      expect(stored()).not.toHaveProperty('chain');
      await boot();
      await expectOver('unsure', `${WITH} Can't confirm that it is online: the manager restarted while it waited for that.`);
    }, LONG);
  });

  // ─── 66 ───

  describe('66: a second cut, inside the resumed run', () => {
    it.each<[string, () => Promise<void>, Record<string, unknown>, Stop, Stop, string, true | undefined]>([
      ['build', plainBot, BUILD, 'in the build', 'in the build', 'build', true],
      ['build-only', downBot, BUILD, 'in the build', 'in the build', 'build-only', undefined],
      ['start', plainBot, SETTING, 'before the up', 'before the up', 'start', true],
    ])('at %s: it is not run again, and what is saved stands', async (_what, bot, changes, first, second, step, mark) => {
      await bot();
      await cutSave(first, changes);
      stops[second]();
      await startManager();
      disarm();
      cut.putBack();
      expect(stored().chain).toMatchObject({ step, resumed: true });
      const before = containers();
      await boot();
      expect(containers()).toEqual(before);
      expect(env().LOG_LEVEL).toBe('debug');
      expect(stored().envVars.LOG_LEVEL).toBe('debug');
      expect(stored().pendingApply).toBe(mark);
      await expectOver('unsure', CUT_OFF);
    }, LONG);
  });

  // ─── 67 and what fails in the resumed run ───

  describe('what fails in the run after a cut', () => {
    const FAILED = /^Your changes are saved\. B1 runs, but can't confirm that it uses them\. The start failed: .*compose up failed/;

    it('67, table: started x refused: the container was replaced before the cut, and the next start fails', async () => {
      await plainBot();
      await cutSave('between the up and the check of the start', SETTING);
      const before = containers();
      fake.upFail = /./;
      await startManager();
      fake.upFail = null;
      expect(containers()).toEqual(before);
      expect(stored().pendingApply).toBe(true);
      await expectOver('unsure', expect.stringMatching(FAILED));
    }, LONG);

    it('67, table: started x refused: the container is still the one from before, which nobody knows after a cut', async () => {
      await plainBot();
      await cutSave('after the step start', BUILD);
      fake.upFail = /./;
      await startManager();
      fake.upFail = null;
      expect(stored().pendingApply).toBe(true);
      await expectOver('unsure', expect.stringMatching(FAILED));
    }, LONG);

    it('table: started x refused, no container is left', async () => {
      await downWithSite();
      await cutSave('before the up', ON);
      fake.upFail = /./;
      await startManager();
      fake.upFail = null;
      expect(stored().pendingApply).toBe(true);
      await expectOver('bad', expect.stringMatching(/^Your changes are saved, but B1 is not running\. The start failed: .*compose up failed/));
    }, LONG);

    it('table: built x refused, a running bot: it runs with the old ones, and nothing is started', async () => {
      await plainBot();
      await cutSave('in the build', BUILD);
      const before = containers();
      fake.buildFail = () => 'the build broke';
      const from = await startManager();
      fake.buildFail = null;
      expect(upsOfApp(from)).toEqual([]);
      expect(containers()).toEqual(before);
      expect(stored().pendingApply).toBe(true);
      await expectOver('bad', expect.stringMatching(/^Your changes are saved, but B1 still runs with the old ones\. The build failed: .*the build broke/));
    }, LONG);

    it('table: built x refused, a stopped bot', async () => {
      await downBot();
      await cutSave('in the build', BUILD);
      fake.buildFail = () => 'the build broke';
      const from = await startManager();
      fake.buildFail = null;
      expect(upsOfApp(from)).toEqual([]);
      await expectOver('bad', expect.stringMatching(/^Your changes are saved, but the build they need failed: .*the build broke.* B1 does not use all of them before a build works\.$/s));
    }, LONG);

    it('table: step saved x refused: nothing is started', async () => {
      await plainBot();
      await cutSave('in the build', BUILD);
      const before = containers();
      refuse = (name, b1) => at('start')(name, b1);
      const from = await startManager();
      refuse = null;
      expectDocker(from, [commits.from], 0);
      expect(containers()).toEqual(before);
      expect(stored().pendingApply).toBe(true);
      await expectOver('bad', `Your changes are saved, but B1 still runs with the old ones. The next step could not be recorded: ${NO_ROOM}.`);
    }, LONG);

    it('table: started x docker silent', async () => {
      await plainBot();
      await cutSave('after the step start', BUILD);
      fake.silent = ['ps'];
      const from = await startManager();
      fake.silent = [];
      expectDocker(from, [], 0);
      expect(stored().pendingApply).toBe(true);
      await expectOver('unsure', expect.stringMatching(/^Your changes are saved\. Can't confirm whether B1 runs: docker did not answer\. The start failed: Docker could not confirm whether the bot is running/));
    }, LONG);

    it('table: started x docker silent behind the up: told as not confirmed, without a wait, and the step start is done', async () => {
      writeBot(false);
      await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info' } });
      configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }]);
      await runningBot(false);
      await cutSave('after the store', { ...SETTING, ...newText });
      fake.onUp = () => { fake.silent = ['ps']; };
      const from = await startManager();
      Object.assign(fake, { onUp: null, silent: [] });
      expectDocker(from, [], 1);
      expect(stored().pendingApply).toBe(true);
      expect(steps()).toEqual(['save:done', 'start:done']);
      await expectOver('unsure', expect.stringMatching(/^Your changes are saved and B1 was restarted, but can't confirm that it uses them all: .*docker did not answer/));
    }, LONG);

    it('table: started x a fact that does not read: the env store', async () => {
      await plainBot();
      await cutSave('after the step start', BUILD);
      fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'storage.json'), '{');
      const from = await startManager();
      expect(upsOfApp(from)).toEqual([]);
      expect(stored().pendingApply).toBe(true);
      await expectOver('unsure', expect.stringMatching(/^Your changes are saved\. B1 runs, but can't confirm that it uses them\. The start failed: .*env store/));
    }, LONG);

    it('table: started x something left out: a settings file that is on no longer decrypts', async () => {
      writeBot(false);
      await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info' } });
      configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }]);
      await runningBot(false);
      const store = path.join(h.dir, 'bots', 'b1', 'env', 'configFiles.json');
      const files = JSON.parse(fs.readFileSync(store, 'utf-8')).files.map((f: any) => ({ ...f, body: 'v2:00:00:00' }));
      fs.writeFileSync(store, JSON.stringify({ files }));
      await cutSave('after the store', SETTING);
      const from = await startManager();
      expectDocker(from, [], 1);
      expect(stored().pendingApply).toBe(true);
      expect(steps()).toContain('start:done');
      await expectOver('bad', `Your changes are saved and B1 was restarted, but not everything is in use: config files (${P} no longer decrypt).`);
    }, LONG);
  });

  it.each([['the start writes it', false], ['the start cannot write it either', true]])('CasaOS: the build could not write the .env file, and %s: told only when it is still so', async (_what, still) => {
    h.mode = 'casaos';
    await plainBot();
    const write = vi.spyOn(pcsProcessing, 'writeComposeEnvFile').mockRejectedValueOnce(new Error('EBUSY'));
    if (still) write.mockRejectedValueOnce(new Error('EBUSY'));
    expect(await saveChanges('b1', BUILD)).toMatchObject({ status: 200, body: { need: 'build' } });
    await cut.idle();
    if (still) {
      expect(stored().lastWork).toMatchObject({ outcome: 'bad', text: 'Your changes are saved and B1 was restarted, but not everything is in use: the .env file (EBUSY).' });
      return;
    }
    expect(printed.some(l => l.includes('The build completed, but these changes were not applied: the .env file'))).toBe(true);
    await expectWaited(WITH);
  }, LONG);

  it('CasaOS: the build of an Update could not write the .env file: its answer and its outcome name it, as those of a Build do', async () => {
    h.mode = 'casaos';
    await plainBot();
    vi.spyOn(pcsProcessing, 'writeComposeEnvFile').mockRejectedValueOnce(new Error('EBUSY'));
    back.botSays({ to: ['online'] });
    const named = 'The build completed, but these changes were not applied: the .env file (EBUSY; the next start writes it again)';
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true, warning: expect.stringContaining(named) });
    expect(stored().lastWork).toMatchObject({ kind: 'update', text: expect.stringContaining(named) });
  }, LONG);

  it('ruling 16: the stop inside the restart for a settings file fails with a typed line in docker\'s error: the console of the manager does not show it', async () => {
    const line = 'the key of the file is w5Tn8Qe3Ua6Yo1Hi';
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: IMAGE });
    configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }]);
    await runningBot(false);
    printed = [];
    fake.extra = (cmd, args) => (cmd === 'docker' && args.includes('down') ? { code: 1, out: '', err: `yaml: bad line: ${line}` } : undefined);
    expect(await saveChanges('b1', { files: [{ path: P, body: `first\n${line}\nlast`, was: configFileManager.textHash(OLD) }] })).toMatchObject({ status: 200 });
    await cut.idle();
    fake.extra = null;
    const told = printed.filter(l => l.includes('compose down failed'));
    expect(told).not.toEqual([]);
    expect(printed.join('\n')).not.toContain('w5Tn8Qe3Ua6Yo1Hi');
  }, LONG);

  it('ruling 16, CasaOS: the same stop fails with a typed line in the answer of the compose down: the console of the manager does not show it', async () => {
    const line = 'the key of the file is w5Tn8Qe3Ua6Yo1Hi';
    h.mode = 'casaos';
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: IMAGE });
    configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }]);
    await runningBot(false);
    printed = [];
    const failed = { success: false, error: `yaml: bad line: ${line}` };
    const down = vi.spyOn(casaosApi, 'composeDown').mockResolvedValue(failed);
    const part = vi.spyOn(casaosApi, 'composeRemoveServices').mockResolvedValue(failed);
    expect(await saveChanges('b1', { files: [{ path: P, body: `first\n${line}\nlast`, was: configFileManager.textHash(OLD) }] })).toMatchObject({ status: 200 });
    await cut.idle();
    expect(down.mock.calls.length + part.mock.calls.length).toBeGreaterThan(0);
    down.mockRestore();
    part.mockRestore();
    expect(printed.filter(l => l.includes('Compose down failed'))).not.toEqual([]);
    expect(printed.join('\n')).not.toContain('w5Tn8Qe3Ua6Yo1Hi');
  }, LONG);

  describe('a chain that has ended, whose log file and outcome a full disk refused', () => {
    const endUnsaved = (name: string, b1: any) => /^[0-9a-f-]{36}\.json$/.test(name) || (name === 'instances.json' && b1?.lastWork?.kind === 'changes');
    async function endedUnsaved(): Promise<void> {
      await plainBot();
      refuse = endUnsaved;
      fake.upFail = /./;
      expect(await saveChanges('b1', SETTING)).toMatchObject({ status: 200 });
      await cut.idle();
      fake.upFail = null;
      expect(stored().chain).toMatchObject({ step: 'start' });
      expect(stored().lastWork?.kind).not.toBe('changes');
    }

    it('a Stop that the manager\'s next stop cuts: the end of the save is stored before anything is stopped, and the bot is not started', async () => {
      await endedUnsaved();
      refuse = null;
      afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.status === 'stopping') cut.takeCut(); };
      await stop();
      afterWrite = null;
      cut.putBack();
      const { chain, lastWork } = stored();
      // This process remembers that the chain ended, which a manager that starts anew does not.
      if (chain) patchRecord({ chain: { ...chain, id: '00000000-0000-4000-8000-000000000003' } });
      const from = await startManager();
      expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
      expect(lastWork).toMatchObject({ kind: 'changes', outcome: 'bad', text: expect.stringMatching(/^Your changes are saved, but B1 still runs with the old ones\. The start failed: /) });
      expect(chain).toBeUndefined();
      expect(stored().lastWork).toMatchObject({ kind: 'stop', outcome: 'unsure', text: "The stop of B1 was cut off: can't confirm how it ended." });
    }, LONG);

    it('the disk still refuses it as the Stop begins: it is logged, and the Stop goes on', async () => {
      await endedUnsaved();
      printed = [];
      await stop();
      refuse = null;
      expect(printed.filter(l => /^\[Error\] b1: how its use of the saved changes ended could still not be saved, .*ENOSPC/.test(l))).toHaveLength(1);
      expect(printed.filter(l => l.includes('told here alone'))).toEqual([
        expect.stringMatching(/^\[Init\] b1: one outcome is kept for each bot, so this one is told here alone: Your changes are saved, but B1 still runs with the old ones\. The start failed: /),
      ]);
      expect(stored().lastWork).toMatchObject({ kind: 'stop', outcome: 'good' });
      expect(stored()).not.toHaveProperty('chain');
    }, LONG);
  });

  it('ruling 16: the build after a cut prints a line of a stored settings file and the stored secret: none of them in a line, the outcome or the file of the work', async () => {
    const line = 'the key of the file is w5Tn8Qe3Ua6Yo1Hi';
    const secret = 'q7Zk4Wx9Jv2Rb8Ty';
    await plainBot();
    printed = [];
    await cutSave('after the store', { ...BUILD, settings: { API_KEY: secret }, files: [{ path: P, body: `first\n${line}\npin: 48213377\nlast`, was: null }] });
    const said = `step 3 has ${secret}\nstep 4 has ${line}\n#9 0.301 pin: 48213377`;
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'build' ? { code: 1, out: said, err: said } : undefined);
    await startManager();
    fake.extra = null;
    expect(stored().lastWork).toMatchObject({ kind: 'changes', outcome: 'bad' });
    const folder = path.join(h.dir, 'work-logs', 'b1');
    const work = fs.readdirSync(folder).map(name => fs.readFileSync(path.join(folder, name), 'utf-8')).join('\n');
    expect(work).toContain('step 4 has ***');
    expect(printed.join('\n')).toContain('#9 0.301 ***');
    for (const text of [work, JSON.stringify(stored().lastWork), JSON.stringify(containerManager.getBotLogCollector('b1').getLogs()), printed.join('\n')]) {
      for (const hidden of [secret, line, 'w5Tn8Qe3Ua6Yo1Hi', '48213377']) expect(text).not.toContain(hidden);
    }
  }, LONG);

  // ─── 68, 69 and 85 ───

  describe('68, 69 and 85: the call every 30 s', () => {
    it('68: a chain that could not be recorded as handed over at the start goes on at the next call, once', async () => {
      await plainBot();
      await cutSave('after the store', BUILD);
      await startWaiting();
      const from = fake.calls.length;
      let handed = 0;
      afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.chain?.resumed && !stored().chain?.passed) handed++; };
      fake.onBuild = () => { resumeChains(); };
      await call30();
      disarm();
      await call30();
      expect(handed).toBeGreaterThan(0);
      expectDocker(from, [commits.from], 1);
      await expectWaited(WITH);
    }, LONG);

    it('68: the chain of a bot that was busy goes on once nothing works on it, once', async () => {
      await plainBot();
      await cutSave('after the store', SETTING);
      let done!: () => void;
      const busy = containerManager.withExternalBotOp('b1', 'migrate', () => new Promise<void>(resolve => { done = resolve; }));
      const from = fake.calls.length;
      let chain: any;
      try {
        await cut.boot();
        resumeChains();
        ({ chain } = stored());
      } finally {
        done();
        await busy;
      }
      expect(chain).toMatchObject({ step: 'start' });
      expect(chain).not.toHaveProperty('resumed');
      expect(upsOfApp(from)).toEqual([]);
      await call30();
      await call30();
      expectDocker(from, [], 1);
      await expectWaited(WITH);
    }, LONG);

    it('68: never while the manager shuts down', async () => {
      await plainBot();
      await cutSave('after the store', SETTING);
      await startWaiting();
      const from = [written, fake.calls.length];
      const down = vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true);
      await call30();
      expect([written, fake.calls.length]).toEqual(from);
      expect(stored().chain).not.toHaveProperty('resumed');
      down.mockRestore();
      await call30();
      expectDocker(from[1], [], 1);
      await expectWaited(WITH);
    }, LONG);

    it('69: a chain that runs is left alone by two calls in its build and two in its start', async () => {
      await plainBot();
      const handed: unknown[] = [];
      afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.chain?.resumed) handed.push(b1.chain); };
      let calls = 0;
      const twice = () => { for (let i = 0; i < 2; i++) { resumeChains(); calls++; } };
      fake.onBuild = twice;
      fake.onUp = twice;
      const from = fake.calls.length;
      expect(await saveChanges('b1', BUILD)).toMatchObject({ status: 200, body: { need: 'build' } });
      await cut.idle();
      disarm();
      expect(calls).toBe(4);
      expect(handed).toEqual([]);
      expectDocker(from, [commits.from], 1);
      await expectWaited(WITH);
    }, LONG);

    it('85: refused in three calls for two chains: one line for each chain', async () => {
      await plainBot();
      await cutSave('after the store', SETTING);
      const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
      reg.instances.b2 = { ...structuredClone(reg.instances.b1), id: 'b2', sanitizedName: 'b2', displayName: 'B2', titleName: 'B2', updateToken: 'tok-b2-0123456789', chain: { ...reg.instances.b1.chain, id: '00000000-0000-4000-8000-000000000002' } };
      delete reg.instances.b2.lastWork;
      fs.writeFileSync(registryFile, JSON.stringify(reg));
      refuse = (_name, _b1, all) => !!all && Object.values<any>(all).some(bot => bot.chain?.resumed);
      printed = [];
      await cut.boot();
      resumeChains();
      resumeChains();
      refuse = null;
      const lines = printed.filter(l => l.includes('ENOSPC'));
      expect(lines.map(l => /\bb[12]\b/.exec(l)?.[0]).sort()).toEqual(['b1', 'b2']);
      for (const line of lines) expect(line).toMatch(/^\[\w+\] /);
      for (const id of ['b1', 'b2']) expect(JSON.parse(fs.readFileSync(registryFile, 'utf-8')).instances[id].chain).not.toHaveProperty('resumed');
    }, LONG);

    it('85: what an open chain answers to a second save', async () => {
      await plainBot();
      await cutSave('after the store', SETTING);
      await startWaiting();
      const before = fs.readFileSync(registryFile, 'utf-8');
      expect(chainOpenText(stored().chain)).toBe(OPEN);
      expect(await saveChanges('b1', { settings: { MOOD: 'calm' } })).toMatchObject({ status: 409, body: { success: false, error: expect.stringContaining(OPEN) } });
      expect(fs.readFileSync(registryFile, 'utf-8')).toBe(before);
    }, LONG);
  });

  // ─── 81 ───

  describe('81: a running bot in Maintenance from a ready image', () => {
    const stays = () => {
      expect(stored().maintenance).toEqual(IN_MAINTENANCE);
      expect(m.login.canLogin).toBe(false);
      expect(m.events.filter(e => e.startsWith('login-open'))).toEqual([]);
      expect(h.hooks).toEqual([]);
      expect(imageApp()?.[1]).toMatchObject({ state: 'running' });
    };
    const ups = (from: number) => fake.calls.slice(from).filter(c => /^compose .* up /.test(c));

    it('table: ordered: a changed text, cut between the stop and the start: started without an order, told as restarted', async () => {
      await imageInMaintenance();
      const chain = await cutSave('between the stop and the start of the restart for the text', newText);
      expect(chain).toMatchObject({ step: 'start', before: { state: 'maintenance', ran: true } });
      expect(chain).not.toHaveProperty('orderedAt');
      expect(imageApp()).toBeUndefined();
      const from = await startManager();
      expect(ups(from)).toHaveLength(1);
      stays();
      expect(stored()).not.toHaveProperty('pendingApply');
      await expectOver('good', `${WITH}${UNSEEN}`);
    }, LONG);

    it('table: started: the same start had ended before the cut, and which container it left is not known: not told as restarted', async () => {
      await imageInMaintenance();
      await cutSave('after the end of the start', newText);
      const from = await startManager();
      expect(ups(from)).toEqual([]);
      stays();
      await expectOver('good', `Your changes are saved and B1 uses them.${UNSEEN}`);
    }, LONG);

    it('the same bot dead at the end of its build: started without an order, told as restarted', async () => {
      await imageInMaintenance();
      const stage = storeFile.stageFileKeepingOwner;
      vi.spyOn(storeFile, 'stageFileKeepingOwner').mockImplementation((file, ...rest) => {
        const staged = stage(file, ...rest);
        return { drop: staged.drop, put: () => { staged.put(); const found = imageApp(); if (file === deployedCompose() && found) delete fake.containers[found[0]]; } };
      });
      let chain: any;
      afterWrite = (name, b1) => { if (at('start')(name, b1)) chain ??= b1.chain; };
      const from = fake.calls.length;
      expect(await saveChanges('b1', { files: [{ path: '/app/second.json', body: 'second', was: null }] })).toMatchObject({ status: 200, body: { need: 'build' } });
      await cut.idle();
      disarm();
      expect(chain).toMatchObject({ before: { state: 'maintenance', ran: true } });
      expect(chain).not.toHaveProperty('orderedAt');
      expect(ups(from)).toHaveLength(1);
      stays();
      await expectOver('good', `${WITH}${UNSEEN}`);
    }, LONG);
  });

  // ─── 82 ───

  describe('82: another work came while the chain waited', () => {
    /** Refuses the mark and the outcome of the Stop, while the disk takes its smaller saves. */
    const stopUnrecorded = (name: string, b1: any) => name === 'instances.json' && (!!b1?.chain?.passed || b1?.lastWork?.kind === 'stop');
    const backup = async () => { await fleetBackup.backupNow('b1'); expect(stored().lastWork).toMatchObject({ kind: 'backup' }); };
    /** The Stop; answers whether the mark was on the disk while the app still ran. */
    async function stopSeen(): Promise<boolean | undefined> {
      let seen: boolean | undefined;
      afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.chain?.passed) seen ??= app()?.state === 'running'; };
      await stop();
      afterWrite = null;
      return seen;
    }
    const acts: Array<[string, boolean, () => Promise<void>]> = [
      ['an Update to newer code', false, async () => {
        const first = fake.calls.length;
        let calls: string[] | undefined;
        afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.chain?.passed) calls ??= fake.calls.slice(first).filter(c => CHANGES_DOCKER.test(c)); };
        back.botSays({ to: ['online'] });
        expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
        back.quiet();
        afterWrite = null;
        expect(calls).toEqual([]);
        expect(runs()).toBe(commits.to);
      }],
      ['a Stop', false, async () => { expect(await stopSeen()).toBe(true); expect(stored().chain).toMatchObject({ passed: true }); }],
      ['an order Off', false, async () => {
        expect(await maintenance.runMaintenanceOrder('b1', 'off', '')).toMatchObject({ settled: true });
        expect(app()).toBeUndefined();
        expect(Date.parse(stored().maintenance.orderedAt)).toBeGreaterThan(Date.parse(stored().chain.startedAt));
      }],
      ['a Stop whose mark and outcome the registry refuses', false, async () => {
        refuse = stopUnrecorded;
        await stop();
        refuse = null;
        expect(stored().chain).not.toHaveProperty('passed');
        expect(stored().lastWork?.kind).not.toBe('stop');
      }],
      ['a Stop while the registry refuses every save, so that it stops nothing', false, async () => {
        refuse = name => name === 'instances.json';
        expect(await containerManager.stopBot('b1')).toMatchObject({ success: false });
        refuse = null;
        expect(stored().chain).not.toHaveProperty('passed');
      }],
      ['a Stop, then a Back up now that ends after it', true, async () => { expect(await stopSeen()).toBe(true); await backup(); expect(stored().chain).toMatchObject({ passed: true }); }],
      ['a Stop that the registry refuses, then a Back up now whose outcome is saved', true, async () => {
        refuse = stopUnrecorded;
        await stop();
        refuse = null;
        expect(stored().chain).not.toHaveProperty('passed');
        const ends: any[] = [];
        afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.lastWork?.kind === 'backup') ends.push(b1.chain); };
        await backup();
        afterWrite = null;
        expect(ends[0]).toMatchObject({ passed: true });
      }],
      ['a Stop that a second restart of the manager cuts', false, async () => {
        afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.chain?.passed) cut.takeCut(); };
        await stop();
        afterWrite = null;
        cut.putBack();
        expect(stored().chain).toMatchObject({ passed: true });
        await cut.boot();
        await cut.idle();
      }],
    ];
    const waits: Array<[string, Stop]> = [['build', 'after the store'], ['start', 'after the step start']];

    it.each(acts.flatMap(([what, database, act]) => waits.map(([step, stopAt]) => [what, step, stopAt, database, act] as const)))('%s, the chain at %s: nothing is built or started, and it is told', async (what, step, stopAt, database, act) => {
      await runningAt({}, database);
      expect(await cutSave(stopAt, BUILD)).toMatchObject({ step });
      await startWaiting();
      await act();
      const left = () => ({ containers: containers(), maintenance: stored().maintenance, images: Object.keys(fake.images).sort(), mark: stored().pendingApply });
      const before = left();
      const from = fake.calls.length;
      const second = what.includes('second restart');
      await call30();
      expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
      expect(left()).toEqual(before);
      if (second) expect(app()?.state).toBe('running');
      expect(env().LOG_LEVEL).toBe('debug');
      await expectOver('unsure', PASSED);
    }, LONG);

    it.each(waits)('an Update whose mark a full disk refused before the manager stopped again, the chain at %s: the version in place tells it, and nothing is built or started', async (_step, stopAt) => {
      await plainBot();
      await cutSave(stopAt, BUILD);
      await startWaiting();
      back.botSays({ to: ['online'] });
      expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
      back.quiet();
      expect(runs()).toBe(commits.to);
      const { passed, ...chain } = stored().chain;
      expect(passed).toBe(true);
      patchRecord({ chain });
      const from = fake.calls.length;
      await call30();
      expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
      expect(runs()).toBe(commits.to);
      await expectOver('unsure', PASSED);
    }, LONG);

    it.each(waits)('a Back up now alone, the chain at %s: it goes on', async (step, stopAt) => {
      await runningAt({}, true);
      expect(await cutSave(stopAt, BUILD)).toMatchObject({ step });
      await startWaiting();
      await backup();
      expect(stored().chain).not.toHaveProperty('passed');
      const from = fake.calls.length;
      await call30();
      expectDocker(from, step === 'build' ? [commits.from] : [], 1);
      await expectWaited(WITH, expectNothingDone);
    }, LONG);

    it.each(waits)('ruling 12: docker does not say which version is in place, the chain at %s: the mark alone decides, so it goes on', async (step, stopAt) => {
      await plainBot();
      await cutSave(stopAt, BUILD);
      const inspect = (cmd: string, args: string[]) => (cmd === 'docker' && args[0] === 'image' && args.some(a => a.includes('dbm.commit')) ? { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } : undefined);
      fake.extra = inspect;
      const from = await startManager();
      fake.extra = null;
      expectDocker(from, step === 'build' ? [commits.from] : [], 1);
      expect(stored().lastWork.text).not.toContain('worked on since');
    }, LONG);

    it.each(waits)('ruling 12: the same after a Stop, the chain at %s: the mark alone decides, so nothing is done', async (_step, stopAt) => {
      await plainBot();
      await cutSave(stopAt, BUILD);
      await startWaiting();
      await stop();
      fake.silent = ['image'];
      const from = fake.calls.length;
      await call30();
      fake.silent = [];
      expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
      await expectOver('unsure', PASSED);
    }, LONG);
  });

  // ─── 83 ───

  describe("83: a cut around the chain's own order Running", () => {
    /** The times that the maintenance record had for Running, in order. */
    function orders(): string[] {
      const times: string[] = [];
      afterWrite = (name, b1) => { const r = name === 'instances.json' ? b1?.maintenance : null; if (r?.state === 'running' && times.at(-1) !== r.orderedAt) times.push(r.orderedAt); };
      return times;
    }

    it.each(['off', 'maintenance'] as const)('table: ordered, a stopped bot in %s, the manager stops between the save of the time and the order: the order is given with that time', async (state) => {
      await downWithSite(state);
      const chain = await cutSave('before the order', ON);
      expect(chain).toMatchObject({ step: 'start', orderedAt: expect.any(String), before: { state, ran: false } });
      expect(stored()).toMatchObject({ pendingApply: true, maintenance: { state, settled: true } });
      const times = orders();
      const from = await startManager();
      afterWrite = null;
      expect(times).toEqual([chain.orderedAt]);
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, orderedAt: chain.orderedAt });
      expect(h.hooks).toEqual(['running']);
      expectDocker(from, [], 1);
      await expectWaited(STARTED);
    }, LONG);

    it.each(['off', 'maintenance'] as const)('ruling 11, table: ordered, a stopped bot in %s, the manager stops right after the order was recorded: no second order, and the outcome says that the State is not settled', async (state) => {
      await downWithSite(state);
      const chain = await cutSave('after the order was recorded', ON);
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: false, orderedAt: chain.orderedAt });
      const times = orders();
      const from = await startManager();
      afterWrite = null;
      expect(times.filter(time => time !== chain.orderedAt)).toEqual([]);
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: false, orderedAt: chain.orderedAt });
      expect(h.hooks).toEqual([]);
      expectDocker(from, [], 1);
      expect(app()).toMatchObject({ state: 'running' });
      const { text } = stored().lastWork;
      expect(text).toMatch(/^Your changes are saved/);
      expect(text).toMatch(/can't confirm/i);
      expect(text).toMatch(/State|Running/);
      expect(text).not.toContain('worked on since');
      await expectOver('unsure', text);
    }, LONG);

    it('table: ordered, the manager stops after the order settled: the bot runs, so there is no second order and no second start', async () => {
      await downWithSite('off');
      const chain = await cutSave('after the order settled', ON);
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, orderedAt: chain.orderedAt });
      const times = orders();
      const from = await startManager();
      afterWrite = null;
      expect(times.filter(time => time !== chain.orderedAt)).toEqual([]);
      expect(h.hooks).toEqual([]);
      expect(builtCommits(from)).toEqual([]);
      expect(app()).toMatchObject({ state: 'running' });
      await expectWaited(STARTED);
    }, LONG);

    it("a build before the order: the time is saved with the step start, which has the build's commit", async () => {
      await siteComesOn();
      expect(await maintenance.runMaintenanceOrder('b1', 'off', '')).toMatchObject({ settled: true });
      const first = await cutSave('in the build', ON);
      expect(first).toMatchObject({ step: 'build', commit: commits.from });
      expect(first).not.toHaveProperty('orderedAt');
      let second: any;
      afterWrite = (name, b1) => { if (at('start')(name, b1)) second ??= { ...b1.chain, state: b1.maintenance.state, mark: b1.pendingApply }; };
      const from = await startManager();
      afterWrite = null;
      expect(second).toMatchObject({ commit: commits.from, orderedAt: expect.any(String), state: 'off', mark: true });
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, orderedAt: second.orderedAt });
      expectDocker(from, [commits.from], 1);
      await online();
      expect(stored().lastWork).toMatchObject({ outcome: 'good', text: expect.stringMatching(/^Your changes are saved and B1 was started with them\./) });
    }, LONG);

    it('table: ordered x refused: told as not started, the State stays Off, and no text says that nothing was changed', async () => {
      await downWithSite('off');
      await cutSave('before the order', ON);
      const before = stored().maintenance;
      refuse = (name, b1) => name === 'instances.json' && b1?.maintenance?.state === 'running';
      const from = await startManager();
      refuse = null;
      expectDocker(from, [], 0);
      expect(stored().maintenance).toEqual(before);
      const { text } = stored().lastWork;
      expect(text).toMatch(/^Your changes are saved, but B1 was not started: .*ENOSPC/);
      expect(text).not.toContain('nothing was changed');
      await expectOver('bad', text);
    }, LONG);

    it("a person's order Off after the chain's own order Running, while the chain waits: the bot stays Off", async () => {
      await downWithSite('off');
      const chain = await cutSave('after the order settled', ON);
      await startWaiting();
      expect(await maintenance.runMaintenanceOrder('b1', 'off', '')).toMatchObject({ settled: true });
      expect(Date.parse(stored().maintenance.orderedAt)).toBeGreaterThan(Date.parse(chain.orderedAt));
      const from = fake.calls.length;
      await call30();
      expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
      expect(stored().maintenance).toMatchObject({ state: 'off', settled: true });
      await expectOver('unsure', PASSED);
    }, LONG);
  });

  // ─── 88 ───

  describe('88: the steps of a run after a cut', () => {
    const list = () => stored().lastWork.steps.map((s: any) => [s.id, s.label, s.state]);

    it('at build: the save stands first as done, then the steps that ran', async () => {
      await plainBot();
      await cutSave('in the build', BUILD);
      await startManager();
      await online();
      expect(list().map(([id, , state]: string[]) => `${id}:${state}`)).toEqual(['save:done', 'fetch:done', 'build:done', 'start:done', 'online:done']);
      expect(list()[0][1]).toBe('Saving');
      expect(list()[3][1]).toBe('Restarting');
    }, LONG);

    it.each<[string, () => Promise<void>, Record<string, unknown>, Stop, string]>([
      ['behind a build', plainBot, BUILD, 'after the step start', 'Restarting'],
      ['without a build', plainBot, SETTING, 'before the up', 'Restarting'],
      ['of a stopped bot', () => downWithSite(), ON, 'before the up', 'Starting'],
      ['that had ended', plainBot, SETTING, 'after the end of the start', 'Restarting'],
    ])('at start, %s: the save stands first as done, and no step is told that did not run', async (_what, bot, changes, stopAt, label) => {
      await bot();
      await cutSave(stopAt, changes);
      await startManager();
      await online();
      expect(list()[0]).toEqual(['save', 'Saving', 'done']);
      expect(list().at(-1)).toEqual(['online', expect.any(String), 'done']);
      expect(list()).toContainEqual(['start', label, 'done']);
      for (const [, , state] of list()) expect(state).toBe('done');
    }, LONG);
  });
});
