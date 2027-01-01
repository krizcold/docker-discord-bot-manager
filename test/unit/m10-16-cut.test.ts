import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-16, cases 20 to 26, 56 and 57, and ruling 15: a stop of the manager cuts an add after its answer, in its build, at
// its start, in its wait or in the run after a first cut; and the same form sent again, for each state of the first
// request. A cut is a copy of the disk and of docker; the add then runs out, the copy is put back, and the calls of the
// manager's start run over it. The source is the real git clone of nm92-bot.ts, and the add makes the bot itself.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-16-cut-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    onFetch: null as null | (() => unknown), onCheck: null as null | (() => unknown),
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
  const listing = () => (fake.silent.includes('ps') ? null : Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service })));
  return {
    ...real,
    verifyComposeProjectRunning: async () => { await h.onCheck?.(); return { allRunning: true, problems: [] }; },
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listComposeContainers: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  return { ...real, fetchSourceHeld: async (id: string) => { await h.onFetch?.(); return real.fetchSourceHeld(id); } };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_inst: unknown, action: string) => {
    if (action !== 'maintenance') return { ok: true, status: 200, body: { success: true } };
    const { fake } = await import('./nm72-fake');
    if (fake.containers['b1-app-1']?.state !== 'running') return { ok: false, error: 'connect ECONNREFUSED' };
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
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { chainOpenText, chainRules, resumeChains } from '../../src/instance/chain';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as maintenance from '../../src/instance/maintenance';
import { m, resetMigrate, SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { DB } from './nm72-bot';
import { cutBench } from './nm86-cut';
import { goingBackBench } from './nm92-bot';

const cut = cutBench(h);
const back = goingBackBench(h);
const { commits, app, runs, builtCommits, moveOrigin, patchRecord } = back;

const LONG = 60_000;
const FORM = '3f0c1a52-7d1e-4a5b-9c86-0d2b6f1e7a90';
const P = '/app/settings.json';
const TEXT = '{"key":"typed-in-the-form"}';
const TOKEN = 'q7Zk4Wx9Jv2Rb8Ty';
const REPO = { name: 'Extra', url: 'https://github.com/x/extra-modules', branch: 'main' };
const REPO_TOKEN = 'ghp_Ab3dEf6hIj9kLm2nOp5q';
const IMAGE = 'example/bot:1';
const registryFile = path.join(h.dir, 'instances.json');
const botsDir = path.join(h.dir, 'bots');
/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;

const DONE = 'B1 was added and started.';
const WAITS = ' The manager waits until it says that it is online, 10 minutes at most.';
const SINCE = 'B1 was added. It was started since, so the manager had nothing left to do for the add.';
const PASSED = 'B1 was added. The manager stopped before it had built and started it, and B1 was worked on since, so nothing more was done. Try again goes on with it.';
const CUT_OFF = "The adding of B1 was cut off: can't confirm how it ended.";
const BUSY = 'B1 is being worked on (adding). Nothing was changed.';
const OPEN = 'Its adding has not ended. Wait for it; once nothing works on this bot or on its database, the manager goes on with it or ends it by itself within a minute, unless its disk refuses to save; nothing was changed';

type Form = Record<string, unknown>;
type Hook = (name: string, bot: any) => void;
let addBot: (form: Form) => Promise<any>;
/** Whether the module of the server's routes alone, which src/index.ts loads before resumeChains, sets the rule. */
let ruleByServer = false;
let beforeWrite: Hook | null = null;
let afterWrite: Hook | null = null;
let refuse: ((name: string, bot: any) => boolean) | null = null;
let printed: string[] = [];
let botId = '';

const form = (over: Form = {}): Form => ({
  form: FORM, sourceId: 'src1', name: 'B1', vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN },
  files: [{ path: P, body: TEXT, enabled: true }], repositories: [{ ...REPO, githubToken: REPO_TOKEN }], ...over,
});
/** A blank address of the database: the build makes one. */
const withDatabase = (): Form => form({ vars: { LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN } });

const records = (): Record<string, any> => (fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, 'utf-8')).instances : {});
const stored = (): any => records()[botId];
const folders = () => (fs.existsSync(botsDir) ? fs.readdirSync(botsDir) : []);
const mark = () => path.join(botsDir, botId, '.adding');
const deployedCompose = () => (h.mode === 'casaos' ? path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml') : path.join(botsDir, botId, 'docker-compose.yml'));
const services = (): Record<string, any> => YAML.parse(fs.readFileSync(deployedCompose(), 'utf-8')).services;
const deliveredFile = () => path.join(h.mode === 'casaos' ? path.join(h.dir, 'DATA', 'AppData', 'b1') : path.join(botsDir, botId), '.smdb-config', ...P.split('/').slice(1));
const environment = () => JSON.parse(app().def).environment as Record<string, string>;
const containers = () => structuredClone(fake.containers);
const images = () => Object.keys(fake.images).filter(name => name.startsWith('b1-'));
const upsOfApp = (from: number) => fake.calls.slice(from).filter(c => /^compose .* up /.test(c) && !/ [\w-]*postgres$/.test(c));
const changing = (from: number) => fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c));
const steps = () => stored().lastWork.steps.map((s: any) => `${s.id}:${s.state}`);
const idle = () => cut.idle(botId);

