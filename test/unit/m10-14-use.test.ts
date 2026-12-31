import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14, cases 47 to 61, 80 and 89 with computer 1's rulings on M10-14D: what POST /api/bots/:id/changes does with what it
// stored, in the run that stored it. Asked over the manager's local socket; the real app, stores, containerManager,
// maintenance and source manager run over nm72-fake.ts with a real git clone, and the bot's hook is h.hook.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-use-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    /** Every store that a rename put into place, in order, with its new text. */
    landed: [] as Array<{ path: string; text: string }>,
    /** Called with the target and the new text before each rename; what it throws refuses the write. */
    onRename: null as null | ((target: string, text: string) => void),
    /** The state of each maintenance hook the bot was sent, and which operation held its lock then. */
    hooks: [] as Array<[string, string | null]>,
    hook: null as null | ((state: string) => any),
  };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const renameSync = (from: any, to: any) => {
    const target = String(to);
    const text = /\.(json|yml)$/.test(target) ? real.readFileSync(from, 'utf-8') : '';
    h.onRename?.(target, text);
    real.renameSync(from, to);
    h.landed.push({ path: target, text });
  };
  const mod = { ...real, renameSync };
  return { ...mod, default: mod };
});
vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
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
    verifyComposeProjectRunning: vi.fn(async () => ({ allRunning: true, problems: [] })),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async (_inst: unknown, action: string, _method: string, body: any) => {
    if (action !== 'maintenance') return { ok: true, status: 200, body: { success: true } };
    const { fake } = await import('./nm72-fake');
    if (fake.containers['b1-app-1']?.state !== 'running') return { ok: false, error: 'connect ECONNREFUSED' };
    h.hooks.push([body.state, (await import('../../src/docker/containerManager')).isBotBusy('b1')]);
    return await h.hook?.(body.state) ?? { ok: true, status: 200, body: { success: true, saved: true, restarting: true } };
  },
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));
vi.mock('../../src/instance/setAside', async (o) => ({ ...(await o<typeof import('../../src/instance/setAside')>()), noStartCause: async () => null }));

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import YAML from 'yaml';
import * as configFileManager from '../../src/config/configFileManager';
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import { recordReport } from '../../src/instance/botReport';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { MAINTENANCE_TIMING, resetMaintenanceState, runMaintenanceOrder } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import { createServers } from '../../src/webui/server';
import { m, resetMigrate } from './migrate-fake';
import { DB } from './nm72-bot';
import { composeCalls, fake } from './nm72-fake';
import { git, goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, services, deployedCompose, configHostFile, reset, writeBot, runningBot, online, commits, moveOrigin, makeOrigin, builtCommits, upsOfApp, patchRecord, runs } = bench;

const LONG = 90_000;
const APP = 'b1-app-1';
const IMAGE = 'example/bot:1';
const P = '/app/settings.json';
const NEW = '/app/new.json';
const OLD_BODY = '{"key":"one"}';
const BODY = '{"key":"two"}';
const SITE = { CLIENT_ID: '111222333444555666', DISCORD_CLIENT_SECRET: 'Zq7clientSecretValue0123456789', DEVS: '1,2' };
const SITE_URL = 'https://b1.dev.dbot.example.com';
const NO_ROOM = 'ENOSPC: no space left on device, rename';
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const envFile = path.join(h.dir, 'bots', 'b1', 'env', 'storage.json');
const filesFile = path.join(h.dir, 'bots', 'b1', 'env', 'configFiles.json');
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);

// ─── The texts ───

const RESTARTED = 'Your changes are saved and B1 was restarted with them.';
const STARTED = 'Your changes are saved and B1 was started with them.';
const FROM_NEXT_START = 'Your changes are saved. B1 uses them from its next start.';
const BUILT = 'Your changes are saved and B1 was built with them. It uses them from its next start.';
const STILL_RUNS = 'Your changes are saved, but B1 still runs with the old ones.';
const NOT_RUNNING = 'Your changes are saved, but B1 is not running.';
const SILENT = "Your changes are saved. Can't confirm whether B1 runs: docker did not answer.";
const RUNS_UNSURE = "Your changes are saved. B1 runs, but can't confirm that it uses them.";
const SITE_ON = `The address of its dev site is ${SITE_URL}.`;
const SITE_OFF = 'Its dev site is off.';
/** An error as the sentence that ends an outcome. */
const asReason = (error: string) => `${error.replace(/^Error: /, '').replace(/\.+$/, '')}.`;
/** Docker's and git's errors have line ends in them. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

// ─── The request ───

type Reply = { status: number; body: any };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-14-use-${process.pid}` : path.join(h.dir, 'manager.sock');
let servers: ReturnType<typeof createServers>;

function request(method: string, url: string, body?: unknown): Promise<Reply> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(text === undefined ? {} : { 'content-length': String(Buffer.byteLength(text)) }) };
    const req = http.request({ socketPath, method, path: url, agent: false, headers }, (res) => {
      let got = '';
      res.on('data', (c) => { got += c; });
      res.on('end', () => {
        let parsed: any;
        try { parsed = JSON.parse(got); } catch { parsed = got; }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(text);
  });
}

const SAVE = '/api/bots/b1/changes';
const idle = () => vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 60_000, interval: 5 });

/** Where the docker calls, the writes and the hooks of the save begin, and the containers that stood then. */
let begun: { calls: number; containers: typeof fake.containers; id?: string };
/** Sends the changes and waits for the end of the work. */
async function send(changes: Record<string, unknown>): Promise<Reply> {
  h.landed.length = 0;
  h.hooks.length = 0;
  begun = { calls: fake.calls.length, containers: structuredClone(fake.containers) };
  const r = await request('POST', SAVE, changes);
  await idle();
  begun.id = r.body.opId;
  return r;
}
async function saved(changes: Record<string, unknown>): Promise<Reply> {
  const r = await send(changes);
  expect([r.status, r.body]).toEqual([200, expect.objectContaining({ success: true })]);
  return r;
}

/** The hash of a file's stored text, as the form gets it. */
async function was(p = P): Promise<string> {
  const { body } = await request('GET', '/api/bots/b1/config');
  return body.files.find((f: any) => f.path === p).storedHash;
}

// ─── What the save did ───

const app = () => fake.containers[APP];
const envOfApp = () => JSON.parse(app().def).environment as Record<string, string>;
const environment = () => services().app.environment as Record<string, string>;
const builds = () => fake.calls.slice(begun.calls).filter(c => c.startsWith('build '));
const built = () => builtCommits(begun.calls);
const ups = () => upsOfApp(begun.calls);
const removals = () => ['rm', 'stop', 'down'].flatMap(sub => composeCalls(begun.calls, sub));
const untouched = () => {
  expect(ups()).toEqual([]);
  expect(removals()).toEqual([]);
  expect(fake.containers).toEqual(begun.containers);
};
/** One new container of the app, made once, and every other container is the one from before. */
const replacedOnce = () => {
  const { [APP]: before, ...others } = begun.containers;
  const { [APP]: now, ...rest } = fake.containers;
  expect(now?.state, 'the app runs').toBe('running');
  expect(now.created).toBeGreaterThan(before?.created ?? 0);
  expect(ups()).toHaveLength(1);
  expect(rest).toEqual(others);
};
const records = () => h.landed.filter(l => path.resolve(l.path) === registryFile).map(l => JSON.parse(l.text).instances.b1);
/** The chain of the save as each write of the registry left it, one entry for each step. */
const chainSteps = () => {
  const chains = records().map(b1 => b1.chain).filter(c => c?.id === begun.id);
  return chains.filter((c, i) => c.step !== chains[i - 1]?.step);
};
const stepNames = () => chainSteps().map(c => c.step);
const steps = (work = stored().lastWork) => work.steps.map((s: any) => `${s.id}:${s.state}`).join(' ');
const labels = () => Object.fromEntries(stored().lastWork.steps.map((s: any) => [s.id, s.label]));
const marked = () => stored().pendingApply === true;

