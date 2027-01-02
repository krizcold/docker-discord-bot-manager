import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-16B, POST /api/bots/add as its caller sees it, asked over the manager's local socket: cases 27 to 35, 51, 52 and 60 of
// the sheet with computer 1's rulings on its open points. The real app, stores, containerManager and source manager run
// over nm72-fake.ts with a real git clone.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-16-check-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    /** Awaited whenever the deployment mode is asked for; what it throws is the detector's error. */
    onMode: null as null | (() => void | Promise<void>),
    /** Awaited before docker lists its compose projects. */
    listing: null as null | (() => Promise<void>),
    /** Rows that the app of the modular bot declares beside its own. */
    rows: [] as Array<Record<string, unknown>>,
    /** What the image declares; null: docker does not say. */
    imageEnv: [] as string[] | null,
    inspected: 0,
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
    listComposeContainers: async () => { await h.listing?.(); return real.listComposeContainers(); },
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
import YAML from 'yaml';
import { logCollectors } from '../../src/build/logCollector';
import { Client } from '../../src/cli/client';
import { dispatch } from '../../src/cli/commands';
import * as api from '../../src/cli/tui/api';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { MAINTENANCE_TIMING, resetMaintenanceState } from '../../src/instance/maintenance';
import * as sourceManager from '../../src/source/sourceManager';
import { createServers } from '../../src/webui/server';
import { fake as fakeManager, noAnswer, ok, refused as refusal } from './m2-fake';
import { m, resetMigrate, SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { git, goingBackBench } from './nm92-bot';
import { madeUpSource, OneManager } from './one-manager';

const bench = goingBackBench(h);
const { commits, makeOrigin, origin } = bench;

const LONG = 90_000;
const NAME = 'Community Bot';
const PROJECT = 'communitybot';
const IMAGE = 'example/bot:1';
const PLAIN_BOT = 'https://github.com/x/plain-bot';
const FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1a01';
const OTHER_FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1a02';
const ADD = '/api/bots/add';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOTHING = 'Nothing was added.';
const NO_ROOM = 'ENOSPC: no space left on device, write';
const TOO_LARGE = `The form is too large: more than 2 MB. ${NOTHING}`;
const DAMAGED = `The form arrived damaged, so it could not be read. Send it again. ${NOTHING}`;
/** Stands in every typed secret and file text; no piece of it may come back, be pushed or reach a log. */
const SECRET = 'q7Zk4Wx9Jv2Rb8Ty';
const NUL = String.fromCharCode(0);
const HALF = String.fromCharCode(0xd83d);
const P = '/app/settings.conf';
const FILE = { path: P, body: `colour = red\nwebhook = ${SECRET}\n`, readOnly: true, enabled: true };
const REPO = { name: 'Extras', url: 'https://github.com/x/extras', branch: 'main', githubToken: `ghp_${SECRET}` };
const VARS = { DATA_BACKEND: 'file', LOG_LEVEL: 'info', DISCORD_TOKEN: SECRET };

type Form = Record<string, any>;
/** A whole form of a bot that keeps its data in files, so that no build makes a database. */
const whole = (over: Form = {}): Form => ({ form: FORM, sourceId: 'src1', name: NAME, vars: { ...VARS }, files: [{ ...FILE }], repositories: [{ ...REPO }], ...over });
const ofImage = (over: Form = {}): Form => ({ form: FORM, sourceId: 'img1', name: NAME, vars: { LOG_LEVEL: 'info', DISCORD_TOKEN: SECRET }, files: [{ ...FILE }], ...over });
const withVars = (vars: Record<string, unknown>, over: Form = {}): Form => whole({ vars: { ...VARS, ...vars }, ...over });

// ─── The request, and what the manager does during it ───

type Reply = { status: number; body: any; text: string };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-16-check-${process.pid}` : path.join(h.dir, 'manager.sock');
let servers: ReturnType<typeof createServers>;
/** Every request, every pushed frame and every line of the log since the case began. */
let asked: string[] = [];
let frames: string[] = [];
let printed: string[] = [];
/** Called once, as an answer of the add goes out. */
let atAnswer: null | (() => void) = null;

function request(method: string, url: string, body?: string, type: string | null = 'application/json'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(type === null ? {} : { 'content-type': type }), ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) };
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
const post = (form: unknown, url = ADD): Promise<Reply> => request('POST', url, typeof form === 'string' ? form : JSON.stringify(form));

/** The health of the bots is pushed by a timer of its own. */
const pushed = (type?: string): Array<{ type: string; data: any }> => frames.map(f => JSON.parse(f)).filter(f => (type ? f.type === type : f.type !== 'bot:health'));
const pieces = (text: string, secret = SECRET): string[] => Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).filter(piece => text.includes(piece));

// ─── The disk ───

const registryFile = path.join(h.dir, 'instances.json');
const sourcesFile = path.join(h.dir, 'sources.json');
const botsDir = path.join(h.dir, 'bots');
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);
const bots = (): Record<string, any> => JSON.parse(textOf(registryFile) ?? '{"instances":{}}').instances;
const stored = (id: string): any => bots()[id];
const envStore = (id: string) => JSON.parse(textOf(path.join(botsDir, id, 'env', 'storage.json')) ?? '{}');
const repoFile = (name: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(h.repo, name)), { recursive: true });
  fs.writeFileSync(path.join(h.repo, name), text);
};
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

/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|volume (rm|create)|network (rm|create)|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;

/** Nothing at all is written, no event goes out, no work begins, docker is only asked, and no text has a piece of a typed secret. */
async function untouched(act: () => Promise<Reply>): Promise<Reply> {
  const state = () => ({ disk: onDisk(), containers: structuredClone(fake.containers), images: structuredClone(fake.images) });
  const before = state();
  const calls = fake.calls.length;
  const told = pushed().length;
  const r = await act();
  expect(state()).toEqual(before);
  expect(fake.calls.slice(calls).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
  expect(pushed().slice(told)).toEqual([]);
  expect([pieces(r.text), pieces(printed.join('\n'))]).toEqual([[], []]);
  return r;
}
type Problem = [key: string, text: string];
/** The add refuses with this whole answer, and nothing is stored. */
async function refused(form: unknown, status: number, text: string, more: Record<string, unknown> = {}): Promise<Reply> {
  const r = await untouched(() => post(form));
  expect([r.status, r.body]).toEqual([status, { success: false, error: text, ...more }]);
  return r;
}
/** The add refuses with all of these problems at once, one sentence for each, and nothing is stored. */
async function refusedFor(form: unknown, problems: Problem[]): Promise<void> {
  const r = await untouched(() => post(form));
  expect([r.status, Object.keys(r.body).sort()]).toEqual([400, ['error', 'problems', 'success']]);
  const got: Array<{ key: string; text: string }> = r.body.problems;
  const sorted = (list: Array<{ key: string; text: string }>) => [...list].sort((a, b) => a.key.localeCompare(b.key));
  expect(sorted(got)).toEqual(sorted(problems.map(([key, text]) => ({ key, text }))));
  expect(r.body.error).toBe(`${got.map(p => p.text).join(' ')} ${NOTHING}`);
}
const needed = (key: string, label = key): Problem => [key, `${label} is needed.`];

/** The add is stored: the whole answer, and no piece of a typed secret in it, in a push or in the log. */
async function added(form: unknown = whole(), url = ADD): Promise<{ id: string; name: string; opId: string }> {
  const r = await post(form, url);
  expect([r.status, r.body]).toEqual([200, { success: true, id: expect.stringMatching(UUID), name: expect.any(String), opId: expect.stringMatching(UUID), again: false }]);
  expect([pieces(r.text), pieces(frames.join('\n')), pieces(printed.join('\n'))]).toEqual([[], [], []]);
  return r.body;
}
const idle = (id: string) => vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 60_000, interval: 5 });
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

// ─── The bot's code ───

const buildBreaks = () => { fake.buildFail = () => 'the build broke'; };
const buildWorks = () => { fake.buildFail = null; };
/** src1 is the modular bot, whose clone is a real one; img1 is a ready image. */
function writeSources(url = SMDB): void {
  const { src1 } = JSON.parse(fs.readFileSync(sourcesFile, 'utf-8')).sources;
  const img1 = { id: 'img1', sourceType: 'docker-image', imageRef: IMAGE, url: '', branch: '', lastCommitHash: null, lastChecked: null, autoUpdate: false, composeName: null, createdAt: src1.createdAt, updatedAt: src1.updatedAt };
  fs.writeFileSync(sourcesFile, JSON.stringify({ sources: { src1: { ...src1, url, composeName: null }, img1 } }));
}
/** These files are part of the source's newest commit, so a build finds them too. */
function commitToSource(files: Record<string, string>): void {
  git(origin, 'reset', '-q', '--hard', commits.from);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(origin, name), text);
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'files of a case');
  git(h.repo, 'fetch', '-q', 'origin');
  git(h.repo, 'reset', '-q', '--hard', 'origin/main');
}
const row = (over: Record<string, unknown> & { key: string }) =>
  ({ displayLabel: over.key, description: '', defaultValue: '', required: false, source: 'compose', sensitive: false, autoWired: false, group: 'Rows of the case', ...over });

const screen = { readyState: 1, send: (text: string) => { frames.push(text); } };

beforeAll(async () => {
  makeOrigin();
  servers = createServers();
  servers.local.prependListener('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    asked.push(`${req.method} ${req.url}`);
    if (req.url !== ADD) return;
    const end = res.end.bind(res) as (...args: unknown[]) => http.ServerResponse;
    res.end = ((...args: unknown[]) => { const run = atAnswer; atAnswer = null; run?.(); return end(...args); }) as typeof res.end;
  });
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
}, LONG);
beforeEach(() => {
  asked = [];
  frames = [];
  printed = [];
  atAnswer = null;
  Object.assign(h, { onMode: null, listing: null, rows: [], imageEnv: [], inspected: 0 });
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  resetMigrate();
  // A case can leave a folder there in the place of a file.
  fs.rmSync(h.repo, { recursive: true, force: true });
  bench.reset();
  writeSources();
  resetMaintenanceState();
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  fake.extra = (cmd, args) => {
    if (cmd !== 'docker' || args[0] !== 'inspect' || !args.includes('{{json .Config.Env}}')) return undefined;
    h.inspected++;
    return h.imageEnv ? { code: 0, out: JSON.stringify(h.imageEnv), err: '' } : { code: 1, out: '', err: 'Error: No such object' };
  };
  // An add of a case that is about the request ends at its build.
  buildBreaks();
  for (const left of fs.readdirSync(h.dir)) if (['work-logs', 'active-ops.json', 'vault.json'].includes(left) || left.includes('.corrupt-')) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  printed = [];
  (servers.wss.clients as Set<unknown>).add(screen);
});
afterEach(async () => {
  Object.assign(h, { onMode: null, listing: null });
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
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ─── The cases ───

describe('27, K1: the shape of the form', () => {
  const wrong = (field: string) => `The form could not be read: ${field} has the wrong type. ${NOTHING}`;
  const file = (over: Form) => ({ files: [{ ...FILE, ...over }] });
  const repository = (over: Form) => ({ repositories: [{ ...REPO, ...over }] });

  it.each<[string, Form, string]>([
    ['no form id', { form: undefined }, 'form'],
    ['a form id that is no uuid', { form: 'form-1' }, 'form'],
    ['a form id with more behind it', { form: `${FORM}0` }, 'form'],
    ['a form id that is a number', { form: 7 }, 'form'],
    ['no source', { sourceId: undefined }, 'sourceId'],
    ['a source that is a list', { sourceId: ['src1'] }, 'sourceId'],
    ['no name', { name: undefined }, 'name'],
    ['a name that is a number', { name: 5 }, 'name'],
    ['no vars', { vars: undefined }, 'vars'],
    ['vars that are null', { vars: null }, 'vars'],
    ['vars that are a list', { vars: ['info'] }, 'vars'],
    ['a value that is a list', { vars: { ...VARS, LOG_LEVEL: ['info'] } }, 'vars'],
    ['a value that is an object', { vars: { ...VARS, LOG_LEVEL: { a: 'info' } } }, 'vars'],
    ['a value that is null', { vars: { ...VARS, LOG_LEVEL: null } }, 'vars'],
    ['ruling on point 5, a value that is a number', { vars: { ...VARS, FLEET_SHARD_COUNT: 2 } }, 'vars'],
    ['ruling on point 5, a value that is a flag', { vars: { ...VARS, FLEET_SHARD_RETURN: true } }, 'vars'],
    ['files that are no list', { files: { 0: FILE } }, 'files'],
    ['files that are null', { files: null }, 'files'],
    ['a file that is a text', { files: [P] }, 'files'],
    ['a file that is a list', { files: [[P]] }, 'files'],
    ['a path that is a number', file({ path: 5 }), 'files.path'],
    ['a text that is an object', file({ body: { a: SECRET } }), 'files.body'],
    ['a file without a text', file({ body: undefined }), 'files.body'],
    ['a readOnly that is a text', file({ readOnly: 'true' }), 'files.readOnly'],
    ['an enabled that is a number', file({ enabled: 1 }), 'files.enabled'],
    ['a defaultHash that is a flag', file({ defaultHash: true }), 'files.defaultHash'],
    ['the second file', { files: [FILE, { path: '/app/b.conf', body: 5 }] }, 'files.body'],
    ['repositories that are no list', { repositories: 'extras' }, 'repositories'],
    ['a repository that is null', { repositories: [null] }, 'repositories'],
    ['a repository name that is a number', repository({ name: 5 }), 'repositories.name'],
    ['an address that is a list', repository({ url: [REPO.url] }), 'repositories.url'],
    ['a branch that is a flag', repository({ branch: true }), 'repositories.branch'],
    ['a token that is an object', repository({ githubToken: { a: SECRET } }), 'repositories.githubToken'],
    ['secrets that are no list', { secrets: 'LOG_LEVEL' }, 'secrets'],
    ['secrets that are null', { secrets: null }, 'secrets'],
    ['a secret that is no text', { secrets: ['LOG_LEVEL', 5] }, 'secrets'],
  ])('%s', async (_what, over, field) => {
    await refused(whole(over), 400, wrong(field));
  }, LONG);

  it('a file without a path', async () => {
    const r = await untouched(() => post(whole(file({ path: undefined }))));
    expect([r.status, r.body]).toEqual([400, { success: false, error: expect.toBeOneOf([wrong('files.path'), `A settings file has no path. ${NOTHING}`]) }]);
  }, LONG);

  it('a body that is a list', async () => {
    await refused([whole()], 400, `The form could not be read: it is no JSON object. ${NOTHING}`);
  }, LONG);

  it.each<[string, Form, string]>([
    ['of the form', { bogus: SECRET }, 'bogus'],
    ['of a file', file({ mode: 'x' }), 'files.mode'],
    ['of a repository', repository({ token: SECRET }), 'repositories.token'],
  ])('a field that the manager does not know, %s', async (_where, over, field) => {
    await refused(whole(over), 400, `The form could not be read: the manager does not know its field ${field}. ${NOTHING}`);
  }, LONG);
});

describe('27, K2: the stores', () => {
  it('the list of the bots does not read: the gate answers', async () => {
    fs.writeFileSync(registryFile, '{"cut":');
    // The first look takes a copy of the damaged file.
    const fault = containerManager.registryFault();
    expect(fault).toEqual(expect.any(String));
    try {
      await refused(whole(), 503, fault!, { broken: true });
    } finally {
      fs.rmSync(registryFile);
    }
  }, LONG);

  it('the list of the sources does not read', async () => {
    fs.writeFileSync(sourcesFile, '{"cut":');
    const fault = sourceManager.sourceRegistryFault();
    expect(fault).toMatch(/^The source registry \(sources\.json\) cannot be read/);
    await refused(whole(), 503, `${fault} ${NOTHING}`);
  }, LONG);

  it('the manager shuts down: the gate answers', async () => {
    vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true);
    await refused(whole(), 503, containerManager.SHUTDOWN_REFUSAL);
  }, LONG);

  it('a shutdown that begins while the deployment mode is read', async () => {
    const shutdown = vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(false);
    let looks = 0;
    h.onMode = () => { looks++; shutdown.mockReturnValue(true); };
    await refused(whole(), 503, containerManager.SHUTDOWN_REFUSAL);
    expect(looks).toBeGreaterThan(0);
  }, LONG);

  it.each([
    'The deployment mode could not be detected: docker did not answer. Nothing was decided or saved; it is retried on the next use.',
    'The deployment mode is undecided: config.json could not be read (it was cut). Repair it, or replace it by setting the mode: PUT /api/system/deployment {"mode":"casaos"|"docker"}.',
  ])('the deployment mode can\'t be told: %s', async (text) => {
    h.onMode = () => { throw new Error(text); };
    await refused(whole(), 503, `${text} ${NOTHING}`);
  }, LONG);

  it.each<[string, Form]>([
    ['a form with secrets', whole()], ['a form without one', { form: FORM, sourceId: 'src1', name: NAME, vars: { DATA_BACKEND: 'file' } }],
  ])('secrets can\'t be saved: %s', async (_what, form) => {
    vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('env-encryption.key exists but is empty or damaged');
    await refused(form, 503, `Secrets cannot be saved: env-encryption.key exists but is empty or damaged. ${NOTHING}`);
  }, LONG);
});

describe('27, K3: the source', () => {
  const NOT_HERE = `The code is not on this machine yet; get it first. ${NOTHING}`;
  const UNREAD = `The files of the code could not be read. ${NOTHING}`;

  it('it is not in the list', async () => {
    await refused(whole({ sourceId: 'gone' }), 409, `The address of the code is not in the manager's list any more. ${NOTHING}`);
  }, LONG);

  it.each<[string, () => void, string]>([
    ['its code is not on this machine', () => fs.rmSync(h.repo, { recursive: true, force: true }), NOT_HERE],
    ['a clone that was cut before its index was written', () => fs.rmSync(path.join(h.repo, '.git', 'index')), NOT_HERE],
    ['its .env.example does not read', () => unreadable('.env.example'), UNREAD],
    ['its compose file does not read', () => unreadable('docker-compose.yml'), UNREAD],
  ])('%s', async (_what, prepare, text) => {
    prepare();
    await refused(whole(), 409, text);
  }, LONG);

  it('ruling 5: an .env.example that does not read lets no needed setting through', async () => {
    repoFile('.env.example', 'GUILD_ID= # required\n');
    await refusedFor(whole(), [needed('GUILD_ID', 'Discord Server (Guild) ID')]);
    unreadable('.env.example');
    await refused(whole(), 409, UNREAD);
  }, LONG);

  it('a ready image needs no code', async () => {
    await added(ofImage());
  }, LONG);
});