function expectDocker(from: number, builds: string[], starts: number): void {
  expect({ builds: builtCommits(from), starts: upsOfApp(from).length }).toEqual({ builds, starts });
}

/** The bot says that it is online, which ends the wait after its start. */
async function online(): Promise<void> {
  const waits = () => !!containerManager.withoutRecordSecrets(containerManager.getBot(botId))?.onlineWait;
  // Repeated, since a report of the millisecond in which the wait began does not count.
  for (const until = performance.now() + 10_000; waits() && performance.now() < until;) {
    recordReport(botId, 'online');
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(waits()).toBe(false);
  forgetReport(botId);
}

// ─── The add, its cuts, and the manager's start ───

type Stop = keyof typeof stops;
const isRegistry = (name: string) => name === 'instances.json';
/** Where the manager stops; each arms its hook and leaves disk and docker as they are there. */
const stops = {
  'right after the save of the bot': () => { afterWrite = (name, bot) => { if (isRegistry(name) && bot?.chain) cut.takeCut(); }; },
  'in the build': () => { fake.onBuild = () => cut.takeCut(); },
  "after the database's address was stored": () => { afterWrite = name => { if (name === 'storage.json' && envManager.getEnvVars(folders()[0]).DATA_BACKEND_URL) cut.takeCut(); }; },
  "after the database's record was stored": () => { afterWrite = (name, bot) => { if (isRegistry(name) && bot?.fleetDb) cut.takeCut(); }; },
  'between the compose file and the commit': () => {
    const stage = storeFile.stageFileKeepingOwner;
    vi.spyOn(storeFile, 'stageFileKeepingOwner').mockImplementation((file, ...rest) => {
      const staged = stage(file, ...rest);
      return { drop: staged.drop, put: () => { staged.put(); if (file.endsWith('docker-compose.yml')) cut.takeCut(); } };
    });
  },
  "between the build's end and the step start": () => { beforeWrite = (name, bot) => { if (isRegistry(name) && bot?.chain?.step === 'start') cut.takeCut(); }; },
  'after the step start': () => { afterWrite = (name, bot) => { if (isRegistry(name) && bot?.chain?.step === 'start') cut.takeCut(); }; },
  'with the containers up': () => { h.onCheck = () => cut.takeCut(); },
  'in the wait': () => { afterWrite = (name, bot) => { if (isRegistry(name) && bot?.lastWork?.kind === 'add') cut.takeCut(); }; },
};
function disarm(): void {
  beforeWrite = afterWrite = null;
  h.onCheck = h.onFetch = null;
  Object.assign(fake, { onBuild: null, onUp: null });
}
function putBack(): void {
  containerManager.endOnlineWait(botId, 'cut');
  disarm();
  cut.putBack();
}

async function add(given = form()): Promise<any> {
  const answer = await addBot(given);
  const told = answer?.body ?? answer;
  expect(told).toMatchObject({ id: expect.any(String), name: 'B1', opId: expect.any(String), again: false });
  botId = told.id;
  return told;
}
/** One add, which the manager's stop cuts there. */
async function cutAdd(stopAt: Stop | 'right after the answer', given = form()): Promise<any> {
  if (stopAt !== 'right after the answer') stops[stopAt]();
  const { opId } = await add(given);
  if (stopAt === 'right after the answer') cut.takeCut();
  await idle();
  putBack();
  expect(Object.keys(records())).toEqual([botId]);
  if (stopAt === 'in the wait') return undefined;
  const { chain } = stored();
  expect(chain).toMatchObject({ id: opId, kind: 'add', before: { state: 'running', ran: false } });
  expect(chain).not.toHaveProperty('resumed');
  return chain;
}
/** Cut at `build` before anything is built, or at `start` with the app up and newer code in the source. */
type At = 'build' | 'start';
async function cutAt(step: At, given = form()): Promise<any> {
  const chain = await cutAdd(step === 'build' ? 'in the build' : 'with the containers up', given);
  expect(chain).toMatchObject({ step });
  if (step === 'start') expect(app()).toMatchObject({ state: 'running' });
  return chain;
}

/** The manager's start: answers how many docker calls came before it. */
async function boot(): Promise<number> {
  const from = fake.calls.length;
  forgetReport(botId);
  containerManager.removeCutAdds();
  await cut.boot();
  await idle();
  return from;
}
/** The manager's start while the disk refuses to record that the chain goes on, so that it waits. */
async function startWaiting(): Promise<void> {
  refuse = (name, bot) => isRegistry(name) && !!bot?.chain?.resumed;
  await boot();
  refuse = null;
  expect(stored().chain).toMatchObject({ kind: 'add' });
  expect(stored().chain).not.toHaveProperty('resumed');
}
/** What src/index.ts calls every 30 s. */
async function call30(): Promise<number> {
  const from = fake.calls.length;
  resumeChains();
  await idle();
  return from;
}
/** How often the rule of the add is handed a cut chain. */
const handed = () => vi.spyOn(chainRules.get('add')!, 'resume');

/** The first start of the manager was enough: one more finds nothing to do. */
async function expectSettled(): Promise<void> {
  const seen = () => {
    const { chain, lastWork, adding, addForm, onlineWait, maintenance: state, pendingApply, status, lastBuiltCommit } = stored();
    return { chain, lastWork, adding, addForm, onlineWait, state, pendingApply, status, lastBuiltCommit, containers: containers(), images: Object.keys(fake.images).sort(), folders: folders(), bots: Object.keys(records()) };
  };
  const rule = handed();
  const before = seen();
  expect(changing(await boot())).toEqual([]);
  expect(seen()).toEqual(before);
  expect(rule).not.toHaveBeenCalled();
  rule.mockRestore();
}
/** The form's record stands: names and paths, and the source. */
const expectNotDone = (given = form()) => {
  expect(stored().adding).toEqual({ vars: expect.any(Array), files: [P], source: 'src1' });
  expect([...stored().adding.vars].sort()).toEqual(Object.keys(given.vars as object).sort());
  expect(stored().addForm).toBe(FORM);
};
/** The good end: a wait of its own, during which the add is not done, then "online". */
async function expectWaited(given = form()): Promise<void> {
  const { lastWork, onlineWait } = stored();
  expect(lastWork).toMatchObject({ kind: 'add', by: 'person', outcome: 'unsure', waits: true, text: `${DONE}${WAITS}` });
  expect(onlineWait).toMatchObject({ id: lastWork.id, kind: 'add', by: 'person' });
  expect(stored()).not.toHaveProperty('chain');
  expectNotDone(given);
  await online();
  expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'good', text: `${DONE} It is online.` });
  expect(stored()).not.toHaveProperty('adding');
  expect(stored()).not.toHaveProperty('chain');
  expect(stored().addForm).toBe(FORM);
  await expectSettled();
}
/** An end without a wait. */
async function expectOver(outcome: 'good' | 'bad' | 'unsure', text: unknown, given = form()): Promise<void> {
  expect(stored().lastWork).toMatchObject({ kind: 'add', by: 'person', outcome, text });
  expect(stored().lastWork).not.toHaveProperty('waits');
  expect(stored()).not.toHaveProperty('onlineWait');
  expect(stored()).not.toHaveProperty('chain');
  if (outcome === 'good') expect(stored()).not.toHaveProperty('adding');
  else expectNotDone(given);
  expect(stored().addForm).toBe(FORM);
  await expectSettled();
}

