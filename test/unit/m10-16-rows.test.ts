import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-16B, the rows of the add form: formRows and GET /api/sources/:id/envs against the rows of before this job, field by
// field; an add from a source whose files can't be read; and addBot of the terminal program against POST /api/bots/add.
// The real app over the manager's local socket, the real stores and source manager, and nm72-fake.ts for docker.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-16-rows-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.BOT_PORT_BIND;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, mode: 'docker' as 'docker' | 'casaos', fields: [] as unknown[],
    /** Files and folders that do not read, by path, with the code of the error. */
    unread: new Map<string, string>(),
  };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const nodePath = require('path') as typeof import('path');
  const guarded = (read: (...args: any[]) => any) => (p: unknown, ...rest: unknown[]) => {
    const code = typeof p === 'string' ? h.unread.get(nodePath.resolve(p)) : undefined;
    if (code) throw Object.assign(new Error(`${code}: '${p}'`), { code });
    return read(p, ...rest);
  };
  const wrapped = { ...real, readFileSync: guarded(real.readFileSync), readdirSync: guarded(real.readdirSync) } as typeof real;
  return { ...wrapped, default: wrapped };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  listBotContainers: async () => [],
  listBotContainersAsync: async () => [],
  listContainersByBotId: async () => [],
  listPublishedHostPorts: () => new Map(),
  checkDockerConnection: async () => true,
}));
// The address "fields" has rows with conditions, which no app of the real list has.
vi.mock('../../src/config/appCapabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/appCapabilities')>();
  return { ...real, findAppCapabilities: (url?: string | null) => (url === 'https://github.com/acme/fields' ? { wizardFields: h.fields } : real.findAppCapabilities(url)) };
});

import * as fs from 'fs';
import * as path from 'path';
import { format, inspect } from 'util';
import { logCollectors } from '../../src/build/logCollector';
import { Client, CliResponse } from '../../src/cli/client';
import * as api from '../../src/cli/tui/api';
import { APP_CAPABILITIES } from '../../src/config/appCapabilities';
import * as containerManager from '../../src/docker/containerManager';
import * as envList from '../../src/env/envList';
import * as envManager from '../../src/env/manager';
import { devSitePlace } from '../../src/instance/devSite';
import { findImageEnvHints } from '../../src/source/imageHints';
import * as sourceManager from '../../src/source/sourceManager';
import { frontingGatewayDropped } from '../../src/templates/pcsProcessing';
import type { DeploymentMode } from '../../src/types';
import { createServers } from '../../src/webui/server';
import { fake as fakeClient, noAnswer, ok, refused } from './m2-fake';
import { SMDB } from './migrate-fake';
import { fake, resetFake } from './nm72-fake';

const LONG = 60_000;
const FORM = '3f2c7a10-5b1d-4c3e-9a77-0d4f6b8e1b01';
const IMAGE = 'phasecorex/red-discordbot:latest';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN = 'MTk4Nz.Kd3Vx8.WqR5tYbN7mJ2';
const NOTHING = 'Nothing was added.';
const UNREAD = `The files of the code could not be read. ${NOTHING}`;
const HALF = `The code is not on this machine yet; get it first. ${NOTHING}`;

// ─── The sources ───

const ADDRESS: Record<string, string> = {
  src1: 'https://github.com/acme/coolbot', tickets: 'https://github.com/acme/open-ticket', fields: 'https://github.com/acme/fields', smdb: SMDB,
};
const repoOf = (id = 'src1') => path.join(h.dir, 'sources', id, 'repo');
/** A clone that ended, with these files; a file named here again replaces the one of before. */
function files(given: Record<string, string>, id = 'src1'): void {
  for (const [name, text] of Object.entries({ '.git/index': 'x', ...given })) {
    fs.mkdirSync(path.dirname(path.join(repoOf(id), name)), { recursive: true });
    fs.writeFileSync(path.join(repoOf(id), name), text);
  }
}
/** A folder where the file is expected: it is there and no read of it succeeds. */
function unreadable(name: string): void {
  fs.rmSync(path.join(repoOf(), name), { force: true });
  fs.mkdirSync(path.join(repoOf(), name));
}

const EXAMPLE = `# required
REGION=
# required
ZONE=home
# required
SELF=
# required
REF=
# required
ELSEWHERE=
# required
BLANKED=
DISCORD_TOKEN=put-your-token-here
# a colour, optional
COLOUR=red
CLIENT_ID=
`;
const COMPOSE = `services:
  bot:
    build: .
    environment:
      REGION: eu
      SELF: \${SELF}
      REF: \${SOMEWHERE}
      BLANKED: ''
      DISCORD_TOKEN: \${DISCORD_TOKEN:-}
      COLOUR: blue
      OWN: five  # required
  worker:
    image: example/worker
    environment:
      ELSEWHERE: w
      BLANKED: theirs
`;
const CODE = 'start(process.env.SCANNED, process.env.REGION);\n';