describe('27, K4: the name', () => {
  it.each(['', '   ', '!!!', '_-_', 'Unnamed', ' unnamed '])('"%s"', async (name) => {
    await refused(whole({ name }), 400, `Give the bot a name with at least one letter or digit. ${NOTHING}`);
  }, LONG);
});

describe('27 and 29, K5: the names of the settings', () => {
  const PLACE = (n: number) => `The name of setting ${n} has a character that is not a letter, a digit or "_", or begins with a digit. ${NOTHING}`;
  const LOOKS = (n: number) => `The name of setting ${n} looks like a secret. Put the secret into the value and give the setting a short name. ${NOTHING}`;
  const DIGITS = `A setting has a name of digits only. Give it a name that begins with a letter. ${NOTHING}`;
  /** The name stands third, but one of digits, which JSON puts first. */
  const third = (name: string): Form => whole({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'info', [name]: 'x', DISCORD_TOKEN: SECRET } });
  async function refusedName(form: Form, name: string, text: string): Promise<void> {
    const r = await refused(form, 400, text);
    expect([r.text, printed.join('\n'), frames.join('\n')].filter(told => told.includes(name))).toEqual([]);
  }

  it.each<[string, string, string]>([
    ['a Discord token', 'MTk4NzY1.Qv7Lw2.XrT9pZbK4mN8cD3f', PLACE(3)],
    ['a hyphen', 'my-key', PLACE(3)],
    ['a dot', 'discovery.type', PLACE(3)],
    ['a space', 'MY KEY', PLACE(3)],
    ['an equals sign', 'MY=KEY', PLACE(3)],
    ['a line end', 'MY_KEY\n', PLACE(3)],
    ['a digit in front', '2FAST', PLACE(3)],
    ['32 letters and digits in mixed case', 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY', LOOKS(3)],
    ['40 characters of small hex', 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3', LOOKS(3)],
    ['32 capitals and digits without _', 'AB3DE5FG7HJ9KL2MN4PQ6RS8TU1VW3XY', LOOKS(3)],
    ['20 characters with a digit', 'abcdefghijklmnopqrs1', LOOKS(3)],
    ['small letters with _', 'my_very_long_setting_2', LOOKS(3)],
    ['a long name of another kind', 'myVeryLongSettingName2', LOOKS(3)],
    ['a name of digits only', '1234567890123456789012', DIGITS],
    ['a short name of digits only', '42', DIGITS],
  ])('refused, by its place alone: %s', async (_what, name, text) => {
    await refusedName(third(name), name, text);
  }, LONG);

  it('the place is counted from 1 over all entries', async () => {
    await refusedName(whole({ vars: { 'my-key': 'x', ...VARS } }), 'my-key', PLACE(1));
    await refusedName(whole({ vars: { ...VARS, 'my-key': 'x' } }), 'my-key', PLACE(4));
  }, LONG);

  it('a setting without a name', async () => {
    const r = await untouched(() => post(third('')));
    expect([r.status, r.body]).toEqual([400, { success: false, error: expect.stringMatching(/Nothing was added\.$/) }]);
  }, LONG);

  it.each<[string, string]>([
    ['capitals and digits with _', 'MY_LONG_SETTING_NAME_2'], ['a short one in small letters', 'prefix'], ['19 characters with a digit', 'abcdefghijklmnopqr1'],
    ['a long one without a digit', 'myVeryLongSettingName'], ['a _ in front', '_PREFIX'],
  ])('taken: %s', async (_what, name) => {
    const { id } = await added(third(name));
    expect(envStore(id).vars[name]).toBe('x');
  }, LONG);

  it('taken: a name of the second kind that the form offers', async () => {
    repoFile('.env.example', 'myVeryLongSettingName2=\n');
    const { id } = await added(third('myVeryLongSettingName2'));
    expect(envStore(id).vars.myVeryLongSettingName2).toBe('x');
  }, LONG);

  it('ruling on point 7: a name that the env store loses, and names that only the manager writes', async () => {
    const text = JSON.stringify(whole()).replace('"LOG_LEVEL":"info"', '"LOG_LEVEL":"info","__proto__":"x"');
    expect(Object.keys(JSON.parse(text).vars)).toContain('__proto__');
    await refused(text, 400, `The setting __proto__ can't be saved: the env store cannot hold this name. ${NOTHING}`);
    for (const name of ['BOT_ID', 'BOT_MANAGER_UPDATE_TOKEN', 'BOT_MANAGER_INTERNAL_URL', 'DEV_SITE_URL']) {
      await refused(withVars({ [name]: 'x' }), 400, `The setting ${name} can't be saved: only the manager writes it. ${NOTHING}`);
    }
    await refused(ofImage({ vars: { BOT_ID: 'x' } }), 400, `The setting BOT_ID can't be saved: only the manager writes it. ${NOTHING}`);
  }, LONG);
});

describe('27 and 28, K6: the needed values', () => {
  const TOKEN_ROW = needed('DISCORD_TOKEN', 'Discord Bot Token');
  const GUILD = needed('GUILD_ID', 'Discord Server (Guild) ID');
  const EXAMPLE = ['DISCORD_TOKEN=example-default-token', 'GUILD_ID= # required', 'CLIENT_ID= # optional', ...['REGION', 'ZONE', 'SELF', 'BARE', 'HELPER', 'BLANKED'].map(key => `${key}= # required`)].join('\n');
  const COMPOSE = [
    'services:', '  app:', '    build: .', '    environment:', '      REGION: eu', '      ZONE: ${HOST_ZONE}', '      SELF: ${SELF}', '      BARE: $BARE', "      BLANKED: ''",
    '  worker:', '    build: .', '    environment:', '      HELPER: there', '      BLANKED: there', '',
  ].join('\n');
  /** What is needed whatever the form holds: a key set to itself or to nothing is not set. */
  const OPEN = [TOKEN_ROW, GUILD, needed('SELF'), needed('BARE'), needed('BLANKED')];
  const FILLED = { DISCORD_TOKEN: SECRET, GUILD_ID: '1', SELF: 's', BARE: 'b', BLANKED: 'c' };
  const ROWS = [
    row({ key: 'STORAGE', displayLabel: 'Storage', defaultValue: 's3' }),
    row({ key: 'BUCKET', displayLabel: 'Bucket', requiredWhen: { key: 'STORAGE', equals: ['s3', 'minio'] } }),
    row({ key: 'FOLDER', displayLabel: 'Folder', required: true, requiredWhen: { key: 'STORAGE', equals: 'disk' } }),
    row({ key: 'REGION_OF_S3', displayLabel: 'S3 region', required: true, showWhen: { key: 'STORAGE', equals: 's3' } }),
    row({ key: 'DB_NOTE', displayLabel: 'Database note', required: true, showWhen: { key: 'DATA_BACKEND', equals: 'postgres' } }),
    row({ key: 'UNUSED', displayLabel: 'Unused', required: true, inactive: 'Not used on this server' }),
  ];
  const form = (vars: Record<string, string>) => whole({ vars });
  beforeEach(() => {
    repoFile('.env.example', EXAMPLE);
    repoFile('docker-compose.yml', COMPOSE);
    h.rows = ROWS;
  });

  it.each<[string, Record<string, string>, Problem[]]>([
    ['nothing typed; a default is not a typed value', { DATA_BACKEND: 'file' }, OPEN],
    ['requiredWhen and showWhen met', { DATA_BACKEND: 'file', STORAGE: ' s3 ' }, [...OPEN, needed('BUCKET', 'Bucket'), needed('REGION_OF_S3', 'S3 region')]],
    ['requiredWhen met by the second of two values', { DATA_BACKEND: 'file', STORAGE: 'minio' }, [...OPEN, needed('BUCKET', 'Bucket')]],
    ['requiredWhen met by another value', { DATA_BACKEND: 'file', STORAGE: 'disk' }, [...OPEN, needed('FOLDER', 'Folder')]],
    ['a row that the mode shows which the create adds itself', {}, [...OPEN, needed('DB_NOTE', 'Database note')]],
    ['one typed as a blank', { DATA_BACKEND: 'file', ...FILLED, GUILD_ID: '  ' }, [GUILD]],
    ['a needed secret typed as a blank', { DATA_BACKEND: 'file', ...FILLED, DISCORD_TOKEN: '  ' }, [TOKEN_ROW]],
  ])('%s', async (_what, vars, problems) => {
    await refusedFor(form(vars), problems);
  }, LONG);

  it.each(['${DISCORD_TOKEN:?set the token}', '${DISCORD_TOKEN?set the token}'])('the compose only demands the token, %s: missing or blank it is refused, typed it is stored', async (demand) => {
    repoFile('docker-compose.yml', COMPOSE.replace('      REGION: eu\n', () => `      REGION: eu\n      DISCORD_TOKEN: ${demand}\n`));
    const { DISCORD_TOKEN: token, ...rest } = FILLED;
    await refusedFor(form({ DATA_BACKEND: 'file', ...rest }), [TOKEN_ROW]);
    await refusedFor(form({ DATA_BACKEND: 'file', ...rest, DISCORD_TOKEN: '' }), [TOKEN_ROW]);
    const { id } = await added(form({ DATA_BACKEND: 'file', ...rest, DISCORD_TOKEN: token }));
    expect(envManager.getEnvVars(id)).toEqual({ DATA_BACKEND: 'file', ...FILLED });
  }, LONG);

  it('a chosen secret that is needed and blank', async () => {
    await refusedFor(whole({ vars: { DATA_BACKEND: 'file', ...FILLED, GUILD_ID: '' }, secrets: ['GUILD_ID'] }), [GUILD]);
  }, LONG);

  it('all that is open filled in: stored, and what the compose sets is left to it', async () => {
    const { id } = await added(form({ DATA_BACKEND: 'file', ...FILLED }));
    expect(envManager.getEnvVars(id)).toEqual({ DATA_BACKEND: 'file', ...FILLED });
  }, LONG);

  it('ruling 3: a blank for a needed setting that the compose sets is left out, a value for it is stored', async () => {
    const { id } = await added(form({ DATA_BACKEND: 'file', ...FILLED, REGION: '', ZONE: '  ', HELPER: 'mine' }));
    expect(envManager.getEnvVars(id)).toEqual({ DATA_BACKEND: 'file', ...FILLED, HELPER: 'mine' });
    const { envVars, adding } = stored(id);
    expect([Object.keys(envVars), adding.vars].filter(names => names.includes('REGION') || names.includes('ZONE'))).toEqual([]);
  }, LONG);

  it('ruling 3: a blank for a setting that is not needed and that the compose sets is left out too', async () => {
    repoFile('docker-compose.yml', COMPOSE.replace('      REGION: eu\n', '      REGION: eu\n      COLOUR: blue\n      OWN: ${OWN}\n'));
    const { id } = await added(form({ DATA_BACKEND: 'file', ...FILLED, COLOUR: ' ', OWN: '' }));
    expect(envManager.getEnvVars(id)).toEqual({ DATA_BACKEND: 'file', ...FILLED, OWN: '' });
    expect(stored(id).adding.vars).not.toContain('COLOUR');
  }, LONG);

  it('the form of the route and the check agree: what is refused is what the served rows mark', async () => {
    const { vars } = (await request('GET', '/api/sources/src1/envs')).body;
    const typed: Record<string, string> = { DATA_BACKEND: 'file', STORAGE: 's3' };
    const holds = (when: any) => [when.equals].flat().includes(typed[when.key] ?? '');
    const marked = vars.filter((v: any) => !v.autoWired && !v.inactive && (!v.showWhen || holds(v.showWhen)) && (v.requiredWhen ? holds(v.requiredWhen) : v.required) && !typed[v.key]);
    expect(marked.length).toBeGreaterThan(0);
    await refusedFor(form(typed), marked.map((v: any) => needed(v.key, v.displayLabel || v.key)));
  }, LONG);

  it('a compose that does not parse sets nothing: the needed setting is not let through', async () => {
    h.rows = [];
    repoFile('.env.example', 'GUILD_ID= # required\n');
    repoFile('docker-compose.yml', 'services:\n  app:\n    environment:\n      GUILD_ID: "5"\n   worker: [\n');
    const r = await untouched(() => post(form({ DATA_BACKEND: 'file' })));
    expect([r.status, r.body]).toEqual(expect.toBeOneOf([
      [400, { success: false, error: `${GUILD[1]} ${NOTHING}`, problems: [{ key: 'GUILD_ID', text: GUILD[1] }] }],
      [409, { success: false, error: `The files of the code could not be read. ${NOTHING}` }],
    ]));
  }, LONG);

  it('a setting that the manager wires itself is not needed', async () => {
    h.rows = [];
    fs.rmSync(path.join(h.repo, 'docker-compose.yml'));
    repoFile('package.json', JSON.stringify({ dependencies: { pg: '8' } }));
    repoFile('.env.example', 'DATABASE_URL= # required\nGUILD_ID= # required\n');
    await refusedFor(form({ DATA_BACKEND: 'file' }), [GUILD]);
    await added(form({ DATA_BACKEND: 'file', GUILD_ID: '1' }));
  }, LONG);

  it('a token inside a guided settings file: the token setting is not needed, and it is without that file', async () => {
    h.rows = [];
    fs.rmSync(path.join(h.repo, 'docker-compose.yml'));
    repoFile('.env.example', 'TOKEN=\n');
    const typed = { form: FORM, sourceId: 'src1', name: NAME, vars: { LOG_LEVEL: 'info' } };
    await refusedFor(typed, [needed('TOKEN', 'Discord Bot Token')]);
    writeSources('https://github.com/x/open-ticket');
    await refusedFor(typed, [needed('TOKEN', 'Discord Bot Token')]);
    repoFile('config/general.jsonc', '{"token":"INSERT_BOT_TOKEN","serverId":"DISCORD_SERVER_ID"}');
    await added(typed);
  }, LONG);

  it('the needed settings of a known image, without a scan of it', async () => {
    const text = fs.readFileSync(sourcesFile, 'utf-8').replace(IMAGE, 'phasecorex/red-discordbot:latest');
    fs.writeFileSync(sourcesFile, text);
    await refusedFor(ofImage({ vars: { LOG_LEVEL: 'info' } }), [needed('TOKEN', 'Discord Bot Token'), needed('PREFIX', 'Command Prefix')]);
    expect(h.inspected).toBe(0);
    await added(ofImage({ vars: { TOKEN: SECRET, PREFIX: '!' } }));
  }, LONG);
});

describe('27, K7: the values', () => {
  const COUNT = 'Fleet Shard Count takes a whole number from 1.';
  const SECONDS = 'Fleet Takeover Seconds takes a whole number from 15 to 3600.';
  const CHOICE = 'Data Backend takes one of: postgres, file.';

  it.each<[string, Record<string, string>, Problem[]]>([
    ['no number, which is not quoted', { FLEET_SHARD_COUNT: SECRET }, [['FLEET_SHARD_COUNT', 'Fleet Shard Count takes a number.']]],
    ['under its bound', { FLEET_SHARD_COUNT: '0' }, [['FLEET_SHARD_COUNT', COUNT]]],
    ['over its bound', { FLEET_TAKEOVER_SECONDS: '3601' }, [['FLEET_TAKEOVER_SECONDS', SECONDS]]],
    ['not whole', { FLEET_TAKEOVER_SECONDS: '20.5' }, [['FLEET_TAKEOVER_SECONDS', SECONDS]]],
    ['none of the choices, which is not quoted', { DATA_BACKEND: SECRET }, [['DATA_BACKEND', CHOICE]]],
    ['a NUL', { DISCORD_TOKEN: `${SECRET}${NUL}` }, [['DISCORD_TOKEN', 'DISCORD_TOKEN has a NUL character in its value.']]],
    ['half of a character', { LOG_LEVEL: `${SECRET}${HALF}` }, [['LOG_LEVEL', 'LOG_LEVEL has half of a character in its value.']]],
  ])('%s', async (_what, vars, problems) => {
    await refusedFor(withVars(vars), problems);
  }, LONG);

  it('all at once, beside a needed setting', async () => {
    repoFile('.env.example', 'GUILD_ID= # required\n');
    await refusedFor(withVars({ FLEET_SHARD_COUNT: '0', DATA_BACKEND: 'mysql', LOG_LEVEL: NUL, API_KEY: `${SECRET}${HALF}` }), [
      needed('GUILD_ID', 'Discord Server (Guild) ID'), ['FLEET_SHARD_COUNT', COUNT], ['DATA_BACKEND', CHOICE],
      ['LOG_LEVEL', 'LOG_LEVEL has a NUL character in its value.'], ['API_KEY', 'API_KEY has half of a character in its value.'],
    ]);
  }, LONG);

  it('numbers at their bounds are taken', async () => {
    const { id } = await added(withVars({ FLEET_SHARD_COUNT: '1', FLEET_TAKEOVER_SECONDS: '3600' }));
    expect(envStore(id).vars).toMatchObject({ FLEET_SHARD_COUNT: '1', FLEET_TAKEOVER_SECONDS: '3600' });
  }, LONG);
});

describe('27, K8: the settings files', () => {
  const files = (...paths: string[]) => whole({ files: paths.map(p => ({ ...FILE, path: p })) });
  const badPath = (p: string) => `The path of the settings file ${p} must begin with "/" and hold no "..". ${NOTHING}`;

  it.each<[string, Form, string]>([
    ['an empty path', files(''), `A settings file has no path. ${NOTHING}`],
    ['a blank path', files(P, '  '), `A settings file has no path. ${NOTHING}`],
    ['no / in front', files('app/settings.conf'), badPath('app/settings.conf')],
    ['no / in front, told trimmed', files(' app/settings.conf '), badPath('app/settings.conf')],
    ['a .. in the middle', files('/app/../etc/passwd'), badPath('/app/../etc/passwd')],
    ['a .. at the end', files('/app/..'), badPath('/app/..')],
    ['one path twice', files(P, '/app/b.conf', P), `The settings file ${P} is in the list twice. ${NOTHING}`],
    ['one path twice, once with a blank behind it', files(P, `${P} `), `The settings file ${P} is in the list twice. ${NOTHING}`],
  ])('%s', async (_what, form, text) => {
    await refused(form, 400, text);
  }, LONG);

  it('a text with half of a character', async () => {
    await refusedFor(whole({ files: [{ ...FILE, body: `${SECRET}${HALF}` }] }), [[P, `The text of the settings file ${P} has half of a character in it.`]]);
  }, LONG);

  it('two dots inside a name are taken, and the path is stored without the blanks around it', async () => {
    const { id } = await added(files(' /app/a..b.conf '));
    expect(configFileManager.getConfigFilesStrict(id)).toEqual([{ ...FILE, path: '/app/a..b.conf' }]);
  }, LONG);
});

describe('27, K9: the module collections', () => {
  const NONE_TAKEN = `${NAME} takes no module repositories at its first start. ${NOTHING}`;
  const repositories = (...list: Form[]) => whole({ repositories: list });

  it('a source that takes none, and a ready image', async () => {
    writeSources(PLAIN_BOT);
    await refused(whole({ vars: { LOG_LEVEL: 'info' } }), 409, NONE_TAKEN);
    await refused(ofImage({ repositories: [REPO] }), 409, NONE_TAKEN);
  }, LONG);

  it('an empty list asks nothing', async () => {
    writeSources(PLAIN_BOT);
    await added(whole({ vars: { LOG_LEVEL: 'info' }, repositories: [] }));
  }, LONG);

  it.each<[string, Form, string]>([
    ['no name', repositories({ ...REPO, name: '  ' }), 'A module repository needs a name and an address.'],
    ['no address', repositories({ name: 'Extras' }), 'A module repository needs a name and an address.'],
    ['the address of a page', repositories({ ...REPO, url: `${REPO.url}/tree/main` }), 'The address of the module repository Extras has /tree/ or /blob/ in it. Give the address of the repository alone; the branch has its own field.'],
    ['a login in the address, which is not repeated', repositories({ ...REPO, url: `https://me:${SECRET}@github.com/x/extras` }), 'The address of the module repository Extras has a login in it. Leave it out of the address and put a token in the Token field.'],
    ['one twice', repositories(REPO, { name: 'Again', url: `${REPO.url}.git` }), 'The module repository Again is in the list twice, with the same address and branch.'],
  ])('%s', async (_what, form, text) => {
    await refused(form, 400, `${text} ${NOTHING}`);
  }, LONG);

  it('stored as the present route stores them: trimmed, on main without a branch, and without an empty token', async () => {
    const { id } = await added(repositories({ name: ' Extras ', url: ` ${REPO.url} `, branch: ' ', githubToken: '' }, { ...REPO, name: 'Next', branch: 'next' }));
    expect(stored(id).firstRepos).toEqual([
      { id: expect.any(String), name: 'Extras', url: REPO.url, branch: 'main' },
      { id: expect.any(String), name: 'Next', url: REPO.url, branch: 'next', token: expect.stringMatching(/^v2:/) },
    ]);
  }, LONG);
});

describe('27, K10 and what is thrown', () => {
  it('docker does not list its projects', async () => {
    h.listing = async () => { throw new Error('the daemon is gone'); };
    await refused(whole(), 500, `docker did not list its compose projects (the daemon is gone), so the name could not be checked against them. ${NOTHING}`);
  }, LONG);

  it('an error in the checks that quotes a typed secret: 500 without it', async () => {
    vi.spyOn(sourceManager, 'getSource').mockImplementation(() => { throw new Error(`it broke at ${SECRET}`); });
    await refused(whole(), 500, `it broke at ***. ${NOTHING}`);
  }, LONG);

  it('the values can\'t be written: 500 with the text of the add, and no bot, folder or event', async () => {
    fs.mkdirSync(botsDir, { recursive: true });
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((target, ...rest) => {
      if (path.basename(String(target)) === 'storage.json') throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' });
      write(target, ...rest);
    });
    await refused(whole(), 500, `${NAME} was not added: the manager could not save what you typed (${NO_ROOM}).`);
  }, LONG);
});

describe('the names in `secrets`, and the blanks', () => {
  const KEY = 'ENCRYPTION_KEY';

  it('a chosen setting is stored as a secret', async () => {
    const { id } = await added(withVars({ [KEY]: SECRET }, { secrets: [KEY] }));
    expect(envStore(id)).toEqual({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'info' }, encrypted: { DISCORD_TOKEN: expect.stringMatching(/^v2:/), [KEY]: expect.stringMatching(/^v2:/) }, secret: [KEY] });
    expect(stored(id).envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'info' });
  }, LONG);

  it('ruling on point 3: a needed key whose name says nothing is a plain setting unless `secrets` names it', async () => {
    repoFile('.env.example', `${KEY}= # required\n`);
    await refusedFor(whole(), [needed(KEY)]);
    const { id } = await added(withVars({ [KEY]: 'plain' }));
    expect(envStore(id).vars[KEY]).toBe('plain');
  }, LONG);

  it('what the manager has to read itself can\'t be chosen', async () => {
    await refusedFor(whole({ secrets: ['DATA_BACKEND'] }), [['DATA_BACKEND', "DATA_BACKEND can't be kept as a secret: the manager itself has to read it."]]);
  }, LONG);

  it('ruling on point 7: a name in `secrets` that is not in `vars` is not quoted', async () => {
    await refused(whole({ secrets: [SECRET] }), 400, `The form could not be read: secrets names a setting that is not in vars. ${NOTHING}`);
    await refused(whole({ secrets: ['DISCORD_TOKEN', 'toString'] }), 400, `The form could not be read: secrets names a setting that is not in vars. ${NOTHING}`);
  }, LONG);

  it('a blank secret is left out: by its name, by its row, and by `secrets`, whose list loses it too', async () => {
    h.rows = [row({ key: 'PIN', sensitive: true })];
    const { id } = await added(withVars({ API_KEY: '', PIN: '  ', [KEY]: ' ' }, { secrets: [KEY] }));
    expect(envStore(id)).toEqual({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'info' }, encrypted: { DISCORD_TOKEN: expect.any(String) } });
    expect(stored(id).adding.vars).toEqual(Object.keys(VARS));
  }, LONG);

  it('a blank of a plain setting that nothing else sets is stored as typed', async () => {
    const { id } = await added(withVars({ LOG_LEVEL: '', NOTE: ' ' }));
    expect(envStore(id).vars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: '', NOTE: ' ' });
  }, LONG);
});

