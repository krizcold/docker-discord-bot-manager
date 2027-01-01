import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-16C, Try again (POST /api/bots/:id/add/again) and the form sent again (POST /api/bots/add) as their caller sees them,
// asked over the manager's local socket: cases 29, 43, 46, 49, 50 and 54 of the sheet, the mark of a request, the events, and
// a form filled from what the manager serves, with computer 1's rulings on the open points. The rig is that of
// m10-16-check.test.ts: the real app, stores, containerManager and source manager over nm72-fake.ts with a real git clone.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-16-again-route-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    /** Awaited whenever the deployment mode is asked for; what it throws is the detector's error. */
    onMode: null as null | (() => void | Promise<void>),
    /** Rows that the app of the modular bot declares beside its own. */
    rows: [] as Array<Record<string, unknown>>,
  };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => { await h.onMode?.(); return h.mode; },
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
vi.mock('../../src/config/appCapabilities', async (o) => {
  const caps: any = await (await import('./nx5-nosave')).capsWithoutSaveOrder(await o());
  return { ...caps, findAppCapabilities: (url: string) => { const c = caps.findAppCapabilities(url); return c?.wizardFields ? { ...c, wizardFields: [...c.wizardFields, ...h.rows] } : c; } };
});
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => ({ ok: true, status: 200, body: { success: true, saved: true, restarting: true } }),
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));
vi.mock('../../src/instance/setAside', async (o) => ({ ...(await o<typeof import('../../src/instance/setAside')>()), noStartCause: async () => null }));

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { format, inspect } from 'util';
import { logCollectors } from '../../src/build/logCollector';
import { Client } from '../../src/cli/client';
import * as api from '../../src/cli/tui/api';
import { named } from '../../src/cli/tui/one/words';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { chainOpenText } from '../../src/instance/chain';
import { MAINTENANCE_TIMING, resetMaintenanceState } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import { loadVault } from '../../src/webui/routes/vault';
import { createServers } from '../../src/webui/server';
import { fake as fakeManager, noAnswer, ok, refused as refusal } from './m2-fake';
import { COMPANION_URL, FLEET_DB, m, resetMigrate, SETTLED, SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { cutBench } from './nm86-cut';
import { git, goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const cut = cutBench(h);

const LONG = 90_000;
const NAME = 'Community Bot';
const IMAGE = 'example/bot:1';
const FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1a01';
const ADD = '/api/bots/add';
const againUrl = (id: string) => `/api/bots/${id}/add/again`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADDED = 'Nothing was added.';
const CHANGED = 'Nothing was changed.';
const NO_ROOM = 'ENOSPC: no space left on device, write';
const MARK = 'window-1-request-7';
/** The first stands in every secret and file text of the first form, the second in those of a changed one; no piece of either may come back, be pushed or reach a log. */
const SECRET = 'q7Zk4Wx9Jv2Rb8Ty';
const NEW = 'h3Nd6Ls5Gp1Mc0Vf';
const NUL = String.fromCharCode(0);
const HALF = String.fromCharCode(0xd83d);
const P = '/app/settings.conf';
const EXTRA = '/app/extra.json';
const FILE = { path: P, body: `colour = red\nwebhook = ${SECRET}\n`, readOnly: true, enabled: true };
const REPO = { name: 'Extras', url: 'https://github.com/x/extras', branch: 'main', githubToken: `ghp_${SECRET}` };
const VARS = { DATA_BACKEND: 'file', LOG_LEVEL: 'info', DISCORD_TOKEN: SECRET };
/** A name that K5 takes for a pasted secret. */
const LIKE_SECRET = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY';

const WORKED_ON = (word = 'adding') => `${NAME} is being worked on (${word}). ${CHANGED}`;
const DONE = `${NAME} was added already. Change it in its settings.`;
const MIXED = "Can't confirm that all of the changed form was saved. Send the form again.";
const SET_TO = (state: string) => `${NAME} is set to ${state}. Press Start first; what is still missing of the add can be tried again after that. ${CHANGED}`;
const ANOTHER_SOURCE = `This form belongs to ${NAME}, whose code comes from another address. Open a new form for the other address. ${CHANGED}`;
const NO_VALUE = (key: string, end = CHANGED) => `The manager has no value for ${key} any more; type it again. ${end}`;
const NO_TOKEN = (name: string, end = CHANGED) => `The manager has no readable token for the module repository ${name} any more; type it again. ${end}`;
const KEEP_UNKNOWN = (end = CHANGED) => `The form could not be read: keep names a setting that the bot does not have. ${end}`;
/** A refusal of another route with the ending of this one, unless it says so itself. */
const ended = (text: string) => (/nothing was changed\.?$/i.test(text) ? text : `${text}${/[.!?]$/.test(text) ? '' : '.'} ${CHANGED}`);

type Form = Record<string, any>;
/** A whole form of a bot that keeps its data in files, so that no build makes a database. */
const whole = (over: Form = {}): Form => ({ form: FORM, sourceId: 'src1', name: NAME, vars: { ...VARS }, files: [{ ...FILE }], repositories: [{ ...REPO }], ...over });
const withVars = (vars: Record<string, unknown>, over: Form = {}): Form => whole({ vars: { ...VARS, ...vars }, ...over });
/** The same form with other secrets, another text and another token. */
const changed = (over: Form = {}): Form => whole({
  vars: { ...VARS, LOG_LEVEL: 'debug', DISCORD_TOKEN: NEW }, files: [{ ...FILE, body: `colour = blue\nwebhook = ${NEW}\n` }], repositories: [{ ...REPO, githubToken: `ghp_${NEW}` }], ...over,
});
const ofImage = (over: Form = {}): Form => ({ form: FORM, sourceId: 'img1', name: NAME, vars: { LOG_LEVEL: 'info', DISCORD_TOKEN: SECRET }, files: [{ ...FILE }], ...over });

// ─── The request, and what the manager does during it ───

type Reply = { status: number; body: any; text: string };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-16-again-route-${process.pid}` : path.join(h.dir, 'manager.sock');
const client = new Client({ socketPath });
let servers: ReturnType<typeof createServers>;
let frames: string[] = [];
let printed: string[] = [];
/** Called once, as an answer of one of the two routes goes out. */
let atAnswer: null | (() => void) = null;

function request(method: string, url: string, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) };
    const req = http.request({ socketPath, method, path: url, agent: false, headers }, (res) => {
      let text = '';
      res.setEncoding('utf-8');
      res.on('data', (c) => { text += c; });
      res.on('error', reject);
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
const send = (method: string, url: string, body: unknown) => request(method, url, JSON.stringify(body));
const post = (form: unknown): Promise<Reply> => send('POST', ADD, form);
const again = (id: string, body?: unknown): Promise<Reply> => request('POST', againUrl(id), body === undefined ? undefined : JSON.stringify(body));
const listed = async (id: string): Promise<any> => (await request('GET', '/api/bots')).body.bots.find((b: any) => b.id === id);

/** The health of the bots is pushed by a timer of its own. */
const pushed = (type?: string): Array<{ type: string; data: any }> => frames.map(f => JSON.parse(f)).filter(f => (type ? f.type === type : f.type !== 'bot:health'));
const leaks = (text: string): string[] => [SECRET, NEW].flatMap(secret => Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).filter(piece => text.includes(piece)));

// ─── The disk ───

const registryFile = path.join(h.dir, 'instances.json');
const sourcesFile = path.join(h.dir, 'sources.json');
const botsDir = path.join(h.dir, 'bots');
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);
const bots = (): Record<string, any> => JSON.parse(textOf(registryFile) ?? '{"instances":{}}').instances;
const stored = (id: string): any => bots()[id];
const storeOf = (id: string, name: 'storage.json' | 'configFiles.json') => path.join(botsDir, id, 'env', name);
const patch = (id: string, over: Record<string, unknown>) => bench.patchRecord(over, id);
/** This .env.example is part of the source's newest commit: a build sets the clone to that one. */
function commitExample(text: string): void {
  git(bench.origin, 'reset', '-q', '--hard', bench.commits.from);
  fs.writeFileSync(path.join(bench.origin, '.env.example'), text);
  git(bench.origin, 'add', '.');
  git(bench.origin, 'commit', '-q', '-m', 'the settings of a case');
  git(h.repo, 'fetch', '-q', 'origin');
  git(h.repo, 'reset', '-q', '--hard', 'origin/main');
}
/** A folder in the place of a file: it is there and does not read. */
const unreadable = (name: string) => {
  fs.rmSync(path.join(h.repo, name), { force: true });
  fs.mkdirSync(path.join(h.repo, name));
};
/** Every file of the manager's folder by its bytes and the time of its last write; the git origin of the test is none of it. */
function onDisk(dir = h.dir, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (dir === h.dir && (entry.name === 'origin' || entry.name === 'template')) continue;
    if (entry.isDirectory()) { out[path.relative(h.dir, file)] = 'folder'; onDisk(file, out); }
    else if (entry.isFile()) out[path.relative(h.dir, file)] = `${fs.statSync(file).mtimeMs} ${fs.readFileSync(file, 'base64')}`;
  }
  return out;
}
/** What the manager writes about the bot and its works, where a secret stands encrypted or not at all. */
const records = (): string => ['instances.json', 'active-ops.json'].map(name => textOf(path.join(h.dir, name)) ?? '')
  .concat(Object.entries(onDisk()).filter(([file]) => file.startsWith('work-logs')).map(([, text]) => Buffer.from(text.split(' ')[1] ?? '', 'base64').toString('utf-8'))).join('\n');

/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|volume (rm|create)|network (rm|create)|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;

/** Nothing at all is written, no event goes out, no work begins, docker is only asked, and no text has a piece of a secret. */
async function untouched(act: () => Promise<Reply>): Promise<Reply> {
  const state = () => ({ disk: onDisk(), busy: Object.keys(bots()).map(id => containerManager.isBotBusy(id)), containers: structuredClone(fake.containers), images: structuredClone(fake.images) });
  const before = state();
  const calls = fake.calls.length;
  const told = pushed().length;
  const r = await act();
  expect({ ...state(), status: r.status, body: r.body }).toEqual({ ...before, status: r.status, body: r.body });
  expect(fake.calls.slice(calls).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
  expect(pushed().slice(told)).toEqual([]);
  expect([leaks(r.text), leaks(printed.join('\n'))]).toEqual([[], []]);
  return r;
}
/** The request is refused with this whole answer, which names the bot, and nothing is stored. */
async function refused(act: () => Promise<Reply>, id: string, status: number, error: unknown, more: Record<string, unknown> = {}): Promise<Reply> {
  const r = await untouched(act);
  expect([r.status, r.body]).toEqual([status, { success: false, id, error, ...more }]);
  return r;
}
/** The form that has a bot is refused with all of these problems at once. */
async function refusedFor(form: unknown, id: string, problems: Array<[key: string, text: string]>): Promise<void> {
  const r = await untouched(() => post(form));
  const sorted = (list: Array<{ key: string; text: string }> = []) => [...list].sort((a, b) => a.key.localeCompare(b.key));
  expect([r.status, r.body]).toEqual([400, { success: false, id, error: expect.any(String), problems: expect.any(Array) }]);
  expect(sorted(r.body.problems)).toEqual(sorted(problems.map(([key, text]) => ({ key, text }))));
  expect(r.body.error).toBe(`${r.body.problems.map((p: any) => p.text).join(' ')} ${CHANGED}`);
}

const noLeaks = (r: Reply) => expect([leaks(r.text), leaks(frames.join('\n')), leaks(printed.join('\n'))]).toEqual([[], [], []]);
/** A new bot of this form, with the whole answer. */
async function added(form: unknown = whole()): Promise<string> {
  const r = await post(form);
  expect([r.status, r.body]).toEqual([200, { success: true, id: expect.stringMatching(UUID), name: NAME, opId: expect.stringMatching(UUID), again: false }]);
  noLeaks(r);
  return r.body.id;
}
/** The request goes on with this bot: the whole answer, and no piece of a secret in it, in a push or in the log. Answers the id of the work. */
async function goesOn(reply: Reply | Promise<Reply>, id: string): Promise<string> {
  const r = await reply;
  expect([r.status, r.body]).toEqual([200, { success: true, id, name: NAME, opId: expect.stringMatching(UUID), again: true }]);
  noLeaks(r);
  return r.body.opId;
}
const idle = (id: string) => vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 60_000, interval: 5 });
const buildBreaks = () => { fake.buildFail = () => 'the build broke'; };
const buildWorks = () => { fake.buildFail = null; };
/** A bot whose add is not done: its build failed. */
async function failed(form: unknown = whole()): Promise<string> {
  const id = await added(form);
  await idle(id);
  expect(stored(id)).toMatchObject({ adding: { vars: expect.any(Array) }, lastWork: { kind: 'add', outcome: 'bad' } });
  expect(stored(id)).not.toHaveProperty('chain');
  return id;
}
const waits = (id: string) => !!stored(id)?.onlineWait;
async function online(id: string): Promise<void> {
  expect(waits(id), 'the bot is waited for').toBe(true);
  // Repeated, since a report of the millisecond in which the wait began does not count.
  for (const until = performance.now() + 10_000; waits(id) && performance.now() < until;) {
    recordReport(id, 'online');
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(waits(id)).toBe(false);
}
/** A bot whose add ended well. */
async function finished(form: unknown = whole()): Promise<string> {
  buildWorks();
  const id = await added(form);
  await idle(id);
  await online(id);
  expect(stored(id)).not.toHaveProperty('adding');
  buildBreaks();
  return id;
}

/** Holds everyone who asks for the deployment mode from now on, until `open`; `release` lets those who ask later through at once. */
function holdMode() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const held = { count: 0 };
  h.onMode = () => { held.count++; return gate; };
  return { open, release: () => { h.onMode = null; }, reached: (count = 1) => vi.waitFor(() => expect(held.count).toBeGreaterThanOrEqual(count), { timeout: 30_000, interval: 5 }) };
}
/** Runs `act` while the work that the next answer begins stands at the start of its build. */
async function whileItRuns<T>(ask: () => Promise<Reply>, act: (r: Reply) => Promise<T>): Promise<T> {
  let hold: ReturnType<typeof holdMode> | undefined;
  atAnswer = () => { hold = holdMode(); };
  try {
    const r = await ask();
    if (r.status === 200) await hold!.reached();
    // The list asks for the mode as well.
    hold?.release();
    return await act(r);
  } finally {
    h.onMode = null;
    hold?.open();
  }
}
/** Sends these requests, lets `meanwhile` run while each waits for the deployment mode, and answers them. */
async function inTheWait(asks: Array<() => Promise<Reply>>, meanwhile: () => Promise<unknown>, answers: (replies: Array<Promise<Reply>>, open: () => void) => Promise<unknown>): Promise<void> {
  const hold = holdMode();
  const replies = asks.map(ask => ask());
  try {
    await Promise.race([hold.reached(asks.length), ...replies.map(async (reply) => { const r = await reply; throw new Error(`answered before it asked for the deployment mode: ${r.status} ${r.text}`); })]);
    hold.release();
    await meanwhile();
    await answers(replies, hold.open);
  } finally {
    h.onMode = null;
    hold.open();
    await Promise.allSettled(replies);
  }
}

/** src1 is the modular bot, whose clone is a real one, src2 the same app at another address; img1 is a ready image. */
function writeSources(ids = ['src1', 'src2', 'img1']): void {
  const src1 = { id: 'src1', url: SMDB, branch: 'main', lastCommitHash: bench.commits.from, autoUpdate: false, composeName: null, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z' };
  const img1 = { ...src1, id: 'img1', sourceType: 'docker-image', imageRef: IMAGE, url: '', branch: '', lastCommitHash: null, lastChecked: null };
  const all: Record<string, unknown> = { src1, src2: { ...src1, id: 'src2', url: `${SMDB}-fork` }, img1 };
  fs.writeFileSync(sourcesFile, JSON.stringify({ sources: Object.fromEntries(ids.map(id => [id, all[id]])) }));
}
const row = (over: Record<string, unknown> & { key: string }) =>
  ({ displayLabel: over.key, description: '', defaultValue: '', required: false, source: 'compose', sensitive: false, autoWired: false, group: 'Rows of the case', ...over });

const screen = { readyState: 1, send: (text: string) => { frames.push(text); } };

beforeAll(async () => {
  bench.makeOrigin();
  servers = createServers();
  servers.local.prependListener('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.method !== 'POST' || !(req.url === ADD || req.url?.endsWith('/add/again'))) return;
    const end = res.end.bind(res) as (...args: unknown[]) => http.ServerResponse;
    res.end = ((...args: unknown[]) => { const run = atAnswer; atAnswer = null; run?.(); return end(...args); }) as typeof res.end;
  });
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
}, LONG);
beforeEach(() => {
  frames = [];
  atAnswer = null;
  Object.assign(h, { onMode: null, rows: [] });
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  resetMigrate();
  // A case can leave a folder there in the place of a file.
  fs.rmSync(h.repo, { recursive: true, force: true });
  bench.reset();
  writeSources();
  cut.forgetCut();
  resetMaintenanceState();
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{json .Config.Env}}') ? { code: 0, out: '[]', err: '' } : undefined);
  buildBreaks();
  for (const left of fs.readdirSync(h.dir)) if (['work-logs', 'active-ops.json', 'vault.json'].includes(left) || left.includes('.corrupt-')) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  printed = [];
  (servers.wss.clients as Set<unknown>).add(screen);
});
afterEach(async () => {
  h.onMode = null;
  atAnswer = null;
  for (const id of Object.keys(bots())) {
    await idle(id);
    containerManager.endOnlineWait(id, 'next case');
    forgetReport(id);
    logCollectors.remove(id);
  }
  (servers.wss.clients as Set<unknown>).delete(screen);
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  cut.removeCut();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ─── The cases ───

describe('the answer of both, and their events', () => {
  const asks: Array<[string, (id: string) => Promise<Reply>]> = [['Try again', id => again(id)], ['the same form', () => post(whole())], ['a changed form', () => post(changed())]];

  it.each(asks)('%s: 200 with the same bot, one bot:updated that shows the work, and no bot:created', async (_what, ask) => {
    const id = await failed();
    const before = stored(id);
    frames = [];
    const opId = await whileItRuns(() => ask(id), async (r) => {
      const work = await goesOn(r, id);
      expect(pushed('bot:updated').map(f => [f.data.id, f.data.activeOp, f.data.chain?.id, f.data.chain?.kind, f.data.chain?.step])).toEqual([[id, 'add', work, 'add', 'build']]);
      expect(pushed('bot:created')).toEqual([]);
      const bot = await listed(id);
      expect(bot).toMatchObject({ activeOp: 'add', chain: { id: work, kind: 'add', step: 'build' }, adding: { files: [P], source: 'src1' } });
      expect([...bot.adding.vars].sort()).toEqual(Object.keys(VARS).sort());
      expect([!!bot.adding.mixed, 'partly' in bot.adding]).toEqual([false, false]);
      return work;
    });
    await idle(id);
    expect(stored(id)).toMatchObject({ addForm: FORM, createdAt: before.createdAt, lastWork: { id: opId, kind: 'add', outcome: 'bad' } });
    expect([Object.keys(bots()), pushed('bot:created'), stored(id).chain]).toEqual([[id], [], undefined]);
  }, LONG);

  it.each(asks.slice(0, 2))('%s on a bot from an image', async (what, ask) => {
    fake.upFail = / up /;
    const id = await failed(ofImage());
    await goesOn(what === 'Try again' ? ask(id) : post(ofImage()), id);
    await idle(id);
    expect(Object.keys(bots())).toEqual([id]);
  }, LONG);

  it('Try again ends the add once the bot is online', async () => {
    const id = await failed();
    buildWorks();
    const opId = await goesOn(again(id), id);
    await idle(id);
    await online(id);
    expect(stored(id).lastWork).toMatchObject({ id: opId, kind: 'add', outcome: 'good', text: `${NAME} was added and started. It is online.` });
    expect(stored(id)).not.toHaveProperty('adding');
    expect((await listed(id)).adding).toBeNull();
  }, LONG);

  it('a build that prints the secrets of both forms: none of them in an answer, an event, the list, the log or a record', async () => {
    const id = await failed();
    fake.buildFail = () => `the build broke at ghp_${SECRET} with webhook = ${SECRET} and ghp_${NEW} with webhook = ${NEW}`;
    frames = [];
    let lines!: Promise<Reply>;
    await whileItRuns(() => post(changed()), async (r) => {
      await goesOn(r, id);
      // It ends with the work, which goes on once this has returned.
      lines = request('GET', `/api/bots/${id}/build-logs`);
    });
    const stream = await lines;
    expect(stream.text).toContain('the build broke at');
    await idle(id);
    expect(envManager.getEnvVars(id).DISCORD_TOKEN).toBe(NEW);
    expect(stored(id).lastWork).toMatchObject({ kind: 'add', outcome: 'bad', text: expect.stringContaining('the build broke at') });
    const told = [stream.text, (await request('GET', '/api/bots')).text, (await request('GET', `/api/bots/${id}/work-log`)).text, (await request('GET', `/api/bots/${id}/env`)).text, frames.join('\n'), printed.join('\n'), records()];
    expect(told.map(leaks)).toEqual(told.map(() => []));
  }, LONG);
});

describe('46: the refusals of both for the state of the bot', () => {
  const FORMS: Array<[string, () => Form]> = [
    ['the same form', () => whole()], ['a changed form with keep', () => changed({ vars: { DATA_BACKEND: 'file' }, keep: ['DISCORD_TOKEN'], request: MARK })],
    ['a damaged form', () => ({ form: FORM, name: 5, vars: [], files: 'none', bogus: SECRET })],
  ];
  /** Every form and Try again get this refusal, the forms also while nothing else answers, so that a lost answer is settled. */
  async function bothRefused(id: string, text: string): Promise<void> {
    for (const [, form] of FORMS) await refused(() => post(form()), id, 409, text);
    await refused(() => again(id), id, 409, text);
    await refused(() => again(id, { request: MARK }), id, 409, text);
    const { onMode } = h;
    h.onMode = () => { throw new Error('the mode is not known'); };
    const key = vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('the key file is damaged');
    writeSources(['img1']);
    try {
      for (const [, form] of FORMS) await refused(() => post(form()), id, 409, text);
    } finally {
      h.onMode = onMode;
      key.mockRestore();
      writeSources();
    }
  }

  it('the add ended well', async () => {
    await bothRefused(await finished(), DONE);
  }, LONG);

  it('ruling 7: the work runs, also for the request that began it, whose mark the list has', async () => {
    const id = await failed();
    const form = changed({ request: MARK });
    await whileItRuns(() => post(form), async (r) => {
      const opId = await goesOn(r, id);
      await refused(() => post(form), id, 409, WORKED_ON());
      for (const [, other] of FORMS) await refused(() => post(other()), id, 409, WORKED_ON());
      expect((await listed(id)).chain).toMatchObject({ id: opId, request: MARK });
      await refused(() => again(id), id, 409, WORKED_ON());
      await refused(() => again(id, { request: MARK }), id, 409, WORKED_ON());
    });
  }, LONG);

  it('a chain waits that nobody runs', async () => {
    const id = await failed();
    const chain = { id: '5b0c7a10-5b1d-4c3e-9a77-0d4f6b8e1a09', kind: 'add', step: 'build', startedAt: new Date().toISOString(), before: { state: 'running' as const, ran: false } };
    patch(id, { chain });
    await bothRefused(id, chainOpenText(chain));
  }, LONG);

  it.each([['Off', 'off'], ['Maintenance', 'maintenance']])('the bot is set to %s', async (word, state) => {
    const id = await failed();
    patch(id, { maintenance: { ...SETTLED, state, message: '', hook: 'none', login: 'not-managed', savedByBot: null, orderedAt: new Date().toISOString() } });
    await bothRefused(id, SET_TO(word));
  }, LONG);

  it.each<[string, Record<string, unknown>]>([
    ['a Delete of it did not finish', { lane: { op: 'delete', id: '5b0c7a10-5b1d-4c3e-9a77-0d4f6b8e1a0a', wasRunning: false, keepData: true, startedAt: '2026-12-31T00:00:00.000Z', interrupted: true } }],
    ['the removal of its database did not finish', { fleetDb: { ...FLEET_DB, retiringAt: '2026-12-31T00:00:00.000Z' } }],
    ['the bot is owed a database list, which refuses a build', { fleetDbReplica: { containerName: 'x-replica', volume: 'x-replica-data', slot: 'x', primaryHost: 'db.example.test', primaryPort: 5432, certHost: 'x-replica' } }],
  ])('a preflight of the start or of the build: %s', async (_what, over) => {
    const id = await failed();
    patch(id, over);
    const text = (containerManager.startPreflightRefusal(id) ?? containerManager.buildPreflightRefusal(id))?.error;
    expect(text, 'the record of the case is refused').toEqual(expect.any(String));
    await refused(() => post(whole()), id, 409, ended(text!));
    await refused(() => again(id), id, 409, ended(text!));
  }, LONG);

  it('a preflight that refuses a build alone: the form and a Try again that builds are refused, and one that only starts is not', async () => {
    const id = await failed();
    const build = vi.spyOn(containerManager, 'buildPreflightRefusal').mockReturnValue({ success: false, error: 'This bot can not be built now' });
    await refused(() => post(whole()), id, 409, `This bot can not be built now. ${CHANGED}`);
    await refused(() => again(id), id, 409, `This bot can not be built now. ${CHANGED}`);
    build.mockRestore();
    buildWorks();
    fake.upFail = / up /;
    await goesOn(again(id), id);
    await idle(id);
    vi.spyOn(containerManager, 'buildPreflightRefusal').mockReturnValue({ success: false, error: 'This bot can not be built now' });
    const r = await again(id);
    expect([r.status, r.body.again]).toEqual([200, true]);
    await idle(id);
    expect(stored(id).lastWork.text).toContain('could not be started');
  }, LONG);

  it('no such bot, for Try again: 404 without an id', async () => {
    await failed();
    const r = await untouched(() => again('5b0c7a10-5b1d-4c3e-9a77-0d4f6b8e1a0b'));
    expect([r.status, r.body]).toEqual([404, { success: false, error: expect.toBeOneOf(['Bot not found', `Bot not found. ${CHANGED}`]) }]);
  }, LONG);

  it('the list of the bots does not read, and the manager shuts down: the gates of the routes answer', async () => {
    const id = await failed();
    const shutdown = vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true);
    for (const ask of [() => post(whole()), () => again(id)]) {
      const r = await untouched(ask);
      expect([r.status, r.body]).toEqual([503, { success: false, error: containerManager.SHUTDOWN_REFUSAL }]);
    }
    shutdown.mockRestore();
    const text = textOf(registryFile)!;
    fs.writeFileSync(registryFile, '{"cut":');
    // The first look takes a copy of the damaged file.
    const fault = containerManager.registryFault();
    try {
      for (const ask of [() => post(whole()), () => again(id)]) {
        const r = await ask();
        expect([r.status, r.body]).toEqual([503, { success: false, broken: true, error: fault }]);
      }
      expect(textOf(registryFile)).toBe('{"cut":');
    } finally {
      fs.writeFileSync(registryFile, text);
    }
  }, LONG);
});

describe('46: a mixed bot', () => {
  /** A changed form whose manager stops right after the new values are stored. */
  async function mixed(): Promise<string> {
    const id = await failed();
    const write = storeFile.writeFileAtomic;
    const spy = vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, ...rest) => {
      write(file, ...rest);
      if (path.basename(String(file)) === 'storage.json') cut.takeCut();
    });
    await goesOn(post(changed()), id);
    await idle(id);
    spy.mockRestore();
    cut.putBack();
    await cut.boot();
    await idle(id);
    expect([envManager.getEnvVars(id).DISCORD_TOKEN, stored(id).envVars.LOG_LEVEL, stored(id).chain]).toEqual([NEW, 'info', undefined]);
    frames = [];
    return id;
  }

  it('the list says so, Try again is refused, and the form sent again makes it whole', async () => {
    const id = await mixed();
    const { adding } = await listed(id);
    expect(adding).toMatchObject({ files: [P], source: 'src1', mixed: true });
    expect(Object.keys(adding).sort()).toEqual(['files', 'mixed', 'source', 'vars']);
    await refused(() => again(id), id, 409, MIXED);
    await refused(() => again(id, { request: MARK }), id, 409, MIXED);
    await goesOn(post(changed()), id);
    await idle(id);
    expect(!!(await listed(id)).adding.mixed).toBe(false);
    expect([envManager.getEnvVars(id), stored(id).envVars]).toEqual([changed().vars, { DATA_BACKEND: 'file', LOG_LEVEL: 'debug' }]);
    await goesOn(again(id), id);
  }, LONG);

  it('each event of a mixed bot carries the mark too', async () => {
    const id = await mixed();
    containerManager.broadcastBotUpdated(id);
    expect(pushed('bot:updated').map(f => f.data.adding.mixed)).toEqual([true]);
  }, LONG);
});

describe('K1: the new fields', () => {
  const shape = (field: string, end: string) => `The form could not be read: ${field} has the wrong type. ${end}`;
  const repository = (over: Form) => ({ repositories: [{ name: REPO.name, url: REPO.url, branch: 'main', ...over }] });
  const WRONG: Array<[string, Form, string]> = [
    ['keep that is no list', { keep: 'DISCORD_TOKEN' }, 'keep'],
    ['keep that is null', { keep: null }, 'keep'],
    ['a name in keep that is no text', { keep: ['DISCORD_TOKEN', 5] }, 'keep'],
    ['keepToken that is false', repository({ keepToken: false }), 'repositories.keepToken'],
    ['keepToken that is a text', repository({ keepToken: 'true' }), 'repositories.keepToken'],
    ['a request that is a number', { request: 12345678 }, 'request'],
    ['a request of 7 letters', { request: 'abcdefg' }, 'request'],
    ['a request of 65 letters', { request: 'a'.repeat(65) }, 'request'],
    ['a request with another character', { request: 'window_1_request' }, 'request'],
  ];

  it.each(WRONG)('%s: refused in a new add and for a form with a bot', async (_what, over, field) => {
    const r = await untouched(() => post(whole(over)));
    expect([r.status, r.body]).toEqual([400, { success: false, error: shape(field, ADDED) }]);
    const id = await failed();
    await refused(() => post(whole(over)), id, 400, shape(field, CHANGED));
  }, LONG);

  it.each<[string, unknown]>([['a number', { request: 12345678 }], ['7 letters', { request: 'abcdefg' }], ['65 letters', { request: 'a'.repeat(65) }], ['another character', { request: 'window_1_request' }], ['null', { request: null }]])('the body of add/again with a wrong request: %s', async (_what, body) => {
    const id = await failed();
    await refused(() => again(id, body), id, 400, `The request could not be read: request has the wrong type. ${CHANGED}`);
  }, LONG);

  it('the body of add/again can be empty, an empty object, or the mark of 8 and of 64 characters', async () => {
    const id = await failed();
    for (const body of [undefined, {}, { request: 'abcd-123' }, { request: 'a'.repeat(64) }]) {
      await goesOn(again(id, body), id);
      await idle(id);
    }
  }, LONG);

  it('keep and keepToken in a new add: nothing is stored yet, so there is nothing to keep', async () => {
    const r = await untouched(() => post(whole({ vars: { DATA_BACKEND: 'file' }, keep: ['DISCORD_TOKEN'] })));
    expect([r.status, r.body]).toEqual([409, { success: false, error: NO_VALUE('DISCORD_TOKEN', ADDED) }]);
    const t = await untouched(() => post(whole(repository({ keepToken: true }))));
    expect([t.status, t.body]).toEqual([409, { success: false, error: NO_TOKEN('Extras', ADDED) }]);
  }, LONG);

  it('a pasted secret in keep is not quoted, in a new add and for a form with a bot', async () => {
    const quotes = (r: Reply) => [r.text, printed.join('\n'), frames.join('\n')].filter(text => text.includes(LIKE_SECRET));
    const r = await untouched(() => post(whole({ keep: [LIKE_SECRET] })));
    expect([r.status, r.body, quotes(r)]).toEqual([expect.toBeOneOf([400, 409]), { success: false, error: KEEP_UNKNOWN(ADDED) }, []]);
    const id = await failed();
    for (const name of [LIKE_SECRET, 'MTk4NzY1.Qv7Lw2.XrT9pZbK4mN8cD3f', '1234567890123456789012']) {
      const told = await untouched(() => post(whole({ keep: [name] })));
      expect([told.status, told.body, told.text.includes(name), printed.join('\n').includes(name)]).toEqual([expect.toBeOneOf([400, 409]), { success: false, id, error: KEEP_UNKNOWN() }, false, false]);
    }
  }, LONG);
});

describe('the checks of a form that has a bot: each ends with "Nothing was changed." and names the bot', () => {
  const needed = (key: string, label = key): [string, string] => [key, `${label} is needed.`];
  const SECOND: Form = { vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'info' } };

  it.each<[string, Form, number, string]>([
    ['K1, a wrong type', { name: 5 }, 400, 'The form could not be read: name has the wrong type.'],
    ['K1, a file without a text', { files: [{ path: P }] }, 400, 'The form could not be read: files.body has the wrong type.'],
    ['K1, an unknown field', { bogus: SECRET }, 400, 'The form could not be read: the manager does not know its field bogus.'],
    ['a name in secrets that is not in vars', { secrets: ['PIN'] }, 400, 'The form could not be read: secrets names a setting that is not in vars.'],
    ['K5, a hyphen in a name', { vars: { ...SECOND.vars, 'my-key': 'x' } }, 400, 'The name of setting 3 has a character that is not a letter, a digit or "_", or begins with a digit.'],
    ['K5, a name that looks like a secret', { vars: { ...SECOND.vars, [LIKE_SECRET]: 'x' } }, 400, 'The name of setting 3 looks like a secret. Put the secret into the value and give the setting a short name.'],
    ['K5, a name that only the manager writes', { vars: { ...VARS, BOT_ID: 'x' } }, 400, "The setting BOT_ID can't be saved: only the manager writes it."],
    ['K8, a path without /', { files: [{ ...FILE, path: 'app/settings.conf' }] }, 400, 'The path of the settings file app/settings.conf must begin with "/" and hold no "..".'],
    ['K8, one path twice', { files: [FILE, FILE] }, 400, `The settings file ${P} is in the list twice.`],
    ['K9, a login in an address', { repositories: [{ ...REPO, url: `https://me:${SECRET}@github.com/x/extras` }] }, 400, 'The address of the module repository Extras has a login in it. Leave it out of the address and put a token in the Token field.'],
  ])('%s', async (_what, over, status, text) => {
    const id = await failed();
    const r = await refused(() => post(whole(over)), id, status, `${text} ${CHANGED}`);
    expect([r.text, printed.join('\n')].filter(told => told.includes(LIKE_SECRET))).toEqual([]);
  }, LONG);

  it.each<[string, Form, Array<[string, string]>]>([
    ['K6 and K7 at once', { vars: { DATA_BACKEND: 'mysql', FLEET_SHARD_COUNT: '0' } }, [needed('GUILD_ID', 'Discord Server (Guild) ID'), ['DATA_BACKEND', 'Data Backend takes one of: postgres, file.'], ['FLEET_SHARD_COUNT', 'Fleet Shard Count takes a whole number from 1.']]],
    ['a NUL in a value', { vars: { ...VARS, GUILD_ID: '1', DISCORD_TOKEN: `${SECRET}${NUL}` } }, [['DISCORD_TOKEN', 'DISCORD_TOKEN has a NUL character in its value.']]],
    ['half of a character in a file', { vars: { ...VARS, GUILD_ID: '1' }, files: [{ ...FILE, body: HALF }] }, [[P, `The text of the settings file ${P} has half of a character in it.`]]],
    ['a secret that the manager has to read', { vars: { ...VARS, GUILD_ID: '1' }, secrets: ['DATA_BACKEND'] }, [['DATA_BACKEND', "DATA_BACKEND can't be kept as a secret: the manager itself has to read it."]]],
  ])('%s, with the problems', async (_what, over, problems) => {
    commitExample('GUILD_ID= # required\n');
    const id = await failed(withVars({ GUILD_ID: '1' }));
    await refusedFor(whole(over), id, problems);
  }, LONG);

  it('K6 reads the stored value of a name in keep: a blank one is missing, and requiredWhen is met by it', async () => {
    h.rows = [row({ key: 'STORAGE', displayLabel: 'Storage' }), row({ key: 'BUCKET', displayLabel: 'Bucket', requiredWhen: { key: 'STORAGE', equals: 's3' } }), row({ key: 'REGION', displayLabel: 'Region' })];
    const id = await failed(withVars({ STORAGE: 's3', BUCKET: 'b', REGION: '' }));
    await refusedFor(whole({ keep: ['STORAGE'] }), id, [needed('BUCKET', 'Bucket')]);
    h.rows = h.rows.map(r => (r.key === 'REGION' ? { ...r, required: true } : r));
    await refusedFor(whole({ keep: ['STORAGE', 'BUCKET', 'REGION'] }), id, [needed('REGION', 'Region')]);
  }, LONG);

  it('K2: the deployment mode can\'t be told, for both', async () => {
    const id = await failed();
    const text = 'The deployment mode could not be detected: docker did not answer. Nothing was decided or saved; it is retried on the next use.';
    h.onMode = () => { throw new Error(text); };
    await refused(() => post(whole()), id, 503, `${text} ${CHANGED}`);
    await refused(() => again(id), id, 503, `${text} ${CHANGED}`);
  }, LONG);

  it('K2: a shutdown that begins while the deployment mode is read, for both', async () => {
    const id = await failed();
    for (const ask of [() => post(whole()), () => again(id)]) {
      const shutdown = vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(false);
      let looks = 0;
      h.onMode = () => { looks++; shutdown.mockReturnValue(true); };
      const r = await untouched(ask);
      expect([looks > 0, r.status, { id, ...r.body }]).toEqual([true, 503, { success: false, id, error: containerManager.SHUTDOWN_REFUSAL }]);
      shutdown.mockRestore();
    }
  }, LONG);

  it('K2: secrets can\'t be saved, and the list of the sources does not read', async () => {
    const id = await failed();
    const key = vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('env-encryption.key exists but is empty or damaged');
    await refused(() => post(whole()), id, 503, `Secrets cannot be saved: env-encryption.key exists but is empty or damaged. ${CHANGED}`);
    key.mockRestore();
    fs.writeFileSync(sourcesFile, '{"cut":');
    const fault = sourceManager.sourceRegistryFault();
    await refused(() => post(whole()), id, 503, `${fault} ${CHANGED}`);
  }, LONG);

  it.each<[string, () => void, string]>([
    ['the source of the bot left the list', () => writeSources(['src2', 'img1']), "The address of the code is not in the manager's list any more."],
    ['its code is not on this machine', () => fs.rmSync(h.repo, { recursive: true, force: true }), 'The code is not on this machine yet; get it first.'],
    ['its compose file does not read', () => unreadable('docker-compose.yml'), 'The files of the code could not be read.'],
  ])('K3: %s', async (_what, prepare, text) => {
    const id = await failed();
    prepare();
    await refused(() => post(whole()), id, 409, `${text} ${CHANGED}`);
  }, LONG);

  it('an error in the checks that quotes a typed secret: 500 without it', async () => {
    const id = await failed();
    vi.spyOn(sourceManager, 'getSource').mockImplementation(() => { throw new Error(`it broke at ${NEW}`); });
    await refused(() => post(changed()), id, 500, `it broke at ***. ${CHANGED}`);
  }, LONG);

  it.each(['storage.json', 'configFiles.json'] as const)('%s does not parse: there is no stamp, and nothing is written', async (name) => {
    const id = await failed();
    fs.writeFileSync(storeOf(id, name), '{"cut":');
    // The first look takes a copy of the damaged file.
    envManager.getEnvVarsWithStatus(id);
    configFileManager.getConfigFilesWithStatus(id);
    await refused(() => post(changed()), id, 409, `The stored values or settings files of ${NAME} can't be read (${name}), so the changed form can't replace them. ${CHANGED}`);
  }, LONG);

  it('the disk refuses the first save, for both: nothing was changed and nothing runs', async () => {
    const id = await failed();
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((target, ...rest) => {
      if (String(target) === registryFile) throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' });
      write(target, ...rest);
    });
    await refused(() => post(changed()), id, 500, `What you changed could not be saved (${NO_ROOM}). ${CHANGED}`);
    const r = await refused(() => again(id), id, 500, expect.stringMatching(/Nothing was changed\.$/));
    expect(r.body.error).toContain(NO_ROOM);
    expect(containerManager.isBotBusy(id)).toBeNull();
  }, LONG);
});

