import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-16, cases 1 to 19 and 58 with computer 1's rulings on M10-16A: the first run of an add, called through addBot. The real
// stores, containerManager, maintenance and source manager run over nm72-fake.ts with a real git clone. A cut is a copy of
// the disk before a write that is refused then, so nothing of that request runs on.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-16-add-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    /** Every store that a rename put into place, in order, with its new text. */
    landed: [] as Array<{ path: string; text: string }>,
    /** Called with the target before each write that puts a file into place, and before each write of a mark; what it throws refuses that write. */
    onWrite: null as null | ((target: string, text: string) => void),
    onLanded: null as null | ((target: string, text: string) => void),
    /** Called before each removal; what it throws refuses that removal. */
    onRemove: null as null | ((target: string) => void),
    /** Called before a folder is listed, and before a path is looked at; what they throw refuses that. */
    onList: null as null | ((target: string) => void),
    onLook: null as null | ((target: string) => void),
    pushed: [] as Array<{ type: string; data: any }>,
    /** Awaited before docker lists its compose projects. */
    listing: null as null | (() => Promise<void>),
  };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const isMark = (file: unknown) => /\.adding(\.tmp)?$/.test(String(file));
  const mod = {
    ...real,
    renameSync: (from: any, to: any) => {
      const target = String(to);
      const text = /\.(json|yml)$/.test(target) ? real.readFileSync(from, 'utf-8') : '';
      h.onWrite?.(target, text);
      real.renameSync(from, to);
      h.landed.push({ path: target, text });
      h.onLanded?.(target, text);
    },
    writeFileSync: (file: any, ...rest: any[]) => {
      if (isMark(file)) h.onWrite?.(String(file).replace(/\.tmp$/, ''), '');
      return (real.writeFileSync as any)(file, ...rest);
    },
    openSync: (file: any, flags: any, ...rest: any[]) => {
      if (isMark(file) && /[wax]/.test(String(flags))) h.onWrite?.(String(file).replace(/\.tmp$/, ''), '');
      return (real.openSync as any)(file, flags, ...rest);
    },
    readdirSync: (dir: any, ...rest: any[]) => { h.onList?.(String(dir)); return (real.readdirSync as any)(dir, ...rest); },
    lstatSync: (file: any, ...rest: any[]) => { h.onLook?.(String(file)); return (real.lstatSync as any)(file, ...rest); },
    rmSync: (file: any, ...rest: any[]) => { h.onRemove?.(String(file)); return (real.rmSync as any)(file, ...rest); },
    unlinkSync: (file: any) => { h.onRemove?.(String(file)); return real.unlinkSync(file); },
    rmdirSync: (file: any, ...rest: any[]) => { h.onRemove?.(String(file)); return (real.rmdirSync as any)(file, ...rest); },
  };
  return { ...mod, default: mod };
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
    listComposeContainers: async () => { await h.listing?.(); return real.listComposeContainers(); },
    verifyComposeProjectRunning: vi.fn(async () => ({ allRunning: true, problems: [] })),
    listBotContainers: async () => listing() ?? [],
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: any) => { h.pushed.push({ type, data }); } }));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => {
    const { fake } = await import('./nm72-fake');
    if (fake.containers['communitybot-app-1']?.state !== 'running') return { ok: false, error: 'connect ECONNREFUSED' };
    return { ok: true, status: 200, body: { success: true, saved: true, restarting: true } };
  },
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));
vi.mock('../../src/instance/setAside', async (o) => ({ ...(await o<typeof import('../../src/instance/setAside')>()), noStartCause: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { logCollectors } from '../../src/build/logCollector';
import { cutOpText } from '../../src/cli/tui/dbtext';
import { workNow } from '../../src/cli/tui/one/words';
import * as configFileManager from '../../src/config/configFileManager';
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import * as envManager from '../../src/env/manager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { chainRules, resumeChains } from '../../src/instance/chain';
import { MAINTENANCE_TIMING, reconcileMaintenance, resetMaintenanceState, runMaintenanceOrder } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { m, resetMigrate, SMDB } from './migrate-fake';
import { answer as docker, composeCalls, fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { commits, makeOrigin, moveOrigin, builtCommits, writeBot } = bench;

const LONG = 90_000;
const NAME = 'Community Bot';
const PROJECT = 'communitybot';
const APP = `${PROJECT}-app-1`;
const IMAGE = 'example/bot:1';
const FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1a01';
const OTHER_FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1a02';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENCRYPTED = /^v2:/;
const NO_ROOM = 'ENOSPC: no space left on device, rename';
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const UNSEEN = "The manager can't see whether it answers in Discord.";

const TOKEN = 'MTk4Nz.Qv7Lw2.XrT9pZbK4mN8';
const CACHE_PW = 'Rd7Pw8Vq5Zt';
const KEY_LINES = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 'BKcwggSjAgEAAoIBAQDTz5Hf8LmW3xYr'];
const KEY = ['-----BEGIN PRIVATE KEY-----', ...KEY_LINES, '-----END PRIVATE KEY-----'].join('\n');
const FILE_LINE = 'webhook = Fh7Qx2Lm9Vb4Kt8Zr';
const REPO_TOKEN = 'ghp_Rk5Wn8Yc2Tj6Hd3Bf9Lq';
const P = '/app/settings.conf';
const FILE = { path: P, body: `colour = red\n${FILE_LINE}\n`, readOnly: true, enabled: true };
const REPO = { name: 'Extras', url: 'https://github.com/x/extras', branch: 'main', githubToken: REPO_TOKEN };

type Form = { form: string; sourceId: string; name: string; vars: Record<string, string>; files?: any[]; repositories?: any[] };
/** A whole form of a bot that keeps its data in files, so that no build makes a database. */
const whole = (over: Partial<Form> = {}): Form => ({
  form: FORM, sourceId: 'src1', name: NAME, vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN }, files: [FILE], repositories: [REPO], ...over,
});
const ofImage = (over: Partial<Form> = {}): Form => ({ form: FORM, sourceId: 'img1', name: NAME, vars: { LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN }, files: [FILE], ...over });

// ─── The add ───

/** What an add answers: the body alone, whether addBot gives it with a status or not. */
async function add(form: Form): Promise<any> {
  const { addBot } = await import('../../src/instance/addBot');
  const answer: any = await addBot(form as any);
  return answer && 'body' in answer ? answer.body : answer;
}
async function added(form: Form = whole()): Promise<any> {
  const answer = await add(form);
  expect(answer).toEqual({ success: true, id: expect.stringMatching(UUID), name: expect.any(String), opId: expect.stringMatching(UUID), again: false });
  return answer;
}
const idle = (id: string) => vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 60_000, interval: 5 });
/** The add and the end of its work; a wait for "online" can stand then. */
async function ran(form: Form = whole()): Promise<{ id: string; opId: string }> {
  const { id, opId } = await added(form);
  await idle(id);
  return { id, opId };
}

// ─── The disk ───

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const botsDir = path.join(h.dir, 'bots');
const logDir = path.join(h.dir, 'work-logs');
const markOf = (id: string) => path.join(botsDir, id, '.adding');
const envFile = (id: string) => path.join(botsDir, id, 'env', 'storage.json');
const filesFile = (id: string) => path.join(botsDir, id, 'env', 'configFiles.json');
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);
const bots = (): Record<string, any> => JSON.parse(textOf(registryFile) ?? '{"instances":{}}').instances;
const stored = (id: string): any => bots()[id];
/** Every file under a folder by its path with its text; a folder ends in a slash. */
function tree(dir: string, at = ''): Record<string, string> {
  if (!fs.existsSync(dir)) return {};
  return Object.assign({}, ...fs.readdirSync(dir, { withFileTypes: true }).map((e) => {
    const name = `${at}${e.name}`;
    return e.isDirectory() ? { [`${name}/`]: '', ...tree(path.join(dir, e.name), `${name}/`) } : { [name]: fs.readFileSync(path.join(dir, e.name), 'utf-8') };
  }));
}
const temporaryFiles = () => [...Object.keys(tree(botsDir)), ...fs.readdirSync(h.dir)].filter(name => name.includes('.tmp'));

const isRegistry = (target: string) => path.resolve(target) === registryFile;
/** The bot that the save of S4 brings: the only one with this form's id. */
const newBot = (text: string, form = FORM): any => Object.values<any>(JSON.parse(text).instances).find(b => b.addForm === form);
const records = (id: string) => h.landed.filter(l => isRegistry(l.path)).map(l => JSON.parse(l.text).instances[id]).filter(Boolean);
/** The chain as each write of the registry left it, one entry for each step. */
const chainSteps = (id: string) => records(id).map(r => r.chain).filter(Boolean).filter((c, i, all) => c.step !== all[i - 1]?.step);

type Store = 'the mark' | 'the settings files' | 'the values' | 'the record';
const STORES: Store[] = ['the mark', 'the settings files', 'the values', 'the record'];
const storeOf = (target: string): Store | null =>
  (target.endsWith('.adding') ? 'the mark' : target.endsWith('configFiles.json') ? 'the settings files' : target.endsWith('storage.json') ? 'the values' : isRegistry(target) ? 'the record' : null);
const noRoom = (text = NO_ROOM) => Object.assign(new Error(text), { code: 'ENOSPC' });
/** Refuses the write of this store once it arrives; `then` runs before that. */
function refuse(store: Store, { then = () => {}, error = NO_ROOM }: { then?: () => void; error?: string } = {}): void {
  h.onWrite = (target) => {
    if (storeOf(target) !== store) return;
    then();
    throw noRoom(error);
  };
}
/** Calls `then` as the save of the chain's step arrives; what it throws refuses that save. */
function atStep(step: string, then: () => void): void {
  let over = false;
  h.onWrite = (target, text) => {
    if (over || !isRegistry(target) || newBot(text)?.chain?.step !== step) return;
    over = true;
    then();
  };
}