/** The outcome was written in one save without the chain, and nothing of the chain is left. */
function expectChainGone(): void {
  const end = records().find(b1 => b1.lastWork?.id === begun.id);
  expect(end, 'the save of the outcome').toBeDefined();
  expect(end).not.toHaveProperty('chain');
  expect(stored()).not.toHaveProperty('chain');
  expect(stored()).not.toHaveProperty('lane');
  expect(JSON.parse(textOf(noteFile) ?? '{}')).toEqual({});
}

/** The work ended well and its bot is waited for; then the bot says that it is online. */
async function expectOnline(text: string, before: string): Promise<void> {
  const { lastWork, onlineWait } = stored();
  expect(lastWork).toMatchObject({ id: begun.id, kind: 'changes', by: 'person', outcome: 'unsure', text: `${text} ${WAITS}`, waits: true });
  expect(steps()).toBe(`${before} online:working`);
  expect(onlineWait).toMatchObject({ id: begun.id, kind: 'changes' });
  expect(marked()).toBe(false);
  expectChainGone();
  await online();
  expect(stored().lastWork).toMatchObject({ id: begun.id, outcome: 'good', text: `${text} It is online.` });
  expect(steps()).toBe(`${before} online:done`);
}
/** The work ended with this outcome, and nothing is waited for. */
function expectEnded(outcome: 'good' | 'bad' | 'unsure', text: string | RegExp, stepsNow: string | RegExp): void {
  const { lastWork } = stored();
  expect(lastWork).toMatchObject({ id: begun.id, kind: 'changes', by: 'person' });
  if (typeof text === 'string') expect([lastWork.outcome, flat(lastWork.text)]).toEqual([outcome, text]);
  else expect([lastWork.outcome, flat(lastWork.text)]).toEqual([outcome, expect.stringMatching(text)]);
  expect(lastWork).not.toHaveProperty('waits');
  expect(stored()).not.toHaveProperty('onlineWait');
  expect(steps()).toEqual(typeof stepsNow === 'string' ? stepsNow : expect.stringMatching(stepsNow));
  expectChainGone();
}

// ─── The bot ───

const ready = { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: IMAGE };
interface Setup { vars?: Record<string, string>; files?: Array<Record<string, unknown>> | null; image?: boolean; database?: boolean; over?: Record<string, unknown> }
/** b1 built from the older of two commits, started and online; the newer one waits at its source. */
async function running({ vars = {}, files = [{ path: P, body: OLD_BODY }], image = false, database = false, over = {} }: Setup = {}): Promise<void> {
  writeBot(database, { ...(image ? ready : {}), ...over });
  await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', COLOUR: 'red', DISCORD_TOKEN: 'm3Hd6Fs1Lc5Np0Gu', OLD_SECRET: 'm3Hd6Fs1Lc5Np0Gu.old', ...vars } });
  if (files) configFileManager.setConfigFiles('b1', files as unknown as configFileManager.BotConfigFile[]);
  await runningBot(database);
  expect(marked()).toBe(false);
  if (image) return;
  expect(runs()).toBe(commits.from);
  moveOrigin(commits.to);
}

const PLAIN = { settings: { LOG_LEVEL: 'debug' } };

// ─── The fork ───

const forkOrigin = path.join(h.dir, 'fork-modular-discord-bot');
const forkTemplate = path.join(h.dir, 'fork-template');
const forkRepo = path.join(h.dir, 'sources', 'src2', 'repo');
/** The commits of the fork after those of the bot's source: its clone stands at `older`. */
const fork = { older: '', newest: '' };
function makeFork(): void {
  git(h.dir, 'clone', '-q', '-c', 'core.autocrlf=false', '--branch', 'main', bench.origin, forkOrigin);
  for (const name of ['older', 'newest'] as const) {
    fs.writeFileSync(path.join(forkOrigin, 'docker-compose.yml'), `services:\n  app:\n    build: .\n    command: run-fork-${name}\n`);
    git(forkOrigin, 'add', '.');
    git(forkOrigin, 'commit', '-q', '-m', name);
    fork[name] = git(forkOrigin, 'rev-parse', 'HEAD');
    if (name === 'older') git(h.dir, 'clone', '-q', '-c', 'core.autocrlf=false', '--branch', 'main', '--single-branch', forkOrigin, forkTemplate);
  }
}
/** Adds the fork to the source list as src2, with a clone that has the bot's commit and not the fork's newest one. */
function addFork(): void {
  fs.cpSync(forkTemplate, forkRepo, { recursive: true });
  const file = path.join(h.dir, 'sources.json');
  const list = JSON.parse(fs.readFileSync(file, 'utf-8'));
  list.sources.src2 = { ...list.sources.src1, id: 'src2', url: forkOrigin, lastCommitHash: fork.older };
  fs.writeFileSync(file, JSON.stringify(list));
}
const reachFork = (reached: boolean) => { git(forkRepo, 'remote', 'set-url', 'origin', reached ? forkOrigin : path.join(h.dir, 'unreachable')); };