describe('46: what a form with a bot can\'t keep or replace', () => {
  const breakCipher = (id: string, key: string) => {
    const store = JSON.parse(textOf(storeOf(id, 'storage.json'))!);
    store.encrypted[key] = 'v2:00:00:00';
    fs.writeFileSync(storeOf(id, 'storage.json'), JSON.stringify(store));
  };
  const breakText = (id: string, file: string) => {
    const store = JSON.parse(textOf(storeOf(id, 'configFiles.json'))!);
    store.files.find((f: any) => f.path === file).body = 'v2:00:00:00';
    fs.writeFileSync(storeOf(id, 'configFiles.json'), JSON.stringify(store));
  };

  it('keep: a name without a stored value, and one whose value does not decrypt', async () => {
    const id = await failed();
    await refused(() => post(whole({ keep: ['CLIENT_SECRET'] })), id, 409, NO_VALUE('CLIENT_SECRET'));
    breakCipher(id, 'DISCORD_TOKEN');
    await refused(() => post(whole({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'info' }, keep: ['DISCORD_TOKEN'] })), id, 409, `The stored value of DISCORD_TOKEN can't be read any more; type it again. ${CHANGED}`);
  }, LONG);

  it('a name both in vars and in keep counts as typed, also when the stored value is lost', async () => {
    const id = await failed();
    breakCipher(id, 'DISCORD_TOKEN');
    await goesOn(post(changed({ keep: ['DISCORD_TOKEN'] })), id);
    expect(envManager.getEnvVars(id).DISCORD_TOKEN).toBe(NEW);
  }, LONG);

  it('keepToken: another address, another branch, an entry without a token, and a token that was lost', async () => {
    const open = { name: 'Open', url: 'https://github.com/x/open', branch: 'main' };
    const id = await failed(whole({ repositories: [REPO, open] }));
    const kept = (over: Form) => whole({ repositories: [{ name: REPO.name, url: REPO.url, branch: REPO.branch, keepToken: true, ...over }] });
    await refused(() => post(kept({ name: 'Others', url: 'https://github.com/x/others' })), id, 409, NO_TOKEN('Others'));
    await refused(() => post(kept({ branch: 'next' })), id, 409, NO_TOKEN('Extras'));
    await refused(() => post(kept(open)), id, 409, NO_TOKEN('Open'));
    const { firstRepos } = stored(id);
    patch(id, { firstRepos: firstRepos.map((r: any) => (r.name === 'Extras' ? { ...r, token: '' } : r)) });
    await refused(() => post(kept({})), id, 409, NO_TOKEN('Extras'));
  }, LONG);

  it('ruling 3: a settings file of another screen at a path of the form', async () => {
    const id = await failed();
    const files = [FILE, { path: EXTRA, body: '{"from":"another screen"}', enabled: true }];
    expect((await send('PUT', `/api/bots/${id}/config`, { files })).status).toBe(200);
    const text = `The settings file ${EXTRA} was stored outside this form. Change it in the settings of ${NAME}. ${CHANGED}`;
    await refused(() => post(whole({ files: [FILE, { path: EXTRA, body: '{}' }] })), id, 409, text);
    breakText(id, EXTRA);
    await refused(() => post(whole({ files: [FILE, { path: EXTRA, body: '{"from":"another screen"}' }] })), id, 409, text);
  }, LONG);

  it('an empty text for a file of the form whose stored text does not decrypt', async () => {
    const id = await failed();
    breakText(id, P);
    const text = `The stored text of the settings file ${P} cannot be read, so an empty text does not replace it. Send its text again, or remove the file.`;
    const r = await untouched(() => post(whole({ files: [{ ...FILE, body: '' }] })));
    const { problems, ...body } = r.body;
    expect([r.status, body]).toEqual([400, { success: false, id, error: `${text} ${CHANGED}` }]);
    expect(problems).toBeOneOf([undefined, expect.toSatisfy((list: unknown) => JSON.stringify(list) === JSON.stringify([{ key: P, text }]))]);
  }, LONG);

  it('the database is there: another address of it, and another place for the data', async () => {
    const id = await failed();
    envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL });
    patch(id, { envVars: { DATA_BACKEND: 'postgres', LOG_LEVEL: 'info' }, fleetDb: { ...FLEET_DB } });
    const postgres = (vars: Form) => whole({ vars: { ...VARS, DATA_BACKEND: 'postgres', ...vars } });
    await refused(() => post(postgres({ DATA_BACKEND_URL: `postgresql://u:${NEW}@db.example.test:5432/app` })), id, 409, `${NAME} has its database by now, so the address of its database can't be changed in this form. ${CHANGED}`);
    await refused(() => post(whole()), id, 409, `${NAME} has its database by now, so where it keeps its data can't be changed in this form. ${CHANGED}`);
  }, LONG);
});

