import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-16CM: the made-up manager of the one screen (one-manager.ts) beside the real app, for an add, the form that is sent again
// and Try again. Each case gives the same requests to both and compares status, body and what is stored. The last two cases run
// the one screen itself on the real app. The rig is that of m10-16-again-route.test.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-16cm-compare-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    /** Awaited whenever the deployment mode is asked for. */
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
import { logCollectors } from '../../src/build/logCollector';
import { Client } from '../../src/cli/client';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { chainOpenText } from '../../src/instance/chain';
import { MAINTENANCE_TIMING, resetMaintenanceState } from '../../src/instance/maintenance';
import { createServers } from '../../src/webui/server';
import { EXTERNAL_URL, FLEET_DB, m, resetMigrate, SETTLED, SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { git, goingBackBench } from './nm92-bot';
import { BIG, neverShown, says } from './one-forms';
import { madeUpSource, OneManager, type Request } from './one-manager';
import { endPrograms, tick } from './one-terminal';
import { startWalker } from './one-walk';
import { pollUntil } from './wait';

const bench = goingBackBench(h);

const LONG = 120_000;
const NAME = 'Community Bot';
const IMAGE = 'example/bot:1';
const FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1a01';
const NO_BOT = '5b0c7a10-5b1d-4c3e-9a77-0d4f6b8e1a0b';
const ADD = '/api/bots/add';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADDED = 'Nothing was added.';
const CHANGED = 'Nothing was changed.';
const NO_ROOM = 'ENOSPC: no space left on device, write';
const SECRET = 'q7Zk4Wx9Jv2Rb8Ty';
const NEW = 'h3Nd6Ls5Gp1Mc0Vf';
const P = '/app/settings.conf';
const EXTRA = '/app/extra.json';
const FILE = { path: P, body: `colour = red\nwebhook = ${SECRET}\n`, readOnly: true, enabled: true };
const THEIRS = { path: EXTRA, body: '{"from":"another screen"}', enabled: true };
const REPO = { name: 'Extras', url: 'https://github.com/x/extras', branch: 'main', githubToken: `ghp_${SECRET}` };
const OPEN = { name: 'Open', url: 'https://github.com/x/open', branch: 'main' };
/** One setting of each kind: rows of the bot, plain and secret, and settings of one's own, plain, secret by its name and secret by choice. */
const VARS = { DATA_BACKEND: 'file', DISCORD_TOKEN: SECRET, GUILD_ID: '1', CLIENT_ID: '2', LOG_LEVEL: 'info', NOTE: 'mine', API_KEY: SECRET, ENCRYPTION_KEY: SECRET };
const ALL = Object.keys(VARS);
/** A name that the checks take for a pasted secret. */
const LIKE_SECRET = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY';

const DONE = `${NAME} was added already. Change it in its settings.`;
const MIXED = "Can't confirm that all of the changed form was saved. Send the form again.";
const WORKED_ON = (word = 'adding') => `${NAME} is being worked on (${word}). ${CHANGED}`;
const SET_TO = (state: string) => `${NAME} is set to ${state}. Press Start first; what is still missing of the add can be tried again after that. ${CHANGED}`;
const ANOTHER_SOURCE = `This form belongs to ${NAME}, whose code comes from another address. Open a new form for the other address. ${CHANGED}`;
const NO_VALUE = (key: string, end = CHANGED) => `The manager has no value for ${key} any more; type it again. ${end}`;
const NO_TOKEN = (name: string, end = CHANGED) => `The manager has no readable token for the module repository ${name} any more; type it again. ${end}`;
const KEEP_UNKNOWN = (end = CHANGED) => `The form could not be read: keep names a setting that the bot does not have. ${end}`;
const SHAPE = (field: string, end = CHANGED) => `The form could not be read: ${field} has the wrong type. ${end}`;

type Form = Record<string, any>;
type Row = Record<string, any>;
const whole = (over: Form = {}): Form => ({ form: FORM, sourceId: 'src1', name: NAME, vars: { ...VARS }, secrets: ['ENCRYPTION_KEY'], files: [{ ...FILE }], repositories: [{ ...REPO }, { ...OPEN }], ...over });
/** The form of the bot with these typed values, and everything that was stored kept. */
const keeping = (vars: Record<string, string> = {}, over: Form = {}): Form =>
  ({ form: FORM, sourceId: 'src1', name: NAME, vars, keep: ALL.filter(key => !(key in vars)), files: [{ ...FILE }], repositories: [{ name: REPO.name, url: REPO.url, branch: 'main', keepToken: true }, { ...OPEN }], ...over });
const ofImage = (over: Form = {}): Form => ({ form: FORM, sourceId: 'img1', name: NAME, vars: { LOG_LEVEL: 'info', DISCORD_TOKEN: SECRET }, files: [{ ...FILE }], ...over });
const brief = (body: unknown): string => JSON.stringify(body, (key, value) => (key === 'vars' ? Object.keys(value) : ['form', 'body', 'githubToken'].includes(key) ? undefined : value))?.slice(0, 200) ?? 'no body';
let marks = 0;
const marked = (form: Form): Form => ({ ...form, request: `window-1-request-${++marks}` });

// ─── The real app ───

type Reply = { status: number; body: any };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-16cm-compare-${process.pid}` : path.join(h.dir, 'manager.sock');
const client = new Client({ socketPath });
let servers: ReturnType<typeof createServers>;
/** Called once, as the answer that begins a work goes out. */
let atAnswer: null | (() => void) = null;
const ask = async (on: Client, method: string, url: string, body?: unknown): Promise<Reply> => { const { status, body: told } = await on.request(method, url, { body }); return { status, body: told }; };

const registryFile = path.join(h.dir, 'instances.json');
const sourcesFile = path.join(h.dir, 'sources.json');
const bots = (): Record<string, any> => (fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, 'utf-8')).instances : {});
const stored = (id: string): any => bots()[id];
const storeOf = (id: string, name: 'storage.json' | 'configFiles.json') => path.join(h.dir, 'bots', id, 'env', name);
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);
const EXAMPLE = 'DISCORD_TOKEN=\nGUILD_ID= # required\nCLIENT_ID=\n';
/** This .env.example, and the further files, are part of the source's newest commit: a build sets the clone to that one. */
function commitExample(text: string, more: Record<string, string> = {}): void {
  git(bench.origin, 'reset', '-q', '--hard', bench.commits.from);
  for (const [name, content] of Object.entries({ '.env.example': text, ...more })) {
    fs.mkdirSync(path.dirname(path.join(bench.origin, name)), { recursive: true });
    fs.writeFileSync(path.join(bench.origin, name), content);
  }
  git(bench.origin, 'add', '.');
  git(bench.origin, 'commit', '-q', '-m', 'the settings of a case');
  git(h.repo, 'fetch', '-q', 'origin');
  git(h.repo, 'reset', '-q', '--hard', 'origin/main');
}
function writeSources(): void {
  const src1 = { id: 'src1', url: SMDB, branch: 'main', lastCommitHash: bench.commits.from, autoUpdate: false, composeName: null, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z' };
  const img1 = { ...src1, id: 'img1', sourceType: 'docker-image', imageRef: IMAGE, url: '', branch: '', lastCommitHash: null, lastChecked: null };
  fs.writeFileSync(sourcesFile, JSON.stringify({ sources: { src1, src2: { ...src1, id: 'src2', url: `${SMDB}-fork` }, img1 } }));
}
const caseRow = (over: Row & { key: string }): Row => ({ displayLabel: over.key, description: '', defaultValue: '', required: false, source: 'compose', sensitive: false, autoWired: false, group: 'Rows of the case', ...over });
const idle = (id: string) => vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 60_000, interval: 5 });

/** Holds everyone who asks for the deployment mode from now on, until `open`; `release` lets those who ask later through at once. */
function holdMode() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let count = 0;
  h.onMode = () => { count++; return gate; };
  return { open, release: () => { h.onMode = null; }, reached: () => vi.waitFor(() => expect(count).toBeGreaterThan(0), { timeout: 30_000, interval: 5 }) };
}

// ─── Both managers ───

let made: OneManager;
/** The id of the one bot, in the real app and in the made-up manager. */
let ids: { real: string; made: string };
/** What ends a build or a start that the case lets fail, in both. */
let breaks: 'build' | 'start' | null = 'build';
function worksUntil(step: typeof breaks): void {
  breaks = step;
  fake.buildFail = step === 'build' ? () => 'the build broke' : null;
  fake.upFail = step === 'start' ? / up / : null;
}

/** The sources of the made-up manager are the real ones, with what the real route says of each. */
async function readSources(): Promise<void> {
  const envs = async (id: string) => (await ask(client, 'GET', `/api/sources/${id}/envs`)).body;
  const image = { sourceType: 'docker-image', imageRef: IMAGE, branch: '' };
  made.sources = [madeUpSource('src1', SMDB, { envs: await envs('src1') }), madeUpSource('src2', `${SMDB}-fork`, { envs: await envs('src1') }), madeUpSource('img1', '', { envs: await envs('img1'), ...image })];
}
const inList = async (on: Client, id: string): Promise<Row> => (await ask(on, 'GET', '/api/bots')).body.bots.find((b: Row) => b.id === id);
const both = async <T>(look: (on: Client, id: string) => Promise<T>): Promise<{ real: T; made: T }> => ({ real: await look(client, ids.real), made: await look(made.client, ids.made) });

/** An answer without what differs between any two managers: the id of the bot and that of the work. */
const told = ({ status, body }: Reply, id?: string): Reply => ({
  status, body: JSON.parse(JSON.stringify(body), (key, value) => (key === 'id' && value === id ? 'the bot' : key === 'opId' && UUID.test(value) ? 'a work' : value)),
});
const workOf = (work: Row | null | undefined) => work && { kind: work.kind, request: work.request ?? null, marked: 'request' in work };
const ROW = ['key', 'displayLabel', 'description', 'required', 'sensitive', 'value', 'isSet', 'undecryptable', 'options', 'generate', 'showWhen', 'requiredWhen', 'advanced', 'group', 'groupHelp', 'placeholder', 'inputType', 'min', 'max', 'step', 'list', 'semantic', 'inactive'];
const FILE_FIELDS = ['path', 'body', 'readOnly', 'enabled', 'defaultHash', 'bodyUndecryptable', 'fromTemplate', 'repoReadOnly'];
const only = (fields: string[], list: Row[], by: string) => list.map(entry => Object.fromEntries(fields.filter(f => entry[f] !== undefined).map(f => [f, entry[f]]))).sort((a, b) => String(a[by]).localeCompare(String(b[by])));

/** What a manager holds of the add, as its routes serve it. The order of names and rows is left out. */
async function held(on: Client, id: string) {
  const bot = await inList(on, id);
  const { adding } = bot;
  const rows: Row[] = (await ask(on, 'GET', `/api/bots/${id}/env`)).body.vars;
  return {
    // That a manager gives `mixed` for every bot is asked once, in the first case.
    adding: adding && { ...adding, vars: [...adding.vars].sort(), files: [...adding.files].sort(), mixed: !!adding.mixed },
    rows: only(ROW, rows, 'key'),
    files: only(FILE_FIELDS, (await ask(on, 'GET', `/api/bots/${id}/config`)).body.files, 'path'),
    firstRepos: (bot.firstRepos ?? []).map(({ id: _id, ...repo }: Row) => repo),
    chain: workOf(bot.chain),
    pendingApply: bot.pendingApply,
  };
}
type Held = Awaited<ReturnType<typeof held>>;
/** The values that the made-up manager holds, those of its secrets too, which no answer gives. */
const madeValues = ({ rows }: Held) => Object.fromEntries(rows.filter(r => r.isSet && !r.undecryptable).map(r => [r.key, r.sensitive ? made.typed.get(`${ids.made} ${r.key}`) : r.value]));
/** Compares all that both hold, and answers what the real app holds. */
async function same(what: string): Promise<Held> {
  const now = await both(held);
  for (const part of ['adding', 'rows', 'files', 'firstRepos', 'chain', 'pendingApply'] as const) expect.soft(now.made[part], `${part} after ${what}`).toEqual(now.real[part]);
  expect.soft(madeValues(now.made), `the values after ${what}`).toEqual(envManager.getEnvVars(ids.real));
  const work = await both(async (on, id) => workOf((await inList(on, id)).lastWork));
  expect.soft(work.made, `lastWork after ${what}`).toEqual(work.real);
  return now.real;
}

const busy = async () => !!(await inList(made.client, ids.made))?.activeOp;
/** Lets what runs come to its end in both. */
async function end(): Promise<void> {
  await idle(ids.real);
  while (await busy()) made.advance(ids.made);
}
async function online(how: 'good' | 'unsure' = 'good'): Promise<void> {
  const waits = () => !!stored(ids.real)?.onlineWait;
  expect(waits(), 'the bot is waited for').toBe(true);
  if (how === 'unsure') containerManager.endOnlineWait(ids.real, 'case');
  // Repeated, since a report of the millisecond in which the wait began does not count.
  else for (const until = performance.now() + 10_000; waits() && performance.now() < until;) {
    recordReport(ids.real, 'online');
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(waits()).toBe(false);
  made.online(ids.made, how);
}

const urlFor = (url: string, which: 'real' | 'made') => url.replace(':id', ids?.[which] ?? '');
/** Sends a request that can begin a work to both, and compares the answers. While the work stands at its first step `during` runs; then it ends. Answers the real answer. */
async function send(url: string, body: unknown, during: () => Promise<unknown> = async () => {}): Promise<Reply> {
  let hold: ReturnType<typeof holdMode> | undefined;
  atAnswer = () => { hold = holdMode(); };
  try {
    const real = await ask(client, 'POST', urlFor(url, 'real'), body);
    const call = `POST ${urlFor(url, 'made')}`;
    if (breaks && (url === ADD || url.endsWith('/add/again'))) made.failNext(call, { error: 'the build broke', atStep: breaks });
    const other = await ask(made.client, 'POST', urlFor(url, 'made'), body);
    if (!ids && real.body.success && !other.body.success) throw new Error(`the made-up manager did not take the form: ${JSON.stringify(other.body)}`);
    if (!ids && real.body.success) ids = { real: real.body.id, made: other.body.id };
    expect.soft(told(other, ids?.made), `the answer to ${url} ${brief(body)}`).toEqual(told(real, ids?.real));
    if (real.status === 200) {
      await hold!.reached();
      hold!.release();
      const work = await both(async (on, id) => workOf((await inList(on, id)).chain));
      expect.soft(work.made, 'the chain').toEqual(work.real);
      await during();
    }
    return real;
  } finally {
    atAnswer = null;
    h.onMode = null;
    hold?.open();
    if (ids) await end();
  }
}
/** Both take the form or the Try again: the real answer whole, then all that is stored. */
async function takes(url: string, body: unknown, again = true): Promise<Held> {
  const r = await send(url, body);
  expect(told(r, ids?.real)).toEqual({ status: 200, body: { success: true, id: 'the bot', name: NAME, opId: 'a work', again } });
  return same(`${url} ${brief(body)}`);
}
/** Both refuse with this answer. `problems`: the keys of the settings that it is about. */
async function refuses(url: string, body: unknown, status: number, error: string, problems?: string[]): Promise<void> {
  const r = await send(url, body);
  expect({ ...r, body: { ...r.body, ...(problems ? { problems: r.body.problems?.map((p: Row) => p.key) } : {}) } })
    .toEqual({ status, body: { success: false, error, ...(ids ? { id: ids.real } : {}), ...(problems ? { problems } : {}) } });
}
/** The same refusals, and nothing of it is stored in either. */
async function storesNothing(act: () => Promise<unknown>): Promise<void> {
  const before = await both(held);
  await act();
  const after = await both(held);
  expect(after.real).toEqual(before.real);
  expect.soft(after.made, 'the made-up manager stores nothing of a refused request').toEqual(before.made);
}
const AGAIN = '/api/bots/:id/add/again';

/** A save of another screen, which both take. */
async function onScreen(method: string, url: string, body: unknown): Promise<void> {
  const r = await both((on, id) => ask(on, method, url.replace(':id', id), body));
  expect([r.real.status, r.real.body.success, r.made.status, r.made.body.success], JSON.stringify([r.real.body, r.made.body])).toEqual([200, true, 200, true]);
  await end();
}
const saves = (changes: Form) => onScreen('POST', '/api/bots/:id/changes', changes);
/** Another settings file, stored by another screen beside those that are there. */
const savesFile = (file: Row) => onScreen('PUT', '/api/bots/:id/config', { files: [{ ...FILE }, file] });
/** A stored value, or the stored text of a file, that does not decrypt any more. */
function breakValue(key: string): void {
  const store = JSON.parse(textOf(storeOf(ids.real, 'storage.json'))!);
  store.encrypted[key] = 'v2:00:00:00';
  fs.writeFileSync(storeOf(ids.real, 'storage.json'), JSON.stringify(store));
  Object.assign(made.bot(ids.made).vars.find(v => v.key === key)!, { undecryptable: true, value: '' });
}
function breakText(file: string): void {
  const store = JSON.parse(textOf(storeOf(ids.real, 'configFiles.json'))!);
  store.files.find((f: Row) => f.path === file).body = 'v2:00:00:00';
  fs.writeFileSync(storeOf(ids.real, 'configFiles.json'), JSON.stringify(store));
  Object.assign(made.bot(ids.made).files.find(f => f.path === file)!, { bodyUndecryptable: true, body: '' });
}
/** Puts the same fields on the record of the bot in both. */
function onRecord(over: Row): void {
  bench.patchRecord(over, ids.real);
  Object.assign(made.bot(ids.made).list, over);
}

/** The bot of a form whose build failed, in both. */
const failed = (form: Form = whole()): Promise<Held> => takes(ADD, form, false);
async function finished(): Promise<void> {
  worksUntil(null);
  await failed();
  await online();
  expect((await same('the good end of the add')).adding).toBeNull();
  worksUntil('build');
}

beforeAll(async () => {
  bench.makeOrigin();
  servers = createServers();
  servers.local.prependListener('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.method !== 'POST' || !/\/(add|add\/again|changes|start)$/.test(req.url ?? '')) return;
    const finish = res.end.bind(res) as (...args: unknown[]) => http.ServerResponse;
    res.end = ((...args: unknown[]) => { const run = atAnswer; atAnswer = null; run?.(); return finish(...args); }) as typeof res.end;
  });
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
}, LONG);
beforeEach(async () => {
  atAnswer = null;
  ids = undefined as unknown as typeof ids;
  Object.assign(h, { onMode: null, rows: [] });
  for (const level of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  resetMigrate();
  fs.rmSync(h.repo, { recursive: true, force: true });
  bench.reset();
  writeSources();
  resetMaintenanceState();
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'inspect' && args.includes('{{json .Config.Env}}') ? { code: 0, out: '[]', err: '' } : undefined);
  worksUntil('build');
  for (const left of fs.readdirSync(h.dir)) if (['work-logs', 'active-ops.json', 'vault.json'].includes(left) || left.includes('.corrupt-')) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  commitExample(EXAMPLE);
  made = Object.assign(new OneManager({ bots: [] }), { stepMs: null, onlineMs: null });
  await readSources();
}, LONG);
afterEach(async () => {
  await endPrograms();
  h.onMode = null;
  atAnswer = null;
  for (const id of Object.keys(bots())) {
    await idle(id);
    containerManager.endOnlineWait(id, 'next case');
    forgetReport(id);
    logCollectors.remove(id);
  }
  vi.restoreAllMocks();
}, LONG);
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ─── The cases ───

describe('COMPARE: the made-up manager and the real one take the same forms', () => {
  it('an add and the same form again: the names, mixed, and the mark of each request on its work', async () => {
    const first = marked(whole());
    expect((await failed(first)).adding).toEqual({ vars: [...ALL].sort(), files: [P], source: 'src1', mixed: false });
    expect((await inList(client, ids.real)).lastWork).toMatchObject({ kind: 'add', outcome: 'bad', request: first.request });
    const raw = await both(async (on, id) => Object.keys((await inList(on, id)).adding).sort());
    expect.soft(raw.made, 'the fields of adding').toEqual(raw.real);
    await takes(ADD, marked(whole()));
    await takes(ADD, whole());
    expect((await inList(client, ids.real)).lastWork).not.toHaveProperty('request');
  }, LONG);

  it('a changed form: a new value, a new setting, one that is left out, another file and another collection', async () => {
    await failed();
    const { NOTE: _note, API_KEY: _key, ...rest } = VARS;
    const now = await takes(ADD, whole({
      vars: { ...rest, LOG_LEVEL: 'debug', DISCORD_TOKEN: NEW, FRESH: 'yes' }, files: [{ path: EXTRA, body: '{}', enabled: false }], repositories: [{ ...REPO, name: 'Next', branch: 'next' }],
    }));
    expect(now.adding).toMatchObject({ vars: [...Object.keys(rest), 'FRESH'].sort(), files: [EXTRA] });
    expect(envManager.getEnvVars(ids.real)).toEqual({ ...rest, LOG_LEVEL: 'debug', DISCORD_TOKEN: NEW, FRESH: 'yes' });
  }, LONG);

  it('a value with a login in its address is a secret, whatever the setting is called', async () => {
    const now = await failed(whole({ vars: { ...VARS, FEED: EXTERNAL_URL } }));
    expect(now.rows.find(r => r.key === 'FEED')).toMatchObject({ sensitive: true, value: '', isSet: true });
  }, LONG);

  it('a blank for a stored secret in vars is no value: the setting goes', async () => {
    await failed();
    await takes(ADD, whole({ vars: { ...VARS, ENCRYPTION_KEY: '', API_KEY: '' }, secrets: [] }));
    expect(Object.keys(envManager.getEnvVars(ids.real)).sort()).toEqual(ALL.filter(key => key !== 'ENCRYPTION_KEY' && key !== 'API_KEY').sort());
  }, LONG);

  it('another name is not read', async () => {
    await failed();
    for (const name of ['Another name', '', '!!!']) await takes(ADD, whole({ name }));
  }, LONG);
});

describe('COMPARE: keep', () => {
  it('a secret, a plain value and a chosen secret stay as they are, and are names of the form still', async () => {
    const before = await failed();
    const store = textOf(storeOf(ids.real, 'storage.json'));
    const now = await takes(ADD, keeping());
    expect([now.adding, now.rows]).toEqual([before.adding, before.rows]);
    expect(textOf(storeOf(ids.real, 'storage.json'))).toBe(store);
    await takes(ADD, keeping({ GUILD_ID: '5' }));
    expect(envManager.getEnvVars(ids.real)).toEqual({ ...VARS, GUILD_ID: '5' });
  }, LONG);

  it('a stored blank is a value too, and stays a blank', async () => {
    await failed(whole({ vars: { ...VARS, EMPTY: '' } }));
    expect((await takes(ADD, whole({ keep: ['EMPTY'] }))).rows.find(r => r.key === 'EMPTY')).toMatchObject({ value: '', isSet: true });
    expect(envManager.getEnvVars(ids.real)).toEqual({ ...VARS, EMPTY: '' });
  }, LONG);

  it('a second form that drops a kept name takes it away', async () => {
    await failed();
    await takes(ADD, keeping());
    const now = await takes(ADD, keeping({}, { keep: ALL.filter(key => key !== 'NOTE' && key !== 'ENCRYPTION_KEY') }));
    expect(now.adding.vars).not.toContain('NOTE');
    expect(Object.keys(envManager.getEnvVars(ids.real))).not.toContain('ENCRYPTION_KEY');
  }, LONG);

  it('a setting, a secret and a chosen secret of another screen: they stay with keep and without it, and do not become the form\'s', async () => {
    await failed();
    const theirs = { OTHER: 'theirs', OTHER_PASSWORD: SECRET, OTHER_PIN: '4711' };
    await saves({ settings: theirs, secrets: ['OTHER_PIN'] });
    const kept = await takes(ADD, keeping({}, { keep: [...ALL, ...Object.keys(theirs)] }));
    const { adding } = await takes(ADD, keeping());
    expect([kept.adding.vars, adding.vars]).toEqual([[...ALL].sort(), [...ALL].sort()]);
    expect(envManager.getEnvVars(ids.real)).toEqual({ ...VARS, ...theirs });
    expect(envManager.getEnvVarsWithStatus(ids.real).chosen.sort()).toEqual(['ENCRYPTION_KEY', 'OTHER_PIN']);
  }, LONG);

  it('a setting of another screen that is typed becomes the form\'s, and a later form without it takes it away', async () => {
    await failed();
    await saves({ settings: { OTHER: 'theirs' } });
    expect((await takes(ADD, keeping({ OTHER: 'mine' }))).adding.vars).toContain('OTHER');
    await takes(ADD, keeping());
    expect(envManager.getEnvVars(ids.real)).toEqual(VARS);
  }, LONG);

  it('ruling 5: what stands under a row that the form hides is not sent, and stays', async () => {
    const hidden = { DATA_BACKEND_URL: EXTERNAL_URL, FLEET_TAKEOVER_SECONDS: '60' };
    await failed(whole({ vars: { ...VARS, DATA_BACKEND: 'postgres', ...hidden } }));
    const now = await takes(ADD, keeping({ DATA_BACKEND: 'file' }));
    expect(now.adding.vars).toEqual([...ALL, ...Object.keys(hidden)].sort());
    expect(envManager.getEnvVars(ids.real)).toEqual({ ...VARS, ...hidden });
    await takes(ADD, keeping({ DATA_BACKEND: 'postgres' }, { keep: [...ALL.filter(key => key !== 'DATA_BACKEND'), ...Object.keys(hidden)] }));
  }, LONG);

  it('the address of a database that a build took back is no refusal', async () => {
    await failed();
    expect((await takes(ADD, keeping({}, { keep: [...ALL, 'DATA_BACKEND_URL'] }))).adding.vars).not.toContain('DATA_BACKEND_URL');
  }, LONG);

  it('a name without a stored value, one that no setting can have, and one that is typed as well', async () => {
    await failed();
    await storesNothing(async () => {
      await refuses(ADD, keeping({}, { keep: [...ALL, 'GONE'] }), 409, NO_VALUE('GONE'));
      await refuses(ADD, keeping({}, { keep: [...ALL, LIKE_SECRET] }), 400, KEEP_UNKNOWN());
      await refuses(ADD, keeping({}, { keep: [...ALL, 'my-key'] }), 400, KEEP_UNKNOWN());
    });
    await takes(ADD, keeping({ GONE: 'here' }, { keep: [...ALL, 'GONE'] }));
  }, LONG);

  it('a value that does not decrypt: refused in keep, gone when the form does not name it, and good again once it is typed', async () => {
    await failed();
    breakValue('DISCORD_TOKEN');
    breakValue('API_KEY');
    await storesNothing(() => refuses(ADD, keeping(), 409, `The stored value of DISCORD_TOKEN can't be read any more; type it again. ${CHANGED}`));
    await takes(ADD, keeping({ DISCORD_TOKEN: NEW }, { keep: ALL.filter(key => key !== 'DISCORD_TOKEN' && key !== 'API_KEY') }));
    expect(envManager.getEnvVars(ids.real)).toEqual({ ...Object.fromEntries(Object.entries(VARS).filter(([key]) => key !== 'API_KEY')), DISCORD_TOKEN: NEW });
  }, LONG);

  it('a needed row reads the stored value of a kept name: a blank one lacks, and it shows and needs other rows', async () => {
    h.rows = [caseRow({ key: 'STORAGE', displayLabel: 'Storage' }), caseRow({ key: 'BUCKET', displayLabel: 'Bucket', requiredWhen: { key: 'STORAGE', equals: 's3' } }), caseRow({ key: 'REGION', displayLabel: 'Region' })];
    await readSources();
    await failed(whole({ vars: { ...VARS, STORAGE: 's3', BUCKET: 'b', REGION: '' } }));
    await refuses(ADD, keeping({}, { keep: [...ALL, 'STORAGE'] }), 400, `Bucket is needed. ${CHANGED}`, ['BUCKET']);
    h.rows = h.rows.map(r => (r.key === 'REGION' ? { ...r, required: true } : r));
    await readSources();
    await refuses(ADD, keeping({}, { keep: [...ALL, 'STORAGE', 'BUCKET', 'REGION'] }), 400, `Region is needed. ${CHANGED}`, ['REGION']);
  }, LONG);

  it('names that the bot has already count as offered, also one that only the manager writes while its value is the stored one', async () => {
    await failed();
    const KEY = 'BOT_MANAGER_INTERNAL_URL';
    await onScreen('PUT', '/api/bots/:id/env', { vars: { [LIKE_SECRET]: '2', [KEY]: 'http://10.0.0.5:8080' } });
    await refuses(ADD, keeping({ [KEY]: 'http://10.0.0.6:8080' }), 400, `The setting ${KEY} can't be saved: only the manager writes it. ${CHANGED}`);
    await takes(ADD, keeping({ [LIKE_SECRET]: '3', [KEY]: 'http://10.0.0.5:8080' }));
    expect(envManager.getEnvVars(ids.real)).toMatchObject({ [LIKE_SECRET]: '3', [KEY]: 'http://10.0.0.5:8080' });
  }, LONG);
});

