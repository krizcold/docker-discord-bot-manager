import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14, cases 14 to 31 and 78: what a save of the changes needs, read through POST /:id/changes/check, and what a
// start names as left to a build. The real containerManager, routes and stores run over nm72-fake.ts; of the source
// manager the registry is real, and only what asks git is made up.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-needs-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
  process.env.BOT_PORT_BIND = '127.0.0.1';
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, inClone: true, sent: [] as unknown[],
    /** With `clones` the source manager's own fetch runs over a made up git, whose first clone calls `onClone`. */
    clones: false, onClone: null as null | (() => void) };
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
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: unknown) => { h.sent.push({ type, data }); } }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '',
      fetch: async () => undefined, status: async () => ({ behind: 0, ahead: 0, files: [] }),
      clone: async (_url: string, to: string, args: string[]) => {
        if (args.includes('gone')) throw new Error('fatal: Remote branch gone not found in upstream origin');
        h.onClone?.();
        (require('fs') as typeof import('fs')).mkdirSync(`${to}/.git`, { recursive: true });
      },
    };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async (id: string) => (h.clones ? real.fetchSourceHeld(id) : { hasUpdates: false, behindBy: 0 });
  return {
    ...real,
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, sourceHoldsCommit: async () => h.inClone,
    fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, () => fetchSourceHeld(id)),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as sourceManager from '../../src/source/sourceManager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { JOIN_CODE } from './m5-fake';
import { EXTERNAL_URL, SMDB } from './migrate-fake';
import { DB } from './nm72-bot';
import { composeCalls, fake } from './nm72-fake';
import { buildBench, refuseComposeWrites } from './nm86-bot';

const { stored, services, botCompose, deployedCompose, configHostFile, repoFile, reset, writeBot, runningBot, online, touched, builtImages } = buildBench(h);

const LONG = 60_000;
const P = '/app/settings.json';
const IMAGE = 'example/bot:1';
const FORK = 'https://github.com/fork/fully-modular-discord-bot';
const registryFile = path.join(h.dir, 'instances.json');
const envFolder = path.join(h.dir, 'bots', 'b1', 'env');

const SITE = { CLIENT_ID: '111222333444555666', DISCORD_CLIENT_SECRET: 'Zq7clientSecretValue0123456789', DEVS: '1,2' };
const PLAIN = { settings: { LOG_LEVEL: 'debug' } };

const APP = 'services:\n  app:\n    build: .\n    expose: ["8080"]\n';
/** Its settings file is mounted by the compose itself, over a file of the repository. */
const BINDS = `services:\n  app:\n    image: ${IMAGE}\n    volumes:\n      - ./settings.json:${P}\n`;
const NAMED = `services:
  app:
    build:
      context: .
      args:
        REGION: $REGION
    expose: ["8080"]
    labels:
      flavour: $FLAVOUR
    environment:
      OWN: $OWN
      BRACED: \${BRACED}
      GREETING: hello $WHO
      ALIAS: $OTHER
      LOG_URL: http://$LOG_HOST
      MAIL_URL: smtp://$SMTP_HOST
      CLOCK: zone $TZ
      TITLE: the $NICK
      STATUS: is $MOOD
  side:
    image: redis:7
    environment:
      DEPTH: $DEPTH
      BOT: $BOT_ID
`;
/** A start writes the login of `side` again; the label has the password's text. */
const LOGIN = `${APP}  side:\n    image: redis:7\n    environment:\n      USER: $WEBUI_USER\n      PASSWORD: \${WEBUI_PASSWORD}\n`;
const LABELLED = `${LOGIN}    labels:\n      login: with $WEBUI_PASSWORD\n`;
const LOGINS = { WEBUI_USER: 'me', WEBUI_PASSWORD: 'page-0123456789' };
const NAMES = { REGION: 'south', FLAVOUR: 'sweet', OWN: 'mine', BRACED: 'mine', WHO: 'world', OTHER: 'one', NICK: '', MOOD: 'calm', DEPTH: '3' };

// ─── The routes ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: string, route: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  expect(layer, `the route ${method.toUpperCase()} ${route}`).toBeDefined();
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params: { id: 'b1' }, query: {}, body }, res);
  return { status: res.statusCode, body: res.body };
}

interface Changes {
  settings?: Record<string, string>; removed?: string[];
  files?: Array<{ path: string; body?: string; readOnly?: boolean; enabled?: boolean }>; removedFiles?: string[];
  webAuth?: 'auto' | 'managed' | 'public'; devSite?: 'on' | 'off' | 'none'; source?: string;
}

/** Every store a save writes, and the deployed compose, as they are on the disk. */
const disk = () => [registryFile, path.join(envFolder, 'storage.json'), path.join(envFolder, 'configFiles.json'), deployedCompose()].map(f => (fs.existsSync(f) ? (fs.statSync(f).isFile() ? fs.readFileSync(f, 'utf-8') : 'folder') : null));

/** The check route's answer to these changes, the hashes of the files those that GET /:id/config gives; nothing on the disk changes. */
async function check(changes: Changes = {}): Promise<{ status: number; body: any }> {
  const { files, removedFiles, ...rest } = changes;
  const listed: any[] = files || removedFiles ? (await call('get', '/:id/config')).body.files : [];
  const was = (p: string) => listed.find(f => f.path === p)?.storedHash ?? null;
  const before = disk();
  const answer = await call('post', '/:id/changes/check', {
    ...rest,
    ...(files ? { files: files.map(f => ({ ...f, was: was(f.path) })) } : {}),
    ...(removedFiles ? { removedFiles: removedFiles.map(p => ({ path: p, was: was(p) })) } : {}),
  });
  expect(disk()).toEqual(before);
  return answer;
}
async function needs(changes: Changes, expected: Record<string, unknown>): Promise<void> {
  const { status, body } = await check(changes);
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body).toMatchObject({ success: true, asks: [], ...expected });
}

/** Stores the changes through the routes of today. */
async function save(c: Changes): Promise<void> {
  const told = async (method: string, route: string, body: unknown) => {
    const answer = await call(method, route, body);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  };
  if (c.settings || c.removed) await told('put', '/:id/env', { vars: c.settings ?? {}, removed: c.removed });
  if (c.files || c.removedFiles) {
    const files = new Map(configFileManager.getConfigFiles('b1').map(f => [f.path, f]));
    for (const p of c.removedFiles ?? []) files.delete(p);
    for (const f of c.files ?? []) files.set(f.path, { ...files.get(f.path), ...f } as configFileManager.BotConfigFile);
    await told('put', '/:id/config', { files: [...files.values()] });
  }
  if (c.webAuth) await told('put', '/:id/web-auth', { mode: c.webAuth });
  if (c.devSite) await told('put', '/:id/dev-site-choice', { choice: c.devSite === 'on' ? null : c.devSite });
  if (c.source) await told('put', '/:id/source', { sourceId: c.source });
}

// ─── The bot ───

interface Setup { compose?: string | null; vars?: Record<string, string>; files?: Array<Record<string, unknown>>; database?: boolean; image?: boolean; webAuth?: 'managed' | 'public'; devSiteChoice?: 'off' }

