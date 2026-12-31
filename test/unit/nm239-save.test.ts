import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM239, point 2 of "Tests first": the names in `secrets` of POST /api/bots/:id/changes and of its check, and the places
// that decide by them (rows 5, 7 to 15, 17 and 24). Asked over the manager's local socket; the real app, stores and
// containerManager run over nm72-fake.ts, a refused write is a rename that the disk refuses, and a cut is nm86-cut.ts's.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm239-save-'));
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
import * as configFileManager from '../../src/config/configFileManager';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { createServers } from '../../src/webui/server';
import { SMDB } from './migrate-fake';
import { answer, fake } from './nm72-fake';
import { buildBench } from './nm86-bot';
import { cutBench } from './nm86-cut';

const bench = buildBench(h);
const { stored, services, botCompose, deployedCompose, repoFile, reset, writeBot, runningBot, online } = bench;
const cut = cutBench(h);

const LONG = 60_000;
/** A source whose app declares nothing. */
const OTHER = 'https://github.com/x/plain-bot';
const P = '/app/settings.json';
/** The value that a request sends, the one after it, a plain one that is stored, a secret one that is stored, and the token. */
const TYPED = 'q7Zk4Wx9Jv2Rb8Ty';
const SECOND = 'w5Tn8Qe3Ua6Yo1Hi';
const OLD = 'n4Vb7Kc2Sx9Pz5Lm';
const HELD = 'r4Gn7Bx2Cz9Lk5Wd';
const KEPT = 'm3Hd6Fs1Lc5Np0Gu';
/** The settings that the record of written() has. */
const PLAIN = { DATA_BACKEND: 'file', LOG_LEVEL: 'info', COLOUR: 'red' };
/** The setting that the manager hides by its name today, and the one that a person chooses. */
const KINDS: Array<[string, string]> = [['a secret by its name', 'API_KEY'], ['a chosen one', 'MY_VALUE']];
const listOf = (key: string) => (key === 'API_KEY' ? undefined : [key]);
const choice = (key: string) => (key === 'MY_VALUE' ? { secrets: [key] } : {});
const OLD_BODY = '{"key":"one"}';
const UNREADABLE = 'v2:00:00:00';

const NO_ROOM = 'ENOSPC: no space left on device, rename';
const NOTHING = (why: string) => `Nothing was saved: ${why}.`;
const SAVED = 'Your changes are saved.';
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const NEXT_START = `${SAVED} B1 uses them from its next start.`;
const NEEDS_NONE = `${SAVED} B1 needs no restart for them.`;
/** `shown`: the settings that the env store has already. */
const partly = (saved: string, not: string, shown?: string) =>
  `Only a part of your changes is saved. Saved: ${saved}. Not saved: ${not}.${shown ? ` The settings show the change of ${shown} already, but B1 still gets what it had before.` : ''} The reason: ${NO_ROOM}. Save again.`;

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const inEnv = (name: string) => path.join(h.dir, 'bots', 'b1', 'env', name);
const envFile = inEnv('storage.json');
const filesFile = inEnv('configFiles.json');
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);

// ─── The request ───