describe('43 and 29: the source, the name, and the names that are stored', () => {
  it('43: the form names another source, one that is in the list or not', async () => {
    const id = await failed();
    for (const sourceId of ['src2', 'img1', 'gone']) await refused(() => post(whole({ sourceId })), id, 409, ANOTHER_SOURCE);
    expect(stored(id)).toMatchObject({ sourceId: 'src1', sourceUrl: SMDB });
  }, LONG);

  it.each<[string, () => Form, string]>([['from git', () => whole(), 'src1'], ['from an image', () => ofImage(), 'img1']])('43: another name is not read, and ruling 9: no source stands for the bot\'s own, for a bot %s', async (_what, form, source) => {
    fake.upFail = / up /;
    const id = await failed(form());
    for (const over of [{ name: 'Another name' }, { name: '' }, { name: '!!!' }, { sourceId: '' }]) {
      await goesOn(post({ ...form(), ...over }), id);
      await idle(id);
    }
    expect(stored(id)).toMatchObject({ displayName: NAME, adding: { source } });
  }, LONG);

  it('29: a name that the bot\'s store holds counts as offered', async () => {
    const id = await failed();
    expect((await send('PUT', `/api/bots/${id}/env`, { vars: { [LIKE_SECRET]: '2' } })).body).toMatchObject({ success: true });
    await goesOn(post(withVars({ [LIKE_SECRET]: '3' })), id);
    expect(envManager.getEnvVars(id)[LIKE_SECRET]).toBe('3');
  }, LONG);

  it('a setting that only the manager writes and that a person stored: taken with its stored value, refused with another', async () => {
    const id = await failed();
    const KEY = 'BOT_MANAGER_INTERNAL_URL';
    expect((await send('PUT', `/api/bots/${id}/env`, { vars: { [KEY]: 'http://10.0.0.5:8080' } })).body).toMatchObject({ success: true });
    await refused(() => post(withVars({ [KEY]: 'http://10.0.0.6:8080' })), id, 400, `The setting ${KEY} can't be saved: only the manager writes it. ${CHANGED}`);
    await goesOn(post(withVars({ [KEY]: 'http://10.0.0.5:8080' })), id);
    expect(envManager.getEnvVars(id)[KEY]).toBe('http://10.0.0.5:8080');
  }, LONG);
});