beforeAll(async () => {
  makeOrigin();
  makeFork();
  servers = createServers();
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
});
beforeEach(() => {
  h.onRename = null;
  Object.assign(h, { hook: null });
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.BOT_PORT_BIND;
  for (const level of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  vi.mocked(dockerClient.verifyComposeProjectRunning).mockReset();
  resetMigrate();
  reset();
  resetMaintenanceState();
  Object.defineProperty(m, 'fence', { value: { ok: true, on: false }, writable: true, configurable: true, enumerable: true });
  Object.defineProperty(m.sidecar, DB, { get: () => fake.containers[DB]?.state === 'running', enumerable: true, configurable: true });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  for (const left of ['work-logs', 'active-ops.json', 'vault.json']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
});
afterEach(async () => {
  h.onRename = null;
  fake.silent = [];
  await idle();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ─── The cases ───

const WEB = { webAuth: 'public' };
const MOUNT = { files: [{ path: NEW, body: 'second', was: null }] };
const siteBot = (over: Record<string, unknown> = {}): Setup => {
  process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
  process.env.BOT_PORT_BIND = '127.0.0.1';
  return { vars: SITE, over };
};
/** The bot whose dev site was turned off before its build, so that turning it on needs one. */
const siteOff = () => siteBot({ devSiteChoice: 'off' });
const hasSite = () => JSON.stringify(services().app.labels).includes('b1.dev.dbot.example.com');
const appGone = () => { delete fake.containers[APP]; };
const order = async (to: 'off' | 'maintenance') => {
  expect((await runMaintenanceOrder('b1', to, 'Back soon')).settled).toBe(true);
  h.hooks.length = 0;
};
type Down = 'Running' | 'Maintenance' | 'Off';
/** b1 in this State with no app running. */
async function down(state: Down, setup: Setup = {}): Promise<void> {
  await running(setup);
  if (state === 'Running') expect(await containerManager.stopBot('b1', { keepDatabase: true })).toMatchObject({ success: true });
  else await order(state === 'Off' ? 'off' : 'maintenance');
  appGone();
}
/** Off, and then its app started outside the manager. */
async function offButRuns(setup: Setup = {}): Promise<void> {
  await running(setup);
  const before = { ...app() };
  await order('off');
  fake.containers[APP] = { ...before, state: 'running', created: ++fake.seq };
}
/** Calls `then` once, as the save of the registry that has this step of the chain arrives; what it throws refuses that write. */
function atStep(step: string, then: () => void): void {
  let over = false;
  h.onRename = (target, text) => {
    if (over || path.resolve(target) !== registryFile || JSON.parse(text).instances.b1?.chain?.step !== step) return;
    over = true;
    then();
  };
}
/** Refuses every save of the registry that has this step of the chain. */
function refuseStep(step: string, then: () => void = () => {}): void {
  h.onRename = (target, text) => {
    if (path.resolve(target) !== registryFile || JSON.parse(text).instances.b1?.chain?.step !== step) return;
    then();
    throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' });
  };
}
const lift = () => { h.onRename = null; };
const BUILD_BROKE = 'Docker build failed with exit code 1: the build broke.';
const UP_FAILED = 'Docker compose up failed with exit code 1: compose up failed.';
const NOT_UP = 'Containers did not reach running state: another container ended.';
const buildBreaks = (then: () => void = () => {}) => { fake.buildFail = () => { then(); return 'the build broke'; }; };
/** Refuses the up of the app; the database's still works. */
const upBreaks = (then?: () => void) => { fake.upFail = / app( |$)/; fake.onUp = then ?? null; };
const works = () => { Object.assign(fake, { buildFail: null, upFail: null, onUp: null, onBuild: null, silent: [] }); };

describe('M10-14 47 and 48: a running bot', () => {
  it('47. every kind of change but the source: built once at the version in place, one new container of the app, the database kept, and one outcome', async () => {
    await running({ database: true });
    const before = stored();
    const r = await saved({
      settings: { LOG_LEVEL: 'debug', API_KEY: 'q7Zk4Wx9Jv2Rb8Ty' }, removed: ['COLOUR', 'OLD_SECRET'], webAuth: 'public', devSite: 'none',
      files: [{ path: P, body: BODY, was: await was() }, { path: NEW, body: 'second', readOnly: true, was: null }],
    });
    expect(r.body).toMatchObject({ need: 'build', starts: true });
    expect(built()).toEqual([commits.from]);
    replacedOnce();
    expect(removals()).toEqual([]);
    expect(runs()).toBe(commits.from);
    expect(app().image).toBe(services().app.image);
    expect(envOfApp()).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: 'q7Zk4Wx9Jv2Rb8Ty' });
    for (const gone of ['COLOUR', 'OLD_SECRET']) expect(envOfApp()).not.toHaveProperty(gone);
    expect([textOf(configHostFile(P)), textOf(configHostFile(NEW))]).toEqual([BODY, 'second']);
    expect(stepNames()).toEqual(['save', 'build', 'start']);
    const [, atBuild, atStart] = chainSteps();
    expect(atBuild.commit).toBe(commits.from);
    expect(atStart.commit).toBe(commits.from);
    expect(atStart).not.toHaveProperty('orderedAt');
    for (const step of ['build', 'start']) expect(records().find(b1 => b1.chain?.step === step).pendingApply).toBe(true);
    expect(labels()).toEqual({ save: 'Saving', fetch: 'Getting the code', build: 'Building', start: 'Restarting', online: 'Waiting until it is online' });
    expect(stored().maintenance).toEqual(before.maintenance);
    expect(h.hooks).toEqual([]);
    await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
  }, LONG);

  it('48. a plain value: no build, one new container', async () => {
    await running({ database: true });
    expect((await saved(PLAIN)).body).toMatchObject({ need: 'start', starts: true });
    expect(builds()).toEqual([]);
    replacedOnce();
    expect(removals()).toEqual([]);
    expect(envOfApp().LOG_LEVEL).toBe('debug');
    expect(stepNames()).toEqual(['save', 'start']);
    expect(labels()).toEqual({ save: 'Saving', start: 'Restarting', online: 'Waiting until it is online' });
    await expectOnline(RESTARTED, 'save:done start:done');
  }, LONG);

  it('48. the text of a file on a bot from a ready image: the start goes on to a real restart, and the chain is its one record', async () => {
    await running({ image: true });
    const [name, before] = Object.entries(fake.containers)[0];
    expect((await saved({ files: [{ path: P, body: BODY, was: await was() }] })).body.need).toBe('restart');
    expect(builds()).toEqual([]);
    expect(Object.keys(fake.containers)).toEqual([name]);
    expect(fake.containers[name].created).toBeGreaterThan(before.created);
    expect(textOf(configHostFile(P))).toBe(BODY);
    expect(marked()).toBe(false);
    expect(records().filter(b1 => b1.lane)).toEqual([]);
    expectEnded('good', `${RESTARTED} The manager can't see whether it answers in Discord.`, 'save:done start:done');
  }, LONG);

  it('nothing that the bot needs a restart for: the work ends after the store, and nothing is waited for', async () => {
    await running();
    expect((await saved({ devSite: 'none' })).body.need).toBe('none');
    untouched();
    expect(stepNames()).toEqual(['save', 'saved']);
    expectEnded('good', 'Your changes are saved. B1 needs no restart for them.', 'save:done');
  }, LONG);

  it.each(['Running', 'Maintenance'])('81. its app is gone at the end of the build, in %s: it is started without an order, and told as restarted', async (state) => {
    await running({ database: true });
    if (state === 'Maintenance') await order('maintenance');
    const { maintenance } = stored();
    fake.onBuild = appGone;
    await saved(WEB);
    expect(built()).toEqual([commits.from]);
    expect(app()?.state, 'the app runs').toBe('running');
    expect(ups()).toHaveLength(1);
    expect(stored().maintenance).toEqual(maintenance);
    expect(h.hooks).toEqual([]);
    expect(m.login.canLogin).toBe(state === 'Running');
    expect(chainSteps().at(-1)).not.toHaveProperty('orderedAt');
    expect(labels().start).toBe('Restarting');
    await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
  }, LONG);
});

describe('M10-14 49 to 53: the version', () => {
  it.each([['the last built commit is known', false], ['the record names no last built commit', true]])('49. the dev site turned on while newer code waits, %s: the version in place is built again, the update is still offered, and the address is told', async (_what, unknown) => {
    await running(siteOff());
    if (unknown) patchRecord({ lastBuiltCommit: null });
    await saved({ devSite: 'on' });
    expect(built()).toEqual([commits.from]);
    replacedOnce();
    expect(runs()).toBe(commits.from);
    expect(hasSite()).toBe(true);
    expect(envOfApp().DEV_SITE_URL).toBe(SITE_URL);
    await expectOnline(`${RESTARTED} ${SITE_ON}`, 'save:done fetch:done build:done start:done');
    expect(stored().lastBuiltCommit).toBe(commits.from);
    await sourceManager.fetchSource('src1');
    expect((await request('GET', '/api/bots/b1')).body.updateAvailable).toBe(true);
  }, LONG);

  it('7. the dev site turned off: no build, and the outcome says that it is off', async () => {
    await running(siteBot());
    expect(hasSite()).toBe(true);
    await saved({ devSite: 'off' });
    expect(builds()).toEqual([]);
    replacedOnce();
    expect(hasSite()).toBe(false);
    await expectOnline(`${RESTARTED} ${SITE_OFF}`, 'save:done start:done');
  }, LONG);

  it('7. a dev site that stays as it was is not told', async () => {
    await running(siteBot());
    await saved(PLAIN);
    expect(hasSite()).toBe(true);
    await expectOnline(RESTARTED, 'save:done start:done');
  }, LONG);

  describe('50. the image names no commit', () => {
    const unlabelled = async () => {
      await running();
      fake.images[app().image].labels = {};
    };
    it('the question is asked, and nothing is stored', async () => {
      await unlabelled();
      const disk = () => [registryFile, envFile, filesFile, deployedCompose()].map(textOf);
      const before = disk();
      const r = await send(WEB);
      const text = "The manager can't tell which version B1 has. Saving these changes builds the newest one, so B1 is updated too. Go on?";
      expect(r).toEqual({ status: 409, body: { success: false, asks: [{ kind: 'version', text }], error: `${text} Nothing was saved.` } });
      expect(disk()).toEqual(before);
      untouched();
    }, LONG);
    it('after a yes the newest is built', async () => {
      await unlabelled();
      await saved({ ...WEB, accept: ['version'] });
      expect(built()).toEqual([commits.to]);
      replacedOnce();
      expect(runs()).toBe(commits.to);
      const [, atBuild, atStart] = chainSteps();
      expect(atBuild).not.toHaveProperty('commit');
      expect(atStart).toMatchObject({ step: 'start', commit: commits.to });
      await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
    }, LONG);
  });

  describe('51. another source', () => {
    it('the newest of its code is fetched and built, though its clone is older and holds the commit in place', async () => {
      await running();
      addFork();
      await saved({ source: 'src2' });
      expect(built()).toEqual([fork.newest]);
      replacedOnce();
      expect(runs()).toBe(fork.newest);
      expect(stored()).toMatchObject({ sourceId: 'src2', lastBuiltCommit: fork.newest });
      const [, atBuild, atStart] = chainSteps();
      expect(atBuild).not.toHaveProperty('commit');
      expect(atStart).toMatchObject({ step: 'start', commit: fork.newest });
      await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
    }, LONG);

    it('one that cannot be fetched: bad with the reason, no older code of it is built, and the bot runs on; once it can be, an empty request builds the newest of it', async () => {
      await running();
      addFork();
      reachFork(false);
      await saved({ source: 'src2' });
      expect(built()).toEqual([]);
      untouched();
      expect(marked()).toBe(true);
      expect(stored().sourceId).toBe('src2');
      const outcome = stored().lastWork;
      expect(outcome).toMatchObject({ outcome: 'bad', steps: expect.any(Array) });
      expect(steps()).toBe('save:done fetch:failed build:not-reached start:not-reached');
      expectChainGone();
      const byHand = await containerManager.buildBot('b1', { requireFetch: true });
      expect(byHand).toMatchObject({ success: false, unfetched: true });
      expect(flat(outcome.text)).toBe(flat(`${STILL_RUNS} The build failed: ${asReason(byHand.error!)}`));

      reachFork(true);
      expect((await saved({})).body).toMatchObject({ need: 'build', starts: true });
      expect(built()).toEqual([fork.newest]);
      replacedOnce();
      await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
    }, LONG);
  });

  it('52. a bot from a ready image whose tag moved at the registry: built and started with the image it has, and nothing is pulled', async () => {
    await running({ image: true });
    const [name, before] = Object.entries(fake.containers)[0];
    fake.pullTo = { id: 'sha256:moved', digests: [] };
    expect((await saved(MOUNT)).body.need).toBe('build');
    expect(fake.calls.slice(begun.calls).filter(c => c.startsWith('pull '))).toEqual([]);
    expect(composeCalls(begun.calls, 'pull')).toEqual([]);
    expect(composeCalls(begun.calls, 'up')).toHaveLength(1);
    expect(fake.containers[name]).toMatchObject({ imageId: before.imageId, state: 'running' });
    expect(fake.containers[name].created).toBeGreaterThan(before.created);
    expect(fake.images[IMAGE].id).toBe('sha256:example');
    expect(labels()).toMatchObject({ fetch: 'Getting the image', start: 'Restarting' });
    expect(marked()).toBe(false);
    expectEnded('good', `${RESTARTED} The manager can't see whether it answers in Discord.`, /^save:done fetch:(done|not-needed) build:done start:done$/);
  }, LONG);

  describe('53. the image is gone between the build and the start, while newer code waits', () => {
    const lose = (compose: boolean) => atStep('start', () => {
      delete fake.images[services().app.image];
      if (compose) fs.rmSync(deployedCompose());
    });

    it('a running bot: the same version is built once more, never the newest', async () => {
      await running({ database: true });
      lose(false);
      await saved(WEB);
      expect(built()).toEqual([commits.from, commits.from]);
      replacedOnce();
      expect(runs()).toBe(commits.from);
      await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
    }, LONG);

    it.each<[Down, boolean]>([['Off', false], ['Maintenance', false], ['Off', true], ['Maintenance', true]])('a stopped bot in %s whose dev site is turned on (its compose file gone too: %s): the commit goes through the order', async (state, compose) => {
      await down(state, { ...siteOff(), database: true });
      lose(compose);
      await saved({ devSite: 'on' });
      expect(built()).toEqual([commits.from, commits.from]);
      expect(runs()).toBe(commits.from);
      expect(app()?.state, 'the app runs').toBe('running');
      expect(stored().maintenance).toMatchObject({ state: 'running', settled: true });
      await expectOnline(`${STARTED} ${SITE_ON}`, 'save:done fetch:done build:done ready:done start:done');
    }, LONG);
  });
});

describe('M10-14 54: the build fails', () => {
  const expectStored = () => {
    expect(stored()).toMatchObject({ webAuth: 'public', envVars: { LOG_LEVEL: 'debug' } });
    expect(ups()).toEqual([]);
  };
  const STEPS = 'save:done fetch:done build:failed start:not-reached';

  it.each<[string, () => void, 'bad' | 'unsure', string]>([
    ['a running bot', () => {}, 'bad', STILL_RUNS],
    ['a bot that died meanwhile', appGone, 'bad', NOT_RUNNING],
    ['docker is silent afterwards', () => { fake.silent = ['ps']; }, 'unsure', SILENT],
  ])('%s: what docker says of the app is told, the changes stay stored, and the mark stands', async (_what, then, outcome, text) => {
    await running({ database: true });
    buildBreaks(then);
    await saved({ ...PLAIN, ...WEB });
    fake.silent = [];
    expectStored();
    expect(marked()).toBe(true);
    if (outcome === 'bad' && text === STILL_RUNS) untouched();
    expectEnded(outcome, `${text} The build failed: ${BUILD_BROKE}`, STEPS);
  }, LONG);

  it.each<Down>(['Running', 'Maintenance', 'Off'])('a stopped bot in %s: it stays stopped, and no mark is set', async (state) => {
    await down(state);
    buildBreaks();
    const { maintenance } = stored();
    await saved({ ...PLAIN, ...WEB });
    expectStored();
    expect(app()).toBeUndefined();
    expect(marked()).toBe(false);
    expect(stored().maintenance).toEqual(maintenance);
    expectEnded('bad', `Your changes are saved, but the build they need failed: ${BUILD_BROKE} B1 does not use all of them before a build works.`, 'save:done fetch:done build:failed');
  }, LONG);

  it('a stopped bot in Off that the save would start: no order is given, and the mark that came with the store stands', async () => {
    await down('Off', siteOff());
    buildBreaks();
    const { maintenance } = stored();
    await saved({ devSite: 'on' });
    expect(app()).toBeUndefined();
    expect(stored().maintenance).toEqual(maintenance);
    expect(marked()).toBe(true);
    expectEnded('bad', `Your changes are saved, but the build they need failed: ${BUILD_BROKE} B1 does not use all of them before a build works.`, 'save:done fetch:done build:failed ready:not-reached start:not-reached');
  }, LONG);
});

describe('M10-14 55: the start fails', () => {
  const lateFailure = () => { vi.mocked(dockerClient.verifyComposeProjectRunning).mockResolvedValueOnce({ allRunning: false, problems: ['another container ended'] } as any); };
  it.each<[string, () => void, 'bad' | 'unsure', string, string]>([
    ['before the container was replaced', () => upBreaks(), 'bad', STILL_RUNS, UP_FAILED],
    ['after it was replaced', lateFailure, 'unsure', RUNS_UNSURE, NOT_UP],
    ['with no container left', () => upBreaks(appGone), 'bad', NOT_RUNNING, UP_FAILED],
    ['docker is silent afterwards', () => upBreaks(() => { fake.silent = ['ps']; }), 'unsure', SILENT, UP_FAILED],
  ])('%s: told by the container that docker names, no wait, and the mark stands', async (_what, breaks, outcome, text, reason) => {
    await running({ database: true });
    breaks();
    await saved(PLAIN);
    fake.silent = [];
    expect(stored().envVars.LOG_LEVEL).toBe('debug');
    expect(marked()).toBe(true);
    expectEnded(outcome, `${text} The start failed: ${reason}`, 'save:done start:failed');
  }, LONG);

  it('an error that is thrown after the store is told as a failed start, and not as changes that may not be saved', async () => {
    await running({ database: true });
    Object.defineProperty(m, 'fence', { configurable: true, enumerable: true, set: () => {}, get: () => { if (stored().chain?.step === 'start') throw new Error('the check broke'); return { ok: true, on: false }; } });
    await saved(PLAIN);
    expect(stored().envVars.LOG_LEVEL).toBe('debug');
    expect(marked()).toBe(true);
    untouched();
    expectEnded('bad', `${STILL_RUNS} The start failed: the check broke.`, /^save:done start:(failed|not-reached)$/);
  }, LONG);
});

describe('M10-14 56 with rulings 1 to 4: a start that leaves something out, or cannot tell', () => {
  const partly = (did: string, list: string) => `Your changes are saved and B1 was ${did}, but not everything is in use: ${list}.`;
  const unsure = (did: string, why: string) => new RegExp(`^Your changes are saved and B1 was ${did}, but can't confirm that it uses them all: (?:.*\\b)?${why}\\.$`);
  /** The bot wrote its settings file itself, so a start does not deliver the stored one. */
  const botWrote = () => fs.writeFileSync(configHostFile(P), 'written by the bot');
  const other = async () => ({ files: [{ path: P, body: BODY, was: await was() }] });

  it('56. a settings file that is not delivered: bad with the list, the mark stays, and nothing is waited for', async () => {
    await running({ database: true });
    botWrote();
    await saved(await other());
    replacedOnce();
    expect(marked()).toBe(true);
    expectEnded('bad', partly('restarted', `config files (1 not delivered: ${P})`), 'save:done start:done');
  }, LONG);

  it('ruling 4. the same behind an order Running of a stopped bot', async () => {
    await down('Off', { ...siteBot(), database: true });
    botWrote();
    await saved({ devSite: 'on', ...await other() });
    replacedOnce();
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true });
    expect(marked()).toBe(true);
    expectEnded('bad', partly('started', `config files (1 not delivered: ${P})`), 'save:done ready:done start:done');
  }, LONG);

  it('ruling 1. a save that needs only a start while a file that is on no longer decrypts: stored, started, and bad with the list', async () => {
    await running({ files: [{ path: P, body: OLD_BODY }, { path: NEW, body: 'A' }] });
    lose();
    expect((await saved(PLAIN)).body.need).toBe('start');
    replacedOnce();
    expect(envOfApp().LOG_LEVEL).toBe('debug');
    expect(marked()).toBe(true);
    expectEnded('bad', partly('restarted', `config files (${NEW} no longer decrypt)`), 'save:done start:done');
  }, LONG);

  it('ruling 2. docker is silent about the container of a bot whose settings file changed: unsure, no wait, and the mark stays', async () => {
    await running({ database: true });
    fake.onUp = () => { fake.silent = ['ps']; };
    await saved(await other());
    fake.silent = [];
    expect(marked()).toBe(true);
    expectEnded('unsure', unsure('restarted', 'docker did not answer'), 'save:done start:done');
  }, LONG);

  it.each([['a running bot', 'restarted'], ['a stopped bot whose dev site is turned on', 'started']])('ruling 2. a store that stops reading during the start of %s: unsure, no wait, and the mark stays; "online" does not turn it good', async (_what, did) => {
    if (did === 'restarted') await running({ database: true });
    else await down('Running', { ...siteBot(), database: true });
    fake.onUp = () => fs.writeFileSync(path.join(h.dir, 'sources.json'), '{');
    await saved({ ...PLAIN, ...(did === 'started' ? { devSite: 'on' } : {}) });
    expect(app()?.state, 'the app runs').toBe('running');
    expect(marked()).toBe(true);
    const told = unsure(did, 'the list of sources does not read');
    expectEnded('unsure', told, 'save:done start:done');
    recordReport('b1', 'online');
    await new Promise(resolve => setTimeout(resolve, 50));
    expectEnded('unsure', told, 'save:done start:done');
  }, LONG);

  const lose = () => fs.writeFileSync(filesFile, JSON.stringify({ files: JSON.parse(textOf(filesFile)!).files.map((f: any) => (f.path === NEW ? { ...f, body: 'v2:00:00:00' } : f)) }));
  describe('ruling 1. a build is needed while a settings file that is on no longer decrypts', () => {
    const REFUSED = `B1 has to be built again for these changes, and the stored text of ${NEW} no longer decrypts. Such a build fails until every such file has its text again, is turned off or is removed. Nothing was saved.`;
    const broken = async () => {
      await running({ files: [{ path: P, body: OLD_BODY }, { path: NEW, body: 'A' }] });
      lose();
    };
    const disk = () => [registryFile, envFile, filesFile, deployedCompose()].map(textOf);
    const webEarlier = async () => { expect((await request('PUT', '/api/bots/b1/web-auth', { mode: 'public' })).status).toBe(200); };

    it.each<[string, () => Promise<void>, Record<string, unknown>]>([
      ['a save', async () => {}, { ...PLAIN, ...WEB }], ['an empty request after an earlier change', webEarlier, {}],
    ])('%s, and its check: refused with the way out, and nothing is stored, built or started', async (_what, earlier, changes) => {
      await broken();
      await earlier();
      const before = disk();
      for (const url of [`${SAVE}/check`, SAVE]) {
        expect(await request('POST', url, changes)).toEqual({ status: 409, body: { success: false, error: REFUSED } });
        await idle();
      }
      expect(disk()).toEqual(before);
      expect(await send(changes)).toMatchObject({ status: 409 });
      untouched();
    }, LONG);

    it.each<[string, (hash: string) => Record<string, unknown>]>([
      ['has its text again', hash => ({ files: [{ path: NEW, body: 'A again', was: hash }] })],
      ['is turned off', hash => ({ files: [{ path: NEW, enabled: false, was: hash }] })],
      ['is removed', hash => ({ removedFiles: [{ path: NEW, was: hash }] })],
    ])('the same request passes when that file %s in it', async (_what, repair) => {
      await broken();
      await saved({ ...PLAIN, ...WEB, ...repair(await was(NEW)) });
      expect(built()).toEqual([commits.from]);
      replacedOnce();
      await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
    }, LONG);
  });
});

