import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-16C, the stored states: Try again (POST /:id/add/again) and the form that is sent again (POST /add) against each
// state that a failed add can be in, with computer 1's rulings 1 to 10. Every request goes through the handler of its
// route. The stores, containerManager and source manager are the real ones over nm72-fake.ts and a real git clone; a cut
// is a copy of the disk and of docker, put back after the work ran out.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-16-again-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: null as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    onCheck: null as null | (() => unknown),
    /** How often the deployment mode was asked for. */
    modeAsked: 0,
    /** What the write fence of the bot's database says after a start. */
    fence: null as string | null,
    pushed: [] as Array<{ type: string; data: any }>,
  };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => { h.modeAsked++; return h.mode; },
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
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: any) => { h.pushed.push({ type, data }); } }));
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
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => h.fence }));
vi.mock('../../src/instance/setAside', async (o) => ({ ...(await o<typeof import('../../src/instance/setAside')>()), noStartCause: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import { format } from 'util';
import YAML from 'yaml';
import { logCollectors } from '../../src/build/logCollector';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { resumeChains } from '../../src/instance/chain';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as maintenance from '../../src/instance/maintenance';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { fakeJoinCode, fakeJoinRecord } from './join-fake';
import { EXTERNAL_URL, m, resetMigrate, SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { DB } from './nm72-bot';
import { cutBench } from './nm86-cut';
import { git, goingBackBench } from './nm92-bot';

const cut = cutBench(h);
const back = goingBackBench(h);
const { commits, app, builtCommits, moveOrigin, origin } = back;

const LONG = 90_000;
const FORM = '3f0c1a52-7d1e-4a5b-9c86-0d2b6f1e7a90';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENCRYPTED = /^v2:/;
const IMAGE = 'example/bot:1';
const FORK = 'https://github.com/y/fully-modular-discord-bot';
const PLAIN = 'https://github.com/x/plain-bot';

const P = '/app/settings.conf';
const Q = '/app/second.conf';
const R = '/app/third.conf';
const EXTRA = '/app/extra.json';
const OLD_LINE = 'webhook = Fh7Qx2Lm9Vb4Kt8Zr';
const NEW_LINE = 'webhook = Pn3Jd6Wc1Ys5Gu0Be';
const TOKEN = 'q7Zk4Wx9Jv2Rb8Ty';
const TOKEN_2 = 'h3Nc6Mf1Lp5Sd0Ga';
const TOKEN_3 = 'e8Uv2Ki7Xo4Rt9Zb';
const SIGNING = 'w5Tn8Qe3Ua6Yo1Hi';
const REPO = { name: 'Extra', url: 'https://github.com/x/extra-modules', branch: 'main' };
const REPO_2 = { name: 'More', url: 'https://github.com/x/more-modules', branch: 'dev' };
const REPO_TOKEN = 'ghp_Ab3dEf6hIj9kLm2nOp5q';
const REPO_TOKEN_2 = 'ghp_Zy8xWv5uTs2rQp9oNm6l';

const DONE = 'B1 was added and started.';
const WAITS = ' The manager waits until it says that it is online, 10 minutes at most.';
const NO_ROOM = 'ENOSPC: no space left on device, write';
const NOTHING = 'Nothing was changed.';
const BUSY = `B1 is being worked on (adding). ${NOTHING}`;
const ADDED = 'B1 was added already. Change it in its settings.';
const OPEN = 'Its adding has not ended. Wait for it; once nothing works on this bot or on its database, the manager goes on with it or ends it by itself within a minute, unless its disk refuses to save; nothing was changed';
const MIXED = "Can't confirm that all of the changed form was saved. Send the form again.";
const WARNING = "Can't confirm that all of the changed form was saved, so it can run with settings of both forms. Send the form again.";
const CUT_OFF = "The adding of B1 was cut off: can't confirm how it ended.";
const PASSED = 'B1 was added. The manager stopped before it had built and started it, and B1 was worked on since, so nothing more was done. Try again goes on with it.';
const ANOTHER_SOURCE = `This form belongs to B1, whose code comes from another address. Open a new form for the other address. ${NOTHING}`;
const HAS_DATABASE = `B1 has its database by now, so the address of its database can't be changed in this form. ${NOTHING}`;
const HAS_MODE = `B1 has its database by now, so where it keeps its data can't be changed in this form. ${NOTHING}`;
const REFUSED = (why = NO_ROOM) => `What you changed could not be saved (${why}). ${NOTHING}`;
const PARTLY = (why = NO_ROOM) => `Only a part of what you changed was saved (${why}). Send the form again.`;

// ─── The forms ───

type Form = Record<string, any>;
/** The first form: it keeps its data in files, so that no build makes a database. */
const first = (over: Form = {}): Form => ({
  form: FORM, sourceId: 'src1', name: 'B1', vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'debug', OLD_NOTE: 'of the first form', DISCORD_TOKEN: TOKEN },
  files: [{ path: P, body: `colour = red\n${OLD_LINE}\n`, readOnly: true, enabled: true }, { path: Q, body: 'second', enabled: true }],
  repositories: [{ ...REPO, githubToken: REPO_TOKEN }], ...over,
});
/** The same form changed in every part: a value changed, one gone, one new; a file changed, one gone, one new; another list. */
const second = (over: Form = {}): Form => ({
  form: FORM, sourceId: 'src1', name: 'B1', vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'trace', NEW_NOTE: 'of the second form', DISCORD_TOKEN: TOKEN_2 },
  files: [{ path: P, body: `colour = blue\n${NEW_LINE}\n`, enabled: true }, { path: R, body: 'third', enabled: true }],
  repositories: [{ ...REPO_2, githubToken: REPO_TOKEN_2 }], ...over,
});
const SECOND_FILES = [{ path: P, body: `colour = blue\n${NEW_LINE}\n`, enabled: true }, { path: R, body: 'third', enabled: true }];
/** Names nothing that only one of the two others has. */
const third = (over: Form = {}): Form => ({ form: FORM, sourceId: 'src1', name: 'B1', vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'third', DISCORD_TOKEN: TOKEN_3 }, files: [], repositories: [], ...over });
/** A blank address of the database, and no word on where the data is kept: the create stores that itself, and the build makes a database. */
const withDatabase = (over: Form = {}): Form => first({ vars: { LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN }, ...over });
const ofImage = (over: Form = {}): Form => first({ sourceId: 'image1', repositories: [], ...over });
const without = (of: Form, ...fields: string[]): Form => Object.fromEntries(Object.entries(of).filter(([key]) => !fields.includes(key)));
const drop = (vars: Record<string, string>, ...names: string[]): Record<string, string> => without(vars, ...names) as Record<string, string>;

// ─── The requests ───

type Reply = { status: number; body: any };
const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'post' | 'put' | 'delete', route: string, id = '', body: unknown = {}, query: Record<string, string> = {}): Promise<Reply> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  if (!layer) return { status: 404, body: `the manager has no ${method} ${route}` };
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params: { id }, query, body }, res);
  return { status: res.statusCode, body: res.body };
}
/** The form, sent once more. */
const send = (given: Form): Promise<Reply> => call('post', '/add', '', structuredClone(given));
const tryAgain = (body: unknown = {}): Promise<Reply> => call('post', '/:id/add/again', botId, body);
const row = async (): Promise<any> => (await call('get', '/')).body.bots.find((b: any) => b.id === botId);

async function saveEnv(vars: Record<string, string>, more: Record<string, unknown> = {}): Promise<void> {
  expect(await call('put', '/:id/env', botId, { vars, ...more })).toMatchObject({ status: 200, body: { success: true } });
}
/** The config screen: it sends the whole list, here the stored files with these in their place or beside them. */
async function saveFiles(...files: Form[]): Promise<void> {
  const others = configFileManager.getConfigFiles(botId).filter(f => !files.some(sent => sent.path === f.path));
  expect(await call('put', '/:id/config', botId, { files: [...others, ...files] })).toMatchObject({ status: 200, body: { success: true } });
}

// ─── The disk ───

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const logDir = path.join(h.dir, 'work-logs');
const botsDir = path.join(h.dir, 'bots');
let botId = '';
const textOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null);
const records = (): Record<string, any> => JSON.parse(textOf(registryFile) ?? '{"instances":{}}').instances;
const stored = (): any => records()[botId];
const envFile = () => path.join(botsDir, botId, 'env', 'storage.json');
const filesFile = () => path.join(botsDir, botId, 'env', 'configFiles.json');
const envStore = (): { vars: Record<string, string>; encrypted: Record<string, string>; secret?: string[] } => JSON.parse(textOf(envFile())!);
const ownCompose = () => path.join(botsDir, botId, 'docker-compose.yml');
const casaosCompose = () => path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml');
const services = (): Record<string, any> => YAML.parse(fs.readFileSync(h.mode === 'casaos' ? casaosCompose() : ownCompose(), 'utf-8')).services;
const deliveredFile = (p: string) => path.join(h.mode === 'casaos' ? path.join(h.dir, 'DATA', 'AppData', 'b1') : path.join(botsDir, botId), '.smdb-config', ...p.split('/').slice(1));
const environment = () => JSON.parse(app().def).environment as Record<string, string>;
const mounts = () => JSON.stringify(JSON.parse(app().def).volumes ?? []);

/** Both store files and the record read whole. The record has its secrets decrypted, since each save encrypts them anew. */
interface Whole { record: any; envText: string | null; filesText: string | null; values: Record<string, string>; chosen: string[]; files: any[] }
const whole = (): Whole => ({
  record: structuredClone(containerManager.getBot(botId)), envText: textOf(envFile()), filesText: textOf(filesFile()),
  values: envManager.getEnvVars(botId), chosen: envManager.getEnvVarsWithStatus(botId).chosen, files: configFileManager.getConfigFiles(botId),
});
/** Everything that a refused request may not change, byte for byte. */
const disk = () => ({ registry: textOf(registryFile), env: textOf(envFile()), files: textOf(filesFile()), own: textOf(ownCompose()), casaos: textOf(casaosCompose()), note: textOf(noteFile) ?? '{}', containers: structuredClone(fake.containers) });
/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;
const changing = (from: number) => fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c));
const upsOfApp = (from: number) => fake.calls.slice(from).filter(c => /^compose .* up /.test(c) && !/ [\w-]*postgres$/.test(c));
const expectDocker = (from: number, builds: string[], starts: number) => expect({ builds: builtCommits(from), starts: upsOfApp(from).length }).toEqual({ builds, starts });
const steps = () => stored().lastWork.steps.map((s: any) => `${s.id}:${s.state}`).join(' ');

type Hook = (name: string, bot: any) => void;
let beforeWrite: Hook | null = null;
let afterWrite: Hook | null = null;
/** Called once a build has put the new text of this file into place. */
let onStaged: ((file: string) => void) | null = null;
/** What it answers is the error that refuses the write. */
let refuse: ((name: string, bot: any) => string | boolean | undefined) | null = null;
let printed: string[] = [];

type Write = 'R1' | 'R2a' | 'R2b' | 'R3' | 'R4';
/** Which write of a form sent again this is; `chain`: the id of the chain that stood before, which can be a held one. */
const writeOf = (name: string, bot: any, chain?: string): Write | null =>
  (name === 'docker-compose.yml' ? 'R2a' : name === 'configFiles.json' ? 'R2b' : name === 'storage.json' ? 'R3' : name !== 'instances.json' ? null : bot.chain && bot.chain.id !== chain ? 'R4' : 'R1');

/** What a request that goes on with the bot wrote in its turn. `at`: everything as the save that opened the chain left it. */
interface Turn { reply: Reply; writes: Write[]; before: Whole; at: Whole }
async function turn(act: () => Promise<Reply>): Promise<Turn> {
  const before = whole();
  // From the disk: a chain whose end is held in memory is in no served record.
  const chain = stored().chain?.id;
  const writes: Write[] = [];
  let at: Whole | null = null;
  let asked = 0;
  const from = h.modeAsked;
  afterWrite = (name, bot) => {
    const write = at ? null : writeOf(name, bot, chain);
    if (!write) return;
    writes.push(write);
    if (write !== 'R4') return;
    at = whole();
    asked = h.modeAsked - from;
  };
  const reply = await act();
  afterWrite = null;
  expect([reply.status, reply.body]).toEqual([200, { success: true, id: botId, name: 'B1', opId: expect.stringMatching(UUID), again: true }]);
  expect(at, 'a chain was opened').not.toBeNull();
  expect(asked, 'the deployment mode is the one wait of the request').toBe(1);
  expect(Object.keys(records())).toEqual([botId]);
  expect(containerManager.isBotBusy(botId)).toBe('add');
  return { reply, writes, before, at: at! };
}
const chainOf = (reply: Reply, step: 'build' | 'start', more: Record<string, unknown> = {}) =>
  ({ id: reply.body.opId, kind: 'add', step, startedAt: expect.any(String), before: { state: 'running', ran: expect.any(Boolean) }, ...more });
const sorted = (of: any) => ({ ...of, vars: [...of.vars].sort(), files: [...of.files].sort() });

/** Try again stored one save, which changed nothing but the chain. */
function expectTried({ reply, writes, before, at }: Turn, step: 'build' | 'start', more: Record<string, unknown> = {}): void {
  expect(writes).toEqual(['R4']);
  expect([at.envText, at.filesText]).toEqual([before.envText, before.filesText]);
  expect(at.record).toEqual({ ...before.record, updatedAt: expect.any(String), chain: chainOf(reply, step, more) });
}
/** The form stands whole in every store in the save that opens the chain, and everything else is as it was. `more`: other fields of the record. */
function expectStored({ reply, before, at }: Turn, is: { values: Record<string, string>; chosen?: string[]; files: any[]; repos: any[]; adding: { vars: string[]; files: string[]; source?: string } }, more: Record<string, unknown> = {}): void {
  expect(at.values).toEqual(is.values);
  expect([...at.chosen].sort()).toEqual([...(is.chosen ?? [])].sort());
  const byPath = (files: any[]) => [...files].sort((a, b) => a.path.localeCompare(b.path));
  expect(byPath(at.files)).toEqual(byPath(is.files));
  const plain = Object.fromEntries(Object.entries(is.values).filter(([key, value]) => !envManager.isSensitive(key, value, is.chosen ?? [])));
  const { adding, firstRepos, ...record } = at.record;
  const { adding: _adding, firstRepos: _repos, ...was } = before.record;
  expect(record).toEqual({ ...was, envVars: plain, pendingApply: true, updatedAt: expect.any(String), chain: chainOf(reply, 'build'), ...more });
  expect(firstRepos ?? []).toEqual(is.repos.map(({ githubToken, ...repo }) => ({ id: expect.any(String), ...repo, ...(githubToken ? { token: githubToken } : {}) })));
  expect(sorted(adding)).toEqual(sorted({ source: 'src1', ...is.adding }));
}
const SECOND_IS = {
  values: second().vars, files: SECOND_FILES, repos: second().repositories, adding: { vars: Object.keys(second().vars), files: [P, R] },
};