describe('54: what happens while the request waits for the deployment mode', () => {
  const asks: Array<[string, (id: string) => () => Promise<Reply>]> = [['a changed form', () => () => post(changed())], ['Try again', id => () => again(id)]];

  it.each(asks)('a Start begins: %s is refused, and no store changes', async (_what, ask) => {
    const id = await failed();
    let start: ReturnType<typeof holdMode> | undefined;
    try {
      await inTheWait([ask(id)], async () => {
        start = holdMode();
        expect((await send('POST', `/api/bots/${id}/start`, {})).status).toBe(200);
        await start.reached();
        expect(containerManager.isBotBusy(id)).toBe('start');
      }, async ([reply], open) => {
        await refused(() => { open(); return reply; }, id, 409, WORKED_ON('start'));
        expect(stored(id)).not.toHaveProperty('chain');
      });
    } finally {
      start?.open();
    }
  }, LONG);

  it.each(asks)('the bot is set to Off: %s is refused', async (_what, ask) => {
    const id = await failed();
    await inTheWait([ask(id)], async () => {
      expect((await send('PUT', `/api/bots/${id}/maintenance`, { state: 'off' })).status).toBe(200);
      await idle(id);
      await vi.waitFor(() => expect(pushed('bot:maintenance').length).toBeGreaterThan(0), { timeout: 30_000, interval: 5 });
      expect(stored(id).maintenance).toMatchObject({ state: 'off' });
    }, async ([reply], open) => {
      await refused(() => { open(); return reply; }, id, 409, SET_TO('Off'));
      expect(stored(id)).not.toHaveProperty('chain');
    });
  }, LONG);

  it.each(asks)('the add ends well by a Start: %s is refused', async (_what, ask) => {
    const id = await failed();
    await inTheWait([ask(id)], async () => {
      buildWorks();
      expect((await send('POST', `/api/bots/${id}/start`, {})).status).toBe(200);
      await idle(id);
      await online(id);
      // The route tells its windows once more after the lock is gone.
      await vi.waitFor(() => expect(pushed('bot:started').length).toBe(1), { timeout: 30_000, interval: 5 });
      expect(stored(id)).not.toHaveProperty('adding');
    }, async ([reply], open) => { await refused(() => { open(); return reply; }, id, 409, DONE); });
  }, LONG);

  it.each(asks)('a second copy comes: one of the two runs, %s', async (_what, ask) => {
    const id = await failed();
    const builds = () => fake.calls.filter(c => c.startsWith('build ')).length;
    const before = builds();
    await inTheWait([ask(id), ask(id)], async () => {}, async (replies, open) => {
      open();
      const [first, second] = (await Promise.all(replies)).sort((a, b) => a.status - b.status);
      const opId = await goesOn(first, id);
      expect([second.status, second.body]).toEqual([409, { success: false, id, error: WORKED_ON() }]);
      await idle(id);
      expect([stored(id).lastWork.id, stored(id).chain, builds() - before, Object.keys(bots())]).toEqual([opId, undefined, 1, [id]]);
    });
  }, LONG);

  const remove = async (id: string) => expect((await request('DELETE', `/api/bots/${id}?keepData=false&keepEnv=false`)).body).toMatchObject({ success: true });

  it('the bot is deleted: the form is a new add, which has nothing to keep', async () => {
    const id = await failed();
    await inTheWait([() => post(changed())], () => remove(id), async ([reply], open) => {
      frames = [];
      open();
      const r = await reply;
      expect([r.status, r.body]).toEqual([200, { success: true, id: expect.stringMatching(UUID), name: NAME, opId: expect.stringMatching(UUID), again: false }]);
      expect(Object.keys(bots())).toEqual([r.body.id]);
      expect(r.body.id).not.toBe(id);
      await idle(r.body.id);
      expect(pushed('bot:created').map(f => f.data.id)).toEqual([r.body.id]);
      expect(envManager.getEnvVars(r.body.id)).toEqual(changed().vars);
    });
  }, LONG);

  it('the bot is deleted: a form with keep is refused as a new add', async () => {
    const id = await failed();
    await inTheWait([() => post(changed({ vars: { DATA_BACKEND: 'file' }, keep: ['DISCORD_TOKEN'] }))], () => remove(id), async ([reply], open) => {
      const r = await untouched(() => { open(); return reply; });
      expect([r.status, r.body]).toEqual([409, { success: false, error: NO_VALUE('DISCORD_TOKEN', ADDED) }]);
      expect(bots()).toEqual({});
    });
  }, LONG);

  it('the bot is deleted: Try again finds none', async () => {
    const id = await failed();
    await inTheWait([() => again(id)], () => remove(id), async ([reply], open) => {
      const r = await untouched(() => { open(); return reply; });
      expect([r.status, r.body]).toEqual([404, { success: false, error: expect.toBeOneOf(['Bot not found', `Bot not found. ${CHANGED}`]) }]);
    });
  }, LONG);
});

