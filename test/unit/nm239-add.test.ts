import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM239, point 3 of "Tests first": the names in `secrets` of the form that adds a bot (row 4), its refusals, and a refused
// write of the values (S3) and of the record (S4), called through addBot. The real stores, containerManager, maintenance
// and source manager run over nm72-fake.ts with a real git clone.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm239-add-'));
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
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import * as envManager from '../../src/env/manager';
import { forgetReport } from '../../src/instance/botReport';
import { MAINTENANCE_TIMING, resetMaintenanceState } from '../../src/instance/maintenance';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { m, resetMigrate, SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { makeOrigin, writeBot } = bench;

const LONG = 90_000;
const NAME = 'Community Bot';
const PROJECT = 'communitybot';
const IMAGE = 'example/bot:1';
const FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1a01';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENCRYPTED = /^v2:/;
const NO_ROOM = 'ENOSPC: no space left on device, rename';
const TOKEN = 'MTk4Nz.Qv7Lw2.XrT9pZbK4mN8';
const FILE_LINE = 'webhook = Fh7Qx2Lm9Vb4Kt8Zr';
const REPO_TOKEN = 'ghp_Rk5Wn8Yc2Tj6Hd3Bf9Lq';
const P = '/app/settings.conf';
const FILE = { path: P, body: `colour = red\n${FILE_LINE}\n`, readOnly: true, enabled: true };
const REPO = { name: 'Extras', url: 'https://github.com/x/extras', branch: 'main', githubToken: REPO_TOKEN };

type Form = { form: string; sourceId: string; name: string; vars: Record<string, string>; files?: any[]; repositories?: any[]; secrets?: string[] };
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
const envFile = (id: string) => path.join(botsDir, id, 'env', 'storage.json');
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
const records = (id: string) => h.landed.filter(l => isRegistry(l.path)).map(l => JSON.parse(l.text).instances[id]).filter(Boolean);
type Store = 'the mark' | 'the settings files' | 'the values' | 'the record';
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

// ─── What the manager shows ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'post' | 'delete', route: string, params: Record<string, string> = {}, body: unknown = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params, query: {}, body }, res);
  return { status: res.statusCode, body: res.body };
}
const row = async (id: string) => (await call('get', '/')).body.bots.find((b: any) => b.id === id);
/** What the manager's own log said since the case began. */
let said: string[] = [];

// ─── Docker ───

const buildBreaks = (line = 'the build broke') => { fake.buildFail = () => line; };
const works = () => { Object.assign(fake, { buildFail: null, upFail: null, onUp: null, onBuild: null, extra: null, silent: [] }); };
const builds = () => fake.calls.filter(c => c.startsWith('build '));

/** The sources: src1 is the modular bot, whose clone is a real one; img1 is a ready image. */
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

/** Its name says nothing, and the manager hides the other one by its name today. */
const KEY = 'ENCRYPTION_KEY';
const BY_NAME = 'SIGNING_SECRET';
const VALUE = 'x9Fq4Tn7Wb2Zk6Rm3Hc8Vd5J';
const FORMS: Array<[string, (over?: Partial<Form>) => Form]> = [['a git source', whole], ['an image', ofImage]];
/** A form with this secret; the chosen one stands in its list too. */
const withSecret = (form: (over?: Partial<Form>) => Form, key: string): Form => form({ vars: { ...form().vars, [key]: VALUE }, ...(key === KEY ? { secrets: [KEY] } : {}) });
const CASES = FORMS.flatMap(([kind, form]) => [BY_NAME, KEY].map(key => [kind, key, form] as const));
const env = (id: string) => JSON.parse(textOf(envFile(id))!);
const listOf = (key: string) => (key === KEY ? [KEY] : undefined);
/** Everything that the manager wrote but the files that a container is made from. */
const written = (id: string) => ({
  registry: h.landed.filter(l => isRegistry(l.path)).map(l => l.text).join('\n'), notes: h.landed.filter(l => l.path === noteFile).map(l => l.text).join('\n'),
  values: textOf(envFile(id)) ?? '', works: Object.values(tree(logDir)).join('\n'),
});
async function expectHidden(id: string, answer: unknown): Promise<void> {
  const places: Record<string, string> = {
    ...written(id), answer: JSON.stringify(answer), pushes: JSON.stringify(h.pushed), console: said.join('\n'), lines: JSON.stringify(containerManager.getBotLogCollector(id).getLogs()),
    list: JSON.stringify(await row(id)), form: JSON.stringify((await call('get', '/:id/env', { id })).body),
  };
  expect(Object.keys(places).filter(place => places[place].includes(VALUE))).toEqual([]);
}
const container = () => JSON.parse(Object.values(fake.containers).find(c => c.project === PROJECT && c.service !== 'postgres')!.def).environment as Record<string, string>;