describe('COMPARE: the settings files and the collections', () => {
  it('a file of another screen stays, and one of the form that is not sent goes', async () => {
    await failed();
    await savesFile(THEIRS);
    await takes(ADD, whole());
    const now = await takes(ADD, whole({ files: [] }));
    expect([now.adding.files, now.files.map(f => f.path)]).toEqual([[], [EXTRA]]);
  }, LONG);

  it('a file of the repository that is not stored is served as the repository has it, and a form without it takes a stored one off', async () => {
    const W = '/app/config/welcome.json';
    const text = '{"text":"hello"}\n';
    commitExample(EXAMPLE, { 'config/welcome.json': text, 'docker-compose.yml': 'services:\n  app:\n    build: .\n    volumes:\n      - ./config/welcome.json:/app/config/welcome.json:ro\n' });
    await readSources();
    const defaultHash = configFileManager.textHash(text);
    const typed = { path: W, body: '{"text":"typed"}', enabled: true, defaultHash };
    const repoDefault = { path: W, body: text, enabled: true, defaultHash, fromTemplate: true, repoReadOnly: true };
    const inOrder = async (what: string) => {
      const served = await both(async (on, id) => ((await ask(on, 'GET', `/api/bots/${id}/config`)).body.files as Row[]).map(({ storedHash: _hash, ...file }) => (file.path === W ? file : file.path)));
      expect.soft(served.made, what).toEqual(served.real);
      return served.real;
    };
    await failed();
    expect(await inOrder('a file that was never stored')).toEqual([expect.objectContaining(repoDefault), P]);
    expect((await takes(ADD, whole({ files: [FILE, typed] }))).adding.files).toEqual([W, P]);
    expect((await inOrder('a stored file'))[0]).not.toHaveProperty('fromTemplate');
    await onScreen('PUT', '/api/bots/:id/config', { files: [FILE] });
    const gone = await same('a file that Settings files took off');
    expect([gone.adding.files, gone.files.find(f => f.path === W)]).toEqual([[W, P], repoDefault]);
    await inOrder('a file that Settings files took off');
    await savesFile(typed);
    expect((await same('the file stored again')).files.find(f => f.path === W)).toEqual({ ...typed, repoReadOnly: true });
    expect((await takes(ADD, whole())).files.find(f => f.path === W)).toEqual(repoDefault);
  }, LONG);

  it('a file at the path of one of another screen: another text is refused, the same text makes it the form\'s', async () => {
    await failed();
    await savesFile(THEIRS);
    const text = `The settings file ${EXTRA} was stored outside this form. Change it in the settings of ${NAME}. ${CHANGED}`;
    await storesNothing(() => refuses(ADD, whole({ files: [FILE, { ...THEIRS, body: '{}' }] }), 409, text));
    expect((await takes(ADD, whole({ files: [FILE, THEIRS] }))).adding.files).toEqual([EXTRA, P]);
  }, LONG);

  it('a file whose stored text does not decrypt: an empty text is refused, another one replaces it', async () => {
    await failed();
    breakText(P);
    const text = `The stored text of the settings file ${P} cannot be read, so an empty text does not replace it. Send its text again, or remove the file.`;
    await storesNothing(() => refuses(ADD, whole({ files: [{ ...FILE, body: '' }] }), 400, `${text} ${CHANGED}`, [P]));
    await takes(ADD, whole());
  }, LONG);

  it('repositories that are absent leave those that wait, and [] removes them', async () => {
    const { firstRepos } = await failed();
    expect(firstRepos.map((r: Row) => [r.name, r.hasToken])).toEqual([['Extras', true], ['Open', false]]);
    expect((await takes(ADD, whole({ repositories: undefined }))).firstRepos).toEqual(firstRepos);
    expect((await takes(ADD, whole({ repositories: [] }))).firstRepos).toEqual([]);
  }, LONG);

  it('keepToken goes by address and branch, and is refused without a stored token', async () => {
    await failed();
    const extras = { name: 'Renamed', url: REPO.url, branch: 'main', keepToken: true };
    await takes(ADD, whole({ repositories: [extras] }));
    const now = await takes(ADD, whole({ repositories: [{ ...extras, url: `${REPO.url}.git` }, OPEN] }));
    expect(now.firstRepos.map((r: Row) => r.hasToken)).toEqual([true, false]);
    await storesNothing(async () => {
      await refuses(ADD, whole({ repositories: [{ ...extras, branch: 'next' }] }), 409, NO_TOKEN('Renamed'));
      await refuses(ADD, whole({ repositories: [{ ...extras, name: 'Others', url: 'https://github.com/x/others' }] }), 409, NO_TOKEN('Others'));
      await refuses(ADD, whole({ repositories: [{ ...OPEN, keepToken: true }] }), 409, NO_TOKEN('Open'));
    });
    await takes(ADD, whole({ repositories: [{ ...OPEN, githubToken: `ghp_${NEW}`, keepToken: true }] }));
  }, LONG);
});

