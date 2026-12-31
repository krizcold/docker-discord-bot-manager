import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14, cases 33, 35, 36, 38 to 45, 70, 77, 79, 86 and 87 for POST /api/bots/:id/changes: what one request stores, in
// which order, and what stands on the disk after a write that was refused. Asked over the manager's local socket; the real
// app, stores and containerManager run over nm72-fake.ts, and a refused write is a rename that the disk refuses.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-save-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    sources: {} as Record<string, { url: string; repo?: string }>,
    /** Every file that a rename put into place, in order, with its new text. */
    landed: [] as Array<{ path: string; name: string; text: string }>,
    /** Called with the target and the new text before each rename; what it throws refuses the write. */
    onRename: null as null | ((target: string, text: string) => void),
  };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const renameSync = (from: any, to: any) => {
    const target = String(to);
    const text = real.readFileSync(from, 'utf-8');
    h.onRename?.(target, text);
    real.renameSync(from, to);
    h.landed.push({ path: target, name: target.split(/[\\/]/).at(-1)!, text });
  };
  const mod = { ...real, renameSync };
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
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  const getSource = (id: string) => (h.sources[id] ? { id, branch: 'main', lastCommitHash: h.head, lastChecked: '2026-12-22T00:00:00.000Z', url: h.sources[id].url } : null);
  return {
    ...real,
    getSource, getAllSources: () => Object.keys(h.sources).map(getSource), sourceHoldsCommit: async () => true,
    isSourceCloned: () => true, getSourceRepoPath: (id: string) => h.sources[id]?.repo ?? h.repo, readSourceHead: async () => h.head,
    fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
    resetSourceTo: async () => {}, restoreCheckout: async () => {},
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { format, inspect } from 'util';
import YAML from 'yaml';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import type { LaneResult } from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { chainRules } from '../../src/instance/chain';
import { HiddenValues } from '../../src/instance/work';
import type { ChainRecord } from '../../src/types';
import { createServers } from '../../src/webui/server';
import { SMDB } from './migrate-fake';
import { answer, fake } from './nm72-fake';
import { buildBench } from './nm86-bot';

const bench = buildBench(h);
const { stored, services, botCompose, deployedCompose, repoFile, reset, writeBot, runningBot, online } = bench;

const LONG = 60_000;
const IMAGE = 'example/bot:1';
const FORK = 'https://github.com/other/fully-modular-discord-bot';
const P = '/app/settings.json';
const NEW = '/app/new.json';
/** A typed secret, a secret in a typed text of a file, and one that is stored before the request. */
const TYPED = 'q7Zk4Wx9Jv2Rb8Ty';
const IN_FILE = 'w5Tn8Qe3Ua6Yo1Hi';
const KEPT = 'm3Hd6Fs1Lc5Np0Gu';
const BODY = `{"key":"${IN_FILE}"}`;
const OLD_BODY = '{"key":"one"}';
const UNREADABLE = 'v2:00:00:00';

const NO_ROOM = 'ENOSPC: no space left on device, rename';
const NOTHING = (why: string) => `Nothing was saved: ${why}.`;
const SAVED = 'Your changes are saved.';
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const NEXT_START = `${SAVED} B1 uses them from its next start.`;
const NEEDS_NONE = `${SAVED} B1 needs no restart for them.`;
const IS_OFF = `${SAVED} B1 is Off, so it was not restarted. It uses them from its next start.`;

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const inEnv = (name: string) => path.join(h.dir, 'bots', 'b1', 'env', name);
const envFile = inEnv('storage.json');
const filesFile = inEnv('configFiles.json');
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);

// ─── The request ───