type Reply = { status: number; body: any; text: string; landed: number };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\nm239-save-${process.pid}` : path.join(h.dir, 'manager.sock');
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
/** The hash of a file's stored text, as the form gets it. */
async function was(p = P): Promise<string> {
  const { body } = await request('GET', '/api/bots/b1/config');
  const hash = body.files.find((f: any) => f.path === p)?.storedHash;
  expect(hash).toEqual(expect.any(String));
  return hash;
}

/** The check and the save refuse with this whole answer, and neither writes anything. */
async function refusedBoth(status: number, changes: unknown, body: Record<string, unknown>): Promise<void> {
  const before = onDisk();
  for (const url of [`${SAVE}/check`, SAVE]) {
    h.landed.length = 0;
    const r = await request('POST', url, JSON.stringify(changes));
    await idle();
    expect([url, r.status, r.body]).toEqual([url, status, body]);
    expect(h.landed.map(l => l.name)).toEqual([]);
    expect(onDisk()).toEqual(before);
  }
}

const listed = async () => (await request('GET', '/api/bots')).body.bots.find((b: any) => b.id === 'b1');
/** The row of a setting in the form. */
const row = async (key: string) => (await request('GET', '/api/bots/b1/env')).body.vars.find((v: any) => v.key === key);
const lines = () => containerManager.getBotLogCollector('b1').getLogs().flatMap(e => e.message.split('\n')).map(l => l.replace(/^\[Docker\] /, ''));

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
interface Setup { vars?: Record<string, string>; over?: Record<string, unknown> }
/** b1 with the settings of PLAIN, its token and one settings file. */
async function written({ vars = {}, over = {} }: Setup = {}): Promise<void> {
  writeBot(false, over);
  await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', COLOUR: 'red', DISCORD_TOKEN: KEPT, ...vars } });
  configFileManager.setConfigFiles('b1', [{ path: P, body: OLD_BODY }]);
}
/** The env store as a save of this secret leaves it; the record is not touched. */
function seed(key: string, value = HELD): void {
  const raw = rawEnv();
  delete raw.vars[key];
  raw.encrypted[key] = envManager.encrypt(value);
  fs.writeFileSync(envFile, JSON.stringify({ ...raw, ...(listOf(key) ? { secret: listOf(key) } : {}) }, null, 2));
}
async function running(setup: Setup = {}): Promise<void> {
  await written(setup);
  await runningBot(false);
  expect(app()).toMatchObject({ state: 'running' });
  expect(stored().pendingApply).toBeUndefined();
}
/** Docker's build prints this line, and fails with it when `fails`. */
function prints(line: string, fails = false): void {
  fake.extra = (cmd, args) => {
    if (cmd !== 'docker' || args[0] !== 'build') return undefined;
    if (fails) return { code: 1, out: `${line}\n`, err: line };
    answer(args);
    return { code: 0, out: `${line}\n`, err: '' };
  };
}
const app = () => Object.values(fake.containers).find(c => c.service === 'app');
const containerEnv = () => JSON.parse(app()!.def).environment as Record<string, string>;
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
function expectEnded(outcome: 'good' | 'bad' | 'unsure', text: string): void {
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
let pushed: Array<{ type: string; data: any }> = [];

/** No file but the compose files and .env has one of these values, and no answer, push or line of the log has one. OLD was plain once, so a push from before the choice can have it. */
async function expectHidden(values: string[], after: string, ...texts: string[]): Promise<void> {
  const places: Record<string, string> = { 'an answer given': texts.join('\n'), console: printed.join('\n'), pushes: JSON.stringify(values.includes(OLD) ? [] : pushed), lines: lines().join('\n') };
  for (const [file, bytes] of Object.entries(onDisk())) if (!['docker-compose.yml', '.env'].includes(path.basename(file))) places[file] = Buffer.from(bytes, 'base64').toString();
  for (const url of ['/api/bots', '/api/bots/b1', '/api/bots/b1/env', '/api/bots/b1/config', '/api/vault']) places[url] = (await request('GET', url)).text;
  expect(Object.keys(places).filter(place => values.some(value => places[place].includes(value))), after).toEqual([]);
}

/** Leaves the disk and docker as they stand right before or right after the write of the env store in the save of these changes. */
async function cutSave(at: 'before' | 'after', changes: Record<string, unknown>): Promise<void> {
  h.onRename = (target, text) => { if (at === 'before' ? target === envFile : target === registryFile && theStore(JSON.parse(text).instances.b1)) cut.takeCut(); };
  await saved(changes);
  lift();
  cut.putBack();
  expect(stored().chain).toMatchObject({ kind: 'changes', step: 'save' });
}

beforeAll(async () => {
  servers = createServers();
  containerManager.setContainerBroadcast((type, data) => { pushed.push({ type, data }); });
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
});
beforeEach(() => {
  printed = [];
  pushed = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  lift();
  reset();
  cut.forgetCut();
  h.sources = { src1: { url: SMDB }, src3: { url: OTHER } };
  for (const left of fs.readdirSync(h.dir)) if (left === 'work-logs' || left === 'active-ops.json' || left === 'vault.json' || left.includes('.corrupt-')) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  const end = http.ServerResponse.prototype.end;
  vi.spyOn(http.ServerResponse.prototype, 'end').mockImplementation(function (this: http.ServerResponse, ...args: any[]) {
    landedAtAnswer = h.landed.length;
    return (end as any).apply(this, args);
  } as any);
});
afterEach(async () => {
  lift();
  delete process.env.BOT_DOMAIN_BASE;
  await idle();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
  cut.removeCut();
});

describe('NM239: one setting that is chosen as a secret, from its first save to its removal with the bot', () => {
  it.each(KINDS)('%s: no file but the compose files, no answer and no line has its value after any step; the container has the newest one', async (_kind, key) => {
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n');
    await running();
    const inContainer = () => containerEnv()[key];

    const first = await saved({ settings: { [key]: TYPED }, ...choice(key) });
    expect(first.body.saved).toEqual({ settings: [key], removed: [], files: [], ...choice(key) });
    expect(inContainer()).toBe(TYPED);
    await expectHidden([TYPED], 'chosen', first.text);
    expect(await row(key)).toMatchObject({ sensitive: true, value: '', isSet: true });

    const second = await saved({ settings: { LOG_LEVEL: 'debug' } });
    expect(inContainer()).toBe(TYPED);
    expect(containerEnv().LOG_LEVEL).toBe('debug');
    await expectHidden([TYPED], 'another setting saved', second.text);

    const third = await saved({ settings: { [key]: SECOND } });
    expect(third.body.saved).toEqual({ settings: [key], removed: [], files: [] });
    expect(inContainer()).toBe(SECOND);
    expect(rawEnv().secret).toEqual(listOf(key));
    await expectHidden([TYPED, SECOND], 'a new value without the list', third.text);

    await restart();
    expect(inContainer()).toBe(SECOND);
    await expectHidden([TYPED, SECOND], 'a Restart');

    prints(`step 3 has ${SECOND}`);
    const built = await saved({ webAuth: 'public' });
    fake.extra = null;
    expect(built.body.need).toBe('build');
    expect(lines()).toContain('step 3 has ***');
    expect(inContainer()).toBe(SECOND);
    await expectHidden([TYPED, SECOND], 'a build that prints it', built.text);
    await online();

    const gone = await request('DELETE', '/api/bots/b1?keepData=false');
    expect([gone.status, gone.body.success]).toEqual([200, true]);
    await expectHidden([TYPED, SECOND], 'a Delete', gone.text);

    const { body } = await request('GET', '/api/recover-envs?name=B1&sourceId=src1');
    expect(body.envs.find((e: any) => e.key === key)).toEqual({ key, value: SECOND, sensitive: true, source: 'vault' });
    expect((await request('GET', '/api/vault/all-values')).body.values).toContainEqual({ key, value: SECOND, source: 'Deleted: B1' });
  }, LONG);
});

describe('NM239: what the save of a choice stores', () => {
  it('a new setting with its value: one write of the env store has the value and the choice, and no other store has either', async () => {
    await running();
    const r = await saved({ settings: { MY_VALUE: TYPED }, secrets: ['MY_VALUE'] });
    const writes = h.landed.filter(l => l.path === envFile).map(l => JSON.parse(l.text));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ secret: ['MY_VALUE'], encrypted: { MY_VALUE: expect.stringMatching(/^v2:/) } });
    expect(writes[0].vars).not.toHaveProperty('MY_VALUE');
    expect(envVars().MY_VALUE).toBe(TYPED);
    for (const record of recordsLanded()) expect(record.envVars).not.toHaveProperty('MY_VALUE');
    expect(r.body).toMatchObject({ need: 'start', starts: true, saved: { settings: ['MY_VALUE'], removed: [], files: [], secrets: ['MY_VALUE'] } });
    await expectUsed();
  }, LONG);

  it('a stored plain setting without a new value: its value becomes a secret, off the record, and the others stay as they are', async () => {
    await written({ vars: { MY_VALUE: OLD } });
    expect(stored().envVars.MY_VALUE).toBe(OLD);
    const before = rawEnv();
    await saved({ secrets: ['MY_VALUE', 'MY_VALUE'] });
    const { MY_VALUE: _gone, ...vars } = before.vars;
    expect(rawEnv()).toEqual({ vars, encrypted: { ...before.encrypted, MY_VALUE: expect.stringMatching(/^v2:/) }, secret: ['MY_VALUE'] });
    expect(envVars().MY_VALUE).toBe(OLD);
    expect(stored().envVars).toEqual(PLAIN);
    await expectHidden([OLD], 'the choice alone');
  }, LONG);

  it('a bot whose settings stand on the record alone: the chosen one is a secret in the new env store', async () => {
    await written({ vars: { MY_VALUE: OLD } });
    fs.rmSync(envFile);
    await saved({ secrets: ['MY_VALUE'] });
    expect(rawEnv()).toEqual({ vars: PLAIN, encrypted: { MY_VALUE: expect.stringMatching(/^v2:/) }, secret: ['MY_VALUE'] });
    expect(envVars().MY_VALUE).toBe(OLD);
    expect(stored().envVars).toEqual(PLAIN);
  }, LONG);

  it('a name that is a secret by itself is taken and not listed', async () => {
    await written();
    const r = await saved({ secrets: ['DISCORD_TOKEN', 'COLOUR'] });
    expect(r.body.saved).toEqual({ settings: [], removed: [], files: [], secrets: ['COLOUR'] });
    expect(rawEnv().secret).toEqual(['COLOUR']);
    const before = onDisk();
    const alone = await saved({ secrets: ['DISCORD_TOKEN'] });
    expect(alone.body).toEqual({ success: true, need: 'none', saved: { settings: [], removed: [], files: [] } });
    expect(onDisk()).toEqual(before);
  }, LONG);

  it('a name that is hidden by its value alone is listed, so a later value without a password stays a secret', async () => {
    const plain = 'redis://cache.example:6379/0';
    await running({ vars: { CACHE_URL: `redis://cache:${TYPED}@cache.example:6379/0` } });
    const r = await saved({ secrets: ['CACHE_URL'] });
    expect(r.body.saved.secrets).toEqual(['CACHE_URL']);
    await saved({ settings: { CACHE_URL: plain } });
    expect(rawEnv()).toMatchObject({ encrypted: { CACHE_URL: expect.stringMatching(/^v2:/) }, secret: ['CACHE_URL'] });
    expect(rawEnv().vars).not.toHaveProperty('CACHE_URL');
    expect(stored().envVars).toEqual(PLAIN);
    expect(containerEnv().CACHE_URL).toBe(plain);
  }, LONG);

  it('a name that is chosen already changes nothing: no work, no write, and the answer names no new secret', async () => {
    await running();
    await saved({ secrets: ['COLOUR'] });
    const before = onDisk();
    const r = await saved({ secrets: ['COLOUR'] });
    expect(r.body).toEqual({ success: true, need: 'none', saved: { settings: [], removed: [], files: [] } });
    expect(h.landed).toEqual([]);
    expect(onDisk()).toEqual(before);
  }, LONG);

  it('a removal takes the setting and the choice away: the same name sent again is a plain setting', async () => {
    await running();
    await saved({ settings: { MY_VALUE: TYPED }, secrets: ['MY_VALUE'] });
    const r = await saved({ removed: ['MY_VALUE'] });
    expect(r.body.saved).toEqual({ settings: [], removed: ['MY_VALUE'], files: [] });
    expect(rawEnv()).not.toHaveProperty('secret');
    for (const map of ['vars', 'encrypted']) expect(rawEnv()[map]).not.toHaveProperty('MY_VALUE');
    expect(containerEnv()).not.toHaveProperty('MY_VALUE');
    await saved({ settings: { MY_VALUE: OLD } });
    expect(rawEnv().vars.MY_VALUE).toBe(OLD);
    expect(rawEnv()).not.toHaveProperty('secret');
    expect(stored().envVars.MY_VALUE).toBe(OLD);
  }, LONG);

  it('a bot without a chosen setting gets no such field in its env store and none in the answer', async () => {
    await running();
    const r = await saved({ settings: { LOG_LEVEL: 'debug', API_KEY: TYPED } });
    expect(Object.keys(rawEnv())).toEqual(['vars', 'encrypted']);
    expect(r.body.saved).toEqual({ settings: ['LOG_LEVEL', 'API_KEY'], removed: [], files: [] });
    expect(textOf(deployedCompose())).not.toContain('x-dbm-secrets');
  }, LONG);
});