describe('COMPARE: the source', () => {
  it('no source stands for the bot\'s own, and another one is refused', async () => {
    await failed();
    await takes(ADD, whole({ sourceId: '' }));
    await storesNothing(async () => { for (const sourceId of ['src2', 'img1', 'gone']) await refuses(ADD, whole({ sourceId }), 409, ANOTHER_SOURCE); });
  }, LONG);

  it('a bot from an image: its list names no source, and its form goes out without one', async () => {
    worksUntil('start');
    expect((await failed(ofImage())).adding).toMatchObject({ source: 'img1' });
    const source = await both(async (on, id) => { const bot = await inList(on, id); return [bot.sourceId ?? null, bot.source?.id ?? null, bot.sourceType]; });
    expect(source.real).toEqual([null, null, 'docker-image']);
    expect.soft(source.made).toEqual(source.real);
    await takes(ADD, ofImage({ sourceId: '', vars: {}, keep: ['LOG_LEVEL', 'DISCORD_TOKEN'] }));
    await refuses(ADD, ofImage({ sourceId: 'src1' }), 409, ANOTHER_SOURCE);
  }, LONG);
});

describe('COMPARE: the shape and the refusals', () => {
  const repository = (over: Form) => ({ repositories: [{ name: REPO.name, url: REPO.url, branch: 'main', ...over }] });
  const SHAPES: Array<[string, Form, string]> = [
    ['keep that is no list', { keep: 'DISCORD_TOKEN' }, 'keep'], ['keep that is null', { keep: null }, 'keep'], ['a name in keep that is no text', { keep: ['DISCORD_TOKEN', 5] }, 'keep'],
    ['keepToken that is false', repository({ keepToken: false }), 'repositories.keepToken'], ['keepToken that is a text', repository({ keepToken: 'true' }), 'repositories.keepToken'],
    ['a request that is a number', { request: 12345678 }, 'request'], ['a request of 7 letters', { request: 'abcdefg' }, 'request'],
    ['a request of 65 letters', { request: 'a'.repeat(65) }, 'request'], ['a request with another character', { request: 'window_1_request' }, 'request'],
  ];

  it('a wrong type of the new fields, in a new add and for a form that has a bot', async () => {
    for (const [, over, field] of SHAPES) await refuses(ADD, whole(over), 400, SHAPE(field, ADDED));
    expect([bots(), made.bots]).toEqual([{}, []]);
    await failed();
    await storesNothing(async () => { for (const [, over, field] of SHAPES) await refuses(ADD, whole(over), 400, SHAPE(field)); });
  }, LONG);

  it('a new add has nothing to keep', async () => {
    const { DISCORD_TOKEN: _token, ...rest } = VARS;
    await refuses(ADD, whole({ vars: rest, keep: ['DISCORD_TOKEN'] }), 409, NO_VALUE('DISCORD_TOKEN', ADDED));
    await refuses(ADD, whole({ keep: [LIKE_SECRET] }), 400, KEEP_UNKNOWN(ADDED));
    await refuses(ADD, whole(repository({ keepToken: true })), 409, NO_TOKEN('Extras', ADDED));
    expect([bots(), made.bots]).toEqual([{}, []]);
    await failed(whole({ keep: ['DISCORD_TOKEN'] }));
  }, LONG);

  it('every refusal of a form that has a bot names it', async () => {
    await failed();
    await storesNothing(async () => {
      await refuses(ADD, whole({ name: 5 }), 400, SHAPE('name'));
      await refuses(ADD, whole({ bogus: 'x' }), 400, `The form could not be read: the manager does not know its field bogus. ${CHANGED}`);
      await refuses(ADD, whole({ secrets: ['PIN'] }), 400, `The form could not be read: secrets names a setting that is not in vars. ${CHANGED}`);
      await refuses(ADD, whole({ vars: { ...VARS, BOT_ID: 'x' } }), 400, `The setting BOT_ID can't be saved: only the manager writes it. ${CHANGED}`);
      await refuses(ADD, whole({ vars: { ...VARS, GUILD_ID: '' } }), 400, `Discord Server (Guild) ID is needed. ${CHANGED}`, ['GUILD_ID']);
      await refuses(ADD, whole({ vars: { ...VARS, FLEET_SHARD_COUNT: '0' } }), 400, `Fleet Shard Count takes a whole number from 1. ${CHANGED}`, ['FLEET_SHARD_COUNT']);
      await refuses(ADD, whole({ secrets: ['DATA_BACKEND'] }), 400, `DATA_BACKEND can't be kept as a secret: the manager itself has to read it. ${CHANGED}`, ['DATA_BACKEND']);
      await refuses(ADD, whole({ files: [FILE, FILE] }), 400, `The settings file ${P} is in the list twice. ${CHANGED}`);
      await refuses(ADD, whole({ repositories: [{ name: 'Extras' }] }), 400, `A module repository needs a name and an address. ${CHANGED}`);
    });
  }, LONG);

  it('a bot that has its database: another address of it and another place for the data are refused, and the stored ones stay, also without a name in the form', async () => {
    const database = { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: EXTERNAL_URL };
    await failed(whole({ vars: { ...VARS, ...database } }));
    onRecord({ fleetDb: { ...FLEET_DB } });
    const kept = ALL.filter(key => key !== 'DATA_BACKEND');
    await storesNothing(async () => {
      await refuses(ADD, keeping({ DATA_BACKEND: 'postgres', DATA_BACKEND_URL: EXTERNAL_URL.replace('/app', '/other') }, { keep: kept }), 409, `${NAME} has its database by now, so the address of its database can't be changed in this form. ${CHANGED}`);
      await refuses(ADD, keeping({ DATA_BACKEND: 'file' }, { keep: kept }), 409, `${NAME} has its database by now, so where it keeps its data can't be changed in this form. ${CHANGED}`);
    });
    const now = await takes(ADD, keeping({ GUILD_ID: '5' }, { keep: kept.filter(key => key !== 'GUILD_ID') }));
    expect(now.adding.vars).toEqual([...ALL, 'DATA_BACKEND_URL'].sort());
    expect(envManager.getEnvVars(ids.real)).toEqual({ ...VARS, ...database, GUILD_ID: '5' });
  }, LONG);

  it('a form of which a part was saved: the names of both forms, mixed, no Try again, and the form sent again makes it whole', async () => {
    await failed();
    const second = keeping({ GUILD_ID: '5', FRESH: 'yes' });
    const write = storeFile.writeFileAtomic;
    const count: Record<string, number> = {};
    const no = () => { throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' }); };
    // The list of bots takes the names and refuses the last save; the settings take the form and can't be put back.
    const spy = vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, ...rest) => {
      const name = path.basename(String(file));
      count[name] = (count[name] ?? 0) + 1;
      if ((name === 'instances.json' && count[name] === 2) || (name === 'storage.json' && count[name] > 1)) no();
      write(file, ...rest);
    });
    made.keepsPart = NO_ROOM;
    await refuses(ADD, second, 500, `Only a part of what you changed was saved (${NO_ROOM}). Send the form again.`);
    spy.mockRestore();
    made.keepsPart = null;
    const now = await both(held);
    expect(now.real.adding).toEqual({ vars: [...ALL, 'FRESH'].sort(), files: [P], source: 'src1', mixed: true });
    expect.soft(now.made.adding, 'adding after a part was saved').toEqual(now.real.adding);
    await refuses(AGAIN, undefined, 409, MIXED);
    expect((await takes(ADD, whole({ vars: { ...VARS, GUILD_ID: '5' } }))).adding).toEqual({ vars: [...ALL].sort(), files: [P], source: 'src1', mixed: false });
  }, LONG);
});