describe('M10-14 57: trying again', () => {
  it('after a failed build an empty request builds and starts', async () => {
    await running();
    buildBreaks();
    await saved({ ...PLAIN, ...WEB });
    works();
    expect((await saved({})).body).toMatchObject({ need: 'build', starts: true });
    expect(built()).toEqual([commits.from]);
    replacedOnce();
    expect(envOfApp().LOG_LEVEL).toBe('debug');
    await expectOnline(RESTARTED, 'save:done fetch:done build:done start:done');
  }, LONG);

  it.each<[string, Record<string, unknown>]>([['a plain value', PLAIN], ['a change that was built', { ...PLAIN, ...WEB }]])('after a failed start (%s) an empty request starts alone', async (_what, changes) => {
    await running();
    upBreaks();
    await saved(changes);
    works();
    expect((await saved({})).body).toMatchObject({ need: 'start', starts: true });
    expect(builds()).toEqual([]);
    replacedOnce();
    expect(envOfApp().LOG_LEVEL).toBe('debug');
    await expectOnline(RESTARTED, 'save:done start:done');
  }, LONG);

  it.each<Down>(['Running', 'Off'])('ruling 6. after the failed start of a bot that was stopped in %s, the dev site sent as on once more starts it, and an empty request starts nothing', async (state) => {
    await down(state, { ...siteOff(), database: true });
    upBreaks();
    await saved({ devSite: 'on' });
    expect(app()).toBeUndefined();
    expect(marked()).toBe(true);
    expect(stored().lastWork).toMatchObject({ id: begun.id, outcome: 'bad' });
    expect(flat(stored().lastWork.text)).toMatch(/^Your changes are saved, but B1 is not running\. The start failed: .*compose up failed.*\.$/);
    expect(stored()).not.toHaveProperty('onlineWait');
    expectChainGone();
    works();
    const empty = await saved({});
    expect(empty.body.need).toBe('none');
    expect(empty.body).not.toHaveProperty('opId');
    untouched();

    const again = await saved({ devSite: 'on' });
    expect(again.body).toEqual({ success: true, opId: expect.any(String), need: 'start', starts: true, saved: { settings: [], removed: [], files: [], devSite: 'on' }, missing: [] });
    expect(builds()).toEqual([]);
    replacedOnce();
    expect(stored().maintenance?.state ?? 'running').toBe('running');
    await expectOnline(STARTED, 'save:done start:done');
  }, LONG);
});