describe('30: the answer of a good add', () => {
  it('goes out when every store holds the form, with the name that the bot got and the id of its work; one bot:created without a secret', async () => {
    const first = await added(whole({ form: OTHER_FORM }));
    expect(first.name).toBe(NAME);
    await idle(first.id);
    frames = [];
    let then: any;
    atAnswer = () => {
      const bot = Object.values(bots()).find(b => b.addForm === FORM);
      then = bot && { bot, env: envManager.getEnvVars(bot.id), files: configFileManager.getConfigFilesStrict(bot.id), marked: fs.existsSync(path.join(botsDir, bot.id, '.adding')) };
    };
    const { id, name, opId } = await added(withVars({ ENCRYPTION_KEY: SECRET }, { secrets: ['ENCRYPTION_KEY'] }));
    expect(name).toBe(`${NAME} 2`);
    expect(then).toMatchObject({
      env: { ...VARS, ENCRYPTION_KEY: SECRET }, files: [FILE], marked: false,
      bot: { id, displayName: name, addForm: FORM, chain: { id: opId, kind: 'add', step: 'build' }, adding: { vars: [...Object.keys(VARS), 'ENCRYPTION_KEY'], files: [P] }, firstRepos: [{ name: 'Extras', url: REPO.url, branch: 'main' }] },
    });

    const lines = (await request('GET', `/api/bots/${id}/build-logs`)).text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const works = lines.filter(line => line.opId !== undefined).map(line => line.opId);
    expect([...new Set(works)]).toEqual([opId]);
    await idle(id);
    expect(stored(id).lastWork).toMatchObject({ id: opId, kind: 'add' });

    const created = pushed('bot:created');
    expect(created.map(f => f.data.id)).toEqual([id]);
    expect(created[0].data).toMatchObject({ displayName: name, addForm: FORM, activeOp: 'add', chain: { id: opId }, envVars: { LOG_LEVEL: 'info' }, firstRepos: [{ name: 'Extras', hasToken: true }] });
    expect(Object.keys(created[0].data.envVars)).toEqual(['DATA_BACKEND', 'LOG_LEVEL']);
    expect([pieces(frames.join('\n')), pieces(printed.join('\n'))]).toEqual([[], []]);
  }, LONG);
});