// ─── What the manager shows ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'post' | 'delete', route: string, params: Record<string, string> = {}, body: unknown = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params, query: {}, body }, res);
  return { status: res.statusCode, body: res.body };
}
const row = async (id: string) => (await call('get', '/')).body.bots.find((b: any) => b.id === id);
function openStream(id: string): any[] {
  const layer = router.stack.find((l: any) => l.route?.path === '/:id/build-logs' && l.route.methods.get);
  const frames: any[] = [];
  const res: any = {
    writable: true, writeHead: () => res, status: () => res, json: () => res, end: () => {},
    write: (chunk: string) => { if (chunk.startsWith('data: ')) frames.push(JSON.parse(chunk.slice(6))); return true; },
  };
  layer.route.stack.at(-1).handle({ params: { id }, query: {}, on: () => {} }, res);
  return frames;
}
/** What the manager's own log said since the case began. */
let said: string[] = [];
/** What the start of the manager said of the folders of adds. */
const atStart = () => said.filter(line => line.startsWith('[Init] '));
const NEVER_SAVED = (id: string) => `[Init] ${id}: removed the folder of an add whose bot was never saved`;
const LEFT = (id: string, why = 'it holds more than an add writes') => `[Init] The folder ${path.join(botsDir, id)} has the mark of an add that did not end and no bot in the list, but ${why}, so it was left as it is`;
/** The start found folders of bots and no registry file; `unmarked`: those that lost their mark. */
const noList = (...unmarked: string[]) => `[Init] There is no instances.json, but ${botsDir} holds folders, so the manager can't tell a bot's folder from one that a cut add left, and it removed none${unmarked.length > 0 ? `. It took the mark .adding off these, so no later start removes them: ${unmarked.join(', ')}` : ''}`;
/** Docker's and git's errors have line ends in them. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const short = (work: any) => work.steps.map((s: any) => `${s.id}:${s.state}`).join(' ');
const stepsOf = (id: string) => short(stored(id).lastWork);
const labels = (id: string) => Object.fromEntries(stored(id).lastWork.steps.map((s: any) => [s.id, s.label]));
const logOf = (id: string, work: string) => JSON.parse(fs.readFileSync(path.join(logDir, id, `${work}.json`), 'utf-8'));

/** The work of the add ended so, nothing is waited for, its chain is gone, and the add is not done. */
function expectNotDone(id: string, opId: string, outcome: 'bad' | 'unsure', text: string | RegExp): void {
  const bot = stored(id);
  expect(bot.lastWork).toMatchObject({ id: opId, kind: 'add', by: 'person', outcome });
  if (typeof text === 'string') expect(flat(bot.lastWork.text)).toBe(text);
  else expect(flat(bot.lastWork.text)).toMatch(text);
  expect(bot.lastWork).not.toHaveProperty('waits');
  expect(bot).not.toHaveProperty('onlineWait');
  expect(bot).not.toHaveProperty('chain');
  expect(bot.adding, 'the add is not done').toEqual({ vars: expect.any(Array), files: expect.any(Array), source: expect.any(String) });
  expect(bot.addForm).toBe(FORM);
  expect(JSON.parse(textOf(noteFile) ?? '{}')).toEqual({});
}
const waits = (id: string) => !!stored(id)?.onlineWait;
/** The bot says `state` until its wait ends. */
async function says(id: string, state: 'online' | 'held', detail?: string): Promise<void> {
  expect(waits(id), 'the bot is waited for').toBe(true);
  // Repeated, since a report of the millisecond in which the wait began does not count.
  for (const until = performance.now() + 10_000; waits(id) && performance.now() < until;) {
    recordReport(id, state, detail);
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(waits(id)).toBe(false);
}

// ─── Docker ───

const BUILD_BROKE = 'Docker build failed with exit code 1: the build broke.';
const UP_FAILED = 'Docker compose up failed with exit code 1: compose up failed.';
const NOT_UP = 'Containers did not reach running state: another container ended.';
const buildBreaks = (line = 'the build broke') => { fake.buildFail = () => line; };
const upBreaks = (then: () => void = () => {}) => { fake.upFail = /^compose .* up /; fake.onUp = then; };
const works = () => { Object.assign(fake, { buildFail: null, upFail: null, onUp: null, onBuild: null, extra: null, silent: [] }); };
const ups = (from = 0) => composeCalls(from, 'up');
const builds = () => fake.calls.filter(c => c.startsWith('build '));
/** A container of the bot that somebody else brought up. */
const appears = () => { fake.containers[APP] = { project: PROJECT, service: 'app', image: 'old:1', imageId: 'sha256:old', state: 'running', created: ++fake.seq, def: '{}' }; };
const services = (id: string) => YAML.parse(fs.readFileSync(path.join(botsDir, id, 'docker-compose.yml'), 'utf-8')).services;

// ─── The manager's start ───

/** What index.ts runs, in its order. */
async function boot(): Promise<void> {
  resetMaintenanceState();
  containerManager.loadOpRecords();
  containerManager.resetTransientStatuses();
  await containerManager.syncContainerStates();
  sourceManager.removeLeftGitLocks();
  containerManager.removeCutAdds();
  containerManager.resumeLanes();
  resumeChains();
  containerManager.settleCutWork();
}

/** The sources: src1 is the modular bot, whose clone is a real one; plain has the same clone and no hooks; img1 is a ready image. */
function writeSources(url = SMDB): void {
  const file = path.join(h.dir, 'sources.json');
  const { src1 } = JSON.parse(fs.readFileSync(file, 'utf-8')).sources;
  const img1 = { id: 'img1', sourceType: 'docker-image', imageRef: IMAGE, url: '', branch: '', lastCommitHash: null, lastChecked: null, autoUpdate: false, composeName: null, createdAt: src1.createdAt, updatedAt: src1.updatedAt };
  fs.writeFileSync(file, JSON.stringify({ sources: { src1: { ...src1, url, composeName: null }, img1 } }));
}

beforeAll(() => makeOrigin(), LONG);
beforeEach(() => {
  Object.assign(h, { onWrite: null, onLanded: null, onRemove: null, onList: null, onLook: null, listing: null });
  resetMigrate();
  bench.reset();
  writeSources();
  resetMaintenanceState();
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  vi.mocked(dockerClient.verifyComposeProjectRunning).mockReset();
  vi.mocked(dockerClient.verifyComposeProjectRunning).mockResolvedValue({ allRunning: true, problems: [] } as any);
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  for (const left of ['work-logs', 'active-ops.json', 'vault.json']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  containerManager.setContainerBroadcast((type: string, data: any) => { h.pushed.push({ type, data }); });
  said = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { said.push(args.map(a => (a instanceof Error ? a.stack : String(a))).join(' ')); });
  h.landed.length = 0;
  h.pushed.length = 0;
});
afterEach(async () => {
  Object.assign(h, { onWrite: null, onLanded: null, onRemove: null, onList: null, onLook: null, listing: null });
  works();
  for (const id of Object.keys(bots())) {
    await idle(id);
    containerManager.endOnlineWait(id, 'next case');
    forgetReport(id);
    logCollectors.remove(id);
  }
  vi.restoreAllMocks();
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

// ─── The cases ───

describe('M10-16 1. what the add stores, and in which order', () => {
  it.each(['docker', 'casaos'] as const)('%s: the mark, the settings files, the values, then one save of the registry with everything; the answer comes after all of it', async (mode) => {
    h.mode = mode;
    buildBreaks();
    const writes: Array<{ store: Store | null; marked: boolean }> = [];
    let atSave: any;
    h.onWrite = (target, text) => {
      const store = storeOf(target);
      if (atSave || !store || store === 'the mark') return;
      const id = store === 'the record' ? newBot(text)?.id : path.basename(path.dirname(path.dirname(target)));
      writes.push({ store, marked: textOf(markOf(String(id))) === '' });
      if (store === 'the record') atSave = { files: configFileManager.getConfigFilesStrict(id), env: envManager.getEnvVars(id), bots: Object.keys(bots()) };
    };
    const form = whole({ vars: { LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN } });
    const { id, name, opId } = await added(form);
    expect(name).toBe(NAME);
    expect(fake.calls.filter(c => /^(build|compose) /.test(c)), 'answered before the first docker call of the build').toEqual([]);
    expect(fs.existsSync(markOf(id)), 'the mark is gone').toBe(false);

    expect(writes).toEqual([{ store: 'the settings files', marked: true }, { store: 'the values', marked: true }, { store: 'the record', marked: true }]);
    expect(atSave).toEqual({ files: [FILE], env: { DATA_BACKEND: 'postgres', LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN }, bots: [] });
    const [first] = records(id);
    expect(first).toMatchObject({
      id, sourceId: 'src1', sourceUrl: SMDB, displayName: NAME, sanitizedName: PROJECT, status: 'stopped', lastBuiltCommit: null, addForm: FORM,
      firstRepos: [{ id: expect.any(String), name: 'Extras', url: REPO.url, branch: 'main', token: expect.stringMatching(ENCRYPTED) }],
    });
    expect(first.envVars).toEqual({ DATA_BACKEND: 'postgres', LOG_LEVEL: 'info' });
    // The key that the create adds itself is not of the form.
    expect(first.adding).toEqual({ vars: ['LOG_LEVEL', 'DISCORD_TOKEN'], files: [P], source: 'src1' });
    expect(first.chain).toEqual({ id: opId, kind: 'add', step: 'build', startedAt: expect.any(String), before: { state: 'running', ran: false } });
    expect(JSON.parse(textOf(envFile(id))!)).toMatchObject({ vars: { LOG_LEVEL: 'info' }, encrypted: { DISCORD_TOKEN: expect.stringMatching(ENCRYPTED) } });

    const now = await row(id);
    expect(now).toMatchObject({ addForm: FORM, activeOp: 'add', chain: { id: opId, kind: 'add', step: 'build' }, firstRepos: [{ name: 'Extras', url: REPO.url, branch: 'main', hasToken: true }] });
    expect(now.adding).toEqual({ vars: ['LOG_LEVEL', 'DISCORD_TOKEN'], files: [P], source: 'src1' });
  }, LONG);

  it('a form without settings files and module collections, with the mode of the database typed: no files store, and the name is of the form', async () => {
    buildBreaks();
    const { id } = await added({ form: FORM, sourceId: 'src1', name: NAME, vars: { DATA_BACKEND: 'file' } });
    expect(fs.existsSync(filesFile(id))).toBe(false);
    expect(records(id)[0].adding).toEqual({ vars: ['DATA_BACKEND'], files: [], source: 'src1' });
    expect(records(id)[0].firstRepos ?? []).toEqual([]);
  }, LONG);
});

describe('M10-16A round 2, 1. the paths of the settings files', () => {
  it.each([['a git source', whole], ['an image', ofImage]] as const)('%s: a path that ends in a blank, and one that is blank: the record names what the store holds', async (_kind, form) => {
    buildBreaks();
    const { id } = await added(form({ files: [{ ...FILE, path: `${P} ` }, { path: '  ', body: 'of no file' }] }));
    expect(configFileManager.getConfigFilesStrict(id)).toEqual([FILE]);
    expect(records(id)[0].adding.files).toEqual([P]);
  }, LONG);
});

describe('M10-16 2. the turn after the save', () => {
  it('the bot is busy with the add: a Start, a Delete, an order and the check of the states find it so, and a second bot of that name gets a number', async () => {
    buildBreaks();
    let seen: any;
    /** What the check of the states was told of the bot, and whether it went on behind that. */
    const checked = (id: string) => {
      const asked = vi.spyOn(containerManager, 'isBotBusy');
      const next = vi.spyOn(containerManager, 'databaseHoldRefusal');
      const done = reconcileMaintenance();
      const found = { busy: asked.mock.calls.map(([of], i) => [of === id, asked.mock.results[i].value]), wentOn: next.mock.calls.length };
      asked.mockRestore();
      next.mockRestore();
      return done.then(() => found);
    };
    h.onLanded = (target, text) => {
      const bot = isRegistry(target) ? newBot(text) : null;
      if (!bot || seen) return;
      const { id } = bot;
      seen = {};
      queueMicrotask(() => {
        const failed = (work: Promise<unknown>) => work.then(() => 'went on', (err: Error) => err.message);
        seen = {
          id, busy: containerManager.isBotBusy(id), note: JSON.parse(textOf(noteFile)!)[id],
          start: failed(containerManager.startBot(id)), gone: failed(containerManager.deleteBot(id, false)),
          order: runMaintenanceOrder(id, 'off', ''), check: checked(id), second: add(whole({ form: OTHER_FORM })),
        };
      });
    };
    const { id, opId } = await added();
    expect(seen).toMatchObject({ id, busy: 'add', note: { op: 'add', work: opId, by: 'person' } });
    const held = "Operation 'add' is already in progress for this bot";
    expect([await seen.start, await seen.gone]).toEqual([held, held]);
    expect(await seen.order).toEqual({ settled: false, text: "Operation 'add' already in progress" });
    expect(await seen.check, 'the check of the states asked, was told "add" and left the bot').toEqual({ busy: [[true, 'add']], wentOn: 0 });
    expect(stored(id)).not.toHaveProperty('maintenance');
    expect(await seen.second).toMatchObject({ success: true, name: `${NAME} 2` });
    await idle(id);
    expect(Object.values(bots()).map(b => b.displayName).sort()).toEqual([NAME, `${NAME} 2`]);
    expect(stored(id).lastWork).toMatchObject({ id: opId, kind: 'add' });
  }, LONG);
});

describe('M10-16 3. the whole run', () => {
  it('built, started and online: each step on the disk before it begins, the record of the form until the bot says online, and one good outcome', async () => {
    const atUp: any[] = [];
    fake.onUp = () => { atUp.push(Object.values(bots())[0].chain); };
    const { id, opId } = await ran();
    expect(chainSteps(id)).toEqual([
      { id: opId, kind: 'add', step: 'build', startedAt: expect.any(String), before: { state: 'running', ran: false } },
      { id: opId, kind: 'add', step: 'start', startedAt: expect.any(String), before: { state: 'running', ran: false }, commit: commits.from },
    ]);
    expect(atUp[0]).toMatchObject({ step: 'start', commit: commits.from });
    expect(builtCommits(0)).toEqual([commits.from]);
    expect(fake.containers[APP]).toMatchObject({ state: 'running' });
    expect(JSON.parse(fake.containers[APP].def).environment).toMatchObject({ LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN });

    const waiting = stored(id);
    expect(waiting.lastWork).toMatchObject({ id: opId, kind: 'add', by: 'person', outcome: 'unsure', waits: true, text: `${NAME} was added and started. ${WAITS}` });
    expect(stepsOf(id)).toBe('fetch:done build:done start:done online:working');
    expect(waiting.adding, 'the add is not done while the bot is waited for').toEqual({ vars: ['DATA_BACKEND', 'LOG_LEVEL', 'DISCORD_TOKEN'], files: [P], source: 'src1' });
    expect(waiting).not.toHaveProperty('chain');

    await says(id, 'online');
    const done = stored(id);
    expect(done.lastWork).toMatchObject({ id: opId, kind: 'add', outcome: 'good', text: `${NAME} was added and started. It is online.` });
    expect(stepsOf(id)).toBe('fetch:done build:done start:done online:done');
    for (const gone of ['adding', 'chain', 'onlineWait']) expect(done).not.toHaveProperty(gone);
    expect(done.addForm).toBe(FORM);
    expect(records(id).filter(r => r.lastWork?.outcome === 'good' && r.adding), 'the record of the form goes in the save of the good end').toEqual([]);
    const now = await row(id);
    expect(now).toHaveProperty('adding', null);
    expect(now.addForm).toBe(FORM);
  }, LONG);

  it('ruling 13: the add sends no "bot:created", and the windows are told when the work ends', async () => {
    buildBreaks();
    const { id, opId } = await ran();
    await vi.waitFor(() => expect(h.pushed.filter(p => p.type === 'bot:updated' && p.data?.id === id).at(-1)?.data).toMatchObject({ chain: null, lastWork: { id: opId, outcome: 'bad' } }), { timeout: 10_000, interval: 5 });
    expect(h.pushed.filter(p => p.type === 'bot:created')).toEqual([]);
  }, LONG);
});

describe('M10-16 4. the build fails', () => {
  it('bad with its text, nothing is started, its lines are kept, and the add is not done', async () => {
    buildBreaks();
    const { id, opId } = await ran();
    expectNotDone(id, opId, 'bad', `${NAME} was added, but it could not be built: ${BUILD_BROKE}`);
    expect(stepsOf(id)).toBe('fetch:done build:failed start:not-reached');
    expect(chainSteps(id).map(c => c.step)).toEqual(['build']);
    expect(ups()).toEqual([]);
    expect(fake.containers).toEqual({});
    expect(stored(id).failedWork).toEqual({ id: opId, kind: 'add', endedAt: expect.any(String) });
    expect(logOf(id, opId).lines.some((l: any) => l.message.includes('the build broke'))).toBe(true);
    expect(stored(id).status).toBe('error');
  }, LONG);
});

describe('M10-16 5. the start fails', () => {
  const lateFailure = () => { vi.mocked(dockerClient.verifyComposeProjectRunning).mockResolvedValue({ allRunning: false, problems: ['another container ended'] } as any); };
  it.each<[string, () => void, 'bad' | 'unsure', string]>([
    ['docker shows no running app', () => upBreaks(), 'bad', `${NAME} was added and built, but it could not be started: ${UP_FAILED}`],
    ['docker shows the app running', lateFailure, 'unsure', `${NAME} was added and built, and it runs, but its start did not end well: ${NOT_UP}`],
    ['docker does not answer', () => upBreaks(() => { fake.silent = ['ps']; }), 'unsure', `${NAME} was added and built. Its start failed, and can't confirm whether it runs: docker did not answer. ${UP_FAILED}`],
  ])('%s afterwards', async (_what, breaks, outcome, text) => {
    breaks();
    const { id, opId } = await ran();
    fake.silent = [];
    expectNotDone(id, opId, outcome, text);
    expect(stepsOf(id)).toBe('fetch:done build:done start:failed');
  }, LONG);
});

describe('M10-16 6. how the wait ends', () => {
  it('held: bad with what the bot says, and the add is not done', async () => {
    const { id, opId } = await ran();
    await says(id, 'held', 'the token was refused');
    expectNotDone(id, opId, 'bad', `${NAME} was added and started. It is not online. It says: the token was refused.`);
    expect(stepsOf(id)).toBe('fetch:done build:done start:done online:failed');
  }, LONG);

  it('silent for 10 minutes: unsure, and the add is not done', async () => {
    const realTimeout = globalThis.setTimeout;
    const breath = () => new Promise<void>(resolve => { realTimeout(resolve, 1); });
    vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      let id = '';
      let failed = false;
      const adding = added().then((a) => { id = a.id; return a; });
      adding.catch(() => { failed = true; });
      for (const until = performance.now() + 60_000; !failed && !(id && waits(id)) && performance.now() < until;) {
        await vi.advanceTimersByTimeAsync(5);
        await breath();
      }
      const { opId } = await adding;
      const since = Date.parse(stored(id).lastWork.endedAt);
      const to = async (ms: number) => {
        while (Date.now() < since + ms) {
          await vi.advanceTimersByTimeAsync(Math.min(5_000, since + ms - Date.now()));
          await breath();
        }
      };
      await to(10 * 60_000 - 1_000);
      expect(waits(id)).toBe(true);
      await to(10 * 60_000 + 1_000);
      for (let i = 0; i < 100 && waits(id); i++) await breath();
      expectNotDone(id, opId, 'unsure', `${NAME} was added and started. Can't confirm that it is online: it has not said so within 10 minutes.`);
      expect(stepsOf(id)).toBe('fetch:done build:done start:done online:not-reached');
    } finally {
      vi.useRealTimers();
    }
  }, LONG);

  it('a bot that never reports and runs: good at once, and the add is done', async () => {
    writeSources('https://github.com/x/plain-bot');
    const { id, opId } = await ran();
    expect(stored(id).lastWork).toMatchObject({ id: opId, kind: 'add', outcome: 'good', text: `${NAME} was added and started. ${UNSEEN}` });
    expect(stored(id)).not.toHaveProperty('adding');
    expect(stored(id)).not.toHaveProperty('onlineWait');
    expect(stored(id).addForm).toBe(FORM);
  }, LONG);
});

describe('M10-16 7. a bot from an image', () => {
  it('its image is got, it is built and started, and its record names no source while the record of the form does', async () => {
    fake.pullTo = { id: 'sha256:newer', digests: [] };
    const { id, opId } = await ran(ofImage());
    const [first] = records(id);
    expect(first).toMatchObject({ sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: IMAGE, addForm: FORM, chain: { id: opId, kind: 'add', step: 'build' } });
    expect(first.adding).toEqual({ vars: ['LOG_LEVEL', 'DISCORD_TOKEN'], files: [P], source: 'img1' });
    expect(configFileManager.getConfigFilesStrict(id)).toEqual([FILE]);
    // Ruling 7: the build of an add gets the image anew.
    expect(fake.calls).toContain(`pull ${IMAGE}`);
    expect(Object.values(fake.containers).map(c => [c.project, c.state, c.imageId])).toEqual([[PROJECT, 'running', 'sha256:newer']]);
    expect(labels(id).fetch).toBe('Getting the image');
    expect(stepsOf(id)).toMatch(/^fetch:done build:done start:done( |$)/);
    expect(stored(id).lastWork).toMatchObject({ id: opId, outcome: 'good', text: `${NAME} was added and started. ${UNSEEN}` });
    expect(stored(id)).not.toHaveProperty('adding');
  }, LONG);
});

describe('M10-16 8. the image is gone between the build and the start', () => {
  it('while the source has moved on: the start builds the commit of the chain once more, never the newest', async () => {
    atStep('start', () => {
      for (const name of Object.keys(fake.images)) if (name.startsWith(PROJECT)) delete fake.images[name];
      moveOrigin(commits.to);
    });
    const { id } = await ran();
    expect(builtCommits(0)).toEqual([commits.from, commits.from]);
    expect(fake.images[fake.containers[APP].image]?.labels?.['dbm.commit']).toBe(commits.from);
    expect(stored(id).lastBuiltCommit).toBe(commits.from);
    await says(id, 'online');
    expect(stored(id).lastWork.outcome).toBe('good');
  }, LONG);
});

describe('M10-16 9. the step "start" cannot be saved', () => {
  it('nothing is started, the text says why, and the build is in place', async () => {
    h.onWrite = (target, text) => { if (isRegistry(target) && newBot(text)?.chain?.step === 'start') throw noRoom(); };
    const { id, opId } = await ran();
    expect(ups()).toEqual([]);
    expect(fake.containers).toEqual({});
    expectNotDone(id, opId, 'bad', `${NAME} was added and built, but it was not started: the manager could not save that it was built (${NO_ROOM}).`);
    expect(stepsOf(id)).toBe('fetch:done build:done start:not-reached');
    expect(await containerManager.buildReasonsOf(id)).toEqual([]);
    expect(stored(id).lastBuiltCommit).toBe(commits.from);
  }, LONG);
});

describe('M10-16 10 and 58. no typed secret is shown', () => {
  const SECRETS: Record<string, string[]> = {
    'the token': [TOKEN], 'the password in an address': [CACHE_PW], 'a line of the key': KEY_LINES, 'the line of a settings file': [FILE_LINE, 'Fh7Qx2Lm9Vb4Kt8Zr'], 'the token of a module collection': [REPO_TOKEN],
  };
  const found = (what: unknown): string[] => {
    const text = typeof what === 'string' ? what : JSON.stringify(what) ?? '';
    return Object.entries(SECRETS).filter(([, forms]) => forms.some(f => text.includes(f))).map(([name]) => name);
  };
  const secretForm = () => whole({ vars: { DATA_BACKEND: 'file', DISCORD_TOKEN: TOKEN, CACHE_URL: `redis://cache:${CACHE_PW}@cache.example:6379/0`, SIGNING_SECRET: KEY } });
  const QUOTED = ['login with', TOKEN, 'cache', CACHE_PW, 'key', KEY_LINES[0], 'and', KEY_LINES[1], 'repo', REPO_TOKEN].join(' ');

  /** Everything that the manager wrote, sent or answered since the form was sent. */
  const shown = (id: string, answer: unknown, live: any[]) => ({
    answer: found(answer), registry: found(h.landed.filter(l => isRegistry(l.path)).map(l => l.text).join('\n')), notes: found(h.landed.filter(l => l.path === noteFile).map(l => l.text).join('\n')),
    values: found(textOf(envFile(id)) ?? ''), files: found(textOf(filesFile(id)) ?? ''), logFiles: found(Object.values(tree(logDir)).join('\n')),
    live: found(live), late: found(openStream(id)), memory: found(containerManager.getBotLogCollector(id).getLogs()), pushed: found(h.pushed), console: found(said.join('\n')),
  });
  const NOWHERE = { answer: [], registry: [], notes: [], values: [], files: [], logFiles: [], live: [], late: [], memory: [], pushed: [], console: [] };

  it('a run that ends well while docker prints each of them', async () => {
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || args[0] !== 'build') return undefined;
      fake.extra = null;
      docker(args);
      return { code: 0, err: '', out: [`#9 0.1 ${QUOTED}`, `#9 0.2 ${KEY_LINES[0]}`, `#9 0.3 ${FILE_LINE}`, ''].join('\n') };
    };
    const answer = await added(secretForm());
    const live = openStream(answer.id);
    await idle(answer.id);
    await says(answer.id, 'online');
    expect(live.some(f => String(f.message).includes('#9 0.1 login with *** cache ***'))).toBe(true);
    expect(shown(answer.id, answer, live)).toEqual(NOWHERE);
    expect(records(answer.id)[0].adding.vars).toEqual(['DATA_BACKEND', 'DISCORD_TOKEN', 'CACHE_URL', 'SIGNING_SECRET']);
    expect(envManager.getEnvVars(answer.id)).toMatchObject({ DISCORD_TOKEN: TOKEN, SIGNING_SECRET: KEY });
  }, LONG);

  it('a run whose error quotes each of them but the text of the file', async () => {
    buildBreaks(`the build broke: ${QUOTED}`);
    const answer = await added(secretForm());
    const live = openStream(answer.id);
    await idle(answer.id);
    expectNotDone(answer.id, answer.opId, 'bad', `${NAME} was added, but it could not be built: Docker build failed with exit code 1: the build broke: login with *** cache *** key *** and *** repo ***.`);
    expect(shown(answer.id, answer, live)).toEqual(NOWHERE);
  }, LONG);

  it('58. an error that quotes a line of a settings file: the line is in no line of the log, no outcome and no work file', async () => {
    buildBreaks(`the build broke at ${FILE_LINE}`);
    const answer = await added();
    const live = openStream(answer.id);
    await idle(answer.id);
    expectNotDone(answer.id, answer.opId, 'bad', `${NAME} was added, but it could not be built: Docker build failed with exit code 1: the build broke at ***.`);
    expect(logOf(answer.id, answer.opId).lines.some((l: any) => l.message.includes('the build broke at ***'))).toBe(true);
    expect(shown(answer.id, answer, live)).toEqual(NOWHERE);
  }, LONG);
});