describe('COMPARE: Try again, and when neither it nor a form goes on', () => {
  /** Every request for the bot gets this refusal, whatever else it holds. */
  async function allRefused(text: string): Promise<void> {
    await refuses(AGAIN, undefined, 409, text);
    await refuses(AGAIN, marked({}), 409, text);
    await refuses(AGAIN, { request: 5 }, 409, text);
    await refuses(ADD, marked(whole()), 409, text);
    await refuses(ADD, { form: FORM, name: 5, vars: [], files: 'none', bogus: 'x' }, 409, text);
  }

  it('it goes on with what is stored and has its mark, or none', async () => {
    await failed();
    for (const body of [marked({}), undefined, {}, { request: 'abcd-123' }, { request: 'a'.repeat(64), other: 1 }]) await takes(AGAIN, body);
    await storesNothing(async () => {
      for (const request of [5, null, 'abcdefg', 'a'.repeat(65), 'window_1_request']) await refuses(AGAIN, { request }, 400, `The request could not be read: request has the wrong type. ${CHANGED}`);
    });
  }, LONG);

  it('it builds while nothing is built, and only starts once a build is in place', async () => {
    const steps: string[][] = [];
    const look = async () => {
      const { real, made: other } = await both(async (on, id) => (await inList(on, id)).chain);
      steps.push([real.step]);
      expect.soft(other.step, 'the step at which the chain begins').toBe(real.step);
    };
    await failed();
    await send(AGAIN, undefined, look);
    worksUntil(null);
    await send(AGAIN, undefined, look);
    await online('unsure');
    await send(AGAIN, undefined, look);
    await same('a Try again that only started');
    await online('unsure');
    await send(ADD, whole(), look);
    expect(steps).toEqual([['build'], ['build'], ['start'], ['build']]);
  }, LONG);

  it('no such bot', async () => {
    const r = await send(`/api/bots/${NO_BOT}/add/again`, { request: 5 });
    expect(r).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  }, LONG);

  it('the add ended well, and the mark stays on its outcome through the wait', async () => {
    worksUntil(null);
    const form = marked(whole());
    await failed(form);
    expect((await inList(client, ids.real)).lastWork).toMatchObject({ waits: true, request: form.request });
    await online();
    expect((await same('the good end')).adding).toBeNull();
    expect((await inList(client, ids.real)).lastWork).toMatchObject({ outcome: 'good', request: form.request });
    await allRefused(DONE);
  }, LONG);

  it('a Try again that ends well ends the add', async () => {
    await failed();
    worksUntil(null);
    await takes(AGAIN, undefined);
    await online();
    expect((await same('the good end of a Try again')).adding).toBeNull();
  }, LONG);

  it('an add runs, also for the request that began it', async () => {
    await failed();
    const form = marked(whole());
    await send(ADD, form, async () => {
      for (const [url, body] of [[ADD, form], [ADD, marked(whole())], [AGAIN, undefined], [AGAIN, { request: form.request }]] as const) {
        const now = await both((on, id) => ask(on, 'POST', url.replace(':id', id), body));
        expect(now.real).toEqual({ status: 409, body: { success: false, id: ids.real, error: WORKED_ON() } });
        expect.soft(told(now.made, ids.made)).toEqual(told(now.real, ids.real));
      }
    });
  }, LONG);

  it.each<[string, string, unknown, string]>([['a Start', '/api/bots/:id/start', {}, 'start'], ['a save', '/api/bots/:id/changes', { settings: { LOG_LEVEL: 'debug' } }, 'use of the saved changes']])('%s runs', async (_what, url, body, word) => {
    worksUntil(null);
    await failed();
    // The bot runs and its add is not done, so a save restarts it.
    await online('unsure');
    if (word === 'start') {
      fake.containers = {};
      made.bot(ids.made).status = 'stopped';
    }
    let hold: ReturnType<typeof holdMode> | undefined;
    const holds = () => { hold = holdMode(); };
    // A start asks for the mode before its answer goes out, a save after it has stored.
    if (word === 'start') holds();
    else atAnswer = holds;
    try {
      const real = ask(client, 'POST', urlFor(url, 'real'), body);
      if (word !== 'start') expect((await real).status).toBe(200);
      expect((await ask(made.client, 'POST', urlFor(url, 'made'), body)).status).toBe(200);
      await hold!.reached();
      hold!.release();
      for (const [to, sent] of [[AGAIN, undefined], [ADD, whole()]] as const) {
        const now = await both((on, id) => ask(on, 'POST', to.replace(':id', id), sent));
        expect(now.real).toEqual({ status: 409, body: { success: false, id: ids.real, error: WORKED_ON(word) } });
        expect.soft(told(now.made, ids.made)).toEqual(told(now.real, ids.real));
      }
      hold!.open();
      expect((await real).status).toBe(200);
    } finally {
      atAnswer = null;
      h.onMode = null;
      hold?.open();
      await end();
    }
  }, LONG);

  it('a chain waits that nobody runs', async () => {
    await failed();
    const chain = { id: '5b0c7a10-5b1d-4c3e-9a77-0d4f6b8e1a09', kind: 'add', step: 'build', startedAt: new Date().toISOString(), before: { state: 'running' as const, ran: false } };
    onRecord({ chain });
    await allRefused(chainOpenText(chain));
  }, LONG);

  it.each([['Off', 'off'], ['Maintenance', 'maintenance']])('the bot is set to %s', async (word, state) => {
    await failed();
    onRecord({ maintenance: { ...SETTLED, state, message: '', hook: 'none', login: 'not-managed', savedByBot: null, orderedAt: new Date().toISOString() } });
    await allRefused(SET_TO(word));
  }, LONG);
});