beforeAll(async () => {
  back.makeOrigin();
  await import('../../src/webui/routes/bots');
  ruleByServer = chainRules.has('add');
  // By a variable, so that each case fails for itself while the module is not there.
  const file = new URL('../../src/instance/addBot.ts', import.meta.url).href;
  addBot = await import(file).then(module => module.addBot, (err) => async () => { throw err; });
}, LONG);
beforeEach(() => {
  printed = [];
  botId = '';
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation((...args) => { printed.push(format(...args)); });
  disarm();
  refuse = null;
  back.reset();
  const list = path.join(h.dir, 'sources.json');
  const { sources } = JSON.parse(fs.readFileSync(list, 'utf-8'));
  // The address tells what the app can do; the clone's own remote is the origin of the rig.
  sources.src1.url = SMDB;
  fs.writeFileSync(list, JSON.stringify({ sources: { ...sources, image1: { ...sources.src1, id: 'image1', url: IMAGE, sourceType: 'docker-image', imageRef: IMAGE } } }));
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  resetMigrate();
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  Object.assign(maintenance.MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  cut.forgetCut();
  for (const left of ['active-ops.json', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const name = path.basename(String(file));
    const bot = String(file) === registryFile ? Object.values(JSON.parse(String(data)).instances)[0] : null;
    if (refuse?.(name, bot)) throw new Error('ENOSPC: no space left on device, write');
    beforeWrite?.(name, bot);
    write(file, data, ...rest);
    afterWrite?.(name, bot);
  });
});
afterEach(async () => {
  disarm();
  refuse = null;
  if (botId) {
    await idle();
    containerManager.endOnlineWait(botId, 'next case');
    forgetReport(botId);
  }
  vi.restoreAllMocks();
});
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  cut.removeCut();
});