const notAdded = (reason = NO_ROOM) => `${NAME} was not added: the manager could not save what you typed (${reason}).`;

describe('M10-16 11. a store that refuses', () => {
  it.each(STORES.flatMap(store => [[store, 'a git source', whole()], [store, 'an image', ofImage()]] as Array<[Store, string, Form]>))('%s, %s: the sentence, no bot and no folder, and everything else as it was', async (store, _kind, form) => {
    writeBot(false);
    const before = { registry: textOf(registryFile), bots: tree(botsDir) };
    let hits = 0;
    refuse(store, { then: () => { hits++; } });
    expect(await add(form)).toEqual({ success: false, error: notAdded() });
    expect(hits).toBe(1);
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(before);
    expect(temporaryFiles()).toEqual([]);
    expect(builds()).toEqual([]);
    expect(textOf(noteFile) ?? '{}').toBe('{}');
    // Nothing of the refused try is in the way of the next one.
    h.onWrite = null;
    buildBreaks();
    expect((await added(form)).name).toBe(NAME);
  }, LONG);

  it('an error that quotes a typed value: it is not in the answer', async () => {
    refuse('the values', { error: `ENOSPC: no room for ${TOKEN}` });
    expect(await add(whole())).toEqual({ success: false, error: notAdded('ENOSPC: no room for ***') });
    expect(said.filter(line => line.includes(TOKEN))).toEqual([]);
  }, LONG);

  it.each<[string, string, string]>([
    ['a line of a settings file', FILE_LINE, 'Fh7Qx2Lm9Vb4Kt8Zr'],
    ['the token of a module collection', REPO_TOKEN, REPO_TOKEN],
  ])('an error that quotes %s: it is not in the answer or the log, and there is no bot with an outcome', async (_what, quoted, secret) => {
    refuse('the values', { error: `ENOSPC: no room for ${quoted}` });
    const answer = await add(whole());
    expect(answer).toEqual({ success: false, error: notAdded('ENOSPC: no room for ***') });
    expect(said.filter(line => line.includes(secret))).toEqual([]);
    expect(bots()).toEqual({});
    expect(tree(logDir)).toEqual({});
    expect(JSON.stringify(h.pushed)).not.toContain(secret);
  }, LONG);

  it('whether the mark is gone cannot be read: the answer does not say that anything is removed', async () => {
    refuse('the values', { then: () => { h.onLook = (target) => { if (target.endsWith('.adding')) throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' }); }; } });
    expect(await add(whole())).toEqual({ success: false, error: `${notAdded()} Can't confirm whether what it had saved is removed: .adding cannot be checked (EACCES).` });
    h.onLook = null;
    expect(bots()).toEqual({});
  }, LONG);

  it('the note of the work is refused after the save of the bot: the bot stays, and the add goes on', async () => {
    h.onWrite = (target) => { if (path.resolve(target) === noteFile) throw noRoom(); };
    const { id, opId } = await ran();
    expect(stored(id).lastWork).toMatchObject({ id: opId, waits: true });
    expect(fs.existsSync(envFile(id))).toBe(true);
  }, LONG);
});

describe('M10-16 12. the folder of a refused add cannot be removed', () => {
  /** The folder that stays. */
  async function stays(): Promise<{ answer: any; left: string }> {
    refuse('the record');
    h.onRemove = (target) => { if (path.dirname(path.resolve(target)) === botsDir) throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' }); };
    const answer = await add(whole());
    const [left] = fs.readdirSync(botsDir).filter(name => name !== 'b1');
    expect(fs.existsSync(markOf(left)), 'the folder that stays has its mark').toBe(true);
    expect(said.filter(line => line.startsWith(`[Error] ${left}`))).toEqual([`[Error] ${left}: it was not added, and the folder made for it could not be removed: EBUSY: resource busy or locked, rmdir`]);
    Object.assign(h, { onWrite: null, onRemove: null });
    return { answer, left };
  }

  it('the answer says that the next start of the manager removes it, and that start does', async () => {
    writeBot(false);
    const { answer, left } = await stays();
    expect(answer).toEqual({ success: false, error: `${notAdded()} What it had saved is removed at the next start of the manager.` });
    expect(Object.keys(bots())).toEqual(['b1']);
    await boot();
    expect(fs.readdirSync(botsDir)).toEqual(['b1']);
    expect(Object.keys(bots())).toEqual(['b1']);
    expect(atStart()).toEqual([NEVER_SAVED(left)]);
  }, LONG);

  it('there is no list of bots yet: the answer says that it stays, the next add takes its mark off, and no start removes the folder', async () => {
    const { answer, left } = await stays();
    expect(answer).toEqual({ success: false, error: `${notAdded()} What it had saved stays in its folder.` });
    expect(fs.existsSync(markOf(left))).toBe(true);
    const before = tree(path.join(botsDir, left));
    delete before['.adding'];
    buildBreaks();
    said.length = 0;
    const { id } = await ran();
    expect(fs.existsSync(markOf(left))).toBe(false);
    expect(atStart()).toEqual([noList(left)]);
    said.length = 0;
    await boot();
    expect(fs.readdirSync(botsDir).sort()).toEqual([id, left].sort());
    expect(tree(path.join(botsDir, left))).toEqual(before);
    expect(atStart()).toEqual([]);
  }, LONG);

  it('the mark of a bot stayed, the registry file is lost while the manager runs, and another bot is added before any start: the first bot keeps its folder, its settings and its files', async () => {
    h.onRemove = (target) => { if (target.endsWith('.adding')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); };
    buildBreaks();
    const { id: first } = await ran();
    h.onRemove = null;
    fs.rmSync(path.join(botsDir, first, 'docker-compose.yml'), { force: true });
    fs.rmSync(registryFile);
    const { '.adding': mark, ...rest } = tree(path.join(botsDir, first));
    expect(mark).toBe('');
    expect(Object.keys(rest).filter(name => !name.endsWith('/')).sort()).toEqual(['env/configFiles.json', 'env/storage.json']);
    said.length = 0;
    const { id: second } = await ran(whole({ form: OTHER_FORM }));
    expect(tree(path.join(botsDir, first))).toEqual(rest);
    expect(atStart()).toEqual([noList(first)]);
    said.length = 0;
    await boot();
    expect(Object.keys(bots())).toEqual([second]);
    expect(tree(path.join(botsDir, first))).toEqual(rest);
    expect(atStart()).toEqual([]);
  }, LONG);

  it('round 3, 1. there is no list of bots yet, and the manager starts before a bot is added: that start takes the mark, and the folder stays', async () => {
    const { left } = await stays();
    await boot();
    expect(fs.existsSync(markOf(left))).toBe(false);
    expect(atStart()).toEqual([noList(left)]);
    const before = tree(path.join(botsDir, left));
    buildBreaks();
    const { id } = await ran();
    await boot();
    expect(fs.readdirSync(botsDir).sort()).toEqual([id, left].sort());
    expect(tree(path.join(botsDir, left))).toEqual(before);
  }, LONG);

  it.each<[string, () => void]>([
    ['is damaged', () => { fs.writeFileSync(registryFile, '{'); }],
    ['cannot be looked at', () => { h.onLook = (target) => { if (isRegistry(target)) throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' }); }; }],
  ])('round 3, 3. the list of bots %s by then: the answer names no start of the manager', async (_how, breakIt) => {
    writeBot(false);
    const registry = textOf(registryFile)!;
    refuse('the record', { then: breakIt });
    h.onRemove = (target) => { if (path.dirname(path.resolve(target)) === botsDir) throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' }); };
    try {
      expect(await add(whole())).toEqual({ success: false, error: `${notAdded()} What it had saved stays until the manager can read its list of bots again.` });
    } finally {
      Object.assign(h, { onWrite: null, onRemove: null, onLook: null });
      fs.writeFileSync(registryFile, registry);
    }
    const [left] = fs.readdirSync(botsDir).filter(name => name !== 'b1');
    expect(fs.existsSync(markOf(left))).toBe(true);
    await boot();
    expect(fs.readdirSync(botsDir)).toEqual(['b1']);
  }, LONG);

  it.each<[string, (left: string) => void, string, boolean]>([
    ['the mark stands: the next start tries again', () => {}, 'the next start of the manager tries again', true],
    ['the mark is gone: no later start removes the folder', (left) => { fs.unlinkSync(markOf(left)); }, 'its mark is gone, so an empty or partly removed folder stayed that no later start removes', false],
    ['the mark cannot be read: can\'t confirm', () => { h.onLook = (target) => { if (target.endsWith('.adding')) throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' }); }; }, "can't confirm whether the next start of the manager tries again: .adding cannot be checked (EACCES)", true],
  ])('round 3, 2. the start of the manager cannot remove it either, and %s', async (_what, then, told, goes) => {
    writeBot(false);
    const { left } = await stays();
    said.length = 0;
    let hits = 0;
    h.onRemove = (target) => {
      if (path.resolve(target) !== path.join(botsDir, left)) return;
      hits++;
      then(left);
      throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
    };
    await boot();
    Object.assign(h, { onRemove: null, onLook: null });
    expect(hits).toBe(1);
    expect(said.filter(line => line.includes(left))).toEqual([`[Error] ${left}: the folder of an add that did not end could not be removed (EBUSY: resource busy or locked, rmdir); ${told}`]);
    expect(fs.existsSync(path.join(botsDir, left))).toBe(true);
    await boot();
    expect(fs.existsSync(path.join(botsDir, left)), 'after the next start').toBe(!goes);
  }, LONG);
});

/** Leaves the disk as it is right before the write of this store, its temporary file included. */
async function cutBefore(store: Store, form = whole()): Promise<void> {
  const copy = `${h.dir}-cut`;
  refuse(store, { then: () => { fs.cpSync(botsDir, copy, { recursive: true }); } });
  try {
    await add(form);
    h.onWrite = null;
    expect(fs.existsSync(copy), 'the add never reached the cut').toBe(true);
    fs.rmSync(botsDir, { recursive: true, force: true });
    fs.cpSync(copy, botsDir, { recursive: true });
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

describe('M10-16 13. a cut between two stores of the add', () => {
  it.each<[string, Store, string[]]>([
    ['the mark and the settings files', 'the settings files', ['.adding']],
    ['the settings files and the values', 'the values', ['.adding', 'env/configFiles.json']],
    ['the values and the record', 'the record', ['.adding', 'env/configFiles.json', 'env/storage.json']],
  ])('between %s: no bot, the folder goes at the next start, and a second start changes nothing', async (_between, store, holds) => {
    writeBot(false);
    const other = tree(path.join(botsDir, 'b1'));
    const registry = textOf(registryFile);
    await cutBefore(store);
    const [left] = fs.readdirSync(botsDir).filter(name => name !== 'b1');
    expect(Object.keys(tree(path.join(botsDir, left))).filter(name => !name.endsWith('/') && !name.endsWith('.tmp')).sort()).toEqual(holds);
    expect(textOf(registryFile)).toBe(registry);

    await boot();
    expect(fs.readdirSync(botsDir)).toEqual(['b1']);
    expect(tree(path.join(botsDir, 'b1'))).toEqual(other);
    expect(Object.keys(bots())).toEqual(['b1']);
    const after = { registry: textOf(registryFile), bots: tree(botsDir) };
    await boot();
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(after);
    expect(atStart()).toEqual([NEVER_SAVED(left)]);
  }, LONG);

  it('the same form sent again before the next start, on a manager with a list: one new bot with a folder of its own, and the cut folder goes at that start, not before', async () => {
    writeBot(false);
    await cutBefore('the record');
    const [left] = fs.readdirSync(botsDir).filter(name => name !== 'b1');
    const cut = tree(path.join(botsDir, left));
    buildBreaks();
    const { id } = await ran();
    expect(id).not.toBe(left);
    expect(Object.keys(bots()).sort()).toEqual(['b1', id].sort());
    expect(fs.readdirSync(botsDir).sort()).toEqual(['b1', id, left].sort());
    expect(tree(path.join(botsDir, left)), 'the cut folder is as it was').toEqual(cut);
    await boot();
    expect(fs.readdirSync(botsDir).sort()).toEqual(['b1', id].sort());
    expect(Object.keys(bots()).sort()).toEqual(['b1', id].sort());
    expect(atStart()).toEqual([NEVER_SAVED(left)]);
  }, LONG);
});

describe('M10-16 14. which folders the start of the manager leaves alone', () => {
  const ID = '9c1d5b1e-8a52-4f0e-9d3b-6f7a8b9c0d1e';
  function folder(files: Record<string, string>): void {
    for (const [name, text] of Object.entries({ 'env/storage.json': '{"vars":{},"encrypted":{}}', ...files })) {
      const file = path.join(botsDir, ID, ...name.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }
  const named = () => said.filter(line => line.includes(ID));

  it.each<[string, Record<string, string>, boolean]>([
    ['one without a mark', {}, false],
    ['a marked one with data in it', { '.adding': '', 'data/bot.db': 'rows' }, true],
    ['a marked one with an unknown file', { '.adding': '', 'docker-compose.yml': 'services: {}\n' }, true],
    ['a marked one with an unknown file beside the stores', { '.adding': '', 'env/builtMounts.json': '[]' }, true],
  ])('%s stays byte for byte, and only a marked one is named in the log', async (_what, files, told) => {
    writeBot(false);
    folder(files);
    const before = tree(path.join(botsDir, ID));
    await boot();
    expect(tree(path.join(botsDir, ID))).toEqual(before);
    expect(named()).toEqual(told ? [LEFT(ID)] : []);
  }, LONG);

  it.each<[string, string, Record<string, string>]>([
    ['whose mark is a folder', '.adding', {}],
    ['with a folder in the place of the store of the values', 'env/storage.json', { '.adding': '', 'env/configFiles.json': '{"files":[]}' }],
  ])('one %s stays and is named in the log', async (_what, at, files) => {
    writeBot(false);
    fs.mkdirSync(path.join(botsDir, ID, ...at.split('/')), { recursive: true });
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(botsDir, ID, ...name.split('/')), text);
    const before = tree(path.join(botsDir, ID));
    await boot();
    expect(tree(path.join(botsDir, ID))).toEqual(before);
    expect(named()).toEqual([LEFT(ID)]);
  }, LONG);

  it('a marked one whose settings folder cannot be listed stays, and the log says that it could not be read', async () => {
    writeBot(false);
    folder({ '.adding': '' });
    const before = tree(path.join(botsDir, ID));
    h.onList = (target) => { if (path.resolve(target) === path.join(botsDir, ID, 'env')) throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' }); };
    containerManager.removeCutAdds();
    h.onList = null;
    expect(tree(path.join(botsDir, ID))).toEqual(before);
    expect(named()).toEqual([LEFT(ID, 'it could not be read (EACCES: permission denied, scandir)')]);
  }, LONG);

  it('round 3, 1. while there is no registry file, folders of bots stay, a marked one loses its mark alone, and one line says so', async () => {
    folder({ '.adding': '' });
    fs.mkdirSync(path.join(botsDir, 'b2', 'env'), { recursive: true });
    expect(fs.existsSync(registryFile)).toBe(false);
    const { [`${ID}/.adding`]: mark, ...rest } = tree(botsDir);
    expect(mark).toBe('');
    await boot();
    expect(tree(botsDir)).toEqual(rest);
    expect(atStart()).toEqual([noList(ID)]);
    said.length = 0;
    await boot();
    expect(tree(botsDir)).toEqual(rest);
    expect(atStart()).toEqual([noList()]);
  }, LONG);

  it('round 3, 1a. the mark of a bot stayed, the registry is lost, and another bot is added after a start: the first bot keeps its folder, its settings and its files', async () => {
    h.onRemove = (target) => { if (target.endsWith('.adding')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); };
    buildBreaks();
    const { id: first } = await ran();
    h.onRemove = null;
    // A bot whose build never began has no compose file, so its folder holds only what an add writes.
    fs.rmSync(path.join(botsDir, first, 'docker-compose.yml'), { force: true });
    fs.rmSync(registryFile);
    const { '.adding': mark, ...rest } = tree(path.join(botsDir, first));
    expect(mark).toBe('');
    expect(Object.keys(rest).filter(name => !name.endsWith('/')).sort()).toEqual(['env/configFiles.json', 'env/storage.json']);
    said.length = 0;
    await boot();
    expect(tree(path.join(botsDir, first))).toEqual(rest);
    expect(atStart()).toEqual([noList(first)]);

    const { id: second } = await ran(whole({ form: OTHER_FORM }));
    said.length = 0;
    await boot();
    expect(Object.keys(bots())).toEqual([second]);
    expect(tree(path.join(botsDir, first))).toEqual(rest);
    expect(atStart()).toEqual([]);
  }, LONG);

  it('round 3, 1b. the first add of a manager that never had a list was cut before the bot was saved: its folder stays without its mark, and the line says so', async () => {
    await cutBefore('the record');
    const [left] = fs.readdirSync(botsDir);
    expect(fs.existsSync(registryFile)).toBe(false);
    const { '.adding': mark, ...rest } = tree(path.join(botsDir, left));
    expect(mark).toBe('');
    await boot();
    expect(tree(path.join(botsDir, left))).toEqual(rest);
    expect(Object.keys(rest)).toEqual(expect.arrayContaining(['env/configFiles.json', 'env/storage.json']));
    expect(atStart()).toEqual([noList(left)]);
  }, LONG);

  it('round 3, 1. a mark that cannot be taken off while there is no registry file: an error names it, and its folder stays as it is', async () => {
    folder({ '.adding': '' });
    fs.mkdirSync(path.join(botsDir, 'b2'), { recursive: true });
    fs.writeFileSync(path.join(botsDir, 'b2', '.adding'), '');
    const before = tree(path.join(botsDir, ID));
    h.onRemove = (target) => { if (path.resolve(target) === markOf(ID)) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); };
    await boot();
    h.onRemove = null;
    expect(tree(path.join(botsDir, ID))).toEqual(before);
    expect(fs.existsSync(markOf('b2'))).toBe(false);
    expect(named()).toEqual([`[Error] ${ID}: there is no instances.json, and the mark .adding could not be removed from the folder ${path.join(botsDir, ID)}, so a start of the manager after a bot was added can take it for a cut add and remove it: EPERM: operation not permitted, unlink`]);
    expect(atStart()).toEqual([noList('b2')]);
  }, LONG);

  it.each<[string, () => void]>([
    ['no folder for bots', () => { fs.rmSync(botsDir, { recursive: true, force: true }); }],
    ['an empty folder for bots', () => { fs.rmSync(botsDir, { recursive: true, force: true }); fs.mkdirSync(botsDir); }],
  ])('a first run, with %s: nothing is said', async (_what, make) => {
    make();
    expect(fs.existsSync(registryFile)).toBe(false);
    await boot();
    expect(atStart()).toEqual([]);
  }, LONG);

  it('a marked one stays while the registry does not read, and it is not named', async () => {
    folder({ '.adding': '' });
    fs.writeFileSync(registryFile, '{');
    const before = tree(path.join(botsDir, ID));
    try {
      containerManager.removeCutAdds();
      expect(tree(path.join(botsDir, ID))).toEqual(before);
      expect(named()).toEqual([]);
    } finally {
      fs.rmSync(registryFile);
    }
  }, LONG);

  it('a marked one that holds only what an add makes goes, with an empty data folder and temporary files', async () => {
    writeBot(false);
    folder({ '.adding': '', 'env/configFiles.json': '{"files":[]}', 'env/configFiles.json.tmp': '{', 'env/storage.json.tmp': '{' });
    fs.mkdirSync(path.join(botsDir, ID, 'data'));
    await boot();
    expect(fs.readdirSync(botsDir)).toEqual(['b1']);
  }, LONG);
});

describe('M10-16 15. a mark beside a bot, since its removal was refused', () => {
  async function marked(): Promise<string> {
    h.onRemove = (target) => { if (target.endsWith('.adding')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); };
    buildBreaks();
    const { id } = await ran();
    h.onRemove = null;
    expect(fs.existsSync(markOf(id))).toBe(true);
    expect(said.some(line => line.startsWith('[Error] ') && line.includes('EPERM: operation not permitted, unlink'))).toBe(true);
    return id;
  }
  const without = (files: Record<string, string>, ...names: string[]) => Object.fromEntries(Object.entries(files).filter(([name]) => !names.includes(name)));

  it('the start of the manager removes the mark alone', async () => {
    const id = await marked();
    const before = tree(path.join(botsDir, id));
    const record = stored(id);
    await boot();
    expect(tree(path.join(botsDir, id))).toEqual(without(before, '.adding'));
    expect(stored(id)).toMatchObject({ addForm: FORM, adding: record.adding, lastWork: record.lastWork });
  }, LONG);

  it('a Delete that keeps the data removes it, and the kept files stay', async () => {
    const id = await marked();
    const before = tree(path.join(botsDir, id));
    expect(await containerManager.deleteBot(id, true, true)).toBe(true);
    expect(bots()).toEqual({});
    expect(tree(path.join(botsDir, id))).toEqual(without(before, '.adding', 'docker-compose.yml'));
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['env/storage.json', 'env/configFiles.json']));
  }, LONG);
});

describe('M10-16 16 and ruling 15. one form makes one bot, and a form sent again is told what became of it', () => {
  const WORKED_ON = `${NAME} is being worked on (adding). Nothing was changed.`;
  const ADDED = `${NAME} was added already. Change it in its settings.`;

  it('two requests with one form that both wait for docker: one bot, and the other request gets its id', async () => {
    buildBreaks();
    let waiting = 0;
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    h.listing = () => { waiting++; return gate; };
    const both = [add(whole()), add(whole())];
    await Promise.race([vi.waitFor(() => expect(waiting).toBe(2), { timeout: 10_000, interval: 5 }), Promise.all(both)]);
    open();
    const answers = await Promise.all(both);
    const made = answers.find(a => a.success);
    const second = answers.find(a => !a.success);
    expect(made).toMatchObject({ success: true, name: NAME, again: false });
    expect(second).toEqual({ success: false, id: made.id, error: WORKED_ON });
    expect(Object.keys(bots())).toEqual([made.id]);
    expect(fs.readdirSync(botsDir)).toEqual([made.id]);
  }, LONG);

  it('while the add builds', async () => {
    let again: Promise<any> | undefined;
    fake.onBuild = () => { again ??= add(whole({ name: 'Another name' })); };
    const { id } = await ran();
    expect(await again).toEqual({ success: false, id, error: WORKED_ON });
    expect(Object.keys(bots())).toEqual([id]);
  }, LONG);

  it('while the bot is waited for: refused with its id, not told as done, and the wait stands', async () => {
    const { id } = await ran();
    const before = { registry: textOf(registryFile), bots: tree(botsDir) };
    const again = await add(whole());
    expect(again).toEqual({ success: false, id, error: expect.stringContaining(NAME) });
    expect(again.error).not.toBe(ADDED);
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(before);
    expect(waits(id)).toBe(true);
  }, LONG);

  it('after the add failed: refused with its id and the way on, and nothing is stored', async () => {
    buildBreaks();
    const { id } = await ran();
    const before = { registry: textOf(registryFile), bots: tree(botsDir) };
    const again = await add(whole({ vars: { DISCORD_TOKEN: 'another' } }));
    expect(again).toEqual({ success: false, id, error: expect.stringMatching(/Open the bot and press Start\.$/) });
    expect(again.error).toContain(NAME);
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(before);
  }, LONG);

  it('after the add ended well', async () => {
    const { id } = await ran();
    await says(id, 'online');
    const before = { registry: textOf(registryFile), bots: tree(botsDir) };
    expect(await add(whole())).toEqual({ success: false, id, error: ADDED });
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(before);
  }, LONG);

  it('after the bot was deleted: a new bot', async () => {
    buildBreaks();
    const { id } = await ran();
    expect(await containerManager.deleteBot(id, false)).toBe(true);
    const again = await added();
    expect(again.id).not.toBe(id);
    expect(Object.keys(bots())).toEqual([again.id]);
  }, LONG);
});

describe('M10-16 17. the present create', () => {
  const NEW_FIELDS = ['addForm', 'adding', 'chain', 'firstRepos'];
  const KINDS: Array<[string, Record<string, unknown>, string[]]> = [
    ['a git source', { sourceId: 'src1', displayName: NAME, envVars: { LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN } }, ['env/', 'env/storage.json']],
    ['an image', { sourceType: 'docker-image', displayName: NAME, imageRef: IMAGE, envVars: { LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN } }, ['data/', 'env/', 'env/storage.json']],
    ['an image of the source list', { sourceId: 'img1', displayName: NAME, envVars: { LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN } }, ['data/', 'env/', 'env/storage.json']],
  ];

  it.each(KINDS)('%s: the answer, the record and the folder of today', async (_kind, body, folder) => {
    const r = await call('post', '/', {}, body);
    expect(r).toMatchObject({ status: 200, body: { success: true, bot: { displayName: NAME, status: 'stopped' } } });
    const { bot } = r.body;
    expect(bot.adding ?? null).toBeNull();
    expect(bot.chain).toBeNull();
    expect(bot).not.toHaveProperty('addForm');
    const record = stored(bot.id);
    for (const field of NEW_FIELDS) expect(record).not.toHaveProperty(field);
    expect(record).toMatchObject({ id: bot.id, displayName: NAME, sanitizedName: PROJECT, status: 'stopped', containerIds: [], lastBuiltCommit: null });
    expect(record.envVars).toEqual({ ...(body.sourceId === 'src1' ? { DATA_BACKEND: 'postgres' } : {}), LOG_LEVEL: 'info' });
    expect(Object.keys(tree(path.join(botsDir, bot.id))).sort()).toEqual(folder);
    expect(envManager.getEnvVars(bot.id)).toMatchObject({ LOG_LEVEL: 'info', DISCORD_TOKEN: TOKEN });
    expect(h.landed.filter(l => isRegistry(l.path))).toHaveLength(1);
    expect(containerManager.isBotBusy(bot.id)).toBeNull();
    expect(h.pushed.map(p => p.type)).toEqual(['bot:created']);
    expect(fake.calls.filter(c => /^(build|compose|pull) /.test(c))).toEqual([]);
  }, LONG);

  it.each(KINDS.slice(0, 2).flatMap(([kind, body]) => (['the mark', 'the values', 'the record'] as Store[]).map(store => [kind, store, body] as const)))('%s, with a refused save of %s: the answer of today, no bot, and no folder stays', async (_kind, store, body) => {
    writeBot(false);
    const before = { registry: textOf(registryFile), bots: tree(botsDir) };
    refuse(store);
    expect(await call('post', '/', {}, body)).toEqual({ status: 500, body: { success: false, error: `Error: ${NO_ROOM}` } });
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(before);
  }, LONG);
});

describe('M10-16 18. the sentence of each failure', () => {
  it.each<[string, () => void, 'bad' | 'unsure', string]>([
    ['docker shows the app running', () => { fake.onBuild = appears; }, 'bad', `${NAME} was added, but it could not be built: ${BUILD_BROKE} It still runs as it was started before.`],
    ['docker does not answer', () => { fake.onBuild = () => { fake.silent = ['ps']; }; }, 'bad', `${NAME} was added, but it could not be built: ${BUILD_BROKE} Can't confirm whether it runs: docker did not answer.`],
  ])('the build fails and %s', async (_what, then, outcome, text) => {
    buildBreaks();
    then();
    const { id, opId } = await ran();
    fake.silent = [];
    expectNotDone(id, opId, outcome, text);
    expect(ups()).toEqual([]);
  }, LONG);

  it('docker gives no list before the start: nothing is started', async () => {
    atStep('start', () => { fake.silent = ['ps']; });
    const { id, opId } = await ran();
    fake.silent = [];
    expectNotDone(id, opId, 'bad', `${NAME} was added and built, but it was not started: docker did not say whether a part of it runs already.`);
    expect(ups()).toEqual([]);
    expect(stepsOf(id)).toBe('fetch:done build:done start:not-reached');
  }, LONG);

  it('a container of it runs before the start: it is stopped first, and the add ends well', async () => {
    fake.onBuild = appears;
    const { id } = await ran();
    expect(fake.containers[APP]).toMatchObject({ state: 'running', image: services(id).app.image });
    expect(stepsOf(id)).toBe('fetch:done build:done stop:done start:done online:working');
    await says(id, 'online');
    expect(stored(id).lastWork).toMatchObject({ outcome: 'good', text: `${NAME} was added and started. It is online.` });
    expect(stored(id)).not.toHaveProperty('adding');
  }, LONG);

  it('the stop of a container that runs fails: nothing is started', async () => {
    fake.onBuild = appears;
    atStep('start', () => { fake.extra = failsToStop; });
    const { id, opId } = await ran();
    expectNotDone(id, opId, 'bad', /^Community Bot was added and built, but the one that runs could not be stopped: The stop failed: 1 container of the project still runs? \(.+\)\.$/);
    expect(ups()).toEqual([]);
    expect(fake.containers[APP]).toMatchObject({ state: 'running', image: 'old:1' });
    expect(stepsOf(id)).toBe('fetch:done build:done stop:failed start:not-reached');
  }, LONG);
  /** Docker refuses each way to stop a container. */
  function failsToStop(cmd: string, args: string[]) {
    if (cmd !== 'docker' || !(args[0] === 'stop' || (args[0] === 'compose' && args.some(a => a === 'rm' || a === 'down' || a === 'stop')))) return undefined;
    return { code: 1, out: '', err: 'the daemon refused' };
  }

  it('ruling 4. docker does not confirm the stop: unsure, not told as a failed stop, and nothing is started', async () => {
    fake.onBuild = appears;
    atStep('start', () => {
      fake.extra = (cmd, args) => {
        const failed = failsToStop(cmd, args);
        if (failed) fake.silent = ['ps'];
        return failed;
      };
    });
    const { id, opId } = await ran();
    fake.silent = [];
    expectNotDone(id, opId, 'unsure', /^Community Bot was added and built\. Can't confirm whether the one that ran was stopped: The stop failed \(.+\) and docker could not confirm whether the containers still run\.$/);
    expect(stored(id).lastWork.text).not.toContain('could not be stopped');
    expect(ups()).toEqual([]);
  }, LONG);

  it('docker still shows the container from before after the stop and the start: unsure, and nothing is waited for', async () => {
    fake.onBuild = appears;
    atStep('start', () => {
      const before = { ...fake.containers[APP] };
      fake.extra = (cmd, args) => {
        if (cmd !== 'docker' || args[0] !== 'compose' || !args.includes('up')) return undefined;
        fake.containers[APP] = before;
        return { code: 0, out: '', err: '' };
      };
    });
    const { id, opId } = await ran();
    expectNotDone(id, opId, 'unsure', `${NAME} was added and built. Can't confirm that it was restarted: docker still shows the container from before.`);
  }, LONG);

  const online = async (id: string) => {
    recordReport(id, 'online');
    await new Promise(resolve => setTimeout(resolve, 50));
  };

  it('ruling 3. a start that left something out: bad with the list, nothing is waited for, and "online" does not turn it good', async () => {
    atStep('start', () => {
      const [bot] = Object.values(bots());
      configFileManager.setConfigFiles(bot.id, [FILE, { path: '/app/late.conf', body: 'late' }]);
    });
    const { id, opId } = await ran();
    const text = /^Community Bot was added and started, but not everything is in use: .*\/app\/late\.conf.*\.$/;
    expectNotDone(id, opId, 'bad', text);
    expect(stepsOf(id)).toBe('fetch:done build:done start:done');
    expect(stored(id).pendingApply).toBe(true);
    await online(id);
    expectNotDone(id, opId, 'bad', text);
  }, LONG);

  it('ruling 3. a start that cannot confirm that everything is in use: unsure with the reason, nothing is waited for, and "online" does not turn it good', async () => {
    fake.onUp = () => fs.writeFileSync(path.join(h.dir, 'sources.json'), '{');
    const { id, opId } = await ran();
    const text = /^Community Bot was added and started, but can't confirm that it uses everything: (?:.*\b)?the list of sources does not read\.$/;
    expectNotDone(id, opId, 'unsure', text);
    expect(fake.containers[APP]).toMatchObject({ state: 'running' });
    await online(id);
    expectNotDone(id, opId, 'unsure', text);
  }, LONG);

  it('an error that is thrown outside the build and the start: the sentence of the rule', async () => {
    const hide = vi.spyOn(containerManager, 'hideInOp').mockImplementation(() => { throw new Error('the list of values broke'); });
    const { id, opId } = await ran();
    expect(hide).toHaveBeenCalledWith(id, [FILE.body]);
    expectNotDone(id, opId, 'bad', /^Can't confirm how the adding of Community Bot ended: the list of values broke\.?$/);
    expect(builds()).toEqual([]);
  }, LONG);

  it('the words of the rule', async () => {
    await import('../../src/instance/addBot');
    const rule = chainRules.get('add')!;
    expect(rule.word).toBe('adding');
    expect(rule.text('good', NAME)).toBe(`${NAME} was added and started.`);
    for (const outcome of ['bad', 'unsure'] as const) expect(rule.text(outcome, NAME, 'the disk is gone')).toMatch(/^Can't confirm how the adding of Community Bot ended: the disk is gone\.?$/);
  });
});

describe('M10-16 19. what ends the add after it failed', () => {
  /** A failed add whose build is in place. */
  async function notStarted(): Promise<string> {
    upBreaks();
    const { id, opId } = await ran();
    works();
    expectNotDone(id, opId, 'bad', `${NAME} was added and built, but it could not be started: ${UP_FAILED}`);
    return id;
  }
  const stands = (id: string) => expect(stored(id).adding, 'the add is not done').toEqual({ vars: ['DATA_BACKEND', 'LOG_LEVEL', 'DISCORD_TOKEN'], files: [P], source: 'src1' });
  const gone = (id: string) => {
    expect(stored(id)).not.toHaveProperty('adding');
    expect(stored(id).addForm).toBe(FORM);
  };

  it('a Build by hand: it stands', async () => {
    const id = await notStarted();
    expect(await containerManager.buildBot(id)).toMatchObject({ success: true });
    expect(stored(id).lastWork).toMatchObject({ kind: 'build', outcome: 'good' });
    stands(id);
  }, LONG);

  it('an Update that only builds: it stands', async () => {
    const id = await notStarted();
    moveOrigin(commits.to);
    expect(await containerManager.pullAndRebuild(id)).toMatchObject({ success: true });
    expect(stored(id).lastWork).toMatchObject({ kind: 'update', outcome: 'good' });
    expect(stored(id).lastBuiltCommit).toBe(commits.to);
    expect(fake.containers[APP]).toBeUndefined();
    stands(id);
  }, LONG);

  it('a Start that fails: it stands', async () => {
    const id = await notStarted();
    upBreaks();
    expect(await containerManager.startBot(id)).toMatchObject({ success: false });
    expect(stored(id).lastWork).toMatchObject({ kind: 'start', outcome: 'bad' });
    stands(id);
  }, LONG);

  it('a Start that ends online: it stands while the bot is waited for, and goes with the good end', async () => {
    const id = await notStarted();
    expect(await containerManager.startBot(id)).toMatchObject({ success: true });
    stands(id);
    await says(id, 'online');
    expect(stored(id).lastWork).toMatchObject({ kind: 'start', outcome: 'good', text: `${NAME} was started. It is online.` });
    gone(id);
  }, LONG);

  it('in Maintenance and running, a Start whose one step is "ready" and that ends online: it goes', async () => {
    const id = await notStarted();
    fake.containers[APP] = { project: PROJECT, service: 'app', image: services(id).app.image, imageId: fake.images[services(id).app.image].id, state: 'running', created: ++fake.seq, def: JSON.stringify(services(id).app) };
    bench.patchRecord({ status: 'running' }, id);
    expect(await runMaintenanceOrder(id, 'maintenance', 'Back soon')).toMatchObject({ settled: true });
    stands(id);
    expect(await containerManager.startBot(id)).toMatchObject({ success: true });
    expect(stepsOf(id)).toBe('ready:done online:working');
    stands(id);
    await says(id, 'online');
    expect(stored(id).lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
    gone(id);
  }, LONG);

  it('after a failed first build, a Start that builds and ends online: it goes', async () => {
    buildBreaks();
    const { id } = await ran();
    works();
    expect(await containerManager.startBot(id)).toMatchObject({ success: true });
    expect(builds()).toHaveLength(2);
    stands(id);
    await says(id, 'online');
    gone(id);
  }, LONG);

  it('another set of mounted files since its build, and a Start that ends online: it stands, and the files are named as not applied', async () => {
    const id = await notStarted();
    configFileManager.setConfigFiles(id, [FILE, { path: '/app/late.conf', body: 'late' }]);
    const started = await containerManager.startBot(id);
    expect(started).toMatchObject({ success: true, notApplied: expect.arrayContaining([expect.stringContaining('/app/late.conf')]) });
    await says(id, 'online');
    expect(stored(id).lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
    expect(stored(id).pendingApply).toBe(true);
    stands(id);
  }, LONG);

  it('ruling 5. a mark "Not applied" that only the memory holds: a Start that ends online leaves it', async () => {
    const id = await notStarted();
    expect(await containerManager.startBot(id)).toMatchObject({ success: true });
    containerManager.rememberMark(id);
    await says(id, 'online');
    expect(stored(id).lastWork.outcome).toBe('good');
    expect(stored(id)).not.toHaveProperty('pendingApply', true);
    stands(id);
  }, LONG);
});

describe('M10-16A, the cells of the table in builder.md that no case above has', () => {
  const NOTHING = 'Nothing was added.';
  const disk = () => ({ registry: textOf(registryFile), bots: tree(botsDir) });

  it('docker does not list its projects: a new form stores nothing, and a form that has a bot is told so all the same', async () => {
    buildBreaks();
    const { id } = await ran();
    const before = disk();
    h.listing = async () => { throw new Error('the daemon is gone'); };
    expect(await add(whole({ form: OTHER_FORM }))).toEqual({ success: false, error: `docker did not list its compose projects (the daemon is gone), so the name could not be checked against them. ${NOTHING}` });
    expect(await add(whole())).toEqual({ success: false, id, error: `${stored(id).lastWork.text} Open the bot and press Start.` });
    expect(disk()).toEqual(before);
  }, LONG);

  it('two requests with one form of an image that both wait for docker: one bot', async () => {
    buildBreaks();
    let waiting = 0;
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    h.listing = () => { waiting++; return gate; };
    const both = [add(ofImage()), add(ofImage())];
    await vi.waitFor(() => expect(waiting).toBe(2), { timeout: 10_000, interval: 5 });
    open();
    const answers = await Promise.all(both);
    const [id] = Object.keys(bots());
    expect(answers.map(a => a.id)).toEqual([id, id]);
    expect(answers.filter(a => a.success)).toHaveLength(1);
    expect(Object.keys(bots())).toHaveLength(1);
  }, LONG);

  it('the stop and the start of a Restart for a caller that does not hold the lock: refused, and nothing is stopped', async () => {
    const { id } = await ran();
    await says(id, 'online');
    const from = fake.calls.length;
    expect(await containerManager.replaceAppInOp(id, 'add')).toEqual({ success: false, error: "the restart must run under the 'add' operation, which is not held" });
    expect(fake.calls.slice(from).filter(c => c.startsWith('compose '))).toEqual([]);
  }, LONG);

  it('the registry does not read: nothing is stored', async () => {
    fs.writeFileSync(registryFile, '{');
    try {
      const answer = await add(whole());
      expect(answer).toEqual({ success: false, error: expect.stringMatching(/instances\.json\) cannot be read.* Nothing was added\.$/) });
      expect(textOf(registryFile)).toBe('{');
      expect(tree(botsDir)).toEqual({});
    } finally {
      fs.rmSync(registryFile);
    }
  }, LONG);

  it.each<[string, Record<string, unknown>, string]>([
    ['the form', { secrets: ['CLIENT_ID'] }, 'secrets'],
    ['a settings file', { files: [{ ...FILE, mode: 'rw' }] }, 'files.mode'],
    ['a module collection', { repositories: [{ ...REPO, keepToken: true }] }, 'repositories.keepToken'],
  ])('ruling 2. an unknown field of %s: refused, and nothing is stored', async (_of, over, field) => {
    expect(await add(whole(over as Partial<Form>))).toEqual({ success: false, error: `The form could not be read: the manager does not know its field ${field}. ${NOTHING}` });
    expect([textOf(registryFile), tree(botsDir)]).toEqual([null, {}]);
  }, LONG);

  it('ruling 7. the build leaves the mark "Not applied" to the start that follows', async () => {
    const build = vi.spyOn(containerManager, 'buildBotInOp');
    const { id } = await added();
    expect(build, 'the build begins after the answer').not.toHaveBeenCalled();
    await idle(id);
    expect(build.mock.calls).toEqual([[id, 'add', { forStart: true }]]);
  }, LONG);

  it('the form again while the bot is waited for: the outcome of now, and no word of pressing Start', async () => {
    const { id } = await ran();
    expect(await add(whole())).toEqual({ success: false, id, error: `${NAME} was added and started. ${WAITS}` });
  }, LONG);

  it('the form again after the add ended badly while the bot runs with everything: Restart, since Start refuses a bot that runs', async () => {
    const { id } = await ran();
    await says(id, 'held', 'the token was refused');
    expect(stored(id).status).toBe('running');
    expect(await add(whole())).toEqual({ success: false, id, error: `${stored(id).lastWork.text} Open the bot and press Restart.` });
    expect(await containerManager.startBot(id)).toMatchObject({ success: false, error: 'Bot is already running' });
  }, LONG);

  it('the form again after a start that left something out: Start, which applies it to the bot that runs', async () => {
    atStep('start', () => { configFileManager.setConfigFiles(Object.keys(bots())[0], [FILE, { path: '/app/late.conf', body: 'late' }]); });
    const { id } = await ran();
    expect(stored(id)).toMatchObject({ status: 'running', pendingApply: true });
    expect(await add(whole())).toEqual({ success: false, id, error: `${stored(id).lastWork.text} Open the bot and press Start.` });
  }, LONG);

  it('a request with a used form whose bot cannot be read any more: told so, with the id', async () => {
    buildBreaks();
    const { id } = await ran();
    vi.spyOn(containerManager, 'listedBots').mockReturnValueOnce([]);
    const read = vi.spyOn(containerManager, 'getBot').mockReturnValue(null);
    const { addBot } = await import('../../src/instance/addBot');
    const answer = await addBot(whole() as any);
    read.mockRestore();
    expect(answer).toEqual({ status: 409, body: { success: false, id, error: "This form has added a bot already. Can't confirm how it is now: Bot not found" } });
    expect(Object.keys(bots())).toEqual([id]);
  }, LONG);

  it('a build with a warning and a start without one: the outcome tells the warning of the build', async () => {
    const build = containerManager.buildBotInOp;
    vi.spyOn(containerManager, 'buildBotInOp').mockImplementation(async (...args) => ({ ...await build(...args), warning: 'the image was old' }));
    const { id } = await ran();
    expect(stored(id).lastWork.text).toBe(`${NAME} was added and started. The image was old. ${WAITS}`);
    await says(id, 'online');
    expect(stored(id).lastWork).toMatchObject({ outcome: 'good', text: expect.stringContaining('The image was old.') });
  }, LONG);

  it('ruling 4. an error that the build throws: a build that failed', async () => {
    vi.spyOn(containerManager, 'buildBotInOp').mockRejectedValue(new Error(`no space for ${TOKEN}; nothing was changed`));
    const { id, opId } = await ran();
    expectNotDone(id, opId, 'bad', `${NAME} was added, but it could not be built: no space for ***.`);
    expect(said.filter(line => line.includes(TOKEN))).toEqual([]);
  }, LONG);

  it('ruling 4. an error that the start throws: a start that failed', async () => {
    vi.spyOn(containerManager, 'startBotInOp').mockRejectedValue(new Error('the start broke'));
    const { id, opId } = await ran();
    expectNotDone(id, opId, 'bad', `${NAME} was added and built, but it could not be started: the start broke.`);
  }, LONG);

  it('a container of it runs, and the start is refused: nothing is stopped', async () => {
    fake.onBuild = appears;
    let id = '';
    atStep('start', () => { [id] = Object.keys(bots()); containerManager.holdForDatabaseLane([id], 'A restore'); });
    try {
      const { opId } = await ran();
      expectNotDone(id, opId, 'unsure', `${NAME} was added and built, and it runs, but its start did not end well: A restore is running on this instance's database; Start is refused until it ends.`);
      expect(fake.containers[APP]).toMatchObject({ state: 'running', image: 'old:1' });
      expect(ups()).toEqual([]);
      expect(stepsOf(id)).toBe('fetch:done build:done start:not-reached');
    } finally {
      containerManager.releaseDatabaseLane([id]);
    }
  }, LONG);

  it('docker answers no more after the stop and the start of a container that ran: the restart is not confirmed, and nothing is waited for', async () => {
    fake.onBuild = appears;
    const replace = containerManager.replaceAppInOp;
    vi.spyOn(containerManager, 'replaceAppInOp').mockImplementation(async (...args) => {
      const result = await replace(...args);
      fake.silent = ['ps'];
      return result;
    });
    const { id, opId } = await ran();
    fake.silent = [];
    expectNotDone(id, opId, 'unsure', `${NAME} was added and built. Can't confirm that it was restarted: docker did not answer.`);
  }, LONG);

  it('ruling 4. a stop that did nothing, since docker did not say what runs: not told as a stop', async () => {
    fake.onBuild = appears;
    vi.spyOn(containerManager, 'replaceAppInOp').mockResolvedValue({ success: false, error: containerManager.STOP_UNSEEN, stopped: false });
    const { id, opId } = await ran();
    expectNotDone(id, opId, 'bad', `${NAME} was added and built, but it was not started: docker did not say whether a part of it runs already.`);
  }, LONG);

  it('a start that left something out, cannot confirm the rest and has another warning: each is told once', async () => {
    vi.spyOn(containerManager, 'startBotInOp').mockResolvedValue({
      success: true, notApplied: ['the web login'], listed: ['Not applied: the web login'], unconfirmed: ["can't confirm the mounts: the list of sources does not read"],
      warning: "Not applied: the web login; can't confirm the mounts: the list of sources does not read; the port was taken",
    });
    const { id, opId } = await ran();
    expectNotDone(id, opId, 'bad', `${NAME} was added and started, but not everything is in use: the web login. Can't confirm that it uses the rest: the list of sources does not read. The port was taken.`);
  }, LONG);

  it('a good start with a warning: good, and the warning is told', async () => {
    const start = containerManager.startBotInOp;
    vi.spyOn(containerManager, 'startBotInOp').mockImplementation(async (...args) => ({ ...await start(...args), warning: 'the port was taken' }));
    const { id } = await ran();
    expect(stored(id).lastWork.text).toBe(`${NAME} was added and started. The port was taken. ${WAITS}`);
    await says(id, 'online');
    expect(stored(id).lastWork.outcome).toBe('good');
  }, LONG);

  it('the save of the good end is refused: the add is not taken as done; the next start of the manager stores the end from the log file', async () => {
    writeSources('https://github.com/x/plain-bot');
    h.onWrite = (target, text) => { if (isRegistry(target) && newBot(text)?.lastWork) throw noRoom(); };
    const { id, opId } = await ran();
    h.onWrite = null;
    expect(stored(id)).toMatchObject({ adding: { source: 'src1' }, chain: { step: 'start' } });
    expect(stored(id)).not.toHaveProperty('lastWork');
    const from = fake.calls.length;
    await boot();
    await idle(id);
    expect(ups(from)).toEqual([]);
    expect(stored(id).lastWork).toMatchObject({ id: opId, outcome: 'good', text: `${NAME} was added and started. ${UNSEEN}` });
    for (const gone of ['adding', 'chain']) expect(stored(id)).not.toHaveProperty(gone);
  }, LONG);

  it('the form again after a failed add and a failed Start: told that the add has not ended well, and how the Start ended', async () => {
    buildBreaks();
    const { id } = await ran();
    expect(await containerManager.startBot(id)).toMatchObject({ success: false });
    const { kind, text } = stored(id).lastWork;
    expect(kind).toBe('start');
    expect(await add(whole())).toEqual({ success: false, id, error: `${NAME} was added, and no start with everything from the form has ended well since. ${text} Open the bot and press Start.` });
  }, LONG);

  it('the settings in the folder of a refused add cannot be removed: the mark stays with them, and the next start removes both', async () => {
    writeBot(false);
    refuse('the record');
    h.onRemove = (target) => { if (path.basename(target) === 'env') throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' }); };
    expect(await add(whole())).toEqual({ success: false, error: `${notAdded()} What it had saved is removed at the next start of the manager.` });
    const [left] = fs.readdirSync(botsDir).filter(name => name !== 'b1');
    expect(fs.existsSync(markOf(left))).toBe(true);
    expect(fs.existsSync(envFile(left))).toBe(true);
    Object.assign(h, { onWrite: null, onRemove: null });
    await boot();
    expect(fs.readdirSync(botsDir)).toEqual(['b1']);
  }, LONG);

  it('a Delete that keeps the data cannot remove the mark: it is not done, so that no later start of the manager takes the kept settings for a cut add', async () => {
    h.onRemove = (target) => { if (target.endsWith('.adding')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); };
    buildBreaks();
    const { id } = await ran();
    await expect(containerManager.deleteBot(id, true, true)).rejects.toThrow('the mark of its add in');
    h.onRemove = null;
    await boot();
    expect(stored(id)).toMatchObject({ addForm: FORM });
    expect(fs.existsSync(envFile(id))).toBe(true);
    expect(fs.existsSync(markOf(id))).toBe(false);
  }, LONG);

  it('the words of the terminal: "An add", "An update", "A build", "being added now"', () => {
    const started = (op: string) => cutOpText({ op, startedAt: '2026-12-31T00:00:00.000Z' }, () => 'today').split(' was ')[0];
    expect(['add', 'update', 'build'].map(started)).toEqual(['An add started today', 'An update started today', 'A build started today']);
    expect(workNow('add')).toBe('being added now');
  });
});