describe('M10-14 58 with rulings 5 and 9: a stopped bot', () => {
  const states: Down[] = ['Running', 'Maintenance', 'Off'];

  it.each(states)('%s, a plain value: it stays down with nothing built, and its next Start has the value', async (state) => {
    await down(state);
    const { maintenance } = stored();
    expect((await saved(PLAIN)).body).toMatchObject({ need: 'none', starts: false });
    untouched();
    expect(builds()).toEqual([]);
    expect(marked()).toBe(false);
    expect(stored().maintenance).toEqual(maintenance);
    expectEnded('good', FROM_NEXT_START, 'save:done');
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(builds()).toEqual([]);
    expect(envOfApp().LOG_LEVEL).toBe('debug');
  }, LONG);

  it.each(states)('%s, a new settings file: built at the version in place and still down, and its next Start uses it without a build', async (state) => {
    await down(state);
    const { maintenance } = stored();
    expect((await saved(MOUNT)).body).toMatchObject({ need: 'build', starts: false });
    expect(built()).toEqual([commits.from]);
    untouched();
    expect(records().filter(b1 => b1.pendingApply)).toEqual([]);
    expect(stored().maintenance).toEqual(maintenance);
    expect(stepNames()).toEqual(['save', 'build-only']);
    expect(chainSteps()[1].commit).toBe(commits.from);
    expectEnded('good', BUILT, 'save:done fetch:done build:done');
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(built()).toEqual([commits.from]);
    expect(runs()).toBe(commits.from);
    expect(textOf(configHostFile(NEW))).toBe('second');
    expect(marked()).toBe(false);
  }, LONG);

  /** Everything between the first write and the last hook ran under the lock of the save. */
  const watchLock = () => {
    const seen = new Set<string | null>();
    h.onRename = (target) => { if (path.resolve(target) === registryFile) seen.add(containerManager.isBotBusy('b1')); };
    return seen;
  };
  const expectOrdered = (state: Down) => {
    const { maintenance } = stored();
    const atStart = chainSteps().at(-1);
    expect(atStart.step).toBe('start');
    if (state === 'Running') {
      expect(atStart).not.toHaveProperty('orderedAt');
      expect(maintenance).toBeUndefined();
      expect(h.hooks).toEqual([]);
      return;
    }
    expect(maintenance).toMatchObject({ state: 'running', settled: true });
    expect(maintenance.orderedAt).toBe(atStart.orderedAt);
    const orders = new Set(records().map(b1 => b1.maintenance).filter(o => o?.state === 'running').map(o => o.orderedAt));
    expect([...orders]).toEqual([atStart.orderedAt]);
    // The time of the order is on the disk before the order.
    expect(records().findIndex(b1 => b1.chain?.orderedAt)).toBeLessThan(records().findIndex(b1 => b1.maintenance?.state === 'running'));
    expect(h.hooks).toEqual([['running', 'changes']]);
    expect(m.login.canLogin).toBe(true);
  };

  it.each(states)('%s, the dev site turned on: marked with the store, built, ordered to run first when it is not in Running, and started, under one lock', async (state) => {
    await down(state, { ...siteOff(), database: true });
    const seen = watchLock();
    expect((await saved({ devSite: 'on' })).body).toMatchObject({ need: 'build', starts: true });
    lift();
    expect([...seen].filter(op => op !== null)).toEqual(['changes']);
    expect(built()).toEqual([commits.from]);
    replacedOnce();
    expect(hasSite()).toBe(true);
    expect(stepNames()).toEqual(['save', 'build', 'start']);
    for (const step of ['build', 'start']) expect(records().find(b1 => b1.chain?.step === step).pendingApply, step).toBe(true);
    expectOrdered(state);
    expect(labels().start).toBe('Starting');
    await expectOnline(`${STARTED} ${SITE_ON}`, `save:done fetch:done build:done ${state === 'Running' ? '' : 'ready:done '}start:done`);
  }, LONG);

  it.each(states)('%s, the dev site sent as on while it is in place: started without a build, the time of the order saved with the store', async (state) => {
    await down(state, { ...siteBot(), database: true });
    expect((await saved({ devSite: 'on', ...PLAIN })).body).toMatchObject({ need: 'start', starts: true });
    expect(builds()).toEqual([]);
    replacedOnce();
    expect(stepNames()).toEqual(['save', 'start']);
    expect(records().find(b1 => b1.chain?.step === 'start')).toMatchObject({ pendingApply: true, envVars: { LOG_LEVEL: 'debug' } });
    expectOrdered(state);
    expect(envOfApp().LOG_LEVEL).toBe('debug');
    await expectOnline(STARTED, `save:done ${state === 'Running' ? '' : 'ready:done '}start:done`);
  }, LONG);

  it('ruling 7. the manager is told to stop before the order Running: bad with the reason, the bot stays down as it was, and no sentence says that nothing was changed', async () => {
    await down('Off', { ...siteBot(), database: true });
    const { maintenance } = stored();
    vi.spyOn(containerManager, 'isShuttingDown').mockImplementation(() => stored().chain?.step === 'start');
    await saved({ devSite: 'on', ...PLAIN });
    untouched();
    expect(stored().maintenance).toEqual(maintenance);
    expect(stored().envVars.LOG_LEVEL).toBe('debug');
    expect(marked()).toBe(true);
    expectEnded('bad', /^Your changes are saved, but B1 was not started: .*shutting down/, 'save:done ready:failed start:not-reached');
    expect(stored().lastWork.text).not.toMatch(/nothing was (changed|saved)/i);
  }, LONG);
});