describe('NM239 row 4. what the add of a form with a chosen secret stores', () => {
  it.each(CASES)('%s, %s: one write has the value encrypted with the choice, no write of the registry has the value, and the bot gets it', async (_kind, key, form) => {
    const answer = await added(withSecret(form, key));
    const { id } = answer;
    await idle(id);
    const writes = h.landed.filter(l => l.path === envFile(id)).map(l => JSON.parse(l.text));
    expect(writes).toHaveLength(1);
    const { DISCORD_TOKEN: _token, ...plain } = form().vars;
    expect(writes[0]).toEqual({ vars: plain, encrypted: { DISCORD_TOKEN: expect.stringMatching(ENCRYPTED), [key]: expect.stringMatching(ENCRYPTED) }, ...(key === KEY ? { secret: [KEY] } : {}) });
    expect(envManager.getEnvVars(id)[key]).toBe(VALUE);
    for (const record of records(id)) expect(record.envVars).toEqual(plain);
    expect(records(id)[0].adding).toEqual({ vars: [...Object.keys(form().vars), key], files: [P], source: form().sourceId });
    expect(container()).toMatchObject({ [key]: VALUE, LOG_LEVEL: 'info' });
    expect((await call('get', '/:id/env', { id })).body.vars.find((v: any) => v.key === key)).toMatchObject({ sensitive: true, value: '', isSet: true });
    await expectHidden(id, answer);
  }, LONG);

  it.each(CASES)('%s, %s: a build that prints the value and fails: *** stands in its lines, and in the outcome where that has the error', async (_kind, key, form) => {
    fake.extra = (cmd, args) => (cmd === 'docker' && (args[0] === 'build' || args[0] === 'pull') ? { code: 1, out: '', err: `it broke at ${VALUE}` } : undefined);
    const answer = await added(withSecret(form, key));
    await idle(answer.id);
    expect(containerManager.getBotLogCollector(answer.id).getLogs().some(l => l.message.includes('it broke at ***'))).toBe(true);
    // The error of a pull has docker's exit code alone.
    expect(stored(answer.id).lastWork).toMatchObject({ outcome: 'bad', text: expect.stringContaining(form === whole ? 'it broke at ***' : 'Docker pull failed with exit code 1') });
    await expectHidden(answer.id, answer);
  }, LONG);

  it('a name that is a secret by itself is taken and not listed, and a name that stands twice is listed once', async () => {
    buildBreaks();
    const { id } = await ran(whole({ vars: { ...whole().vars, [KEY]: VALUE }, secrets: ['DISCORD_TOKEN', KEY, KEY] }));
    expect(env(id).secret).toEqual([KEY]);
  }, LONG);

  it.each<[string, Partial<Form>]>([['without a list', {}], ['with an empty one', { secrets: [] }], ['with a secret by its name alone', { secrets: ['DISCORD_TOKEN'] }]])('a form %s: the env store has no such field', async (_what, over) => {
    buildBreaks();
    const { id } = await ran(whole(over));
    expect(Object.keys(env(id))).toEqual(['vars', 'encrypted']);
    expect(stored(id).envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'info' });
  }, LONG);

  it('a chosen setting with an empty value is stored as a secret', async () => {
    buildBreaks();
    const { id } = await ran(whole({ vars: { ...whole().vars, [KEY]: '' }, secrets: [KEY] }));
    expect(env(id)).toMatchObject({ encrypted: { [KEY]: expect.stringMatching(ENCRYPTED) }, secret: [KEY] });
    expect(records(id)[0].envVars).not.toHaveProperty(KEY);
  }, LONG);

  it('what the manager reads from the record is decided by the source: a bot from an image keeps WEBUI_PORT as a secret', async () => {
    buildBreaks();
    const { id } = await ran(ofImage({ vars: { WEBUI_PORT: '9090' }, secrets: ['WEBUI_PORT'] }));
    expect(env(id)).toEqual({ vars: {}, encrypted: { WEBUI_PORT: expect.stringMatching(ENCRYPTED) }, secret: ['WEBUI_PORT'] });
  }, LONG);

  it.each(['docker', 'casaos'] as const)('row 22: the build of a bot from an image writes the chosen name into its compose file, without a start (%s mode)', async (mode) => {
    h.mode = mode;
    const { id } = await containerManager.createDockerImageInstance({ displayName: NAME, imageRef: IMAGE, envVars: { LOG_LEVEL: 'info', [KEY]: VALUE }, secrets: [KEY] });
    expect(await containerManager.buildBot(id)).toMatchObject({ success: true });
    expect(fake.calls.filter(c => /^compose .*\bup\b/.test(c))).toEqual([]);
    const file = mode === 'casaos' ? path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', PROJECT, 'docker-compose.yml') : path.join(botsDir, id, 'docker-compose.yml');
    const compose = YAML.parse(textOf(file)!);
    expect(compose['x-dbm-secrets']).toEqual([KEY]);
    const services = Object.values<any>(compose.services).filter(s => s.image === IMAGE);
    expect(services.map(s => s.environment)).toEqual([expect.objectContaining({ [KEY]: VALUE, LOG_LEVEL: 'info' })]);
  }, LONG);

  it.each(['secrets', 'secret', 'chosen'])('POST /api/bots takes no list of names: a field %s of its body chooses nothing', async (field) => {
    for (const body of [{ sourceId: 'src1', displayName: NAME }, { sourceType: 'docker-image', imageRef: IMAGE, displayName: NAME }]) {
      const { body: { bot } } = await call('post', '/', {}, { ...body, envVars: { DATA_BACKEND: 'file', COLOUR: 'red' }, [field]: ['COLOUR'] });
      expect(env(bot.id)).toEqual({ vars: { DATA_BACKEND: 'file', COLOUR: 'red' }, encrypted: {} });
      expect(stored(bot.id).envVars).toEqual({ DATA_BACKEND: 'file', COLOUR: 'red' });
    }
  }, LONG);
});