type Reply = { status: number; body: any; text: string; landed: number };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-14-save-${process.pid}` : path.join(h.dir, 'manager.sock');
let servers: ReturnType<typeof createServers>;
/** How many files were in place when the server began its last answer. */
let landedAtAnswer = 0;

function open(method: string, url: string, body?: string): http.ClientRequest {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) };
  return http.request({ socketPath, method, path: url, agent: false, headers });
}
function request(method: string, url: string, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = open(method, url, body);
    req.on('response', (res) => {
      const landed = landedAtAnswer;
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let parsed: any;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: res.statusCode ?? 0, body: parsed, text, landed });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const SAVE = '/api/bots/b1/changes';
const idle = () => vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 30_000, interval: 5 });

/** Sends the changes with a yes to both questions, and waits for the end of the work. `h.landed` begins with the request. */
async function send(changes: Record<string, unknown>): Promise<Reply> {
  h.landed.length = 0;
  const r = await request('POST', SAVE, JSON.stringify({ accept: ['version', 'unsaved'], ...changes }));
  await idle();
  return r;
}
async function saved(changes: Record<string, unknown>): Promise<Reply> {
  const r = await send(changes);
  expect([r.status, r.body]).toEqual([200, expect.objectContaining({ success: true })]);
  return r;
}
async function refused(status: number, changes: Record<string, unknown>): Promise<Reply> {
  const r = await send(changes);
  expect([r.status, r.body]).toEqual([status, expect.objectContaining({ success: false, error: expect.any(String) })]);
  return r;
}
/** The names of a list of an answer, whatever their order; a removed file stands by its path beside the changed ones. */
const names = (list: any) => ({
  settings: [...(list?.settings ?? [])].sort(), removed: [...(list?.removed ?? [])].sort(), files: [...(list?.files ?? []), ...(list?.removedFiles ?? [])].sort(),
  others: ['webAuth', 'devSite', 'source'].filter(field => list?.[field] !== undefined),
});
const NONE = { settings: [], removed: [], files: [], others: [] };

/** The hash of a file's stored text, as the form gets it. */
async function was(p = P): Promise<string> {
  const { body } = await request('GET', '/api/bots/b1/config');
  const hash = body.files.find((f: any) => f.path === p)?.storedHash;
  expect(hash).toEqual(expect.any(String));
  return hash;
}

// ─── The disk ───

/** The record without what the outcome of a work writes and without the one field that is encrypted anew at each save. */
function recordNow(): any {
  const { lastWork: _w, failedWork: _f, ranBeside: _r, updatedAt: _u, updateToken: _t, ...rest } = stored();
  return rest;
}
const storesNow = () => ({ env: textOf(envFile), files: textOf(filesFile), record: recordNow() });
const composesNow = () => ({ bot: textOf(botCompose()), deployed: textOf(deployedCompose()) });
/** Every file of the manager's folder. */
function onDisk(dir = h.dir, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) onDisk(file, out);
    else if (entry.isFile()) out[path.relative(h.dir, file)] = fs.readFileSync(file, 'base64');
  }
  return out;
}
const expectNoTmp = () => expect(Object.keys(onDisk()).filter(f => f.endsWith('.tmp'))).toEqual([]);
const envVars = () => envManager.getEnvVarsWithStatus('b1').vars;
const rawEnv = (): any => JSON.parse(textOf(envFile)!);
const rawFiles = (): any[] => JSON.parse(textOf(filesFile)!).files;
const bodies = () => Object.fromEntries(configFileManager.getConfigFiles('b1').map(f => [f.path, f.body]));
const environment = () => services().app.environment as Record<string, string>;
const landedNames = (from = 0, to?: number) => h.landed.slice(from, to).map(l => l.name).filter(n => ['instances.json', 'storage.json', 'configFiles.json', 'docker-compose.yml'].includes(n));
const recordsLanded = () => h.landed.filter(l => l.path === registryFile).map(l => JSON.parse(l.text).instances.b1);

/** Refuses writes until it is lifted: of the env store and the files store the ones with these numbers, counted from now. */
function refuse({ env = [], files = [], registry, compose }: { env?: number[]; files?: number[]; registry?: (b1: any) => boolean; compose?: string }, why = NO_ROOM): { hits: string[] } {
  const seen: Record<string, number> = {};
  const told = { hits: [] as string[] };
  h.onRename = (target, text) => {
    const name = path.basename(target);
    seen[name] = (seen[name] ?? 0) + 1;
    const no = target === registryFile ? registry?.(JSON.parse(text).instances.b1)
      : target === envFile ? env.includes(seen[name]) : target === filesFile ? files.includes(seen[name]) : target === compose;
    if (!no) return;
    told.hits.push(name);
    throw Object.assign(new Error(why), { code: 'ENOSPC' });
  };
  return told;
}
const lift = () => { h.onRename = null; };
/** The save of the registry that stores the changes. */
const theStore = (b1: any) => !!b1.chain && b1.chain.step !== 'save';

// ─── The bot ───

function patchRecord(patch: Record<string, unknown>): void {
  const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
  reg.instances.b1 = { ...reg.instances.b1, ...patch };
  fs.writeFileSync(registryFile, JSON.stringify(reg));
}
const ready = { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: IMAGE };
interface Setup { files?: Array<Record<string, unknown>> | null; image?: boolean; database?: boolean; over?: Record<string, unknown> }
/** b1 with two plain settings, two secrets and one settings file. */
async function written({ files = [{ path: P, body: OLD_BODY }], image = false, database = false, over = {} }: Setup = {}): Promise<void> {
  writeBot(database, { ...(image ? ready : {}), ...over });
  await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', COLOUR: 'red', DISCORD_TOKEN: KEPT, OLD_SECRET: `${KEPT}.old` } });
  if (files) configFileManager.setConfigFiles('b1', files as unknown as configFileManager.BotConfigFile[]);
}
async function running(setup: Setup = {}): Promise<void> {
  await written(setup);
  await runningBot(setup.database ?? false);
  expect(app()).toMatchObject({ state: 'running' });
  expect(stored().pendingApply).toBeUndefined();
}
const app = () => Object.values(fake.containers).find(c => c.service === 'app' || c.image === IMAGE);
async function stop(): Promise<void> {
  expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
}
const restart = async () => {
  const r = await containerManager.restartBot('b1');
  expect(r).toMatchObject({ success: true });
  await online();
  return r;
};

/** The outcome of the save whose text is `text`, and nothing of its chain is left. */
function expectEnded(outcome: 'good' | 'bad', text: string): void {
  expect(stored().lastWork).toMatchObject({ kind: 'changes', by: 'person', outcome, text });
  expect(stored()).not.toHaveProperty('chain');
  expect(JSON.parse(textOf(noteFile) ?? '{}')).toEqual({});
}

/** The work ended well and its bot is waited for; then the bot says that it is online. */
async function expectUsed(name = 'B1'): Promise<void> {
  const text = `Your changes are saved and ${name} was restarted with them.`;
  expect(stored().lastWork).toMatchObject({ kind: 'changes', by: 'person', outcome: 'unsure', text: `${text} ${WAITS}`, waits: true });
  expect(stored()).not.toHaveProperty('chain');
  expect(stored().pendingApply).toBeUndefined();
  await online();
  expect(stored().lastWork).toMatchObject({ kind: 'changes', outcome: 'good', text: `${text} It is online.` });
}

let printed: string[] = [];

beforeAll(async () => {
  servers = createServers();
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
});
beforeEach(() => {
  printed = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  lift();
  reset();
  fs.rmSync(path.join(h.dir, 'repo2'), { recursive: true, force: true });
  h.sources = { src1: { url: SMDB }, src2: { url: FORK } };
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  for (const left of fs.readdirSync(h.dir)) if (left === 'work-logs' || left === 'active-ops.json' || left.includes('.corrupt-')) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  const end = http.ServerResponse.prototype.end;
  vi.spyOn(http.ServerResponse.prototype, 'end').mockImplementation(function (this: http.ServerResponse, ...args: any[]) {
    landedAtAnswer = h.landed.length;
    return (end as any).apply(this, args);
  } as any);
});
afterEach(async () => {
  lift();
  await idle();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('M10-14 33: one request stores every kind of change', () => {
  const everything = async () => ({
    settings: { LOG_LEVEL: 'debug', API_KEY: TYPED }, removed: ['COLOUR', 'OLD_SECRET'],
    files: [{ path: P, body: BODY, was: await was() }, { path: NEW, body: 'second', readOnly: true, was: null }],
    webAuth: 'public', devSite: 'none', source: 'src2',
  });

  it('each one stands in its store, and the answer has names and paths alone', async () => {
    await running();
    const container = structuredClone(app()!);
    const r = await saved(await everything());

    expect(rawEnv().vars).toMatchObject({ LOG_LEVEL: 'debug' });
    expect(Object.keys(rawEnv().encrypted).sort()).toEqual(['API_KEY', 'DISCORD_TOKEN']);
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: TYPED, DISCORD_TOKEN: KEPT });
    for (const gone of ['COLOUR', 'OLD_SECRET']) expect(envVars()).not.toHaveProperty(gone);
    expect(stored()).toMatchObject({ webAuth: 'public', devSiteChoice: 'none', sourceId: 'src2', sourceUrl: FORK, lastBuiltCommit: h.head });
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug' });
    expect(bodies()).toEqual({ [P]: BODY, [NEW]: 'second' });
    expect(rawFiles().find(f => f.path === NEW)).toMatchObject({ readOnly: true });
    expect(environment()).not.toHaveProperty('COLOUR');
    expect(environment()).not.toHaveProperty('OLD_SECRET');
    expect(environment()).toMatchObject({ LOG_LEVEL: 'debug', DISCORD_TOKEN: KEPT, API_KEY: TYPED });

    expect(r.body).toMatchObject({ need: 'build', starts: true, opId: stored().lastWork.id });
    expect(names(r.body.saved)).toEqual({ settings: ['API_KEY', 'LOG_LEVEL'], removed: ['COLOUR', 'OLD_SECRET'], files: [NEW, P], others: ['webAuth', 'devSite', 'source'] });
    expect(app()!.created).toBeGreaterThan(container.created);
    await expectUsed();
    expectNoTmp();
  }, LONG);

  it('in one write each: the chain, the compose file, the settings files, the settings, the record; the answer goes out right after them, and the save of the end has no chain', async () => {
    await running();
    const before = recordNow();
    const r = await saved(await everything());
    const stores = ['instances.json', 'docker-compose.yml', 'configFiles.json', 'storage.json', 'instances.json'];
    expect(landedNames(0, r.landed)).toEqual(stores);
    for (const store of ['configFiles.json', 'storage.json']) expect(landedNames().filter(name => name === store)).toHaveLength(1);
    const [opened, theSave] = recordsLanded();
    const ended = recordsLanded().find(b1 => b1.lastWork.id === r.body.opId);
    expect(opened.chain).toMatchObject({ id: r.body.opId, kind: 'changes', step: 'save', before: { state: 'running', ran: true } });
    expect(opened).toMatchObject({ envVars: before.envVars, sourceId: 'src1' });
    expect(opened).not.toHaveProperty('pendingApply');
    expect(theSave).toMatchObject({ chain: { id: r.body.opId, step: 'build' }, webAuth: 'public', devSiteChoice: 'none', sourceId: 'src2', lastBuiltCommit: null, pendingApply: true, envVars: { LOG_LEVEL: 'debug' } });
    expect(ended).toMatchObject({ lastWork: { id: r.body.opId, waits: true } });
    expect(ended).not.toHaveProperty('chain');
  }, LONG);

  it('on and auto: the stored choice for the dev site goes away, the web page has its choice', async () => {
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    try {
      await written({ over: { devSiteChoice: 'off', webAuth: 'public' } });
      await containerManager.updateBot('b1', { envVars: { DEVS: '1,2', CLIENT_ID: '111222333444555666' } });
      await saved({ settings: { DISCORD_CLIENT_SECRET: TYPED }, devSite: 'on', webAuth: 'auto' });
      expect(stored()).not.toHaveProperty('devSiteChoice');
      expect(stored().webAuth ?? 'auto').toBe('auto');
      expect(envVars().DISCORD_CLIENT_SECRET).toBe(TYPED);
    } finally { delete process.env.BOT_DOMAIN_BASE; }
  }, LONG);

  it('the same source again: the commit of the last build stays', async () => {
    await running();
    const { lastBuiltCommit } = stored();
    expect(lastBuiltCommit).toEqual(expect.any(String));
    await saved({ source: 'src1', settings: { LOG_LEVEL: 'debug' } });
    expect(stored()).toMatchObject({ sourceId: 'src1', lastBuiltCommit });
  }, LONG);

  it('a removed settings file goes out of the store, and the others stay', async () => {
    await running({ files: [{ path: P, body: OLD_BODY }, { path: NEW, body: 'second' }] });
    const r = await saved({ removedFiles: [{ path: P, was: await was() }] });
    expect(rawFiles().map(f => f.path)).toEqual([NEW]);
    expect(bodies()).toEqual({ [NEW]: 'second' });
    expect(names(r.body.saved)).toEqual({ ...NONE, files: [P] });
  }, LONG);
});

describe('M10-14 6: the mark Not applied and the text of the outcome', () => {
  const off = { files: [{ path: P, body: OLD_BODY }, { path: NEW, body: 'A', enabled: false }] };
  const isOff = () => patchRecord({ maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', held: { state: 'yes' } } });
  const plain = async () => ({ settings: { LOG_LEVEL: 'debug' } });
  const text = async () => ({ files: [{ path: P, body: BODY, was: await was() }] });

  it.each<[string, () => Promise<unknown>, () => Promise<Record<string, unknown>>, string, true | undefined, string]>([
    ['a running bot, the text of a file that is off', () => running(off), async () => ({ files: [{ path: NEW, body: 'B', was: await was(NEW) }] }), 'none', undefined, NEEDS_NONE],
    ['a stopped bot, a setting', async () => { await running(); await stop(); }, plain, 'none', undefined, NEXT_START],
    ['a stopped bot, who can open the web page', async () => { await running(); await stop(); }, async () => ({ webAuth: 'public' }), 'build', undefined, 'Your changes are saved and B1 was built with them. It uses them from its next start.'],
    ['a bot that was never built', () => written(), plain, 'none', undefined, NEXT_START],
    ['an app that runs while the State is Off', async () => { await running(); isOff(); }, plain, 'none', true, IS_OFF],
  ])('%s', async (_what, bot, changes, need, mark, told) => {
    await bot();
    const containers = structuredClone(fake.containers);
    const r = await saved(await changes());
    expect(r.body.need).toBe(need);
    expect(stored().pendingApply).toBe(mark);
    expectEnded('good', told);
    expect(fake.containers).toEqual(containers);
  }, LONG);

  it.each<[string, Setup, () => Promise<Record<string, unknown>>, string]>([
    ['a setting', {}, plain, 'start'], ['the text of a file, from a ready image', { image: true }, text, 'restart'], ['who can open the web page', {}, async () => ({ webAuth: 'public' }), 'build'],
  ])('a running bot, %s: the mark is set with the store, and the start of the same work ends it', async (_what, setup, changes, need) => {
    await running(setup);
    const { created } = app()!;
    const r = await saved(await changes());
    expect(r.body).toMatchObject({ need, starts: true });
    expect(recordsLanded().find(theStore).pendingApply).toBe(true);
    expect(app()!.created).toBeGreaterThan(created);
    if (!setup.image) return expectUsed();
    expect(stored().pendingApply).toBeUndefined();
    expectEnded('good', "Your changes are saved and B1 was restarted with them. The manager can't see whether it answers in Discord.");
  }, LONG);

  it('an app that runs while the State is Off, who can open the web page: the check says that it is built and not restarted, the outcome that it was, and the mark is set', async () => {
    await running();
    isOff();
    const checked = (await request('POST', `${SAVE}/check`, JSON.stringify({ webAuth: 'public' }))).body;
    expect(checked).toMatchObject({ need: 'build', starts: false, asks: [], text: 'B1 is Off. Saving builds it again and does not restart it. It uses the changes from its next start.' });
    expect((await saved({ webAuth: 'public' })).body).toMatchObject({ need: 'build', starts: false });
    expect(stored().pendingApply).toBe(true);
    expectEnded('good', 'Your changes are saved and B1 was built with them. It is Off, so it was not restarted. It uses them from its next start.');
  }, LONG);
});

describe('M10-14 35 and 36: what the request does not name', () => {
  it('a setting and a file that another window changed stay as that one left them', async () => {
    await running({ files: [{ path: P, body: OLD_BODY }, { path: NEW, body: 'A' }] });
    const hash = await was();
    await containerManager.updateBot('b1', { envVars: { COLOUR: 'blue' } });
    configFileManager.setConfigFiles('b1', [...configFileManager.getConfigFiles('b1').filter(f => f.path !== NEW), { path: NEW, body: 'theirs' }]);
    await saved({ settings: { LOG_LEVEL: 'debug' }, files: [{ path: P, body: BODY, was: hash }] });
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', COLOUR: 'blue' });
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'debug', COLOUR: 'blue' });
    expect(bodies()).toEqual({ [P]: BODY, [NEW]: 'theirs' });
  }, LONG);

  it('two files of which one was changed elsewhere: neither is stored, nor is a setting beside them', async () => {
    await running({ files: [{ path: P, body: OLD_BODY }, { path: NEW, body: 'A' }] });
    const files = [{ path: P, body: BODY, was: await was() }, { path: NEW, body: 'mine', was: await was(NEW) }];
    configFileManager.setConfigFiles('b1', configFileManager.getConfigFiles('b1').map(f => (f.path === NEW ? { ...f, body: 'theirs' } : f)));
    const before = onDisk();
    const r = await refused(409, { settings: { LOG_LEVEL: 'debug' }, files });
    expect(r.body.error).toBe(`The settings file ${NEW} was changed elsewhere since you opened it. Nothing was saved.`);
    expect(onDisk()).toEqual(before);
  }, LONG);

  it('a file without a body keeps its text, its hash and the choice that is not sent', async () => {
    await running({ files: [{ path: P, body: OLD_BODY, readOnly: true, defaultHash: 'h1' }] });
    await saved({ files: [{ path: P, enabled: false, was: await was() }] });
    expect(configFileManager.getConfigFiles('b1')).toEqual([{ path: P, body: OLD_BODY, readOnly: true, enabled: false, defaultHash: 'h1' }]);
  }, LONG);

  describe('a stored file whose text no longer decrypts', () => {
    const broken = async (bot = written) => {
      await bot({ files: [{ path: P, body: OLD_BODY }, { path: NEW, body: 'A', readOnly: true }] });
      const files = rawFiles().map(f => (f.path === NEW ? { ...f, body: UNREADABLE } : f));
      fs.writeFileSync(filesFile, JSON.stringify({ files }));
      expect(configFileManager.getConfigFilesWithStatus('b1').undecryptable).toEqual([NEW]);
      return files.find(f => f.path === NEW);
    };

    it('beside a good one that changes: its ciphertext and its choices stay', async () => {
      const entry = await broken();
      await saved({ files: [{ path: P, body: BODY, was: await was() }] });
      expect(rawFiles().find(f => f.path === NEW)).toEqual(entry);
      expect(bodies()[P]).toBe(BODY);
    }, LONG);

    it('the same on a bot that runs: a start is needed, the mark stands, and the outcome names the file', async () => {
      const entry = await broken(running);
      expect((await saved({ files: [{ path: P, body: BODY, was: await was() }] })).body).toMatchObject({ need: 'start', starts: true });
      expect(rawFiles().find(f => f.path === NEW)).toEqual(entry);
      expect(bodies()[P]).toBe(BODY);
      expect(stored().pendingApply).toBe(true);
      expectEnded('bad', `Your changes are saved and B1 was restarted, but not everything is in use: config files (${NEW} no longer decrypt).`);
    }, LONG);

    it('sent without a body: its ciphertext stays, its choice changes', async () => {
      const entry = await broken();
      await saved({ files: [{ path: NEW, readOnly: false, was: await was(NEW) }] });
      expect(rawFiles().find(f => f.path === NEW)).toEqual({ ...entry, readOnly: false });
    }, LONG);

    it('named for removal: it is gone, and the answer says so', async () => {
      await broken();
      const r = await saved({ removedFiles: [{ path: NEW, was: await was(NEW) }] });
      expect(rawFiles().map(f => f.path)).toEqual([P]);
      expect(names(r.body.saved).files).toEqual([NEW]);
    }, LONG);

    it('sent with an empty text: a wrong value, and nothing beside it is stored', async () => {
      await broken();
      const files = [{ path: NEW, body: '', was: await was(NEW) }, { path: P, body: BODY, was: await was() }];
      const before = onDisk();
      const r = await refused(400, { settings: { LOG_LEVEL: 'debug' }, files });
      expect(r.body.problems).toEqual([{ key: NEW, text: expect.stringContaining(NEW) }]);
      expect(r.body.error).toMatch(/Nothing was saved\.$/);
      expect(onDisk()).toEqual(before);
    }, LONG);
  });

  describe('one of two settings files that are on no longer decrypts, and the other gets another text', () => {
    const LOST = `The stored text of ${NEW} no longer decrypts. Until every such file has its text again, is turned off or is removed, a start leaves out all settings files of B1 and a build fails.`;
    const lose = () => fs.writeFileSync(filesFile, JSON.stringify({ files: rawFiles().map(f => (f.path === NEW ? { ...f, body: UNREADABLE } : f)) }));
    const both = [{ path: P, body: OLD_BODY }, { path: NEW, body: 'A' }];
    const change = async () => ({ files: [{ path: P, body: BODY, was: await was() }] });

    it.each<[string, boolean, string, string]>([
      ['a bot that the manager built', false, 'start', 'Your changes are saved and B1 was restarted, but not everything is in use'],
      ['a bot from a ready image, whose container docker keeps', true, 'restart', 'Your changes are saved, but B1 was not restarted, and not everything is in use'],
    ])('%s, which runs: the change waits, the mark stands, and the outcome and the check say that a start does not bring it in', async (_what, image, need, told) => {
      await running({ files: both, image });
      lose();
      const sent = await change();
      const checked = (await request('POST', `${SAVE}/check`, JSON.stringify(sent))).body;
      expect(checked).toMatchObject({ need, text: `Saving restarts B1. It is offline while it restarts. ${LOST}` });
      expect((await saved(sent)).body.need).toBe(need);
      expect(stored().pendingApply).toBe(true);
      expectEnded('bad', `${told}: config files (${NEW} no longer decrypt).`);
      expect((await saved({})).body.need).toBe('start');
      expect(await restart()).toMatchObject({ notApplied: [expect.stringContaining(NEW)] });
      expect(stored().pendingApply).toBe(true);
    }, LONG);

    it('a stopped bot: no mark, and the outcome and the check say the same of its next start', async () => {
      await running({ files: both });
      await stop();
      lose();
      const sent = await change();
      expect((await request('POST', `${SAVE}/check`, JSON.stringify(sent))).body.text).toBe(`B1 does not run. It uses the changes from its next start. ${LOST}`);
      expect((await saved(sent)).body.need).toBe('none');
      expect(stored().pendingApply).toBeUndefined();
      expectEnded('good', `${SAVED} ${LOST} B1 uses any other change from its next start.`);
    }, LONG);

    it('a change that the bot has no use for stays one without a restart', async () => {
      await running({ files: both });
      lose();
      expect((await saved({ devSite: 'none' })).body.need).toBe('none');
      expect(stored().pendingApply).toBeUndefined();
      expectEnded('good', NEEDS_NONE);
    }, LONG);
  });

  it('a setting that no longer decrypts keeps its ciphertext, and its copy on the record', async () => {
    await written();
    const raw = rawEnv();
    raw.encrypted.DISCORD_TOKEN = UNREADABLE;
    raw.encrypted.COLOUR = UNREADABLE;
    delete raw.vars.COLOUR;
    fs.writeFileSync(envFile, JSON.stringify(raw));
    expect(envManager.getEnvVarsWithStatus('b1').undecryptable.sort()).toEqual(['COLOUR', 'DISCORD_TOKEN']);
    await saved({ settings: { LOG_LEVEL: 'debug' } });
    expect(rawEnv()).toMatchObject({ vars: { LOG_LEVEL: 'debug' }, encrypted: { DISCORD_TOKEN: UNREADABLE, COLOUR: UNREADABLE } });
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug', COLOUR: 'red' });
  }, LONG);

  it('the settings that an open migration holds are left as they are, on the record too', async () => {
    await written();
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres' });
    patchRecord({ migrate: { to: 'postgres', from: 'file', destination: null, companion: false, jobId: 'j1', jobIds: ['j1'], posted: false, started: 0, kept: 0, phase: 'waiting', loginOpened: false, sharers: [], sharersStopped: [], openedAt: '2026-12-22T00:00:00.000Z' } });
    expect(stored().envVars.DATA_BACKEND).toBe('file');
    await saved({ settings: { LOG_LEVEL: 'debug', DATA_BACKEND: 'postgres' } });
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', DATA_BACKEND: 'postgres' });
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'debug', DATA_BACKEND: 'file' });
  }, LONG);
});

describe('M10-14 38: a change between the reads and the store', () => {
  /** Runs the request and calls `meanwhile` inside the last docker call before its first store. */
  async function between(setup: Setup, changes: () => Promise<Record<string, unknown>>, meanwhile: () => void): Promise<Reply> {
    let asked = 0;
    const count = (at?: number) => { asked = 0; fake.extra = (cmd) => { if (cmd === 'docker' && ++asked === at) { fake.extra = null; meanwhile(); } return undefined; }; };
    await running(setup);
    const first = await changes();
    count();
    let calls = 0;
    h.onRename = target => { if (target === filesFile) calls ||= asked; };
    await saved(first);
    lift();
    fake.extra = null;
    expect(calls).toBeGreaterThan(0);

    reset();
    fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
    await running(setup);
    const second = await changes();
    count(calls);
    const r = await send(second);
    expect(fake.extra, 'the change came before the store').toBeNull();
    return r;
  }
  const both = async () => ({ settings: { LOG_LEVEL: 'debug' }, files: [{ path: P, body: BODY, was: await was() }] });
  const theirs = () => configFileManager.setConfigFiles('b1', [{ path: P, body: 'theirs' }]);
  const kinds: Array<[string, Setup]> = [['a bot that reports', {}], ['a bot from a ready image, which never reports', { image: true }]];

  it.each(kinds)('the file, on %s: 409, theirs stands and nothing of the request is stored', async (_what, setup) => {
    const r = await between(setup, both, theirs);
    expect([r.status, r.body.error]).toEqual([409, `The settings file ${P} was changed elsewhere since you opened it. Nothing was saved.`]);
    expect(bodies()).toEqual({ [P]: 'theirs' });
    expect(envVars().LOG_LEVEL).toBe('info');
    expect(stored().envVars.LOG_LEVEL).toBe('info');
    expect(stored()).not.toHaveProperty('chain');
    if (stored().lastWork.kind === 'changes') expect(stored().lastWork).toMatchObject({ outcome: 'bad', text: r.body.error });
  }, LONG);

  it.each(kinds)('another setting, on %s: both stand in both stores', async (_what, setup) => {
    const r = await between(setup, both, () => {
      envManager.setEnvVars('b1', { COLOUR: 'blue' });
      patchRecord({ envVars: { ...stored().envVars, COLOUR: 'blue' } });
    });
    expect(r.status).toBe(200);
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', COLOUR: 'blue' });
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'debug', COLOUR: 'blue' });
  }, LONG);

  it('a question that is due only now: 409 with it, nothing is stored, and the work that had begun ends bad with its text', async () => {
    const text = "The manager can't confirm that B1 saved the changes it holds. Restarting it now loses any it still holds. Go on?";
    const maintenance = { state: 'maintenance', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', held: { state: 'unknown' } };
    await running({ image: true });
    const changes = await both();
    const before = storesNow();
    fake.extra = (cmd) => {
      if (cmd === 'docker' && stored().chain) {
        fake.extra = null;
        patchRecord({ maintenance });
      }
      return undefined;
    };
    const r = await request('POST', SAVE, JSON.stringify(changes));
    await idle();
    expect(fake.extra, 'the question came after the chain and before the store').toBeNull();
    expect([r.status, r.body]).toEqual([409, { success: false, asks: [{ kind: 'unsaved', text }], error: `${text} Nothing was saved.` }]);
    expect(storesNow()).toEqual({ ...before, record: { ...before.record, maintenance } });
    expectEnded('bad', `${text} Nothing was saved.`);
  }, LONG);

  it('two requests at the same moment: one is stored, the other is refused, and the stores have the changes of the first alone', async () => {
    await running();
    const hash = await was();
    const sent = [
      { settings: { LOG_LEVEL: 'debug', API_KEY: TYPED }, files: [{ path: P, body: BODY, was: hash }] },
      { settings: { COLOUR: 'blue', OTHER_KEY: 'x' }, files: [{ path: P, body: 'theirs', was: hash }] },
    ];
    // Docker answers neither before both have asked.
    const ask = containerManager.dockerFactsOf;
    let both: () => void;
    const asked = new Promise<void>((resolve) => { both = resolve; });
    let count = 0;
    vi.spyOn(containerManager, 'dockerFactsOf').mockImplementation(async (bot) => {
      if (++count === 2) both();
      await asked;
      return ask(bot);
    });
    const replies = await Promise.all(sent.map(changes => request('POST', SAVE, JSON.stringify(changes))));
    await idle();
    expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
    const first = replies.findIndex(r => r.status === 200);
    expect(replies[1 - first].body).toEqual({ success: false, error: 'B1 is being worked on (use of the saved changes). Nothing was saved.' });
    const kept = { DATA_BACKEND: 'file', LOG_LEVEL: 'info', COLOUR: 'red', DISCORD_TOKEN: KEPT, OLD_SECRET: `${KEPT}.old` };
    expect(envVars()).toEqual({ ...kept, ...sent[first].settings });
    expect(bodies()).toEqual({ [P]: sent[first].files[0].body });
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'info', COLOUR: 'red', ...(first === 0 ? { LOG_LEVEL: 'debug' } : sent[1].settings) });
    expect(stored().lastWork.id).toBe(replies[first].body.opId);
  }, LONG);

  it('the env store no longer reads: refused, its bytes stay and the settings file is not stored', async () => {
    const r = await between({}, both, () => fs.writeFileSync(envFile, '{'));
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Nothing was saved\.$/);
    expect(textOf(envFile)).toBe('{');
    expect(bodies()).toEqual({ [P]: OLD_BODY });
    expect(stored().envVars.LOG_LEVEL).toBe('info');
  }, LONG);
});

describe('M10-14: a store that does not read', () => {
  it.each([['the env store', envFile, 409], ['the store of the settings files', filesFile, 409], ['the registry', registryFile, 503]])('%s: nothing is stored in the others, and its bytes stay', async (_what, file, status) => {
    await running();
    const changes = { settings: { LOG_LEVEL: 'debug' }, files: [{ path: P, body: BODY, was: await was() }], webAuth: 'public' };
    fs.writeFileSync(file, '{');
    const all = () => [envFile, filesFile, registryFile, deployedCompose()].map(textOf);
    const before = all();
    await refused(status, changes);
    expect(all()).toEqual(before);
  }, LONG);

  it('the store of the settings files, beside a setting alone: the setting is stored and the damaged file is not touched', async () => {
    await running();
    fs.writeFileSync(filesFile, '{');
    const r = await saved({ settings: { LOG_LEVEL: 'debug' } });
    expect(names(r.body.saved)).toEqual({ ...NONE, settings: ['LOG_LEVEL'] });
    expect(textOf(filesFile)).toBe('{');
    expect(envVars().LOG_LEVEL).toBe('debug');
    expect(stored().envVars.LOG_LEVEL).toBe('debug');
  }, LONG);
});

describe('M10-14 39: a write that is refused', () => {
  const changes = async () => ({ settings: { LOG_LEVEL: 'debug', API_KEY: TYPED }, files: [{ path: P, body: BODY, was: await was() }], webAuth: 'public', source: 'src2' });

  it('the chain: nothing changed on the disk, and there is no work', async () => {
    await running();
    const request = await changes();
    const before = onDisk();
    const told = refuse({ registry: b1 => !!b1.chain });
    const r = await refused(500, request);
    expect(told.hits).toEqual(['instances.json']);
    expect(r.body.error).toBe(NOTHING(NO_ROOM));
    expect(r.body).not.toHaveProperty('opId');
    expect(onDisk()).toEqual(before);
  }, LONG);

  it.each<[string, Parameters<typeof refuse>[0], string, string]>([
    ['the settings files', { files: [1] }, 'configFiles.json', ''],
    ['the settings', { env: [1] }, 'storage.json', '; put back as before: the store of its settings files'],
    ['the record', { registry: theStore }, 'instances.json', '; put back as before: its env store and the store of its settings files'],
  ])('%s: every store has its bytes from before, the work ends bad with the same text, and the log says what was put back', async (_what, which, file, back) => {
    await running();
    const request = await changes();
    const before = { ...storesNow(), ...composesNow() };
    const told = refuse(which);
    const r = await refused(500, request);
    expect(told.hits).toEqual([file]);
    const wrote = ['configFiles.json', 'storage.json'].slice(0, ['configFiles.json', 'storage.json', 'instances.json'].indexOf(file));
    expect(landedNames(), 'written in order, and put back in reverse').toEqual(['instances.json', ...wrote, ...[...wrote].reverse(), 'instances.json']);
    expect(r.body.error).toBe(NOTHING(NO_ROOM));
    expect(printed.filter(l => l.startsWith('[Error] b1: a save was refused'))).toEqual([`[Error] b1: a save was refused: ${NO_ROOM}${back}`]);
    expect({ ...storesNow(), ...composesNow() }).toEqual(before);
    expect(names(r.body.saved)).toEqual(NONE);
    expectEnded('bad', NOTHING(NO_ROOM));
    expectNoTmp();
    lift();
    await saved(request);
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: TYPED });
    expect(bodies()).toEqual({ [P]: BODY });
    expect(stored()).toMatchObject({ webAuth: 'public', sourceId: 'src2', envVars: { LOG_LEVEL: 'debug' } });
  }, LONG);

  it.each<[string, Parameters<typeof refuse>[0]]>([['the settings', { env: [1] }], ['the record', { registry: theStore }]])('%s, on a bot that had no settings file: it has no store of them again', async (_what, which) => {
    await running({ files: null });
    expect(fs.existsSync(filesFile)).toBe(false);
    const before = storesNow();
    refuse(which);
    const r = await refused(500, { settings: { LOG_LEVEL: 'debug' }, files: [{ path: NEW, body: BODY, was: null }] });
    expect(r.body.error).toBe(NOTHING(NO_ROOM));
    expect(fs.existsSync(filesFile)).toBe(false);
    expect(storesNow()).toEqual(before);
    expectNoTmp();
  }, LONG);
});

describe('M10-14 40: the put-back is refused too', () => {
  const partly = (saved: string, not: string) => `Only a part of your changes is saved. Saved: ${saved}. Not saved: ${not}.`;

  it('of the settings files: they are saved, the settings are not, and the answer and the outcome say so', async () => {
    await running();
    const request = { settings: { LOG_LEVEL: 'debug' }, files: [{ path: P, body: BODY, was: await was() }] };
    const before = storesNow();
    const told = refuse({ registry: theStore, files: [2] });
    const r = await refused(500, request);
    expect(told.hits).toEqual(['instances.json', 'configFiles.json']);
    expect(bodies()).toEqual({ [P]: BODY });
    expect({ ...storesNow(), files: before.files }).toEqual(before);
    expect(names(r.body.saved)).toEqual({ ...NONE, files: [P] });
    expect(names(r.body.notSaved)).toEqual({ ...NONE, settings: ['LOG_LEVEL'] });
    expect(r.body.error).toBe(`${partly(P, 'LOG_LEVEL')} The reason: ${NO_ROOM}. Save again.`);
    expectEnded('bad', r.body.error);
  }, LONG);

  it('of the settings: a secret is saved, a plain one is not, since the bot gets the copy of the record; the settings files are put back all the same', async () => {
    await running();
    const request = { settings: { LOG_LEVEL: 'debug', API_KEY: TYPED }, removed: ['COLOUR', 'OLD_SECRET'], files: [{ path: P, body: BODY, was: await was() }], webAuth: 'public' };
    const before = storesNow();
    const told = refuse({ registry: theStore, env: [2] });
    const r = await refused(500, request);
    expect(told.hits).toEqual(['instances.json', 'storage.json']);
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: TYPED });
    expect(envVars()).not.toHaveProperty('OLD_SECRET');
    expect({ ...storesNow(), env: before.env }).toEqual(before);
    expect(names(r.body.saved)).toEqual({ ...NONE, settings: ['API_KEY'], removed: ['OLD_SECRET'] });
    expect(names(r.body.notSaved)).toEqual({ settings: ['LOG_LEVEL'], removed: ['COLOUR'], files: [P], others: ['webAuth'] });
    expect(r.body.error).toMatch(/^Only a part of your changes is saved\. Saved: .*API_KEY.*\. Not saved: .*LOG_LEVEL.* Save again\.$/);
    expect(r.body.error).toContain(NO_ROOM);
    expectEnded('bad', r.body.error);
  }, LONG);

  it('of the settings, one of each kind: the text names each on its side', async () => {
    await running();
    refuse({ registry: theStore, env: [2] });
    const r = await refused(500, { settings: { LOG_LEVEL: 'debug', API_KEY: TYPED } });
    expect(r.body.error.startsWith(partly('API_KEY', 'LOG_LEVEL')), r.body.error).toBe(true);
    expect(r.body.error).toMatch(/ Save again\.$/);
  }, LONG);

  it('of both: what each store has decides both lists', async () => {
    await running();
    const request = { settings: { LOG_LEVEL: 'debug', API_KEY: TYPED }, files: [{ path: P, body: BODY, was: await was() }], webAuth: 'public' };
    const told = refuse({ registry: theStore, env: [2], files: [2] });
    const r = await refused(500, request);
    expect(told.hits).toEqual(['instances.json', 'storage.json', 'configFiles.json']);
    expect(names(r.body.saved)).toEqual({ ...NONE, settings: ['API_KEY'], files: [P] });
    expect(names(r.body.notSaved)).toEqual({ ...NONE, settings: ['LOG_LEVEL'], others: ['webAuth'] });
    expect(bodies()).toEqual({ [P]: BODY });
    expect(stored()).not.toHaveProperty('webAuth');
    lift();
    await saved({ ...request, files: [{ ...request.files[0], was: await was() }] });
    expect(stored()).toMatchObject({ webAuth: 'public', envVars: { LOG_LEVEL: 'debug' } });
    await expectUsed();
  }, LONG);
});

describe('M10-14: what the log and the disk have after a refused save', () => {
  const FAULT = `EIO: the disk broke at ${TYPED} and ${IN_FILE}`;
  const CLEAN = 'EIO: the disk broke at *** and ***';

  it.each<[string, Parameters<typeof refuse>[0], string]>([
    ['the settings files', { registry: theStore, files: [2] }, 'the store of its settings files'],
    ['the settings', { registry: theStore, env: [2] }, 'its env store'],
  ])('the put-back of %s is refused: one line names the store in plain words, without a value of the request', async (_what, which, store) => {
    await running();
    const changes = { settings: { LOG_LEVEL: 'debug', API_KEY: TYPED, OTHER_SECRET: IN_FILE }, files: [{ path: P, body: BODY, was: await was() }] };
    refuse(which, FAULT);
    await refused(500, changes);
    expect(printed.filter(l => l.includes('could not be put back after a refused save'))).toEqual([`[Error] b1: ${store} could not be put back after a refused save: ${CLEAN}`]);
  }, LONG);

  it('the save throws in the middle of its store: the answer and the outcome say that it is not known what is saved, and the log has the line', async () => {
    await running();
    vi.spyOn(containerManager, 'storeChanges').mockImplementationOnce((botId, chainId, step, parts) => {
      configFileManager.mergeConfigFiles(botId, parts.files!.changed, parts.files!.removed);
      throw new Error(FAULT);
    });
    const changes = { settings: { LOG_LEVEL: 'debug', API_KEY: TYPED, OTHER_SECRET: IN_FILE }, files: [{ path: P, body: BODY, was: await was() }] };
    const r = await refused(500, changes);
    expect(r.body).toEqual({ success: false, error: `Can't confirm which of your changes are saved: ${CLEAN}.` });
    expectEnded('bad', `Can't confirm which of your last changes to B1 are saved: ${CLEAN}. Open its settings and save again what is missing.`);
    expect(printed.filter(l => l.includes('the save of its changes stopped'))).toEqual([`[Error] b1: the save of its changes stopped: ${CLEAN}`]);
    expect([bodies()[P], envVars().LOG_LEVEL]).toEqual([BODY, 'info']);
    await saved(changes);
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: TYPED });
  }, LONG);

  it('the file with the secrets has mode 600, after a save and after a refused one that was put back', async () => {
    await running();
    const writes = vi.spyOn(storeFile, 'writeFileAtomic');
    const expectPrivate = (times: number) => {
      expect(writes.mock.calls.filter(([to]) => to === envFile).map(([, , mode]) => mode)).toEqual(Array(times).fill(0o600));
      // Windows keeps no such mode.
      if (process.platform !== 'win32') expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
    };
    await saved({ settings: { API_KEY: TYPED } });
    expectPrivate(1);
    await online();
    const before = storesNow();
    refuse({ registry: theStore });
    await refused(500, { settings: { API_KEY: IN_FILE } });
    expect(storesNow()).toEqual(before);
    expectPrivate(3);
  }, LONG);
});