function write({ compose = APP, vars = {}, files = [], database = false, image = false, webAuth, devSiteChoice }: Setup = {}): Promise<unknown> {
  repoFile('docker-compose.yml', compose);
  writeBot(database, {
    envVars: { DATA_BACKEND: database ? 'postgres' : 'file' }, ...(webAuth ? { webAuth } : {}), ...(devSiteChoice ? { devSiteChoice } : {}),
    ...(image ? { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: IMAGE } : {}),
  });
  if (files.length > 0) configFileManager.setConfigFiles('b1', files as unknown as configFileManager.BotConfigFile[]);
  return containerManager.updateBot('b1', { envVars: vars });
}
/** b1 built from the commit aaa, started and online; the source's newest commit is bbb. */
async function running(setup: Setup = {}): Promise<void> {
  await write(setup);
  await runningBot(setup.database ?? false);
  expect(app()).not.toBeNull();
  expect(stored().pendingApply).toBeUndefined();
}
async function stopped(setup: Setup = {}): Promise<void> {
  await running(setup);
  expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
  expect(app()).toBeNull();
}
/** The app's container: its name and the number of its making. */
const app = () => {
  const [name, c] = Object.entries(fake.containers).find(([, v]) => v.service === 'app' && v.state === 'running')
    ?? Object.entries(fake.containers).find(([n, v]) => n !== DB && v.service !== 'side' && v.state === 'running') ?? [];
  return c ? `${name}-id${c.created}` : null;
};
const patchRecord = (patch: Record<string, unknown>) => {
  const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
  reg.instances.b1 = { ...reg.instances.b1, ...patch };
  fs.writeFileSync(registryFile, JSON.stringify(reg));
};
const deployed = (): any => YAML.parse(fs.readFileSync(deployedCompose(), 'utf-8'));
const built = () => deployed()['x-dbm-built'];
/** The deployed compose of a bot that was built before builds recorded what they used. */
const forgetBuilt = (entry?: unknown) => {
  const { 'x-dbm-built': _dropped, ...rest } = deployed();
  fs.writeFileSync(deployedCompose(), YAML.stringify(entry === undefined ? rest : { ...rest, 'x-dbm-built': entry }));
};
const setSources = (sources: Record<string, { url: string; branch?: string }>) => fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({
  sources: Object.fromEntries(Object.entries(sources).map(([id, s]) => [id, { id, branch: 'main', sourceType: 'git', lastCommitHash: h.head, autoUpdate: false, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', ...s }])),
}));
const maintenance = (state: string, held?: Record<string, unknown>) => patchRecord({ maintenance: { state, message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance', ...(held ? { held } : {}) } });

const build = async () => expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
const buildFails = async () => {
  fake.buildFail = () => 'the build broke';
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: false });
  fake.buildFail = null;
};
const apply = () => containerManager.startBot('b1', { apply: true });
const outcome = () => stored().lastWork.text as string;

let refuse: null | ((b1: any) => boolean) = null;

beforeEach(() => {
  reset();
  Object.assign(h, { inClone: true, sent: [], clones: false, onClone: null });
  process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
  setSources({ src1: { url: SMDB }, src2: { url: FORK } });
  fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
  for (const left of ['work-logs', 'active-ops.json', 'sources']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  refuse = null;
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  const real = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    if (String(file) === registryFile && refuse?.(JSON.parse(String(data)).instances.b1)) throw new Error('ENOSPC');
    return real(file, data, ...rest);
  });
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

// ─── The need ───

const VERSION = "The manager can't tell which version B1 has. Saving these changes builds the newest one, so B1 is updated too. Go on?";
const SILENT = "Docker did not answer, so the manager can't tell how to use the changes. Nothing was saved.";
const ASKS_VERSION = [{ kind: 'version', text: VERSION }];
const START = { need: 'start', starts: true, because: [], version: 'kept' };
const BUILD = (because: string, version = 'kept') => ({ need: 'build', starts: true, because: [because], version });

interface Row {
  what: string; bot?: Setup; prepare?: () => unknown; change: Changes; need: Record<string, unknown>;
  /** Asserted once the change is saved, built when it needs that, and started. */
  after?: () => void;
}
const file = (over: Record<string, unknown> = {}) => ({ path: P, body: 'A', ...over });
const withSite: Setup = { vars: SITE };
const hasSite = () => JSON.stringify(deployed()).includes('X-Dev-Gate');
const environment = () => services().app.environment as Record<string, string>;
const outside: Setup = { database: false, vars: { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: EXTERNAL_URL } };

const rows: Record<string, Row[]> = {
  '14: a setting': [
    { what: 'a plain value', bot: { vars: { LOG_LEVEL: 'info' } }, change: PLAIN, need: START, after: () => expect(environment().LOG_LEVEL).toBe('debug') },
    { what: 'a secret', change: { settings: { API_KEY: 'k-0123456789' } }, need: START, after: () => expect(environment().API_KEY).toBe('k-0123456789') },
    { what: 'a removed one', bot: { vars: { LOG_LEVEL: 'info' } }, change: { removed: ['LOG_LEVEL'] }, need: START, after: () => expect(environment()).not.toHaveProperty('LOG_LEVEL') },
  ],
  '15 and 16: the dev site': [
    { what: 'the three values it needs', change: { settings: SITE }, need: BUILD('site'), after: () => expect(hasSite()).toBe(true) },
    { what: 'on after off', bot: { ...withSite, devSiteChoice: 'off' }, change: { devSite: 'on' }, need: BUILD('site'), after: () => expect(hasSite()).toBe(true) },
    {
      what: 'the base domain changed', bot: withSite, prepare: () => { process.env.BOT_DOMAIN_BASE = 'dbot.other.example'; }, change: PLAIN, need: BUILD('site'),
      after: () => expect(fs.readFileSync(deployedCompose(), 'utf-8')).toContain('b1.dev.dbot.other.example'),
    },
    { what: 'turned off', bot: withSite, change: { devSite: 'off' }, need: START, after: () => expect(hasSite()).toBe(false) },
    { what: 'not needed', bot: withSite, change: { devSite: 'none' }, need: START, after: () => expect(hasSite()).toBe(false) },
    { what: 'the client secret removed', bot: withSite, change: { removed: ['DISCORD_CLIENT_SECRET'] }, need: START, after: () => expect(hasSite()).toBe(false) },
  ],
  '17: the mounts of the settings files': [
    { what: 'the first file', change: { files: [file()] }, need: BUILD('mounts') },
    { what: 'one more file', bot: { files: [file()] }, change: { files: [file({ path: '/app/more.json' })] }, need: BUILD('mounts') },
    { what: 'one file in place of another', bot: { files: [file()] }, change: { files: [file({ path: '/app/more.json' })], removedFiles: [P] }, need: BUILD('mounts') },
    { what: 'a removed file', bot: { files: [file()] }, change: { removedFiles: [P] }, need: BUILD('mounts') },
    { what: 'a file turned off', bot: { files: [file()] }, change: { files: [{ path: P, enabled: false }] }, need: BUILD('mounts') },
    { what: 'Writable changed', bot: { files: [file({ readOnly: true })] }, change: { files: [{ path: P, readOnly: false }] }, need: BUILD('mounts') },
    {
      what: 'an edit of a file that the compose binds from outside',
      bot: { compose: `${APP}    volumes:\n      - /etc/shared/settings.json:${P}:ro\n`, files: [file({ defaultHash: configFileManager.textHash('A') })] },
      prepare: () => expect(configFileManager.getBuiltMounts('b1')).toEqual([expect.stringContaining('(repo text)')]),
      change: { files: [file({ body: 'B' })] }, need: BUILD('mounts'),
    },
    { what: 'no record of the mounts', bot: { files: [file()] }, prepare: () => configFileManager.clearBuiltMounts('b1'), change: PLAIN, need: BUILD('mounts') },
  ],
  '18: who can open the web page': [
    { what: 'changed', change: { webAuth: 'public' }, need: BUILD('web'), after: () => expect(built().web).toBe('public') },
    { what: 'changed earlier through its own route, then a plain value', prepare: () => save({ webAuth: 'public' }), change: PLAIN, need: BUILD('web') },
    { what: 'auto where none is stored, with a plain value', change: { webAuth: 'auto', ...PLAIN }, need: START },
  ],
  '19: the source': [
    { what: 'a fork whose clone holds the old commit', change: { source: 'src2' }, need: BUILD('source', 'newest') },
    { what: 'nothing more after its build failed', prepare: async () => { await save({ source: 'src2' }); await buildFails(); }, change: {}, need: BUILD('source', 'newest') },
    { what: 'changed through its own route, then a plain value', prepare: () => save({ source: 'src2' }), change: PLAIN, need: BUILD('source', 'newest') },
    { what: 'another branch under the same id', prepare: () => { sourceManager.updateSource('src1', { branch: 'next' }); }, change: PLAIN, need: BUILD('source', 'newest') },
    { what: 'another address under the same id', prepare: () => { sourceManager.updateSource('src1', { url: FORK }); }, change: PLAIN, need: BUILD('source', 'newest') },
    {
      what: 'deleted and added again with a login in its address',
      prepare: () => {
        setSources({ src9: { url: `${SMDB.replace('://', '://user:tok-0123456789@')}.git` } });
        patchRecord({ sourceId: null });
        containerManager.reassociateWithSource('src9', url => url === SMDB);
        expect(stored().sourceId).toBe('src9');
      },
      change: PLAIN, need: START,
    },
  ],
  '20: where the data is kept': [
    { what: 'postgres to file', bot: { database: true }, change: { settings: { DATA_BACKEND: 'file' } }, need: BUILD('place'), after: () => expect(services()).not.toHaveProperty('fleet-postgres') },
    { what: 'file to postgres with a blank address', change: { settings: { DATA_BACKEND: 'postgres' } }, need: BUILD('place'), after: () => expect(services()).toHaveProperty('fleet-postgres') },
    { what: 'an outside address to another', bot: outside, change: { settings: { DATA_BACKEND_URL: 'postgresql://u:secret2@db2.example.test:5432/app' } }, need: START },
  ],
  '21: a name in the text of the compose file': [
    { what: 'in a label', bot: { compose: NAMED, vars: NAMES }, change: { settings: { FLAVOUR: 'sour' } }, need: BUILD('names'), after: () => expect(services().app.labels.flavour).toBe('sour') },
    { what: "in another service's environment", bot: { compose: NAMED, vars: NAMES }, change: { settings: { DEPTH: '4' } }, need: BUILD('names'), after: () => expect(String(services().side.environment.DEPTH)).toBe('4') },
    { what: 'in a build argument', bot: { compose: NAMED, vars: NAMES }, change: { settings: { REGION: 'north' } }, need: BUILD('names'), after: () => expect(fake.calls.filter(c => c.startsWith('build ')).at(-1)).toContain('REGION=north') },
    { what: "inside another text of the app's environment", bot: { compose: NAMED, vars: NAMES }, change: { settings: { WHO: 'you' } }, need: BUILD('names'), after: () => expect(environment().GREETING).toBe('hello you') },
    { what: "as the whole text of another entry of the app's environment", bot: { compose: NAMED, vars: NAMES }, change: { settings: { OTHER: 'two' } }, need: BUILD('names'), after: () => expect(environment().ALIAS).toBe('two') },
    { what: 'as NAME: $NAME of the app', bot: { compose: NAMED, vars: NAMES }, change: { settings: { OWN: 'yours' } }, need: START, after: () => expect(environment().OWN).toBe('yours') },
    { what: 'as NAME: ${NAME} of the app', bot: { compose: NAMED, vars: NAMES }, change: { settings: { BRACED: 'yours' } }, need: START, after: () => expect(environment().BRACED).toBe('yours') },
  ],
  '22: a name with no value at the build, a blank one, a removed one': [
    {
      what: 'one that the manager has no default for', bot: { compose: NAMED, vars: NAMES }, change: { settings: { LOG_HOST: 'logs.example' } }, need: START,
      after: () => {
        expect(environment().LOG_URL).toBe('http://$LOG_HOST');
        expect(fs.readFileSync(path.join(path.dirname(botCompose()), '.env'), 'utf-8')).toContain('LOG_HOST=');
      },
    },
    { what: 'SMTP_HOST, which it has a default for', bot: { compose: NAMED, vars: NAMES }, change: { settings: { SMTP_HOST: 'mail.example' } }, need: BUILD('names'), after: () => expect(environment().MAIL_URL).toBe('smtp://mail.example') },
    { what: 'TZ, which it has a default for', bot: { compose: NAMED, vars: NAMES }, change: { settings: { TZ: 'Asia/Tokyo' } }, need: BUILD('names'), after: () => expect(environment().CLOCK).toBe('zone Asia/Tokyo') },
    { what: 'one stored blank, given a value', bot: { compose: NAMED, vars: NAMES }, change: { settings: { NICK: 'fox' } }, need: BUILD('names'), after: () => expect(environment().TITLE).toBe('the fox') },
    { what: 'one with a value, removed', bot: { compose: NAMED, vars: NAMES }, change: { removed: ['MOOD'] }, need: BUILD('names'), after: () => expect(environment().STATUS).toBe('is $MOOD') },
    { what: 'WEBUI_PASSWORD, set', change: { settings: { WEBUI_PASSWORD: 'page-0123456789' } }, need: BUILD('names') },
    { what: 'WEBUI_PASSWORD, blanked', bot: { vars: { WEBUI_PASSWORD: 'page-0123456789' } }, change: { settings: { WEBUI_PASSWORD: '' } }, need: BUILD('names') },
    { what: 'the login of a gateway, blanked', bot: { compose: LOGIN, vars: LOGINS }, change: { settings: { WEBUI_PASSWORD: '' } }, need: BUILD('names') },
    { what: 'the login of a gateway, removed', bot: { compose: LOGIN, vars: LOGINS }, change: { removed: ['WEBUI_USER'] }, need: BUILD('names') },
    {
      what: 'another user and password for the login of a gateway', bot: { compose: LOGIN, vars: LOGINS }, change: { settings: { WEBUI_USER: 'you', WEBUI_PASSWORD: 'other-0123456789' } }, need: START,
      after: () => expect(services().side.environment).toMatchObject({ USER: 'you', PASSWORD: 'other-0123456789' }),
    },
    { what: 'another password that stands elsewhere in the text too', bot: { compose: LABELLED, vars: LOGINS }, change: { settings: { WEBUI_PASSWORD: 'other-0123456789' } }, need: BUILD('names'), after: () => expect(services().side.labels.login).toBe('with other-0123456789') },
  ],
  '23: what was built is not known, or gone': [
    { what: 'no x-dbm-built', prepare: () => forgetBuilt(), change: PLAIN, need: BUILD('unbuilt') },
    { what: 'an x-dbm-built that does not read', prepare: () => forgetBuilt('damaged'), change: PLAIN, need: BUILD('unbuilt') },
    // Such a file does not name the image either, by whose label the version in place is told.
    { what: 'a compose file that does not parse', prepare: () => fs.writeFileSync(deployedCompose(), 'services: ['), change: PLAIN, need: { ...BUILD('unbuilt', 'newest'), asks: ASKS_VERSION } },
    { what: 'an empty compose file', prepare: () => fs.writeFileSync(deployedCompose(), ''), change: PLAIN, need: { ...BUILD('unbuilt', 'newest'), asks: ASKS_VERSION } },
  ],
  '26: only the text of a settings file': [
    { what: 'a built app', bot: { files: [file()] }, change: { files: [file({ body: 'B' })] }, need: START, after: () => expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('B') },
    { what: 'a ready image', bot: { image: true, files: [file()] }, change: { files: [file({ body: 'B' })] }, need: { ...START, need: 'restart' }, after: () => expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('B') },
    { what: 'a compose without a build target', bot: { compose: `services:\n  app:\n    image: ${IMAGE}\n`, files: [file()] }, change: { files: [file({ body: 'B' })] }, need: { ...START, need: 'restart' } },
    { what: 'a ready image, with a setting beside it', bot: { image: true, files: [file()] }, change: { files: [file({ body: 'B' })], ...PLAIN }, need: START },
  ],
};

describe.each(Object.entries(rows))('M10-14 %s', (_group, list) => {
  it.each(list.map(row => [row.what, row] as const))('%s: what the save needs', async (_what, row) => {
    await running(row.bot);
    await row.prepare?.();
    await needs(row.change, row.need);
  }, LONG);

  // Case 24.
  it.each(list.map(row => [row.what, row] as const))('%s: once it was built when needed, and started, nothing is needed and no start names anything', async (_what, row) => {
    await running(row.bot);
    await row.prepare?.();
    await save(row.change);
    if (row.need.need === 'build') await build();
    const r = await containerManager.restartBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
    row.after?.();
    await online();
    const none = { need: 'none', because: [], waits: false, text: 'Nothing changed.' };
    await needs({}, none);
    if (!row.change.removedFiles) await needs(row.change, none);
  }, LONG);
});

describe('M10-14 18, 20 and 23: the rows that have no start after them', () => {
  it('auto where no choice for the web page is stored is no change', async () => {
    await running();
    await needs({ webAuth: 'auto' }, { need: 'none', because: [] });
  }, LONG);

  it('a join code as the database address: a build', async () => {
    await running(outside);
    await needs({ settings: { DATA_BACKEND_URL: JOIN_CODE } }, BUILD('place'));
  }, LONG);

  it.each([
    ['the compose file is gone', () => fs.rmSync(deployedCompose())],
    ['the built image is gone', () => { for (const name of builtImages()) delete fake.images[name]; }],
  ])('%s: a running bot needs a build', async (_what, prepare) => {
    await running();
    prepare();
    const { status, body } = await check(PLAIN);
    expect(status).toBe(200);
    expect(body).toMatchObject({ need: 'build', starts: true, because: ['unbuilt'] });
  }, LONG);

  it('the compose file is gone and the source is another one: the newest version, and no question', async () => {
    await running();
    fs.rmSync(deployedCompose());
    await needs({ source: 'src2' }, { need: 'build', starts: true, because: ['source', 'unbuilt'], version: 'newest', asks: [] });
  }, LONG);

  it('no x-dbm-built and no commit of the last build: the version is asked', async () => {
    await running();
    forgetBuilt();
    patchRecord({ lastBuiltCommit: null });
    await needs(PLAIN, { need: 'build', starts: true, because: ['unbuilt'], asks: ASKS_VERSION });
  }, LONG);
});

describe('M10-14 25: a stopped bot', () => {
  it('a plain value: nothing is needed, and it stays stopped', async () => {
    await stopped();
    await needs(PLAIN, { need: 'none', starts: false, because: [], text: 'B1 does not run. It uses the changes from its next start.' });
  }, LONG);

  it('a changed mount: a build without a start', async () => {
    await stopped();
    await needs({ files: [file()] }, { need: 'build', starts: false, because: ['mounts'], version: 'kept', text: 'B1 does not run. Saving builds it again, and it uses the changes from its next start.' });
  }, LONG);

  it('the dev site turned on: a build and a start', async () => {
    await stopped({ ...withSite, devSiteChoice: 'off' });
    await needs({ devSite: 'on' }, { need: 'build', starts: true, because: ['site'], text: 'Saving builds B1 again and starts it.' });
  }, LONG);

  it('the dev site turned on while it is in place already: a start', async () => {
    await stopped(withSite);
    await needs({ devSite: 'on' }, { need: 'start', starts: true, because: [], text: 'Saving starts B1.' });
  }, LONG);

  it('one that was never built: no build and no start', async () => {
    await write();
    await needs(PLAIN, { need: 'none', starts: false, text: 'B1 does not run. It uses the changes from its next start.' });
  }, LONG);

  it('one that was never built, the dev site turned on: it is started, at the newest version, and no question is asked', async () => {
    await write({ ...withSite, devSiteChoice: 'off' });
    await needs({ devSite: 'on' }, { starts: true, version: 'newest' });
  }, LONG);
});

describe('M10-14 27 and 28: the version of a build', () => {
  const RESTARTED = 'Saving builds B1 again and then restarts it. It stays online while it is built and is offline while it restarts.';

  it('newer code waits: the version in place is kept', async () => {
    await running();
    expect(h.head).not.toBe(stored().lastBuiltCommit);
    await needs({ webAuth: 'public' }, { ...BUILD('web'), waits: false, text: RESTARTED });
  }, LONG);

  it.each([
    ['the image names no commit', () => { for (const name of builtImages()) fake.images[name].labels = {}; }],
    ['the clone does not hold the commit', () => { h.inClone = false; }],
  ])('%s: the question is asked with a 200', async (_what, prepare) => {
    await running();
    prepare();
    await needs({ webAuth: 'public' }, { need: 'build', because: ['web'], asks: ASKS_VERSION });
    await needs(PLAIN, START);
  }, LONG);

  it('docker is silent at the label: a 503 and no question', async () => {
    await running();
    fake.silent = ['image'];
    const { status, body } = await check({ webAuth: 'public' });
    expect({ status, body }).toEqual({ status: 503, body: { success: false, error: SILENT } });
  }, LONG);

  it('a ready image that is on this machine: its version is kept', async () => {
    await running({ image: true });
    await needs({ files: [file()] }, BUILD('mounts'));
  }, LONG);

  it('a ready image that is not on this machine: the question is asked', async () => {
    await running({ image: true });
    delete fake.images[IMAGE];
    const { status, body } = await check({ files: [file()] });
    expect(status).toBe(200);
    expect(body).toMatchObject({ need: 'build', asks: ASKS_VERSION });
    expect(body.because).toContain('mounts');
  }, LONG);

  it('a ready image, docker silent: a 503', async () => {
    await running({ image: true });
    fake.silent = ['image'];
    const { status, body } = await check({ files: [file()] });
    expect({ status, body }).toEqual({ status: 503, body: { success: false, error: SILENT } });
  }, LONG);

  it('docker does not say whether the app runs: a 503 for a plain value too', async () => {
    await running();
    fake.silent = ['ps'];
    const { status, body } = await check(PLAIN);
    expect({ status, body }).toEqual({ status: 503, body: { success: false, error: SILENT } });
  }, LONG);
});

describe('M10-14 29: changes the bot could not save yet', () => {
  const unsaved = (what: string) => [{ kind: 'unsaved', text: `B1 has changes it could not save yet (${what}). Restarting it now loses them. Go on?` }];
  const UNKNOWN = [{ kind: 'unsaved', text: "The manager can't confirm that B1 saved the changes it holds. Restarting it now loses any it still holds. Go on?" }];
  const no = { state: 'no', guilds: 2, files: 1 };

  it.each([
    ['maintenance', 'no', no, unsaved('2 servers, 1 file')],
    ['maintenance', 'no, in other numbers', { state: 'no', guilds: 1, files: 2 }, unsaved('1 server, 2 files')],
    ['maintenance', 'unknown', { state: 'unknown' }, UNKNOWN],
    ['maintenance', 'yes', { state: 'yes' }, []],
    ['running', 'no', no, []],
    ['running', 'unknown', { state: 'unknown' }, []],
  ] as Array<[string, string, Record<string, unknown>, unknown[]]>)('a bot in %s that answered %s', async (state, _what, held, asks) => {
    await running();
    maintenance(state, held);
    await needs(PLAIN, { ...START, asks });
  }, LONG);

  it('a build that replaces the app asks too, and a save that uses nothing does not', async () => {
    await running();
    maintenance('maintenance', no);
    await needs({ webAuth: 'public' }, { ...BUILD('web'), asks: unsaved('2 servers, 1 file') });
    await needs({}, { need: 'none' });
  }, LONG);
});

describe('M10-14 5: the sentence beside Save, and what waits', () => {
  const RESTARTS = 'Saving restarts B1. It is offline while it restarts.';
  const BEFORE = ' Something that was saved or built before comes into use too.';

  it('a start on a running bot', async () => {
    await running();
    await needs(PLAIN, { ...START, waits: false, text: RESTARTS });
  }, LONG);

  it('a setting that has the stored value already is no change', async () => {
    await running({ vars: { LOG_LEVEL: 'debug' } });
    await needs(PLAIN, { need: 'none', waits: false, text: 'Nothing changed.' });
  }, LONG);

  it('a choice that the running bot has no use for is stored, and the sentence does not say that nothing changed', async () => {
    await running();
    await needs({ devSite: 'off' }, { need: 'none', because: [], waits: false, text: 'Saving stores the changes. B1 needs no restart for them.' });
  }, LONG);

  it('a bot that was never built is not told that it is built again', async () => {
    await write({ ...withSite, devSiteChoice: 'off' });
    await needs({ devSite: 'on' }, { need: 'start', starts: true, text: 'Saving builds B1 and starts it.' });
  }, LONG);

  it('a setting that was saved before waits, alone and beside another', async () => {
    await running();
    await save(PLAIN);
    for (const change of [{}, { settings: { PREFIX: '!' } }]) await needs(change, { ...START, waits: true, text: RESTARTS + BEFORE });
  }, LONG);

  it('a build that was made before waits', async () => {
    await running();
    await build();
    await needs({}, { ...START, waits: true, text: RESTARTS + BEFORE });
  }, LONG);

  it('an app that runs while the State is Off counts as one that does not run', async () => {
    await running();
    maintenance('off', { state: 'unknown' });
    await needs(PLAIN, { need: 'none', text: 'B1 is Off, so saving does not restart it. It uses the changes from its next start.' });
    await needs({ webAuth: 'public' }, { need: 'build', because: ['web'], text: 'B1 is Off. Saving builds it again and does not restart it. It uses the changes from its next start.' });
  }, LONG);
});

// ─── The facts of a build ───

describe('M10-14 30: what the entries hold, and who reads them', () => {
  const SECRET = 'page-Zq7-0123456789';

  it('filesInUse is in no list, no answer and no push', async () => {
    await running({ files: [file()] });
    const { print } = stored().filesInUse;
    h.sent = [];
    await save(PLAIN);
    const answers = [(await call('get', '/')).body, (await call('get', '/:id')).body];
    expect(answers[0].bots).toHaveLength(1);
    expect(h.sent.length).toBeGreaterThan(0);
    for (const text of [...answers, h.sent].map(a => JSON.stringify(a))) {
      expect(text).not.toContain('filesInUse');
      expect(text).not.toContain(print);
    }
  }, LONG);

  it('x-dbm-built has the choice for the web page, the source, and each name whose value the build wrote into the text', async () => {
    await running({ compose: NAMED, vars: { ...NAMES, WEBUI_PASSWORD: SECRET }, webAuth: 'managed' });
    const { REGION, FLAVOUR, WHO, OTHER, NICK, MOOD, DEPTH } = NAMES;
    expect(built()).toEqual({
      web: 'managed',
      source: expect.stringMatching(/^\S{16,}$/),
      names: {
        ...Object.fromEntries(Object.entries({ REGION, FLAVOUR, WHO, OTHER, NICK, MOOD, DEPTH }).map(([name, value]) => [name, envManager.fingerprint(value)])),
        SMTP_HOST: null, TZ: null, WEBUI_USER: null, WEBUI_PASSWORD: 'set',
      },
    });
  }, LONG);

  it('neither a secret nor its plain hash is in it, nor a login of the source', async () => {
    setSources({ src1: { url: SMDB.replace('://', '://user:tok-0123456789@') } });
    await running({ vars: { WEBUI_PASSWORD: SECRET } });
    expect(built()).toBeDefined();
    const text = JSON.stringify(built());
    const hash = createHash('sha256').update(SECRET);
    const plain = hash.digest();
    for (const shown of [SECRET, plain.toString('hex'), plain.toString('base64'), plain.toString('base64url'), 'tok-0123456789']) expect(text).not.toContain(shown);
  }, LONG);

  it.each([['a compose that the manager generates', { compose: null }], ['a ready image', { image: true }]] as Array<[string, Setup]>)('%s has the two login names alone', async (_what, setup) => {
    if (setup.compose === null) repoFile('package.json', '{"name":"b","dependencies":{"discord.js":"14"}}');
    await running({ ...setup, vars: { LOG_LEVEL: 'info' } });
    expect(built()).toMatchObject({ web: 'auto', names: { WEBUI_USER: null, WEBUI_PASSWORD: null } });
    expect(Object.keys(built().names).sort()).toEqual(['WEBUI_PASSWORD', 'WEBUI_USER']);
  }, LONG);

  it("an entry of that name in the repository's compose is replaced", async () => {
    await running({ compose: `x-dbm-built:\n  web: public\n${APP}` });
    expect(built()).toMatchObject({ web: 'auto', names: { WEBUI_USER: null } });
  }, LONG);

  it.each(['docker', 'casaos'] as const)('a start and a removed setting leave it as the build wrote it (%s mode)', async (mode) => {
    h.mode = mode;
    await running({ vars: { LOG_LEVEL: 'info' } });
    const before = built();
    expect(before).toMatchObject({ web: 'auto' });
    await save({ removed: ['LOG_LEVEL'] });
    expect(await apply()).toMatchObject({ success: true });
    expect(built()).toEqual(before);
  }, LONG);
});

describe('M10-14 31: the facts of a build follow the compose file', () => {
  const login = () => JSON.stringify(services().app.labels ?? {}).includes('forward_auth');

  it('every registry save after the compose file is refused: the file says public, and managed needs a build that brings the login back', async () => {
    await running({ webAuth: 'managed' });
    expect(login()).toBe(true);
    await save({ webAuth: 'public' });
    const before = fs.readFileSync(botCompose(), 'utf-8');
    refuse = () => fs.readFileSync(botCompose(), 'utf-8') !== before;
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true, warning: expect.stringContaining('ENOSPC') });
    refuse = null;
    expect(login()).toBe(false);
    await containerManager.syncContainerStates();
    await save({ webAuth: 'managed' });
    expect(built()).toMatchObject({ web: 'public' });
    await needs({}, BUILD('web'));
    await build();
    expect(login()).toBe(true);
    expect(built()).toMatchObject({ web: 'managed' });
  }, LONG);

  it('the write of the compose file is refused: the file says managed, and nothing is needed for it', async () => {
    await running({ webAuth: 'managed' });
    await save({ webAuth: 'public' });
    const lift = refuseComposeWrites({ noSpace: () => true });
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false });
    lift();
    expect(login()).toBe(true);
    await save({ webAuth: 'managed' });
    expect(built()).toMatchObject({ web: 'managed' });
    await needs({}, { need: 'none', because: [] });
  }, LONG);

  it("on CasaOS the bot's own file is refused: the platform's file is put back with its own entry", async () => {
    h.mode = 'casaos';
    await running({ webAuth: 'managed' });
    await save({ webAuth: 'public' });
    const before = fs.readFileSync(deployedCompose(), 'utf-8');
    const lift = refuseComposeWrites({ stuck: botCompose() });
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false });
    lift();
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toBe(before);
    expect(built()).toMatchObject({ web: 'managed' });
    await needs({}, BUILD('web'));
  }, LONG);
});