// ─── 20 ───

describe('M10-16A 20: the manager stops right after the answer', () => {
  it("the server's routes set the rule of the add, so that the manager's start has it before it looks at the chains", () => {
    expect(ruleByServer).toBe(true);
  });

  it.each(['docker', 'casaos'] as const)('%s: every store holds the form at the answer, and the bot is built and started with it, once', async (mode) => {
    h.mode = mode;
    const from = fake.calls.length;
    const answer = await add();
    expect(changing(from)).toEqual([]);
    cut.takeCut();
    await idle();
    putBack();
    const inStores = () => {
      expect(envManager.getEnvVars(botId)).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN });
      expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug' });
      expect(configFileManager.getConfigFiles(botId)).toMatchObject([{ path: P, body: TEXT, enabled: true }]);
      expect(containerManager.getBot(botId)!.firstRepos).toEqual([{ id: expect.any(String), ...REPO, token: REPO_TOKEN }]);
    };
    inStores();
    expect(stored().chain).toMatchObject({ id: answer.opId, kind: 'add', step: 'build' });
    expect(fs.existsSync(mark())).toBe(false);
    const rule = handed();
    const booted = await boot();
    expect(rule.mock.calls).toEqual([[botId, expect.objectContaining({ id: answer.opId, step: 'build', resumed: true })]]);
    rule.mockRestore();
    expectDocker(booted, [commits.from], 1);
    inStores();
    expect(services().app.environment).toMatchObject({ LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN });
    expect(environment()).toMatchObject({ LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN });
    expect(fs.readFileSync(deliveredFile(), 'utf-8')).toBe(TEXT);
    expect(stored().lastWork.id).toBe(answer.opId);
    expect(steps()).toEqual(['fetch:done', 'build:done', 'start:done', 'online:working']);
    await expectWaited();
    expect(steps()).toEqual(['fetch:done', 'build:done', 'start:done', 'online:done']);
  }, LONG);

  it('right after the save of the bot, with the mark on its folder: the mark goes, the bot stays, and the add goes on', async () => {
    await cutAdd('right after the save of the bot');
    expect(fs.existsSync(mark())).toBe(true);
    expectDocker(await boot(), [commits.from], 1);
    expect(fs.existsSync(mark())).toBe(false);
    expect(folders()).toEqual([botId]);
    await expectWaited();
  }, LONG);

  it('a bot from a ready image: its image is fetched and it is started', async () => {
    await cutAdd('right after the answer', form({ sourceId: 'image1', repositories: [] }));
    expect(stored()).toMatchObject({ sourceId: null, sourceType: 'docker-image', imageRef: IMAGE, adding: { source: 'image1' } });
    const from = await boot();
    expectDocker(from, [], 1);
    expect(Object.values(fake.containers)).toMatchObject([{ image: IMAGE, state: 'running' }]);
    expect(stored().lastWork.steps[0]).toMatchObject({ id: 'fetch', label: 'Getting the image', state: 'done' });
    await expectOver('good', `${DONE} The manager can't see whether it answers in Discord.`);
  }, LONG);
});

// ─── 21 and 22 ───