describe('the mark of a request', () => {
  const SECOND = 'window-2-request-1';
  const asks: Array<[string, (id: string, request?: string) => Promise<Reply>]> = [
    ['Try again', (id, request) => again(id, request && { request })], ['a changed form', (_id, request) => post(changed(request ? { request } : {}))],
  ];

  it('the first add has it on its chain and on its outcome', async () => {
    const id = await whileItRuns(() => post(whole({ request: MARK })), async (r) => {
      expect([r.status, r.body.again]).toEqual([200, false]);
      expect((await listed(r.body.id)).chain).toMatchObject({ id: r.body.opId, request: MARK });
      return r.body.id as string;
    });
    await idle(id);
    expect((await listed(id)).lastWork).toMatchObject({ kind: 'add', request: MARK });
  }, LONG);

  it.each(asks)('%s has its own on the chain and on the outcome, and none without one', async (_what, ask) => {
    const id = await failed();
    for (const mark of [MARK, SECOND, undefined]) {
      const opId = await whileItRuns(() => ask(id, mark), async (r) => {
        const work = await goesOn(r, id);
        const { chain } = await listed(id);
        expect([chain.id, chain.request, 'request' in chain]).toEqual([work, mark, !!mark]);
        return work;
      });
      await idle(id);
      const { lastWork } = await listed(id);
      expect([lastWork.id, lastWork.kind, lastWork.request, 'request' in lastWork]).toEqual([opId, 'add', mark, !!mark]);
    }
  }, LONG);

  it.each(asks)('%s keeps it during the wait for "online" and after it', async (_what, ask) => {
    const id = await failed();
    buildWorks();
    const opId = await goesOn(ask(id, MARK), id);
    await idle(id);
    expect((await listed(id)).lastWork).toMatchObject({ id: opId, waits: true, request: MARK });
    await online(id);
    expect((await listed(id)).lastWork).toMatchObject({ id: opId, outcome: 'good', request: MARK });
  }, LONG);

  it.each(asks)('%s keeps it when the manager restarts during the wait', async (_what, ask) => {
    const id = await failed();
    buildWorks();
    const opId = await goesOn(ask(id, MARK), id);
    await idle(id);
    expect(waits(id)).toBe(true);
    cut.takeCut();
    containerManager.endOnlineWait(id, 'cut');
    cut.putBack();
    await cut.boot();
    await idle(id);
    const { lastWork } = await listed(id);
    expect(lastWork).toMatchObject({ id: opId, kind: 'add', outcome: 'unsure', request: MARK });
    expect(lastWork.text).toContain('the manager restarted while it waited');
  }, LONG);

  it.each(asks)('%s keeps it when the manager restarts in its build', async (_what, ask) => {
    const id = await failed();
    fake.onBuild = () => cut.takeCut();
    const opId = await goesOn(ask(id, MARK), id);
    await idle(id);
    cut.putBack();
    expect(stored(id).chain).toMatchObject({ id: opId, request: MARK });
    await cut.boot();
    await idle(id);
    expect(stored(id)).not.toHaveProperty('chain');
    expect((await listed(id)).lastWork).toMatchObject({ id: opId, kind: 'add', request: MARK });
  }, LONG);
});