describe('31: the connection closes', () => {
  /** The add of FORM ended well once the bot said that it is online. */
  async function endsWell(): Promise<void> {
    await vi.waitFor(() => expect(Object.values(bots()).some(b => b.addForm === FORM && b.onlineWait)).toBe(true), { timeout: 30_000, interval: 10 });
    const [bot] = Object.values(bots());
    servers.local.closeAllConnections();
    await online(bot.id);
    expect(stored(bot.id).lastWork).toMatchObject({ kind: 'add', outcome: 'good', text: `${NAME} was added and started. It is online.` });
    expect(stored(bot.id)).not.toHaveProperty('adding');
    expect(envManager.getEnvVars(bot.id)).toEqual(VARS);
  }

  it('after the request was read: the add goes on to its end', async () => {
    buildWorks();
    const body = JSON.stringify(whole());
    const req = http.request({ socketPath, method: 'POST', path: ADD, agent: false, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } });
    req.on('error', () => {});
    const gone = new Promise<void>(resolve => req.on('close', () => resolve()));
    servers.local.once('request', (got: http.IncomingMessage) => got.on('end', () => req.destroy()));
    req.end(body);
    await gone;
    await endsWell();
  }, LONG);

  it('during the build, the start and the wait, with a window that follows its lines', async () => {
    buildWorks();
    const at: string[] = [];
    fake.onBuild = () => { at.push('build'); servers.local.closeAllConnections(); };
    fake.onUp = () => { at.push('start'); servers.local.closeAllConnections(); };
    const { id } = await added();
    request('GET', `/api/bots/${id}/build-logs`).catch(() => {});
    await endsWell();
    expect(at).toEqual(['build', 'start']);
  }, LONG);
});