describe('M10-16A 21 and 22: a cut in the build, or before the step start is saved', () => {
  const BUILD_FAILED = /^B1 was added, but it could not be built: .*the build broke/s;

  it.each<[Stop, () => Form]>([
    ['in the build', form],
    ["after the database's address was stored", withDatabase],
    ["after the database's record was stored", withDatabase],
    ['between the compose file and the commit', form],
    ['between the compose file and the commit', withDatabase],
    ["between the build's end and the step start", form],
    ["between the build's end and the step start", withDatabase],
  ])('%s: built again, then started, with one image and one database', async (stopAt, given) => {
    const database = given === withDatabase;
    expect(await cutAdd(stopAt, given())).toMatchObject({ step: 'build' });
    const address = envManager.getEnvVars(botId).DATA_BACKEND_URL;
    if (database) expect(address).toMatch(/^postgresql:/);
    expect(stored().lastBuiltCommit).toBe(stopAt === "between the build's end and the step start" ? commits.from : null);
    expect(app()).toBeUndefined();
    expectDocker(await boot(), [commits.from], 1);
    expect(images()).toEqual([services().app.image]);
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
    expect(stored().lastBuiltCommit).toBe(commits.from);
    if (database) {
      expect(envManager.getEnvVars(botId).DATA_BACKEND_URL).toBe(address);
      expect(stored().fleetDb).toMatchObject({ containerName: DB });
      expect(Object.keys(services()).filter(name => name.includes('postgres'))).toHaveLength(1);
      expect(Object.values(fake.containers).filter(c => c.image.startsWith('postgres'))).toHaveLength(1);
      expect(fake.containers[DB]).toMatchObject({ state: 'running' });
    }
    await expectWaited(given());
  }, LONG);

  it('in the build, and newer code came since: the newest code is built, started and recorded', async () => {
    await cutAt('build');
    moveOrigin(commits.to);
    expectDocker(await boot(), [commits.to], 1);
    expect(runs()).toBe(commits.to);
    expect(stored().lastBuiltCommit).toBe(commits.to);
    await expectWaited();
  }, LONG);

  it.each<Stop>(['in the build', 'between the compose file and the commit', "between the build's end and the step start"])('%s, and the build after the cut fails: told, nothing is started, and the commit of the last build reads unknown', async (stopAt) => {
    await cutAdd(stopAt);
    fake.buildFail = () => 'the build broke';
    const from = await boot();
    fake.buildFail = null;
    expect(upsOfApp(from)).toEqual([]);
    expect(app()).toBeUndefined();
    expect(stored().lastBuiltCommit).toBeNull();
    expect(stored().status).toBe('error');
    expect(steps()).toEqual(['fetch:done', 'build:failed', 'start:not-reached']);
    expect(stored().failedWork).toMatchObject({ id: stored().lastWork.id, kind: 'add' });
    expect(stored().lastWork.text).not.toContain('still runs');
    await expectOver('bad', expect.stringMatching(BUILD_FAILED));
  }, LONG);

  it('the save of the step start is refused in the run after the cut: nothing is started, and it is told', async () => {
    await cutAt('build');
    refuse = (name, bot) => isRegistry(name) && bot?.chain?.step === 'start';
    const from = await boot();
    refuse = null;
    expectDocker(from, [commits.from], 0);
    await expectOver('bad', 'B1 was added and built, but it was not started: the manager could not save that it was built (ENOSPC: no space left on device, write).');
  }, LONG);
});

// ─── 23 ───

describe('M10-16A 23: a cut at the start', () => {
  it('before a container: started with the commit of the chain, and not built again', async () => {
    const chain = await cutAdd('after the step start');
    expect(chain).toMatchObject({ step: 'start', commit: commits.from });
    expect(app()).toBeUndefined();
    moveOrigin(commits.to);
    expectDocker(await boot(), [], 1);
    expect(runs()).toBe(commits.from);
    expect(steps()).toEqual(['fetch:done', 'build:done', 'start:done', 'online:working']);
    await expectWaited();
  }, LONG);

  it('before a container, and the image is gone since: that commit is built, while the source has newer code', async () => {
    await cutAdd('after the step start');
    for (const name of images()) delete fake.images[name];
    moveOrigin(commits.to);
    expectDocker(await boot(), [commits.from], 1);
    expect(runs()).toBe(commits.from);
    await expectWaited();
  }, LONG);

  it.each<[string, () => Form]>([['', form], [' and with a database, which goes on running', withDatabase]])('with the containers up%s: stopped, then started with the commit of the chain', async (_what, given) => {
    const database = given === withDatabase;
    expect(await cutAt('start', given())).toMatchObject({ commit: commits.from });
    const [first, db] = [app().created, fake.containers[DB]?.created];
    moveOrigin(commits.to);
    const status: string[] = [];
    let handedAt: string | undefined;
    afterWrite = (name, bot) => {
      if (!isRegistry(name)) return;
      status.push(bot.status);
      if (bot.chain?.resumed) handedAt ??= bot.status;
    };
    let gone = false;
    fake.onUp = () => { gone ||= !app(); };
    const from = await boot();
    disarm();
    expect(handedAt).toBe('running');
    expect(status).toContain('stopping');
    expect(gone).toBe(true);
    expectDocker(from, [], 1);
    expect(app()).toMatchObject({ state: 'running' });
    expect(app().created).toBeGreaterThan(first);
    if (database) expect(fake.containers[DB]).toMatchObject({ state: 'running', created: db });
    expect(runs()).toBe(commits.from);
    expect(printed.join('\n')).not.toContain('Bot is already running');
    expect(steps()).toEqual(['fetch:done', 'build:done', 'stop:done', 'start:done', 'online:working']);
    await expectWaited(given());
  }, LONG);

  it('with the containers up, and the image is gone since: stopped, then that commit is built, while the source has newer code', async () => {
    await cutAt('start');
    for (const name of images()) delete fake.images[name];
    moveOrigin(commits.to);
    expectDocker(await boot(), [commits.from], 1);
    expect(runs()).toBe(commits.from);
    await expectWaited();
  }, LONG);

  it('docker gives no list before the start: nothing is stopped or started, and it is told', async () => {
    await cutAt('start');
    const before = containers();
    fake.silent = ['ps'];
    const from = await boot();
    fake.silent = [];
    expect(changing(from)).toEqual([]);
    expect(containers()).toEqual(before);
    // The regular look at docker, which sees the app again.
    await containerManager.syncContainerStates();
    await expectOver('bad', 'B1 was added and built, but it was not started: docker did not say whether a part of it runs already.');
  }, LONG);
});