describe('M10-14: the older routes and a mark that is kept in memory', () => {
  it.each<[string, () => Promise<Reply>]>([
    ['PUT /:id/env', () => request('PUT', '/api/bots/b1/env', JSON.stringify({ vars: { COLOUR: 'blue' } }))],
    ['DELETE /:id/env/:key', () => request('DELETE', '/api/bots/b1/env/COLOUR')],
  ])('%s, while the disk refuses the mark: the answer has notApplied', async (_what, change) => {
    await running();
    refuse({ registry: theStore, env: [2] });
    await refused(500, { settings: { API_KEY: TYPED } });
    refuse({ registry: b1 => b1.pendingApply === true });
    const r = await change();
    lift();
    expect(stored()).not.toHaveProperty('pendingApply');
    expect(r).toMatchObject({ status: 200, body: { success: true, notApplied: true, warning: expect.stringContaining(NO_ROOM) } });
  }, LONG);
});

describe('M10-14 41 and 42: a removed setting and the deployed compose file', () => {
  const CHANGED = /^Nothing was saved: (?:\S*[\\/])?docker-compose\.yml could not be changed\.$/;

  it.each(['docker', 'casaos'] as const)('a compose file that cannot be written: the settings are still stored, and nothing beside them is (%s)', async (mode) => {
    h.mode = mode;
    await running();
    const before = storesNow();
    const request = { removed: ['COLOUR', 'OLD_SECRET'], settings: { LOG_LEVEL: 'debug' }, files: [{ path: P, body: BODY, was: await was() }] };
    const told = refuse({ compose: deployedCompose() });
    const r = await refused(500, request);
    expect(told.hits).toEqual(['docker-compose.yml']);
    expect(r.body.error).toMatch(CHANGED);
    expect(storesNow()).toEqual(before);
    expectEnded('bad', r.body.error);
    lift();
    await restart();
    expect(environment()).toMatchObject({ COLOUR: 'red', OLD_SECRET: `${KEPT}.old`, LOG_LEVEL: 'info' });
  }, LONG);

  it('a later store is refused: the settings are still stored, and the next start writes them into the file again', async () => {
    await running();
    const before = storesNow();
    refuse({ env: [1] });
    const r = await refused(500, { removed: ['COLOUR'] });
    expect(r.body.error).toBe(NOTHING(NO_ROOM));
    expect(storesNow()).toEqual(before);
    lift();
    expect(await restart()).not.toHaveProperty('notApplied');
    expect(environment().COLOUR).toBe('red');
  }, LONG);

  it('a compose file that does not parse: its name is told, and no part of it is answered or logged', async () => {
    await running();
    const before = storesNow();
    const text = `${textOf(deployedCompose())}x-note: *${TYPED}\n`;
    fs.writeFileSync(deployedCompose(), text);
    printed = [];
    const r = await refused(500, { removed: ['COLOUR'] });
    expect(r.body.error).toMatch(CHANGED);
    expect(storesNow()).toEqual(before);
    expect(textOf(deployedCompose())).toBe(text);
    expect(printed.some(l => l.includes('docker-compose.yml') && l.includes('could not be changed'))).toBe(true);
    expect(r.text + printed.join('\n') + textOf(registryFile)).not.toContain(TYPED);
  }, LONG);

  it.each(['docker', 'casaos'] as const)('a secret and a plain one: gone from both stores and from each compose file, in one write each (%s)', async (mode) => {
    h.mode = mode;
    await running();
    const composes = [...new Set([botCompose(), deployedCompose()])].filter(f => fs.existsSync(f));
    const has = (file: string) => ['COLOUR', 'OLD_SECRET'].filter(k => fs.readFileSync(file, 'utf-8').includes(`${k}:`));
    expect(has(deployedCompose())).toEqual(['COLOUR', 'OLD_SECRET']);
    const holding = composes.filter(f => has(f).length > 0);
    const r = await saved({ removed: ['COLOUR', 'OLD_SECRET'] });
    for (const file of composes) expect(has(file)).toEqual([]);
    for (const file of holding) expect(h.landed.slice(0, r.landed).filter(l => path.resolve(l.path) === path.resolve(file)), 'up to the answer').toHaveLength(1);
    expect(h.landed.filter(l => l.path === envFile)).toHaveLength(1);
    expect(h.landed.filter(l => l.path === filesFile)).toHaveLength(0);
    expect(rawEnv().vars).not.toHaveProperty('COLOUR');
    expect(rawEnv().encrypted).not.toHaveProperty('OLD_SECRET');
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'info' });
    await restart();
    expect(environment()).not.toHaveProperty('COLOUR');
    expect(environment()).not.toHaveProperty('OLD_SECRET');
  }, LONG);
});