describe('49: a failed add is deleted', () => {
  const envFolder = (id: string) => path.join(botsDir, id, 'env');
  const vaulted = (): string[] => loadVault().deletedBots.flatMap(g => g.entries.map(e => e.key));
  const ends: Array<[string, () => Promise<string>]> = [
    ['its build failed', () => failed()],
    ['it was started and did not say that it is online', async () => {
      buildWorks();
      const id = await added();
      await idle(id);
      containerManager.endOnlineWait(id, 'case');
      expect(Object.keys(fake.containers)).toHaveLength(1);
      return id;
    }],
  ];

  it.each(ends)('%s: with nothing kept nothing is left', async (_what, make) => {
    const id = await make();
    expect((await request('DELETE', `/api/bots/${id}?keepData=false&keepEnv=false`)).body).toMatchObject({ success: true });
    expect([bots(), fs.existsSync(path.join(botsDir, id)), fake.containers, vaulted()]).toEqual([{}, false, {}, []]);
  }, LONG);

  it.each(ends)('%s: by default its settings and files stay in the folder, and the values in the vault', async (_what, make) => {
    const id = await make();
    expect((await request('DELETE', `/api/bots/${id}`)).body).toMatchObject({ success: true, vaulted: true });
    expect([bots(), fs.readdirSync(envFolder(id)).filter(f => ['storage.json', 'configFiles.json'].includes(f)).sort(), fake.containers]).toEqual([{}, ['configFiles.json', 'storage.json'], {}]);
    expect(vaulted().sort()).toEqual(Object.keys(VARS).sort());
  }, LONG);

  it('with a database of the manager it is refused unless the data is kept', async () => {
    const id = await failed();
    patch(id, { fleetDb: { ...FLEET_DB } });
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'volume' && args[1] === 'inspect' ? { code: 0, out: '[{}]', err: '' } : undefined);
    const r = await request('DELETE', `/api/bots/${id}?keepData=false&keepEnv=false`);
    expect([r.status, r.body]).toEqual([409, { success: false, error: expect.stringContaining('Decommission it on the Database screen first') }]);
    expect(Object.keys(bots())).toEqual([id]);
    expect((await request('DELETE', `/api/bots/${id}`)).body).toMatchObject({ success: true, dbVolumeKept: { volume: FLEET_DB.volume } });
    expect(fake.calls.filter(c => c.startsWith('volume rm'))).toEqual([]);
  }, LONG);

  it('while Try again runs it is refused', async () => {
    const id = await failed();
    await whileItRuns(() => again(id), async (r) => {
      await goesOn(r, id);
      const no = await request('DELETE', `/api/bots/${id}?keepData=false&keepEnv=false`);
      expect([no.status, no.body]).toEqual([409, { success: false, error: "Operation 'add' already in progress" }]);
    });
    await idle(id);
    expect(Object.keys(bots())).toEqual([id]);
  }, LONG);
});