// ─── 24 and 25 ───

describe('M10-16A 24: a second cut, inside the run after the first one', () => {
  it.each<[At, Stop, Stop]>([
    ['build', 'right after the save of the bot', 'in the build'],
    ['start', 'after the step start', 'with the containers up'],
  ])('at %s: it is not run again', async (step, first, second) => {
    await cutAdd(first);
    stops[second]();
    await boot();
    putBack();
    expect(stored().chain).toMatchObject({ step, resumed: true });
    const before = containers();
    const rule = handed();
    expect(changing(await boot())).toEqual([]);
    expect(rule).not.toHaveBeenCalled();
    expect(containers()).toEqual(before);
    await expectOver('unsure', CUT_OFF);
  }, LONG);
});

describe('M10-16A 25: a cut in the wait for "online"', () => {
  it('is told as such, nothing is built or started, and the add is not done', async () => {
    await cutAdd('in the wait');
    expect(stored()).toMatchObject({ onlineWait: { kind: 'add' }, lastWork: { waits: true } });
    expect(stored()).not.toHaveProperty('chain');
    const before = containers();
    const rule = handed();
    expect(changing(await boot())).toEqual([]);
    expect(rule).not.toHaveBeenCalled();
    expect(containers()).toEqual(before);
    expect(app()).toMatchObject({ state: 'running' });
    expect(steps()).toEqual(['fetch:done', 'build:done', 'start:done', 'online:not-reached']);
    await expectOver('unsure', `${DONE} Can't confirm that it is online: the manager restarted while it waited for that.`);
  }, LONG);
});

// ─── 26 and 56 ───