describe('M10-14 43: nothing changes', () => {
  it.each<[string, Record<string, unknown>]>([['the stored value', { settings: { LOG_LEVEL: 'info' } }], ['an empty request', {}], ['a removed setting that is not stored', { removed: ['NOT_THERE'] }]])('%s: no work, no write, and the last outcome stands', async (_what, changes) => {
    await running();
    const before = onDisk();
    const r = await saved(changes);
    expect(r.body.need).toBe('none');
    expect(r.body).not.toHaveProperty('opId');
    expect(h.landed).toEqual([]);
    expect(onDisk()).toEqual(before);
  }, LONG);

  it('an empty request while a saved change waits: a work of its own, the stores stay as they are, and the change is used', async () => {
    await running();
    fake.upFail = /./;
    await saved({ settings: { LOG_LEVEL: 'debug' } });
    fake.upFail = null;
    expect(stored().pendingApply).toBe(true);
    const settings = () => ({ env: textOf(envFile), files: textOf(filesFile), record: stored().envVars });
    const before = settings();
    const first = stored().lastWork.id;
    const r = await saved({});
    expect(r.body).toMatchObject({ need: 'start', opId: expect.any(String) });
    expect(stored().lastWork.id).toBe(r.body.opId);
    expect(r.body.opId).not.toBe(first);
    expect(settings()).toEqual(before);
    await expectUsed();
  }, LONG);
});