describe('NM239. a form whose list is refused', () => {
  const can = (key: string, why: string) => `${key} can't be kept as a secret: ${why}`;
  const RECORD = 'the manager itself has to read it.';
  const NO_VALUE = 'it has no value here and none is saved.';

  it.each<[string, Form, string, string]>([
    ['a name without a value in the form', whole({ secrets: ['DISCORD_TOKEN', KEY] }), KEY, can(KEY, NO_VALUE)],
    ['the same for an image', ofImage({ secrets: [KEY] }), KEY, can(KEY, NO_VALUE)],
    ['the mode of the database', whole({ secrets: ['DATA_BACKEND'] }), 'DATA_BACKEND', can('DATA_BACKEND', RECORD)],
    ['the port of the web page', whole({ vars: { ...whole().vars, WEBUI_PORT: VALUE }, secrets: ['WEBUI_PORT'] }), 'WEBUI_PORT', can('WEBUI_PORT', RECORD)],
    ['a name that only the manager writes', whole({ vars: { ...whole().vars, BOT_ID: VALUE }, secrets: ['BOT_ID'] }), 'BOT_ID', "The setting BOT_ID can't be saved: only the manager writes it."],
    ['a name with a space', whole({ vars: { ...whole().vars, 'A B': VALUE }, secrets: ['A B'] }), 'A B', "The setting A B can't be saved: a name has no space, line end or NUL character in it."],
  ])('%s: 400 with the name and the reason, no value, and no bot, no folder and no work', async (_what, form, key, text) => {
    writeBot(false);
    const before = { registry: textOf(registryFile), bots: tree(botsDir) };
    h.landed.length = 0;
    const { addBot } = await import('../../src/instance/addBot');
    expect(await addBot(form as any)).toEqual({ status: 400, body: { success: false, error: `${text} Nothing was added.`, problems: [{ key, text }] } });
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(before);
    expect(h.landed).toEqual([]);
    expect(fake.calls.filter(c => /^(build|pull|compose) /.test(c))).toEqual([]);
    expect(said.join('\n')).not.toContain(VALUE);
  }, LONG);
});

describe('NM239. a store that refuses the add of a form with a chosen secret', () => {
  /** Every refused save of the registry logs the disk's own error in this line; a real one has no value in it. */
  const logged = () => said.filter(line => !line.startsWith('[ContainerManager] Failed to save registry:')).join('\n');

  it.each(CASES.flatMap(([kind, key, form]) => (['the values', 'the record'] as const).map(store => [store, kind, key, form] as const)))('%s, %s, %s: the value in the error is ***, there is no bot and no folder, and the same form works after it', async (store, _kind, key, form) => {
    writeBot(false);
    const before = { registry: textOf(registryFile), bots: tree(botsDir) };
    let hits = 0;
    refuse(store, { then: () => { hits++; }, error: `ENOSPC: no room for ${VALUE}` });
    expect(await add(withSecret(form, key))).toEqual({ success: false, error: `${NAME} was not added: the manager could not save what you typed (ENOSPC: no room for ***).` });
    expect(hits).toBe(1);
    expect(logged()).not.toContain(VALUE);
    expect({ registry: textOf(registryFile), bots: tree(botsDir) }).toEqual(before);
    expect(temporaryFiles()).toEqual([]);
    expect(builds()).toEqual([]);
    h.onWrite = null;
    buildBreaks();
    const { id } = await ran(withSecret(form, key));
    expect(env(id).secret).toEqual(listOf(key));
    expect(envManager.getEnvVars(id)[key]).toBe(VALUE);
    expect(stored(id).envVars).not.toHaveProperty(key);
  }, LONG);
});