/** The request is refused with this whole answer, and nothing is stored, begun or asked of docker to change. */
async function refused(act: () => Promise<Reply>, error: string, status = 409): Promise<void> {
  const before = disk();
  const busy = containerManager.isBotBusy(botId);
  const from = fake.calls.length;
  const writes: string[] = [];
  afterWrite = (name) => { if (busy === null) writes.push(name); };
  const reply = await act();
  afterWrite = null;
  expect([reply.status, reply.body]).toEqual([status, { success: false, id: botId, error }]);
  expect(disk()).toEqual(before);
  expect(writes).toEqual([]);
  expect(changing(from)).toEqual([]);
  expect(containerManager.isBotBusy(botId)).toBe(busy);
  expect(Object.keys(records())).toEqual([botId]);
}

// ─── The add, and how it can stand ───

const idle = () => cut.idle(botId);
const waits = () => !!containerManager.withoutRecordSecrets(containerManager.getBot(botId))?.onlineWait;
/** The bot says `state` until the wait after its start ends. */
async function says(state: 'online' | 'held', detail?: string): Promise<void> {
  expect(waits(), 'the bot is waited for').toBe(true);
  // Repeated, since a report of the millisecond in which the wait began does not count.
  for (const until = performance.now() + 10_000; waits() && performance.now() < until;) {
    recordReport(botId, state, detail);
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(waits()).toBe(false);
  forgetReport(botId);
}

/** The first request of the form, through the route. */
async function add(given: Form = first()): Promise<any> {
  const { status, body } = await send(given);
  expect([status, body]).toMatchObject([200, { success: true, name: 'B1', again: false }]);
  botId = body.id;
  return body;
}
const buildBreaks = () => { fake.buildFail = () => 'the build broke'; };
const works = () => { Object.assign(fake, { buildFail: null, upFail: null, extra: null, silent: [] }); };

/** S2: the build failed. */
async function unbuilt(given?: Form): Promise<void> {
  buildBreaks();
  await add(given);
  await idle();
  works();
  expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'bad' });
  expect(stored()).toHaveProperty('adding');
  expect(stored()).not.toHaveProperty('chain');
}
/** S3: built, and no start was made, since the step `start` could not be saved. */
async function notStarted(given?: Form): Promise<void> {
  refuse = (name, bot) => name === 'instances.json' && bot?.chain?.step === 'start';
  await add(given);
  await idle();
  refuse = null;
  expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'bad', text: `B1 was added and built, but it was not started: the manager could not save that it was built (${NO_ROOM}).` });
  expect(stored().lastBuiltCommit).toBe(commits.from);
  expect(await containerManager.buildReasonsOf(botId)).toEqual([]);
  expect(app()).toBeUndefined();
}
/** S4: the start failed, and nothing runs. */
async function startFailed(given?: Form): Promise<void> {
  fake.upFail = /^compose .* up /;
  await add(given);
  await idle();
  works();
  expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'bad', text: expect.stringContaining('could not be started') });
}
/** S7: started, and the manager waits for "online". */
async function waiting(given?: Form): Promise<void> {
  await add(given);
  await idle();
  expect(stored()).toMatchObject({ onlineWait: { kind: 'add' }, lastWork: { waits: true, text: `${DONE}${WAITS}` } });
}
/** S4: it runs and is not online. */
async function held(given?: Form): Promise<void> {
  await waiting(given);
  await says('held', 'the token was refused');
  expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'bad', text: `${DONE} It is not online. It says: the token was refused.` });
  expect(app()).toMatchObject({ state: 'running' });
}
/** S8: the add is done. */
async function done(given?: Form): Promise<void> {
  await waiting(given);
  await says('online');
  expect(stored()).not.toHaveProperty('adding');
}
/** S9 on top of another state: the mark that the stores can hold settings of two forms. */
function mix(): void {
  back.patchRecord({ adding: { ...stored().adding, mixed: true } }, botId);
}
const S: Array<[string, (given?: Form) => Promise<void>]> = [['S2, the build failed', unbuilt], ['S3, built and not started', notStarted], ['S4, the start failed', startFailed], ['S4, it runs and is not online', held], ['S7, waited for', waiting]];

/** The bot is waited for with the sentence of the add, then says that it is online: the add is done. */
async function endsOnline(opId: string): Promise<void> {
  await idle();
  expect(stored().lastWork).toMatchObject({ id: opId, kind: 'add', by: 'person', outcome: 'unsure', waits: true, text: `${DONE}${WAITS}` });
  expect(stored()).toHaveProperty('adding');
  await says('online');
  expect(stored().lastWork).toMatchObject({ id: opId, kind: 'add', outcome: 'good', text: `${DONE} It is online.` });
  for (const gone of ['adding', 'chain', 'onlineWait', 'pendingApply']) expect(stored()).not.toHaveProperty(gone);
  expect(stored().addForm).toBe(FORM);
}

// ─── The cuts ───

/** Where the manager stops in the first run of the add. */
const stops = {
  'in the build': () => { fake.onBuild = () => cut.takeCut(); },
  'between the compose file and the commit': () => { onStaged = (file) => { if (file.endsWith('docker-compose.yml')) cut.takeCut(); }; },
  'after the step start': () => { afterWrite = (name, bot) => { if (name === 'instances.json' && bot?.chain?.step === 'start') cut.takeCut(); }; },
  'with the containers up': () => { h.onCheck = () => cut.takeCut(); },
};
type Stop = keyof typeof stops;
function disarm(): void {
  beforeWrite = afterWrite = onStaged = null;
  h.onCheck = null;
  Object.assign(fake, { onBuild: null, onUp: null });
}
function putBack(): void {
  containerManager.endOnlineWait(botId, 'cut');
  disarm();
  cut.putBack();
}
/** The manager's start: answers how many docker calls came before it. */
async function boot(): Promise<number> {
  const from = fake.calls.length;
  forgetReport(botId);
  await cut.boot();
  await idle();
  return from;
}
async function cutAdd(stopAt: Stop, given?: Form): Promise<void> {
  stops[stopAt]();
  await add(given);
  await idle();
  putBack();
  expect(stored().chain).toMatchObject({ kind: 'add' });
}
/** S1: the chain stands, and the disk refuses to record that it goes on, so nobody runs it. */
async function chainWaits(stopAt: Stop, given?: Form): Promise<void> {
  await cutAdd(stopAt, given);
  refuse = (name, bot) => name === 'instances.json' && !!bot?.chain?.resumed;
  await boot();
  refuse = null;
  expect(stored().chain).not.toHaveProperty('resumed');
}
/** S5: cut there, and a second time in the run after it. */
async function cutTwice(one: Stop, two: Stop, given?: Form): Promise<void> {
  await cutAdd(one, given);
  stops[two]();
  await boot();
  putBack();
  await boot();
  expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'unsure', text: CUT_OFF });
  expect(stored()).not.toHaveProperty('chain');
}
/** The form is sent again, and the manager stops right after this write. */
async function cutForm(write: Write, given: Form): Promise<void> {
  const chain = stored().chain?.id;
  afterWrite = (name, bot) => { if (writeOf(name, bot, chain) === write) cut.takeCut(); };
  const reply = await send(given);
  expect([reply.status, reply.body]).toMatchObject([200, { success: true, id: botId, again: true }]);
  await idle();
  putBack();
}

const NAMED = { commit: '' };
beforeAll(() => {
  back.makeOrigin();
  // A commit whose compose file has the name of a setting in its text, off the branch until a case moves it there.
  git(origin, 'reset', '-q', '--hard', commits.from);
  fs.writeFileSync(path.join(origin, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n    labels:\n      flavour: "${FLAVOUR}"\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'named');
  NAMED.commit = git(origin, 'rev-parse', 'HEAD');
  moveOrigin(commits.from);
}, LONG);
beforeEach(() => {
  printed = [];
  h.fence = null;
  botId = '';
  for (const kind of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, kind).mockImplementation((...args) => { printed.push(format(...args)); });
  disarm();
  refuse = null;
  back.reset();
  const list = path.join(h.dir, 'sources.json');
  const { src1 } = JSON.parse(fs.readFileSync(list, 'utf-8')).sources;
  // The address tells what the app can do; each clone's own remote is the origin of the rig.
  const sources: Record<string, unknown> = { src1: { ...src1, url: SMDB }, image1: { ...src1, id: 'image1', url: IMAGE, sourceType: 'docker-image', imageRef: IMAGE } };
  for (const [id, url] of [['src2', FORK], ['plain', PLAIN]]) {
    sources[id] = { ...src1, id, url };
    fs.cpSync(h.repo, path.join(h.dir, 'sources', id, 'repo'), { recursive: true });
  }
  fs.writeFileSync(list, JSON.stringify({ sources }));
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  resetMigrate();
  maintenance.resetMaintenanceState();
  m.login = { inRecovery: false, canLogin: true, sessions: 0 };
  Object.assign(maintenance.MAINTENANCE_TIMING, { hookWaitMs: 40, hookWaitTryMs: 10, hookWaitPauseMs: 1, sessionPauseMs: 0 });
  cut.forgetCut();
  for (const left of ['active-ops.json', 'work-logs', 'vault.json']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  containerManager.setContainerBroadcast((type: string, data: any) => { h.pushed.push({ type, data }); });
  h.pushed.length = 0;
  const watched = (file: string, data: unknown, write: () => void) => {
    const name = path.basename(file);
    const bot = file === registryFile ? Object.values(JSON.parse(String(data)).instances)[0] : null;
    const no = refuse?.(name, bot);
    if (no) throw new Error(typeof no === 'string' ? no : NO_ROOM);
    beforeWrite?.(name, bot);
    write();
    afterWrite?.(name, bot);
  };
  const { writeFileAtomic, writeFileKeepingOwner, stageFileKeepingOwner } = storeFile;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => watched(String(file), data, () => writeFileAtomic(file, data, ...rest)));
  vi.spyOn(storeFile, 'writeFileKeepingOwner').mockImplementation((file, data, ...rest) => watched(String(file), data, () => writeFileKeepingOwner(file, data, ...rest)));
  vi.spyOn(storeFile, 'stageFileKeepingOwner').mockImplementation((file, ...rest) => {
    const staged = stageFileKeepingOwner(file, ...rest);
    return { drop: staged.drop, put: () => { staged.put(); onStaged?.(file); } };
  });
});
afterEach(async () => {
  disarm();
  refuse = null;
  works();
  for (const id of Object.keys(records())) {
    await cut.idle(id);
    containerManager.endOnlineWait(id, 'next case');
    forgetReport(id);
    logCollectors.remove(id);
  }
  vi.restoreAllMocks();
});
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  cut.removeCut();
});

// ─── Column 1: Try again ───