describe('M10-14 44: no typed or stored secret leaves the stores', () => {
  /** Every refused save of the registry logs the disk's own error in this line; a real one has no value in it. */
  const SAVE_FAILED = '[ContainerManager] Failed to save registry:';
  const pieces = (text: string) => [TYPED, IN_FILE, KEPT].flatMap(secret => Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).filter(piece => text.includes(piece)));

  it.each<[string, Parameters<typeof refuse>[0] | null]>([
    ['a good save', null], ['the chain refused', { registry: b1 => !!b1.chain }], ['the settings files refused', { files: [1] }], ['the settings refused', { env: [1] }],
    ['the record refused', { registry: theStore }], ['the record and the put-back of the settings files refused', { registry: theStore, files: [2] }],
  ])('%s, with all three in the error of the disk', async (_what, which) => {
    await running();
    patchRecord({ displayName: 'Community Bot' });
    const changes = { settings: { LOG_LEVEL: 'Community', DISCORD_TOKEN: TYPED }, files: [{ path: P, body: BODY, was: await was() }] };
    printed = [];
    if (which) refuse(which, `EIO: the disk broke at ${TYPED} and ${BODY} and ${KEPT}`);
    const r = await send(changes);
    lift();
    expect(r.status).toBe(which ? 500 : 200);
    const served = (await request('GET', '/api/bots')).body.bots.find((b: any) => b.id === 'b1');
    expect(served).toBeDefined();
    const work = Object.entries(onDisk()).filter(([file]) => file.startsWith('work-logs') || file === 'active-ops.json' || file === 'instances.json').map(([, text]) => Buffer.from(text, 'base64').toString());
    // The files that the start writes for the bot hold its values and its settings files.
    const through = h.landed.filter(l => l.name !== 'docker-compose.yml' && l.name !== '.env' && !l.path.includes('.smdb-config')).map(l => l.text);
    const lines = JSON.stringify([containerManager.getBotLogCollector('b1').getLogs(), containerManager.getBotLogCollector('b1').getSteps()]);
    for (const [where, text] of Object.entries({ answer: r.text, log: printed.filter(l => !l.startsWith(SAVE_FAILED)).join('\n'), disk: work.join('\n'), writes: through.join('\n'), served: JSON.stringify(served), lines })) expect(pieces(text), where).toEqual([]);
    if (which) expect(r.body.error).toContain('EIO: the disk broke at *** and *** and ***');
    if (!which) await expectUsed('Community Bot');
  }, LONG);
});

