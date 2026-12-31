import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14C, POST /api/bots/:id/changes as its caller sees it, asked over the manager's local socket: the answers, when a
// work begins, the mark of a request, the checks asked again before the first write, the size of the body, and no secret
// in any text. The real app, stores and containerManager run over nm72-fake.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-route-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    sources: {} as Record<string, Record<string, unknown>>,
    /** Called when the manager reads the containers of every bot, as it does at the end of a chain. */
    onList: null as null | (() => void),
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
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => { h.onList?.(); return listing(); },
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
  const getSource = (id: string) => (h.sources[id] ? { id, branch: 'main', lastCommitHash: h.head, lastChecked: '2026-12-22T00:00:00.000Z', ...h.sources[id] } : null);
  return {
    ...real,
    getSource, getAllSources: () => Object.keys(h.sources).map(getSource), sourceHoldsCommit: async () => true,
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
    resetSourceTo: async () => {}, restoreCheckout: async () => {},
  };
});
// The rows of the real app and the number row of the sheet's sentence "from 1 to 9".
vi.mock('../../src/config/appCapabilities', async (o) => {
  const caps: any = await (await import('./nx5-nosave')).capsWithoutSaveOrder(await o());
  const workers = { description: '', defaultValue: '', required: false, source: 'compose', sensitive: false, autoWired: false, key: 'WORKERS', displayLabel: 'Workers', inputType: 'number', min: 1, max: 9, step: 1 };
  return { ...caps, findAppCapabilities: (url: string) => { const c = caps.findAppCapabilities(url); return c?.wizardFields ? { ...c, wizardFields: [...c.wizardFields, workers] } : c; } };
});
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { format, inspect } from 'util';
import type { Client } from '../../src/cli/client';
import * as api from '../../src/cli/tui/api';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { LARGE_BODIES } from '../../src/webui/fsWriteBody';
import { createServers } from '../../src/webui/server';
import { SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { buildBench } from './nm86-bot';
import { cutBench } from './nm86-cut';

const { stored, reset, writeBot, runningBot, builtImages, botCompose, online } = buildBench(h);
const cut = cutBench(h);

const LONG = 60_000;
/** Stands in every typed secret and file text that a test sends; no piece of it may come back or reach a log. */
const SECRET = 'q7Zk4Wx9Jv2Rb8Ty';
/** Stands in the secrets that are stored before the request. */
const KEPT = 'm3Hd6Fs1Lc5Np0Gu';
const P = '/app/settings.json';
const NEW = '/app/new.json';
const URL = '/api/bots/b1/changes';
const CHECK = `${URL}/check`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NOTHING = 'Nothing was saved.';
const NO_SPACE = 'ENOSPC: no space left on device, write';
const TOO_LARGE = `The changes are too large to send at once: more than 2 MB. ${NOTHING}`;
const DAMAGED = `The changes arrived damaged, so they could not be read. Send them again. ${NOTHING}`;
const WHICH_VERSION = "The manager can't tell which version B1 has. Saving these changes builds the newest one, so B1 is updated too. Go on?";
const MAY_HOLD = "The manager can't confirm that B1 saved the changes it holds. Restarting it now loses any it still holds. Go on?";

const registryFile = path.join(h.dir, 'instances.json');
const envFile = (name: string) => path.join(h.dir, 'bots', 'b1', 'env', name);
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);

// ─── What happens during a request ───