describe('M10-14 59: a running bot in Maintenance', () => {
  it('its State stays without an order, and its database, read-only until it restarts, is restarted once', async () => {
    await running({ database: true });
    await order('maintenance');
    const { maintenance } = stored();
    const [dbAt, appAt] = [fake.containers[DB].created, app().created];
    Object.defineProperty(m, 'fence', { configurable: true, enumerable: true, set: () => {}, get: () => (fake.containers[DB]?.created === dbAt ? { ok: true, on: true, owner: null, persisted: false } : { ok: true, on: false }) });
    await saved(PLAIN);
    expect(composeCalls(begun.calls, 'up').filter(c => c.includes('--force-recreate') && c.includes('postgres'))).toHaveLength(1);
    expect(fake.containers[DB]).toMatchObject({ state: 'running' });
    expect(fake.containers[DB].created).toBeGreaterThan(dbAt);
    expect(app().created).toBeGreaterThan(appAt);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
    expect(stored().maintenance).toEqual(maintenance);
    expect(h.hooks).toEqual([]);
    expect(m.login.canLogin).toBe(false);
    expect(chainSteps().at(-1)).not.toHaveProperty('orderedAt');
    await expectOnline(RESTARTED, 'save:done start:done');
  }, LONG);
});

describe('M10-14 60: while the bot is waited for', () => {
  const waiting = async () => {
    await running();
    await saved(PLAIN);
    expect(stored()).toMatchObject({ onlineWait: { id: begun.id }, lastWork: { waits: true, text: `${RESTARTED} ${WAITS}` } });
    expect(containerManager.isBotBusy('b1')).toBeNull();
  };
  it('a Stop is admitted', async () => {
    await waiting();
    expect(await request('POST', '/api/bots/b1/stop', {})).toMatchObject({ status: 200, body: { success: true } });
    await idle();
    expect(app()).toBeUndefined();
    expect(stored().lastWork).toMatchObject({ kind: 'stop', outcome: 'good' });
    expect(stored()).not.toHaveProperty('onlineWait');
  }, LONG);
  it('a second save is admitted and used', async () => {
    await waiting();
    const first = begun.id;
    await saved({ settings: { LOG_LEVEL: 'trace' } });
    expect(begun.id).not.toBe(first);
    replacedOnce();
    expect(envOfApp().LOG_LEVEL).toBe('trace');
    await expectOnline(RESTARTED, 'save:done start:done');
  }, LONG);
  it('a Delete is admitted', async () => {
    await waiting();
    expect(await request('DELETE', '/api/bots/b1')).toMatchObject({ status: 200, body: { success: true } });
    expect(app()).toBeUndefined();
    expect(stored()).toBeUndefined();
  }, LONG);
});