describe('M10-14 45: the client is cut off', () => {
  it('as the store begins: all is stored, and the work has its outcome', async () => {
    await running();
    const body = JSON.stringify({ settings: { LOG_LEVEL: 'debug', API_KEY: TYPED }, files: [{ path: P, body: BODY, was: await was() }], webAuth: 'public', accept: ['version'] });
    let answered = false;
    const cut = await new Promise<boolean>((resolve) => {
      const req = open('POST', SAVE, body);
      req.on('error', () => {});
      req.on('response', (res) => { answered = true; res.resume(); resolve(false); });
      h.onRename = () => { lift(); req.destroy(); resolve(true); };
      req.end(body);
    });
    expect(cut, 'the save began a write').toBe(true);
    await vi.waitFor(() => expect(stored().lastWork.kind).toBe('changes'), { timeout: 30_000, interval: 5 });
    await idle();
    expect(answered).toBe(false);
    expect(envVars()).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: TYPED });
    expect(bodies()).toEqual({ [P]: BODY });
    expect(stored()).toMatchObject({ webAuth: 'public', envVars: { LOG_LEVEL: 'debug' } });
    await expectUsed();
  }, LONG);
});

describe('M10-14 70: the save of the end is refused', () => {
  it('the changes are stored; the next save opens, and its first write stores the outcome that was held', async () => {
    await running();
    const earlier = stored().lastWork.id;
    const told = refuse({ registry: b1 => b1.lastWork.id !== earlier });
    const first = await saved({ settings: { LOG_LEVEL: 'debug' }, request: 'window-one' });
    expect(told.hits).toEqual(['instances.json']);
    expect(stored()).toMatchObject({ envVars: { LOG_LEVEL: 'debug' }, lastWork: { id: earlier }, chain: { id: first.body.opId, step: 'start', request: 'window-one' } });
    lift();

    const second = await saved({ settings: { COLOUR: 'blue' }, request: 'window-two' });
    const [opened] = recordsLanded();
    expect(opened.chain).toMatchObject({ id: second.body.opId, step: 'save', request: 'window-two' });
    expect(opened.lastWork).toMatchObject({ id: first.body.opId, kind: 'changes', waits: true, text: `Your changes are saved and B1 was restarted with them. ${WAITS}`, request: 'window-one' });
    expect(stored().lastWork).toMatchObject({ id: second.body.opId, request: 'window-two' });
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'debug', COLOUR: 'blue' });
    await expectUsed();
  }, LONG);

  it('a save without a mark of its request leaves no such field on the chain or on the outcome', async () => {
    await running();
    await saved({ settings: { LOG_LEVEL: 'debug' } });
    for (const record of recordsLanded()) for (const part of [record.chain, record.lastWork]) expect(part ?? {}).not.toHaveProperty('request');
  }, LONG);
});