describe('a form that is filled from what the manager serves', () => {
  type Row = Record<string, any>;
  /** What the form of the terminal sends of its rows and of the person's own settings (`bodyOf` in cli/tui/one/add.ts, with its keep). */
  function sent(rows: Row[], own: Row[]): { vars: Record<string, string>; keep: string[] } {
    const valueOf = (v: Row) => (v.typed ?? (v.sensitive ? '' : v.value ?? '')).trim();
    const holds = (when?: { key: string; equals: string | string[] }) => !when || [when.equals].flat().includes(valueOf(rows.find(r => r.key === when.key) ?? { key: '' }));
    const asked = [...rows.filter(v => !v.autoWired && !v.inactive && holds(v.showWhen)), ...own];
    return {
      vars: Object.fromEntries(asked.filter(v => valueOf(v) || !v.sensitive).map(v => [v.key, valueOf(v)])),
      keep: asked.filter(v => v.sensitive && v.isSet && !v.undecryptable && !valueOf(v)).map(v => v.key),
    };
  }
  /** The first form, as the terminal fills it from the rows of the source. */
  async function first(sourceId: string, typed: Record<string, string>, over: Form = {}): Promise<Form> {
    const served: Row[] = (await request('GET', `/api/sources/${sourceId}/envs`)).body.vars;
    const rows = served.map((v): Row => ({ ...v, value: v.defaultValue, typed: typed[v.key] }));
    const own = Object.entries(typed).filter(([key]) => !rows.some(v => v.key === key)).map(([key, value]) => ({ key, typed: value }));
    return { form: FORM, sourceId, name: NAME, vars: sent(rows, own).vars, files: [{ ...FILE }], ...over };
  }
  /** The form of a bot that is there, as `load` in cli/tui/one/add.ts fills it, sent without a change. */
  async function filled(id: string): Promise<Form> {
    const [env, config, bot] = [(await request('GET', `/api/bots/${id}/env`)).body, (await request('GET', `/api/bots/${id}/config`)).body, await listed(id)];
    const bare = (v: Row) => !v.label && !v.displayLabel && !v.description && named(v as any)[0] === v.key;
    const { vars, keep } = sent(env.vars.filter((v: Row) => !bare(v)), env.vars.filter(bare));
    const files = config.files.filter((f: Row) => !f.fromTemplate && bot.adding.files.includes(f.path))
      .map(({ path: at, body, readOnly, enabled, defaultHash }: Row) => ({ path: at, body, ...(readOnly === undefined ? {} : { readOnly }), enabled, ...(defaultHash ? { defaultHash } : {}) }));
    const repositories = (bot.firstRepos ?? []).map(({ name, url, branch, hasToken }: Row) => ({ name, url, branch, ...(hasToken ? { keepToken: true } : {}) }));
    return { form: bot.addForm, sourceId: bot.source?.id ?? bot.sourceId ?? '', name: bot.displayName, vars, keep, ...(files.length ? { files } : {}), ...(bot.sourceId ? { repositories } : {}) };
  }
  const stores = (id: string) => ({
    values: textOf(storeOf(id, 'storage.json')), files: textOf(storeOf(id, 'configFiles.json')), record: stored(id).envVars,
    repos: (stored(id).firstRepos ?? []).map(({ id: _id, token, ...r }: Row) => ({ ...r, token: token && envManager.decryptOrNull(token) })),
  });
  /** The filled form is taken and every store stays as it was, byte for byte; answers the form. */
  async function staysWhole(id: string): Promise<Form> {
    const before = stores(id);
    const was: string[] = stored(id).adding.vars;
    const form = await filled(id);
    expect(leaks(JSON.stringify({ ...form, files: [] }))).toEqual([]);
    await goesOn(post(form), id);
    await idle(id);
    expect(stores(id)).toEqual(before);
    expect([...stored(id).adding.vars].sort()).toEqual([...new Set([...Object.keys(form.vars), ...form.keep.filter((key: string) => was.includes(key))])].sort());
    return form;
  }

  it('a bot from git, with an address of a database, a chosen secret, and a setting, a secret and a file of another screen', async () => {
    commitExample('GUILD_ID= # required\nCLIENT_ID=\n');
    const typed = { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: `postgresql://u:${SECRET}@db.example.test:5432/app`, DISCORD_TOKEN: SECRET, GUILD_ID: '1', NOTE: 'mine', ENCRYPTION_KEY: SECRET };
    const id = await failed(await first('src1', typed, { secrets: ['ENCRYPTION_KEY'], repositories: [{ ...REPO }] }));
    expect((await send('PUT', `/api/bots/${id}/env`, { vars: { OTHER: 'theirs', OTHER_PASSWORD: SECRET } })).body).toMatchObject({ success: true });
    const { files } = (await request('GET', `/api/bots/${id}/config`)).body;
    expect((await send('PUT', `/api/bots/${id}/config`, { files: [...files.filter((f: Row) => !f.fromTemplate), { path: EXTRA, body: '{}', enabled: true }] })).status).toBe(200);
    const form = await staysWhole(id);
    expect(form.vars).toMatchObject({ OTHER: 'theirs', NOTE: 'mine', DATA_BACKEND: 'postgres' });
    expect([...form.keep].sort()).toEqual(['DATA_BACKEND_URL', 'DISCORD_TOKEN', 'ENCRYPTION_KEY', 'OTHER_PASSWORD']);
    expect(configFileManager.getConfigFilesStrict(id).map(f => f.path)).toEqual([P, EXTRA]);
    expect(stored(id).adding.files).toEqual([P]);
    await staysWhole(id);
  }, LONG);

  it('a bot from an image, whose list names no source', async () => {
    fake.upFail = / up /;
    const id = await failed(ofImage());
    const form = await staysWhole(id);
    expect([form.sourceId, form.keep, 'repositories' in form]).toEqual(['', ['DISCORD_TOKEN'], false]);
  }, LONG);

  it('a bot with a setting that only the manager writes, which a person stored by hand', async () => {
    const id = await failed(await first('src1', VARS, { repositories: [] }));
    expect((await send('PUT', `/api/bots/${id}/env`, { vars: { BOT_MANAGER_INTERNAL_URL: 'http://10.0.0.5:8080' } })).body).toMatchObject({ success: true });
    expect((await staysWhole(id)).vars).toMatchObject({ BOT_MANAGER_INTERNAL_URL: 'http://10.0.0.5:8080' });
  }, LONG);

  it('one value corrected in it: that one alone is changed', async () => {
    const id = await failed(await first('src1', { ...VARS, API_KEY: SECRET }, { repositories: [{ ...REPO }] }));
    const before = JSON.parse(stores(id).values!);
    const form = await filled(id);
    await goesOn(post({ ...form, vars: { ...form.vars, DISCORD_TOKEN: NEW }, keep: form.keep.filter((key: string) => key !== 'DISCORD_TOKEN') }), id);
    await idle(id);
    const after = JSON.parse(stores(id).values!);
    expect(envManager.getEnvVars(id).DISCORD_TOKEN).toBe(NEW);
    expect({ ...after, encrypted: { ...after.encrypted, DISCORD_TOKEN: null } }).toEqual({ ...before, encrypted: { ...before.encrypted, DISCORD_TOKEN: null } });
  }, LONG);
});