describe('M10-14 61: the step after the build cannot be recorded', () => {
  const WHY = `The next step could not be recorded: ${NO_ROOM}.`;

  it('a running bot: nothing is started, the old container runs on, and a Restart uses the build that waits', async () => {
    await running({ database: true });
    refuseStep('start');
    await saved({ ...PLAIN, ...WEB });
    lift();
    expect(built()).toEqual([commits.from]);
    untouched();
    expect(containerManager.isMarked(containerManager.getBot('b1'))).toBe(true);
    expectEnded('bad', `${STILL_RUNS} ${WHY}`, 'save:done fetch:done build:done start:not-reached');
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(built()).toEqual([commits.from]);
    expect(app().image).toBe(services().app.image);
    expect(app().image).not.toBe(begun.containers[APP].image);
    expect(envOfApp().LOG_LEVEL).toBe('debug');
    expect(marked()).toBe(false);
  }, LONG);

  it('ruling 8. a stopped bot is not told as running: no order is given', async () => {
    await down('Off', siteOff());
    const { maintenance } = stored();
    refuseStep('start');
    await saved({ devSite: 'on' });
    lift();
    untouched();
    expect(stored().maintenance).toEqual(maintenance);
    expect(marked()).toBe(true);
    expectEnded('bad', `${NOT_RUNNING} ${WHY}`, 'save:done fetch:done build:done ready:not-reached start:not-reached');
  }, LONG);

  it('ruling 8. docker is silent: it is not said whether the bot runs', async () => {
    await running();
    refuseStep('start', () => { fake.silent = ['ps']; });
    await saved(WEB);
    lift();
    fake.silent = [];
    untouched();
    expectEnded('unsure', `${SILENT} ${WHY}`, 'save:done fetch:done build:done start:not-reached');
  }, LONG);
});

describe('M10-14 80: an app that runs while the State is Off', () => {
  it('a plain value: stored, the container untouched and the State still Off', async () => {
    await offButRuns();
    const { maintenance } = stored();
    expect((await saved(PLAIN)).body).toMatchObject({ need: 'none', starts: false });
    untouched();
    expect(stored()).toMatchObject({ envVars: { LOG_LEVEL: 'debug' }, maintenance });
    expect(marked()).toBe(true);
    expectEnded('good', 'Your changes are saved. B1 is Off, so it was not restarted. It uses them from its next start.', 'save:done');
  }, LONG);

  it('a new settings file: built, the container untouched and the State still Off', async () => {
    await offButRuns();
    const { maintenance } = stored();
    expect((await saved(MOUNT)).body).toMatchObject({ need: 'build', starts: false });
    expect(built()).toEqual([commits.from]);
    untouched();
    expect(stored().maintenance).toEqual(maintenance);
    expect(stepNames()).toEqual(['save', 'build-only']);
    expect(marked()).toBe(true);
    expectEnded('good', 'Your changes are saved and B1 was built with them. It is Off, so it was not restarted. It uses them from its next start.', 'save:done fetch:done build:done');
  }, LONG);

  it('a new settings file whose build fails: told by the build, the container untouched', async () => {
    await offButRuns();
    buildBreaks();
    await saved(MOUNT);
    untouched();
    expect(stored().maintenance.state).toBe('off');
    expect(marked()).toBe(true);
    expect(stored().lastWork.outcome).toBe('bad');
    expect(stored().lastWork.text).toContain(`failed: ${BUILD_BROKE}`);
    expect(steps()).toBe('save:done fetch:done build:failed');
  }, LONG);

  it('the dev site turned on: the order Running, then a new container', async () => {
    await offButRuns({ ...siteOff(), database: true });
    await saved({ devSite: 'on' });
    expect(built()).toEqual([commits.from]);
    replacedOnce();
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, orderedAt: chainSteps().at(-1).orderedAt });
    expect(h.hooks).toEqual([['running', 'changes']]);
    expect(labels().start).toBe('Restarting');
    await expectOnline(`${RESTARTED} ${SITE_ON}`, 'save:done fetch:done build:done ready:done start:done');
  }, LONG);

  it('ruling 7. the dev site sent as on, and the order refused: bad with the reason of the order, the container untouched and the State still Off', async () => {
    await offButRuns({ ...siteBot(), database: true });
    patchRecord({ fleetRestoreError: { file: 'old.dump', text: 't', at: 1, doubt: false } });
    const { maintenance } = stored();
    await saved({ devSite: 'on', ...PLAIN });
    untouched();
    expect(stored().maintenance).toEqual(maintenance);
    expect(stored().envVars.LOG_LEVEL).toBe('debug');
    expect(marked()).toBe(true);
    expect(h.hooks).toEqual([]);
    expectEnded('bad', /^Your changes are saved, but B1 was not (re)?started: .*A restore of old\.dump has not finished cleanly/i, 'save:done ready:failed start:not-reached');
    expect(stored().lastWork.text).not.toMatch(/nothing was (changed|saved)/i);
  }, LONG);
});