describe('COMPARE: which work ends the add', () => {
  const adding = async (what: string) => {
    const now = await both(async (on, id) => (await inList(on, id)).adding);
    expect.soft(now.made && { ...now.made, mixed: !!now.made.mixed, vars: [...now.made.vars].sort() }, what).toEqual(now.real && { ...now.real, vars: [...now.real.vars].sort() });
    return now.real;
  };
  /** A bot whose add was built and started and did not say that it is online. */
  async function startedOnly(): Promise<void> {
    worksUntil(null);
    await failed();
    await online('unsure');
    expect(await adding('a wait without a good end')).toMatchObject({ mixed: false });
  }

  it('a good start of a mixed bot keeps it', async () => {
    await failed();
    onRecord({ adding: { ...stored(ids.real).adding, mixed: true } });
    worksUntil(null);
    await onScreen('POST', '/api/bots/:id/start', {});
    await online();
    expect((await inList(client, ids.real)).lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
    expect(await adding('a good start of a mixed bot')).toMatchObject({ mixed: true });
    await refuses(AGAIN, undefined, 409, MIXED);
  }, LONG);

  it('a good start of another one ends it', async () => {
    await failed();
    worksUntil(null);
    await onScreen('POST', '/api/bots/:id/start', {});
    await online();
    expect(await adding('a good start')).toBeNull();
  }, LONG);

  it('a good save that started the bot ends it', async () => {
    await startedOnly();
    await saves({ settings: { LOG_LEVEL: 'debug' } });
    await online();
    expect((await inList(client, ids.real)).lastWork).toMatchObject({ kind: 'changes', outcome: 'good' });
    expect(await adding('a good save that started')).toBeNull();
  }, LONG);

  it('a save during the wait for "online" that is not in use yet keeps it', async () => {
    worksUntil(null);
    await failed();
    await onScreen('PUT', '/api/bots/:id/env', { vars: { LOG_LEVEL: 'debug' } });
    expect((await both(async (on, id) => (await inList(on, id)).pendingApply)).real).toBe(true);
    await online();
    expect((await inList(client, ids.real)).lastWork).toMatchObject({ kind: 'add', outcome: 'good' });
    expect(await adding('a good end beside a change that waits')).toMatchObject({ mixed: false });
  }, LONG);
});

describe('the form of the screen, sent to the real app without a change', () => {
  /** What the stores hold, byte for byte; an entry of a collection is made anew with each form. */
  const stores = (id: string) => ({
    values: textOf(storeOf(id, 'storage.json')), files: textOf(storeOf(id, 'configFiles.json')), record: stored(id).envVars,
    repos: (stored(id).firstRepos ?? []).map(({ id: _id, token, ...r }: Row) => ({ ...r, token: token && envManager.decryptOrNull(token) })),
  });
  /** The first form of the screen: each row that it shows with what was typed or with its default. */
  async function firstForm(sourceId: string, typed: Record<string, string>, over: Form = {}): Promise<Form> {
    const rows: Row[] = (await ask(client, 'GET', `/api/sources/${sourceId}/envs`)).body.vars ?? [];
    const valueOf = (v: Row) => typed[v.key] ?? (v.sensitive ? '' : v.defaultValue ?? '');
    const holds = (when?: { key: string; equals: string | string[] }) => !when || [when.equals].flat().includes(valueOf(rows.find(r => r.key === when.key)!));
    const shown = rows.filter(v => !v.autoWired && !v.inactive && holds(v.showWhen) && (valueOf(v) || !v.sensitive));
    return { form: FORM, sourceId, name: NAME, vars: { ...Object.fromEntries(shown.map(v => [v.key, valueOf(v)])), ...typed }, files: [{ ...FILE }], ...over };
  }
  const added = async (form: Form): Promise<string> => {
    const r = await ask(client, 'POST', ADD, form);
    expect([r.status, r.body.success]).toEqual([200, true]);
    await idle(r.body.id);
    expect(stored(r.body.id)).toMatchObject({ adding: { files: [P] }, lastWork: { kind: 'add', outcome: 'bad' } });
    return r.body.id;
  };
  /** Opens the form of the bot on the real app, presses F5 and answers the body that went out, once its work has ended. */
  async function sentUnchanged(id: string): Promise<Form> {
    expect((await ask(client, 'PUT', '/api/manager/terminal-options', { borders: 'ascii' })).status).toBe(200);
    const requests: Request[] = [];
    const answers: Reply[] = [];
    const seen = {
      request: async (method: string, to: string, o?: { body?: unknown }) => {
        requests.push({ method, path: to, body: o?.body });
        const r = await client.request(method, to, o);
        if (to === ADD) answers.push(r);
        return r;
      },
      sse: client.sse.bind(client), openWs: client.openWs.bind(client),
    };
    const w = await startWalker('keys', BIG, { client: seen, requests } as unknown as OneManager);
    await pollUntil(() => w.program.session.list.readAt !== null);
    await tick(350);
    await w.see('Change what I typed');
    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    await w.press('Add the bot');
    const forms = () => requests.filter(r => r.method === 'POST' && r.path === ADD);
    await pollUntil(() => forms().length > 0).catch(() => { throw new Error(`no form went out:\n${w.text()}`); });
    await pollUntil(() => answers.length > 0);
    await idle(id);
    expect.soft(answers[0], 'the answer of the real app').toEqual({ ok: true, status: 200, body: { success: true, id, name: NAME, opId: expect.stringMatching(UUID), again: true } });
    for (const secret of [SECRET, NEW]) neverShown(w, secret);
    expect(forms()).toHaveLength(1);
    return forms()[0].body as Form;
  }

  it('a bot from git, with a setting, a secret and a file of another screen: nothing that is stored changes', async () => {
    const form = await firstForm('src1', VARS, { secrets: ['ENCRYPTION_KEY'], repositories: [{ ...REPO }] });
    const id = await added(form);
    expect((await ask(client, 'PUT', `/api/bots/${id}/env`, { vars: { OTHER: 'theirs', OTHER_PASSWORD: SECRET } })).body).toMatchObject({ success: true });
    expect((await ask(client, 'PUT', `/api/bots/${id}/config`, { files: [FILE, THEIRS] })).body).toMatchObject({ success: true });
    const before = stores(id);
    const names = [...stored(id).adding.vars].sort();
    const body = await sentUnchanged(id);
    expect.soft(stores(id)).toEqual(before);
    expect.soft(configFileManager.getConfigFilesStrict(id).map(f => f.path)).toEqual([P, EXTRA]);
    expect.soft([...stored(id).adding.vars].sort()).toEqual(names);
    expect.soft({ ...body, keep: body.keep && [...body.keep].sort() }).toEqual({
      form: FORM, sourceId: 'src1', name: NAME, vars: {}, keep: [...Object.keys(form.vars), 'OTHER', 'OTHER_PASSWORD'].sort(), files: [FILE],
      repositories: [{ name: REPO.name, url: REPO.url, branch: 'main', keepToken: true }], request: expect.stringMatching(UUID),
    });
  }, LONG);

  it('a bot from an image: nothing that is stored changes', async () => {
    worksUntil('start');
    const form = await firstForm('img1', { LOG_LEVEL: 'info', DISCORD_TOKEN: SECRET });
    const id = await added(form);
    const before = stores(id);
    const names = [...stored(id).adding.vars].sort();
    const body = await sentUnchanged(id);
    expect.soft(stores(id)).toEqual(before);
    expect.soft([...stored(id).adding.vars].sort()).toEqual(names);
    expect.soft({ ...body, keep: body.keep && [...body.keep].sort() }).toEqual({ form: FORM, sourceId: '', name: NAME, vars: {}, keep: ['DISCORD_TOKEN', 'LOG_LEVEL'], files: [FILE], request: expect.stringMatching(UUID) });
  }, LONG);
});
