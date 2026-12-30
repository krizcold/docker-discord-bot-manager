import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14, cases 62 and 76: a stop of the manager cuts a save between two of its writes. A cut is a copy of the disk and of
// docker right after one write; the save then runs out, the copy is put back, and the calls of the manager's start run over it.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-cut-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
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
vi.mock('simple-git', () => {
  const make = () => {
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
  return {
    ...real,
    getSource, getAllSources: () => [getSource('src1')], sourceHoldsCommit: async () => true,
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import { format } from 'util';
import YAML from 'yaml';
import * as configFileManager from '../../src/config/configFileManager';
import { redactSecrets } from '../../src/config/secretText';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { cutOpBadges, cutOpText } from '../../src/cli/tui/dbtext';
import { workNow } from '../../src/cli/tui/one/words';
import { saveChanges } from '../../src/instance/changeChain';
import { checkChanges } from '../../src/instance/changes';
import * as maintenance from '../../src/instance/maintenance';
import { fake } from './nm72-fake';
import { buildBench } from './nm86-bot';
import { cutBench } from './nm86-cut';

const bench = buildBench(h);
const { stored, services, botCompose, deployedCompose, reset, writeBot, runningBot, online } = bench;
const cut = cutBench(h);

const LONG = 60_000;
const P = '/app/settings.json';
const OLD = '{"key":"one"}';
const NEW = '{"key":"two"}';
const registryFile = path.join(h.dir, 'instances.json');
const CUT = "Can't confirm which of your last changes to B1 are saved: the manager stopped while it saved them. Open its settings and save again what is missing.";
const SAVED = 'Your changes are saved. B1';
/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;

let afterWrite: ((name: string, b1: any) => void) | null = null;
let refuse: ((name: string, b1: any) => boolean) | null = null;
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
async function underOff(): Promise<void> {
  await running();
  const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
  reg.instances.b1.maintenance = { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', held: { state: 'yes' } };
  fs.writeFileSync(registryFile, JSON.stringify(reg));
}

type Write = 'the chain' | 'the settings files' | 'the settings' | 'the record';
const IS: Record<Write, (name: string, b1: any) => boolean> = {
  'the chain': (name, b1) => name === 'instances.json' && b1?.chain?.step === 'save',
  'the settings files': name => name === 'configFiles.json',
  'the settings': name => name === 'storage.json',
  'the record': (name, b1) => name === 'instances.json' && b1?.chain?.step === 'saved',
};

/** Saves the changes and leaves disk and docker as they stood right after this write. */
async function cutAfter(write: Write, changes: unknown): Promise<void> {
  afterWrite = (name, b1) => { if (IS[write](name, b1)) cut.takeCut(); };
  expect(await saveChanges('b1', changes)).toMatchObject({ status: 200 });
  await cut.idle();
  afterWrite = null;
  cut.putBack();
  expect(stored().chain).toMatchObject({ kind: 'changes', step: write === 'the record' ? 'saved' : 'save' });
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

beforeAll(() => fs.mkdirSync(h.repo, { recursive: true }));
beforeEach(() => {
  printed = [];
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation((...args) => { printed.push(format(...args)); });
  afterWrite = null;
  refuse = null;
  reset();
  cut.forgetCut();
  for (const left of ['active-ops.json', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const name = path.basename(String(file));
    const b1 = String(file) === registryFile ? JSON.parse(String(data)).instances.b1 : null;
    if (refuse?.(name, b1)) throw new Error('ENOSPC: no space left on device, write');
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

  it.each<[string, () => Promise<void>, Record<string, unknown>, string]>([
    ['a running bot', running, change(), `${SAVED} uses them after its next restart.`],
    ['a running bot, a build needed', running, change(web), `${SAVED} uses them only after it is built again and restarted.`],
    ['a running bot that has no use for it', running, { devSite: 'none' }, `${SAVED} needs no restart for them.`],
    ['a stopped bot', stopped, change(), `${SAVED} uses them from its next start.`],
    ['a stopped bot, a build needed', stopped, change(web), `${SAVED} uses them only after it is built again and started.`],
    ['a bot that was never built', neverBuilt, change(), `${SAVED} uses them from its next start.`],
    ['an app that runs under Off', underOff, change(), `${SAVED} is Off, so it was not restarted. It uses them from its next start.`],
  ])('after the record, %s: everything is stored, and the end is the one that the save would have had', async (_what, bot, changes, text) => {
    await bot();
    await cutAfter('the record', changes);
    const { chain, lastWork, ranBeside, updatedAt, updateToken, ...record } = stored();
    await boot();
    expectEnded('good', text);
    expect(stored()).toMatchObject(record);
    await expectSettled();
  }, LONG);

  it('after the record, a settings file that is on no longer decrypts: the end is the one that the save would have had', async () => {
    const Q = '/app/second.json';
    await neverBuilt();
    configFileManager.setConfigFiles('b1', [{ path: P, body: OLD }, { path: Q, body: 'A' }]);
    await runningBot(false);
    const store = path.join(h.dir, 'bots', 'b1', 'env', 'configFiles.json');
    const files = JSON.parse(fs.readFileSync(store, 'utf-8')).files.map((f: any) => (f.path === Q ? { ...f, body: 'v2:00:00:00' } : f));
    fs.writeFileSync(store, JSON.stringify({ files }));
    await cutAfter('the record', change());
    await boot();
    expectEnded('good', `Your changes are saved. The stored text of ${Q} no longer decrypts. Until every such file has its text again, is turned off or is removed, a start leaves out all settings files of B1 and a build fails. B1 uses any other change after its next restart.`);
    expect(stored().pendingApply).toBe(true);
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
    expect(stored().pendingApply).toBe(true);
    await expectInUse();
    expect(environment()).toMatchObject({ API_KEY: 'a-new-secret' });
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

  it('a secret, and every save of the mark is refused: the next save sets it, though no store shows that something waits', async () => {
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
    expect(stored().pendingApply).toBe(true);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    await online();
    expect(environment()).toMatchObject({ API_KEY: 'a-new-secret' });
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
    refuse = (name, b1) => (name === 'instances.json' && b1?.chain?.step === 'saved') || (name === 'storage.json' && ++seen === 2);
    expect(await saveChanges('b1', { settings: { API_KEY: value } })).toMatchObject({ status: 500 });
    await cut.idle();
    refuse = null;
    expect(env()).toHaveProperty('API_KEY', value);
  }
  async function savedWhole(): Promise<void> {
    expect(await saveChanges('b1', { settings: { API_KEY: 'an-earlier-secret' } })).toMatchObject({ status: 200 });
    await cut.idle();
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
    expect(await saveChanges('b1', { settings: { MOOD: 'calm' } })).toMatchObject({ status: 200 });
    await cut.idle();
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
    refuse = (name, b1) => name === 'instances.json' && b1?.chain?.step === 'saved';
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
  it('a secret alone that stayed after a refused put-back: it is told as saved, and an empty request sets the mark that could not be saved', async () => {
    await running();
    let seen = 0;
    refuse = (name, b1) => (name === 'instances.json' && b1?.chain?.step === 'saved') || (name === 'storage.json' && ++seen === 2);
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
    expect(stored().pendingApply).toBe(true);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    await online();
    expect(environment()).toMatchObject({ API_KEY: 'a-new-secret' });
    expect(await saveChanges('b1', {})).toMatchObject({ status: 200, body: { need: 'none' } });
  }, LONG);

  it('plain settings alone: none is told as saved, and the text says that the bot still gets what it had before', async () => {
    await running();
    let seen = 0;
    refuse = (name, b1) => (name === 'instances.json' && b1?.chain?.step === 'saved') || (name === 'storage.json' && ++seen === 2);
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