describe('32: the size of the form', () => {
  const large = (mb: number) => whole({ files: [{ ...FILE, body: 'x'.repeat(mb * 1024 * 1024) }] });

  it('1.5 MB is stored whole', async () => {
    const form = large(1.5);
    const { id } = await added(form);
    expect(configFileManager.getConfigFilesStrict(id)[0].body === form.files[0].body).toBe(true);
  }, LONG);

  it('2.1 MB is refused with the text of the add', async () => {
    await refused(large(2.1), 413, TOO_LARGE);
  }, LONG);

  it('150 kB to another route is refused as today', async () => {
    const body = JSON.stringify({ sourceId: 'src1', displayName: NAME, envVars: { LOG_LEVEL: 'x'.repeat(150 * 1024) } });
    const r = await untouched(() => request('POST', '/api/bots', body));
    expect([r.status, r.body]).toEqual([413, { success: false, error: 'The request body is over 100 KB. Nothing was changed.' }]);
  }, LONG);

  it('a form of another content type is read too', async () => {
    const r = await request('POST', ADD, JSON.stringify(whole()), 'text/plain');
    expect([r.status, r.body.success]).toEqual([200, true]);
  }, LONG);
});

describe('33: a form that has a bot', () => {
  const WORKED_ON = `${NAME} is being worked on (adding). Nothing was changed.`;
  const taken = (form: unknown, id: string, error: string) => refused(form, 409, error, { id });

  it('while the add runs', async () => {
    let open = () => {};
    let held = 0;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    // The build asks for the mode as well, and is held there; the form that is sent again is answered without it.
    atAnswer = () => { h.onMode = () => { held++; return gate; }; };
    const { id } = await added();
    await vi.waitFor(() => expect(held).toBeGreaterThan(0), { timeout: 30_000, interval: 5 });
    const waiting = held;
    try {
      await taken(whole({ name: 'Another name' }), id, WORKED_ON);
      expect(held).toBe(waiting);
    } finally {
      h.onMode = null;
      open();
    }
    await idle(id);
    expect([Object.keys(bots()), pushed('bot:created').length]).toEqual([[id], 1]);
  }, LONG);

  it('a copy of the form that waited for the deployment mode while the other one was stored, and the source is gone by then', async () => {
    let open = () => {};
    let held = 0;
    h.onMode = () => { held++; return new Promise<void>((resolve) => { open = resolve; }); };
    const copy = post(whole());
    await vi.waitFor(() => expect(held).toBe(1), { timeout: 30_000, interval: 5 });
    h.onMode = null;
    const { id } = await added();
    await idle(id);
    fs.writeFileSync(sourcesFile, JSON.stringify({ sources: {} }));
    open();
    const r = await copy;
    expect([r.status, r.body]).toEqual([409, { success: false, id, error: "The address of the code is not in the manager's list any more. Nothing was changed." }]);
    expect(Object.keys(bots())).toEqual([id]);
  }, LONG);

  it('after the add ended well, and a new bot after that one was deleted', async () => {
    buildWorks();
    const { id } = await added();
    await idle(id);
    await online(id);
    await taken(whole(), id, `${NAME} was added already. Change it in its settings.`);
    expect((await request('DELETE', `/api/bots/${id}?keepData=false&keepEnv=false`)).body).toMatchObject({ success: true });
    const again = await added();
    expect(again.id).not.toBe(id);
    expect(Object.keys(bots())).toEqual([again.id]);
  }, LONG);

  it('after it ended well: told so, whatever else the request holds and whatever does not answer', async () => {
    buildWorks();
    const { id } = await added();
    await idle(id);
    await online(id);
    const told = `${NAME} was added already. Change it in its settings.`;
    await taken(whole({ keep: ['DISCORD_TOKEN'], repositories: [{ ...REPO, keepToken: true }] }), id, told);
    await taken(whole({ sourceId: '' }), id, told);
    await taken({ form: FORM, name: 5, vars: [], files: 'none', bogus: SECRET }, id, told);
    h.onMode = () => { throw new Error('the mode is not known'); };
    h.listing = async () => { throw new Error('the daemon is gone'); };
    await taken(whole(), id, told);
    vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('the key file is damaged');
    await taken(whole(), id, told);
    const { sources } = JSON.parse(fs.readFileSync(sourcesFile, 'utf-8'));
    fs.writeFileSync(sourcesFile, JSON.stringify({ sources: { img1: sources.img1 } }));
    await taken(whole(), id, told);
    expect(Object.keys(bots())).toEqual([id]);
  }, LONG);
});

