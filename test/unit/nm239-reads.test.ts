import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM239, what the vault, a removed bot, a compose file left on CasaOS and a rename say of the chosen settings: rows 18
// to 23 and 25, with rulings 6, 7 and 8. Asked over the manager's local socket; the real app, stores and
// containerManager run over nm72-fake.ts, and a refused write is a rename that the disk refuses.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm239-reads-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    url: '',
    /** Called with the target before each rename; what it throws refuses the write. */
    onRename: null as null | ((target: string) => void),
  };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const renameSync = (from: any, to: any) => {
    h.onRename?.(String(to));
    real.renameSync(from, to);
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
  const getSource = (id: string) => (id === 'src1' ? { id, branch: 'main', lastCommitHash: h.head, lastChecked: '2026-12-22T00:00:00.000Z', url: h.url } : null);
  return {
    ...real,
    getSource, getAllSources: () => [getSource('src1')], sourceHoldsCommit: async () => true,
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head,
    fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
    resetSourceTo: async () => {}, restoreCheckout: async () => {},
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { format, inspect } from 'util';
import YAML from 'yaml';
import { Client } from '../../src/cli/client';
import { EnvEditor } from '../../src/cli/tui/envedit';
import { encodeJoinCode } from '../../src/config/joinCode';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { readVault } from '../../src/webui/routes/vault';
import { createServers } from '../../src/webui/server';
import { SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { buildBench } from './nm86-bot';

const { stored, services, deployedCompose, reset, writeBot, online } = buildBench(h);

const LONG = 60_000;
const VALUE = 'q7Zk4Wx9Jv2Rb8Ty';
const MASKED = 'q7Zk****b8Ty';
const NEWER = 'w5Tn8Qe3Ua6Yo1Hi';
const TOKEN = 'm3Hd6Fs1Lc5Np0Gu';
const NO_ROOM = 'ENOSPC: no space left on device, rename';

const registryFile = path.join(h.dir, 'instances.json');
const envFile = path.join(h.dir, 'bots', 'b1', 'env', 'storage.json');
const vaultFile = path.join(h.dir, 'vault.json');
const envText = () => fs.readFileSync(envFile, 'utf-8');
const rawEnv = (): any => JSON.parse(envText());

// ─── The request ───

type Reply = { status: number; body: any; text: string };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\nm239-reads-${process.pid}` : path.join(h.dir, 'manager.sock');
let servers: ReturnType<typeof createServers>;

async function request(method: string, url: string, given?: unknown): Promise<Reply> {
  const body = given === undefined ? undefined : JSON.stringify(given);
  const reply = await new Promise<Reply>((resolve, reject) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) };
    const req = http.request({ socketPath, method, path: url, agent: false, headers });
    req.on('response', (res) => {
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
  await vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 30_000, interval: 5 });
  return reply;
}
async function good(method: string, url: string, given?: unknown): Promise<Reply> {
  const r = await request(method, url, given);
  expect([r.status, r.body]).toEqual([200, expect.objectContaining({ success: true })]);
  return r;
}
const putEnv = (body: Record<string, unknown>) => good('PUT', '/api/bots/b1/env', { vars: {}, ...body });
const envRow = async (key: string) => (await good('GET', '/api/bots/b1/env')).body.vars.find((v: any) => v.key === key);
const remove = (query = '') => good('DELETE', `/api/bots/b1${query}`);
/** What an install under the same name is offered, by the name of each setting. */
async function recovered(): Promise<Record<string, any>> {
  const { body } = await good('GET', '/api/recover-envs?name=B1&sourceId=src1');
  expect(body).toMatchObject({ name: 'B1', vaultBroken: false });
  return Object.fromEntries(body.envs.map((e: any) => [e.key, e]));
}
async function vaultGroup(id: string): Promise<{ entries: Record<string, any>; text: string }> {
  const { body, text } = await good('GET', '/api/vault');
  return { entries: Object.fromEntries(body.groups.find((g: any) => g.id === id).entries.map((e: any) => [e.key, e])), text };
}

// ─── The bot ───

/** b1 with two plain settings and a token, never built. */
async function written(): Promise<void> {
  writeBot(false);
  await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', COLOUR: 'red', DISCORD_TOKEN: TOKEN } });
}
/** The env store with these settings chosen, as the brief says it stands in the file: encrypted, with their names in `secret`. */
function choose(values: Record<string, string>): void {
  const { vars, encrypted } = rawEnv();
  for (const key of Object.keys(values)) delete vars[key];
  const sealed = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, envManager.encrypt(value)]));
  fs.writeFileSync(envFile, JSON.stringify({ vars, encrypted: { ...encrypted, ...sealed }, secret: Object.keys(values) }, null, 2));
}
async function build(): Promise<void> {
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
}
async function start(): Promise<void> {
  expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
  await online();
}
async function restart(): Promise<void> {
  expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
  await online();
}
const compose = () => YAML.parse(fs.readFileSync(deployedCompose(), 'utf-8'));

/** MY_VALUE's value stands under this name, encrypted, off the record, chosen when `list` has it, and hidden by the bot's own screen. */
async function expectHidden(name: string, value: string, list: string[] | undefined): Promise<void> {
  const raw = rawEnv();
  expect(raw.vars).not.toHaveProperty(name);
  expect(envManager.decryptOrNull(raw.encrypted[name] ?? '')).toBe(value);
  expect(raw.secret).toEqual(list);
  expect(stored().envVars).not.toHaveProperty(name);
  expect(await envRow(name)).toMatchObject({ sensitive: true, value: '', isSet: true });
}

let printed: string[] = [];

beforeAll(async () => {
  servers = createServers();
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
});
beforeEach(async () => {
  printed = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  h.onRename = null;
  h.url = SMDB;
  reset();
  for (const left of fs.readdirSync(h.dir)) if (['work-logs', 'active-ops.json', 'vault.json'].includes(left)) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  await written();
});
afterEach(() => {
  h.onRename = null;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('NM239 row 18: the vault screen, GET /api/vault', () => {
  it('a chosen setting of a bot is hidden as its token is, and a plain one is shown', async () => {
    choose({ MY_VALUE: VALUE, MY_SHORT: 'abc' });
    const { entries, text } = await vaultGroup('b1');
    expect(entries).toEqual({
      DATA_BACKEND: { key: 'DATA_BACKEND', value: 'file', masked: '****', hidden: false },
      LOG_LEVEL: { key: 'LOG_LEVEL', value: 'info', masked: '****', hidden: false },
      COLOUR: { key: 'COLOUR', value: 'red', masked: '****', hidden: false },
      DISCORD_TOKEN: { key: 'DISCORD_TOKEN', value: '', masked: 'm3Hd****p0Gu', hidden: true },
      MY_VALUE: { key: 'MY_VALUE', value: '', masked: MASKED, hidden: true },
      MY_SHORT: { key: 'MY_SHORT', value: '', masked: '****', hidden: true },
    });
    expect(text).not.toContain(VALUE);
  }, LONG);

  it('a chosen setting whose value no longer decrypts is hidden', async () => {
    choose({ MY_VALUE: VALUE });
    const raw = rawEnv();
    raw.encrypted.MY_VALUE = 'v2:000000000000000000000000:00000000000000000000000000000000:00';
    fs.writeFileSync(envFile, JSON.stringify(raw));
    expect((await vaultGroup('b1')).entries.MY_VALUE).toEqual({ key: 'MY_VALUE', value: '', masked: '****', hidden: true });
  }, LONG);

  it('ruling 7: the database address of an app is hidden as a token is, also a join code and an address without a password', async () => {
    const code = encodeJoinCode({ v: 1, host: 'db.example.com', port: 5432, db: 'smdb', fp: 'a'.repeat(64), machine: 'one', repl: { user: 'r', password: 'replpassword' }, app: { user: 'a', password: 'apppassword' } });
    for (const address of [code, 'postgres://db.example.com:5432/smdb']) {
      envManager.setEnvVars('b1', { DATA_BACKEND_URL: address });
      const { entries, text } = await vaultGroup('b1');
      expect(entries.DATA_BACKEND_URL).toEqual({ key: 'DATA_BACKEND_URL', value: '', masked: `${address.slice(0, 4)}****${address.slice(-4)}`, hidden: true });
      expect(text).not.toContain(address);
    }
  }, LONG);
});

describe('NM239 row 19: the list that a saved secret is picked from, GET /api/vault/all-values', () => {
  it('has the value of a chosen setting as it has the token', async () => {
    choose({ MY_VALUE: VALUE });
    const { body } = await good('GET', '/api/vault/all-values');
    expect(body.values).toEqual([
      { key: 'DATA_BACKEND', value: 'file', source: 'B1' }, { key: 'LOG_LEVEL', value: 'info', source: 'B1' }, { key: 'COLOUR', value: 'red', source: 'B1' },
      { key: 'DISCORD_TOKEN', value: TOKEN, source: 'B1' }, { key: 'MY_VALUE', value: VALUE, source: 'B1' },
    ]);
  }, LONG);
});

describe('NM239 rows 20 and 21: a Delete that keeps the settings, and an install under the same name', () => {
  const groups = () => readVault().config.deletedBots;
  const PLAIN = [{ key: 'DATA_BACKEND', value: 'file' }, { key: 'LOG_LEVEL', value: 'info' }, { key: 'COLOUR', value: 'red' }];

  it("row 20: the vault's copy says of a chosen setting that it is a secret, and of no other one", async () => {
    choose({ MY_VALUE: VALUE });
    expect((await remove()).body).toMatchObject({ vaulted: true });
    expect(groups()).toHaveLength(1);
    expect(groups()[0].entries).toEqual([...PLAIN, { key: 'DISCORD_TOKEN', value: TOKEN }, { key: 'MY_VALUE', value: VALUE, secret: true }]);
    expect(fs.readFileSync(vaultFile, 'utf-8')).not.toContain(VALUE);
    expect((await vaultGroup(groups()[0].id)).entries.MY_VALUE).toEqual({ key: 'MY_VALUE', value: '', masked: MASKED, hidden: true });
  }, LONG);

  it("row 20: the vault's copy of a bot without a chosen setting is as before", async () => {
    await remove();
    expect(groups()[0].entries).toEqual([...PLAIN, { key: 'DISCORD_TOKEN', value: TOKEN }]);
  }, LONG);

  it('row 20: a Delete that asks for the settings to go keeps no copy', async () => {
    choose({ MY_VALUE: VALUE });
    expect((await remove('?keepEnv=false')).body).toMatchObject({ vaulted: false, envDeleted: true });
    expect(fs.existsSync(vaultFile)).toBe(false);
    expect(await recovered()).toEqual({});
  }, LONG);

  it('row 21: recover-envs answers a chosen setting as a secret, with its value', async () => {
    choose({ MY_VALUE: VALUE });
    await remove();
    expect(await recovered()).toEqual({
      DATA_BACKEND: { key: 'DATA_BACKEND', value: 'file', sensitive: false, source: 'vault' },
      LOG_LEVEL: { key: 'LOG_LEVEL', value: 'info', sensitive: false, source: 'vault' },
      COLOUR: { key: 'COLOUR', value: 'red', sensitive: false, source: 'vault' },
      DISCORD_TOKEN: { key: 'DISCORD_TOKEN', value: TOKEN, sensitive: true, source: 'vault' },
      MY_VALUE: { key: 'MY_VALUE', value: VALUE, sensitive: true, source: 'vault' },
    });
  }, LONG);

  it.each<[string, Record<string, string>, string, string]>([
    ['a rename', { newKey: 'MY_NEW' }, 'MY_NEW', VALUE],
    ['a new value', { value: NEWER }, 'MY_VALUE', NEWER],
    ['both', { newKey: 'MY_NEW', value: NEWER }, 'MY_NEW', NEWER],
  ])('rows 20 and 21: %s in the vault keeps that the setting is a secret', async (_what, change, key, value) => {
    choose({ MY_VALUE: VALUE });
    await remove();
    await good('PUT', `/api/vault/deleted/MY_VALUE?groupId=${groups()[0].id}`, change);
    expect(groups()[0].entries.at(-1)).toEqual({ key, value, secret: true });
    expect((await recovered())[key]).toEqual({ key, value, sensitive: true, source: 'vault' });
  }, LONG);

  it('row 20: a rename of a plain one in the vault makes no secret of it', async () => {
    choose({ MY_VALUE: VALUE });
    await remove();
    await good('PUT', `/api/vault/deleted/COLOUR?groupId=${groups()[0].id}`, { newKey: 'PAINT' });
    expect(groups()[0].entries.find(e => e.key === 'PAINT')).toEqual({ key: 'PAINT', value: 'red' });
    expect((await recovered()).PAINT).toMatchObject({ sensitive: false });
  }, LONG);
});

describe('NM239 row 22, ruling 6: the names of the chosen settings in the compose file', () => {
  const casaosFile = path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml');
  /** The bot is gone from the manager, with its folder and its containers; the platform's compose file is left. */
  function leave(text: string): void {
    fake.containers = {};
    fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
    fs.writeFileSync(registryFile, JSON.stringify({ instances: {} }));
    fs.mkdirSync(path.dirname(casaosFile), { recursive: true });
    fs.writeFileSync(casaosFile, text);
  }

  it.each(['docker', 'casaos'] as const)('a build and a start write the names beside the values, and only the names (%s mode)', async (mode) => {
    h.mode = mode;
    choose({ MY_VALUE: VALUE });
    await build();
    expect(compose()['x-dbm-secrets']).toEqual(['MY_VALUE']);
    await start();
    expect(compose()['x-dbm-secrets']).toEqual(['MY_VALUE']);
    expect(services().app.environment).toMatchObject({ MY_VALUE: VALUE, LOG_LEVEL: 'info' });
  }, LONG);

  it('an env store that stops reading while the image is built: the file has the values and the names of the build', async () => {
    h.mode = 'casaos';
    choose({ MY_VALUE: VALUE });
    fake.onBuild = () => fs.writeFileSync(envFile, 'not json');
    try {
      await build();
    } finally { fake.onBuild = null; }
    expect(envText()).toBe('not json');
    expect(services().app.environment).toMatchObject({ MY_VALUE: VALUE });
    expect(compose()['x-dbm-secrets']).toEqual(['MY_VALUE']);
  }, LONG);

  it('a start writes a choice made since the build, and takes the list out once nothing is chosen', async () => {
    await build();
    await start();
    expect(compose()).not.toHaveProperty('x-dbm-secrets');
    choose({ MY_VALUE: VALUE });
    await restart();
    expect(compose()['x-dbm-secrets']).toEqual(['MY_VALUE']);
    await putEnv({ removed: ['MY_VALUE'] });
    await restart();
    expect(compose()).not.toHaveProperty('x-dbm-secrets');
    expect(services().app.environment).not.toHaveProperty('MY_VALUE');
  }, LONG);

  it.each(['docker', 'casaos'] as const)('a bot without a chosen setting gets no such list, also with a token (%s mode)', async (mode) => {
    h.mode = mode;
    await build();
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).not.toContain('x-dbm-secrets');
    await start();
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).not.toContain('x-dbm-secrets');
  }, LONG);

  it('a compose file left on CasaOS: recover-envs answers a chosen setting as a secret, with its value', async () => {
    h.mode = 'casaos';
    choose({ MY_VALUE: VALUE });
    await build();
    await start();
    leave(fs.readFileSync(casaosFile, 'utf-8'));
    const envs = await recovered();
    expect(envs.MY_VALUE).toEqual({ key: 'MY_VALUE', value: VALUE, sensitive: true, source: 'compose' });
    expect(envs.DISCORD_TOKEN).toEqual({ key: 'DISCORD_TOKEN', value: TOKEN, sensitive: true, source: 'compose' });
    expect(envs.LOG_LEVEL).toEqual({ key: 'LOG_LEVEL', value: 'info', sensitive: false, source: 'compose' });
    expect(envs).not.toHaveProperty('x-dbm-secrets');
  }, LONG);

  it.each<[string, unknown]>([['a map', { MY_VALUE: VALUE, COLOUR: 'red' }], ['a list', [`MY_VALUE=${VALUE}`, 'COLOUR=red']]])('a left compose file whose environment is %s', async (_what, environment) => {
    leave(YAML.stringify({ services: { app: { image: 'x', environment } }, 'x-dbm-secrets': ['MY_VALUE', 'NOT_THERE'] }));
    expect(await recovered()).toEqual({
      MY_VALUE: { key: 'MY_VALUE', value: VALUE, sensitive: true, source: 'compose' },
      COLOUR: { key: 'COLOUR', value: 'red', sensitive: false, source: 'compose' },
    });
  }, LONG);

  it('a left compose file without the list is read by the names and the values, as before', async () => {
    leave(YAML.stringify({ services: { app: { image: 'x', environment: { MY_VALUE: 'shown', DISCORD_TOKEN: TOKEN } } } }));
    expect(await recovered()).toEqual({
      MY_VALUE: { key: 'MY_VALUE', value: 'shown', sensitive: false, source: 'compose' },
      DISCORD_TOKEN: { key: 'DISCORD_TOKEN', value: TOKEN, sensitive: true, source: 'compose' },
    });
  }, LONG);
});

describe('NM239 row 23: a rename, PUT /:id/env', () => {
  // The env editor sends the old name in `removed` too, and no value for a secret row that was not typed again.
  const rename = (from: string, to: string, vars: Record<string, string> = {}) => putEnv({ vars, removed: [from], renamed: { [to]: from } });
  const expectUntold = (r: Reply, value: string) => {
    expect(r.text).not.toContain(value);
    expect(printed.join('\n')).not.toContain(value);
  };

  it('carries the choice to the new name with the value', async () => {
    choose({ MY_VALUE: VALUE });
    const r = await rename('MY_VALUE', 'MY_NEW');
    expect(r.body.removed).toEqual(['MY_VALUE']);
    await expectHidden('MY_NEW', VALUE, ['MY_NEW']);
    expect(rawEnv().encrypted).not.toHaveProperty('MY_VALUE');
    expectUntold(r, VALUE);
  }, LONG);

  it('carries the choice when a new value is typed with the new name', async () => {
    choose({ MY_VALUE: VALUE });
    const r = await rename('MY_VALUE', 'MY_NEW', { MY_NEW: NEWER });
    await expectHidden('MY_NEW', NEWER, ['MY_NEW']);
    expectUntold(r, NEWER);
  }, LONG);

  it('ruling 8: a name that is a secret by itself, renamed to a plain one, becomes chosen', async () => {
    const r = await rename('DISCORD_TOKEN', 'MY_NEW');
    await expectHidden('MY_NEW', TOKEN, ['MY_NEW']);
    expectUntold(r, TOKEN);
  }, LONG);

  it('to a name that is a secret by itself: it stays hidden and is not listed', async () => {
    choose({ MY_VALUE: VALUE });
    await rename('MY_VALUE', 'MY_SECRET');
    await expectHidden('MY_SECRET', VALUE, undefined);
  }, LONG);

  it('two names that change places: the value of the chosen one is hidden under its new name', async () => {
    choose({ MY_VALUE: VALUE });
    const r = await putEnv({ removed: ['MY_VALUE', 'COLOUR'], renamed: { COLOUR: 'MY_VALUE', MY_VALUE: 'COLOUR' } });
    expect(envManager.getEnvVars('b1')).toMatchObject({ COLOUR: VALUE, MY_VALUE: 'red' });
    expect(rawEnv().vars).not.toHaveProperty('COLOUR');
    expect(rawEnv().secret).toContain('COLOUR');
    expect(stored().envVars).not.toHaveProperty('COLOUR');
    expect(await envRow('COLOUR')).toMatchObject({ sensitive: true, value: '', isSet: true });
    expectUntold(r, VALUE);
  }, LONG);

  it('of a plain setting: it stays plain, and the file gets no list', async () => {
    await rename('COLOUR', 'PAINT', { PAINT: 'red' });
    expect(rawEnv().vars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'info', PAINT: 'red' });
    expect(Object.keys(rawEnv())).toEqual(['vars', 'encrypted']);
    expect(await envRow('PAINT')).toMatchObject({ sensitive: false, value: 'red' });
  }, LONG);

  it('whose removal of the old name is refused: both names are hidden, and the answer names the one that is still stored', async () => {
    choose({ MY_VALUE: VALUE });
    let saves = 0;
    h.onRename = (target) => {
      if (target === registryFile && ++saves === 2) throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' });
    };
    const r = await request('PUT', '/api/bots/b1/env', { vars: {}, removed: ['MY_VALUE'], renamed: { MY_NEW: 'MY_VALUE' } });
    h.onRename = null;
    expect([r.status, r.body]).toEqual([500, {
      success: false, stillStored: ['MY_VALUE'],
      error: `Saved, but the removal of the deleted keys stopped (The instance record could not be written (${NO_ROOM}), so MY_VALUE was not removed; retry the removal): MY_VALUE is still stored; save again to retry the removal`,
    }]);
    expect(Object.keys(rawEnv().encrypted).sort()).toEqual(['DISCORD_TOKEN', 'MY_NEW', 'MY_VALUE']);
    expect([...(rawEnv().secret ?? [])].sort()).toEqual(['MY_NEW', 'MY_VALUE']);
    expect(rawEnv().vars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'info', COLOUR: 'red' });
    expectUntold(r, VALUE);
  }, LONG);

  it('neither old route takes a list of names from its body', async () => {
    await putEnv({ vars: { MY_VALUE: 'shown' }, secrets: ['MY_VALUE'], secret: ['MY_VALUE'], chosen: ['MY_VALUE'] });
    await good('PUT', '/api/bots/b1', { envVars: { MY_SECOND: 'shown' }, secrets: ['MY_SECOND'], secret: ['MY_SECOND'], chosen: ['MY_SECOND'] });
    expect(rawEnv().vars).toMatchObject({ MY_VALUE: 'shown', MY_SECOND: 'shown' });
    expect(Object.keys(rawEnv())).toEqual(['vars', 'encrypted']);
  }, LONG);
});

describe('NM239 row 16: the Env screen of the terminal', () => {
  const HELD = { DEVS: '1,2', DATA_NOTICE_CHECK: 'false' };

  function screen() {
    const client = new Client({ socketPath });
    const sent = vi.spyOn(client, 'request');
    const open = async () => {
      const editor = new EnvEditor(client, () => {}, 'b1', 'B1');
      await editor.open();
      return editor;
    };
    const press = (editor: EnvEditor, text: string) => { for (const c of text) void editor.key(c, {}); };
    const type = (editor: EnvEditor, key: string, text: string) => {
      editor.focus = `v${editor.rows.find(r => r.key.text === key)!.id}`;
      press(editor, text);
    };
    /** From the value of the row, as a person does it: Ctrl+R, the old name out, the new one in. */
    const rename = (editor: EnvEditor, from: string, to: string) => {
      editor.focus = `v${editor.rows.find(r => r.key.text === from)!.id}`;
      void editor.key('r', { ctrl: true });
      for (const _ of from) void editor.key('', { backspace: true });
      press(editor, to);
    };
    const save = async (editor: EnvEditor) => {
      editor.focus = 'save';
      expect(await editor.key('', { return: true })).toMatchObject({ leave: true, saved: true });
      return (sent.mock.calls.filter(([method]) => method === 'PUT').at(-1)![2]!.body as { vars: Record<string, string>; removed: string[]; renamed: Record<string, string> });
    };
    return { open, type, rename, save };
  }

  it.each(['MY_VALUE', 'DISCORD_TOKEN'])('%s gets a plain name and a new value in one save: the value is a chosen secret under the new name', async (from) => {
    if (from === 'MY_VALUE') choose({ MY_VALUE: VALUE });
    const { open, type, rename, save } = screen();
    const editor = await open();
    type(editor, from, NEWER);
    rename(editor, from, 'MY_NEW');
    const { vars, removed, renamed } = await save(editor);
    expect([vars.MY_NEW, removed, renamed]).toEqual([NEWER, [from], { MY_NEW: from }]);
    await expectHidden('MY_NEW', NEWER, ['MY_NEW']);
    expect(rawEnv().encrypted).not.toHaveProperty(from);
    for (const file of [envFile, registryFile]) expect(fs.readFileSync(file, 'utf-8')).not.toContain(NEWER);
    expect((await vaultGroup('b1')).text).not.toContain(NEWER);
    expect(printed.join('\n')).not.toContain(NEWER);
  }, LONG);

  it('a plain setting that gets a new name and a new value stays plain', async () => {
    const { open, type, rename, save } = screen();
    const editor = await open();
    type(editor, 'COLOUR', '2');
    rename(editor, 'COLOUR', 'PAINT');
    expect(await save(editor)).toMatchObject({ vars: { PAINT: 'red2' }, removed: ['COLOUR'], renamed: {} });
    expect(rawEnv().vars).toMatchObject({ LOG_LEVEL: 'info', PAINT: 'red2' });
    expect(rawEnv().vars).not.toHaveProperty('COLOUR');
    expect(Object.keys(rawEnv())).toEqual(['vars', 'encrypted']);
  }, LONG);

  it('a chosen setting that the source describes as a list or a choice keeps its stored value when another one is saved, and takes a typed one', async () => {
    choose(HELD);
    expect(await envRow('DEVS')).toMatchObject({ sensitive: true, value: '', isSet: true, list: true });
    expect(await envRow('DATA_NOTICE_CHECK')).toMatchObject({ sensitive: true, value: '', isSet: true, options: expect.any(Array) });
    const { open, type, save } = screen();

    const first = await open();
    type(first, 'LOG_LEVEL', '2');
    const body = await save(first);
    expect(body).toMatchObject({ vars: { LOG_LEVEL: 'info2' }, removed: [] });
    for (const key of Object.keys(HELD)) expect(body.vars).not.toHaveProperty(key);
    expect(envManager.getEnvVars('b1')).toMatchObject({ ...HELD, LOG_LEVEL: 'info2', DISCORD_TOKEN: TOKEN });

    const second = await open();
    type(second, 'DEVS', '3,4');
    expect(second.view(100, 200).body.join('\n')).not.toContain('3,4');
    expect((await save(second)).vars.DEVS).toBe('3,4');
    expect(envManager.getEnvVars('b1')).toMatchObject({ ...HELD, DEVS: '3,4' });
    expect([...rawEnv().secret].sort()).toEqual(['DATA_NOTICE_CHECK', 'DEVS']);
  }, LONG);
});

describe('NM239 row 25: a Delete that keeps the data and the settings', () => {
  it('leaves the env store whole, with the choice, byte for byte', async () => {
    choose({ MY_VALUE: VALUE });
    const before = envText();
    await remove('?keepData=true&keepEnv=true');
    expect(JSON.parse(fs.readFileSync(registryFile, 'utf-8')).instances).toEqual({});
    expect(envText()).toBe(before);
    expect(JSON.parse(before).secret).toEqual(['MY_VALUE']);
  }, LONG);
});