type Row = Record<string, unknown> & { key: string };
const row = (key: string, over: Record<string, unknown> = {}): Row => ({
  key, displayLabel: key, description: '', defaultValue: '', required: false, source: 'env-example', sensitive: false, autoWired: false, ...over,
});
const needed = (key: string, over: Record<string, unknown> = {}) => row(key, { description: 'required', required: true, ...over });
/** Every row of src1 as the program gave it before this job. */
const TODAY: Row[] = [
  needed('REGION', { defaultValue: 'eu' }),
  needed('ZONE', { defaultValue: 'home' }),
  needed('SELF'),
  needed('REF'),
  needed('ELSEWHERE', { defaultValue: 'w' }),
  needed('BLANKED'),
  needed('DISCORD_TOKEN', { displayLabel: 'Discord Bot Token', description: '', defaultValue: 'put-your-token-here', sensitive: true }),
  row('COLOUR', { description: 'a colour, optional', defaultValue: 'blue', advanced: true }),
  row('CLIENT_ID', { displayLabel: 'Discord Client ID' }),
  needed('OWN', { description: '', defaultValue: 'five', source: 'compose' }),
];
const SCANNED = row('SCANNED', { source: 'source' });
/** The needed rows whose value the compose of src1 settles: a text, a reference to another name, one that another service sets, one of the compose alone. */
const SET = ['REGION', 'REF', 'ELSEWHERE', 'OWN'];
const settled = (rows: Row[], keys = SET): Row[] => rows.map((r) => {
  if (!keys.includes(r.key)) return r;
  const { requiredWhen: _gone, ...rest } = r;
  return { ...rest, required: false, composeSets: true };
});
const RED: Row[] = [
  row('TOKEN', { displayLabel: 'Discord Bot Token', required: true, source: 'image', sensitive: true }),
  row('PREFIX', { displayLabel: 'Command Prefix', defaultValue: '!', required: true, source: 'image' }),
  row('OWNER', { displayLabel: 'Bot Owner ID', description: 'Your Discord user ID (optional, one-time).', source: 'image' }),
];

const GATEWAY = `x-casaos:
  main: gw
services:
  gw:
    image: example/gw
    environment:
      BACKEND_HOST: app
      BACKEND_PORT: "3000"
      USER: \${WEBUI_USER}
      PASSWORD: \${WEBUI_PASSWORD}
  app:
    image: example/app
    environment:
      APP_MODE: production
`;

/** The rows and the detection of before this job, from the function that made them then. */
function before(id: string, mode: DeploymentMode, scan = false) {
  return envList.buildWizardEnvList(repoOf(id), {
    scanSource: scan, sourceUrl: ADDRESS[id], gateway: { dropped: frontingGatewayDropped(mode, undefined), publicUrl: !!process.env.BOT_DOMAIN_BASE }, devSite: devSitePlace(mode),
  });
}
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const sourceOf = (id: string) => sourceManager.getSource(id)!;

// ─── The manager ───