describe('34: the present ways to add a bot', () => {
  const shown = (id: string) => JSON.parse(JSON.stringify(containerManager.withoutRecordSecrets(containerManager.getBot(id))));
  function expectPresent(bot: any): void {
    for (const field of ['addForm', 'adding', 'chain', 'lastWork']) expect(bot).not.toHaveProperty(field);
    expect(bot.status).toBe('stopped');
    expect(fake.calls.filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
  }

  it('POST /api/bots answers the bot, pushes it, and nothing builds it; a needed setting is not asked for', async () => {
    repoFile('.env.example', 'GUILD_ID= # required\n');
    const r = await request('POST', '/api/bots', JSON.stringify({ sourceId: 'src1', displayName: NAME, envVars: { FLEET_SHARD_COUNT: 2 } }));
    const [bot] = Object.values(bots());
    expect([r.status, r.body]).toEqual([200, { success: true, bot: shown(bot.id) }]);
    expect(bot).toMatchObject({ displayName: NAME, envVars: { DATA_BACKEND: 'postgres', FLEET_SHARD_COUNT: '2' } });
    expect(pushed().map(f => [f.type, f.data])).toEqual([['bot:created', r.body.bot]]);
    expectPresent(bot);
  }, LONG);

  it('the present form sends its four calls', async () => {
    const plan = { sourceId: 'src1', name: NAME, vars: { ...VARS }, configFiles: [FILE], repos: [REPO] };
    const result = await api.installBot(new Client({ socketPath }), plan, api.newInstall(), () => {});
    const [bot] = Object.values(bots());
    expect(result).toMatchObject({ ok: true, botId: bot.id });
    expect(asked).toEqual(['POST /api/bots', `PUT /api/bots/${bot.id}/env`, `PUT /api/bots/${bot.id}/config`, `PUT /api/bots/${bot.id}/first-repos`]);
    expect(envManager.getEnvVars(bot.id)).toEqual(VARS);
    expect(configFileManager.getConfigFilesStrict(bot.id)).toEqual([FILE]);
    expect(bot.firstRepos).toMatchObject([{ name: 'Extras', url: REPO.url, branch: 'main' }]);
    expectPresent(bot);
  }, LONG);

  it('dbm bots create sends one', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`dbm ended with ${code}`); });
    await expect(dispatch(new Client({ socketPath }), ['bots', 'create'], { source: 'src1', name: NAME })).rejects.toThrow('dbm ended with 0');
    await expect(dispatch(new Client({ socketPath }), ['bots', 'create'], { image: IMAGE, name: 'Image Bot' })).rejects.toThrow('dbm ended with 0');
    expect(asked).toEqual(['POST /api/bots', 'POST /api/bots']);
    expect(Object.values(bots()).map(b => b.displayName)).toEqual([NAME, 'Image Bot']);
    Object.values(bots()).forEach(expectPresent);
  }, LONG);

  it('PUT /:id/first-repos refuses in its own words', async () => {
    const { id } = (await request('POST', '/api/bots', JSON.stringify({ sourceId: 'src1', displayName: NAME }))).body.bot;
    const put = async (repositories: unknown) => { const r = await request('PUT', `/api/bots/${id}/first-repos`, JSON.stringify({ repositories })); return [r.status, r.body]; };
    expect(await put('extras')).toEqual([400, { success: false, error: 'repositories must be a list of { name, url, branch, githubToken }. Nothing was saved.' }]);
    expect(await put([{ ...REPO, name: 5 }])).toEqual([400, { success: false, error: 'repositories must be a list of { name, url, branch, githubToken }. Nothing was saved.' }]);
    expect(await put([{ name: 'Extras' }])).toEqual([400, { success: false, error: 'A module repository needs a name and an address. Nothing was saved.' }]);
    expect(await put([REPO])).toEqual([200, { success: true }]);
  }, LONG);
});