describe('M10-16C, Try again on each state', () => {
  it('36, S2: the same bot is built and started with what is stored, and the add is done', async () => {
    await unbuilt();
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'build');
    await idle();
    expectDocker(from, [commits.from], 1);
    expect(steps()).toBe('fetch:done build:done start:done online:working');
    expect(environment()).toMatchObject({ LOG_LEVEL: 'debug', OLD_NOTE: 'of the first form', DISCORD_TOKEN: TOKEN });
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('9, S3: the step "start" could not be saved: it is started without a build, at the commit in place, while the source has newer code', async () => {
    await notStarted();
    moveOrigin(commits.to);
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'start', { commit: commits.from });
    await idle();
    expectDocker(from, [], 1);
    expect(steps()).toBe('fetch:done build:done start:done online:working');
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('S4, the start failed and nothing runs: it is started without a build', async () => {
    await startFailed();
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'start', { commit: commits.from });
    await idle();
    expectDocker(from, [], 1);
    expect(steps()).toBe('fetch:done build:done start:done online:working');
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it.each(['docker', 'casaos'] as const)('37, S4, %s: it runs and is not online: no build, the app is stopped and started, its database goes on running, and fetch and build are listed as done', async (mode) => {
    h.mode = mode;
    await held(withDatabase());
    const [was, db] = [app().created, structuredClone(fake.containers[DB])];
    expect(db).toMatchObject({ state: 'running' });
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'start', { commit: commits.from });
    await idle();
    expectDocker(from, [], 1);
    expect(app()).toMatchObject({ state: 'running' });
    expect(app().created).toBeGreaterThan(was);
    expect(fake.containers[DB]).toEqual(db);
    expect(steps()).toBe('fetch:done build:done stop:done start:done online:working');
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('S7, waited for: the wait ends with its text, and the app is stopped and started', async () => {
    await waiting();
    const old = stored().lastWork.id;
    const was = app().created;
    const ended: any[] = [];
    beforeWrite = (name, bot) => { if (name === 'instances.json' && bot.lastWork?.id === old && !bot.lastWork.waits) ended.push(bot.lastWork); };
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    await idle();
    expectTried(sent, 'start', { commit: commits.from });
    expect(ended[0]).toMatchObject({ outcome: 'unsure', text: `${DONE} Can't confirm that it is online: its adding began before it said so.` });
    expectDocker(from, [], 1);
    expect(app().created).toBeGreaterThan(was);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('S5, cut twice at the start with the commit known: the app that runs is stopped and started at that commit', async () => {
    await cutTwice('after the step start', 'with the containers up');
    expect(stored().lastBuiltCommit).toBe(commits.from);
    const was = app().created;
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'start', { commit: commits.from });
    await idle();
    expectDocker(from, [], 1);
    expect(app().created).toBeGreaterThan(was);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('ruling 6, S5: cut twice between the compose file and the commit, so no record names the commit in place: it is built, although nothing stored asks for it', async () => {
    // Without settings files: the record of the mounts is written after the commit, and its absence would be a reason of its own.
    await cutTwice('between the compose file and the commit', 'between the compose file and the commit', first({ files: [] }));
    expect(stored().lastBuiltCommit).toBeNull();
    expect(await containerManager.buildReasonsOf(botId)).toEqual([]);
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'build');
    await idle();
    expectDocker(from, [commits.from], 1);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('ruling 6: a bot from an image has no commit, and begins at the start', async () => {
    await startFailed(ofImage());
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'start');
    await idle();
    expect(fake.calls.slice(from).filter(c => c.startsWith('pull '))).toEqual([]);
    expect(upsOfApp(from)).toHaveLength(1);
    expect(Object.values(fake.containers)).toMatchObject([{ image: IMAGE, state: 'running' }]);
    expect(stored().lastWork).toMatchObject({ outcome: 'good' });
    expect(stored()).not.toHaveProperty('adding');
  }, LONG);

  it('S9, mixed: refused, and nothing is stored', async () => {
    await notStarted();
    mix();
    await refused(() => tryAgain(), MIXED);
    expect((await row()).adding).toEqual({ vars: expect.any(Array), files: [P, Q], source: 'src1', mixed: true });
  }, LONG);

  it('the mark of the request stands on the chain and on the outcome', async () => {
    await notStarted();
    const sent = await turn(() => tryAgain({ request: 'again-0001' }));
    expectTried(sent, 'start', { commit: commits.from, request: 'again-0001' });
    await idle();
    expect(stored().lastWork).toMatchObject({ id: sent.reply.body.opId, request: 'again-0001' });
  }, LONG);
});

describe('M10-16C 38: what was saved on other screens since decides whether Try again builds', () => {
  const builds = async (after: () => void | Promise<void> = () => {}) => {
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'build');
    await idle();
    expect(builtCommits(from)).toHaveLength(1);
    expect(stored().lastWork.text).not.toContain('Build the instance');
    await after();
    return sent;
  };

  it('another set of mounted files: built, and the file is mounted', async () => {
    await held();
    await saveFiles({ path: EXTRA, body: '{"of":"another screen"}' });
    await builds(() => expect(mounts()).toContain(EXTRA));
  }, LONG);

  it('a join code as the address of the database: built, and never refused with "Build the instance"', async () => {
    await held(first({ vars: { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: EXTERNAL_URL, DISCORD_TOKEN: TOKEN } }));
    await saveEnv({ DATA_BACKEND_URL: fakeJoinCode() });
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'build');
    await idle();
    expect(stored().lastWork.text).not.toContain('Build the instance');
  }, LONG);

  it('an address of another machine made blank: built, with a database of the manager', async () => {
    await held(first({ vars: { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: EXTERNAL_URL, DISCORD_TOKEN: TOKEN } }));
    expect(stored()).not.toHaveProperty('fleetDb');
    await saveEnv({ DATA_BACKEND_URL: '' });
    await builds(() => {
      expect(stored().fleetDb).toMatchObject({ containerName: DB });
      expect(fake.containers[DB]).toMatchObject({ state: 'running' });
    });
  }, LONG);

  it('another web login: built', async () => {
    await held();
    expect(await call('put', '/:id/web-auth', botId, { mode: 'public' })).toMatchObject({ status: 200 });
    await builds();
  }, LONG);

  it('another source: built', async () => {
    await held();
    expect(await call('put', '/:id/source', botId, { sourceId: 'src2' })).toMatchObject({ status: 200 });
    await builds();
  }, LONG);

  it('a setting whose name stands in the text of the compose file, saved while the build ran: built, and the file has it', async () => {
    moveOrigin(NAMED.commit);
    let saved: Promise<void> | undefined;
    fake.onBuild = () => { [botId] = Object.keys(records()); saved ??= saveEnv({ FLAVOUR: 'sour' }); };
    await add(first({ vars: { ...first().vars, FLAVOUR: 'sweet' } }));
    await idle();
    await saved;
    fake.onBuild = null;
    if (waits()) await says('held');
    expect(await containerManager.buildReasonsOf(botId)).toEqual(['names']);
    expect(stored()).toHaveProperty('adding');
    await builds(() => expect(services().app.labels.flavour).toBe('sour'));
  }, LONG);

  it('a plain value that the compose file takes from the environment of the app alone: started without a build, and the container has it', async () => {
    await held();
    await saveEnv({ LOG_LEVEL: 'silly' });
    const from = fake.calls.length;
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'start', { commit: commits.from });
    await idle();
    expectDocker(from, [], 1);
    expect(environment().LOG_LEVEL).toBe('silly');
    await endsOnline(sent.reply.body.opId);
  }, LONG);
});

describe('M10-16C 56: Try again after another work ended the add that waited', () => {
  const stop = async () => { expect(await containerManager.stopBot(botId)).toMatchObject({ success: true }); };
  const acts: Array<[string, () => Form, () => Promise<unknown>]> = [
    ['a Stop', first, stop],
    ['a Start that fails', first, async () => {
      fake.upFail = /./;
      expect(await containerManager.startBot(botId)).toMatchObject({ success: false });
      fake.upFail = null;
    }],
    ['a Build by hand', first, async () => { expect(await containerManager.buildBot(botId)).toMatchObject({ success: true }); }],
    ['a Stop, then a Back up now', withDatabase, async () => { await stop(); await fleetBackup.backupNow(botId); }],
  ];
  it.each(acts)('%s: it goes on', async (_what, given, act) => {
    await chainWaits('with the containers up', given());
    await act();
    resumeChains();
    await idle();
    expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'unsure', text: PASSED });
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'start', { commit: commits.from });
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('an order Maintenance: refused while it stands, and nothing is stored', async () => {
    await chainWaits('with the containers up', withDatabase());
    expect(await maintenance.runMaintenanceOrder(botId, 'maintenance', 'Back soon')).toMatchObject({ settled: true });
    resumeChains();
    await idle();
    expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'unsure', text: PASSED });
    const told = `B1 is set to Maintenance. Press Start first; what is still missing of the add can be tried again after that. ${NOTHING}`;
    await refused(() => tryAgain(), told);
    await refused(() => send(without(withDatabase(), 'repositories')), told);
  }, LONG);
});

// ─── Columns 2 to 4: the form sent again ───

describe('M10-16C 39: a changed form on each state', () => {
  it.each(S)('%s: every store holds the changed form in the save that opens the chain, what another screen stored stays, and the bot runs with it', async (_state, reach) => {
    await reach();
    await saveEnv({ MY_KEY: 'mine', SIGNING_SECRET: SIGNING });
    await saveFiles({ path: EXTRA, body: '{"of":"another screen"}' });
    const signing = envStore().encrypted.SIGNING_SECRET;
    const was = app()?.created ?? 0;
    const from = fake.calls.length;
    const sent = await turn(() => send(second()));
    expect(envStore().encrypted.SIGNING_SECRET, 'the secret of another screen is not written anew').toBe(signing);
    expectStored(sent, {
      ...SECOND_IS, values: { ...second().vars, MY_KEY: 'mine', SIGNING_SECRET: SIGNING }, files: [...SECOND_FILES, { path: EXTRA, body: '{"of":"another screen"}', enabled: true }],
    });
    expect(sent.writes.filter(w => w !== 'R2a')).toEqual(['R1', 'R2b', 'R3', 'R4']);
    expect(textOf(ownCompose()) ?? '').not.toContain('OLD_NOTE');

    await idle();
    expectDocker(from, [commits.from], 1);
    expect(app().created).toBeGreaterThan(was);
    expect(environment()).toMatchObject({ LOG_LEVEL: 'trace', NEW_NOTE: 'of the second form', DISCORD_TOKEN: TOKEN_2, MY_KEY: 'mine', SIGNING_SECRET: SIGNING });
    expect(environment()).not.toHaveProperty('OLD_NOTE');
    expect(fs.readFileSync(deliveredFile(P), 'utf-8')).toBe(SECOND_FILES[0].body);
    expect(mounts()).toContain(R);
    expect(mounts()).not.toContain(Q);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it.each(S)('%s, the same form: the chain alone is stored, both store files stay byte for byte, and it is built', async (_state, reach) => {
    await reach();
    const from = fake.calls.length;
    const sent = await turn(() => send(first()));
    expect([sent.at.envText, sent.at.filesText]).toEqual([sent.before.envText, sent.before.filesText]);
    expect(sent.writes.filter(w => w !== 'R1')).toEqual(['R4']);
    expectStored(sent, { values: first().vars, files: sent.before.files, repos: first().repositories, adding: { vars: Object.keys(first().vars), files: [P, Q] } });
    await idle();
    expectDocker(from, [commits.from], 1);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('S5, cut twice: the changed form is stored whole and built', async () => {
    await cutTwice('after the step start', 'with the containers up');
    const sent = await turn(() => send(second()));
    expectStored(sent, SECOND_IS);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('on CasaOS the setting that is gone leaves both compose files before anything is built', async () => {
    h.mode = 'casaos';
    await held();
    for (const file of [ownCompose(), casaosCompose()]) expect(textOf(file)).toContain('OLD_NOTE');
    buildBreaks();
    const sent = await turn(() => send(second()));
    for (const file of [ownCompose(), casaosCompose()]) expect(textOf(file)).not.toContain('OLD_NOTE');
    expectStored(sent, SECOND_IS);
  }, LONG);

  it('the order of the writes: the record, the deployed compose file, the settings files, the values, then the record with the chain', async () => {
    await held();
    expect((await turn(() => send(second()))).writes).toEqual(['R1', 'R2a', 'R2b', 'R3', 'R4']);
  }, LONG);

  it('the mark of the request, and another name: the mark is on the chain and the outcome, and the bot keeps its name', async () => {
    await unbuilt();
    const sent = await turn(() => send(second({ name: 'Another name', request: 'form-0001' })));
    expectStored(sent, SECOND_IS, { chain: chainOf(sent.reply, 'build', { request: 'form-0001' }) });
    await idle();
    expect(stored().lastWork).toMatchObject({ id: sent.reply.body.opId, request: 'form-0001' });
    expect(stored().displayName).toBe('B1');
  }, LONG);

  it('a file that the form had read-only and off, sent without both: nothing of the older entry stays', async () => {
    await unbuilt(first({ files: [{ path: P, body: 'as it was', readOnly: true, enabled: false }] }));
    const sent = await turn(() => send(first({ files: [{ path: P, body: 'as it is' }] })));
    expect(sent.at.files).toEqual([{ path: P, body: 'as it is', enabled: true }]);
    expect(JSON.parse(sent.at.filesText!).files[0]).not.toHaveProperty('readOnly');
    expect(sent.at.record.adding.files).toEqual([P]);
  }, LONG);

  it('the same path and text in both forms, read-only in the second: the file stays, and it is read-only', async () => {
    await unbuilt(first({ files: [{ path: P, body: 'the same' }, { path: Q, body: 'second' }] }));
    const sent = await turn(() => send(first({ files: [{ path: P, body: 'the same', readOnly: true }] })));
    expect(sent.at.files).toEqual([{ path: P, body: 'the same', readOnly: true, enabled: true }]);
  }, LONG);

  it('a stored hash of the repository\'s own text stays with its path when the form sends none', async () => {
    const hash = configFileManager.textHash('of the repository');
    await unbuilt(first({ files: [{ path: P, body: 'of the repository', defaultHash: hash }] }));
    const sent = await turn(() => send(first({ files: [{ path: P, body: 'changed' }] })));
    expect(sent.at.files).toEqual([{ path: P, body: 'changed', enabled: true, defaultHash: hash }]);
  }, LONG);

  it('an empty text for a file whose stored text does not decrypt: refused with the sentence of a save, and nothing is stored', async () => {
    await unbuilt();
    breakFile(P);
    const error = `The stored text of the settings file ${P} cannot be read, so an empty text does not replace it. Send its text again, or remove the file. ${NOTHING}`;
    const before = disk();
    const reply = await send(first({ files: [{ path: P, body: '' }] }));
    expect([reply.status, reply.body]).toMatchObject([400, { success: false, id: botId, error }]);
    expect(disk()).toEqual(before);
  }, LONG);
});

/** The stored text of this file no longer decrypts. */
function breakFile(p: string): void {
  const store = JSON.parse(textOf(filesFile())!);
  store.files.find((f: any) => f.path === p).body = 'v2:00:00:00';
  fs.writeFileSync(filesFile(), JSON.stringify(store));
}
/** The stored value of this secret no longer decrypts. */
function breakSecret(key: string): void {
  const store = envStore();
  expect(store.encrypted).toHaveProperty(key);
  store.encrypted[key] = 'v2:00:00:00';
  fs.writeFileSync(envFile(), JSON.stringify(store));
}
const NO_VALUE = (key: string) => `The manager has no value for ${key} any more; type it again. ${NOTHING}`;
const NO_TOKEN = (name: string) => `The manager has no readable token for the module repository ${name} any more; type it again. ${NOTHING}`;

describe('M10-16C 40 and 53: what the form keeps', () => {
  /** A bot of the second form: a secret by its name, one that was chosen, and two of another screen. */
  const withSecrets = () => first({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN, GREETING: 'a chosen secret' }, secrets: ['GREETING'] });

  it('a kept secret and a kept chosen one stay byte for byte with their choice, and both stay names of the form', async () => {
    await unbuilt(withSecrets());
    const was = envStore();
    expect(was.secret).toEqual(['GREETING']);
    const sent = await turn(() => send(first({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'trace' }, keep: ['DISCORD_TOKEN', 'GREETING'] })));
    expect(JSON.parse(sent.at.envText!)).toEqual({ ...was, vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'trace' } });
    expectStored(sent, {
      values: { ...withSecrets().vars, LOG_LEVEL: 'trace' }, chosen: ['GREETING'], files: sent.before.files, repos: first().repositories,
      adding: { vars: ['DATA_BACKEND', 'LOG_LEVEL', 'DISCORD_TOKEN', 'GREETING'], files: [P, Q] },
    });
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('a secret that is neither typed nor kept goes, and its choice with it', async () => {
    await unbuilt(withSecrets());
    const sent = await turn(() => send(first({ vars: { DATA_BACKEND: 'file', LOG_LEVEL: 'debug' }, keep: ['DISCORD_TOKEN'] })));
    const store = JSON.parse(sent.at.envText!);
    expect(Object.keys(store.encrypted)).toEqual(['DISCORD_TOKEN']);
    expect(store.secret ?? []).toEqual([]);
  }, LONG);

  it('a chosen name gets a new value without `secrets`: it stays chosen and encrypted, and the record has no copy', async () => {
    await unbuilt(withSecrets());
    const sent = await turn(() => send(first({ vars: { ...withSecrets().vars, GREETING: 'a new one' } })));
    const store = JSON.parse(sent.at.envText!);
    expect(store.secret).toEqual(['GREETING']);
    expect(store.encrypted.GREETING).toMatch(ENCRYPTED);
    expect(store.vars).not.toHaveProperty('GREETING');
    expect(sent.at.values.GREETING).toBe('a new one');
    expect(sent.at.record.envVars).not.toHaveProperty('GREETING');
  }, LONG);

  it('a name that `secrets` names for the first time is encrypted, and leaves the record', async () => {
    await unbuilt();
    const sent = await turn(() => send(first({ secrets: ['OLD_NOTE'] })));
    expect(sent.at.chosen).toEqual(['OLD_NOTE']);
    expect(sent.at.values).toEqual(first().vars);
    expect(JSON.parse(sent.at.envText!).vars).not.toHaveProperty('OLD_NOTE');
    expect(sent.at.record.envVars).not.toHaveProperty('OLD_NOTE');
  }, LONG);

  it('a name in `vars` and in `keep` counts as typed', async () => {
    await unbuilt();
    const sent = await turn(() => send(first({ vars: { ...first().vars, DISCORD_TOKEN: TOKEN_2 }, keep: ['DISCORD_TOKEN'] })));
    expect(sent.at.values.DISCORD_TOKEN).toBe(TOKEN_2);
  }, LONG);

  it('a kept secret of another screen stays that screen\'s: the next form without it leaves it', async () => {
    await unbuilt();
    await saveEnv({ SIGNING_SECRET: SIGNING });
    const was = envStore().encrypted.SIGNING_SECRET;
    buildBreaks();
    const one = await turn(() => send(first({ keep: ['SIGNING_SECRET'] })));
    expect(one.at.record.adding.vars).not.toContain('SIGNING_SECRET');
    await idle();
    const two = await turn(() => send(first({ vars: { ...first().vars, LOG_LEVEL: 'trace' } })));
    expect(JSON.parse(two.at.envText!).encrypted.SIGNING_SECRET).toBe(was);
  }, LONG);

  it('a stored blank is a value: it is kept', async () => {
    await unbuilt(first({ vars: { ...first().vars, NICK: '' } }));
    expect(envManager.getEnvVars(botId)).toHaveProperty('NICK', '');
    const sent = await turn(() => send(first({ keep: ['NICK'] })));
    expect(sent.at.values).toHaveProperty('NICK', '');
    expect(sent.at.record.adding.vars).toContain('NICK');
  }, LONG);

  it('a kept name without a value: refused, and nothing is stored', async () => {
    await unbuilt();
    await refused(() => send(second({ keep: ['API_KEY'] })), NO_VALUE('API_KEY'));
  }, LONG);

  it('a kept secret that does not decrypt: refused with its own text, and nothing is stored', async () => {
    await unbuilt();
    breakSecret('DISCORD_TOKEN');
    await refused(() => send(second({ vars: drop(second().vars, 'DISCORD_TOKEN'), keep: ['DISCORD_TOKEN'] })), `The stored value of DISCORD_TOKEN can't be read any more; type it again. ${NOTHING}`);
  }, LONG);

  it.each<[string, Form]>([['', {}], [' and named in `keep`', { keep: ['REDIS_URL'] }]])('an address with a password under a plain name, sent as blank%s: the blank is no typed value, and the stored one stays byte for byte', async (_what, over) => {
    await unbuilt();
    await saveEnv({ REDIS_URL: 'redis://u:Kd8Wq3Zx@cache.invalid:6379' });
    const was = envStore().encrypted.REDIS_URL;
    expect(was).toMatch(ENCRYPTED);
    const sent = await turn(() => send(second({ vars: { ...second().vars, REDIS_URL: '' }, ...over })));
    const store = JSON.parse(sent.at.envText!);
    expect([store.encrypted.REDIS_URL, 'REDIS_URL' in store.vars]).toEqual([was, false]);
    expect(sent.at.record.adding.vars).not.toContain('REDIS_URL');
  }, LONG);

  it('the kept address of the bot\'s own database does not decrypt: refused with a way that is open', async () => {
    await held(withDatabase());
    breakSecret('DATA_BACKEND_URL');
    await refused(() => send(withDatabase({ keep: ['DATA_BACKEND_URL'] })), `The stored value of DATA_BACKEND_URL can't be read any more; enter it in the settings of B1. ${NOTHING}`);
  }, LONG);

  it('a secret that does not decrypt is typed again: stored', async () => {
    await unbuilt();
    breakSecret('DISCORD_TOKEN');
    const sent = await turn(() => send(second()));
    expect(sent.at.values.DISCORD_TOKEN).toBe(TOKEN_2);
  }, LONG);

  it('`keepToken` takes the token of the entry with the same address and branch, also in another spelling of the address; the list replaces the one that waits', async () => {
    await unbuilt(first({ repositories: [{ ...REPO, githubToken: REPO_TOKEN }, { ...REPO_2, githubToken: REPO_TOKEN_2 }] }));
    const sent = await turn(() => send(first({ repositories: [{ ...REPO, name: 'Renamed', url: `${REPO.url}.git`, keepToken: true }] })));
    expect(sent.at.record.firstRepos).toEqual([{ id: expect.any(String), name: 'Renamed', url: `${REPO.url}.git`, branch: 'main', token: REPO_TOKEN }]);
    expect(stored().firstRepos[0].token).toMatch(ENCRYPTED);
  }, LONG);

  it('a typed token wins over `keepToken`', async () => {
    await unbuilt();
    const sent = await turn(() => send(first({ repositories: [{ ...REPO, githubToken: REPO_TOKEN_2, keepToken: true }] })));
    expect(sent.at.record.firstRepos).toEqual([{ id: expect.any(String), ...REPO, token: REPO_TOKEN_2 }]);
  }, LONG);

  it.each<[string, Form, () => void]>([
    ['of an entry with another address', { ...REPO, url: 'https://github.com/x/others' }, () => {}],
    ['of an entry with another branch', { ...REPO, branch: 'dev' }, () => {}],
    ['that no longer decrypts', REPO, () => back.patchRecord({ firstRepos: [{ ...stored().firstRepos[0], token: 'v2:00:00:00' }] }, botId)],
    ['of an entry that waits without one', REPO, () => { const { token: _token, ...entry } = stored().firstRepos[0]; back.patchRecord({ firstRepos: [entry] }, botId); }],
  ])('`keepToken` for the token %s: refused, and nothing is stored', async (_what, entry, before) => {
    await unbuilt();
    before();
    await refused(() => send(second({ repositories: [{ ...entry, keepToken: true }] })), NO_TOKEN('Extra'));
  }, LONG);

  it('53: a form filled after the window was closed keeps the address that the build made and the secret of another screen, with one value corrected', async () => {
    await held(withDatabase());
    await saveEnv({ SIGNING_SECRET: SIGNING });
    const was = envStore();
    const db = structuredClone(fake.containers[DB]);
    const sent = await turn(() => send(withDatabase({ vars: { LOG_LEVEL: 'trace' }, keep: ['DISCORD_TOKEN', 'DATA_BACKEND_URL', 'SIGNING_SECRET'] })));
    expect(JSON.parse(sent.at.envText!).encrypted).toEqual(was.encrypted);
    expect(sent.at.values).toMatchObject({ DATA_BACKEND: 'postgres', LOG_LEVEL: 'trace' });
    expect(sent.at.record.fleetDb).toEqual(sent.before.record.fleetDb);
    expect([...sent.at.record.adding.vars].sort()).toEqual(['DISCORD_TOKEN', 'LOG_LEVEL']);
    await idle();
    expect(fake.containers[DB]).toEqual(db);
    expect(environment()).toMatchObject({ LOG_LEVEL: 'trace', SIGNING_SECRET: SIGNING });
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('53: a form filled while the first build ran, which then failed and took its address back: the kept address counts as blank, and the build makes a database', async () => {
    await unbuilt(withDatabase());
    expect(envStore().encrypted).not.toHaveProperty('DATA_BACKEND_URL');
    expect(stored()).not.toHaveProperty('fleetDb');
    const sent = await turn(() => send(withDatabase({ keep: ['DATA_BACKEND_URL'] })));
    expect(sent.at.values.DATA_BACKEND_URL ?? '').toBe('');
    await idle();
    expect(stored().fleetDb).toMatchObject({ containerName: DB });
    expect(fake.containers[DB]).toMatchObject({ state: 'running' });
    await endsOnline(sent.reply.body.opId);
  }, LONG);
});

describe('M10-16C 41 and 42: the address and the mode of a database that the bot has', () => {
  const URL = 'DATA_BACKEND_URL';
  type Of = () => Form;
  const same: Array<[string, Of]> = [
    ['absent', () => ({})], ['blank', () => ({ vars: { [URL]: '' } })], ['blanks', () => ({ vars: { [URL]: '  ' } })], ['kept', () => ({ keep: [URL] })],
    ['the stored one', () => ({ vars: { [URL]: envManager.getEnvVars(botId)[URL] } })], ['absent, with the mode of now', () => ({ vars: { DATA_BACKEND: 'postgres' } })],
  ];
  it.each(same)('41, the build made a database and the form has the address %s: the address and the record stand', async (_what, over) => {
    await held(withDatabase());
    const was = envStore();
    const given = over();
    buildBreaks();
    const sent = await turn(() => send(withDatabase({ ...given, vars: { LOG_LEVEL: 'trace', DISCORD_TOKEN: TOKEN, ...given.vars } })));
    expect(JSON.parse(sent.at.envText!).encrypted[URL]).toBe(was.encrypted[URL]);
    expect(sent.at.values.DATA_BACKEND).toBe('postgres');
    expect(sent.at.record.fleetDb).toEqual(sent.before.record.fleetDb);
  }, LONG);

  it('41: the database goes on running beside the new app', async () => {
    await held(withDatabase());
    const db = structuredClone(fake.containers[DB]);
    const was = app().created;
    const sent = await turn(() => send(withDatabase()));
    await idle();
    expect(fake.containers[DB]).toEqual(db);
    expect(app().created).toBeGreaterThan(was);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('41: the mode that the first form typed and the next one leaves out stays, as the database does, and stays a name of the form', async () => {
    await held(withDatabase({ vars: { ...withDatabase().vars, DATA_BACKEND: 'postgres' } }));
    buildBreaks();
    const sent = await turn(() => send(withDatabase()));
    expect(sent.at.values.DATA_BACKEND).toBe('postgres');
    expect([...sent.at.record.adding.vars].sort()).toEqual(['DATA_BACKEND', 'DISCORD_TOKEN', 'LOG_LEVEL']);
  }, LONG);

  it.each<[string, Record<string, string>, string]>([
    ['a typed address', { [URL]: EXTERNAL_URL }, HAS_DATABASE], ['a join code', { [URL]: fakeJoinCode() }, HAS_DATABASE], ['the mode "file"', { DATA_BACKEND: 'file' }, HAS_MODE],
  ])('41, %s: refused, and nothing is stored', async (_what, vars, error) => {
    await held(withDatabase());
    await refused(() => send(withDatabase({ vars: { ...withDatabase().vars, ...vars } })), error);
  }, LONG);

  it('41: after a build that failed there is no database, and a typed address is stored', async () => {
    await unbuilt(withDatabase());
    buildBreaks();
    const sent = await turn(() => send(withDatabase({ vars: { ...withDatabase().vars, [URL]: EXTERNAL_URL } })));
    expect(sent.at.values).toEqual({ ...withDatabase().vars, DATA_BACKEND: 'postgres', [URL]: EXTERNAL_URL });
    expect(sent.at.record.adding.vars).toContain(URL);
  }, LONG);

  /** As a build leaves a bot that joined: the record of the join, and the list of addresses in the place of the code. */
  const CODE = fakeJoinCode();
  const LIST = 'postgresql://smdb:app%2Cpa%25ss@main.invalid:15432/smdb?sslmode=verify-ca,postgresql://smdb:app%2Cpa%25ss@copy.invalid:15432/smdb?sslmode=verify-ca';
  const joining = (code = CODE) => withDatabase({ vars: { ...withDatabase().vars, DATA_BACKEND: 'postgres', [URL]: code } });
  async function joined(): Promise<void> {
    await unbuilt(joining());
    back.patchRecord({ fleetJoin: fakeJoinRecord() }, botId);
    envManager.setEnvVars(botId, { [URL]: LIST });
  }
  it.each<[string, Of]>([
    ['the same code', joining], ['the same code with blanks in it', () => joining(` ${CODE.slice(0, 20)}\n${CODE.slice(20)} `)], ['no address', () => withDatabase()], ['the kept address', () => withDatabase({ keep: [URL] })],
  ])('42, a bot that joined a main, and %s: the list of addresses stands', async (_what, given) => {
    await joined();
    const was = envStore();
    buildBreaks();
    const sent = await turn(() => send(given()));
    expect(JSON.parse(sent.at.envText!).encrypted[URL]).toBe(was.encrypted[URL]);
    expect(sent.at.values[URL]).toBe(LIST);
    expect(sent.at.record.fleetJoin).toEqual(sent.before.record.fleetJoin);
    expect(sent.at.record.adding.vars).toContain(URL);
  }, LONG);

  it('42, another code: refused, and nothing is stored', async () => {
    await joined();
    await refused(() => send(joining(fakeJoinCode({ host: 'other.invalid' }))), HAS_DATABASE);
  }, LONG);
});

// ─── Column 6, and the states that refuse ───

describe('M10-16C, the states that refuse both', () => {
  const all: Array<[string, () => Promise<Reply>]> = [
    ['Try again', () => tryAgain()], ['the same form', () => send(first())], ['a changed form', () => send(second())],
    ['a changed form that keeps', () => send(second({ vars: { DATA_BACKEND: 'file' }, keep: ['DISCORD_TOKEN'] }))],
  ];

  it('S1, the chain waits: each is told that the add has not ended; the chain then goes on with the first form', async () => {
    await chainWaits('in the build');
    for (const [, act] of all) await refused(act, OPEN);
    const from = fake.calls.length;
    resumeChains();
    await idle();
    expectDocker(from, [commits.from], 1);
    expect(environment()).toMatchObject({ LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN });
  }, LONG);

  it('ruling 7, S6, the add runs: each is told that the bot is being worked on, also the request that began this very work', async () => {
    await unbuilt();
    let over!: () => void;
    let there!: () => void;
    const reached = new Promise<void>(resolve => { there = resolve; });
    h.onCheck = () => { there(); return new Promise<void>(resolve => { over = resolve; }); };
    const sent = await turn(() => send(second({ request: 'form-0002' })));
    await reached;
    try {
      await refused(() => send(second({ request: 'form-0002' })), BUSY);
      for (const [, act] of all) await refused(act, BUSY);
    } finally {
      h.onCheck = null;
      over();
    }
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('S8, added and online: each is told that the bot was added already', async () => {
    await done();
    for (const [, act] of all) await refused(act, ADDED);
  }, LONG);

  it.each<[string, () => Promise<void>]>([
    ['the good end of its work', async () => {
      refuse = (name, bot) => name === 'instances.json' && bot?.lastWork?.outcome === 'good';
      await add(first({ sourceId: 'plain', repositories: [] }));
      await idle();
    }],
    ['the good end of its wait', async () => {
      await waiting();
      refuse = (name, bot) => name === 'instances.json' && bot?.lastWork?.outcome === 'good';
      await says('online');
    }],
  ])('ruling 5, S8: the disk refused %s, so the add is done in memory alone: both are told that it was added already', async (_what, reach) => {
    await reach();
    refuse = null;
    expect(stored(), 'the disk still has the record of the form').toHaveProperty('adding');
    expect((await row()).lastWork).toMatchObject({ kind: 'add', outcome: 'good' });
    await refused(() => tryAgain(), ADDED);
    await refused(() => send(second({ sourceId: stored().sourceId, repositories: [] })), ADDED);
  }, LONG);

  it('ruling 5: a good end of the wait that the disk refused, then a Stop: its save ends the add', async () => {
    await waiting();
    refuse = (name, bot) => name === 'instances.json' && bot?.lastWork?.outcome === 'good';
    await says('online');
    refuse = null;
    expect(stored()).toHaveProperty('adding');
    expect(await containerManager.stopBot(botId)).toMatchObject({ success: true });
    expect(stored().lastWork).toMatchObject({ kind: 'stop' });
    expect(stored()).not.toHaveProperty('adding');
    await refused(() => tryAgain(), ADDED);
  }, LONG);

  it.each<[string, Array<() => Promise<Reply>>]>([
    ['Try again twice', [() => tryAgain(), () => tryAgain()]], ['the changed form twice', [() => send(second()), () => send(second())]], ['the changed form and Try again', [() => send(second()), () => tryAgain()]],
  ])('two windows at the same moment, %s: one runs, the other is told that the bot is being worked on', async (_what, acts) => {
    await unbuilt();
    const from = fake.calls.length;
    const replies = await Promise.all(acts.map(act => act()));
    const ok = replies.filter(r => r.status === 200);
    expect(ok).toHaveLength(1);
    expect(ok[0].body).toEqual({ success: true, id: botId, name: 'B1', opId: expect.stringMatching(UUID), again: true });
    expect(replies.find(r => r.status !== 200)).toEqual({ status: 409, body: { success: false, id: botId, error: BUSY } });
    await idle();
    expectDocker(from, [commits.from], 1);
    await endsOnline(ok[0].body.opId);
  }, LONG);

  it.each<[string, () => Promise<void>]>([['S1', () => chainWaits('in the build')], ['S2', unbuilt], ['S9', async () => { await notStarted(); mix(); }]])('%s removed: nothing of it is left, Try again finds no bot, and the form makes a new one', async (_state, reach) => {
    await reach();
    const old = botId;
    expect(await call('delete', '/:id', botId, {}, { keepData: 'false', keepEnv: 'false' })).toMatchObject({ status: 200 });
    expect(records()).toEqual({});
    expect(fs.existsSync(path.join(botsDir, old))).toBe(false);
    expect(await tryAgain()).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
    await add(second());
    expect(botId).not.toBe(old);
    expect(envManager.getEnvVars(botId)).toEqual(second().vars);
  }, LONG);
});

// ─── A store that refuses ───

describe('M10-16C 44: a write of the changed form is refused', () => {
  /** The request answers 500 with this text and the id, and no work begins. */
  async function failed(given: Form, error: string): Promise<void> {
    const from = fake.calls.length;
    const reply = await send(given);
    refuse = null;
    expect([reply.status, reply.body]).toEqual([500, { success: false, id: botId, error }]);
    expect(containerManager.isBotBusy(botId)).toBeNull();
    expect(changing(from)).toEqual([]);
    expect(stored()).not.toHaveProperty('chain');
  }
  /** Refuses this write; with `on`, that store takes nothing more, so that it can't be put back either. */
  function refuseAt(write: Write, { on = false, also = [] as Write[], error = NO_ROOM } = {}): void {
    let over = false;
    refuse = (name, bot) => {
      const now = writeOf(name, bot);
      if (!over && now === write) { over = true; return error; }
      return over && ((on && (now === write || (write === 'R4' && now === 'R1'))) || (now !== null && also.includes(now))) ? error : undefined;
    };
  }
  const states: Array<[string, () => Promise<void>]> = [['S2', () => unbuilt()], ['S4, it runs', () => held()]];
  const writes: Write[] = ['R1', 'R2b', 'R3', 'R4'];

  it.each(states.flatMap(([state, reach]) => writes.map(write => [state, write, reach] as const)))('%s, %s: everything is as it was, it is told so, and Try again works', async (_state, write, reach) => {
    await reach();
    const before = whole();
    refuseAt(write);
    await failed(second(), REFUSED());
    expect(whole()).toEqual({ ...before, record: { ...before.record, updatedAt: expect.any(String) } });
    expect((await row()).adding.mixed).toBe(false);
    const sent = await turn(() => tryAgain());
    expect(sent.at.record.adding).toEqual(before.record.adding);
  }, LONG);

  it('the deployed compose file refuses: nothing was changed', async () => {
    await held();
    const before = whole();
    refuseAt('R2a');
    const reply = await send(second());
    refuse = null;
    expect([reply.status, reply.body]).toEqual([500, { success: false, id: botId, error: expect.stringMatching(/^What you changed could not be saved \(.+\)\. Nothing was changed\.$/) }]);
    expect(whole()).toEqual({ ...before, record: { ...before.record, updatedAt: expect.any(String) } });
    expect((await row()).adding.mixed).toBe(false);
  }, LONG);

  it('the registry refuses from the last save on, so the mark of the first one stays: still told that nothing was changed, the log names it, and Try again takes it away', async () => {
    await unbuilt();
    const before = whole();
    refuseAt('R4', { on: true });
    printed = [];
    await failed(second(), REFUSED());
    expect([textOf(envFile()), textOf(filesFile())]).toEqual([before.envText, before.filesText]);
    expect(stored().adding.partly, 'the mark stayed').toBeTruthy();
    expect(printed).toContain(`[Error] ${botId}: how far a form sent again replaced its stores could not be saved; the manager keeps it in memory, and its next save of the list of bots stores it: ${NO_ROOM}`);
    expect((await row()).adding).toEqual({ vars: before.record.adding.vars, files: [P, Q], source: 'src1', mixed: false });
    const sent = await turn(() => tryAgain());
    expect(sent.writes).toEqual(['R4']);
    expect(sent.at.record.adding).toEqual(before.record.adding);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('the values refuse, and the settings files can\'t be put back: told as a part, the bot is mixed, and the form sent again repairs it', async () => {
    await unbuilt();
    const before = whole();
    refuseAt('R3', { also: ['R2b'] });
    await failed(second(), PARTLY());
    expect(textOf(envFile())).toBe(before.envText);
    expect(configFileManager.getConfigFiles(botId)).toEqual(SECOND_FILES);
    expect((await row()).adding.mixed).toBe(true);
    await refused(() => tryAgain(), MIXED);
    const sent = await turn(() => send(second()));
    expect([sent.at.values, sent.at.files]).toEqual([second().vars, SECOND_FILES]);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  it('the last save refuses, and the values can\'t be put back: told as a part, and the bot is mixed', async () => {
    await unbuilt();
    const before = whole();
    refuseAt('R4', { also: ['R3'] });
    await failed(second(), PARTLY());
    expect(envManager.getEnvVars(botId)).toEqual(second().vars);
    expect(textOf(filesFile())).toBe(before.filesText);
    expect((await row()).adding.mixed).toBe(true);
    await refused(() => tryAgain(), MIXED);
  }, LONG);

  it.each<Write>(['R3', 'R4'])('a bot without settings files whose changed form brings the first one, %s: no store of files is left, and the bot is not mixed', async (write) => {
    await unbuilt(first({ files: [] }));
    expect(fs.existsSync(filesFile())).toBe(false);
    const before = whole();
    refuseAt(write);
    await failed(second(), REFUSED());
    expect(fs.existsSync(filesFile())).toBe(false);
    expect(whole()).toEqual({ ...before, record: { ...before.record, updatedAt: expect.any(String) } });
    expect((await row()).adding.mixed).toBe(false);
  }, LONG);

  it.each([['configFiles.json', () => filesFile()], ['storage.json', () => envFile()]])('%s is there and does not parse: refused before the first write', async (name, file) => {
    await unbuilt();
    fs.writeFileSync(file(), '{');
    await refused(() => send(second()), `The stored values or settings files of B1 can't be read (${name}), so the changed form can't replace them. ${NOTHING}`);
  }, LONG);

  it('an error that quotes a secret of either form: it is in no answer and no line of the log', async () => {
    await unbuilt();
    printed = [];
    refuseAt('R3', { error: `ENOSPC: no room for ${TOKEN} and ${TOKEN_2} and ${OLD_LINE} and ${REPO_TOKEN}` });
    await failed(second(), REFUSED('ENOSPC: no room for *** and *** and *** and ***'));
    for (const secret of [TOKEN, TOKEN_2, OLD_LINE, REPO_TOKEN]) expect(printed.join('\n')).not.toContain(secret);
  }, LONG);
});

// ─── Column 7: the manager stops in the middle ───

describe('M10-16C 45: the manager stops after one of the writes of the changed form', () => {
  const states: Array<[string, () => Promise<void>, boolean]> = [['S2', () => unbuilt(), false], ['S4', () => held(), false], ['S7', () => waiting(), false], ['S9', async () => { await notStarted(); mix(); }, true]];
  const OTHERS = { MY_KEY: 'mine' };
  const EXTRA_FILE = { path: EXTRA, body: '{"of":"another screen"}', enabled: true };
  /** The third form names nothing that only one of the two tries has: nothing of both is left, and the other screen's stays. */
  async function expectThird(): Promise<void> {
    buildBreaks();
    const sent = await turn(() => send(third()));
    expectStored(sent, { values: { ...third().vars, ...OTHERS }, files: [EXTRA_FILE], repos: [], adding: { vars: Object.keys(third().vars), files: [] } });
    expect(sent.at.record.adding).not.toHaveProperty('partly');
    expect((await row()).adding.mixed).toBe(false);
    for (const gone of ['OLD_NOTE', 'NEW_NOTE']) expect(textOf(ownCompose()) ?? '').not.toContain(gone);
  }

  it.each(states.flatMap(([state, reach, mixed]) => (['R1', 'R2a', 'R2b', 'R3', 'R4'] as Write[]).filter(write => state !== 'S2' || write !== 'R2a').map(write => [state, write, reach, mixed] as const)))('%s, cut after %s', async (state, write, reach, mixed) => {
    await reach();
    await saveEnv(OTHERS);
    await saveFiles(EXTRA_FILE);
    const before = whole();
    const containers = structuredClone(fake.containers);
    await cutForm(write, second());
    expect(stored().chain ? 'open' : 'none').toBe(write === 'R4' ? 'open' : 'none');
    const from = await boot();

    if (write === 'R4') {
      expectDocker(from, [commits.from], 1);
      expect(whole()).toMatchObject({ values: { ...second().vars, ...OTHERS }, files: expect.arrayContaining([...SECOND_FILES, EXTRA_FILE]) });
      expect(Object.keys(envManager.getEnvVars(botId))).not.toContain('OLD_NOTE');
      expect((await row()).adding.mixed).toBe(false);
      await endsOnline(stored().lastWork.id);
      return;
    }

    expect(changing(from)).toEqual([]);
    expect(fake.containers).toEqual(containers);
    expect(stored().lastWork.text).toBe(state === 'S7' ? `${DONE} Can't confirm that it is online: the manager restarted while it waited for that.` : before.record.lastWork.text);
    const replaced = { R1: [false, false], R2a: [false, false], R2b: [true, false], R3: [true, true] }[write];
    const now = whole();
    expect(now.files).toEqual(replaced[0] ? expect.arrayContaining(SECOND_FILES) : before.files);
    expect(now.values).toEqual(replaced[1] ? { ...second().vars, ...OTHERS } : before.values);
    const { adding } = await row();
    if (mixed || replaced[0]) {
      expect(adding.mixed).toBe(true);
      await refused(() => tryAgain(), MIXED);
    } else {
      // Ruling 4: nothing was replaced, so the names are those that the form before stored.
      expect(adding).toEqual({ ...before.record.adding, mixed: false });
      const sent = await turn(() => tryAgain());
      expect(sent.writes).toEqual(['R4']);
      expect(sent.at.record.adding, 'a mark that means nothing goes with the save of the chain').toEqual(before.record.adding);
      await idle();
      expect(stored().lastWork).toMatchObject({ outcome: 'unsure', waits: true });
      await says('held');
    }
    await expectThird();
  }, LONG);

  it('ruling 4: another screen stored MY_KEY, and the form that names it was cut after its first save: the list does not name it as one of the form, and the next form without it leaves the value', async () => {
    await unbuilt();
    await saveEnv(OTHERS);
    await cutForm('R1', second({ vars: { ...second().vars, MY_KEY: 'of the form' } }));
    await boot();
    expect([...(await row()).adding.vars].sort()).toEqual(Object.keys(first().vars).sort());
    buildBreaks();
    const sent = await turn(() => send(third()));
    expect(sent.at.values).toEqual({ ...third().vars, ...OTHERS });
    expect([...sent.at.record.adding.vars].sort()).toEqual(Object.keys(third().vars).sort());
  }, LONG);

  it('ruling 4, Try again after that cut, then a form: the value of the other screen stands', async () => {
    await unbuilt();
    await saveEnv(OTHERS);
    await cutForm('R1', second({ vars: { ...second().vars, MY_KEY: 'of the form' } }));
    await boot();
    buildBreaks();
    await turn(() => tryAgain());
    await idle();
    const sent = await turn(() => send(third()));
    expect(sent.at.values).toEqual({ ...third().vars, ...OTHERS });
  }, LONG);

  it('a mixed bot whose next form is cut too, after its first save: still mixed, and the third form removes every name of both tries', async () => {
    await unbuilt();
    await saveEnv(OTHERS);
    await saveFiles(EXTRA_FILE);
    await cutForm('R3', second());
    await boot();
    expect(stored().adding).toMatchObject({ mixed: true });
    await cutForm('R1', third({ vars: { ...third().vars, LAST_NOTE: 'x', MY_KEY: 'of the form' } }));
    await boot();
    expect((await row()).adding.mixed).toBe(true);
    await refused(() => tryAgain(), MIXED);
    await expectThird();
  }, LONG);

  describe('what another screen or a work stores between the cut and the next form is not the form\'s', () => {
    const naming = (vars: Record<string, string>) => second({ vars: { ...second().vars, ...vars } });
    /** The next form names none of it, and the bot keeps exactly this beside the form. */
    async function expectKept(values: Record<string, string>, files: Form[] = []): Promise<void> {
      buildBreaks();
      const sent = await turn(() => send(third()));
      expectStored(sent, { values: { ...third().vars, ...values }, files, repos: [], adding: { vars: Object.keys(third().vars), files: [] } });
    }

    it.each<[Write]>([['R1'], ['R2b']])('cut after %s: MY_KEY stood there before the form that names it, and another setting is saved after', async (write) => {
      await unbuilt();
      await saveEnv(OTHERS);
      await cutForm(write, naming({ MY_KEY: 'of the form' }));
      await boot();
      await saveEnv({ LATER: 'x' });
      expect((await row()).adding.vars).not.toContain('MY_KEY');
      await expectKept({ ...OTHERS, LATER: 'x' });
    }, LONG);

    it.each<[Write]>([['R1'], ['R2b']])('cut after %s: the form names a setting that nothing has stored, and the Env screen stores it after', async (write) => {
      await unbuilt();
      await cutForm(write, naming({ MY_KEY: 'of the form' }));
      await boot();
      await saveEnv(OTHERS);
      await expectKept(OTHERS);
    }, LONG);

    it('cut after R1: the form brings a file that is not stored, and the config screen stores one at its path: a form with another text is refused, and one without it leaves the file', async () => {
      await unbuilt();
      await cutForm('R1', second({ files: [...second().files, { path: EXTRA, body: 'of the form' }] }));
      await boot();
      await saveFiles(EXTRA_FILE);
      await refused(() => send(second({ files: [...second().files, { path: EXTRA, body: 'of the form' }] })), `The settings file ${EXTRA} was stored outside this form. Change it in the settings of B1. ${NOTHING}`);
      await expectKept({}, [EXTRA_FILE]);
    }, LONG);

    it('cut after R3: what the form had taken away is stored again on the other screens', async () => {
      await unbuilt();
      await cutForm('R3', second());
      await boot();
      await saveEnv({ OLD_NOTE: 'of another screen' });
      await saveFiles({ path: Q, body: 'of another screen', enabled: true });
      await expectKept({ OLD_NOTE: 'of another screen' }, [{ path: Q, body: 'of another screen', enabled: true }]);
    }, LONG);

    it('cut after R1, then a Start that builds and stores the address of the database: the bot is not mixed, and MY_KEY stays', async () => {
      await unbuilt(withDatabase());
      await saveEnv(OTHERS);
      await cutForm('R1', withDatabase({ vars: { ...withDatabase().vars, LOG_LEVEL: 'trace', MY_KEY: 'of the form' } }));
      await boot();
      expect(await containerManager.startBot(botId)).toMatchObject({ success: true });
      expect(envManager.getEnvVars(botId).DATA_BACKEND_URL).toBeTruthy();
      expect((await row()).adding.mixed).toBe(false);
      await says('held');
      buildBreaks();
      const sent = await turn(() => send(withDatabase()));
      expect(sent.at.values.MY_KEY).toBe('mine');
    }, LONG);

    it('cut after R2b: the address of another database that the Env screen stored stays', async () => {
      await unbuilt(withDatabase());
      await saveEnv({ DATA_BACKEND_URL: EXTERNAL_URL });
      await cutForm('R2b', withDatabase({ vars: { ...withDatabase().vars, DATA_BACKEND_URL: EXTERNAL_URL.replace('://', '://x') }, files: [] }));
      await boot();
      buildBreaks();
      const sent = await turn(() => send(withDatabase({ files: [] })));
      expect(sent.at.values.DATA_BACKEND_URL).toBe(EXTERNAL_URL);
    }, LONG);

    it('no cut, the disk refuses the last save and the one that takes the mark back: MY_KEY stays after another setting was saved', async () => {
      await unbuilt();
      await saveEnv(OTHERS);
      let over = false;
      refuse = (name, bot) => name === 'instances.json' && (over ||= !!bot.chain);
      expect(await send(naming({ MY_KEY: 'of the form' }))).toMatchObject({ status: 500, body: { error: REFUSED() } });
      refuse = null;
      expect(stored().adding.partly, 'the mark stayed on the disk').toBeTruthy();
      await saveEnv({ LATER: 'x' });
      expect(stored().adding).not.toHaveProperty('partly');
      await expectKept({ ...OTHERS, LATER: 'x' });
    }, LONG);

    it('no cut, the values refuse and the settings files can\'t be put back: the bot is mixed, and MY_KEY stays after another setting was saved', async () => {
      await unbuilt();
      await saveEnv(OTHERS);
      let over = false;
      refuse = name => (name === 'storage.json' ? (over = true) : over && name === 'configFiles.json');
      expect(await send(naming({ MY_KEY: 'of the form' }))).toMatchObject({ status: 500, body: { error: PARTLY() } });
      refuse = null;
      await saveEnv({ LATER: 'x' });
      expect((await row()).adding.mixed).toBe(true);
      await expectKept({ ...OTHERS, LATER: 'x' });
    }, LONG);

    /** The file does not read while `act` runs, and then holds its text again. */
    async function unread(file: string, act: () => unknown): Promise<void> {
      const text = fs.readFileSync(file);
      fs.writeFileSync(file, '{');
      await act();
      fs.writeFileSync(file, text);
    }
    const putEnv = (vars: Record<string, string>) => call('put', '/:id/env', botId, { vars });
    const startUnread = (file: () => string) => unread(file(), () => containerManager.removeCutAdds());
    const unsettled: Array<[string, () => string]> = [['instances.json', () => registryFile], ['storage.json', () => envFile()], ['configFiles.json', () => filesFile()]];

    it.each(unsettled)('cut after R1, and %s does not read at the start of the manager: MY_KEY stays after another setting was saved', async (_name, file) => {
      await unbuilt();
      await saveEnv(OTHERS);
      await cutForm('R1', naming({ MY_KEY: 'of the form' }));
      await startUnread(file);
      expect(stored().adding.partly, 'nothing was settled').toBeTruthy();
      await saveEnv({ LATER: 'x' });
      expect(stored().adding).not.toHaveProperty('partly');
      expect((await row()).adding).toMatchObject({ mixed: false, vars: expect.not.arrayContaining(['MY_KEY']) });
      await expectKept({ ...OTHERS, LATER: 'x' });
    }, LONG);

    it('the same, and the config screen writes first: a file that the cut form alone named stays', async () => {
      await unbuilt();
      await cutForm('R1', second({ files: [...second().files, { path: EXTRA, body: 'of the form' }] }));
      await startUnread(() => registryFile);
      await saveFiles(EXTRA_FILE);
      expect(stored().adding).not.toHaveProperty('partly');
      await expectKept({}, [EXTRA_FILE]);
    }, LONG);

    const putFile = (file: Form) => call('put', '/:id/config', botId, { files: [...configFileManager.getConfigFiles(botId), file] });
    /** The list of bots takes no save: each of the writes is refused with the reason, and the disk stays byte for byte. */
    async function expectUnsaved(...writes: Array<() => Promise<Reply>>): Promise<void> {
      const before = disk();
      refuse = name => name === 'instances.json';
      for (const write of writes) {
        const reply = await write();
        expect([reply.status, reply.body.success]).toEqual([500, false]);
        expect(reply.body.error).toContain(`A changed form of bot ${botId} was cut off while it was being saved, and can't confirm how far it got, because the list of bots could not be saved; refusing to change the bot's stored settings or settings files until instances.json can be saved again. Check the free space and the permissions of the manager's data folder first.`);
        expect(disk()).toEqual(before);
      }
      refuse = null;
      expect(stored().adding.partly, 'the mark stayed on the disk').toBeTruthy();
    }
    /** The manager starts while the list of bots takes no save. */
    function startUnsaved(): void {
      refuse = name => name === 'instances.json';
      containerManager.removeCutAdds();
      refuse = null;
      expect(stored().adding.partly, 'the settling is in memory alone').toBeTruthy();
    }

    it('the same, while the disk refuses each save of the list: the file is refused, and stays once it is taken', async () => {
      await unbuilt();
      await cutForm('R1', second({ files: [...second().files, { path: EXTRA, body: 'of the form' }] }));
      await startUnread(() => registryFile);
      await expectUnsaved(() => putFile(EXTRA_FILE), () => putFile(EXTRA_FILE));
      await saveFiles(EXTRA_FILE);
      expect(stored().adding).not.toHaveProperty('partly');
      await expectKept({}, [EXTRA_FILE]);
    }, LONG);

    it('cut after R1, and the list takes no save at the start: a file of the config screen is refused, and stays once it is taken', async () => {
      await unbuilt();
      await cutForm('R1', second({ files: [...second().files, { path: EXTRA, body: 'of the form' }] }));
      startUnsaved();
      await expectUnsaved(() => putFile(EXTRA_FILE), () => putFile(EXTRA_FILE));
      await saveFiles(EXTRA_FILE);
      expect(stored().adding).not.toHaveProperty('partly');
      await expectKept({}, [EXTRA_FILE]);
    }, LONG);

    it('cut after R1, and the list takes no save at the start: a setting of the Env screen is refused, and stays once it is taken', async () => {
      await unbuilt();
      await cutForm('R1', naming({ MY_KEY: 'of the form' }));
      startUnsaved();
      await expectUnsaved(() => putEnv(OTHERS), () => putEnv(OTHERS));
      await saveEnv(OTHERS);
      expect(stored().adding).not.toHaveProperty('partly');
      await expectKept(OTHERS);
    }, LONG);

    it('the same, and a save of several changes, then a removal of a setting, write first: MY_KEY stays', async () => {
      await unbuilt();
      await saveEnv({ ...OTHERS, LATER: 'x' });
      for (const act of [
        async () => { expect(await call('post', '/:id/changes', botId, { settings: { LATER: 'y' } })).toMatchObject({ status: 200, body: { success: true } }); await idle(); },
        async () => { expect(containerManager.removeEnvKeyEverywhere(botId, 'LATER')).toEqual([]); },
      ]) {
        await cutForm('R1', naming({ MY_KEY: 'of the form' }));
        await startUnread(() => registryFile);
        await act();
        expect(stored().adding).not.toHaveProperty('partly');
        expect((await row()).adding.vars).not.toContain('MY_KEY');
      }
      await expectKept(OTHERS);
    }, LONG);

    it('the same, and a Start that stores the address of its database writes first: the bot is not mixed, and MY_KEY stays', async () => {
      await unbuilt(withDatabase());
      await saveEnv(OTHERS);
      await cutForm('R1', withDatabase({ vars: { ...withDatabase().vars, LOG_LEVEL: 'trace', MY_KEY: 'of the form' } }));
      await startUnread(() => registryFile);
      expect(await containerManager.startBot(botId)).toMatchObject({ success: true });
      expect(envManager.getEnvVars(botId).DATA_BACKEND_URL).toBeTruthy();
      expect((await row()).adding.mixed).toBe(false);
      await says('held');
      buildBreaks();
      const sent = await turn(() => send(withDatabase()));
      expect(sent.at.values.MY_KEY).toBe('mine');
    }, LONG);

    it('cut after R3, and the list does not read at the start: what the form had taken away is no name of it, also while nothing was settled', async () => {
      await unbuilt();
      await cutForm('R3', second());
      await startUnread(() => registryFile);
      expect(stored().adding.partly).toBeTruthy();
      const { adding } = await row();
      expect(adding).toMatchObject({ mixed: true, vars: expect.not.arrayContaining(['OLD_NOTE']), files: expect.not.arrayContaining([Q]) });
      await saveEnv({ OLD_NOTE: 'of another screen' });
      await saveFiles({ path: Q, body: 'of another screen', enabled: true });
      await expectKept({ OLD_NOTE: 'of another screen' }, [{ path: Q, body: 'of another screen', enabled: true }]);
    }, LONG);

    it('cut after R1, and the settings files still do not read when another setting is saved: refused, nothing is stored, and it is taken once they read', async () => {
      await unbuilt();
      await saveEnv(OTHERS);
      await cutForm('R1', naming({ MY_KEY: 'of the form' }));
      await unread(filesFile(), async () => {
        containerManager.removeCutAdds();
        const before = disk();
        const reply = await putEnv({ LATER: 'x' });
        expect([reply.status, reply.body.success]).toEqual([500, false]);
        expect(reply.body.error).toContain(`A changed form of bot ${botId} was cut off while it was being saved, and can't confirm how far it got, because configFiles.json cannot be read; refusing to change the bot's stored settings or settings files until it reads again. Repair or replace configFiles.json first.`);
        expect(disk()).toEqual(before);
      });
      await saveEnv({ LATER: 'x' });
      await expectKept({ ...OTHERS, LATER: 'x' });
    }, LONG);

    it('cut after R1, and the list stops reading before a setting is removed: refused before the store is written', async () => {
      await unbuilt();
      await saveEnv({ ...OTHERS, LATER: 'x' });
      await cutForm('R1', naming({ MY_KEY: 'of the form' }));
      await startUnread(() => registryFile);
      await row();
      const env = textOf(envFile());
      await unread(registryFile, () => {
        expect(() => containerManager.removeEnvKeyEverywhere(botId, 'LATER')).toThrow(/^The instance registry \(instances\.json\) cannot be read/);
      });
      expect(textOf(envFile())).toBe(env);
      expect(containerManager.removeEnvKeyEverywhere(botId, 'LATER')).toEqual([]);
      await expectKept(OTHERS);
    }, LONG);

    it('no cut, a write of the form is refused and the list does not read in that turn: MY_KEY stays after another setting was saved', async () => {
      await unbuilt();
      await saveEnv(OTHERS);
      let text: string | null = null;
      refuse = (name) => {
        if (name !== 'storage.json') return undefined;
        text = textOf(registryFile);
        fs.writeFileSync(registryFile, '{');
        return true;
      };
      expect(await send(naming({ MY_KEY: 'of the form' }))).toMatchObject({ status: 500 });
      refuse = null;
      fs.writeFileSync(registryFile, text!);
      expect(stored().adding.partly).toBeTruthy();
      await saveEnv({ LATER: 'x' });
      await expectKept({ ...OTHERS, LATER: 'x' });
    }, LONG);

    /** A bot whose build was cut twice behind the save of its new database, and a form that names MY_KEY cut after R1; nothing is settled at the start. */
    async function unbuiltDatabaseUnsettled(): Promise<string> {
      await cutTwice('in the build', 'in the build', withDatabase());
      const url = envManager.getEnvVars(botId).DATA_BACKEND_URL;
      expect(url).toContain(`@${DB}:`);
      await saveEnv(OTHERS);
      await cutForm('R1', withDatabase({ vars: { ...withDatabase().vars, MY_KEY: 'of the form' } }));
      await startUnread(() => registryFile);
      expect(stored().adding.partly, 'nothing was settled').toBeTruthy();
      expect(envManager.getEnvVars(botId)).toMatchObject({ ...OTHERS, DATA_BACKEND_URL: url });
      return url;
    }
    async function expectMyKeyKept(): Promise<void> {
      expect((await row()).adding).toMatchObject({ mixed: false, vars: expect.not.arrayContaining(['MY_KEY']) });
      buildBreaks();
      const sent = await turn(() => send(withDatabase()));
      expect(sent.at.values.MY_KEY).toBe('mine');
    }

    it('cut after R1, then a Build that fails and takes back the address of a database that an earlier process made: the cut form is settled first, and MY_KEY stays', async () => {
      await unbuiltDatabaseUnsettled();
      buildBreaks();
      expect(await containerManager.buildBot(botId)).toMatchObject({ success: false });
      expect(envManager.getEnvVars(botId)).not.toHaveProperty('DATA_BACKEND_URL');
      expect(stored()).not.toHaveProperty('fleetDb');
      expect(stored().adding).not.toHaveProperty('partly');
      await expectMyKeyKept();
    }, LONG);

    it('the same, and the list takes no save in that Build: the address is not taken back, which is told, and MY_KEY stays', async () => {
      const url = await unbuiltDatabaseUnsettled();
      const env = textOf(envFile());
      fake.buildFail = () => { refuse = name => name === 'instances.json'; return 'the build broke'; };
      expect(await containerManager.buildBot(botId)).toMatchObject({ success: false });
      refuse = null;
      expect(textOf(envFile())).toBe(env);
      expect(envManager.getEnvVars(botId).DATA_BACKEND_URL).toBe(url);
      expect(stored()).toHaveProperty('fleetDb');
      expect(stored().adding.partly, 'the settling is in memory alone').toBeTruthy();
      expect(printed.join('\n')).toContain(`the database URL and record it had saved could not all be taken back (A changed form of bot ${botId} was cut off while it was being saved, and can't confirm how far it got, because the list of bots could not be saved`);
      await expectMyKeyKept();
    }, LONG);

    /** Each write that reaches a store, past the look at the head of its caller. `undo`: the call that puts the store back, made before the cut. */
    const headless = (write: () => void) => () => {
      vi.spyOn(storeFile.botStores, 'beforeWrite').mockImplementationOnce(() => {});
      write();
    };
    let undo = () => {};
    const doors: Array<[string, () => void, () => void]> = [
      ['the values', () => {}, headless(() => envManager.setEnvVars(botId, OTHERS))],
      ['some values as they were', () => {}, () => envManager.restoreStoredKeys(botId, { keys: ['LOG_LEVEL'], vars: { LOG_LEVEL: 'before' }, encrypted: {}, secret: [] })],
      ['the settings files', () => {}, headless(() => configFileManager.setConfigFiles(botId, [EXTRA_FILE]))],
      ['the values put back', () => { undo = envManager.changeEnvVars(botId, OTHERS, []); }, () => undo()],
      ['the settings files put back', () => { undo = configFileManager.snapshotConfigFiles(botId); configFileManager.setConfigFiles(botId, [EXTRA_FILE]); }, () => undo()],
    ];
    it.each(doors)('a write of %s while a cut form is not settled and the list takes no save: refused at the store, byte for byte as before, and taken once the list is', async (_what, before, write) => {
      await unbuilt();
      before();
      await cutForm('R1', naming({ NEW_KEY: 'of the form' }));
      startUnsaved();
      const was = disk();
      refuse = name => name === 'instances.json';
      expect(write).toThrow(`A changed form of bot ${botId} was cut off while it was being saved, and can't confirm how far it got, because the list of bots could not be saved; refusing to change`);
      expect(disk()).toEqual(was);
      refuse = null;
      write();
      expect(stored().adding).not.toHaveProperty('partly');
      const now = disk();
      expect([now.env, now.files]).not.toEqual([was.env, was.files]);
    }, LONG);

    it.each(doors)('a write of %s of a bot without a cut form, while the list takes no save: taken', async (_what, before, write) => {
      await unbuilt();
      before();
      const was = disk();
      refuse = name => name === 'instances.json';
      write();
      const now = disk();
      expect([now.env, now.files]).not.toEqual([was.env, was.files]);
      expect(now.registry).toBe(was.registry);
    }, LONG);
  });

  const bare = (over: Form) => first({ files: [], ...over });
  const bareNext = () => bare({ vars: drop({ ...first().vars, DISCORD_TOKEN: TOKEN_2 }, 'OLD_NOTE') });
  it('a bot that never had a settings file, and a form that brings none: after the first save the mark stands and the bot is not mixed', async () => {
    await unbuilt(bare({}));
    await cutForm('R1', bareNext());
    expect(fs.existsSync(filesFile())).toBe(false);
    expect(stored().adding.partly).toBeTruthy();
    await boot();
    expect((await row()).adding.mixed).toBe(false);
    await turn(() => tryAgain());
  }, LONG);

  it('the same bot, cut after the values: it is mixed, as any other', async () => {
    await unbuilt(bare({}));
    await cutForm('R3', bareNext());
    expect(fs.existsSync(filesFile())).toBe(false);
    await boot();
    expect(envManager.getEnvVars(botId)).toEqual(bareNext().vars);
    expect((await row()).adding.mixed).toBe(true);
    await refused(() => tryAgain(), MIXED);
  }, LONG);

  it('a cut after the save of Try again: its chain goes on, with the mark of the request', async () => {
    await notStarted();
    let over = false;
    afterWrite = (name, bot) => { if (!over && name === 'instances.json' && bot.chain) { over = true; cut.takeCut(); } };
    const reply = await tryAgain({ request: 'again-0002' });
    expect([reply.status, reply.body]).toMatchObject([200, { success: true, id: botId, again: true }]);
    await idle();
    putBack();
    expect(stored().chain).toEqual(chainOf(reply, 'start', { commit: commits.from, request: 'again-0002' }));
    expectDocker(await boot(), [], 1);
    expect(stored().lastWork).toMatchObject({ id: reply.body.opId, request: 'again-0002' });
    await endsOnline(reply.body.opId);
  }, LONG);
});

// ─── What is told later ───

describe('M10-16C 55 and 59: a mixed bot that is started', () => {
  const started = () => h.pushed.filter(p => /^bot:(started|restarted)$/.test(p.type)).at(-1)?.data;
  /** The work ended online with the warning in its outcome, and the add is not done. */
  async function expectWarned(kind: string): Promise<void> {
    await idle();
    expect(stored().lastWork).toMatchObject({ kind, text: expect.stringContaining(WARNING) });
    if (waits()) await says('online');
    expect(stored().lastWork).toMatchObject({ kind, outcome: 'good', text: expect.stringContaining(WARNING) });
    expect(stored().adding?.mixed, 'the add of a mixed bot is not done').toBe(true);
    expect((await row()).adding.mixed).toBe(true);
    await refused(() => tryAgain(), MIXED);
  }

  it('55: a Start: the warning is in the outcome and in the route\'s answer, the add is not done, Try again is refused, and the form is taken', async () => {
    await notStarted();
    mix();
    expect(await call('post', '/:id/start', botId)).toMatchObject({ status: 200 });
    await expectWarned('start');
    expect(started()?.warning).toContain(WARNING.replace(/\.$/, ''));
    const sent = await turn(() => send(first()));
    for (const gone of ['partly', 'mixed']) expect(sent.at.record.adding).not.toHaveProperty(gone);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  const FENCE = 'READ-ONLY, in the words of the case';
  it('a Start out of Off while a write fence stands on its database: the fence and the warning are told once each', async () => {
    await held(withDatabase());
    mix();
    expect(await maintenance.runMaintenanceOrder(botId, 'off', '')).toMatchObject({ settled: true });
    h.fence = `the database is ${FENCE}`;
    expect(await call('post', '/:id/start', botId)).toMatchObject({ status: 200 });
    await idle();
    const { text } = stored().lastWork;
    expect([text.split(FENCE).length - 1, text.split(WARNING.replace(/\.$/, '')).length - 1], text).toEqual([1, 1]);
  }, LONG);

  it('a Start that ends Maintenance while the app runs: nothing is started, and the warning is told', async () => {
    await held(withDatabase());
    mix();
    expect(await maintenance.runMaintenanceOrder(botId, 'maintenance', 'Back soon')).toMatchObject({ settled: true });
    const from = fake.calls.length;
    expect(await call('post', '/:id/start', botId)).toMatchObject({ status: 200 });
    await idle();
    expect(upsOfApp(from)).toEqual([]);
    expect(stored().lastWork).toMatchObject({ kind: 'start', text: expect.stringContaining(WARNING) });
    expect(stored().adding.mixed).toBe(true);
  }, LONG);

  /** The bot says that it is online, and the disk refuses the good end, which did not end the add. */
  async function goodEndRefused(): Promise<void> {
    refuse = (name, bot) => name === 'instances.json' && bot?.lastWork?.outcome === 'good';
    await says('online');
    refuse = null;
    expect((await row()).lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
    expect(stored()).toHaveProperty('adding');
  }
  /** The work of `sent` ends with a bot that is not online: the add is not done, and Try again goes on. */
  async function expectStillOpen(sent: Turn): Promise<void> {
    await idle();
    expect(stored().lastWork).toMatchObject({ id: sent.reply.body.opId, outcome: 'unsure', waits: true });
    expect(stored(), 'while the bot is waited for').toHaveProperty('adding');
    await says('held');
    expect(stored()).toHaveProperty('adding');
    await turn(() => tryAgain());
  }

  it('a good end of a Start of a mixed bot is held in memory, then the form is sent again and the bot is not online: the add is not done', async () => {
    await notStarted();
    mix();
    expect(await containerManager.startBot(botId)).toMatchObject({ success: true });
    await goodEndRefused();
    await expectStillOpen(await turn(() => send(first())));
  }, LONG);

  it('the same for a Start that left something out, then Try again', async () => {
    await notStarted();
    buildBreaks();
    await turn(() => send(second()));
    await idle();
    works();
    expect(await containerManager.startBot(botId)).toMatchObject({ success: true, notApplied: expect.any(Array) });
    await goodEndRefused();
    await expectStillOpen(await turn(() => tryAgain()));
  }, LONG);

  it('the same good end, and a person marks it as seen after the form was sent again: the add is not done', async () => {
    await notStarted();
    mix();
    expect(await containerManager.startBot(botId)).toMatchObject({ success: true });
    await goodEndRefused();
    const old = (await row()).lastWork.id;
    await turn(() => send(first()));
    let marked: boolean | null = null;
    // Once the start has cleared "Not applied", nothing of the record of now speaks against that end.
    afterWrite = (name, bot) => {
      if (name !== 'instances.json' || !bot.chain || bot.pendingApply) return;
      afterWrite = null;
      marked = containerManager.markWorkSeen(botId, old);
    };
    await idle();
    expect(marked).toBe(true);
    expect(stored()).toHaveProperty('adding');
  }, LONG);

  it('a Restart: the same', async () => {
    await held();
    mix();
    expect(await call('post', '/:id/restart', botId)).toMatchObject({ status: 200 });
    await expectWarned('restart');
  }, LONG);

  it('59: an Update that builds and ends online: the same', async () => {
    await held();
    mix();
    moveOrigin(commits.to);
    const talks = setInterval(() => recordReport(botId, 'online'), 5);
    try {
      expect(await containerManager.pullAndRebuild(botId)).toMatchObject({ success: true });
      await vi.waitFor(() => expect(waits()).toBe(false), { timeout: 10_000, interval: 5 });
    } finally {
      clearInterval(talks);
    }
    expect(stored().lastBuiltCommit).toBe(commits.to);
    await expectWarned('update');
  }, LONG);

  it('59: a save of a setting that ends online: the same', async () => {
    await held();
    mix();
    expect(await call('post', '/:id/changes', botId, { settings: { LOG_LEVEL: 'silly' } })).toMatchObject({ status: 200, body: { success: true } });
    await expectWarned('changes');
  }, LONG);

  it('a mark whose stamp is that of the stores means nothing: a Start has no warning, and the add is done', async () => {
    await notStarted();
    await cutForm('R1', second());
    expect(stored().adding.partly).toBeTruthy();
    await boot();
    expect(stored().adding).not.toHaveProperty('partly');
    expect(await containerManager.startBot(botId)).toMatchObject({ success: true });
    await says('online');
    expect(stored().lastWork.text).not.toContain("Can't confirm that all");
    expect(stored()).not.toHaveProperty('adding');
  }, LONG);

  it('a mixed bot whose settings files do not read any more stays mixed', async () => {
    await notStarted();
    mix();
    fs.writeFileSync(filesFile(), '{');
    expect((await row()).adding.mixed).toBe(true);
    await refused(() => tryAgain(), MIXED);
  }, LONG);

  it.each(['docker', 'casaos'] as const)('55, %s: a form that took a setting away and changed a plain one, its build failing, then a Start: the one is nowhere, the other is in the container, and the add is done', async (mode) => {
    h.mode = mode;
    await notStarted();
    buildBreaks();
    await turn(() => send(first({ vars: { ...drop(first().vars, 'OLD_NOTE'), LOG_LEVEL: 'trace' } })));
    await idle();
    works();
    expect(stored().lastWork).toMatchObject({ kind: 'add', outcome: 'bad' });
    expect(await containerManager.startBot(botId)).toMatchObject({ success: true });
    await says('online');
    for (const file of mode === 'casaos' ? [ownCompose(), casaosCompose()] : [ownCompose()]) expect(textOf(file)).not.toContain('OLD_NOTE');
    expect(environment()).not.toHaveProperty('OLD_NOTE');
    expect(environment().LOG_LEVEL).toBe('trace');
    expect(stored()).not.toHaveProperty('adding');
  }, LONG);

  it('55: the same with another set of mounted files: the Start names them as not applied, the add is not done, and Try again builds', async () => {
    await notStarted();
    buildBreaks();
    await turn(() => send(second()));
    await idle();
    works();
    expect(await containerManager.startBot(botId)).toMatchObject({ success: true, notApplied: expect.arrayContaining([expect.stringContaining(R)]) });
    await says('online');
    expect(stored()).toHaveProperty('adding');
    const sent = await turn(() => tryAgain());
    expectTried(sent, 'build');
    await idle();
    expect(mounts()).toContain(R);
    await endsOnline(sent.reply.body.opId);
  }, LONG);

  describe('openChainIf with a change of the record', () => {
    const open = containerManager.openChainIf as (id: string, rec: any, also?: (inst: any) => void) => string | null;
    const chain = (id = 'c0ffee00-0000-4000-8000-000000000001') => ({ id, kind: 'add', step: 'build', startedAt: '2027-01-01T00:00:00.000Z', before: { state: 'running', ran: false } });
    const also = (inst: any) => { inst.adding = { vars: ['BY_ALSO'], files: [], source: 'src1' }; };
    const saves = () => { let count = 0; afterWrite = (name) => { if (name === 'instances.json') count++; }; return () => { afterWrite = null; return count; }; };

    it('one save has both', async () => {
      await unbuilt();
      const ended = saves();
      expect(open(botId, chain(), also)).toBeNull();
      expect(ended()).toBe(1);
      expect(stored()).toMatchObject({ chain: chain(), adding: { vars: ['BY_ALSO'] } });
    }, LONG);

    it('a chain whose end is held in memory: one save has that end, the new chain and the change, which comes after the line that ends the add', async () => {
      refuse = (name, bot) => name === 'instances.json' && !!bot?.lastWork;
      await add(first({ sourceId: 'plain', repositories: [] }));
      await idle();
      refuse = null;
      expect(stored()).not.toHaveProperty('lastWork');
      const ended = saves();
      expect(open(botId, chain(), also)).toBeNull();
      expect(ended()).toBe(1);
      expect(stored()).toMatchObject({ lastWork: { kind: 'add', outcome: 'good' }, chain: chain(), adding: { vars: ['BY_ALSO'] } });
    }, LONG);

    it('a refused save changes nothing', async () => {
      await unbuilt();
      const before = textOf(registryFile);
      refuse = name => name === 'instances.json';
      expect(() => open(botId, chain(), also)).toThrow(NO_ROOM);
      refuse = null;
      expect(textOf(registryFile)).toBe(before);
    }, LONG);

    it('an open chain is left as it is, and so is the record', async () => {
      await chainWaits('in the build');
      const before = textOf(registryFile);
      expect(open(botId, chain(), also)).toBe(OPEN);
      expect(textOf(registryFile)).toBe(before);
    }, LONG);
  });

  it('a failed add whose end the disk refused: the changed form is stored in one save with that end', async () => {
    buildBreaks();
    refuse = (name, bot) => name === 'instances.json' && !!bot?.lastWork;
    await add();
    await idle();
    refuse = null;
    expect(stored()).toMatchObject({ chain: { step: 'build' } });
    const ended = stored().chain.id;
    const sent = await turn(() => send(second()));
    expect(sent.at.record.lastWork).toMatchObject({ kind: 'add', outcome: 'bad', id: ended });
    expect(sent.at.record.chain).toEqual(chainOf(sent.reply, 'build'));
    expect(sorted(sent.at.record.adding)).toEqual(sorted({ vars: Object.keys(second().vars), files: [P, R], source: 'src1' }));
    expect(sent.at.values).toEqual(second().vars);
  }, LONG);
});

describe('M10-16C 47 and 48: a bot that runs while the changed form is built', () => {
  it('47: the build fails: the container is the same and runs, and it is told', async () => {
    await held();
    const was = structuredClone(fake.containers);
    buildBreaks();
    const from = fake.calls.length;
    const { reply } = await turn(() => send(second()));
    await idle();
    expect(upsOfApp(from)).toEqual([]);
    expect(fake.containers).toEqual(was);
    expect(steps()).toBe('fetch:done build:failed start:not-reached');
    expect(stored().lastWork).toMatchObject({ id: reply.body.opId, kind: 'add', outcome: 'bad', text: 'B1 was added, but it could not be built: Docker build failed with exit code 1: the build broke. It still runs as it was started before.' });
    expect(stored()).toHaveProperty('adding');
  }, LONG);

  it('48: sent during the wait for "online": the wait ends with its text, and the new outcome is that of the later work', async () => {
    await waiting();
    const old = stored().lastWork.id;
    const ended: any[] = [];
    beforeWrite = (name, bot) => { if (name === 'instances.json' && bot.lastWork?.id === old && !bot.lastWork.waits) ended.push(bot.lastWork); };
    const { reply } = await turn(() => send(second()));
    await idle();
    expect(ended[0]).toMatchObject({ outcome: 'unsure', text: `${DONE} Can't confirm that it is online: its adding began before it said so.` });
    await endsOnline(reply.body.opId);
  }, LONG);

  it('the secrets, the file text and the token of the form before, which the running app and the compose file still hold: in no line, outcome, file of the work, push or answer, as those of the new form', async () => {
    const OLD_PASSWORD = 'Rd7Pw8Vq5ZtCm2';
    await held(first({ vars: { ...first().vars, CACHE_PASSWORD: OLD_PASSWORD } }));
    printed = [];
    h.pushed.length = 0;
    const secrets = [TOKEN, OLD_PASSWORD, OLD_LINE, REPO_TOKEN, TOKEN_2, NEW_LINE, REPO_TOKEN_2];
    const said = secrets.map((secret, i) => `#9 0.${i} step ${i} has ${secret}`).join('\n');
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'build' ? { code: 1, out: said, err: said } : undefined);
    const { reply } = await turn(() => send(second()));
    await idle();
    works();
    const folder = path.join(logDir, botId);
    const work = fs.readdirSync(folder).map(name => fs.readFileSync(path.join(folder, name), 'utf-8')).join('\n');
    expect(work).toContain('step 0 has ***');
    const shown = { work, record: textOf(registryFile)!, list: JSON.stringify(await row()), lines: JSON.stringify(containerManager.getBotLogCollector(botId).getLogs()), pushed: JSON.stringify(h.pushed), console: printed.join('\n'), answer: JSON.stringify(reply) };
    for (const [where, text] of Object.entries(shown)) expect([where, secrets.filter(secret => text.includes(secret))]).toEqual([where, []]);
  }, LONG);
});

// ─── The rulings ───

describe('M10-16C, computer 1\'s rulings on what a form takes away', () => {
  const URL = 'DATA_BACKEND_URL';
  const external = { DATA_BACKEND: 'postgres', [URL]: EXTERNAL_URL, FLEET_SHARD_CAPACITY: '3', LOG_LEVEL: 'debug', DISCORD_TOKEN: TOKEN };

  it('1: rows that the form hides with its new values keep what is stored, a secret and a plain one, and stay names of the form; once the rows show again, a form without them removes both', async () => {
    await unbuilt(first({ vars: external }));
    const was = envStore().encrypted[URL];
    buildBreaks();
    const one = await turn(() => send(first()));
    expect(JSON.parse(one.at.envText!).encrypted[URL]).toBe(was);
    expect(one.at.values).toEqual({ ...first().vars, [URL]: EXTERNAL_URL, FLEET_SHARD_CAPACITY: '3' });
    expect([...one.at.record.adding.vars].sort()).toEqual([...Object.keys(first().vars), URL, 'FLEET_SHARD_CAPACITY'].sort());
    await idle();
    const two = await turn(() => send(first({ vars: { ...first().vars, DATA_BACKEND: 'postgres' } })));
    expect(two.at.values).toEqual({ ...first().vars, DATA_BACKEND: 'postgres' });
    expect([...two.at.record.adding.vars].sort()).toEqual(Object.keys(first().vars).sort());
  }, LONG);

  it('2: another screen set where the data is kept, and the form does not name it: that choice stays, and no database is made', async () => {
    await unbuilt(withDatabase());
    await saveEnv({ DATA_BACKEND: 'file' });
    const sent = await turn(() => send(withDatabase()));
    expect(sent.at.values).toEqual({ ...withDatabase().vars, DATA_BACKEND: 'file' });
    expect(sent.at.record.envVars.DATA_BACKEND).toBe('file');
    expect(sent.at.record.adding.vars).not.toContain('DATA_BACKEND');
    await idle();
    expect(stored()).not.toHaveProperty('fleetDb');
    expect(fake.containers[DB]).toBeUndefined();
  }, LONG);

  it('2: the form before had named it and this one does not: the manager\'s own value is set, and it is no name of the form', async () => {
    await unbuilt(first());
    buildBreaks();
    const sent = await turn(() => send(first({ vars: drop(first().vars, 'DATA_BACKEND') })));
    expect(sent.at.values.DATA_BACKEND).toBe('postgres');
    expect(sent.at.record.envVars.DATA_BACKEND).toBe('postgres');
    expect(sent.at.record.adding.vars).not.toContain('DATA_BACKEND');
  }, LONG);

  const OUTSIDE = `The settings file ${EXTRA} was stored outside this form. Change it in the settings of B1. ${NOTHING}`;
  it('3: a file at a path that the config screen stored with another text: refused, and nothing is stored', async () => {
    await unbuilt();
    await saveFiles({ path: EXTRA, body: 'of another screen' });
    await refused(() => send(second({ files: [...second().files, { path: EXTRA, body: 'of the form' }] })), OUTSIDE);
  }, LONG);

  it('3: the stored text at that path does not decrypt: refused too', async () => {
    await unbuilt();
    await saveFiles({ path: EXTRA, body: 'of another screen' });
    breakFile(EXTRA);
    await refused(() => send(second({ files: [...second().files, { path: EXTRA, body: 'of the form' }] })), OUTSIDE);
  }, LONG);

  it('3: the same text at that path: taken, and the path is one of the form from then on', async () => {
    await unbuilt();
    await saveFiles({ path: EXTRA, body: 'the same' });
    const sent = await turn(() => send(second({ files: [...second().files, { path: EXTRA, body: 'the same' }] })));
    expect(sent.at.files).toContainEqual({ path: EXTRA, body: 'the same', enabled: true });
    expect([...sent.at.record.adding.files].sort()).toEqual([EXTRA, P, R].sort());
  }, LONG);

  it('3: a file and a setting that the form holds and that changed elsewhere since: the form replaces both', async () => {
    await unbuilt();
    await saveFiles({ path: P, body: 'changed elsewhere' });
    await saveEnv({ LOG_LEVEL: 'silly', DISCORD_TOKEN: 'typed-elsewhere-44' });
    const sent = await turn(() => send(second()));
    expectStored(sent, SECOND_IS);
  }, LONG);

  it('8: a name of another screen that the person took off stays, since no field says so, and a field `removed` is unknown', async () => {
    await unbuilt();
    await saveEnv({ MY_KEY: 'mine' });
    await refused(() => send(first({ removed: ['MY_KEY'] })), `The form could not be read: the manager does not know its field removed. ${NOTHING}`, 400);
    const sent = await turn(() => send(first()));
    expect(sent.at.values.MY_KEY).toBe('mine');
  }, LONG);

  it('a setting of another screen that the form sends in `vars` becomes one of the form: a later form without it removes it', async () => {
    await unbuilt();
    await saveEnv({ MY_KEY: 'mine' });
    buildBreaks();
    const one = await turn(() => send(first({ vars: { ...first().vars, MY_KEY: 'mine' } })));
    expect(one.at.envText).toBe(one.before.envText);
    expect(one.at.record.adding.vars).toContain('MY_KEY');
    await idle();
    const two = await turn(() => send(first()));
    expect(two.at.values).toEqual(first().vars);
  }, LONG);

  it.each<[string, () => Form]>([['from git', first], ['from an image', ofImage]])('9: a blank source stands for the bot\'s own, %s', async (_what, of) => {
    await unbuiltOrUnstarted(of());
    const sent = await turn(() => send({ ...of(), sourceId: '' }));
    expect(sent.at.record.adding).toEqual(sent.before.record.adding);
    expect([sent.at.record.sourceId, sent.at.record.sourceUrl]).toEqual([sent.before.record.sourceId, sent.before.record.sourceUrl]);
  }, LONG);
  /** An image needs no build of its own, so its add fails at the start. */
  const unbuiltOrUnstarted = (given: Form) => (given.sourceId === 'image1' ? startFailed(given) : unbuilt(given));

  it('9: another source is refused, and nothing is stored', async () => {
    await unbuilt();
    await refused(() => send(second({ sourceId: 'src2' })), ANOTHER_SOURCE);
  }, LONG);

  it('9: the source was changed on its own screen: a window that names the first one is refused, a blank one fits, and the record of the form names the source of now', async () => {
    await unbuilt();
    expect(await call('put', '/:id/source', botId, { sourceId: 'src2' })).toMatchObject({ status: 200 });
    await refused(() => send(second()), ANOTHER_SOURCE);
    buildBreaks();
    const sent = await turn(() => send(second({ sourceId: '' })));
    expectStored(sent, { ...SECOND_IS, adding: { ...SECOND_IS.adding, source: 'src2' } });
  }, LONG);

  it('10: no `repositories`: the ones that wait stay with their tokens; an empty list removes them', async () => {
    await unbuilt();
    buildBreaks();
    const one = await turn(() => send(without(second(), 'repositories')));
    expect(one.at.record.firstRepos).toEqual(one.before.record.firstRepos);
    expect(one.at.record.firstRepos).toMatchObject([{ ...REPO, token: REPO_TOKEN }]);
    await idle();
    const two = await turn(() => send(second({ repositories: [] })));
    expect(two.at.record.firstRepos ?? []).toEqual([]);
  }, LONG);

  it('10: no `files`: the files of the form go, and one of another screen stays', async () => {
    await unbuilt();
    await saveFiles({ path: EXTRA, body: 'of another screen' });
    const sent = await turn(() => send(without(first(), 'files')));
    expect(sent.at.files).toEqual([{ path: EXTRA, body: 'of another screen', enabled: true }]);
    expect(sent.at.record.adding.files).toEqual([]);
  }, LONG);
});