describe('NM239: what the check and the outcome say', () => {
  const asked = async (changes: unknown) => (await request('POST', `${SAVE}/check`, JSON.stringify(changes))).body;

  it('the choice alone on a running bot: no restart, no mark, and the container and the compose file stay as they are', async () => {
    await running();
    const [containers, composes] = [structuredClone(fake.containers), composesNow()];
    const checked = await asked({ secrets: ['COLOUR'] });
    expect(checked).toMatchObject({ success: true, need: 'none', because: [], asks: [], waits: false, text: 'Saving stores the changes. B1 needs no restart for them.' });
    const r = await saved({ secrets: ['COLOUR'] });
    expect(r.body).toMatchObject({ need: 'none', opId: expect.any(String), saved: { settings: [], removed: [], files: [], secrets: ['COLOUR'] } });
    expectEnded('good', NEEDS_NONE);
    expect(recordsLanded().filter(b1 => b1.pendingApply)).toEqual([]);
    expect(fake.containers).toEqual(containers);
    expect(composesNow()).toEqual(composes);
    expect(await asked({})).toMatchObject({ need: 'none', waits: false, text: 'Nothing changed.' });
    expect(await restart()).not.toHaveProperty('notApplied');
    expect(containerEnv().COLOUR).toBe('red');
  }, LONG);

  it('the choice alone on a stopped bot', async () => {
    await running();
    await stop();
    expect(await asked({ secrets: ['COLOUR'] })).toMatchObject({ need: 'none', starts: false, text: 'B1 does not run. It uses the changes from its next start.' });
    expect((await saved({ secrets: ['COLOUR'] })).body.need).toBe('none');
    expectEnded('good', NEXT_START);
  }, LONG);

  it('the choice alone on a bot that is Off while its app runs: it is not marked as waiting for a start', async () => {
    await running();
    patchRecord({ maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', held: { state: 'yes' } } });
    await saved({ secrets: ['COLOUR'] });
    expect(rawEnv().secret).toEqual(['COLOUR']);
    expect(recordsLanded().filter(b1 => b1.pendingApply)).toEqual([]);
    await saved({ settings: { LOG_LEVEL: 'debug' } });
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('the choice with the stored value typed again: a secret, and no restart', async () => {
    await running();
    const r = await saved({ settings: { COLOUR: 'red' }, secrets: ['COLOUR'] });
    expect(r.body).toMatchObject({ need: 'none', saved: { settings: ['COLOUR'], secrets: ['COLOUR'] } });
    expect(rawEnv()).toMatchObject({ encrypted: { COLOUR: expect.stringMatching(/^v2:/) }, secret: ['COLOUR'] });
    expect(stored().envVars).not.toHaveProperty('COLOUR');
    expectEnded('good', NEEDS_NONE);
  }, LONG);

  it('the choice with a new value: as any setting', async () => {
    await running();
    const changes = { settings: { COLOUR: TYPED }, secrets: ['COLOUR'] };
    expect(await asked(changes)).toMatchObject({ need: 'start', starts: true, waits: false, text: 'Saving restarts B1. It is offline while it restarts.' });
    expect((await saved(changes)).body.need).toBe('start');
    expect(containerEnv().COLOUR).toBe(TYPED);
    await expectUsed();
  }, LONG);

  it.each(['COLOUR', [1], { COLOUR: true }, null])('a field secrets that is no list of names (%j)', async (secrets) => {
    await written();
    await refusedBoth(400, { settings: { LOG_LEVEL: 'debug' }, secrets }, { success: false, error: 'The field secrets has to be a list of names. Nothing was saved.' });
  }, LONG);
});

describe('NM239: each refusal, on the check and on the save, with nothing stored', () => {
  const can = (key: string, why: string) => `${key} can't be kept as a secret: ${why}`;
  const told = (key: string, text: string) => ({ success: false, error: `${text} Nothing was saved.`, problems: [{ key, text }] });

  it('a name without a value, here or stored: the whole request is refused', async () => {
    await written();
    await refusedBoth(400, { settings: { LOG_LEVEL: TYPED }, secrets: ['LOG_LEVEL', 'MY_VALUE'] }, told('MY_VALUE', can('MY_VALUE', 'it has no value here and none is saved.')));
  }, LONG);

  it('a name that the request removes', async () => {
    await written();
    await refusedBoth(400, { settings: { LOG_LEVEL: TYPED }, removed: ['COLOUR'], secrets: ['COLOUR'] }, told('COLOUR', can('COLOUR', 'the request removes it.')));
  }, LONG);

  it('a name whose stored value does not decrypt; with a value it is stored', async () => {
    await written();
    const raw = rawEnv();
    delete raw.vars.COLOUR;
    raw.encrypted.COLOUR = UNREADABLE;
    fs.writeFileSync(envFile, JSON.stringify(raw));
    await refusedBoth(400, { settings: { LOG_LEVEL: TYPED }, secrets: ['COLOUR'] }, told('COLOUR', can('COLOUR', "its saved value can't be read. Enter it again.")));
    await saved({ settings: { COLOUR: TYPED }, secrets: ['COLOUR'] });
    expect(envVars().COLOUR).toBe(TYPED);
    expect(rawEnv().secret).toEqual(['COLOUR']);
  }, LONG);

  it.each<[string, Record<string, unknown>]>([
    ['WEBUI_PORT', { secrets: ['WEBUI_PORT'] }], ['WEBUI_PORT', { settings: { WEBUI_PORT: '9191' }, secrets: ['WEBUI_PORT'] }],
    ['DATA_BACKEND', { secrets: ['DATA_BACKEND'] }], ['DATA_BACKEND', { settings: { DATA_BACKEND: 'file' }, secrets: ['DATA_BACKEND'] }],
  ])('row 24. %s, which the manager reads from the record (%j): refused, and the list still shows how the bot keeps its data', async (key, changes) => {
    await written({ vars: { WEBUI_PORT: '9090', DATA_BACKEND: 'postgres' } });
    await refusedBoth(400, changes, told(key, can(key, 'the manager itself has to read it.')));
    expect(stored().envVars).toMatchObject({ WEBUI_PORT: '9090', DATA_BACKEND: 'postgres' });
    expect((await listed()).fleetWorker).toBe(true);
  }, LONG);

  it('row 24. the source decides it, not the name: a bot whose source names no such setting keeps both as secrets, and not when the request gives it a source that does', async () => {
    await written({ over: { sourceId: 'src3', sourceUrl: OTHER }, vars: { WEBUI_PORT: '9090' } });
    await refusedBoth(400, { source: 'src1', secrets: ['WEBUI_PORT'] }, told('WEBUI_PORT', can('WEBUI_PORT', 'the manager itself has to read it.')));
    const r = await saved({ secrets: ['WEBUI_PORT', 'DATA_BACKEND'] });
    expect(r.body.saved.secrets).toEqual(['WEBUI_PORT', 'DATA_BACKEND']);
    expect(rawEnv().secret).toEqual(['WEBUI_PORT', 'DATA_BACKEND']);
  }, LONG);

  it.each([
    ['', 'The setting without a name can\'t be saved: it needs a name.'], ['A=B', "The setting A=B can't be saved: a name has no = in it."],
    ['A B', "The setting A B can't be saved: a name has no space, line end or NUL character in it."], ['BOT_ID', "The setting BOT_ID can't be saved: only the manager writes it."],
    ['DEV_SITE_URL', "The setting DEV_SITE_URL can't be saved: only the manager writes it."], ['__proto__', "The setting __proto__ can't be saved: the env store cannot hold this name."],
  ])('a name that no setting can have (%j)', async (key, text) => {
    await written();
    await refusedBoth(400, { settings: { LOG_LEVEL: TYPED }, secrets: [key] }, told(key, text));
  }, LONG);

  describe('a setting that an open operation of the database holds', () => {
    const migrate = { to: 'postgres', from: 'file', destination: null, companion: false, jobId: 'j1', jobIds: ['j1'], posted: false, started: 0, kept: 0, phase: 'waiting', loginOpened: false, sharers: [], sharersStopped: [], openedAt: '2026-12-22T00:00:00.000Z' };
    const keptOp = (op: string) => ({ op, set: 's1', stamp: 'st1', parts: ['folder'], step: 'stopped', sharers: [], openedAt: '2026-12-22T00:00:00.000Z' });
    const OPEN: Array<[string, Record<string, unknown>, string]> = [
      ['a data migration', { migrate }, 'A data migration to Postgres is open on this bot'],
      ['Start on a new database', { keptOp: keptOp('new-start') }, 'Start on a new database did not finish on this bot'],
      ['Put back', { keptOp: keptOp('put-back') }, 'Put back did not finish on this bot'],
    ];

    it.each(OPEN)('%s: the choice is refused as a change of the setting is, and one that it does not hold is stored', async (_what, record, start) => {
      await written({ vars: { PGPORT: '5433' } });
      patchRecord(record);
      const { error } = containerManager.migrateEnvRefusal('b1', { removed: ['PGPORT'] })!;
      expect(error.startsWith(start), error).toBe(true);
      await refusedBoth(409, { settings: { LOG_LEVEL: TYPED }, secrets: ['PGPORT'] }, { success: false, error });
      await saved({ secrets: ['COLOUR'] });
      expect(rawEnv().secret).toEqual(['COLOUR']);
    }, LONG);

    it('one that was chosen before the migration opened passes, and nothing changes', async () => {
      await written({ vars: { PGPORT: '5433' } });
      await saved({ secrets: ['PGPORT'] });
      patchRecord({ migrate });
      const before = onDisk();
      expect((await saved({ secrets: ['PGPORT'] })).body).toEqual({ success: true, need: 'none', saved: { settings: [], removed: [], files: [] } });
      expect(onDisk()).toEqual(before);
    }, LONG);
  });

  it.each(KINDS)('row 7. damaged key material refuses a new value of a stored secret (%s)', async (_kind, key) => {
    await written();
    seed(key);
    vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('the key file is damaged');
    await refusedBoth(409, { settings: { [key]: TYPED } }, { success: false, error: 'Secrets cannot be saved: the key file is damaged. Nothing was written.' });
  }, LONG);

  it('row 7. damaged key material refuses a new choice, with a value and without, and lets one pass that changes nothing', async () => {
    await written();
    seed('MY_VALUE');
    vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('the key file is damaged');
    for (const changes of [{ secrets: ['COLOUR'] }, { settings: { COLOUR: TYPED }, secrets: ['COLOUR'] }]) {
      await refusedBoth(409, changes, { success: false, error: 'Secrets cannot be saved: the key file is damaged. Nothing was written.' });
    }
    // The record of a seeded bot is as a save leaves it, so nothing is brought in line here.
    expect((await saved({ secrets: ['MY_VALUE'] })).body).toMatchObject({ need: 'none', saved: { settings: [], removed: [], files: [] } });
  }, LONG);

  it('an env store that does not read is not taken as one without a choice: refused, and its bytes stay', async () => {
    await written();
    seed('MY_VALUE');
    fs.writeFileSync(envFile, '{');
    const error = 'The env store cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it first. Nothing was saved.';
    for (const url of [`${SAVE}/check`, SAVE]) {
      const r = await request('POST', url, JSON.stringify({ settings: { MY_VALUE: TYPED }, secrets: ['MY_VALUE'] }));
      expect([r.status, r.body]).toEqual([409, { success: false, error }]);
    }
    expect(textOf(envFile)).toBe('{');
    expect(stored().envVars).toEqual(PLAIN);
  }, LONG);
});

describe('NM239: one case for each place that decides by the stored secrets; a secret by its name does the same today', () => {
  it.each(KINDS.flatMap(([kind, key]) => [
    ['PUT /:id/env', kind, key, 'PUT', '/api/bots/b1/env', 'vars'], ['PUT /:id', kind, key, 'PUT', '/api/bots/b1', 'envVars'],
  ] as Array<[string, string, string, string, string, string]>))('row 5. %s with a new value (%s): it stays encrypted and off the record', async (_route, _kind, key, method, url, field) => {
    await written();
    seed(key);
    const r = await request(method, url, JSON.stringify({ [field]: { [key]: TYPED, LOG_LEVEL: 'debug' } }));
    expect([r.status, r.body.success]).toEqual([200, true]);
    expect(rawEnv()).toMatchObject({ vars: { LOG_LEVEL: 'debug' }, encrypted: { [key]: expect.stringMatching(/^v2:/) } });
    expect(rawEnv().vars).not.toHaveProperty(key);
    expect(rawEnv().secret).toEqual(listOf(key));
    expect(envVars()[key]).toBe(TYPED);
    expect(stored().envVars).toEqual({ ...PLAIN, LOG_LEVEL: 'debug' });
    expect(r.text).not.toContain(TYPED);
  }, LONG);

  it.each(['secrets', 'secret', 'chosen'])('row 5. PUT /:id takes no list of names: a field %s of its body chooses nothing', async (field) => {
    await written();
    expect((await request('PUT', '/api/bots/b1', JSON.stringify({ envVars: { COLOUR: 'blue' }, [field]: ['COLOUR'] }))).status).toBe(200);
    expect(rawEnv()).not.toHaveProperty('secret');
    expect([rawEnv().vars.COLOUR, stored().envVars.COLOUR]).toEqual(['blue', 'blue']);
  }, LONG);

  it.each(KINDS)('row 8. the stored value sent again is no change (%s)', async (_kind, key) => {
    await written();
    seed(key);
    await runningBot(false);
    const before = onDisk();
    const r = await saved({ settings: { [key]: HELD } });
    expect(r.body).toEqual({ success: true, need: 'none', saved: { settings: [key], removed: [], files: [] } });
    expect(h.landed).toEqual([]);
    expect(onDisk()).toEqual(before);
  }, LONG);

  it.each(KINDS)('row 8. the record and the put-back of the settings are refused: a new value of a secret is told as saved, a plain one is not (%s)', async (_kind, key) => {
    await written();
    seed(key);
    await runningBot(false);
    const told = refuse({ registry: theStore, env: [2] });
    const r = await refused(500, { settings: { [key]: TYPED, LOG_LEVEL: 'debug' } });
    expect(told.hits).toEqual(['instances.json', 'storage.json']);
    expect(r.body).toEqual({
      success: false, error: partly(key, 'LOG_LEVEL', 'LOG_LEVEL'),
      saved: { settings: [key], removed: [], files: [] }, notSaved: { settings: ['LOG_LEVEL'], removed: [], files: [] },
    });
    expectEnded('bad', r.body.error);
  }, LONG);

  it.each(KINDS)('row 9. a save of another setting leaves a stored secret off the record, and its stored text as it was (%s)', async (_kind, key) => {
    await written();
    seed(key);
    const { encrypted } = rawEnv();
    await saved({ settings: { LOG_LEVEL: 'debug' } });
    expect(stored().envVars).toEqual({ ...PLAIN, LOG_LEVEL: 'debug' });
    for (const record of recordsLanded()) expect(record.envVars).not.toHaveProperty(key);
    expect(rawEnv().encrypted).toEqual(encrypted);
    expect(rawEnv().secret).toEqual(listOf(key));
  }, LONG);

  it.each(KINDS)("row 10. the manager's start after a cut save brings the record in line, and the stored secret stays off it (%s)", async (_kind, key) => {
    await written();
    seed(key);
    await runningBot(false);
    await cutSave('after', { settings: { LOG_LEVEL: 'debug' } });
    await cut.boot();
    await idle();
    expect(stored().envVars).toEqual({ ...PLAIN, LOG_LEVEL: 'debug' });
    expect(containerManager.settingsApart('b1')).toEqual([]);
    expect(envVars()[key]).toBe(HELD);
  }, LONG);

  const FAULTS: Array<[string, Parameters<typeof refuse>[0]]> = [
    ['the chain', { registry: b1 => !!b1.chain }], ['the settings files', { files: [1] }], ['the settings', { env: [1] }], ['the record', { registry: theStore }],
  ];
  const quoting = (value: string) => `EIO: the disk broke at ${value}`;
  /** Every refused save of the registry logs the disk's own error in this line; a real one has no value in it. */
  const said = () => printed.filter(l => !l.startsWith('[ContainerManager] Failed to save registry:')).join('\n');

  it.each(FAULTS.flatMap(([store, which]) => KINDS.map(([kind, key]) => [store, kind, key, which] as const)))('row 11. %s refuses with the typed value of a stored secret in its error: *** stands there (%s)', async (_store, _kind, key, which) => {
    await written();
    seed(key);
    const changes = { settings: { [key]: TYPED }, files: [{ path: P, body: 'other', was: await was() }] };
    const told = refuse(which, quoting(TYPED));
    const r = await refused(500, changes);
    lift();
    expect(told.hits).toHaveLength(1);
    expect(r.body.error).toBe(NOTHING('EIO: the disk broke at ***'));
    expect(said() + lines().join('\n') + textOf(registryFile)).not.toContain(TYPED);
  }, LONG);

  it.each(FAULTS.flatMap(([store, which]) => ([['with a new value', TYPED], ['without one', OLD]] as const).map(([how, value]) => [how, store, value, which] as const)))('row 11. a setting chosen in the request %s, and %s refuses with that value in its error: *** stands there', async (_how, _store, value, which) => {
    await written({ vars: { MY_VALUE: OLD } });
    const changes = { ...(value === TYPED ? { settings: { MY_VALUE: TYPED } } : {}), secrets: ['MY_VALUE'], files: [{ path: P, body: 'other', was: await was() }] };
    refuse(which, quoting(value));
    const r = await refused(500, changes);
    lift();
    expect(r.body.error).toBe(NOTHING('EIO: the disk broke at ***'));
    expect(said() + lines().join('\n')).not.toContain(value);
  }, LONG);

  it.each(KINDS)('row 12. a secret that the env store alone has is no setting that is saved only in part: a Restart names nothing (%s)', async (_kind, key) => {
    await written();
    seed(key);
    await runningBot(false);
    expect(containerManager.settingsApart('b1')).toEqual([]);
    expect(await restart()).not.toHaveProperty('notApplied');
    expect(stored()).not.toHaveProperty('pendingApply');
  }, LONG);

  it('row 12. a chosen setting that still stands on the record with the same value is saved only in part, and the next save takes it off', async () => {
    await written({ vars: { MY_VALUE: OLD } });
    seed('MY_VALUE', OLD);
    expect(stored().envVars.MY_VALUE).toBe(OLD);
    expect(containerManager.settingsApart('b1')).toEqual(['MY_VALUE']);
    await saved({});
    expect(stored().envVars).toEqual(PLAIN);
    expect(containerManager.settingsApart('b1')).toEqual([]);
    expect(envVars().MY_VALUE).toBe(OLD);
  }, LONG);

  it.each(KINDS)('row 13. the container gets a secret that the env store alone has, from a build with its start and from a Restart (%s)', async (_kind, key) => {
    await written();
    seed(key);
    await runningBot(false);
    expect(containerEnv()[key]).toBe(HELD);
    seed(key, SECOND);
    await restart();
    expect(containerEnv()[key]).toBe(SECOND);
  }, LONG);

  it.each(KINDS)('row 13. a compose file with the setting in its text: its stored value needs no build, a new one does (%s)', async (_kind, key) => {
    repoFile('docker-compose.yml', `services:\n  app:\n    build: .\n    command: run \${${key}}\n`);
    await written();
    seed(key);
    await runningBot(false);
    expect(services().app.command).toBe(`run ${HELD}`);
    const asked = async (changes: unknown) => (await request('POST', `${SAVE}/check`, JSON.stringify(changes))).body;
    expect(await asked({})).toMatchObject({ need: 'none', because: [], text: 'Nothing changed.' });
    expect(await asked({ settings: { [key]: TYPED } })).toMatchObject({ need: 'build', because: ['names'] });
    await saved({ settings: { [key]: TYPED } });
    expect(services().app.command).toBe(`run ${TYPED}`);
  }, LONG);

  it('row 13. the choice alone of a setting that stands in the text of the compose file needs no build', async () => {
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    command: run ${MY_VALUE}\n');
    await running({ vars: { MY_VALUE: OLD } });
    const from = fake.calls.length;
    expect((await saved({ secrets: ['MY_VALUE'] })).body.need).toBe('none');
    expect((await saved({})).body).toEqual({ success: true, need: 'none', saved: { settings: [], removed: [], files: [] } });
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
  }, LONG);

  it('row 13. the dev site has the dev list also when that is chosen as a secret', async () => {
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    await written({ vars: { DEVS: '1,2', CLIENT_ID: '111222333444555666', DISCORD_CLIENT_SECRET: TYPED } });
    expect((await listed()).devSite).toMatchObject({ place: 'served', missing: [] });
    seed('DEVS', '1,2');
    patchRecord({ envVars: { ...PLAIN, CLIENT_ID: '111222333444555666' } });
    expect((await listed()).devSite).toMatchObject({ place: 'served', missing: [] });
  }, LONG);

  it.each(KINDS)('row 14. a build that prints a stored secret and fails: *** stands in the lines, the outcome and the file of the work (%s)', async (_kind, key) => {
    await written();
    seed(key);
    await runningBot(false);
    prints(`step 3 has ${HELD}`, true);
    const r = await saved({ webAuth: 'public' });
    fake.extra = null;
    expect(lines()).toContain('step 3 has ***');
    expect(stored().lastWork).toMatchObject({ outcome: 'bad', text: expect.stringContaining('step 3 has ***') });
    await expectHidden([HELD], 'a failed build', r.text);
  }, LONG);

  it.each(KINDS)("row 15. a build argument under the setting's name, with a value of the repository's own: *** stands in the lines (%s)", async (_kind, key) => {
    repoFile('docker-compose.yml', `services:\n  app:\n    build:\n      context: .\n      args:\n        ${key}: ${SECOND}\n`);
    await written();
    seed(key);
    await runningBot(false);
    prints(`step 3 has ${SECOND}`);
    await saved({ webAuth: 'public' });
    fake.extra = null;
    expect(fake.calls.some(c => c.startsWith('build ') && c.includes(`${key}=${SECOND}`)), 'the build got the argument').toBe(true);
    expect(lines()).toContain('step 3 has ***');
    expect([lines(), printed].flat().filter(l => l.includes(SECOND))).toEqual([]);
  }, LONG);

  it('row 17. the list and the pushes show a plain setting, and no more once it is chosen', async () => {
    await running({ vars: { MY_VALUE: OLD } });
    expect((await listed()).envVars.MY_VALUE).toBe(OLD);
    pushed = [];
    await saved({ settings: { LOG_LEVEL: 'debug' } });
    expect(JSON.stringify(pushed)).toContain(OLD);
    await online();
    await saved({ secrets: ['MY_VALUE'] });
    await vi.waitFor(() => expect(pushed.at(-1)?.data).toMatchObject({ chain: null, lastWork: { text: NEEDS_NONE } }), { timeout: 10_000, interval: 5 });
    expect(pushed.at(-1)!.data.envVars).toEqual({ ...PLAIN, LOG_LEVEL: 'debug' });
    pushed = [];
    await saved({ settings: { MY_VALUE: TYPED, COLOUR: 'blue' } });
    expect((await listed()).envVars).toEqual({ ...PLAIN, LOG_LEVEL: 'debug', COLOUR: 'blue' });
    expect(pushed.length).toBeGreaterThan(0);
    for (const value of [OLD, TYPED]) expect(JSON.stringify(pushed)).not.toContain(value);
  }, LONG);
});

describe('NM239: a write that is refused', () => {
  it.each<[string, Parameters<typeof refuse>[0], string]>([
    ['the chain', { registry: b1 => !!b1.chain }, 'instances.json'], ['the settings files', { files: [1] }, 'configFiles.json'],
    ['the settings', { env: [1] }, 'storage.json'], ['the record', { registry: theStore }, 'instances.json'],
  ])('%s: every store has its bytes from before, the choice included, and the same request works after it', async (_what, which, file) => {
    await running({ vars: { MY_VALUE: OLD } });
    const changes = { settings: { LOG_LEVEL: 'debug', NEW_VALUE: TYPED }, secrets: ['MY_VALUE', 'NEW_VALUE'], files: [{ path: P, body: 'other', was: await was() }] };
    const before = { ...storesNow(), ...composesNow() };
    const told = refuse(which);
    const r = await refused(500, changes);
    expect(told.hits).toEqual([file]);
    expect(r.body.error).toBe(NOTHING(NO_ROOM));
    expect(r.body).not.toHaveProperty('saved.secrets');
    expect({ ...storesNow(), ...composesNow() }).toEqual(before);
    expectNoTmp();
    lift();
    expect((await saved(changes)).body.saved.secrets).toEqual(['MY_VALUE', 'NEW_VALUE']);
    expect(rawEnv().secret).toEqual(['MY_VALUE', 'NEW_VALUE']);
    expect(envVars()).toMatchObject({ MY_VALUE: OLD, NEW_VALUE: TYPED });
    expect(stored().envVars).toEqual({ ...PLAIN, LOG_LEVEL: 'debug' });
  }, LONG);

  it('the record, and the put-back of the settings too: the choice is saved and told so, and the next save takes the copy off the record', async () => {
    await running({ vars: { MY_VALUE: OLD } });
    refuse({ registry: theStore, env: [2] });
    const r = await refused(500, { settings: { LOG_LEVEL: 'debug' }, secrets: ['MY_VALUE'] });
    lift();
    expect(r.body).toEqual({
      success: false, error: partly('that MY_VALUE is a secret', 'LOG_LEVEL', 'LOG_LEVEL'),
      saved: { settings: [], removed: [], files: [], secrets: ['MY_VALUE'] }, notSaved: { settings: ['LOG_LEVEL'], removed: [], files: [] },
    });
    expectEnded('bad', r.body.error);
    expect(rawEnv().secret).toEqual(['MY_VALUE']);
    expect(stored().envVars).toEqual({ ...PLAIN, MY_VALUE: OLD });
    expect(containerManager.settingsApart('b1').sort()).toEqual(['LOG_LEVEL', 'MY_VALUE']);
    await saved({});
    expect(stored().envVars).toEqual({ ...PLAIN, LOG_LEVEL: 'debug' });
    expect(containerEnv()).toMatchObject({ LOG_LEVEL: 'debug', MY_VALUE: OLD });
  }, LONG);

  it('the settings, and the put-back of the settings files too: the choice is told as not saved', async () => {
    await running({ vars: { MY_VALUE: OLD } });
    const files = [{ path: P, body: 'other', was: await was() }];
    refuse({ files: [2], env: [1] });
    const r = await refused(500, { secrets: ['MY_VALUE'], files });
    lift();
    expect(r.body).toEqual({
      success: false, error: partly(P, 'that MY_VALUE is a secret'),
      saved: { settings: [], removed: [], files: [P] }, notSaved: { settings: [], removed: [], files: [], secrets: ['MY_VALUE'] },
    });
    expect(rawEnv()).not.toHaveProperty('secret');
    expect(stored().envVars.MY_VALUE).toBe(OLD);
  }, LONG);
});

describe('NM239: a cut of the save, and the start of the manager after it', () => {
  const CUT = "Can't confirm which of your last changes to B1 are saved: the manager stopped while it saved them. Open its settings and save again what is missing.";
  const HOW: Array<[string, Record<string, unknown>, string]> = [['with a new value', { settings: { MY_VALUE: TYPED }, secrets: ['MY_VALUE'] }, TYPED], ['without one', { secrets: ['MY_VALUE'] }, OLD]];
  async function start(): Promise<void> {
    await cut.boot();
    await idle();
    expectEnded('unsure', CUT);
  }
  /** One more start of the manager changes nothing. */
  async function expectSettled(): Promise<void> {
    const before = onDisk();
    await cut.boot();
    await idle();
    expect(onDisk()).toEqual(before);
  }

  it.each(HOW)('before the env store, a choice %s: nothing of it is stored, and the setting is plain as before', async (_how, changes) => {
    await running({ vars: { MY_VALUE: OLD } });
    const before = textOf(envFile);
    await cutSave('before', changes);
    expect(textOf(envFile)).toBe(before);
    await start();
    expect(textOf(envFile)).toBe(before);
    expect(stored()).toMatchObject({ pendingApply: true, envVars: { ...PLAIN, MY_VALUE: OLD } });
    expect(containerManager.settingsApart('b1')).toEqual([]);
    await expectHidden([TYPED], 'the start');
    await expectSettled();
  }, LONG);

  it.each(HOW)('between the env store and the record, a choice %s: the old plain copy is gone after the start, and until then no answer shows what it did not show before', async (_how, changes, value) => {
    await running({ vars: { MY_VALUE: OLD } });
    await cutSave('after', changes);
    expect(rawEnv()).toMatchObject({ secret: ['MY_VALUE'], encrypted: { MY_VALUE: expect.stringMatching(/^v2:/) } });
    expect(stored().envVars).toEqual({ ...PLAIN, MY_VALUE: OLD });
    await expectHidden([TYPED], 'the cut');
    expect(await row('MY_VALUE')).toMatchObject({ sensitive: true, value: '', isSet: true });

    await start();
    expect(envVars().MY_VALUE).toBe(value);
    expect(rawEnv().secret).toEqual(['MY_VALUE']);
    expect(stored().envVars).toEqual(PLAIN);
    expect(containerManager.settingsApart('b1')).toEqual([]);
    await expectHidden([TYPED, OLD], 'the start');
    await expectSettled();
    await restart();
    expect(containerEnv().MY_VALUE).toBe(value);
  }, LONG);
});