const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-16-rows-${process.pid}` : path.join(h.dir, 'manager.sock');
const raw = new Client({ socketPath });
let servers: ReturnType<typeof createServers>;
let printed: string[] = [];
let frames: any[] = [];
const screen = { readyState: 1, send: (text: string) => { frames.push(JSON.parse(text)); } };

const envs = async (id = 'src1', query = ''): Promise<{ status: number; body: any }> => raw.request('GET', `/api/sources/${id}/envs${query}`);
async function rows(id = 'src1', query = ''): Promise<Row[]> {
  const { status, body } = await envs(id, query);
  expect([status, body.success]).toEqual([200, true]);
  return body.vars;
}

const realFs = await vi.importActual<typeof import('fs')>('fs');
/** Every file of the manager's folder, by its bytes and the time of its last write. */
function onDisk(dir = h.dir, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of realFs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { out[path.relative(h.dir, file)] = 'folder'; onDisk(file, out); }
    else if (entry.isFile()) out[path.relative(h.dir, file)] = `${realFs.statSync(file).mtimeMs} ${realFs.readFileSync(file, 'base64')}`;
  }
  return out;
}
/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|volume (rm|create)|network (rm|create)|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;
/** Nothing is written, docker is only asked, and no screen is told of a bot. */
async function untouched<T>(act: () => Promise<T>): Promise<T> {
  const disk = onDisk();
  const from = fake.calls.length;
  frames = [];
  const r = await act();
  expect(onDisk()).toEqual(disk);
  expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
  expect(frames.filter(f => f.type === 'bot:created')).toEqual([]);
  return r;
}

const bots = (): Record<string, any> => { try { return JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).instances; } catch { return {}; } };
const idle = (id: string) => vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 30_000, interval: 5 });

beforeAll(async () => {
  servers = createServers();
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
});
beforeEach(() => {
  resetFake();
  h.mode = 'docker';
  h.fields = [];
  h.unread.clear();
  delete process.env.BOT_DOMAIN_BASE;
  for (const left of fs.readdirSync(h.dir)) if (left !== 'manager.sock') fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  const base = { branch: 'main', lastCommitHash: 'a'.repeat(40), lastChecked: '2026-12-22T00:00:00.000Z', autoUpdate: false, composeName: null, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z' };
  const sources = Object.fromEntries(Object.entries(ADDRESS).map(([id, url]) => [id, { id, url, sourceType: 'git', ...base }]));
  const ofImage = (id: string, imageRef: string) => ({ id, url: '', sourceType: 'docker-image', imageRef, ...base });
  fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: { ...sources, img1: ofImage('img1', IMAGE), img2: ofImage('img2', 'example/unknown:1') } }));
  files({ '.env.example': EXAMPLE, 'docker-compose.yml': COMPOSE, 'src/index.js': CODE });
  printed = [];
  frames = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  (servers.wss.clients as Set<unknown>).add(screen);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const id of Object.keys(bots())) {
    await idle(id);
    containerManager.endOnlineWait(id, 'next case');
    logCollectors.remove(id);
  }
  (servers.wss.clients as Set<unknown>).delete(screen);
  delete process.env.BOT_DOMAIN_BASE;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

// ─── The cases ───

const TICKETS = { '.env.example': 'TOKEN=\n# required\nPLACE=\n', 'config/general.jsonc': '{\n  "token": "INSERT_BOT_TOKEN",\n  "serverId": "DISCORD_SERVER_ID"\n}\n' };
const FIELD = (key: string, over: Record<string, unknown> = {}) => row(key, { source: 'compose', group: 'Place', ...over });
const FIELDS: Row[] = [
  FIELD('MODE', { defaultValue: 'db' }),
  FIELD('URL', { requiredWhen: { key: 'MODE', equals: 'db' } }),
  FIELD('KEYED', { requiredWhen: { key: 'MODE', equals: ['db', 'both'] } }),
  FIELD('FOLDER', { required: true, showWhen: { key: 'MODE', equals: 'file' } }),
];
const FIELDS_COMPOSE = 'services:\n  bot:\n    build: .\n    environment:\n      URL: ${BASE}/x\n      KEYED: ${KEYED}\n      FOLDER: /data\n';
/** The compose of src1 with an error behind everything that it sets. */
const BROKEN = `${COMPOSE}  broken: [\n`;

describe('M10-16B GET /api/sources/:id/envs: the rows of before, but for the marks that the compose settles', () => {
  it('a git source: every row with every field; a needed one that the compose sets is not needed and has composeSets', async () => {
    const { status, body } = await envs();
    expect(status).toBe(200);
    expect(body.vars).toEqual(settled(TODAY));
    expect({ ...body, vars: [] }).toEqual({ success: true, vars: [], configFiles: [], interactiveSetup: null, tier2Ran: false, hasEnvExample: true, sourceScan: null });
  });

  it('?scan=true: the same rows and those of the scan, with its counts', async () => {
    const { body } = await envs('src1', '?scan=true');
    expect(body.vars).toEqual([...settled(TODAY), SCANNED]);
    expect([body.tier2Ran, body.sourceScan]).toEqual([true, { scanned: 1, total: 1 }]);
  });

  it('a row that is needed under a condition loses the condition when the compose sets it; its other fields stay', async () => {
    h.fields = FIELDS;
    files({ 'docker-compose.yml': FIELDS_COMPOSE }, 'fields');
    expect(await rows('fields')).toEqual(settled(FIELDS, ['URL', 'FOLDER']));
  });

  it.each(['$SELF', '${SELF}', '${SELF:-}', '${SELF-}', "''", "' ${SELF} '", '${SELF:?fill it in}', '${SELF?fill it in}', '${SELF:?}', 'a${SELF:?fill it in}b', 'a${SELF}b', 'Bot $SELF', 'x${SELF:-}y', '${SELF:+on}', '${SELF+on}', '${SELF:-home} $SELF'])('SELF: %s in the compose is no value, so the mark stays', async (value) => {
    files({ 'docker-compose.yml': COMPOSE.replace('${SELF}', () => value) });
    expect(await rows()).toEqual(settled(TODAY));
  });

  it.each(['here', '$OTHER', 'a${OTHER}b', '${SELF:-home}', '${SELF:-what?}', '${OTHER:?fill it in}', '$${SELF:?fill it in}', 'a$$b', 'a${SELF:-home}b', '${SELF-home}', '$SELFISH', 'a${SELFISH}b', 'a$${SELF}b'])('SELF: %s in the compose is a value, so the mark goes', async (value) => {
    files({ 'docker-compose.yml': COMPOSE.replace('${SELF}', () => value) });
    expect((await rows()).find(r => r.key === 'SELF')).toMatchObject({ required: false, composeSets: true });
  });

  it('the token that the compose sets with a text of its own loses its mark too', async () => {
    files({ 'docker-compose.yml': COMPOSE.replace('${DISCORD_TOKEN:-}', 'written-here') });
    const today = TODAY.map(r => (r.key === 'DISCORD_TOKEN' ? { ...r, defaultValue: 'written-here' } : r));
    expect(await rows()).toEqual(settled(today, [...SET, 'DISCORD_TOKEN']));
  });

  it('the compose is the one that a build takes: one for production, and a list of entries, settle a mark as well', async () => {
    fs.rmSync(path.join(repoOf(), 'docker-compose.yml'));
    files({ 'docker-compose.prod.yml': 'services:\n  bot:\n    build: .\n    environment:\n      - ZONE=there\n      - SELF\n      - REF=${SOMEWHERE}\n' });
    const today = wire(before('src1', 'docker').vars) as unknown as Row[];
    expect(today.filter(r => r.required).map(r => r.key)).toEqual(['REGION', 'ZONE', 'SELF', 'REF', 'ELSEWHERE', 'BLANKED', 'DISCORD_TOKEN']);
    expect(await rows()).toEqual(settled(today, ['ZONE', 'REF']));
  });

  it('a compose that does not parse takes off no mark: the rows of before', async () => {
    files({ 'docker-compose.yml': BROKEN });
    const today = wire(before('src1', 'docker').vars) as unknown as Row[];
    expect(today.filter(r => r.required).map(r => r.key)).toEqual(expect.arrayContaining(['REGION', 'ZONE', 'SELF', 'REF', 'ELSEWHERE', 'BLANKED', 'DISCORD_TOKEN']));
    expect(await rows()).toEqual(today);
  });

  it('a source without a compose keeps every mark', async () => {
    fs.rmSync(path.join(repoOf(), 'docker-compose.yml'));
    const vars = await rows();
    expect(vars).toEqual(wire(before('src1', 'docker').vars));
    expect(vars.filter(r => r.required).map(r => r.key)).toEqual(['REGION', 'ZONE', 'SELF', 'REF', 'ELSEWHERE', 'BLANKED', 'DISCORD_TOKEN']);
  });

  it('a token that a guided settings file holds is optional as before, without composeSets, and the other marks stay', async () => {
    files(TICKETS, 'tickets');
    const { body } = await envs('tickets');
    expect(body.configFiles.map((f: any) => [f.targetName, f.manifest !== null])).toEqual([['general.jsonc', true]]);
    const today = wire(before('tickets', 'docker').vars) as unknown as Row[];
    expect(today.find(r => r.key === 'TOKEN')).toMatchObject({ required: true });
    expect(body.vars).toEqual(today.map(r => (r.key === 'TOKEN' ? { ...r, required: false } : r)));
    expect(body.vars.find((r: Row) => r.key === 'PLACE')).toMatchObject({ required: true });
  });

  it.each([['docker', undefined], ['docker', 'bots.example.com'], ['casaos', undefined]] as const)('the mode %s with the address %s: the rows of a login gateway, of the dev site and of the fleet as before', async (mode, domain) => {
    h.mode = mode;
    if (domain) process.env.BOT_DOMAIN_BASE = domain;
    files({ 'docker-compose.yml': GATEWAY });
    files({ 'docker-compose.yml': GATEWAY }, 'smdb');
    const inactive = (vars: Row[]) => vars.filter(r => r.inactive).map(r => r.key);
    const plain = await rows();
    expect(plain).toEqual(wire(before('src1', mode).vars));
    expect(inactive(plain)).toEqual(expect.arrayContaining(mode === 'docker' ? ['WEBUI_USER', 'WEBUI_PASSWORD'] : []));
    const modular = await envs('smdb');
    expect(modular.body.vars).toEqual(wire(before('smdb', mode).vars));
    expect(modular.body.moduleRepos).toBe(true);
    expect(modular.body.vars.some((r: Row) => r.key === 'DISCORD_CLIENT_SECRET')).toBe(mode === 'docker');
  });

  it('an image: the curated rows, and behind them what the image that is here declares', async () => {
    fake.extra = (_cmd, args) => (args.includes('{{json .Config.Env}}') ? { code: 0, out: JSON.stringify(['TOKEN=x', 'my-key=1', 'PATH=/bin']), err: '' } : undefined);
    expect((await envs('img1')).body).toEqual({ success: true, vars: RED, configFiles: [], interactiveSetup: null, isImage: true, imageReady: false });
    fake.images[IMAGE] = { id: 'sha256:red', digests: [] };
    fake.images['example/unknown:1'] = { id: 'sha256:other', digests: [] };
    const declared = [row('TOKEN', { displayLabel: 'Discord Bot Token', defaultValue: 'x', source: 'image', sensitive: true }), row('my-key', { defaultValue: '1', source: 'image' })];
    expect((await envs('img1')).body).toEqual({ success: true, vars: [...RED, declared[1]], configFiles: [], interactiveSetup: null, isImage: true, imageReady: true });
    expect(await rows('img2')).toEqual(declared);
  });

  it('a source that is not here, one without its code and one whose compose is unreadable are refused as before', async () => {
    expect(await envs('nobody')).toMatchObject({ status: 404, body: { success: false, error: 'Source not found' } });
    expect(await envs('tickets')).toMatchObject({ status: 409, body: { success: false, notCloned: true, error: 'The source repository is not cloned. Fetch or Install the source first.' } });
    unreadable('docker-compose.yml');
    const { status, body } = await envs();
    expect([status, body.success]).toEqual([500, false]);
    expect(body).not.toHaveProperty('vars');
  });
});

describe('M10-16B the settings of a bot that is there keep their marks', () => {
  it('GET /api/bots/:id/env and buildBotEnvList: every row that was needed is needed, and none has composeSets', async () => {
    fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
    const b1 = { id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: ADDRESS.src1, envVars: {}, lastBuiltCommit: null, updateToken: 'tok-b1-0123456789', tokenVarName: 'DISCORD_TOKEN' };
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { b1 } }));
    const marks = TODAY.map(r => [r.key, r.required]);
    await rows();
    const { status, body } = await raw.request('GET', '/api/bots/b1/env') as { status: number; body: any };
    expect(status).toBe(200);
    expect(body.vars.map((r: Row) => [r.key, r.required])).toEqual(marks);
    const listed = envList.buildBotEnvList(repoOf(), 'b1', 'DISCORD_TOKEN', ADDRESS.src1);
    expect(listed.map(r => [r.key, r.required])).toEqual(marks);
    expect([...body.vars, ...listed].filter(r => 'composeSets' in r)).toEqual([]);
  });
});

describe('M10-16B formRows, the one function behind the form and the check', () => {
  it('a git source, with and without the scan: the rows, the detection and the counts of the scan', () => {
    const got = envList.formRows(sourceOf('src1'), 'docker');
    expect(got.vars).toEqual(settled(TODAY));
    expect(got.detection).toEqual(before('src1', 'docker').detection);
    expect(got.sourceScan).toBeUndefined();
    const scanned = envList.formRows(sourceOf('src1'), 'docker', { scan: true });
    expect(scanned.vars).toEqual([...settled(TODAY), SCANNED]);
    expect(scanned.detection).toEqual(before('src1', 'docker', true).detection);
    expect(scanned.sourceScan).toEqual({ scanned: 1, total: 1 });
  });

  it.each(['docker', 'casaos'] as const)('%s: the rows are those that the route gives, for each kind of source', async (mode) => {
    h.mode = mode;
    h.fields = FIELDS;
    files(TICKETS, 'tickets');
    files({ 'docker-compose.yml': FIELDS_COMPOSE }, 'fields');
    files({ 'docker-compose.yml': GATEWAY }, 'smdb');
    for (const id of ['src1', 'tickets', 'fields', 'smdb', 'img1']) expect(wire(envList.formRows(sourceOf(id), mode).vars), id).toEqual(await rows(id));
    files({ 'docker-compose.yml': BROKEN });
    expect(wire(envList.formRows(sourceOf('src1'), mode).vars)).toEqual(await rows());
  });

  it('an image: the curated rows alone, also when the image is here, and docker is not asked', () => {
    fake.images[IMAGE] = { id: 'sha256:red', digests: [] };
    expect(envList.formRows(sourceOf('img1'), 'docker').vars).toEqual(RED);
    expect(envList.formRows(sourceOf('img1'), 'docker', { scan: true }).vars).toEqual(RED);
    expect(envList.formRows(sourceOf('img2'), 'docker').vars).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

/** A source whose token is named by this file alone. */
const tokenIn = (name: string, text: string) => files({ '.env.example': 'PLACE=\n', 'docker-compose.yml': 'services:\n  bot:\n    build: .\n', [name]: text });
/** A file that names the token, its text, the name, and the folder that does not read in place of the file. */
const NAMES_TOKEN: Array<[string, string, string, string?]> = [
  ['.env.sample', 'BOT_TOKEN=\n', 'BOT_TOKEN'],
  ['example.env', 'BOT_TOKEN=\n', 'BOT_TOKEN'],
  ['config.example.json', '{"botToken":""}', 'botToken'],
  ['config.json.example', '{"botToken":""}', 'botToken'],
  ['config.example.yml', 'DISCORD_TOKEN: ""\n', 'DISCORD_TOKEN'],
  ['settings/bot.yml', 'DISCORD_TOKEN: here\n', 'DISCORD_TOKEN'],
  ['settings/bot.yml', 'DISCORD_TOKEN: here\n', 'DISCORD_TOKEN', 'settings'],
  ['src/index.js', 'start(process.env.MUSICBOT_TOKEN);\n', 'MUSICBOT_TOKEN'],
  ['src/index.js', 'start(process.env.BOT_TOKEN);\n', 'BOT_TOKEN', 'src'],
];

describe('NM249: a row that is marked as a secret has a name that the store takes for one', () => {
  const byName = (key: string) => envManager.isSensitive(key, null, []);
  const marked = () => envList.formRows(sourceOf('src1'), 'docker').vars.filter(v => v.sensitive).map(v => v.key);

  const INTO_COMPOSE = 'services:\n  bot:\n    build: .\n    environment:\n      BOT_TOKEN: ${BOT_TOKEN}\n';

  it.each([...NAMES_TOKEN, ['docker-compose.yml', INTO_COMPOSE, 'BOT_TOKEN'] as const])('N1: the token that %s names',(name, text, key) => {
    tokenIn(name, text);
    expect(marked()).toEqual([key]);
    expect(byName(key)).toBe(true);
  });

  it('N1: a source that reads only DISCORD_KEY has no marked row', () => {
    tokenIn('src/index.js', 'start(process.env.DISCORD_KEY);\n');
    expect(marked()).toEqual([]);
  });

  it('N2: every row that the record of an app or the hints of the known image mark', () => {
    const keys = [...APP_CAPABILITIES.flatMap(app => app.wizardFields ?? []), ...findImageEnvHints(IMAGE)].filter(v => v.sensitive).map(v => v.key);
    expect(keys).toEqual(expect.arrayContaining(['DISCORD_CLIENT_SECRET', 'DATA_BACKEND_URL', 'TOKEN']));
    expect(keys.filter(key => !byName(key)), 'the store would keep a value of these in plain: give the setting a name that says it is a secret, or make the store follow the mark of the row').toEqual([]);
  });

  it('the settings of a bot hide the default of a marked row while nothing is stored, whatever its name', () => {
    h.fields = [FIELD('PIN', { sensitive: true, defaultValue: '4711' })];
    files({}, 'fields');
    expect(envList.buildBotEnvList(repoOf('fields'), 'b1', undefined, ADDRESS.fields).find(r => r.key === 'PIN')).toMatchObject({ sensitive: true, value: '', isSet: false });
  });
});

describe('M10-16B an add from a source whose files cannot be read', () => {
  /** Every needed setting that the compose does not set. */
  const typed = { ZONE: 'z', SELF: 's', BLANKED: 'b', DISCORD_TOKEN: TOKEN };
  const { DISCORD_TOKEN: _token, ...tokenless } = typed;
  const add = (vars: Record<string, string>) => untouched(() => raw.request('POST', '/api/bots/add', { body: { form: FORM, sourceId: 'src1', name: 'Community Bot', vars } }));

  it.each([
    ['.env.example is there and can not be read', () => unreadable('.env.example'), UNREAD],
    ['the compose is there and can not be read', () => unreadable('docker-compose.yml'), UNREAD],
    ['the clone has not ended, so it has no .git/index', () => fs.rmSync(path.join(repoOf(), '.git', 'index')), HALF],
    ['there is no clone', () => fs.rmSync(repoOf(), { recursive: true }), HALF],
  ])('%s: refused with its sentence, with every value typed and without the token, and nothing is stored', async (_what, spoil, error) => {
    spoil();
    for (const vars of [typed, tokenless]) {
      const r = await add(vars);
      expect([r.status, r.body]).toEqual([409, { success: false, error }]);
    }
    expect(bots()).toEqual({});
    expect(printed.join('\n')).not.toContain(TOKEN);
  });

  it.each(NAMES_TOKEN)('only %s names the token (%s): without it the add is refused, also when that file does not read (%s, %s)', async (name, text, key, folder) => {
    tokenIn(name, text);
    const read = await add({}) as { status: number; body: any };
    expect([read.status, read.body.problems]).toEqual([400, [{ key, text: `${key === 'botToken' || key === 'MUSICBOT_TOKEN' ? key : 'Discord Bot Token'} is needed.` }]]);
    h.unread.set(path.join(repoOf(), folder ?? name), 'EACCES');
    const unread = await add({});
    expect([unread.status, unread.body]).toEqual([409, { success: false, error: UNREAD }]);
    expect((await envs()).status).toBe(200);
    expect(bots()).toEqual({});
  });

  it('a config example that does not read, before a source file that names another token: refused, though that token is typed', async () => {
    tokenIn('config.example.json', '{"botToken":""}');
    files({ 'src/index.js': 'start(process.env.MUSICBOT_TOKEN);\n' });
    expect((await add({ MUSICBOT_TOKEN: TOKEN })).body).toMatchObject({ problems: [{ key: 'botToken', text: 'botToken is needed.' }] });
    h.unread.set(path.join(repoOf(), 'config.example.json'), 'EACCES');
    const r = await add({ MUSICBOT_TOKEN: TOKEN });
    expect([r.status, r.body]).toEqual([409, { success: false, error: UNREAD }]);
  });

  it('a folder in the place of .env.sample is refused as well', async () => {
    tokenIn('.env.sample', '');
    unreadable('.env.sample');
    const r = await add({});
    expect([r.status, r.body]).toEqual([409, { success: false, error: UNREAD }]);
  });

  it('a file that can not change which setting is the token refuses nothing, nor does a link that leads nowhere or to a folder', () => {
    const unread = () => envList.formRows(sourceOf('src1'), 'docker').detection!.tokenFilesUnread;
    files({ '.env.sample': 'BOT_TOKEN=\n', 'config.example.yml': 'A: b\n' });
    for (const name of ['.env.sample', 'config.example.yml', 'src/index.js']) h.unread.set(path.join(repoOf(), name), 'EACCES');
    expect(unread()).toBeUndefined();
    h.unread.clear();
    fs.rmSync(path.join(repoOf(), '.env.sample'));
    tokenIn('src/index.js', CODE);
    for (const code of ['ENOENT', 'EISDIR', 'ELOOP']) {
      h.unread.set(path.join(repoOf(), 'src', 'index.js'), code);
      expect(unread(), code).toBeUndefined();
    }
    h.unread.set(path.join(repoOf(), 'src', 'index.js'), 'EIO');
    expect(unread()).toBe(true);
  });

  it('a compose that does not parse lets no form through without its needed settings', async () => {
    files({ 'docker-compose.yml': BROKEN });
    for (const vars of [{}, tokenless]) {
      const r = await add(vars) as { status: number; body: any };
      expect([400, 409]).toContain(r.status);
      expect(r.body).toMatchObject({ success: false, error: expect.stringMatching(/ Nothing was added\.$/) });
    }
    expect(bots()).toEqual({});
  });
});

describe('M10-16B addBot of the terminal program', () => {
  let last: CliResponse | null = null;
  const client = { request: async (...args: Parameters<Client['request']>) => (last = await raw.request(...args)) } as unknown as Client;
  const form = (over: Partial<api.AddForm> = {}): api.AddForm => ({ form: FORM, sourceId: 'img1', name: 'Red Bot', vars: { TOKEN, PREFIX: '?' }, ...over });

  it('against the route: the new bot with its id, its name, the id of the work and again; the list then names the form', async () => {
    fake.offline = true;
    const got = await api.addBot(client, form({ vars: { TOKEN, PREFIX: '?', GREETING: 'hello there' }, secrets: ['GREETING'], files: [{ path: '/data/a.json', body: '{}', enabled: true }] }));
    expect(last).toMatchObject({ status: 200, body: { success: true, id: expect.stringMatching(UUID), name: 'Red Bot', opId: expect.stringMatching(UUID), again: false } });
    const { id, name, opId, again } = last!.body as api.Added;
    expect(got).toMatchObject({ ok: true, value: { id, name, opId, again } });
    await idle(id);
    const { bots: listed } = await api.readBotList(client);
    expect(listed.map(b => [b.id, b.addForm])).toEqual([[id, FORM]]);
    expect(listed[0].adding).toEqual({ vars: ['TOKEN', 'PREFIX', 'GREETING'], files: ['/data/a.json'], source: 'img1', mixed: false });
    expect(`${JSON.stringify(listed)}${JSON.stringify(got)}${printed.join('\n')}`).not.toMatch(new RegExp(`${TOKEN}|hello there`));
  }, LONG);

  it('against the route: a refusal with every problem by its setting; a default that was not typed is no value', async () => {
    const problems = [{ key: 'TOKEN', text: 'Discord Bot Token is needed.' }, { key: 'PREFIX', text: 'Command Prefix is needed.' }];
    expect(await untouched(() => api.addBot(client, form({ vars: { OWNER: '1' } })))).toEqual({
      ok: false, status: 400, text: `Discord Bot Token is needed. Command Prefix is needed. ${NOTHING}`, problems,
    });
    expect(await untouched(() => api.addBot(client, form({ sourceId: 'gone' })))).toEqual({
      ok: false, status: 409, text: `The address of the code is not in the manager's list any more. ${NOTHING}`, problems: [],
    });
  });

  it('against the route: the same form again goes on with its bot and makes no second one; one that is refused names the bot', async () => {
    fake.offline = true;
    await api.addBot(client, form());
    const [id] = Object.keys(bots());
    expect(id).toMatch(UUID);
    await idle(id);
    const got = await untouched(() => api.addBot(client, form({ sourceId: 'gone' })));
    expect(got).toEqual({ ok: false, status: 409, text: 'This form belongs to Red Bot, whose code comes from another address. Open a new form for the other address. Nothing was changed.', problems: [], id });
    expect(await api.addBot(client, form())).toMatchObject({ ok: true, value: { id, name: 'Red Bot', again: true } });
    await idle(id);
    expect(Object.keys(bots())).toEqual([id]);
  }, LONG);

  it('sends the whole form to the one address, once', async () => {
    const added = { success: true, id: 'b9', name: 'Red Bot 2', opId: 'op1', again: false };
    const f = fakeClient().on('POST', '/api/bots/add', ok(added));
    const whole = form({ secrets: ['PREFIX'], files: [{ path: '/data/a.json', body: '{}', readOnly: true, enabled: false, defaultHash: 'h1' }], repositories: [{ name: 'Extras', url: 'https://github.com/x/extras', branch: 'main', githubToken: 'ghp_1' }] });
    expect(await api.addBot(f.client, whole)).toMatchObject({ ok: true, value: { id: 'b9', name: 'Red Bot 2', opId: 'op1', again: false } });
    expect(f.calls).toEqual([{ method: 'POST', path: '/api/bots/add', body: whole }]);
  });

  it('a refusal keeps its status, its text, its problems and the id; one without a reason says so', async () => {
    const problems = [{ key: 'WORKERS', text: 'Workers takes a number.' }];
    const f = fakeClient().on('POST', '/api/bots/add', refused(409, { success: false, error: 'Red Bot was added already. Change it in its settings.', id: 'b9' }));
    expect(await api.addBot(f.client, form())).toEqual({ ok: false, status: 409, text: 'Red Bot was added already. Change it in its settings.', problems: [], id: 'b9' });
    f.on('POST', '/api/bots/add', refused(400, { success: false, error: `Workers takes a number. ${NOTHING}`, problems }));
    expect(await api.addBot(f.client, form())).toEqual({ ok: false, status: 400, text: `Workers takes a number. ${NOTHING}`, problems });
    f.on('POST', '/api/bots/add', refused(500, { success: false }));
    expect(await api.addBot(f.client, form())).toEqual({ ok: false, status: 500, text: 'the manager gave no reason', problems: [] });
  });

  it('no answer, an answer that is no JSON and a 200 that names no bot are unknown, never told as "nothing was added"', async () => {
    const f = fakeClient().on('POST', '/api/bots/add', noAnswer());
    expect(await api.addBot(f.client, form())).toEqual({ ok: null, text: 'connect ECONNREFUSED 127.0.0.1:8080' });
    f.on('POST', '/api/bots/add', { status: 502, ok: false, body: '<html>' });
    expect(await api.addBot(f.client, form())).toEqual({ ok: null, text: 'the reply was not JSON, HTTP 502' });
    f.on('POST', '/api/bots/add', ok({ success: true }));
    expect(await api.addBot(f.client, form())).toEqual({ ok: null, text: 'the answer named no bot' });
  });

  it('waits 60 s for the answer, and no answer by then is unknown', async () => {
    vi.useFakeTimers();
    const f = fakeClient().on('POST', '/api/bots/add', () => new Promise<never>(() => {}));
    let got: api.AddAnswer | undefined;
    void api.addBot(f.client, form()).then((answer) => { got = answer; });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(got).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual({ ok: null, text: 'the manager did not answer within 60 s' });
  });
});