describe('M10-16A 26: a Start by hand ended online before the manager went on', () => {
  it.each<[At, Stop]>([['build', 'in the build'], ['start', 'after the step start'], ['start', 'with the containers up']])('the chain at %s, cut %s: nothing is built, stopped or started, and the add is done', async (step, stopAt) => {
    expect(await cutAdd(stopAt)).toMatchObject({ step });
    await startWaiting();
    // An app that is up already refuses a Start, so the person stops it first.
    if (app()) expect(await containerManager.stopBot(botId)).toMatchObject({ success: true });
    expect(await containerManager.startBot(botId)).toMatchObject({ success: true });
    await online();
    expect(stored().lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
    expect(stored()).not.toHaveProperty('adding');
    expect(stored().chain).toMatchObject({ kind: 'add', step });
    const before = containers();
    expect(changing(await call30())).toEqual([]);
    expect(containers()).toEqual(before);
    await expectOver('good', SINCE);
  }, LONG);
});

describe('M10-16A 56: another work came while the chain waited', () => {
  const stop = async () => { await containerManager.stopBot(botId); expect(app()).toBeUndefined(); };
  const backup = async () => { await fleetBackup.backupNow(botId); expect(stored().lastWork).toMatchObject({ kind: 'backup' }); };
  const acts: Array<[string, () => Form, () => Promise<void>]> = [
    ['a Stop', form, stop],
    ['a Start that fails', form, async () => {
      fake.upFail = /./;
      expect(await containerManager.startBot(botId)).toMatchObject({ success: false });
      fake.upFail = null;
    }],
    // With a database, since a bot of JSON files that is down refuses the order.
    ['an order Maintenance', withDatabase, async () => {
      expect(await maintenance.runMaintenanceOrder(botId, 'maintenance', 'Back soon')).toMatchObject({ settled: true });
      expect(stored().maintenance).toMatchObject({ state: 'maintenance' });
      expect(Date.parse(stored().maintenance.orderedAt)).toBeGreaterThan(Date.parse(stored().chain.startedAt));
    }],
    ['a Build by hand', form, async () => { expect(await containerManager.buildBot(botId)).toMatchObject({ success: true }); }],
    ['a Stop, then a Back up now that ends after it', withDatabase, async () => { await stop(); await backup(); }],
  ];
  const waits: At[] = ['build', 'start'];
  /** `build` with a database: its record stands, so that there is something to back up. */
  const cutHere = (step: At, given: () => Form) => (step === 'build' && given === withDatabase ? cutAdd("after the database's record was stored", given()) : cutAt(step, given()));

  it.each(acts.flatMap(([what, given, act]) => waits.map(step => [what, step, given, act] as const)))('%s, the chain at %s: nothing is built, stopped or started, and it is told', async (_what, step, given, act) => {
    await cutHere(step, given);
    await startWaiting();
    await act();
    const left = () => ({ containers: containers(), images: Object.keys(fake.images).sort(), maintenance: stored().maintenance, mark: stored().pendingApply, status: stored().status, commit: stored().lastBuiltCommit });
    const before = left();
    expect(changing(await call30())).toEqual([]);
    expect(left()).toEqual(before);
    await expectOver('unsure', PASSED, given());
  }, LONG);

  it.each(waits)('a Back up now alone, the chain at %s: the chain goes on', async (step) => {
    await cutHere(step, withDatabase);
    await startWaiting();
    await backup();
    expect(stored().chain).not.toHaveProperty('passed');
    expectDocker(await call30(), step === 'build' ? [commits.from] : [], 1);
    await expectWaited(withDatabase());
  }, LONG);

  it('ruling 6: another version was built, and the disk lost that a work came: the version in place tells it', async () => {
    const { commit } = await cutAt('start');
    await startWaiting();
    moveOrigin(commits.to);
    expect(await containerManager.buildBot(botId)).toMatchObject({ success: true });
    const { passed, ...chain } = stored().chain;
    expect(passed).toBe(true);
    patchRecord({ chain }, botId);
    expect([commit, stored().lastBuiltCommit]).toEqual([commits.from, commits.to]);
    const before = containers();
    expect(changing(await call30())).toEqual([]);
    expect(containers()).toEqual(before);
    await expectOver('unsure', PASSED);
  }, LONG);
});

// ─── 57 ───

describe('M10-16A 57: the stop before the start, in the run after a cut with the app up', () => {
  const refuseStop = (then = () => {}) => {
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || args[0] !== 'compose' || !(args.includes('rm') || args.includes('down'))) return undefined;
      then();
      return { code: 1, out: '', err: 'the daemon refused it' };
    };
  };
  const removed = (text: string) => { for (const word of ['could not be started', 'was started', 'was restarted.']) expect(text).not.toContain(word); };

  it('docker refuses it and shows the app running: told as the stop that failed, and nothing is started', async () => {
    await cutAt('start');
    const before = containers();
    refuseStop();
    const from = await boot();
    fake.extra = null;
    expect(upsOfApp(from)).toEqual([]);
    expect(containers()).toEqual(before);
    removed(stored().lastWork.text);
    expect(steps()).toEqual(['fetch:done', 'build:done', 'stop:failed', 'start:not-reached']);
    await expectOver('bad', expect.stringMatching(/^B1 was added and built, but the one that runs could not be stopped: .*the daemon refused it/s));
  }, LONG);

  it('ruling 4: docker answers no more after the stop: told as not known, and nothing is started', async () => {
    await cutAt('start');
    refuseStop(() => { fake.silent = ['ps']; });
    const from = await boot();
    Object.assign(fake, { extra: null, silent: [] });
    expect(upsOfApp(from)).toEqual([]);
    removed(stored().lastWork.text);
    expect(stored().lastWork.text).not.toContain('could not be stopped');
    await expectOver('unsure', expect.stringMatching(/^B1 was added and built\. Can't confirm whether the one that ran was stopped: .*the daemon refused it/s));
  }, LONG);

  it('docker shows the container from before after the stop and the start: unsure, and no wait', async () => {
    await cutAt('start');
    const { created } = app();
    h.onCheck = () => { app().created = created; };
    const from = await boot();
    disarm();
    expect(upsOfApp(from)).toHaveLength(1);
    await expectOver('unsure', "B1 was added and built. Can't confirm that it was restarted: docker still shows the container from before.");
  }, LONG);
});

// ─── Ruling 11 ───

describe('M10-16A, ruling 11: what a run after a cut shows of the form', () => {
  it('the build prints the token, a line of the settings file and the token of the module collection: none of them in a line, the outcome, the record or the file of the work', async () => {
    const line = 'the key of the file is w5Tn8Qe3Ua6Yo1Hi';
    await cutAt('build', form({ files: [{ path: P, body: `first\n${line}\npin: 48213377\nlast`, enabled: true }] }));
    printed = [];
    const said = `step 3 has ${TOKEN}\nstep 4 has ${line}\nstep 5 has ${REPO_TOKEN}\n#9 0.301 pin: 48213377`;
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'build' ? { code: 1, out: said, err: said } : undefined);
    await boot();
    fake.extra = null;
    const folder = path.join(h.dir, 'work-logs', botId);
    const work = fs.readdirSync(folder).map(name => fs.readFileSync(path.join(folder, name), 'utf-8')).join('\n');
    expect(work).toContain('step 4 has ***');
    for (const text of [work, fs.readFileSync(registryFile, 'utf-8'), JSON.stringify(containerManager.withoutRecordSecrets(containerManager.getBot(botId))), JSON.stringify(containerManager.getBotLogCollector(botId).getLogs()), printed.join('\n')]) {
      for (const hidden of [TOKEN, line, 'w5Tn8Qe3Ua6Yo1Hi', '48213377', REPO_TOKEN]) expect(text).not.toContain(hidden);
    }
    await expectOver('bad', expect.stringMatching(/^B1 was added, but it could not be built: /));
  }, LONG);
});