describe('M10-14 77: settings whose two copies differ', () => {
  const change = { settings: { LOG_LEVEL: 'debug' } };
  /** The registry and the put-back of the env store refused. */
  async function apart(setup: Setup = {}): Promise<void> {
    await running(setup);
    refuse({ registry: theStore, env: [2] });
    await refused(500, change);
    lift();
    expect(envVars().LOG_LEVEL).toBe('debug');
    expect(stored().envVars.LOG_LEVEL).toBe('info');
  }

  it.each<[string, Record<string, unknown>]>([['the same request again', change], ['an empty request', {}]])('%s stores it in both, no mark is left, and a Restart by hand has nothing left out', async (_what, changes) => {
    await apart();
    const r = await saved(changes);
    expect(r.body.need).toBe('start');
    expect(envVars().LOG_LEVEL).toBe('debug');
    expect(stored().envVars).toMatchObject({ LOG_LEVEL: 'debug' });
    expect(stored().pendingApply).toBeUndefined();
    expect(containerManager.settingsApart('b1')).toEqual([]);
    expect(await restart()).not.toHaveProperty('notApplied');
    expect(environment().LOG_LEVEL).toBe('debug');
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('a Restart in its place names it, and the mark stays', async () => {
    await apart();
    expect(await restart()).toMatchObject({ notApplied: ['LOG_LEVEL, saved only in part (save them again)'] });
    expect(environment().LOG_LEVEL).toBe('info');
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('a save of something else brings each kind in line with the env store: another value, one it has alone, one the record has alone', async () => {
    await running();
    envManager.setEnvVars('b1', { LOG_LEVEL: 'debug', PREFIX: '!' });
    envManager.deleteEnvVar('b1', 'COLOUR');
    expect(environment()).toMatchObject({ COLOUR: 'red' });
    await saved({ settings: { MOOD: 'calm' } });
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug', PREFIX: '!', MOOD: 'calm' });
    expect(envVars()).not.toHaveProperty('COLOUR');
    expect(environment()).not.toHaveProperty('COLOUR');
    await restart();
    expect(environment()).toMatchObject({ LOG_LEVEL: 'debug', PREFIX: '!', MOOD: 'calm' });
    expect(environment()).not.toHaveProperty('COLOUR');
  }, LONG);

  it('the mode key that only the env store has, on a bot whose copy was adopted: it stays out of the record', async () => {
    await running({ database: true, files: null });
    patchRecord({ envVars: { LOG_LEVEL: 'info', COLOUR: 'red' } });
    expect(envVars().DATA_BACKEND).toBe('postgres');
    for (const changes of [change, {}]) {
      await saved(changes);
      expect(stored().envVars).toEqual({ LOG_LEVEL: 'debug', COLOUR: 'red' });
      expect(envVars().DATA_BACKEND).toBe('postgres');
    }
  }, LONG);

  it('that mode key with another value, the registry and the put-back refused: it is not told as saved, a start names it, and the same request again writes the record', async () => {
    await running({ database: true, files: null });
    expect(stored().envVars).not.toHaveProperty('DATA_BACKEND');
    const request = { settings: { DATA_BACKEND: 'file' } };
    refuse({ registry: theStore, env: [2] });
    const r = await refused(500, request);
    lift();
    expect([envVars().DATA_BACKEND, stored().envVars.DATA_BACKEND]).toEqual(['file', undefined]);
    expect(names(r.body.saved)).toEqual(NONE);
    expect(names(r.body.notSaved)).toEqual({ ...NONE, settings: ['DATA_BACKEND'] });
    expect(containerManager.settingsApart('b1')).toEqual(['DATA_BACKEND']);
    await saved(request);
    expect(stored().envVars.DATA_BACKEND).toBe('file');
    expect(containerManager.settingsApart('b1')).toEqual([]);
  }, LONG);
});

describe("M10-14 79: the hash of the repository's own text", () => {
  const T = '/app/config/app.yml';
  const hash = configFileManager.textHash;
  const template = (repo: string, text: string) => {
    fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'config', 'app.example.yml'), text);
  };
  const COMPOSE = `services:\n  app:\n    build: .\n    volumes:\n      - /etc/shared/app.yml:${T}:ro\n`;
  beforeEach(() => {
    repoFile('docker-compose.yml', COMPOSE);
    template(h.repo, 'token: x\n');
  });
  const hashes = () => configFileManager.getConfigFiles('b1').map(f => [f.path, f.defaultHash]);

  it('a file at a path that the compose binds from outside, stored for the first time with only Writable changed: the hash is filled, and the next build leaves the bind', async () => {
    await running({ files: null });
    await saved({ files: [{ path: T, body: 'token: x\n', readOnly: false, was: null }] });
    expect(hashes()).toEqual([[T, hash('token: x\n')]]);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`/etc/shared/app.yml:${T}`]);
  }, LONG);

  it('a file that is not stored, sent without a body: refused, and nothing is stored', async () => {
    await running({ files: null });
    const before = onDisk();
    const r = await refused(400, { settings: { LOG_LEVEL: 'debug' }, files: [{ path: T, readOnly: false, was: null }] });
    expect(r.body.error).toBe(`The settings file ${T} is not stored yet, so it needs a text. Nothing was saved.`);
    expect(onDisk()).toEqual(before);
  }, LONG);

  it('a stored file without a hash gets one; a stored hash stays, also when the repository has another text now', async () => {
    await written({ files: [{ path: T, body: 'mine' }] });
    await saved({ files: [{ path: T, body: 'mine too', was: await was(T) }] });
    expect(hashes()).toEqual([[T, hash('token: x\n')]]);
    template(h.repo, 'token: y\n');
    await saved({ files: [{ path: T, body: 'mine again', was: await was(T) }] });
    expect(hashes()).toEqual([[T, hash('token: x\n')]]);
  }, LONG);

  it('with another source in the same request: the text of the new one counts', async () => {
    const repo = path.join(h.dir, 'repo2');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'docker-compose.yml'), COMPOSE);
    fs.writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:24\n');
    template(repo, 'token: fork\n');
    h.sources.src2.repo = repo;
    await written({ files: null });
    await saved({ source: 'src2', files: [{ path: T, body: 'token: fork\n', was: null }] });
    expect(hashes()).toEqual([[T, hash('token: fork\n')]]);
  }, LONG);
});

describe('M10-14 86: a large save', () => {
  it('settings files of 1.5 MB together are stored whole', async () => {
    await running({ files: null });
    const files = [NEW, '/app/two.json'].map((p, i) => ({ path: p, body: `${i}`.repeat(768 * 1024), was: null }));
    expect(Buffer.byteLength(JSON.stringify({ files }))).toBeGreaterThan(1.5 * 1024 * 1024);
    await saved({ files });
    expect(bodies()).toEqual(Object.fromEntries(files.map(f => [f.path, f.body])));
  }, LONG);
});