describe('35: the call of the client', () => {
  const FULL = whole({ secrets: ['LOG_LEVEL'] });
  const send = async (answer: Parameters<ReturnType<typeof fakeManager>['on']>[2]) => {
    const f = fakeManager().on('POST', ADD, answer);
    const form = structuredClone(FULL);
    const result = await (api as any).addBot(f.client, form);
    expect(form, 'the form keeps its id and what was typed').toEqual(FULL);
    expect(f.calls).toEqual([{ method: 'POST', path: ADD, body: FULL }]);
    return result;
  };

  it('a good answer', async () => {
    const value = { id: 'b9', name: `${NAME} 2`, opId: 'w1', again: false };
    expect(await send(ok({ success: true, ...value }))).toEqual({ ok: true, value: expect.objectContaining(value) });
  });

  it('a refusal with problems', async () => {
    const problems = [{ key: 'GUILD_ID', text: 'Server is needed.' }];
    expect(await send(refusal(400, { success: false, error: `Server is needed. ${NOTHING}`, problems }))).toEqual({ ok: false, status: 400, text: `Server is needed. ${NOTHING}`, problems });
  });

  it('a refusal with the id of the bot that has the form', async () => {
    const text = `${NAME} was added already. Change it in its settings.`;
    expect(await send(refusal(409, { success: false, id: 'b9', error: text }))).toEqual({ ok: false, status: 409, text, problems: [], id: 'b9' });
  });

  it.each<[string, Parameters<ReturnType<typeof fakeManager>['on']>[2]]>([
    ['no answer', noAnswer()], ['an answer that is no JSON', { status: 502, ok: false, body: '<html>' }], ['a good answer that names no bot', ok({ success: true })],
  ])('%s: neither added nor refused', async (_what, answer) => {
    const result = await send(answer);
    expect(result).toEqual({ ok: null, text: expect.stringMatching(/\S/) });
    expect(result.text).not.toMatch(/nothing was added/i);
  });

  it('no answer within 60 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let result: any;
      const sent = send(() => new Promise(() => {})).then((r) => { result = r; });
      await vi.advanceTimersByTimeAsync(59_000);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_500);
      await sent;
      expect(result).toEqual({ ok: null, text: 'the manager did not answer within 60 s' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('51: a form that arrives damaged', () => {
  const cut = JSON.stringify(whole()).split(SECRET)[0] + SECRET;

  it.each<[string, string, string, string]>([
    ['cut inside the token', cut, 'application/json', ADD],
    ['a character set that the parser does not know', JSON.stringify(whole()), 'application/json; charset=x-none', ADD],
    ['a slash at the end of the address', cut, 'application/json', `${ADD}/`],
    ['the address in capitals', cut, 'application/json', '/API/BOTS/ADD'],
    ['both', cut, 'application/json', '/Api/Bots/Add/'],
  ])('%s', async (_what, body, type, url) => {
    const r = await untouched(() => request('POST', url, body, type));
    expect([r.status, r.body]).toEqual([400, { success: false, error: DAMAGED }]);
  }, LONG);
});

describe('52: the names that an image declares', () => {
  const DECLARED = ['discovery.type=single-node', 'my-key=x', 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY=1'];
  const form = () => ofImage({ vars: { DISCORD_TOKEN: SECRET, 'discovery.type': 'single-node', 'my-key': 'mine', aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY: '2' } });

  it('they are taken while the image is here', async () => {
    h.imageEnv = DECLARED;
    const { id } = await added(form());
    expect(envManager.getEnvVars(id)).toEqual(form().vars);
  }, LONG);

  it('they are refused by their place when it is gone, or when it does not declare them', async () => {
    const text = `The name of setting 2 has a character that is not a letter, a digit or "_", or begins with a digit. ${NOTHING}`;
    h.imageEnv = null;
    await refused(form(), 400, text);
    h.imageEnv = ['OTHER=1'];
    await refused(form(), 400, text);
    h.imageEnv = DECLARED.slice(0, 2);
    await refused(form(), 400, `The name of setting 4 looks like a secret. Put the secret into the value and give the setting a short name. ${NOTHING}`);
  }, LONG);

  it('docker is asked only when a name fails, and never for a bot from its code', async () => {
    const { id } = await added(ofImage());
    await idle(id);
    expect(h.inspected).toBe(0);
    await untouched(() => post(withVars({ 'my-key': 'x' }, { form: OTHER_FORM })));
    expect(h.inspected).toBe(0);
  }, LONG);

  it('the rows of the source route are those of today, with and without the scanned ones', async () => {
    h.imageEnv = DECLARED;
    const image = (await request('GET', '/api/sources/img1/envs')).body;
    expect([image.isImage, image.imageReady, image.vars.map((v: any) => [v.key, v.required])]).toEqual([true, true, [['discovery.type', false], ['my-key', false], ['aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY', false]]]);
    repoFile('.env.example', 'GUILD_ID= # required\n');
    repoFile('index.js', 'module.exports = process.env.SCANNED_SETTING;\n');
    const plain = (await request('GET', '/api/sources/src1/envs')).body;
    const scanned = (await request('GET', '/api/sources/src1/envs?scan=true')).body;
    expect([plain.tier2Ran, plain.sourceScan, scanned.tier2Ran, scanned.sourceScan]).toEqual([false, null, true, { scanned: 1, total: 1 }]);
    expect(plain.vars.map((v: any) => v.key)).not.toContain('SCANNED_SETTING');
    expect(scanned.vars.filter((v: any) => v.key !== 'SCANNED_SETTING')).toEqual(plain.vars);
    expect(scanned.vars.find((v: any) => v.key === 'SCANNED_SETTING')).toMatchObject({ required: false, source: 'source' });
  }, LONG);
});

describe('the made-up manager of the one screen, test/unit/one-manager.ts', () => {
  /** A made-up manager that knows src1 by the answer of the real route about it. `sets`: what the compose file of the case sets. */
  async function madeUp(sets: string[] = [], url = SMDB): Promise<OneManager> {
    const envs = (await request('GET', '/api/sources/src1/envs')).body;
    const manager = new OneManager({ bots: [] });
    Object.assign(manager, { stepMs: null, onlineMs: null, sources: [madeUpSource('src1', url, { envs, sets })] });
    return manager;
  }
  const sentTo = async (manager: OneManager, form: unknown) => { const { status, body } = await manager.client.request('POST', ADD, { body: form }); return [status, body]; };
  /** The real route refuses the form with this status, and the made-up manager answers the same whole. */
  async function sameRefusal(manager: OneManager, form: unknown, status: number): Promise<void> {
    const r = await untouched(() => post(form));
    expect([r.status, r.body.success]).toEqual([status, false]);
    expect(await sentTo(manager, form)).toEqual([r.status, r.body]);
    expect(manager.bots).toEqual([]);
  }
  const SETS = 'services:\n  app:\n    build: .\n    environment:\n      REGION: eu\n      COLOUR: blue\n';
  const NEEDS = { GUILD_ID: '1', STORAGE: 'disk', FOLDER: 'here' };
  const form = (vars: Record<string, unknown> = {}, over: Form = {}): Form => withVars({ ...NEEDS, ...vars }, over);
  beforeEach(() => {
    repoFile('.env.example', 'GUILD_ID= # required\nREGION= # required\n');
    repoFile('docker-compose.yml', SETS);
    h.rows = [row({ key: 'STORAGE', displayLabel: 'Storage' }), row({ key: 'FOLDER', displayLabel: 'Folder', requiredWhen: { key: 'STORAGE', equals: ['disk', 'nfs'] } }), row({ key: 'DB_NOTE', displayLabel: 'Database note', required: true, showWhen: { key: 'DATA_BACKEND', equals: 'postgres' } })];
  });

  it.each<[string, number, unknown]>([
    ['a list', 400, [form()]],
    ['a form id that is no uuid', 400, form({}, { form: 'form-1' })],
    ['a value that is a number', 400, form({ GUILD_ID: 5 })],
    ['a file without a text', 400, form({}, { files: [{ path: P }] })],
    ['a token that is no text', 400, form({}, { repositories: [{ ...REPO, githubToken: 5 }] })],
    ['a field that it does not know', 400, form({}, { bogus: 'x' })],
    ['a field of a collection that it does not know', 400, form({}, { repositories: [{ ...REPO, token: 'x' }] })],
    ['a name in keep that is not stored', 409, form({}, { keep: ['PIN'] })],
    ['a name in keep that no setting can have', 400, form({}, { keep: ['my-key'] })],
    ['keep that is no list', 400, form({}, { keep: 'PIN' })],
    ['a token that is kept and not stored', 409, form({}, { repositories: [{ name: REPO.name, url: REPO.url, branch: 'main', keepToken: true }] })],
    ['keepToken that is false', 400, form({}, { repositories: [{ ...REPO, keepToken: false }] })],
    ['a mark of 7 letters', 400, form({}, { request: 'abcdefg' })],
    ['a name in secrets that is not in vars', 400, form({}, { secrets: ['PIN'] })],
    ['a secret that the manager reads itself', 400, form({ WEBUI_PORT: '8080' }, { secrets: ['WEBUI_PORT'] })],
    ['a source that is not in the list', 409, form({}, { sourceId: 'gone' })],
    ['a name without a letter', 400, form({}, { name: '!!!' })],
    ['the name Unnamed', 400, form({}, { name: 'Unnamed' })],
    ['a setting with a hyphen in its name', 400, form({ 'my-key': 'x' })],
    ['a setting whose name is digits', 400, form({ 42: 'x' })],
    ['a setting whose name looks like a secret', 400, form({ abcdefghijklmnopqrs1: 'x' })],
    ['a setting that only the manager writes', 400, form({ BOT_ID: 'x' })],
    ['needed settings, one of them a blank secret', 400, whole({ vars: { STORAGE: 'nfs', DISCORD_TOKEN: ' ' } })],
    ['each wrong value at once, beside a needed one', 400, form({ GUILD_ID: '', FLEET_SHARD_COUNT: '0', FLEET_TAKEOVER_SECONDS: '20.5', DATA_BACKEND: 'mysql', LOG_LEVEL: NUL, OWN: HALF })],
    ['a number that is none', 400, form({ FLEET_SHARD_COUNT: 'two' })],
    ['a file without a path', 400, form({}, { files: [{ ...FILE, path: ' ' }] })],
    ['a path with two dots', 400, form({}, { files: [{ ...FILE, path: '/app/../x' }] })],
    ['one path twice', 400, form({}, { files: [FILE, { ...FILE, path: `${P} ` }] })],
    ['a file with half of a character', 400, form({}, { files: [{ ...FILE, body: HALF }] })],
    ['a collection without an address', 400, form({}, { repositories: [{ name: 'Extras' }] })],
    ['a collection with a login in its address', 400, form({}, { repositories: [{ ...REPO, url: 'https://me:x@github.com/x/extras' }] })],
    ['over 2 MB', 413, form({}, { files: [{ ...FILE, body: 'x'.repeat(2.1 * 1024 * 1024) }] })],
  ])('refuses as the real one: %s', async (_what, status, given) => {
    await sameRefusal(await madeUp(), given, status);
  }, LONG);

  it('refuses as the real one: code that is not here, and a collection for an app that takes none', async () => {
    const manager = await madeUp();
    fs.rmSync(h.repo, { recursive: true, force: true });
    manager.sources[0].isCloned = false;
    await sameRefusal(manager, form(), 409);
    bench.reset();
    writeSources(PLAIN_BOT);
    await sameRefusal(await madeUp([], PLAIN_BOT), whole({ vars: { LOG_LEVEL: 'info' } }), 409);
  }, LONG);

  it('takes the form as the real one, leaves out the same blanks, and refuses it again while the add runs and after it ended well', async () => {
    buildWorks();
    const manager = await madeUp(['REGION', 'COLOUR']);
    const given = form({ REGION: '', COLOUR: ' ', API_KEY: '', NOTE: '' }, { files: [{ ...FILE, path: ` ${P}` }] });
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    atAnswer = () => { h.onMode = () => gate; };
    const real = await added(given);
    const [status, made] = await sentTo(manager, given) as [number, { id: string; opId: string }];
    expect([status, made]).toEqual([200, { success: true, ...real, id: expect.stringMatching(UUID), opId: expect.stringMatching(UUID) }]);
    const same = async () => {
      const r = await post(given);
      expect([r.status, r.body.id]).toEqual([409, real.id]);
      expect(await sentTo(manager, given)).toEqual([409, { ...r.body, id: made.id }]);
      return r.body.error;
    };
    try {
      expect(await same()).toBe(`${NAME} is being worked on (adding). Nothing was changed.`);
    } finally {
      h.onMode = null;
      open();
    }
    await idle(real.id);
    while (manager.bots[0].list.chain) manager.advance(made.id);
    const addingOf = (list: unknown) => (list as { bots: Array<{ adding: unknown }> }).bots[0].adding;
    const adding = addingOf((await request('GET', '/api/bots')).body);
    expect(adding).toEqual({ vars: [...Object.keys(VARS), ...Object.keys(NEEDS), 'NOTE'], files: [P], source: 'src1', mixed: false });
    expect(addingOf((await manager.client.request('GET', '/api/bots')).body)).toEqual(adding);
    await online(real.id);
    manager.online(made.id);
    expect(await same()).toBe(`${NAME} was added already. Change it in its settings.`);
  }, LONG);
});

describe('60: the hash of the repository\'s own text', () => {
  const T = '/app/app.yml';
  const OWN = 'colour: red\n';
  const BIND = `/etc/shared/app.yml:${T}:ro`;
  const HASH = configFileManager.textHash(OWN);
  const file = (over: Form = {}) => ({ path: T, body: OWN, readOnly: true, enabled: true, ...over });
  const hashes = (id: string) => configFileManager.getConfigFilesStrict(id).map(f => [f.path, f.defaultHash]);
  const volumes = (id: string): unknown[] => (Object.values(YAML.parse(textOf(path.join(botsDir, id, 'docker-compose.yml'))!).services)[0] as any).volumes ?? [];
  beforeEach(() => {
    buildWorks();
    commitToSource({ 'docker-compose.yml': `services:\n  app:\n    build: .\n    volumes:\n      - ${BIND}\n`, 'app.example.yml': OWN });
  });
  async function built(form: Form): Promise<string> {
    const { id } = await added(form);
    await idle(id);
    expect(stored(id).lastWork.steps).toContainEqual(expect.objectContaining({ id: 'build', state: 'done' }));
    return id;
  }

  it('sent without one: filled, and the build leaves the bind of the repository', async () => {
    const id = await built(whole({ files: [file()] }));
    expect(hashes(id)).toEqual([[T, HASH]]);
    expect(volumes(id)).toContain(BIND);
  }, LONG);

  it('sent with one: that one is stored', async () => {
    const sent = configFileManager.textHash('an older text');
    const { id } = await added(whole({ files: [file({ defaultHash: sent })] }));
    expect(hashes(id)).toEqual([[T, sent]]);
  }, LONG);

  it('a path that the repository has no text for: none, and the file is mounted as the person\'s', async () => {
    const id = await built(whole({ files: [file({ path: P })] }));
    expect(hashes(id)).toEqual([[P, undefined]]);
    expect(volumes(id).filter(v => JSON.stringify(v).includes(P))).toHaveLength(1);
  }, LONG);

  it('a bot from an image: none', async () => {
    const { id } = await added(ofImage({ files: [file()] }));
    expect(hashes(id)).toEqual([[T, undefined]]);
  }, LONG);
});