describe('50: the calls of the client', () => {
  const FULL: api.AddForm = {
    form: FORM, sourceId: '', name: NAME, vars: { LOG_LEVEL: 'debug' }, keep: ['DISCORD_TOKEN'], request: MARK,
    repositories: [{ name: REPO.name, url: REPO.url, branch: 'main', keepToken: true }],
  };
  type Answer = Parameters<ReturnType<typeof fakeManager>['on']>[2];
  async function ask(answer: Answer, request?: string) {
    const f = fakeManager().on('POST', againUrl('b9'), answer);
    const result = await (request === undefined ? api.addAgain(f.client, 'b9') : api.addAgain(f.client, 'b9', request));
    expect(f.calls).toEqual([{ method: 'POST', path: againUrl('b9'), body: request === undefined ? undefined : { request } }]);
    return result;
  }
  const value = { id: 'b9', name: NAME, opId: 'w1', again: true };

  it('addAgain sends the mark when it has one, and no body without one', async () => {
    expect(await ask(ok({ success: true, ...value }))).toEqual({ ok: true, value: expect.objectContaining(value) });
    expect(await ask(ok({ success: true, ...value }), MARK)).toEqual({ ok: true, value: expect.objectContaining(value) });
  });

  it('addAgain is refused', async () => {
    expect(await ask(refusal(409, { success: false, id: 'b9', error: MIXED }), MARK)).toEqual({ ok: false, status: 409, text: MIXED, problems: [], id: 'b9' });
  });

  it.each<[string, Answer]>([
    ['no answer', noAnswer()], ['an answer that is no JSON', { status: 502, ok: false, body: '<html>' }], ['a good answer that names no bot', ok({ success: true })],
  ])('addAgain, %s: neither gone on with nor refused', async (_what, answer) => {
    const result = await ask(answer, MARK);
    expect(result).toEqual({ ok: null, text: expect.stringMatching(/\S/) });
    expect(JSON.stringify(result)).not.toMatch(/nothing was (added|changed)/i);
  });

  it('addBot sends keep, keepToken and the mark as they are', async () => {
    const f = fakeManager().on('POST', ADD, ok({ success: true, ...value }));
    expect(await api.addBot(f.client, FULL)).toEqual({ ok: true, value: expect.objectContaining(value) });
    expect(f.calls).toEqual([{ method: 'POST', path: ADD, body: FULL }]);
  });

  it('both against the routes: gone on with, kept and marked, and refused', async () => {
    const id = await failed();
    const good = (result: api.AddAnswer) => expect(result).toEqual({ ok: true, value: expect.objectContaining({ id, name: NAME, opId: expect.stringMatching(UUID), again: true }) });
    good(await api.addAgain(client, id, MARK));
    await idle(id);
    expect(stored(id).lastWork).toMatchObject({ request: MARK });
    good(await api.addAgain(client, id));
    await idle(id);
    expect(stored(id).lastWork).not.toHaveProperty('request');
    const before = JSON.parse(textOf(storeOf(id, 'storage.json'))!).encrypted.DISCORD_TOKEN;
    good(await api.addBot(client, { ...FULL, vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'debug' } }));
    await idle(id);
    expect(JSON.parse(textOf(storeOf(id, 'storage.json'))!)).toEqual({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'debug' }, encrypted: { DISCORD_TOKEN: before } });
    expect(envManager.decryptOrNull(stored(id).firstRepos[0].token)).toBe(REPO.githubToken);
    expect(stored(id).lastWork).toMatchObject({ request: MARK });
    const bot = (await api.listBots(client)).find(b => b.id === id)!;
    expect([bot.adding?.source, !!bot.adding?.mixed]).toEqual(['src1', false]);
    expect(await api.addBot(client, { ...FULL, sourceId: 'src2' })).toEqual({ ok: false, status: 409, text: ANOTHER_SOURCE, problems: [], id });
    expect(await api.addAgain(client, '5b0c7a10-5b1d-4c3e-9a77-0d4f6b8e1a0b')).toMatchObject({ ok: false, status: 404, problems: [] });
  }, LONG);
});