describe('M10-14 87: the text of a chain, and a step with another change in its save', () => {
  const KIND = 'test-refit';
  const X = '11111111-1111-4111-8111-111111111111';
  const rec = (): ChainRecord => ({ id: X, kind: KIND, step: 'one', startedAt: '2026-12-01T10:00:00.000Z', before: { state: 'running', ran: true } });
  const run = (fn: () => Promise<LaneResult>) => containerManager.runChain('b1', rec(), 'person', fn);
  const also = (inst: any) => { inst.webAuth = 'public'; };
  beforeEach(async () => {
    chainRules.set(KIND, { word: 'refit', text: (outcome, name, reason) => `The rule: ${name} ${outcome} ${reason ?? ''}`.trim(), resume: async () => ({ success: true }) });
    await written();
    expect(containerManager.openChainIf('b1', rec())).toBeNull();
    h.landed.length = 0;
  });
  afterEach(() => { chainRules.delete(KIND); });

  it.each<[string, LaneResult, string]>([
    ['good', { success: true, text: 'Its own text.' }, 'good'],
    ['bad', { success: false, error: 'why', text: 'Its own text.' }, 'bad'],
    ['unsure', { success: false, error: 'why', unsure: true, text: 'Its own text.' }, 'unsure'],
  ])('a result with a text of its own is told with it (%s)', async (_what, result, outcome) => {
    await run(async () => result);
    expect(stored().lastWork).toMatchObject({ id: X, outcome, text: 'Its own text.' });
  }, LONG);

  it('one that throws, and one without a text, are told by the rule', async () => {
    await expect(run(async () => { throw new Error('the disk is gone'); })).rejects.toThrow('the disk is gone');
    expect(stored().lastWork).toMatchObject({ outcome: 'bad', text: 'The rule: B1 bad the disk is gone' });
    expect(containerManager.openChainIf('b1', rec())).toBeNull();
    await run(async () => ({ success: true }));
    expect(stored().lastWork).toMatchObject({ outcome: 'good', text: 'The rule: B1 good' });
  }, LONG);

  it('a step saved with another change of the record: one save has both', async () => {
    containerManager.chainStep('b1', X, 'two', { commit: 'c0ffee' }, also);
    expect(landedNames()).toEqual(['instances.json']);
    expect(stored()).toMatchObject({ webAuth: 'public', chain: { ...rec(), step: 'two', commit: 'c0ffee' } });
    expect(containerManager.saveChainIf('b1', X, { step: 'three' }, (inst: any) => { inst.webAuth = 'managed'; })).toBeNull();
    expect(landedNames()).toEqual(['instances.json', 'instances.json']);
    expect(stored()).toMatchObject({ webAuth: 'managed', chain: { step: 'three' } });
  }, LONG);

  it('the registry refuses: an error, and neither change is stored', async () => {
    const before = textOf(registryFile);
    const told = refuse({ registry: () => true });
    expect(() => containerManager.chainStep('b1', X, 'two', undefined, also)).toThrow(NO_ROOM);
    expect(told.hits).toEqual(['instances.json']);
    expect(textOf(registryFile)).toBe(before);
    lift();
    expect(containerManager.getBot('b1')).not.toHaveProperty('webAuth');
    expect(containerManager.getBot('b1')!.chain).toEqual(rec());
  }, LONG);

  it('the record was closed: an error, and neither change is stored', async () => {
    await run(async () => ({ success: true }));
    const before = textOf(registryFile);
    expect(() => containerManager.chainStep('b1', X, 'two', undefined, also)).toThrow('the record was closed while this ran');
    expect(containerManager.saveChainIf('b1', X, { step: 'two' }, also)).toBe('the record was closed while this ran');
    expect(textOf(registryFile)).toBe(before);
  }, LONG);
});

describe('M10-14 33, 44, 45 and 77: the save uses what it stored', () => {
  const buildsFrom = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('build '));
  const inContainer = () => JSON.parse(app()!.def).environment as Record<string, string>;

  it.each<[string, Record<string, unknown>, string, number]>([
    ['a build', { settings: { LOG_LEVEL: 'debug' }, webAuth: 'public' }, 'build', 1], ['a start', { settings: { LOG_LEVEL: 'debug' } }, 'start', 0],
  ])('33. the answer goes out before the first docker call of the use (%s)', async (_what, changes, step, builds) => {
    await running();
    const from = fake.calls.length;
    let landedThen: number | null = null;
    landedAtAnswer = 0;
    fake.extra = (cmd) => {
      if (cmd === 'docker' && landedThen === null && stored().chain?.step === step) landedThen = landedAtAnswer;
      return undefined;
    };
    await saved(changes);
    fake.extra = null;
    expect(landedThen ?? 0, 'the use asked docker, and the answer had begun by then').toBeGreaterThan(0);
    expect(buildsFrom(from)).toHaveLength(builds);
    expect(inContainer().LOG_LEVEL).toBe('debug');
    await expectUsed();
  }, LONG);

  it.each([['works', false], ['fails', true]])('44. a build that prints the typed secret, the old one and a line of a typed file, and %s: none of them in a line, a step, the answer, the outcome or the file of the work', async (_what, fails) => {
    await running();
    patchRecord({ displayName: 'Community Bot' });
    const line = `the key of the file is ${IN_FILE}`;
    const said = `step 3 has ${TYPED}\nstep 4 has ${line}\nstep 5 has ${KEPT}\n#9 0.301 pin=48213377\nmode=x7a9\nstep 6 uses pin=48213377 and "mode=x7a9" now`;
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || args[0] !== 'build') return undefined;
      if (fails) return { code: 1, out: said, err: said };
      answer(args);
      return { code: 0, out: said, err: '' };
    };
    const changes = { settings: { LOG_LEVEL: 'Community', DISCORD_TOKEN: TYPED }, files: [{ path: P, body: `first\n${line}\n  pin=48213377\nmode=x7a9\nlast`, was: await was() }], webAuth: 'public' };
    printed = [];
    const r = await saved(changes);
    fake.extra = null;
    const collector = containerManager.getBotLogCollector('b1');
    const served = (await request('GET', '/api/bots')).body.bots.find((b: any) => b.id === 'b1');
    const work = Object.entries(onDisk()).filter(([file]) => file.startsWith('work-logs')).map(([, text]) => Buffer.from(text, 'base64').toString());
    const places = {
      lines: JSON.stringify(collector.getLogs()), 'the file of the work': work.join('\n'), steps: JSON.stringify(collector.getSteps()), answer: r.text, served: JSON.stringify(served),
      outcome: JSON.stringify(stored().lastWork), writes: h.landed.filter(l => [registryFile, noteFile].includes(l.path) || l.path.includes('work-logs')).map(l => l.text).join('\n'),
      'the console of the manager': printed.join('\n'),
    };
    for (const where of ['lines', 'the file of the work', 'the console of the manager'] as const) for (const shown of ['step 4 has ***', '#9 0.301 ***', 'step 6 uses *** and ']) expect(places[where], where).toContain(shown);
    const pieces = (text: string) => [TYPED, IN_FILE, KEPT, 'pin=48213377', 'mode=x7a9'].flatMap(secret => Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).filter(piece => text.includes(piece)));
    for (const [where, text] of Object.entries(places)) expect(pieces(text), where).toEqual([]);
    if (!fails) return expectUsed('Community Bot');
    expect(stored().lastWork.outcome).toBe('bad');
    expect(stored().lastWork.text).toMatch(/^Your changes are saved, but Community Bot still runs with the old ones\. The build failed: /);
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('44. a short line of a typed file: one with a digit or a sign is hidden in the middle of a line, but not inside a longer word or number; an ordinary word is hidden only at the end of a line', () => {
    const hidden = new HiddenValues();
    hidden.addTyped(['4821\npin=(4+x)\nstarted\n']);
    expect(['uses 4821 now', 'at 14821 and 48210', 'has pin=(4+x), then more', 'B1 was started with them', 'state: started'].map(line => hidden.clean(line)))
      .toEqual(['uses *** now', 'at 14821 and 48210', 'has ***, then more', 'B1 was started with them', 'state: ***']);
  });

  it('45. the client is cut off as the store begins: all is stored and used', async () => {
    await running();
    const from = fake.calls.length;
    const container = structuredClone(app()!);
    const body = JSON.stringify({ settings: { LOG_LEVEL: 'debug', API_KEY: TYPED }, files: [{ path: P, body: BODY, was: await was() }], webAuth: 'public', accept: ['version'] });
    let answered = false;
    await new Promise<void>((resolve) => {
      const req = open('POST', SAVE, body);
      req.on('error', () => {});
      req.on('response', (res) => { answered = true; res.resume(); resolve(); });
      h.onRename = () => { lift(); req.destroy(); resolve(); };
      req.end(body);
    });
    await vi.waitFor(() => expect(stored().lastWork.kind).toBe('changes'), { timeout: 30_000, interval: 5 });
    await idle();
    expect(answered).toBe(false);
    expect(buildsFrom(from)).toHaveLength(1);
    expect(app()!.created).toBeGreaterThan(container.created);
    expect(inContainer()).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: TYPED });
    expect(fs.readFileSync(bench.configHostFile(P), 'utf-8')).toBe(BODY);
    await expectUsed();
  }, LONG);

  it.each<[string, Record<string, unknown>]>([['the same request again', { settings: { LOG_LEVEL: 'debug' } }], ['an empty request', {}]])('77. a setting whose two copies differ after a refused save: %s puts it into the container by itself', async (_what, changes) => {
    await running();
    refuse({ registry: theStore, env: [2] });
    await refused(500, { settings: { LOG_LEVEL: 'debug' } });
    lift();
    expect([envVars().LOG_LEVEL, stored().envVars.LOG_LEVEL, inContainer().LOG_LEVEL]).toEqual(['debug', 'info', 'info']);
    const from = fake.calls.length;
    expect((await saved(changes)).body.need).toBe('start');
    expect(containerManager.settingsApart('b1')).toEqual([]);
    expect(buildsFrom(from)).toEqual([]);
    expect(inContainer().LOG_LEVEL).toBe('debug');
    await expectUsed();
  }, LONG);
});

describe('M10-14 3: the deployed compose file keeps the rest', () => {
  it('only the removed setting goes out of it', async () => {
    await running();
    const before = YAML.parse(textOf(deployedCompose())!);
    delete before.services.app.environment.COLOUR;
    await saved({ removed: ['COLOUR'] });
    expect(YAML.parse(textOf(deployedCompose())!)).toEqual(before);
  }, LONG);
});