type Reply = { status: number; body: any; text: string };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-14-route-${process.pid}` : path.join(h.dir, 'manager.sock');
let servers: ReturnType<typeof createServers>;

/** Each finished write of the manager, each frame it sent and the answer of the route, in their order. */
let events: string[] = [];
let printed: string[] = [];
let frames: string[] = [];
/** Runs before a write and refuses it by throwing. */
let onWrite: ((file: string, data: string, b1: any) => void) | null = null;
let afterWrite: ((file: string, b1: any) => void) | null = null;
/** The docker calls since the request was sent, and how many there were when the first store was written. */
let looks = 0;
let looksAtStore: number | null = null;
let atLook: { look: number; run: () => void } | null = null;

const writes = () => events.filter(e => e.startsWith('write '));
const isStore = (file: string) => file === 'storage.json' || file === 'configFiles.json';

function request(method: string, url: string, body?: string, type: string | null = 'application/json'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(type === null ? {} : { 'content-type': type }), ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) };
    const req = http.request({ socketPath, method, path: url, agent: false, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let parsed: any;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: res.statusCode ?? 0, body: parsed, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The 6 character pieces of the two secrets that a text holds. */
function pieces(text: string): string[] {
  return [SECRET, KEPT].flatMap(secret => Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).filter(piece => text.includes(piece)));
}
const collector = () => containerManager.getBotLogCollector('b1');
function workFiles(): string {
  const folder = path.join(h.dir, 'work-logs', 'b1');
  return fs.existsSync(folder) ? fs.readdirSync(folder).map(f => fs.readFileSync(path.join(folder, f), 'utf-8')).join('\n') : '';
}
/** Every place where a text about the save can stand. */
function expectNoSecret(r: Reply): void {
  let b1: any = null;
  try { b1 = stored(); } catch { /* a registry that a test damaged holds no outcome */ }
  const told = {
    answer: r.text, log: printed.join('\n'), lines: JSON.stringify([collector().getLogs(), collector().getSteps()]), files: workFiles(),
    record: JSON.stringify([b1?.lastWork, b1?.failedWork, b1?.chain]), note: textOf(path.join(h.dir, 'active-ops.json')) ?? '',
  };
  expect(Object.entries(told).filter(([, text]) => pieces(text).length > 0).map(([where]) => where)).toEqual([]);
}

/** Sends a save and waits until its work has ended. */
async function sendRaw(body: string, url = URL, type?: string | null): Promise<Reply> {
  events = [];
  printed = [];
  frames = [];
  looks = 0;
  looksAtStore = null;
  const r = await request('POST', url, body, type);
  await cut.idle();
  expectNoSecret(r);
  return r;
}
const send = (changes: unknown, url = URL) => sendRaw(JSON.stringify(changes), url);

/** Every file of the manager's folder, by its bytes and the time of its last write. */
function onDisk(dir = h.dir, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { out[path.relative(h.dir, file)] = 'folder'; onDisk(file, out); }
    else if (entry.isFile()) out[path.relative(h.dir, file)] = `${fs.statSync(file).mtimeMs} ${fs.readFileSync(file, 'base64')}`;
  }
  return out;
}
const state = () => ({
  disk: onDisk(), containers: structuredClone(fake.containers), images: structuredClone(fake.images), busy: containerManager.isBotBusy('b1'), lines: collector().getLogs().map(e => e.message),
});
/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|volume (rm|create)|network (rm|create)|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;

/** Nothing at all is written, no work began, and docker was only asked. */
async function untouched(act: () => Promise<Reply>): Promise<Reply> {
  const before = state();
  const from = fake.calls.length;
  const r = await act();
  expect(state()).toEqual(before);
  expect(writes()).toEqual([]);
  expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
  expect(r.body).not.toHaveProperty('opId');
  return r;
}
/** The save refuses with the whole answer that the check route gives, and nothing is stored. */
async function refused(status: number, changes: unknown, text: string | RegExp, url = URL): Promise<Reply> {
  const checked = await request('POST', `${url}/check`, JSON.stringify(changes));
  expect(checked.status).toBe(status);
  const r = await untouched(() => send(changes, url));
  expect([r.status, r.body]).toEqual([checked.status, checked.body]);
  expect(r.body.success).toBe(false);
  if (typeof text === 'string') expect(r.body.error).toBe(text);
  else expect(r.body.error).toMatch(text);
  return r;
}

/** `saved` and `notSaved` with a list in each place where the answer may leave an empty one out. */
const lists = (saved: any) => ({ settings: [], removed: [], files: [], ...saved });

/** The save is stored and its work ended well, with an "online" of the bot when it is waited for: the answer, and the outcome under the answer's id. */
async function saved(changes: unknown): Promise<{ body: any; work: any }> {
  const r = await send(changes);
  expect([r.status, r.body]).toEqual([200, expect.objectContaining({ success: true, opId: expect.stringMatching(UUID) })]);
  if (stored().lastWork.waits) await online();
  const work = stored().lastWork;
  expect(work).toMatchObject({ id: r.body.opId, kind: 'changes', by: 'person', outcome: 'good' });
  expect(work.steps[0]).toMatchObject({ id: 'save', label: 'Saving', state: 'done' });
  expect(work.steps.filter((s: any) => s.state !== 'done')).toEqual([]);
  expect(stored()).not.toHaveProperty('chain');
  return { body: r.body, work };
}
/** b1 as the list serves it. */
const listed = async (): Promise<any> => (await request('GET', '/api/bots')).body.bots.find((b: any) => b.id === 'b1');

// ─── The bot ───

function patchRecord(patch: Record<string, unknown>): void {
  const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
  const b1 = { ...reg.instances.b1, ...patch };
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete b1[key];
  reg.instances.b1 = b1;
  fs.writeFileSync(registryFile, JSON.stringify(reg));
}
const READY_IMAGE = { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' };
const OLD_TEXT = `{"key":"${KEPT}"}`;
const NEW_TEXT = `{"key":"${SECRET}"}`;
const OLD_HASH = configFileManager.textHash(OLD_TEXT);
/** b1 with one plain setting, one secret and one settings file, not built yet. */
async function neverBuilt(over: Record<string, unknown> = {}): Promise<void> {
  writeBot(false, over);
  await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', DISCORD_TOKEN: KEPT } });
  configFileManager.setConfigFiles('b1', [{ path: P, body: OLD_TEXT }]);
}
/** The same bot built and running. */
async function running(kind: 'built' | 'ready image' = 'built'): Promise<void> {
  await neverBuilt(kind === 'built' ? {} : READY_IMAGE);
  await runningBot(false);
}
async function stopped(): Promise<void> {
  await running();
  expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
}
const maintenance = (order: string, held: unknown) => ({ state: order, message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: order === 'running' ? 'running' : 'maintenance', held });
const migration = { to: 'postgres', from: 'file', destination: null, companion: false, jobId: 'j1', jobIds: ['j1'], posted: false, started: 0, kept: 0, phase: 'waiting', loginOpened: false, sharers: [], sharersStopped: [], openedAt: '2026-12-22T00:00:00.000Z' };
const newStart = { op: 'new-start', set: 's1', stamp: 'st1', parts: ['folder'], step: 'stopped', sharers: [], openedAt: '2026-12-22T00:00:00.000Z' };
const openChain = { id: '11111111-1111-4111-8111-111111111111', kind: 'refit', step: 'one', startedAt: '2026-12-01T10:00:00.000Z', before: { state: 'running', ran: true } };

const WEB = { webAuth: 'public' };
const PLAIN = { settings: { LOG_LEVEL: 'debug' } };
const file = (over: Record<string, unknown> = {}) => ({ path: NEW, body: NEW_TEXT, was: null, ...over });
const changedFile = { path: P, body: NEW_TEXT, was: OLD_HASH };
/** One good change of each kind. */
const good = (): any => ({
  settings: { LOG_LEVEL: 'debug', API_KEY: SECRET }, removed: ['DISCORD_TOKEN'], files: [changedFile, file()], webAuth: 'public', devSite: 'none', source: 'src2',
});
const plainOf = () => [envManager.getEnvVars('b1').LOG_LEVEL, stored().envVars.LOG_LEVEL];
const fileText = (p: string) => configFileManager.getConfigFiles('b1').find(f => f.path === p)?.body;

function fresh(): void {
  reset();
  h.sources = {
    src1: { url: SMDB }, src2: { url: 'https://github.com/other/fully-modular-discord-bot' },
    image1: { url: '', sourceType: 'docker-image', imageRef: 'example/other:1' },
  };
  fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
  for (const left of fs.readdirSync(h.dir)) if (left === 'work-logs' || left === 'active-ops.json' || left.includes('.corrupt-')) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  onWrite = null;
  afterWrite = null;
  atLook = null;
  h.onList = null;
  cut.forgetCut();
  fake.extra = () => {
    looks++;
    if (atLook?.look === looks) {
      const { run } = atLook;
      atLook = null;
      run();
    }
    return undefined;
  };
}

const screen = { readyState: 1, send: (text: string) => { frames.push(text); events.push(`frame ${JSON.parse(text).type}`); } };

beforeAll(async () => {
  servers = createServers();
  servers.local.prependListener('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.method !== 'POST' || req.url !== URL) return;
    const end = res.end.bind(res) as (...args: unknown[]) => http.ServerResponse;
    res.end = ((...args: unknown[]) => { events.push('answer'); return end(...args); }) as typeof res.end;
  });
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
});
beforeEach(() => {
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  fresh();
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((target, data, ...rest) => {
    const name = path.basename(String(target));
    const b1 = String(target) === registryFile ? JSON.parse(String(data)).instances.b1 : null;
    if (isStore(name)) looksAtStore ??= looks;
    onWrite?.(name, String(data), b1);
    write(target, data, ...rest);
    events.push(`write ${name}${b1?.chain ? ` at ${b1.chain.step}` : ''}`);
    afterWrite?.(name, b1);
  });
  (servers.wss.clients as Set<unknown>).add(screen);
});
afterEach(async () => {
  onWrite = null;
  afterWrite = null;
  atLook = null;
  h.onList = null;
  await cut.idle();
  delete process.env.BOT_DOMAIN_BASE;
  containerManager.releaseDatabaseLane(['b1']);
  (servers.wss.clients as Set<unknown>).delete(screen);
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
  cut.removeCut();
});

describe('M10-14C a save that is stored', () => {
  it('33: one request with a change of each kind: the whole answer has names and paths alone, and each change is stored', async () => {
    await running();
    const { body } = await saved(good());
    expect({ ...body, saved: lists(body.saved) }).toEqual({
      success: true, opId: expect.stringMatching(UUID), need: 'build', starts: true, missing: [],
      saved: { settings: ['LOG_LEVEL', 'API_KEY'], removed: ['DISCORD_TOKEN'], files: [P, NEW], webAuth: 'public', devSite: 'none', source: 'src2' },
    });
    const env = envManager.getEnvVars('b1');
    expect(env).toMatchObject({ LOG_LEVEL: 'debug', API_KEY: SECRET });
    expect(env).not.toHaveProperty('DISCORD_TOKEN');
    expect([fileText(P), fileText(NEW)]).toEqual([NEW_TEXT, NEW_TEXT]);
    expect(stored()).toMatchObject({ webAuth: 'public', devSiteChoice: 'none', sourceId: 'src2', sourceUrl: h.sources.src2.url, lastBuiltCommit: h.head, envVars: { LOG_LEVEL: 'debug' } });
  }, LONG);

  it('`saved` has only what was sent, a removed file by its path', async () => {
    await neverBuilt();
    const { body } = await saved({ removedFiles: [{ path: P, was: OLD_HASH }] });
    expect(lists(body.saved)).toEqual({ settings: [], removed: [], files: [P] });
    expect(configFileManager.getConfigFiles('b1')).toEqual([]);
  }, LONG);

  it('the answer goes out after the last store, and bot:updated too, without a secret in any frame', async () => {
    await running();
    await saved({ settings: { LOG_LEVEL: 'debug', DISCORD_TOKEN: SECRET }, files: [changedFile], webAuth: 'public' });
    const first = (event: string) => events.indexOf(event);
    const stores = ['write instances.json at save', 'write configFiles.json', 'write storage.json', 'write instances.json at build'].map(first);
    expect(stores).not.toContain(-1);
    expect([...stores].sort((a, b) => a - b)).toEqual(stores);
    expect(events.filter(e => e === 'answer')).toHaveLength(1);
    expect(first('answer')).toBeGreaterThan(stores[3]);
    expect(events.filter(e => e === 'write configFiles.json' || e === 'write storage.json')).toHaveLength(2);
    expect(events.lastIndexOf('frame bot:updated')).toBeGreaterThan(stores[3]);
    const told = frames.map(f => JSON.parse(f)).filter(f => f.type === 'bot:updated').at(-1);
    expect(told.data).toMatchObject({ id: 'b1', webAuth: 'public', envVars: { LOG_LEVEL: 'debug' } });
    expect(pieces(frames.join('\n'))).toEqual([]);
  }, LONG);

  it.each([
    ['blank', { settings: { DISCORD_TOKEN: '' } }, ['DISCORD_TOKEN']],
    ['removed', { removed: ['DISCORD_TOKEN'] }, ['DISCORD_TOKEN']],
    ['another one', { settings: { DISCORD_TOKEN: SECRET } }, []],
  ])('the token of the bot, %s: it is stored, and `missing` names a token that the bot has not', async (_what, changes, missing) => {
    await neverBuilt({ tokenVarName: 'DISCORD_TOKEN' });
    expect((await saved(changes)).body.missing).toEqual(missing);
  }, LONG);

  it('no text quotes a typed value, a plain one included', async () => {
    await running();
    await saved({ settings: { LOG_LEVEL: SECRET } });
    expect(plainOf()).toEqual([SECRET, SECRET]);
  }, LONG);

  it('45: a client that is gone before the answer: all is stored, and the work ends with its outcome', async () => {
    await running();
    const body = JSON.stringify({ ...PLAIN, files: [changedFile] });
    const req = http.request({ socketPath, method: 'POST', path: URL, agent: false, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } });
    req.on('error', () => {});
    const gone = new Promise<void>(resolve => req.on('close', () => resolve()));
    servers.local.once('request', (got: http.IncomingMessage) => got.on('end', () => req.destroy()));
    req.end(body);
    await gone;
    await vi.waitFor(() => expect(stored().lastWork).toMatchObject({ kind: 'changes', waits: true }), { timeout: 15_000, interval: 10 });
    await online();
    expect(stored().lastWork).toMatchObject({ kind: 'changes', outcome: 'good' });
    expect(plainOf()).toEqual(['debug', 'debug']);
    expect(fileText(P)).toBe(NEW_TEXT);
  }, LONG);
});

describe('M10-14C when a work begins, and how it ends', () => {
  const USED = 'Your changes are saved and B1 was restarted with them. It is online.';
  const NEXT_START = 'Your changes are saved. B1 uses them from its next start.';
  const off = async () => { await running(); patchRecord({ maintenance: maintenance('off', { state: 'yes' }) }); };

  it.each<[string, () => Promise<void>, unknown, string, boolean, string, boolean]>([
    ['a running bot, a plain value', running, PLAIN, 'start', true, USED, false],
    ['a running bot from a ready image, the text of a file', () => running('ready image'), { files: [changedFile] }, 'restart', true, "Your changes are saved and B1 was restarted with them. The manager can't see whether it answers in Discord.", false],
    ['a running bot, a change that needs a build', running, WEB, 'build', true, USED, false],
    ['a running bot, a change that it has no use for', running, { devSite: 'none' }, 'none', true, 'Your changes are saved. B1 needs no restart for them.', false],
    ['a stopped bot, a plain value', stopped, PLAIN, 'none', false, NEXT_START, false],
    ['a stopped bot, a change that needs a build', stopped, WEB, 'build', false, 'Your changes are saved and B1 was built with them. It uses them from its next start.', false],
    ['a bot that was never built', neverBuilt, PLAIN, 'none', false, NEXT_START, false],
    ['an app that runs while the State is Off', off, PLAIN, 'none', false, 'Your changes are saved. B1 is Off, so it was not restarted. It uses them from its next start.', true],
  ])('%s: the need of the check, a work under the id of the answer, its text and the mark "Not applied"', async (_what, prepare, changes, need, starts, text, marked) => {
    await prepare();
    const checked = (await request('POST', CHECK, JSON.stringify(changes))).body;
    const containers = structuredClone(fake.containers);
    const { body, work } = await saved(changes);
    expect(body).toMatchObject({ need, starts });
    expect(body).toMatchObject({ need: checked.need, starts: checked.starts });
    expect(work.text).toBe(text);
    expect(await listed()).toMatchObject({ pendingApply: marked, chain: null, lastWork: { id: body.opId, text } });
    if (starts && need !== 'none') for (const [name, container] of Object.entries(fake.containers)) expect(container.created).toBeGreaterThan(containers[name].created);
    else expect(fake.containers).toEqual(containers);
  }, LONG);

  /** The save of these changes is stored, and its start fails, so that they wait. */
  const waiting = async (changes: unknown) => {
    fake.upFail = /./;
    expect((await send(changes)).status).toBe(200);
    fake.upFail = null;
    expect(stored().pendingApply).toBe(true);
  };

  it.each<[string, () => Promise<void>, string, () => void]>([
    ['a running bot whose saved change waits', async () => { await running(); await waiting(PLAIN); }, 'start', () => {}],
    ['a stopped bot whose earlier change needs a build', async () => { await stopped(); containerManager.updateInstanceWebAuth('b1', 'public'); }, 'build', () => {}],
    ['a stopped bot with a setting that is saved only in part', async () => { await stopped(); envManager.setEnvVars('b1', { LOG_LEVEL: 'debug' }); expect(plainOf()).toEqual(['debug', 'info']); }, 'none', () => expect(plainOf()).toEqual(['debug', 'debug'])],
  ])('an empty request, %s: a work begins', async (_what, prepare, need, after) => {
    await prepare();
    const before = stored().lastWork.id;
    const { body } = await saved({});
    expect(body.need).toBe(need);
    expect(body.opId).not.toBe(before);
    expect(lists(body.saved)).toEqual({ settings: [], removed: [], files: [] });
    after();
  }, LONG);

  it.each<[string, () => Promise<void>, unknown, object]>([
    ['an empty request', running, {}, {}],
    ['an empty request for a bot that was never built', neverBuilt, {}, {}],
    ['the stored value', running, { settings: { LOG_LEVEL: 'info' } }, { settings: ['LOG_LEVEL'] }],
    ['the stored text of a file', running, { files: [{ path: P, body: OLD_TEXT, was: OLD_HASH }] }, { files: [P] }],
  ])('43: %s while nothing waits: 200 without an id, no work, nothing is written, and the last outcome stands', async (_what, prepare, changes, names) => {
    await prepare();
    const r = await untouched(() => send(changes));
    expect([r.status, r.body]).toEqual([200, expect.objectContaining({ success: true, need: 'none' })]);
    expect(lists(r.body.saved)).toEqual({ settings: [], removed: [], files: [], ...names });
  }, LONG);
});

describe('M10-14C 34: a refusal of the checks stores nothing, beside a good change of each kind', () => {
  const kept = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  const damaged = (name: string) => () => fs.writeFileSync(envFile(name), `{"cut":"${KEPT}`);

  it.each<[string, number, () => void, (changes: any) => void, string | RegExp]>([
    ['1, an unknown field', 400, () => {}, c => { c.bogus = 1; }, `The manager does not know the field bogus. ${NOTHING}`],
    ['1, a wrong shape', 400, () => {}, c => { c.webAuth = 'open'; }, /\bwebAuth\b.*Nothing was saved\.$/],
    ['4, a chain is open', 409, () => patchRecord({ chain: openChain }), () => {}, /^Its refit has not ended\..*nothing was (changed|saved)\.?$/i],
    ['5, a name with a space', 400, () => {}, c => { c.settings['A B'] = SECRET; }, /^The setting A B can't be saved: .*Nothing was saved\.$/],
    ['5, a name of the manager', 400, () => {}, c => { c.settings.BOT_ID = SECRET; }, /^The setting BOT_ID can't be saved: .*Nothing was saved\.$/],
    ['5, a name that a JSON object cannot store', 400, () => {}, c => { c.settings = JSON.parse(`{"LOG_LEVEL":"debug","__proto__":"${SECRET}"}`); }, `The setting __proto__ can't be saved: the env store cannot hold this name. ${NOTHING}`],
    ['5, a setting that is changed and removed', 400, () => {}, c => { c.removed.push('LOG_LEVEL'); }, /^The setting LOG_LEVEL can't be saved: .*Nothing was saved\.$/],
    ['7, an env store that does not read', 409, damaged('storage.json'), () => {}, /cannot be read.*Nothing was saved\.$/],
    ['7, damaged key material', 409, () => { vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('the key file is damaged'); }, () => {}, /the key file is damaged.*Nothing was (saved|written)\.$/],
    ['8, an open migration', 409, () => patchRecord({ migrate: migration }), () => {}, /^A data migration to Postgres is open on this bot/],
    ['8, an open Start on a new database', 409, () => patchRecord({ keptOp: newStart }), () => {}, /did not finish on this bot/],
    ['9, a path without a slash at its start', 400, () => {}, c => { c.files.push(file({ path: 'app/other.json' })); }, /app\/other\.json.*Nothing was saved\.$/],
    ['9, a file that is not stored, without a text', 400, () => {}, c => { c.files[1] = { path: NEW, readOnly: false, was: null }; }, /\/app\/new\.json.*Nothing was saved\.$/],
    ['9, 35: a file that was changed elsewhere', 409, () => configFileManager.setConfigFiles('b1', [{ path: P, body: 'other' }]), () => {}, `The settings file ${P} was changed elsewhere since you opened it. ${NOTHING}`],
    ['9, a files store that does not read', 409, damaged('configFiles.json'), () => {}, /cannot be read.*Nothing was saved\.$/],
    ['10, a source that is not in the list', 409, () => {}, c => { c.source = 'nowhere'; }, `The source is not in the source list. ${NOTHING}`],
    ['10, a source that is a ready image', 409, () => {}, c => { c.source = 'image1'; }, /ready image.*Nothing was saved\.$/],
    ['11, a dev site where this server can serve none', 409, () => {}, c => { c.devSite = 'on'; }, /^The dev site cannot be turned on: .*Nothing was saved\.$/],
  ])('check %s: %i', async (_check, status, prepare, spoil, text) => {
    await neverBuilt();
    prepare();
    const changes = good();
    spoil(changes);
    await refused(status, changes, text);
  }, LONG);

  it('check 6, 46: 400 with a problem for each wrong value, and no value is quoted', async () => {
    await neverBuilt();
    const changes = good();
    Object.assign(changes.settings, { WORKERS: '10', API_KEY: `${SECRET}\0` });
    const r = await refused(400, changes, `API_KEY has a NUL character in its value. Workers takes a whole number from 1 to 9. ${NOTHING}`);
    expect(r.body.problems).toEqual([{ key: 'API_KEY', text: 'API_KEY has a NUL character in its value.' }, { key: 'WORKERS', text: 'Workers takes a whole number from 1 to 9.' }]);
  }, LONG);

  it('check 6: half of a character in a secret, in a plain value and in the text of a file: 400 with a problem for each, since the store would hold another text', async () => {
    await neverBuilt();
    const changes = good();
    Object.assign(changes.settings, { LOG_LEVEL: 'a\udc00', API_KEY: `${SECRET}\ud83d` });
    changes.files[1].body = `${SECRET}\ud83d and more`;
    const r = await refused(400, changes, `LOG_LEVEL has half of a character in its value. API_KEY has half of a character in its value. The text of the settings file ${NEW} has half of a character in it. ${NOTHING}`);
    expect(r.body.problems.map((p: any) => p.key)).toEqual(['LOG_LEVEL', 'API_KEY', NEW]);
  }, LONG);

  it('a whole character of two halves is stored as it was sent', async () => {
    await neverBuilt();
    const text = `${SECRET} \ud83d\ude00`;
    await saved({ settings: { API_KEY: text }, files: [file({ body: text })] });
    expect([envManager.getEnvVars('b1').API_KEY, fileText(NEW)]).toEqual([text, text]);
  }, LONG);

  it('check 2: no such bot, and a registry that does not read', async () => {
    await neverBuilt();
    await refused(404, good(), 'Bot not found', '/api/bots/nobody/changes');
    fs.writeFileSync(registryFile, '{');
    await refused(503, good(), containerManager.registryFault()!);
  }, LONG);

  it('check 3, 37: an operation runs on the bot', async () => {
    await neverBuilt();
    let release = () => {};
    const held = containerManager.withExternalBotOp('b1', 'update', () => new Promise<void>(resolve => { release = resolve; }));
    try {
      const before = state();
      const r = await request('POST', URL, JSON.stringify(good()));
      expect([r.status, r.body]).toEqual([409, { success: false, error: `B1 is being worked on (update). ${NOTHING}` }]);
      expect(state()).toEqual(before);
      expect(before.busy).toBe('update');
    } finally {
      release();
      await held;
    }
  }, LONG);

  it('37: the manager shuts down', async () => {
    await neverBuilt();
    vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true);
    const r = await untouched(() => send(good()));
    expect([r.status, r.body]).toEqual([503, { success: false, error: expect.stringMatching(kept(containerManager.SHUTDOWN_REFUSAL)) }]);
  }, LONG);

  it('check 10 and 11: a source and a dev site for a bot from a ready image', async () => {
    await neverBuilt(READY_IMAGE);
    const { devSite, source, ...rest } = good();
    await refused(409, { ...rest, source }, /^This bot runs a ready image and builds nothing from a source/);
    await refused(400, { ...rest, devSite }, `This bot has no dev site. ${NOTHING}`);
  }, LONG);

  it('check 12: docker does not answer', async () => {
    await running();
    fake.silent = ['ps'];
    await refused(503, good(), `Docker did not answer, so the manager can't tell how to use the changes. ${NOTHING}`);
  }, LONG);

  it('check 13: what refuses the start and the build that the save needs', async () => {
    await running();
    containerManager.holdForDatabaseLane(['b1'], 'A restore');
    await refused(409, PLAIN, /^A restore is running on this instance's database; Start is refused until it ends/);
    await refused(409, good(), /^A restore is running on this instance's database; (Start|Build) is refused until it ends/);
  }, LONG);

  it.each([
    ['another text in its place', { path: P, body: NEW_TEXT }, 200],
    ['its removal', null, 200],
    ['an empty text', { path: P, body: '' }, 400],
  ])('ruling 3: a stored file that no longer decrypts, and %s', async (_what, sent, status) => {
    await neverBuilt();
    fs.writeFileSync(envFile('configFiles.json'), JSON.stringify({ files: [{ path: P, body: `v2:${'0'.repeat(24)}:${'0'.repeat(32)}:00`, enabled: true }] }));
    const was = (await request('GET', '/api/bots/b1/config')).body.files.find((f: any) => f.path === P).storedHash;
    if (status === 400) {
      const r = await refused(400, { ...PLAIN, files: [{ ...sent, was }] }, /Nothing was saved\.$/);
      expect(r.body.problems).toEqual([{ key: P, text: expect.stringMatching(/stored text.*(cannot|can't) be read/i) }]);
      expect(r.body.problems[0].text).toMatch(/remov/i);
      return;
    }
    const { body } = await saved(sent ? { files: [{ ...sent, was }] } : { removedFiles: [{ path: P, was }] });
    expect(lists(body.saved).files).toEqual([P]);
    expect(configFileManager.getConfigFilesWithStatus('b1')).toMatchObject({ undecryptable: [], files: sent ? [{ path: P, body: NEW_TEXT }] : [] });
  }, LONG);
});

describe('M10-14C the questions', () => {
  const version = { kind: 'version', text: WHICH_VERSION };
  const unsaved = { kind: 'unsaved', text: MAY_HOLD };
  const forgetCommit = () => { delete fake.images[builtImages()[0]].labels!['dbm.commit']; };
  /** Each question is asked before the first store. */
  async function asked(changes: unknown, asks: Array<{ kind: string; text: string }>): Promise<void> {
    const r = await untouched(() => send(changes));
    expect([r.status, r.body]).toEqual([409, { success: false, asks, error: `${asks.map(a => a.text).join(' ')} ${NOTHING}` }]);
  }

  it('409 with the question and its text as the error; the same request again with the yes is stored', async () => {
    await running();
    forgetCommit();
    const changes = { ...WEB, ...PLAIN, files: [changedFile] };
    await asked(changes, [version]);
    await asked(changes, [version]);
    const { body } = await saved({ ...changes, accept: ['version'] });
    expect(body).toMatchObject({ need: 'build', starts: true });
    expect(lists(body.saved)).toEqual({ settings: ['LOG_LEVEL'], removed: [], files: [P], webAuth: 'public' });
    expect([stored().webAuth, ...plainOf(), fileText(P)]).toEqual(['public', 'debug', 'debug', NEW_TEXT]);
  }, LONG);

  it('two questions stand in one answer; a yes to one leaves the other, and only both let the save go on', async () => {
    await running();
    forgetCommit();
    patchRecord({ maintenance: maintenance('maintenance', { state: 'unknown' }) });
    await asked(WEB, [version, unsaved]);
    await asked({ ...WEB, accept: ['version'] }, [unsaved]);
    await asked({ ...WEB, accept: ['unsaved'] }, [version]);
    await saved({ ...WEB, accept: ['unsaved', 'version'] });
    expect(stored().webAuth).toBe('public');
  }, LONG);
});

describe('M10-14C 38, ruling 1: the checks are asked again in the turn of the first write', () => {
  const changes = { settings: { LOG_LEVEL: 'debug', DISCORD_TOKEN: SECRET }, files: [changedFile] };
  const parts = () => {
    let record: any = textOf(registryFile);
    try {
      // A save of the registry encrypts the token anew.
      const { chain, lastWork, failedWork, ranBeside, updatedAt, updateToken, ...rest } = stored();
      record = rest;
    } catch { /* a registry that a case damaged or emptied is compared as it stands */ }
    return { env: textOf(envFile('storage.json')), files: textOf(envFile('configFiles.json')), compose: textOf(botCompose()), record };
  };

  /** The docker call right before the first store of this request, learned from the same save on the same bot. */
  async function lastLook(kind: 'built' | 'ready image', sent: unknown): Promise<number> {
    await running(kind);
    expect((await send(sent)).status).toBe(200);
    expect(looksAtStore).toBeGreaterThan(0);
    const look = looksAtStore!;
    fresh();
    return look;
  }
  async function sendWith(look: number, act: () => void, sent: unknown): Promise<{ r: Reply; then: ReturnType<typeof parts>; earlier: any }> {
    const earlier = stored().lastWork;
    let then: ReturnType<typeof parts> | null = null;
    atLook = { look, run: () => { act(); then = parts(); } };
    const r = await send(sent);
    expect(then, 'the change came between the check and the write').not.toBeNull();
    return { r, then: then!, earlier };
  }

  const elsewhere = () => configFileManager.setConfigFiles('b1', [{ path: P, body: 'other' }]);
  const changedElsewhere = `The settings file ${P} was changed elsewhere since you opened it. ${NOTHING}`;

  it.each<[string, 'built' | 'ready image', 'first' | 'last', () => void, unknown, number | null, string | RegExp]>([
    ['the file is changed', 'built', 'first', elsewhere, changes, 409, changedElsewhere],
    ['the file is changed', 'built', 'last', elsewhere, changes, 409, changedElsewhere],
    ['the file is changed', 'ready image', 'first', elsewhere, changes, 409, changedElsewhere],
    ['the file is changed', 'ready image', 'last', elsewhere, changes, 409, changedElsewhere],
    ['a file without a new text is removed', 'built', 'last', () => configFileManager.setConfigFiles('b1', []), { ...PLAIN, files: [{ path: P, enabled: false, was: OLD_HASH }] }, 409, changedElsewhere],
    ['a migration opens', 'built', 'last', () => patchRecord({ migrate: migration }), changes, 409, /^A data migration to Postgres is open on this bot/],
    ['a migration opens', 'ready image', 'last', () => patchRecord({ migrate: migration }), changes, 409, /^A data migration to Postgres is open on this bot/],
    ['the env store is damaged', 'built', 'last', () => fs.writeFileSync(envFile('storage.json'), `{"cut":"${KEPT}`), changes, 409, /cannot be read.*Nothing was saved\.$/],
    ['the env store is damaged', 'ready image', 'last', () => fs.writeFileSync(envFile('storage.json'), `{"cut":"${KEPT}`), changes, 409, /cannot be read.*Nothing was saved\.$/],
    ['the files store is damaged', 'built', 'last', () => fs.writeFileSync(envFile('configFiles.json'), `{"cut":"${KEPT}`), changes, 409, /cannot be read.*Nothing was saved\.$/],
    ['the source leaves the list', 'built', 'last', () => { delete h.sources.src2; }, { ...changes, source: 'src2' }, 409, /^The source .*is not in the source list.*Nothing was saved\.$/],
    ['the manager begins to shut down', 'built', 'last', () => { vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true); }, changes, 503, /^The manager is shutting down, so this was refused and nothing was changed/],
    ['a chain opens', 'built', 'last', () => patchRecord({ chain: openChain }), changes, 409, /^Its refit has not ended\./],
    ['the bot is deleted', 'built', 'last', () => fs.writeFileSync(registryFile, JSON.stringify({ instances: {} })), changes, 404, 'Bot not found'],
    ['the registry is damaged', 'built', 'last', () => fs.writeFileSync(registryFile, '{'), changes, null, /^The instance registry \(instances\.json\) cannot be read/],
  ])('%s, a bot that is %s, at the %s look at docker: refused as the check would, nothing is stored', async (_what, kind, when, act, sent, status, text) => {
    const look = when === 'first' ? 1 : await lastLook(kind, sent);
    await running(kind);
    const { r, then, earlier } = await sendWith(look, act, sent);
    // A registry that does not read is told by check 2 with 503 and by check 13 with 409, in the same words.
    if (status === null) expect([409, 503]).toContain(r.status);
    else expect(r.status).toBe(status);
    expect(r.body.success).toBe(false);
    if (typeof text === 'string') expect(r.body.error).toBe(text);
    else expect(r.body.error).toMatch(text);
    expect(r.body).not.toHaveProperty('saved');
    expect(parts()).toEqual(then);
    if (typeof then.record === 'string') return;
    const work = stored().lastWork;
    // A work that had begun ends bad with the text of the answer; without one the earlier outcome stands.
    if (work.id !== earlier.id) expect(work).toMatchObject({ kind: 'changes', outcome: 'bad', text: r.body.error });
    else expect(work).toEqual(earlier);
  }, LONG);

  it('an operation begins: 409 by its word, and nothing is stored', async () => {
    await running();
    let release = () => {};
    let held: Promise<void> = Promise.resolve();
    const earlier = stored().lastWork;
    const before = parts();
    looks = 0;
    atLook = { look: 1, run: () => { held = containerManager.withExternalBotOp('b1', 'start', () => new Promise<void>(resolve => { release = resolve; })); } };
    try {
      const r = await request('POST', URL, JSON.stringify(changes));
      expect(atLook, 'the operation began between the check and the write').toBeNull();
      expect([r.status, r.body]).toEqual([409, { success: false, error: `B1 is being worked on (start). ${NOTHING}` }]);
      expect(parts()).toEqual(before);
      expect(stored().lastWork).toEqual(earlier);
    } finally {
      release();
      await held;
    }
  }, LONG);

  it.each(['built', 'ready image'] as const)('35: another window saves another setting and a choice meanwhile (%s): both stand beside this save', async (kind) => {
    const look = await lastLook(kind, changes);
    await running(kind);
    const { r } = await sendWith(look, () => {
      void containerManager.updateBot('b1', { envVars: { OTHER: '1' } });
      containerManager.updateInstanceDevSiteChoice('b1', 'off');
    }, changes);
    expect(r.status).toBe(200);
    expect(envManager.getEnvVars('b1')).toMatchObject({ OTHER: '1', LOG_LEVEL: 'debug', DISCORD_TOKEN: SECRET });
    expect(stored()).toMatchObject({ devSiteChoice: 'off', envVars: { OTHER: '1', LOG_LEVEL: 'debug' } });
    expect(fileText(P)).toBe(NEW_TEXT);
  }, LONG);
});

describe('M10-14C a store that refuses its write', () => {
  const changes = { settings: { LOG_LEVEL: 'debug', DISCORD_TOKEN: SECRET }, files: [changedFile] };
  const stores = () => ({ env: textOf(envFile('storage.json')), files: textOf(envFile('configFiles.json')), compose: textOf(botCompose()) });
  /** The registry write that stores the changes: the chain has left its step `save` in it. */
  const storesRecord = (name: string, b1: any) => name === 'instances.json' && !!b1?.chain && b1.chain.step !== 'save';
  const refuse = (match: (name: string, b1: any) => boolean, message = NO_SPACE) => { onWrite = (name, _data, b1) => { if (match(name, b1)) throw new Error(message); }; };
  const leftOver = () => Object.keys(onDisk()).filter(f => f.endsWith('.tmp'));

  it('39: the chain cannot be opened: 500 with the reason, no work, and the disk is as it was', async () => {
    await running();
    refuse((name, b1) => name === 'instances.json' && !!b1?.chain);
    const r = await untouched(() => send(changes));
    expect([r.status, r.body]).toEqual([500, { success: false, error: `Nothing was saved: ${NO_SPACE}.` }]);
    expect(containerManager.getBot('b1')).not.toHaveProperty('chain');
  }, LONG);

  it.each<[string, (name: string, b1: any) => boolean]>([
    ['the files store', name => name === 'configFiles.json'],
    ['the env store', name => name === 'storage.json'],
    ['the registry', storesRecord],
  ])('39: %s: 500 "Nothing was saved", the stores are as before, and the work ends bad with the text of the answer', async (_what, match) => {
    await running();
    const before = stores();
    const { envVars } = stored();
    let left = 1;
    refuse((name, b1) => match(name, b1) && left-- > 0);
    const r = await send(changes);
    expect([r.status, r.body]).toEqual([500, { success: false, error: `Nothing was saved: ${NO_SPACE}.` }]);
    expect(stores()).toEqual(before);
    expect(stored().envVars).toEqual(envVars);
    expect(leftOver()).toEqual([]);
    expect(stored()).not.toHaveProperty('chain');
    expect(stored().lastWork).toMatchObject({ kind: 'changes', by: 'person', outcome: 'bad', text: r.body.error });
    onWrite = null;
    await saved(changes);
  }, LONG);

  it.each<[string, string, string, string]>([
    ['the env store', 'storage.json', `EIO near ${SECRET} and ${KEPT}`, 'EIO near *** and ***'],
    ['the files store', 'configFiles.json', `EIO near ${NEW_TEXT}`, 'EIO near ***'],
  ])('44: %s refuses with a secret in its error: the reason has it blanked, and no line and no outcome holds it', async (_what, store, message, told) => {
    await running();
    refuse(name => name === store, message);
    const r = await send(changes);
    expect([r.status, r.body]).toEqual([500, { success: false, error: `Nothing was saved: ${told}.` }]);
    expect(stored().lastWork).toMatchObject({ outcome: 'bad', text: r.body.error });
  }, LONG);

  it('41, ruling 4: a deployed compose file that cannot be changed at a removal: the file is named, and the error that quotes it is told nowhere', async () => {
    await running();
    expect(textOf(botCompose())).toContain('LOG_LEVEL');
    const before = stores();
    const deny = () => { throw new Error(`bad line: DISCORD_TOKEN: ${KEPT}`); };
    vi.spyOn(storeFile, 'writeFileKeepingOwner').mockImplementation(deny);
    vi.spyOn(storeFile, 'stageFileKeepingOwner').mockImplementation(deny);
    const r = await send({ removed: ['LOG_LEVEL', 'DISCORD_TOKEN'], files: [changedFile] });
    expect([r.status, r.body]).toEqual([500, { success: false, error: expect.stringMatching(/^Nothing was saved: \S*docker-compose\.yml could not be changed\.$/) }]);
    expect(stores()).toEqual(before);
    expect(printed.join('\n')).toMatch(/docker-compose\.yml could not be changed/);
    expect(stored().lastWork).toMatchObject({ kind: 'changes', outcome: 'bad', text: r.body.error });
  }, LONG);

  /** Refuses the registry's save of the changes, and the second write of `store`, which would put it back. */
  function refusePutBack(store: string): void {
    let seen = 0;
    onWrite = (name, _data, b1) => {
      if (storesRecord(name, b1)) throw new Error(NO_SPACE);
      if (name === store && ++seen === 2) throw new Error('EROFS: read-only file system, open');
    };
  }

  it('40: the registry refuses, and the files cannot be put back: 500 with what is saved and what is not, true against the disk; the same request again stores the rest', async () => {
    await running();
    refusePutBack('configFiles.json');
    const sent = { ...PLAIN, files: [changedFile] };
    const r = await send(sent);
    expect([r.status, r.body.success, lists(r.body.saved), lists(r.body.notSaved)]).toEqual([500, false, lists({ files: [P] }), lists({ settings: ['LOG_LEVEL'] })]);
    expect(r.body).not.toHaveProperty('need');
    expect(r.body.error.startsWith(`Only a part of your changes is saved. Saved: ${P}. Not saved: LOG_LEVEL. The reason: ${NO_SPACE}`), r.body.error).toBe(true);
    expect(r.body.error.endsWith(' Save again.'), r.body.error).toBe(true);
    expect([fileText(P), ...plainOf()]).toEqual([NEW_TEXT, 'info', 'info']);
    expect(stored().lastWork).toMatchObject({ kind: 'changes', outcome: 'bad', text: r.body.error });
    onWrite = null;
    await saved(sent);
    expect([fileText(P), ...plainOf()]).toEqual([NEW_TEXT, 'debug', 'debug']);
  }, LONG);

  it('40, ruling 9: the env store cannot be put back: its secret is saved, its plain setting is not, since the bot gets the copy of the record; the same request again stores the rest', async () => {
    await running();
    refusePutBack('storage.json');
    const sent = { ...changes, ...WEB };
    const r = await send(sent);
    expect([r.status, r.body.success, lists(r.body.saved), lists(r.body.notSaved)])
      .toEqual([500, false, lists({ settings: ['DISCORD_TOKEN'] }), lists({ settings: ['LOG_LEVEL'], files: [P], webAuth: 'public' })]);
    expect(r.body.error).toMatch(/^Only a part of your changes is saved\. Saved: DISCORD_TOKEN\. Not saved: .*LOG_LEVEL.* Save again\.$/);
    expect(r.body.error).toContain(`The reason: ${NO_SPACE}`);
    expect([envManager.getEnvVars('b1').DISCORD_TOKEN, stored().envVars.LOG_LEVEL, fileText(P)]).toEqual([SECRET, 'info', OLD_TEXT]);
    expect(stored()).not.toHaveProperty('webAuth');
    expect(stored().lastWork).toMatchObject({ kind: 'changes', outcome: 'bad', text: r.body.error });
    onWrite = null;
    await saved(sent);
    expect([...plainOf(), fileText(P), stored().webAuth]).toEqual(['debug', 'debug', NEW_TEXT, 'public']);
  }, LONG);
});

describe('M10-14C ruling 2: the mark of the request', () => {
  const ONE = 'win-1-00000001';
  const TWO = 'win-2-00000002';
  /** What the list serves of b1 while the save works. */
  function during(): any[] {
    const seen: any[] = [];
    h.onList = () => { if (containerManager.isBotBusy('b1') === 'changes') seen.push(structuredClone(containerManager.withoutRecordSecrets(containerManager.getBot('b1')))); };
    return seen;
  }

  it('two saves with two marks: each stands on its own work in the list, during the work and after it', async () => {
    await running();
    for (const [mark, level] of [[ONE, 'debug'], [TWO, 'warn']]) {
      const seen = during();
      const { body } = await saved({ settings: { LOG_LEVEL: level }, request: mark });
      expect(seen.length).toBeGreaterThan(0);
      for (const b1 of seen) expect(b1).toMatchObject({ chain: { id: body.opId, kind: 'changes', request: mark } });
      expect(await listed()).toMatchObject({ chain: null, lastWork: { id: body.opId, request: mark } });
    }
  }, LONG);

  it('without a mark neither has the field, also after a work that had one', async () => {
    await running();
    await saved({ ...PLAIN, request: ONE });
    const seen = during();
    await saved({ settings: { LOG_LEVEL: 'warn' } });
    expect(seen.length).toBeGreaterThan(0);
    for (const b1 of seen) expect(b1.chain).not.toHaveProperty('request');
    expect((await listed()).lastWork).not.toHaveProperty('request');
  }, LONG);

  it('an outcome that is only held in memory has it, and so has that of a save that was refused by its store', async () => {
    await running();
    onWrite = (name, _data, b1) => { if (name === 'instances.json' && b1 && !b1.chain && b1.lastWork?.kind === 'changes') throw new Error(NO_SPACE); };
    const r = await send({ ...PLAIN, request: ONE });
    expect(r.status).toBe(200);
    expect(stored().lastWork.id).not.toBe(r.body.opId);
    expect((await listed()).lastWork).toMatchObject({ id: r.body.opId, request: ONE });
    onWrite = name => { if (name === 'storage.json') throw new Error(NO_SPACE); };
    expect((await send({ settings: { LOG_LEVEL: 'warn' }, request: TWO })).status).toBe(500);
    expect((await listed()).lastWork).toMatchObject({ kind: 'changes', outcome: 'bad', request: TWO });
  }, LONG);

  it.each<[string, string, boolean]>([['before the first store', 'save', false], ['after the last store', 'start', false], ['a second time, inside the run after the first cut', 'start', true]])('a save that the stop of the manager cuts %s: its outcome has the mark', async (_when, step, again) => {
    await running();
    afterWrite = (name, b1) => { if (name === 'instances.json' && b1?.chain?.step === step) cut.takeCut(); };
    const r = await send({ ...PLAIN, request: ONE });
    afterWrite = null;
    cut.putBack();
    expect(stored().chain).toMatchObject({ id: r.body.opId, step, request: ONE });
    if (again) patchRecord({ chain: { ...stored().chain, resumed: true } });
    await cut.boot();
    await cut.idle();
    const goesOn = step !== 'save' && !again;
    expect(!!stored().lastWork.waits).toBe(goesOn);
    if (goesOn) await online();
    expect(await listed()).toMatchObject({ chain: null, lastWork: { id: r.body.opId, kind: 'changes', by: 'person', outcome: goesOn ? 'good' : 'unsure', request: ONE } });
  }, LONG);

  it.each(['12345678', 'a'.repeat(64), 'AZ-az-09'])('%s is a mark', async (mark) => {
    await neverBuilt();
    await saved({ ...PLAIN, request: mark });
    expect(stored().lastWork.request).toBe(mark);
  }, LONG);

  it.each([['7 characters', '1234567'], ['65 characters', 'a'.repeat(65)], ['a space', 'win 00000001'], ['an underscore', 'win_00000001'], ['a line end behind it', '12345678\n'], ['another alphabet', 'ventaña-00001'], ['a number', 1234567890], ['null', null], ['a list', ['12345678']]])('a wrong form is refused by the name of the field, and nothing is stored: %s', async (_what, mark) => {
    await neverBuilt();
    const r = await untouched(() => send({ ...good(), request: mark }));
    expect([r.status, r.body.success]).toEqual([400, false]);
    expect(r.body.error).toMatch(/\brequest\b.*Nothing was saved\.$/s);
  }, LONG);

  it('the check route answers the same with a mark as without one', async () => {
    await running();
    const plain = await request('POST', CHECK, JSON.stringify(PLAIN));
    const marked = await request('POST', CHECK, JSON.stringify({ ...PLAIN, request: ONE }));
    expect(plain.status).toBe(200);
    expect([marked.status, marked.body]).toEqual([plain.status, plain.body]);
  }, LONG);
});

describe('M10-14C 86: a large and a damaged body', () => {
  const MB = 1024 * 1024;
  /** Two new settings files whose request is exactly this long. */
  function sized(bytes: number): string {
    const make = (a: number, b: number) => JSON.stringify({ files: [file({ path: '/app/one.json', body: SECRET + 'x'.repeat(a) }), file({ path: '/app/two.json', body: SECRET + 'x'.repeat(b) })] });
    const rest = bytes - make(0, 0).length;
    const text = make(Math.floor(rest / 2), Math.ceil(rest / 2));
    expect(Buffer.byteLength(text)).toBe(bytes);
    return text;
  }

  it('the route stands in LARGE_BODIES', () => {
    expect(LARGE_BODIES).toContainEqual({ method: 'POST', address: '/api/bots/:id/changes' });
  });

  it.each([
    ['its address', URL], ['its address in capitals', '/API/BOTS/b1/CHANGES'], ['a slash at the end', `${URL}/`], ['both', '/API/Bots/b1/Changes/'],
  ])('settings files of 1.5 MB together are stored whole (%s)', async (_what, url) => {
    await neverBuilt();
    const body = sized(1.5 * MB);
    const r = await sendRaw(body, url);
    expect([r.status, r.body.success, lists(r.body.saved).files]).toEqual([200, true, ['/app/one.json', '/app/two.json']]);
    const sent = JSON.parse(body).files;
    expect([fileText('/app/one.json') === sent[0].body, fileText('/app/two.json') === sent[1].body, fileText(P)]).toEqual([true, true, OLD_TEXT]);
  }, LONG);

  it('2.1 MB are refused with the text of the route, and nothing is stored', async () => {
    await neverBuilt();
    const r = await untouched(() => sendRaw(sized(Math.round(2.1 * MB))));
    expect([r.status, r.body]).toEqual([413, { success: false, error: TOO_LARGE }]);
    expect(printed).toEqual([]);
  }, LONG);

  it.each([
    ['cut in the middle of a typed secret', `{"settings":{"DISCORD_TOKEN":"${SECRET.slice(0, 11)}`],
    ['a value without its quotes', `{"settings":{"DISCORD_TOKEN":${SECRET}}}`],
    ['no JSON at all', SECRET],
  ])('a damaged body is refused, nothing is stored, and no piece of it is answered or logged (%s)', async (_what, body) => {
    await neverBuilt();
    const r = await untouched(() => sendRaw(body));
    expect([r.status, r.body]).toEqual([400, { success: false, error: DAMAGED }]);
    expect(printed).toEqual([]);
  }, LONG);

  it.each([['of a form', 'application/x-www-form-urlencoded'], ['of plain text', 'text/plain'], ['missing', null]])('the content type is %s: JSON is stored, and anything else is refused as damaged while a change waits', async (_what, type) => {
    await running();
    fake.upFail = /./;
    const r = await sendRaw(JSON.stringify(PLAIN), URL, type);
    fake.upFail = null;
    expect([r.status, lists(r.body.saved)]).toEqual([200, lists({ settings: ['LOG_LEVEL'] })]);
    expect(plainOf()).toEqual(['debug', 'debug']);
    expect(stored().pendingApply).toBe(true);
    const damaged = await untouched(() => sendRaw(`API_KEY=${SECRET}`, URL, type));
    expect([damaged.status, damaged.body]).toEqual([400, { success: false, error: DAMAGED }]);
    expect((await request('POST', CHECK, JSON.stringify(WEB), type)).body).toMatchObject({ need: 'build' });
  }, LONG);

  it('150 kB with another method to the address are refused as today', async () => {
    await neverBuilt();
    const before = state();
    const r = await request('PUT', URL, sized(150_000));
    expect([r.status, r.body]).toEqual([413, { success: false, error: 'The request body is over 100 KB. Nothing was changed.' }]);
    expect(state()).toEqual(before);
  }, LONG);
});

describe('M10-14C saveChanges of the terminal program', () => {
  let last: Reply | null = null;
  const client = { request: async (method: string, url: string, { body }: { body?: unknown } = {}) => (last = await request(method, url, JSON.stringify(body))) } as unknown as Client;
  /** What the one screen puts into a request, but for the choice for the dev site: this bot has none. */
  const asSent = (changes: api.BotChanges): api.BotChanges => ({ ...changes, request: 'the-mark-of-a-window' });
  const save = async (changes: api.BotChanges) => {
    const got = await api.saveChanges(client, 'b1', asSent(changes), LONG);
    await cut.idle();
    return got;
  };

  it('a 200, a 400, a 409 with its questions and a 500 with both lists come back whole', async () => {
    await running();
    const call = async (changes: api.BotChanges, status: number) => {
      const got = await save(changes);
      expect(last!.status).toBe(status);
      const { success, error, ...rest } = last!.body;
      expect(got).toEqual(success ? { ok: true, value: last!.body } : { ok: false, status, text: error, problems: [], asks: [], ...rest });
      return last!.body;
    };
    expect(await call({ settings: { WORKERS: '0' } }, 400)).toMatchObject({ success: false, problems: [{ key: 'WORKERS' }] });
    const image = fake.images[builtImages()[0]];
    const { labels } = image;
    image.labels = {};
    expect(await call({ webAuth: 'public' }, 409)).toMatchObject({ success: false, asks: [{ kind: 'version', text: WHICH_VERSION }] });
    image.labels = labels;
    let seen = 0;
    onWrite = (name, _data, b1) => {
      if ((name === 'instances.json' && b1?.chain && b1.chain.step !== 'save') || (name === 'configFiles.json' && ++seen === 2)) throw new Error(NO_SPACE);
    };
    expect(await call({ settings: { LOG_LEVEL: 'debug' }, files: [changedFile] }, 500)).toMatchObject({ success: false, saved: { files: [P] }, notSaved: { settings: ['LOG_LEVEL'] } });
    onWrite = null;
    expect(await call({ settings: { LOG_LEVEL: 'debug' } }, 200)).toMatchObject({ success: true, opId: expect.stringMatching(UUID) });
    expect(await listed()).toMatchObject({ lastWork: { id: last!.body.opId, request: 'the-mark-of-a-window' } });
  }, LONG);

  it('checkChanges: what the save needs, and nothing is stored', async () => {
    await running();
    const before = state();
    expect(await api.checkChanges(client, 'b1', { settings: { LOG_LEVEL: 'debug' }, removed: ['DISCORD_TOKEN'] }, LONG)).toEqual({
      ok: true, value: { success: true, need: 'start', starts: true, because: [], version: 'kept', asks: [], waits: false, text: 'Saving restarts B1. It is offline while it restarts.' },
    });
    expect(state()).toEqual(before);
  }, LONG);

  it('a save that is refused for a wrong value names it, one for a name that only the manager writes says so, and nothing is stored', async () => {
    await running();
    const before = state();
    expect(await save({ settings: { LOG_LEVEL: 'debug', WORKERS: '0' } })).toEqual({
      ok: false, status: 400, text: `Workers takes a whole number from 1 to 9. ${NOTHING}`, problems: [{ key: 'WORKERS', text: 'Workers takes a whole number from 1 to 9.' }], asks: [],
    });
    expect(await save({ settings: { BOT_ID: 'b2' } })).toEqual({
      ok: false, status: 400, text: `The setting BOT_ID can't be saved: only the manager writes it. ${NOTHING}`, problems: [], asks: [],
    });
    expect(state()).toEqual(before);
  }, LONG);

  it('a save that broke off in its store comes back as one of which the manager can not confirm what is saved', async () => {
    await running();
    vi.spyOn(containerManager, 'storeChanges').mockImplementationOnce(() => { throw new Error('the disk went away'); });
    expect(await save(PLAIN)).toEqual({ ok: false, status: 500, text: "Can't confirm which of your changes are saved: the disk went away.", problems: [], asks: [], unsure: true });
    const { chain, failedWork, activeOp, lastWork } = await listed();
    expect([chain, failedWork ?? null, activeOp]).toEqual([null, null, null]);
    expect(lastWork).toMatchObject({
      kind: 'changes', outcome: 'bad', request: 'the-mark-of-a-window', text: "Can't confirm which of your last changes to B1 are saved: the disk went away. Open its settings and save again what is missing.",
    });
    expect(lastWork.waits).toBeUndefined();
    expect(lastWork.steps.map((s: any) => [s.id, s.state])).toEqual([['save', 'failed']]);
  }, LONG);

  it('a save that its store refused leaves a failed work with the text of the answer and the mark', async () => {
    await running();
    onWrite = (name, _data, b1) => { if (name === 'instances.json' && b1?.chain && b1.chain.step !== 'save') throw new Error(NO_SPACE); };
    const got = await save(PLAIN);
    onWrite = null;
    expect(got).toMatchObject({ ok: false, status: 500, problems: [], asks: [] });
    const { chain, failedWork, activeOp, lastWork } = await listed();
    expect([chain, failedWork ?? null, activeOp]).toEqual([null, null, null]);
    expect(lastWork).toMatchObject({ kind: 'changes', outcome: 'bad', request: 'the-mark-of-a-window', text: (got as { text: string }).text });
    expect(lastWork.text).toMatch(/^Nothing was saved: /);
    expect(lastWork.waits).toBeUndefined();
    expect(lastWork.steps.map((s: any) => [s.id, s.state])).toEqual([['save', 'failed']]);
  }, LONG);
});