// ─── What a start leaves out ───

const RUNS_WITHOUT = (entry: string) => `The bot is running, but these changes were not applied: ${entry}`;
const NOT_ALL = 'Not every waiting change was applied to B1.';
const APPLIED = /^The waiting change was applied to B1\./;

describe('M10-14 78: a start names what only a build brings in', () => {
  const UNBUILT = "can't confirm that every saved change is in use: no build has recorded what it used (press Build, then Restart)";
  const left: Array<[string, 'docker' | 'casaos', Setup, Changes, string]> = [
    ['who can open the web page', 'docker', { webAuth: 'public' }, { webAuth: 'managed' }, 'who can open the web page (press Build, then Restart)'],
    ['who can open the web page, a ready image', 'docker', { image: true, webAuth: 'public' }, { webAuth: 'managed' }, 'who can open the web page (press Build, then Restart)'],
    ['the source', 'docker', {}, { source: 'src2' }, 'the changed source (press Build, then Restart)'],
    ['the source', 'casaos', {}, { source: 'src2' }, 'the changed source (press Build, then Restart)'],
    ['the dev site', 'docker', {}, { settings: SITE }, 'the dev site (press Build, then Restart)'],
    ['where the data is kept', 'docker', {}, { settings: { DATA_BACKEND: 'postgres' } }, 'where the bot keeps its data (press Build, then Restart)'],
    ['a name in the compose file', 'docker', { compose: NAMED, vars: NAMES }, { settings: { FLAVOUR: 'sour', OWN: 'yours' } }, 'FLAVOUR in the compose file (press Build, then Restart)'],
  ];

  it.each(left)('%s (%s mode): the build fails, Apply and Restart name it, and after a build it is in use', async (_what, mode, setup, change, entry) => {
    h.mode = mode;
    await running(setup);
    await save(change);
    // The setting sets the mark, which the routes of a source and of the web page do not.
    await save(PLAIN);
    if (!setup.image) await buildFails();
    expect(stored().pendingApply).toBe(true);

    expect(await apply()).toMatchObject({ success: true, notApplied: [entry], warning: RUNS_WITHOUT(entry) });
    expect(outcome()).toContain(`${NOT_ALL} ${RUNS_WITHOUT(entry)}.`);
    expect(outcome()).not.toMatch(APPLIED);
    expect(stored().pendingApply).toBe(true);

    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true, notApplied: [entry], warning: RUNS_WITHOUT(entry) });
    expect(outcome()).toContain(`B1 was restarted. ${RUNS_WITHOUT(entry)}.`);
    expect(stored().pendingApply).toBe(true);

    await build();
    expect(stored().pendingApply).toBe(true);
    const r = await apply();
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(outcome()).toMatch(APPLIED);
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it.each([
    ['JSON files', { DATA_BACKEND: 'file' }], ['an outside database', { DATA_BACKEND_URL: EXTERNAL_URL }],
  ])('a move of the data out of the managed database, to %s: the start applies it, names nothing and leaves no mark; a build takes the service away', async (_what, settings) => {
    await running({ database: true });
    await save({ settings });
    expect(stored().pendingApply).toBe(true);
    const r = await apply();
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(outcome()).toMatch(APPLIED);
    expect(environment()).toMatchObject(settings);
    expect(stored().pendingApply).toBeUndefined();
    expect(services()).toHaveProperty('fleet-postgres');
    expect(containerManager.getBotLogCollector('b1').getLogs().map(e => e.message)).toContainEqual(expect.stringMatching(/^\[Database\] .* still in the compose file\. A Build takes it out\.$/));
    await online();
    await needs(PLAIN, BUILD('place'));
    await build();
    expect(services()).not.toHaveProperty('fleet-postgres');
  }, LONG);

  describe('the build clones its source for the first time', () => {
    it.each([['no branch is stored', ''], ['the stored branch does not exist', 'gone']])('%s: the build has that source, and no start names it', async (_what, branch) => {
      await running();
      setSources({ src1: { url: SMDB }, src2: { url: FORK, branch } });
      h.clones = true;
      await save({ source: 'src2', ...PLAIN });
      await build();
      expect(sourceManager.getSource('src2')?.branch).toBe('main');
      const r = await apply();
      expect(r).toMatchObject({ success: true });
      expect(r).not.toHaveProperty('notApplied');
      expect(outcome()).toMatch(APPLIED);
      expect(stored().pendingApply).toBeUndefined();
      await online();
      await needs({}, { need: 'none', because: [], waits: false });
      await needs({ settings: { LOG_LEVEL: 'warn' } }, START);
    }, LONG);

    it('its address is changed while the clone runs: the next build is still needed', async () => {
      await running();
      setSources({ src1: { url: SMDB, branch: '' } });
      h.clones = true;
      h.onClone = () => { h.onClone = null; sourceManager.updateSource('src1', { url: FORK }); };
      await build();
      expect(sourceManager.getSource('src1')?.url).toBe(FORK);
      expect(await apply()).toMatchObject({ success: true, notApplied: ['the changed source (press Build, then Restart)'] });
    }, LONG);
  });

  it('two reasons are both named', async () => {
    await running();
    await save({ source: 'src2', webAuth: 'public', ...PLAIN });
    const { notApplied } = await apply();
    expect([...(notApplied ?? [])].sort()).toEqual(['the changed source (press Build, then Restart)', 'who can open the web page (press Build, then Restart)']);
  }, LONG);

  it('a stopped bot without a mark: its Start names it and sets the mark', async () => {
    await stopped();
    await save({ webAuth: 'public' });
    expect(stored().pendingApply).toBeUndefined();
    const entry = 'who can open the web page (press Build, then Restart)';
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true, notApplied: [entry] });
    expect(outcome()).toContain(`B1 was started. ${RUNS_WITHOUT(entry)}.`);
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('a start that built by itself names nothing', async () => {
    await running();
    await save({ webAuth: 'public', source: 'src2', ...PLAIN });
    for (const name of builtImages()) delete fake.images[name];
    const from = fake.calls.length;
    const r = await containerManager.restartBot('b1');
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toHaveLength(1);
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('an Update brings it in', async () => {
    await running();
    await save({ webAuth: 'public', ...PLAIN });
    const r = await containerManager.pullAndRebuild('b1');
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
    await online();
  }, LONG);

  it('no x-dbm-built, and a mark stood before the start: the outcome claims nothing, and the mark stays until a build', async () => {
    await running();
    await save(PLAIN);
    forgetBuilt();
    expect(stored().pendingApply).toBe(true);
    const told = `C${UNBUILT.slice(1)}.`;
    for (const [run, says] of [[apply, 'B1 was started.'], [() => containerManager.restartBot('b1'), 'B1 was restarted.']] as const) {
      const r = await run();
      expect(r).toMatchObject({ success: true, warning: UNBUILT });
      for (const inner of ['notApplied', 'unconfirmed']) expect(r).not.toHaveProperty(inner);
      expect(outcome()).toContain(`${says} ${told}`);
      expect(outcome()).not.toMatch(/waiting change|not applied/);
      expect(environment().LOG_LEVEL).toBe('debug');
      expect(stored().pendingApply).toBe(true);
    }
    await build();
    expect(await apply()).not.toHaveProperty('warning');
    expect(outcome()).toMatch(APPLIED);
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('no x-dbm-built, a mark, and a change that a start leaves out: that one is named, and the rest is not claimed', async () => {
    await running();
    await save({ ...PLAIN, settings: { ...PLAIN.settings, ...SITE } });
    forgetBuilt();
    const site = 'the dev site (press Build, then Restart)';
    expect(await apply()).toMatchObject({ success: true, notApplied: [site], warning: `${RUNS_WITHOUT(site)}; ${UNBUILT}` });
    expect(outcome()).toContain(NOT_ALL);
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('no x-dbm-built and no mark: nothing is said and no mark is set', async () => {
    await running();
    forgetBuilt();
    const r = await containerManager.restartBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    expect(outcome()).toMatch(/^B1 was restarted\./);
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  describe('a change that is saved while the start runs, after the start looked at the stores', () => {
    const RUNS_SINCE = (entry: string) => `The bot is running, but these changes were saved while it started and were not applied: ${entry}`;
    /** Saves during the next up; the routes write the stores before their first await. */
    const saveAtUp = (change: Changes) => {
      const saves: Array<Promise<void>> = [];
      fake.onUp = () => { fake.onUp = null; saves.push(save(change)); };
      return async () => { expect(saves).toHaveLength(1); await saves[0]; };
    };
    const during: Array<[string, Setup, Changes, string]> = [
      ['the last value of the dev site', { vars: { CLIENT_ID: SITE.CLIENT_ID, DEVS: SITE.DEVS } }, { settings: { DISCORD_CLIENT_SECRET: SITE.DISCORD_CLIENT_SECRET } }, 'the dev site (press Build, then Restart)'],
      ['a name in the compose file', { compose: NAMED, vars: NAMES }, { settings: { FLAVOUR: 'sour' } }, 'FLAVOUR in the compose file (press Build, then Restart)'],
      ['who can open the web page, a ready image', { image: true }, { webAuth: 'public' }, 'who can open the web page (press Build, then Restart)'],
      ['the source', {}, { source: 'src2' }, 'the changed source (press Build, then Restart)'],
    ];

    it.each(during)('%s: the Apply and the Restart name it, the mark stays, and a build brings it in', async (_what, setup, change, entry) => {
      for (const [run, says] of [[apply, NOT_ALL], [() => containerManager.restartBot('b1'), 'B1 was restarted.']] as const) {
        reset();
        setSources({ src1: { url: SMDB }, src2: { url: FORK } });
        fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
        await running(setup);
        await save(PLAIN);
        const saved = saveAtUp(change);
        expect(await run()).toMatchObject({ success: true, notApplied: [entry], warning: RUNS_SINCE(entry) });
        await saved();
        expect(outcome()).toContain(`${says} ${RUNS_SINCE(entry)}.`);
        expect(outcome()).not.toMatch(APPLIED);
        expect(stored().pendingApply).toBe(true);
      }
      await build();
      expect(await apply()).not.toHaveProperty('notApplied');
      expect(outcome()).toMatch(APPLIED);
      expect(stored().pendingApply).toBeUndefined();
    }, LONG);

    it('beside one that the start named already: each is named once', async () => {
      await running();
      await save({ webAuth: 'public', ...PLAIN });
      const saved = saveAtUp({ source: 'src2' });
      const [web, source] = ['who can open the web page (press Build, then Restart)', 'the changed source (press Build, then Restart)'];
      expect(await apply()).toMatchObject({ notApplied: [web, source], warning: `${RUNS_WITHOUT(web)}; ${RUNS_SINCE(source)}` });
      await saved();
      expect(stored().pendingApply).toBe(true);
    }, LONG);

    const IN_FILE = (names: string) => `${names} in the compose file (press Build, then Restart)`;
    const IN_PART = (names: string) => `${names}, saved only in part (save them again)`;
    const setting = (name: string, value: string) => () => save({ settings: { [name]: value } });
    /** A save that was cut after the env store. */
    const cut = (name: string, value: string) => () => envManager.setEnvVars('b1', { [name]: value });
    const names: Array<[string, () => unknown, () => unknown, string[], string[]]> = [
      ['a second name of the compose file', setting('FLAVOUR', 'sour'), setting('MOOD', 'wild'), [IN_FILE('FLAVOUR')], [IN_FILE('MOOD')]],
      ['a listed name gets another value', () => save({ settings: { FLAVOUR: 'sour', MOOD: 'wild' } }), setting('MOOD', 'odd'), [IN_FILE('FLAVOUR, MOOD')], []],
      ['a listed name is set back', () => save({ settings: { FLAVOUR: 'sour', MOOD: 'wild' } }), setting('MOOD', 'calm'), [IN_FILE('FLAVOUR, MOOD')], []],
      ['a second setting is saved only in part', cut('LOG_LEVEL', 'debug'), cut('PREFIX', '!'), [IN_PART('LOG_LEVEL')], [IN_PART('PREFIX')]],
      ['a listed name is saved again, only in part', setting('FLAVOUR', 'sour'), cut('FLAVOUR', 'bitter'), [IN_FILE('FLAVOUR')], []],
      ['a listed name was saved only in part and is saved whole', cut('FLAVOUR', 'sour'), setting('FLAVOUR', 'sour'), [IN_PART('FLAVOUR')], []],
    ];

    it.each(names)('%s: only what the start had not listed is told as saved since, no name stands twice, and the mark stays', async (_what, before, during, listed, since) => {
      await running({ compose: NAMED, vars: { ...NAMES, LOG_LEVEL: 'info' } });
      await save({ settings: { COLOUR: 'red' } });
      await before();
      let done: unknown;
      fake.onUp = () => { fake.onUp = null; done = during(); };
      const r = await apply();
      await done;
      expect(fake.onUp).toBeNull();
      expect(r.notApplied).toEqual([...listed, ...since]);
      expect(r.warning).toBe([RUNS_WITHOUT(listed[0]), ...since.map(RUNS_SINCE)].join('; '));
      expect(stored().pendingApply).toBe(true);
    }, LONG);

    it('a name of the compose file that was saved whole and then only in part before the start: it is named once, to be saved again', async () => {
      await running({ compose: NAMED, vars: NAMES });
      await save({ settings: { FLAVOUR: 'sour' } });
      cut('FLAVOUR', 'bitter')();
      expect(await apply()).toMatchObject({ notApplied: [IN_PART('FLAVOUR')], warning: RUNS_WITHOUT(IN_PART('FLAVOUR')) });
      await save({ settings: { FLAVOUR: 'bitter' } });
      expect(await apply()).toMatchObject({ notApplied: [IN_FILE('FLAVOUR')] });
      expect(stored().pendingApply).toBe(true);
    }, LONG);

    it.each([
      ['a change that the file tells of',{ settings: SITE }, ['the dev site (press Build, then Restart)']],
      ['a change that only the mark tells of', PLAIN, undefined],
    ] as Array<[string, Changes, string[] | undefined]>)('no x-dbm-built and no mark before the start, %s: the outcome says that it is not confirmed, and the mark stays', async (_what, change, notApplied) => {
      await running();
      forgetBuilt();
      const saved = saveAtUp(change);
      const r = await containerManager.restartBot('b1');
      await saved();
      expect(r.notApplied).toEqual(notApplied);
      expect(r.warning).toBe([...(notApplied ? [RUNS_SINCE(notApplied[0])] : []), UNBUILT].join('; '));
      expect(stored().pendingApply).toBe(true);
    }, LONG);
  });

  it('buildReasonsOf gives the reasons the check gives, and asks docker for nothing', async () => {
    await running();
    await save({ source: 'src2', webAuth: 'public' });
    fake.silent = ['ps', 'image', 'container', 'inspect'];
    const from = fake.calls.length;
    const reasons: string[] = await containerManager.buildReasonsOf('b1');
    expect(fake.calls.slice(from)).toEqual([]);
    fake.silent = [];
    expect([...reasons].sort()).toEqual(['source', 'web']);
    const { body } = await check({});
    expect([...body.because].sort()).toEqual(['source', 'web']);
  }, LONG);
});

// ─── A fact that cannot be read now ───

describe('the table of fix5.md: each fact that tells what only a build brings in, by its answers', () => {
  const PRESS = '(press Build, then Restart)';
  const RUNS_SINCE = (entry: string) => `The bot is running, but these changes were saved while it started and were not applied: ${entry}`;
  const cannot = (what: string, why: string) => `can't confirm ${what}: ${why}`;
  const RUNS_SOURCE = 'that B1 runs the code of its source';
  const IN_USE = 'that every saved change is in use';
  const PLACE = 'that B1 keeps its data where its settings say';
  const WHOLE = 'that every setting is saved whole';
  const MOUNTS = 'that the config file mounts are those of the last build';
  const TEXTS = "that the settings files which are off have the repository's own text";
  const lost = (key: string) => `the stored value of ${key} no longer decrypts`;
  const [ENV, FILES] = ['the env store does not read', 'the store of the settings files does not read'];
  const NO_RECORD = cannot(IN_USE, `no build has recorded what it used ${PRESS}`);

  const inEnv = (name: string) => path.join(envFolder, name);
  const damage = (name: string) => () => fs.writeFileSync(inEnv(name), '{');
  /** The env store keeps a value of this setting that no longer decrypts. */
  const lose = (key: string) => () => {
    const store = JSON.parse(fs.readFileSync(inEnv('storage.json'), 'utf-8'));
    delete store.vars[key];
    store.encrypted[key] = 'v2:00:00:00';
    fs.writeFileSync(inEnv('storage.json'), JSON.stringify(store));
  };
  const putPlatform = (text: string) => {
    const file = path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const putCompose = (text: string) => () => fs.writeFileSync(deployedCompose(), text);
  /** The file on the host that the compose of the repository binds. */
  const templated = () => path.join(h.dir, h.mode === 'casaos' ? path.join('DATA', 'AppData', 'b1') : path.join('bots', 'b1'), 'settings.json');
  const RECORD = 'deliveredConfig.json';
  const [DAMAGED, GONE] = ['the record of the delivered files does not read', 'the record of the delivered files is gone'];
  const UNKNOWN = cannot(`that ${P} holds the repository's own text`, 'the record of the delivered files was lost. Turn the file on and save, turn it off again, then Build');
  const dropRecord = () => fs.rmSync(inEnv(RECORD));
  /** The host has the text A, which a start delivered over the repository's own, and the file is off again. */
  const offAfterDelivery = async () => {
    await save({ files: [{ path: P, enabled: true }] });
    expect(await apply()).toMatchObject({ success: true });
    await online();
    expect(fs.readFileSync(templated(), 'utf-8')).toBe('A');
    await save({ files: [{ path: P, enabled: false }] });
  };
  const bound: Setup = { compose: BINDS, files: [file({ enabled: false })] };

  /**
   * `make` runs during the up, or before the start with `before`. `reasons`: of the check, of buildReasonsOf and of the start.
   * `left`, `told`: the entries and the sentences of the start; without both the mark goes. `refused`: what the check answers in place of a need.
   */
  interface Cell { answer: string; bot?: Setup; mode?: 'casaos'; prepare?: () => unknown; make?: () => unknown; before?: true; reasons?: string[]; left?: string; told?: string[]; refused?: string }
  const sourceGone = () => setSources({ src2: { url: FORK } });
  const NOT_LISTED = 'The source of this instance is not in the source list';
  const facts: Record<string, Cell[]> = {
    'the source': [
      { answer: 'a value: the one of the build' },
      { answer: 'a value: another one', make: () => save({ source: 'src2' }), reasons: ['source'], left: `the changed source ${PRESS}` },
      { answer: 'none by design: a ready image', bot: { image: true } },
      { answer: 'not read: it is not in the list', make: sourceGone, told: [cannot(RUNS_SOURCE, "the source is not in the manager's list")], refused: NOT_LISTED },
      { answer: 'not read: it was not in the list before the start either', make: sourceGone, before: true, told: [cannot(RUNS_SOURCE, "the source is not in the manager's list")], refused: NOT_LISTED },
      { answer: 'not read: the list does not read', make: () => fs.writeFileSync(path.join(h.dir, 'sources.json'), '{'), told: [cannot(RUNS_SOURCE, 'the list of sources does not read')], refused: 'The source registry (sources.json) cannot be read' },
    ],
    'the place of the data': [
      { answer: 'a value: the one of the build', bot: { database: true } },
      { answer: 'a value: another one', make: () => save({ settings: { DATA_BACKEND: 'postgres' } }), reasons: ['place'], left: `where the bot keeps its data ${PRESS}` },
      { answer: 'none by design: no managed database', bot: { image: true } },
      { answer: 'not read: the address does not decrypt', bot: { database: true }, make: lose('DATA_BACKEND_URL'), told: [cannot(PLACE, lost('DATA_BACKEND_URL'))] },
      {
        answer: 'not read: the env store does not read', bot: { database: true }, make: damage('storage.json'), refused: 'cannot be read',
        told: [cannot(WHOLE, ENV), cannot('whether B1 should have a dev site', ENV), cannot(PLACE, ENV), cannot('that the compose file has the saved value of WEBUI_USER, WEBUI_PASSWORD', ENV)],
      },
    ],
    'the names in the text of the compose file': [
      { answer: 'a value: the one of the build', bot: { compose: NAMED, vars: NAMES } },
      { answer: 'a value: another one', bot: { compose: NAMED, vars: NAMES }, make: () => save({ settings: { FLAVOUR: 'sour' } }), reasons: ['names'], left: `FLAVOUR in the compose file ${PRESS}` },
      { answer: 'not read: the value does not decrypt', bot: { compose: LABELLED, vars: LOGINS }, make: lose('WEBUI_PASSWORD'), told: [cannot('that the compose file has the saved value of WEBUI_PASSWORD', lost('WEBUI_PASSWORD'))] },
    ],
    "the repository's own text of a settings file": [
      { answer: 'a value: the one of the repository', bot: bound },
      { answer: 'a value: the one delivered last', bot: bound, prepare: offAfterDelivery, before: true, reasons: ['files'], left: `the repository's own text of ${P} ${PRESS}` },
      { answer: 'none by design: the compose binds no file', bot: { files: [file({ enabled: false })] } },
      { answer: 'not read: the record of the delivered files', bot: bound, prepare: offAfterDelivery, make: damage(RECORD), before: true, told: [cannot(TEXTS, DAMAGED)] },
      { answer: 'not read: the record of the delivered files is gone', bot: bound, prepare: offAfterDelivery, make: dropRecord, before: true, told: [cannot(TEXTS, GONE)] },
      ...([['does not read', damage(RECORD)], ['is gone', dropRecord]] as Array<[string, () => void]>).flatMap(([what, lose]) => (['docker', 'casaos'] as const).flatMap((mode): Cell[] => {
        const cell = { bot: bound, ...(mode === 'casaos' ? { mode } : {}), prepare: offAfterDelivery, before: true as const };
        return [
          { ...cell, answer: `not read: a build found that the record ${what}, and the host has another text (${mode} mode)`, make: () => { lose(); return build(); }, told: [UNKNOWN] },
          { ...cell, answer: `a value: a build found that the record ${what}, and the host has the text of the repository (${mode} mode)`, make: () => { fs.writeFileSync(templated(), 'template'); lose(); return build(); } },
        ];
      })),
      { answer: 'not read: a record of another shape', bot: bound, prepare: offAfterDelivery, make: () => fs.writeFileSync(inEnv(RECORD), '{"x":1}'), before: true, told: [cannot(TEXTS, DAMAGED)] },
      {
        answer: 'not read: the text on the host', bot: bound, prepare: offAfterDelivery, before: true, told: [cannot(TEXTS, `the text of ${P} on the host does not read`)],
        make: () => { fs.rmSync(templated()); fs.mkdirSync(templated()); },
      },
      { answer: 'not read: the store of the settings files', bot: bound, make: damage('configFiles.json'), told: [cannot(MOUNTS, FILES), cannot(TEXTS, FILES)] },
    ],
    'the settings that stand apart': [
      { answer: 'a value: both copies the same', bot: { vars: { LOG_LEVEL: 'info' } } },
      { answer: 'a value: two copies that differ', make: () => envManager.setEnvVars('b1', { PREFIX: '!' }), left: 'PREFIX, saved only in part (save them again)' },
      { answer: 'none by design: the mode key of an adopted main', bot: { database: true }, prepare: () => patchRecord({ envVars: { LOG_LEVEL: 'debug' } }) },
      { answer: 'not read: a copy does not decrypt', make: lose('LOG_LEVEL'), told: [cannot(WHOLE, lost('LOG_LEVEL'))] },
    ],
    'x-dbm-built': [
      { answer: 'a value' },
      { answer: 'not read: there is none', make: () => forgetBuilt(), told: [NO_RECORD] },
      { answer: 'not read: a damaged one, before the start', make: () => forgetBuilt('damaged'), before: true, told: [NO_RECORD] },
    ],
    'the deployed compose file': [
      { answer: 'not read: it is gone', make: () => fs.rmSync(deployedCompose()), told: [cannot(IN_USE, 'the deployed compose file is gone')] },
      { answer: 'a value: it was gone before the start, which built first', make: () => fs.rmSync(deployedCompose()), before: true },
      ...[{}, { before: true as const }].map((when): Cell => ({
        ...when, answer: `not read: on CasaOS the platform's file is gone ${when.before ? 'before the start' : 'during the up'}, and the bot's own copy is there`, mode: 'casaos',
        make: () => { fs.rmSync(deployedCompose()); expect(fs.existsSync(botCompose())).toBe(true); }, told: [cannot(IN_USE, 'the deployed compose file is gone')],
      })),
      { answer: "a value: in docker mode a file that is no compose file stands in the platform's folder", make: () => { putPlatform('services: ['); } },
      { answer: 'not read: it cannot be read', make: () => { fs.rmSync(deployedCompose()); fs.mkdirSync(deployedCompose()); }, told: [cannot(IN_USE, 'the deployed compose file cannot be read')] },
      { answer: 'not read: it does not parse', make: putCompose('services: ['), told: [cannot(IN_USE, 'the deployed compose file does not parse')] },
      ...['', 'just a text', 'x-dbm-built:\n  web: auto\n  names: {}\n', 'services: {}\n', 'services: [app]\n'].flatMap(text => (['docker', 'casaos'] as const).map(mode => ({
        answer: `not read: it has no services (${JSON.stringify(text)}, ${mode} mode)`, ...(mode === 'casaos' ? { mode } : {}), make: putCompose(text), told: [cannot(IN_USE, 'the deployed compose file has no services')],
      }))),
      {
        answer: 'not read: on CasaOS it is of another bot', mode: 'casaos', told: [cannot(IN_USE, 'the deployed compose file is not of this bot')],
        make: () => { fs.rmSync(botCompose()); putCompose(YAML.stringify({ ...deployed(), services: { app: { image: IMAGE } } }))(); },
      },
    ],
    'the dev site': [
      { answer: 'a value: the one of the build', bot: withSite },
      { answer: 'a value: another one', make: () => save({ settings: SITE }), reasons: ['site'], left: `the dev site ${PRESS}` },
      { answer: 'none by design: turned off, while its secret does not decrypt', bot: { ...withSite, devSiteChoice: 'off' }, make: lose('DISCORD_CLIENT_SECRET') },
      { answer: 'not read: the client secret does not decrypt', bot: withSite, make: lose('DISCORD_CLIENT_SECRET'), told: [cannot('whether B1 should have a dev site', lost('DISCORD_CLIENT_SECRET'))] },
      { answer: 'not read: the update token does not decrypt', bot: withSite, make: () => patchRecord({ updateToken: 'v2:00:00:00' }), told: [cannot('whether B1 should have a dev site', 'the manager holds no readable update token of this bot')] },
    ],
    'the mounts of the settings files': [
      { answer: 'a value: those of the build', bot: { files: [file()] } },
      { answer: 'a value: others', make: () => save({ files: [file({ enabled: false })] }).then(() => configFileManager.setBuiltMounts('b1', [`${P}:default`])), before: true, reasons: ['mounts'], left: `config file mounts changed since the last build ${PRESS}` },
      { answer: 'not read: the store of the settings files', make: damage('configFiles.json'), told: [cannot(MOUNTS, FILES)] },
    ],
  };
  const REASONS: Array<[RegExp, string]> = [[/^who can open/, 'web'], [/^the changed source/, 'source'], [/^the dev site/, 'site'], [/^where the bot keeps/, 'place'], [/in the compose file/, 'names'], [/^the repository's own text/, 'files'], [/^config file mounts/, 'mounts']];

  /** The answers of the three doors to one state of the bot, which was "Not applied" before the start. */
  async function doors(cell: Cell) {
    h.mode = cell.mode ?? 'docker';
    repoFile('settings.json', 'template');
    await running(cell.bot);
    await cell.prepare?.();
    await save({ settings: { COLOUR: 'red', LOG_LEVEL: 'debug' } });
    if (cell.answer.includes('adopted')) patchRecord({ envVars: { COLOUR: 'red', LOG_LEVEL: 'debug' } });
    expect(stored().pendingApply).toBe(true);
    let made: unknown;
    if (cell.before) await cell.make?.();
    else fake.onUp = () => { fake.onUp = null; made = cell.make?.(); };
    const r = await apply();
    await made;
    expect(fake.onUp).toBeNull();
    const told = outcome();
    const marked = stored().pendingApply === true;
    await online();
    const { status, body } = await check({});
    const starts = [...(r.notApplied ?? []).flatMap(entry => REASONS.filter(([text]) => text.test(entry)).map(([, reason]) => reason)), ...(/can't confirm/.test(r.warning ?? '') ? ['unbuilt'] : [])];
    return { r, told, marked, status, body, start: starts, reasonsOf: await containerManager.buildReasonsOf('b1') };
  }

  describe.each(Object.entries(facts))('%s', (_fact, cells) => {
    it.each(cells.map(cell => [cell.answer, cell] as const))('%s', async (_answer, cell) => {
      const { r, told, marked, status, body, start, reasonsOf } = await doors(cell);
      const reasons = [...(cell.reasons ?? []), ...(cell.told ? ['unbuilt'] : [])];
      expect({ start, reasonsOf }).toEqual({ start: reasons, reasonsOf: reasons });
      if (cell.refused) expect([status, body.error]).toEqual([409, expect.stringContaining(cell.refused)]);
      else expect([status, body.because]).toEqual([200, reasons]);

      expect(r.success).toBe(true);
      expect(r.notApplied).toEqual(cell.left ? [cell.left] : undefined);
      const warnings = [...(cell.left ? [(cell.before ? RUNS_WITHOUT : RUNS_SINCE)(cell.left)] : []), ...(cell.told ?? [])];
      expect(r.warning).toBe(warnings.length > 0 ? warnings.join('; ') : undefined);
      expect(marked).toBe(warnings.length > 0);
      if (warnings.length === 0) expect(told).toMatch(APPLIED);
      else {
        expect(told).not.toMatch(APPLIED);
        expect(told).toContain(`${cell.left ? NOT_ALL : 'B1 was started.'} ${warnings[0].charAt(0).toUpperCase()}${warnings[0].slice(1)}`);
      }
    }, LONG);

    it('the check, a start and buildReasonsOf give the same reasons for every answer', async () => {
      for (const cell of cells) {
        reset();
        setSources({ src1: { url: SMDB }, src2: { url: FORK } });
        fake.images[IMAGE] = { id: 'sha256:example', digests: [] };
        const { status, body, start, reasonsOf } = await doors(cell);
        expect(start, cell.answer).toEqual(reasonsOf);
        if (status === 200) expect(body.because, cell.answer).toEqual(reasonsOf);
        else expect(reasonsOf, cell.answer).toEqual(['unbuilt']);
      }
    }, 5 * LONG);
  });

  it('the source deleted after a save, then Apply: the mark stays, nothing is told as applied, and a build of the source that is back ends it', async () => {
    await running();
    await save({ source: 'src2', ...PLAIN });
    expect(await sourceManager.deleteSource('src2')).toBe(true);
    const sentence = cannot(RUNS_SOURCE, "the source is not in the manager's list");
    for (const [run, says] of [[apply, 'B1 was started.'], [() => containerManager.restartBot('b1'), 'B1 was restarted.'], [apply, 'B1 was started.']] as const) {
      expect(await run()).toEqual(expect.objectContaining({ success: true, warning: sentence }));
      expect(outcome()).toContain(`${says} C${sentence.slice(1)}.`);
      expect(outcome()).not.toMatch(APPLIED);
      expect(stored().pendingApply).toBe(true);
    }
    setSources({ src1: { url: SMDB }, src2: { url: FORK } });
    expect(await apply()).toMatchObject({ notApplied: [`the changed source ${PRESS}`] });
    await build();
    expect(await apply()).not.toHaveProperty('warning');
    expect(outcome()).toMatch(APPLIED);
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('a bot without the mark: the start tells what it cannot confirm, and sets no mark', async () => {
    await running();
    sourceGone();
    const sentence = cannot(RUNS_SOURCE, "the source is not in the manager's list");
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true, warning: sentence });
    expect(outcome()).toContain(`B1 was restarted. C${sentence.slice(1)}.`);
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('the source of the request stands beside a fact that does not read, once, and no question is asked', async () => {
    await running({ compose: LABELLED, vars: LOGINS });
    lose('WEBUI_PASSWORD')();
    await needs({ source: 'src2' }, { need: 'build', because: ['source', 'unbuilt'], version: 'newest', asks: [] });
    // A save that writes the value again leaves nothing that does not read.
    await needs({ settings: { WEBUI_PASSWORD: LOGINS.WEBUI_PASSWORD } }, START);
  }, LONG);

  it.each([['damaged', DAMAGED, damage(RECORD), '{'], ['missing', GONE, dropRecord, null]] as Array<[string, string, () => void, string | null]>)('a start with another file that is on makes no record in place of a %s one of the delivered files, so the next one still tells it', async (_what, why, lose, kept) => {
    const other = '/app/other.json';
    repoFile('settings.json', 'template');
    repoFile('other.json', 'template');
    await running({ compose: `${BINDS}      - ./other.json:${other}\n`, files: [file({ enabled: false }), file({ path: other, body: 'O' })] });
    await offAfterDelivery();
    expect(stored().pendingApply).toBe(true);
    lose();
    for (let i = 0; i < 2; i++) {
      expect(await apply()).toMatchObject({ success: true, warning: cannot(TEXTS, why) });
      expect(outcome()).not.toMatch(APPLIED);
      expect(stored().pendingApply).toBe(true);
    }
    expect(fs.readFileSync(path.join(path.dirname(templated()), 'other.json'), 'utf-8')).toBe('O');
    expect(fs.existsSync(inEnv(RECORD)) ? fs.readFileSync(inEnv(RECORD), 'utf-8') : null).toBe(kept);
  }, LONG);

  describe('a build that finds the record of the delivered files lost', () => {
    /** An Apply that cannot tell whose text the host has. */
    const applyTells = async () => {
      expect(await apply()).toMatchObject({ success: true, warning: UNKNOWN });
      expect(outcome()).toContain(`B1 was started. C${UNKNOWN.slice(1)}.`);
      expect(outcome()).not.toMatch(APPLIED);
      expect(stored().pendingApply).toBe(true);
      await online();
    };
    const applyEnds = async () => {
      expect(await apply()).not.toHaveProperty('warning');
      expect(outcome()).toMatch(APPLIED);
      expect(stored().pendingApply).toBeUndefined();
    };
    const hostText = () => fs.readFileSync(templated(), 'utf-8');

    it.each(['docker', 'casaos'] as const)('the record does not read, Build, then Apply: the mark stays after every build, the text of the host is left alone, and the way that the sentence names ends it (%s mode)', async (mode) => {
      h.mode = mode;
      repoFile('settings.json', 'template');
      await running(bound);
      await offAfterDelivery();
      damage(RECORD)();
      for (let i = 0; i < 2; i++) {
        await build();
        expect(hostText()).toBe('A');
        await applyTells();
      }
      await save({ files: [{ path: P, enabled: true }] });
      expect(await apply()).toMatchObject({ success: true });
      await online();
      await save({ files: [{ path: P, enabled: false }] });
      await build();
      expect(hostText()).toBe('template');
      await applyEnds();
      expect(await containerManager.buildReasonsOf('b1')).toEqual([]);
    }, LONG);

    it.each(['docker', 'casaos'] as const)('another file is on: neither its delivery by the build nor the one by a start hides it (%s mode)', async (mode) => {
      h.mode = mode;
      const other = '/app/other.json';
      repoFile('settings.json', 'template');
      await running({ compose: BINDS, files: [file({ enabled: false }), file({ path: other, body: 'O' })] });
      await offAfterDelivery();
      damage(RECORD)();
      await build();
      for (let i = 0; i < 2; i++) await applyTells();
      expect(fs.readFileSync(configHostFile(other), 'utf-8')).toBe('O');
    }, LONG);

    it('the file is removed from the list: it is told all the same', async () => {
      repoFile('settings.json', 'template');
      await running(bound);
      await offAfterDelivery();
      await save({ removedFiles: [P] });
      damage(RECORD)();
      await build();
      await applyTells();
    }, LONG);

    it('the file is on and the build cannot deliver it: once it is off, it is told', async () => {
      repoFile('settings.json', 'template');
      await running(bound);
      await save({ files: [{ path: P, enabled: true }] });
      fs.writeFileSync(templated(), 'written by the bot');
      damage(RECORD)();
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: false });
      await save({ files: [{ path: P, enabled: false }] });
      await build();
      expect(hostText()).toBe('written by the bot');
      await applyTells();
      fs.writeFileSync(templated(), 'template');
      await applyEnds();
    }, LONG);

    it('a bound file that is no settings file is not told', async () => {
      repoFile('settings.json', 'template');
      repoFile('seed.db', 'seed');
      await running({ ...bound, compose: `${BINDS}      - ./seed.db:/app/seed.db\n` });
      fs.writeFileSync(path.join(path.dirname(templated()), 'seed.db'), 'grown');
      await save(PLAIN);
      damage(RECORD)();
      await build();
      await applyEnds();
    }, LONG);
  });

  it.each((['docker', 'casaos'] as const).flatMap(mode => [
    ['the env store does not read', mode, damage('storage.json'), 'cannot be read'], ['a stored value does not decrypt', mode, lose('LOG_LEVEL'), 'no longer decrypt'],
  ] as Array<[string, 'docker' | 'casaos', () => void, string]>))('%s before the start: the start fails before it looks, says why, and the mark stays (%s mode)', async (_what, mode, make, why) => {
    h.mode = mode;
    await running();
    await save(PLAIN);
    make();
    const before = app();
    const r = await apply();
    expect(r).toMatchObject({ success: false, error: expect.stringContaining(why) });
    expect(r.error).not.toContain("can't confirm that");
    expect(outcome()).toContain(why);
    expect(outcome()).not.toMatch(APPLIED);
    expect(app()).toBe(before);
    expect(stored().pendingApply).toBe(true);
    expect(await containerManager.buildReasonsOf('b1')).toEqual(['unbuilt']);
  }, LONG);

  it.each([
    ['does not parse', () => putCompose('services: [')()],
    ['has no services', () => putCompose('services: {}\n')()],
    ['is of another bot', () => { fs.rmSync(botCompose()); putCompose(YAML.stringify({ services: { app: { image: IMAGE } } }))(); }],
  ])("the third difference that is meant: a stopped bot on CasaOS whose platform file %s needs nothing for a save, because its next start builds", async (_what, make) => {
    h.mode = 'casaos';
    await stopped();
    make();
    await needs({}, { need: 'none', because: [] });
    expect(await containerManager.buildReasonsOf('b1')).toEqual(['unbuilt']);
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toHaveLength(1);
    expect(await containerManager.buildReasonsOf('b1')).toEqual([]);
  }, LONG);

  it('a file that the compose binds from outside and whose text does not decrypt: whether its mount changes cannot be told, and a save that needs a build for it is refused', async () => {
    await running({ compose: `${APP}    volumes:\n      - /etc/shared/settings.json:${P}:ro\n`, files: [file({ defaultHash: configFileManager.textHash('A') })] });
    const store = JSON.parse(fs.readFileSync(inEnv('configFiles.json'), 'utf-8'));
    store.files[0].body = 'v2:00:00:00';
    fs.writeFileSync(inEnv('configFiles.json'), JSON.stringify(store));
    expect(await check({})).toMatchObject({ status: 409, body: { success: false, error: expect.stringContaining(`the stored text of ${P} no longer decrypts`) } });
    expect(await containerManager.buildReasonsOf('b1')).toEqual(['unbuilt']);
    const r = await containerManager.restartBot('b1');
    expect(r.warning).toContain(cannot(MOUNTS, `the stored text of ${P} no longer decrypts`));
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('the record of the bots does not read at the end of an Apply: nothing is told as applied, and the mark stands', async () => {
    await running();
    await save(PLAIN);
    let whole = '';
    fake.onUp = () => { fake.onUp = null; whole = fs.readFileSync(registryFile, 'utf-8'); fs.writeFileSync(registryFile, '{'); };
    const r = await apply();
    // The reason stands once, in the sentence on the status in front of it.
    expect(r.warning).toMatch(new RegExp(`The instance registry \\(instances\\.json\\) cannot be read, .*; can't confirm ${IN_USE};`));
    expect(await containerManager.buildReasonsOf('b1')).toEqual(['unbuilt']);
    fs.writeFileSync(registryFile, whole);
    expect(stored().pendingApply).toBe(true);
    expect(stored().lastWork?.text ?? '').not.toMatch(APPLIED);
  }, LONG);

  it('the two differences that are meant: a stopped bot whose compose file is gone, and a name of the compose file that is saved only in part', async () => {
    await stopped({ compose: NAMED, vars: NAMES });
    envManager.setEnvVars('b1', { FLAVOUR: 'sour' });
    // The save brings the record in line, so what it leaves needs the build; until then the record has the value of the build.
    await needs({}, { need: 'build', because: ['names'] });
    expect(await containerManager.buildReasonsOf('b1')).toEqual([]);
    expect(await containerManager.startBot('b1')).toMatchObject({ notApplied: ['FLAVOUR, saved only in part (save them again)'] });
    await online();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    fs.rmSync(deployedCompose());
    // Its next start builds.
    await needs({}, { need: 'none', because: [] });
    expect(await containerManager.buildReasonsOf('b1')).toEqual(['unbuilt']);
  }, LONG);
});

describe('M10-14 3: settings whose two copies differ', () => {
  const TAIL = ', saved only in part (save them again)';
  const REMOVED = ', removed only in part (add them on the Env screen and save, then remove them there)';
  const tail = (key: string) => (envManager.getEnvVars('b1')[key] === undefined ? REMOVED : TAIL);
  /** A cut between the env store and the registry leaves the first of these. */
  const apart: Array<[string, string, () => void]> = [
    ['another value in the env store', 'LOG_LEVEL', () => envManager.setEnvVars('b1', { LOG_LEVEL: 'debug' })],
    ['a value in the env store alone', 'PREFIX', () => envManager.setEnvVars('b1', { PREFIX: '!' })],
    ['a value on the record alone', 'LOG_LEVEL', () => { envManager.deleteEnvVar('b1', 'LOG_LEVEL'); }],
  ];

  it.each(apart)('%s: a start names it and the mark stands; saved again, it is in use', async (_what, key, part) => {
    await running({ vars: { LOG_LEVEL: 'info' } });
    part();
    const entry = `${key}${tail(key)}`;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true, notApplied: [entry], warning: RUNS_WITHOUT(entry) });
    expect(outcome()).toContain(entry);
    expect(stored().pendingApply).toBe(true);
    await online();
    await save({ settings: { [key]: 'warn' } });
    const r = await apply();
    expect(r).not.toHaveProperty('notApplied');
    expect(environment()[key]).toBe('warn');
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('a removal that was cut: the way that the entry names ends it', async () => {
    await running({ vars: { LOG_LEVEL: 'info' } });
    envManager.deleteEnvVar('b1', 'LOG_LEVEL');
    expect(await containerManager.restartBot('b1')).toMatchObject({ notApplied: [`LOG_LEVEL${REMOVED}`] });
    await online();
    await save({ settings: { LOG_LEVEL: 'x' } });
    await save({ removed: ['LOG_LEVEL'] });
    const r = await apply();
    expect(r).not.toHaveProperty('notApplied');
    expect(environment()).not.toHaveProperty('LOG_LEVEL');
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('all three at once: one entry for the saved ones and one for the removed one', async () => {
    await running({ vars: { LOG_LEVEL: 'info', COLOUR: 'red' } });
    envManager.setEnvVars('b1', { LOG_LEVEL: 'debug', PREFIX: '!' });
    envManager.deleteEnvVar('b1', 'COLOUR');
    const { notApplied = [] } = await containerManager.restartBot('b1');
    expect(notApplied).toHaveLength(2);
    expect(notApplied[0].endsWith(TAIL)).toBe(true);
    expect(notApplied[0].slice(0, -TAIL.length).split(', ').sort()).toEqual(['LOG_LEVEL', 'PREFIX']);
    expect(notApplied[1]).toBe(`COLOUR${REMOVED}`);
  }, LONG);

  it.each(apart)('%s: it waits for the next save, also one of the value that the env store has', async (_what, _key, part) => {
    await running({ vars: { LOG_LEVEL: 'info' } });
    part();
    const vars = envManager.getEnvVars('b1');
    const same = vars.LOG_LEVEL === undefined ? { removed: ['LOG_LEVEL'] } : { settings: { LOG_LEVEL: vars.LOG_LEVEL } };
    for (const change of [{}, same]) await needs(change, { ...START, waits: true });
  }, LONG);

  it('a value that only the env store has already is a change of a stopped bot', async () => {
    await stopped({ vars: { LOG_LEVEL: 'info' } });
    envManager.setEnvVars('b1', { LOG_LEVEL: 'debug' });
    await needs(PLAIN, { need: 'none', starts: false, waits: true, text: 'B1 does not run. It uses the changes from its next start.' });
  }, LONG);

  it('the mode key that only the env store has, on a bot whose database this manager runs, is left out', async () => {
    await running({ database: true });
    patchRecord({ envVars: {} });
    expect(envManager.getEnvVars('b1').DATA_BACKEND).toBe('postgres');
    const r = await containerManager.restartBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
    await online();
    await needs({}, { need: 'none', waits: false });
  }, LONG);
});

describe('M10-14 3: the mode key of an adopted main that joined another main again', () => {
  it('stands in the env store alone, and no start names it', async () => {
    await running();
    patchRecord({ envVars: {}, fleetJoin: { code: '', host: 'db.example.test', port: 5432, db: 'app', fp: 'f', machine: 'm', joinedAt: '2026-12-22T00:00:00.000Z' } });
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres' });
    const r = await containerManager.restartBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
    await online();
    await needs({}, { need: 'none', waits: false });
  }, LONG);
});

describe('M10-14 32, check 10: the source list cannot be read', () => {
  it('the refusal says that, and not that the source is missing from the list', async () => {
    await running();
    fs.writeFileSync(path.join(h.dir, 'sources.json'), '{');
    const { status, body } = await check({ source: 'src2' });
    expect(status).toBe(409);
    expect(body.error).toContain('The source registry (sources.json) cannot be read');
    expect(body.error).not.toContain('not in the source list');
    expect(body.error).toMatch(/Nothing was saved\.$/);
  }, LONG);
});

describe('storedHash: GET /:id/config names the stored text of each file', () => {
  const listed = async () => (await call('get', '/:id/config')).body.files as any[];

  it('the hash of the stored text, and null for a file that is not stored', async () => {
    repoFile('settings.json', '{"template":true}');
    await write({ compose: BINDS });
    expect((await listed()).find(f => f.path === P)).toMatchObject({ fromTemplate: true, storedHash: null });
    await save({ files: [file()] });
    expect((await listed()).find(f => f.path === P)).toMatchObject({ body: 'A', storedHash: configFileManager.textHash('A') });
    await save({ files: [file({ body: 'B' })] });
    expect((await listed()).find(f => f.path === P).storedHash).toBe(configFileManager.textHash('B'));
  }, LONG);

  it('a text that the route changes for display: the hash is that of the stored one', async () => {
    setSources({ src1: { url: 'https://github.com/x/open-ticket' } });
    await write();
    const general = '/app/config/general.jsonc';
    const body = '{"globalAdmins":["DISCORD_ROLE_ID","42"]}';
    await save({ files: [{ path: general, body }] });
    const shown = (await listed()).find(f => f.path === general);
    expect(shown.body).not.toBe(body);
    expect(shown.storedHash).toBe(configFileManager.textHash(body));
  }, LONG);
});

// ─── The three points that M10-14A left ───

describe('a settings file that was turned off where the compose of the repository binds it', () => {
  // Rows of the table in M10-14A's fix6.md: "valid, all files turned off" and "stale, no file on".
  const ENTRY = `the repository's own text of ${P} (press Build, then Restart)`;
  const off = file({ enabled: false });
  const host = () => fs.readFileSync(path.join(h.dir, h.mode === 'casaos' ? path.join('DATA', 'AppData', 'b1') : path.join('bots', 'b1'), 'settings.json'), 'utf-8');
  const gone: Array<[string, Changes]> = [['turned off', { files: [{ path: P, enabled: false }] }], ['removed', { removedFiles: [P] }]];

  /** The app has the text A, and the last build had the file off. */
  async function delivered(): Promise<void> {
    repoFile('settings.json', 'template');
    await running({ compose: BINDS, files: [off] });
    expect(host()).toBe('template');
    await save({ files: [{ path: P, enabled: true }] });
    expect(await apply()).toMatchObject({ success: true });
    expect(host()).toBe('A');
    await online();
  }

  const ways: Array<[string, () => Promise<any>, string]> = [
    ['Apply', apply, NOT_ALL],
    ['Restart', () => containerManager.restartBot('b1'), 'B1 was restarted.'],
    ['Stop and Start', async () => { await containerManager.stopBot('b1'); return containerManager.startBot('b1'); }, 'B1 was started.'],
  ];
  const each = [...ways.map(([way, run, says]) => [way, 'docker' as const, run, says] as const), [ways[0][0], 'casaos' as const, ways[0][1], ways[0][2]] as const];

  it.each(each)('%s names it, and the mark stays until a build put the text back (%s mode)', async (_way, mode, run, says) => {
    h.mode = mode;
    await delivered();
    await save(gone[0][1]);
    const before = app();
    expect(await run()).toMatchObject({ success: true, notApplied: [ENTRY], warning: RUNS_WITHOUT(ENTRY) });
    expect(outcome()).toContain(`${says} ${RUNS_WITHOUT(ENTRY)}.`);
    expect(outcome()).not.toMatch(APPLIED);
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(before);
    expect(host()).toBe('A');
    expect(stored()).not.toHaveProperty('filesInUse');
    expect(stored().pendingApply).toBe(true);
    await build();
    expect(host()).toBe('template');
    expect(stored().pendingApply).toBe(true);
    const r = await apply();
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(outcome()).toMatch(APPLIED);
    expect(stored().pendingApply).toBeUndefined();
    expect(stored()).not.toHaveProperty('filesInUse');
  }, LONG);

  it.each(gone)('the file is %s: this save and the next one need a build for it', async (_what, change) => {
    await delivered();
    // The compose has no build target, so no image of it names a commit and the version is asked.
    const asked = { ...BUILD('files', 'newest'), asks: ASKS_VERSION };
    await needs(change, asked);
    await save(change);
    await needs({}, asked);
    await build();
    await apply();
    await online();
    await needs({}, { need: 'none', because: [] });
  }, LONG);

  it('a file that no build and no start delivered since is not named', async () => {
    repoFile('settings.json', 'template');
    await running({ compose: BINDS, files: [off] });
    const r = await containerManager.restartBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);
});

describe('a build beside a running app whose end docker does not answer for', () => {
  // The build column of fix6.md's table: the record is stale by then, so Apply has to be offered.
  it.each([['built', {}], ['ready image', { image: true }]] as Array<[string, Setup]>)('the mark is set, and Apply brings the build in (%s)', async (_kind, setup) => {
    await running({ ...setup, files: [file()] });
    const before = app();
    const marks = stored().pendingApply;
    if (setup.image) fake.extra = (_cmd, args) => { if (args[0] === 'pull') fake.silent = ['ps']; return undefined; };
    else fake.onBuild = () => { fake.silent = ['ps']; };
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(fake.silent).toEqual(['ps']);
    Object.assign(fake, { silent: [], onBuild: null, extra: null });
    expect(marks).toBeUndefined();
    expect(stored()).toMatchObject({ status: 'running', filesInUse: { stale: true, container: before }, pendingApply: true });
    expect(await apply()).toMatchObject({ success: true });
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(before);
    expect(outcome()).toMatch(APPLIED);
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);
});

describe('a valid record whose unchanged file cannot be delivered while the up brings a new container', () => {
  // Beside "same fingerprint: valid, no save" in fix6.md's table of what is saved before files are written.
  it('the record keeps the container from before, the mark stands, and the next Apply restarts the app', async () => {
    await running({ image: true, files: [file()] });
    const before = app();
    const record = stored().filesInUse;
    expect(record).toEqual({ container: before, print: configFileManager.filesFingerprint('b1') });
    fs.rmSync(configHostFile(P));
    fs.mkdirSync(path.join(configHostFile(P), 'full'), { recursive: true });
    await save(PLAIN);
    const r = await apply();
    expect(r).toMatchObject({ success: true, notApplied: [`config files (1 not delivered: ${P})`] });
    const second = app();
    expect(second).not.toBeNull();
    expect(second).not.toBe(before);
    expect(outcome()).not.toContain('The waiting change was applied');
    expect(stored().filesInUse).toEqual(record);
    expect(stored().pendingApply).toBe(true);
    await online();

    fs.rmSync(configHostFile(P), { recursive: true });
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    expect(touched(from).some(c => !c.startsWith('up'))).toBe(true);
    expect(composeCalls(from, 'up').length).toBeGreaterThan(1);
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(second);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('A');
    expect(stored().filesInUse).toEqual({ container: app(), print: record.print });
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);
});