describe('M10-14D: the cells of the table in builder.md that no case above has', () => {
  const NO_HOOK = { ok: false, error: 'the hook broke' };

  it('ordered x docker silent: the order refuses without its answer, and no sentence says that nothing was changed', async () => {
    await down('Off', { ...siteBot(), database: true });
    const { maintenance } = stored();
    atStep('start', () => { fake.silent = ['ps']; });
    await saved({ devSite: 'on', ...PLAIN });
    fake.silent = [];
    untouched();
    expect(stored().maintenance).toEqual(maintenance);
    expect(marked()).toBe(true);
    expectEnded('bad', 'Your changes are saved, but B1 was not started: Docker did not say whether the bot is running; retry in a moment.', 'save:done ready:failed start:not-reached');
  }, LONG);

  it('ordered x not settled: the bot was started and did not take the order: unsure, no wait, and the step start is done', async () => {
    await down('Off', { ...siteBot(), database: true });
    h.hook = () => NO_HOOK;
    await saved({ devSite: 'on', ...PLAIN });
    replacedOnce();
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: false });
    expect(marked()).toBe(false);
    expectEnded('unsure', /^Your changes are saved and B1 was started with them, but can't confirm that it runs normally: the bot did not confirm it left maintenance .*the hook broke.*\.$/, 'save:done ready:done start:done');
  }, LONG);

  it('ordered x not settled, an app that ran under Off: it is started in place all the same, and told as restarted', async () => {
    await offButRuns({ ...siteBot(), database: true });
    h.hook = () => NO_HOOK;
    await saved({ devSite: 'on', ...PLAIN });
    replacedOnce();
    expectEnded('unsure', /^Your changes are saved and B1 was restarted with them, but can't confirm that it runs normally: .*the hook broke.*\.$/, 'save:done ready:failed start:done');
  }, LONG);

  it('built x docker silent: a bot from a ready image whose image docker does not find now: nothing is pulled, and the build fails', async () => {
    await running({ image: true });
    fake.pullTo = { id: 'sha256:moved', digests: [] };
    atStep('build', () => { fake.silent = ['image']; });
    await saved(MOUNT);
    fake.silent = [];
    expect(fake.calls.slice(begun.calls).filter(c => c.startsWith('pull '))).toEqual([]);
    untouched();
    expectEnded('bad', `${STILL_RUNS} The build failed: docker did not say whether the image ${IMAGE} is on this machine, so nothing was pulled.`, 'save:done fetch:failed build:not-reached start:not-reached');
  }, LONG);

  it('started x docker keeps the container, because nothing of its definition changed: not told as restarted', async () => {
    await running({ image: true });
    patchRecord({ pendingApply: true });
    expect((await saved({})).body.need).toBe('start');
    expect(fake.containers).toEqual(begun.containers);
    expect(marked()).toBe(false);
    expectEnded('good', "Your changes are saved and B1 uses them. It did not need a restart. The manager can't see whether it answers in Discord.", 'save:done start:done');
  }, LONG);

  it.each<[string, Setup, Record<string, unknown>, string]>([
    ['a ready image whose container docker can have kept', { image: true, files: null }, {}, "Your changes are saved, but can't confirm that B1 uses them all: docker did not answer."],
    ['an app that the manager built', { files: null }, PLAIN, "Your changes are saved and B1 was restarted, but can't confirm that it uses them all: docker did not answer."],
  ])('started x docker silent, a bot without settings files, %s: unsure, no wait, and the mark stands', async (_what, setup, changes, text) => {
    await running(setup);
    patchRecord({ pendingApply: true });
    fake.onUp = () => { fake.silent = ['ps']; };
    await saved(changes);
    fake.silent = [];
    if (setup.image) expect(fake.containers).toEqual(begun.containers);
    expect(marked()).toBe(true);
    expectEnded('unsure', text, 'save:done start:done');
  }, LONG);

  it('started x docker shows no container behind a good start, a ready image without settings files: not told as in use, no wait, and the mark stands', async () => {
    await running({ image: true, files: null });
    patchRecord({ pendingApply: true });
    vi.mocked(dockerClient.verifyComposeProjectRunning).mockImplementationOnce(async () => { fake.containers = {}; return { allRunning: true, problems: [] } as any; });
    await saved({});
    expect(marked()).toBe(true);
    expectEnded('unsure', "Your changes are saved, but can't confirm that B1 uses them all: docker showed no running container of it.", 'save:done start:done');
  }, LONG);

  it('started x docker silent, a ready image beside a helper that the manager built: only the helper always gets a new container, so the bot is not told as restarted', async () => {
    await running({ image: true, files: null });
    const doc = YAML.parse(textOf(deployedCompose())!);
    const helper = 'b1-b1-helper:2026-12-30T00-00-00-000Z';
    fake.images[helper] = { id: 'sha256:helper', digests: [] };
    fs.writeFileSync(deployedCompose(), YAML.stringify({ ...doc, services: { ...doc.services, helper: { image: helper } } }));
    patchRecord({ pendingApply: true });
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(Object.values(fake.containers).map(c => c.service)).toContain('helper');
    patchRecord({ pendingApply: true });
    fake.onUp = () => { fake.silent = ['ps']; };
    expect((await saved({})).body.need).toBe('start');
    fake.silent = [];
    expectEnded('unsure', "Your changes are saved, but can't confirm that B1 uses them all: docker did not answer.", 'save:done start:done');
  }, LONG);

  it('started, something left out x docker silent: the list, and what is not known of the rest', async () => {
    await running({ database: true });
    fs.writeFileSync(configHostFile(P), 'written by the bot');
    fake.onUp = () => { fake.silent = ['ps']; };
    await saved({ files: [{ path: P, body: BODY, was: await was() }] });
    fake.silent = [];
    expect(marked()).toBe(true);
    expectEnded('bad', `Your changes are saved and B1 was restarted, but not everything is in use: config files (1 not delivered: ${P}). Can't confirm that it uses the rest: docker did not answer.`, 'save:done start:done');
  }, LONG);

  it('started, something left out x a fact that does not read: both are told, and so is any other warning of the start', async () => {
    await running({ database: true });
    fs.writeFileSync(configHostFile(P), 'written by the bot');
    vi.spyOn(fleetBackup, 'fenceStartWarning').mockResolvedValue('the database takes no writes');
    fake.onUp = () => fs.writeFileSync(path.join(h.dir, 'sources.json'), '{');
    await saved({ files: [{ path: P, body: BODY, was: await was() }] });
    replacedOnce();
    expect(marked()).toBe(true);
    expectEnded('bad', /^Your changes are saved and B1 was restarted, but not everything is in use: config files \(1 not delivered: \/app\/settings\.json\)\. Can't confirm that it uses the rest: (?:(?!not applied).)*the list of sources does not read\. The database takes no writes\.$/, 'save:done start:done');
  }, LONG);

  it('started, its container is down as the start looks and up again behind it: the reason is what the start saw', async () => {
    await down('Running', { ...siteBot(), database: true });
    const hash = await was();
    let gone: any;
    vi.mocked(dockerClient.verifyComposeProjectRunning).mockImplementationOnce(async () => { gone = app(); appGone(); return { allRunning: true, problems: [] } as any; });
    vi.spyOn(fleetBackup, 'fenceStartWarning').mockImplementation(async () => { fake.containers[APP] = gone; return null; });
    await saved({ devSite: 'on', files: [{ path: P, body: BODY, was: hash }] });
    expect(app()?.state).toBe('running');
    expect(marked()).toBe(true);
    expectEnded('unsure', "Your changes are saved and B1 was started, but can't confirm that it uses them all: docker showed no running container of it when the start ended.", 'save:done start:done');
  }, LONG);

  it('ordered x its record refused behind a good start: the start is not told as failed', async () => {
    await down('Off', { ...siteBot(), database: true });
    h.onRename = (target, text) => {
      if (path.resolve(target) !== registryFile) return;
      const b1 = JSON.parse(text).instances.b1;
      if (b1?.chain?.step === 'start' && b1.maintenance?.state === 'running' && b1.maintenance.hook === 'confirmed') throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' });
    };
    await saved({ devSite: 'on', ...PLAIN });
    lift();
    replacedOnce();
    expectEnded('unsure', `${STARTED.slice(0, -1)}, but can't confirm that it runs normally: the manager could not record how it ended (${NO_ROOM}).`, 'save:done ready:done start:done');
  }, LONG);

  it('ruling 1. a bot that was never built, whose start would build it while a file no longer decrypts: refused before the first store', async () => {
    writeBot(false, siteBot().over);
    await containerManager.updateBot('b1', { envVars: SITE });
    configFileManager.setConfigFiles('b1', [{ path: NEW, body: 'A' }]);
    fs.writeFileSync(filesFile, JSON.stringify({ files: [{ ...JSON.parse(textOf(filesFile)!).files[0], body: 'v2:00:00:00' }] }));
    const r = await send({ devSite: 'on', ...PLAIN });
    expect(r).toEqual({ status: 409, body: { success: false, error: `B1 has to be built for these changes, and the stored text of ${NEW} no longer decrypts. Such a build fails until every such file has its text again, is turned off or is removed. Nothing was saved.` } });
    expect(stored().envVars.LOG_LEVEL).toBeUndefined();
  }, LONG);

  it('a build and a start for a lock that is not held are refused', async () => {
    await running();
    expect(await containerManager.buildBotInOp('b1', 'changes')).toMatchObject({ success: false, error: expect.stringContaining('which is not held') });
    expect(await containerManager.startBotInOp('b1', 'changes')).toMatchObject({ success: false, error: expect.stringContaining('which is not held') });
  }, LONG);
});

describe('M10-14 89: a save beside another work', () => {
  it('one that begins while a Restart waits for "online" ends that wait with its own word', async () => {
    await running();
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    const { id, text } = stored().lastWork;
    expect(text).toBe(`B1 was restarted. ${WAITS}`);
    await saved(PLAIN);
    const end = records().map(b1 => b1.lastWork).find(work => work.id === id && !work.waits);
    expect(end).toMatchObject({ outcome: 'unsure', text: "B1 was restarted. Can't confirm that it is online: its use of the saved changes began before it said so." });
    await expectOnline(RESTARTED, 'save:done start:done');
  }, LONG);

  it('one for a bot that an Update holds is refused', async () => {
    await running();
    const r = await containerManager.withExternalBotOp('b1', 'update', () => request('POST', SAVE, PLAIN));
    expect(r).toEqual({ status: 409, body: { success: false, error: 'B1 is being worked on (update). Nothing was saved.' } });
    expect(stored().envVars.LOG_LEVEL).toBe('info');
  }, LONG);
});