// ─── Ruling 15 ───

describe('M10-16A, ruling 15: the same form sent again never makes a second bot, and is told what the first request became', () => {
  /** What a request was told, whether addBot answers, answers with a body or throws. */
  async function sendAgain(given: Form): Promise<{ id?: string; error?: string; opId?: string }> {
    try {
      const answer = await addBot(given);
      return answer?.body ?? answer;
    } catch (err: any) {
      return { id: err.id ?? err.botId, error: err.message };
    }
  }
  /** The person changed the form before it was sent again, so what is stored shows which of the two it is of. */
  const changed = form({ name: 'Another name', vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'trace', DISCORD_TOKEN: 'another-token-9Kq2' }, files: [], repositories: [] });

  /** Sends the form twice more, as it was and changed: one bot, which stays as it is, and the error for each. */
  async function twiceMore(): Promise<string> {
    const disk = () => [fs.readFileSync(registryFile, 'utf-8'), ...['storage.json', 'configFiles.json'].map(name => fs.readFileSync(path.join(botsDir, botId, 'env', name), 'utf-8'))];
    const before = [...disk(), containers()];
    const from = fake.calls.length;
    const [same, other] = [await sendAgain(form()), await sendAgain(changed)];
    expect([...disk(), containers()]).toEqual(before);
    expect(changing(from)).toEqual([]);
    expect(Object.keys(records())).toEqual([botId]);
    expect(folders()).toEqual([botId]);
    expect([same.id, other.id]).toEqual([botId, botId]);
    expect([same.opId, other.opId]).toEqual([undefined, undefined]);
    expect(other.error).toBe(same.error);
    return same.error!;
  }
  /** Sends the form once more, a value changed, which is stored on the one bot and built. */
  async function goesOn(): Promise<void> {
    expect(await sendAgain(form({ vars: { ...form().vars as object, LOG_LEVEL: 'trace' } }))).toEqual({ success: true, id: botId, name: 'B1', opId: expect.any(String), again: true });
    expect([Object.keys(records()), folders()]).toEqual([[botId], [botId]]);
    expect(stored().envVars.LOG_LEVEL).toBe('trace');
    await idle();
  }

  it.each<[string, 'onFetch' | 'onCheck']>([['its build', 'onFetch'], ['its start', 'onCheck']])('under way, in %s', async (_what, at) => {
    let reached!: () => void;
    let goOn!: () => void;
    const there = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { goOn = resolve; });
    h[at] = () => { reached(); return held; };
    await add();
    await there;
    let error: string;
    try {
      error = await twiceMore();
    } finally {
      goOn();
      disarm();
    }
    expect(error).toBe(BUSY);
    await idle();
    await expectWaited();
  }, LONG);

  it('under way, in its wait for "online": it goes on with the one bot, which is waited for again', async () => {
    await add();
    await idle();
    await goesOn();
    await expectWaited();
  }, LONG);

  it('cut, and not taken up yet: told that it has not ended; the manager then goes on with the one bot', async () => {
    await cutAt('build');
    await startWaiting();
    expect(chainOpenText(stored().chain)).toBe(OPEN);
    expect(await twiceMore()).toBe(OPEN);
    expectDocker(await call30(), [commits.from], 1);
    await expectWaited();
  }, LONG);

  it('ended good', async () => {
    await add();
    await idle();
    await online();
    expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'good' });
    expect(await twiceMore()).toBe('B1 was added already. Change it in its settings.');
  }, LONG);

  it('ended bad: it goes on with the one bot', async () => {
    fake.buildFail = () => 'the build broke';
    await add();
    await idle();
    fake.buildFail = null;
    const { outcome, text } = stored().lastWork;
    expect(outcome).toBe('bad');
    expect(text).toMatch(/^B1 was added, but it could not be built: .*the build broke/s);
    await goesOn();
    await expectWaited();
  }, LONG);

  it('ended unsure, after a second cut: it goes on with the one bot', async () => {
    await cutAdd('right after the answer');
    stops['in the build']();
    await boot();
    putBack();
    await boot();
    expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'unsure', text: CUT_OFF });
    await goesOn();
    await expectWaited();
  }, LONG);
});
