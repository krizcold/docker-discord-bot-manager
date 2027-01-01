import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM239, the store of the chosen settings: rows 1, 2, 3, 6, 16 and 26, and a `secret` in the file that is no list of
// names. Asked over the manager's local socket; the real app, stores and containerManager run over nm72-fake.ts, and a
// refused write is a rename that the disk refuses.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm239-store-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    url: '',
    /** The name of every file that a rename put into place, in order. */
    landed: [] as string[],
    /** Called with the target before each rename; what it throws refuses the write. */
    onRename: null as null | ((target: string) => void),
  };
});

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const renameSync = (from: any, to: any) => {
    const target = String(to);
    h.onRename?.(target);
    real.renameSync(from, to);
    h.landed.push(target.split(/[\\/]/).at(-1)!);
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
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { createServers } from '../../src/webui/server';
import { SMDB } from './migrate-fake';
import { buildBench } from './nm86-bot';

const { stored, repoFile, reset, writeBot } = buildBench(h);

const LONG = 60_000;
/** The value of the chosen setting MY_VALUE, a newer one, and that of a second chosen setting. */
const VALUE = 'q7Zk4Wx9Jv2Rb8Ty';
const NEWER = 'w5Tn8Qe3Ua6Yo1Hi';
const SECOND = 'c4Vb7Nm2Xz9As6Df';
const TOKEN = 'm3Hd6Fs1Lc5Np0Gu';
const ADDRESS = `https://user:${NEWER}@example.com/x`;
const LOST = 'v2:000000000000000000000000:00000000000000000000000000000000:00';
const NO_ROOM = 'ENOSPC: no space left on device, rename';

const registryFile = path.join(h.dir, 'instances.json');
const envFile = path.join(h.dir, 'bots', 'b1', 'env', 'storage.json');
const envText = () => fs.readFileSync(envFile, 'utf-8');
const rawEnv = (): any => JSON.parse(envText());
const chosenNow = () => [...(rawEnv().secret ?? [])].sort();

// ─── The request ───

type Reply = { status: number; body: any; text: string };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\nm239-store-${process.pid}` : path.join(h.dir, 'manager.sock');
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
const save = (changes: Record<string, unknown>) => good('POST', '/api/bots/b1/changes', { accept: ['version', 'unsaved'], ...changes });
const putEnv = (body: Record<string, unknown>) => good('PUT', '/api/bots/b1/env', { vars: {}, ...body });
const envRow = async (key: string) => (await good('GET', '/api/bots/b1/env')).body.vars.find((v: any) => v.key === key);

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
function patchRecord(envVars: Record<string, string>): void {
  const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
  Object.assign(reg.instances.b1.envVars, envVars);
  fs.writeFileSync(registryFile, JSON.stringify(reg));
}
/** Refuses the saves of the registry with these numbers, counted from now. */
function refuseRegistry(...numbers: number[]): void {
  let n = 0;
  h.onRename = (target) => {
    if (target !== registryFile || !numbers.includes(++n)) return;
    throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' });
  };
}

/** MY_VALUE stands encrypted with this value and as a chosen setting, and not in plain. */
function expectChosen(value: string, names = ['MY_VALUE']): void {
  const raw = rawEnv();
  expect(raw.vars).not.toHaveProperty('MY_VALUE');
  expect(envManager.decryptOrNull(raw.encrypted.MY_VALUE ?? '')).toBe(value);
  expect(chosenNow()).toEqual(names);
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
  for (const left of fs.readdirSync(h.dir)) if (left === 'work-logs' || left === 'active-ops.json') fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  await written();
  h.landed.length = 0;
});
afterEach(() => {
  h.onRename = null;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const DOORS: Array<[string, (vars: Record<string, string>) => Promise<Reply>]> = [
  ['POST /changes', settings => save({ settings })],
  ['PUT /env', vars => putEnv({ vars })],
  ['PUT /:id', envVars => good('PUT', '/api/bots/b1', { envVars })],
];

describe('NM239 row 1: how a value is stored', () => {
  describe.each(DOORS)('through %s', (_door, send) => {
    it.each([['a plain text', NEWER], ['a blank', ''], ['an address with a password', ADDRESS]])('a new value of a chosen setting stays a secret: %s', async (_what, value) => {
      choose({ MY_VALUE: VALUE });
      await send({ MY_VALUE: value });
      expectChosen(value);
    }, LONG);

    it('a chosen address with a password stays a secret when a value without one follows', async () => {
      choose({ MY_VALUE: ADDRESS });
      await send({ MY_VALUE: 'https://example.com/x' });
      expectChosen('https://example.com/x');
    }, LONG);

    it('another setting saved leaves the choice and the stored form of the chosen ones', async () => {
      choose({ MY_VALUE: VALUE, MY_SECOND: SECOND });
      const { encrypted } = rawEnv();
      await send({ LOG_LEVEL: 'debug' });
      expect(rawEnv().vars).toMatchObject({ LOG_LEVEL: 'debug', COLOUR: 'red' });
      expect(rawEnv().encrypted).toEqual(encrypted);
      expect(chosenNow()).toEqual(['MY_SECOND', 'MY_VALUE']);
    }, LONG);

    it('a bot without a chosen setting has the two maps in its file and nothing else, byte for byte', async () => {
      await send({ LOG_LEVEL: 'debug', MY_VALUE: 'shown' });
      const { vars, encrypted } = rawEnv();
      expect(vars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug', COLOUR: 'red', MY_VALUE: 'shown' });
      expect(Object.keys(encrypted)).toEqual(['DISCORD_TOKEN']);
      expect(envText()).toBe(JSON.stringify({ vars, encrypted }, null, 2));
    }, LONG);
  });

  it('a request that chooses a setting stores its value and the choice in one write', async () => {
    await save({ settings: { MY_VALUE: VALUE, LOG_LEVEL: 'debug' }, secrets: ['MY_VALUE'] });
    expect(h.landed.filter(name => name === 'storage.json')).toHaveLength(1);
    expectChosen(VALUE);
    expect(rawEnv().vars).toMatchObject({ LOG_LEVEL: 'debug' });
  }, LONG);

  it('a request that chooses a stored setting without a value takes the plain one out of the file', async () => {
    await putEnv({ vars: { MY_VALUE: VALUE } });
    expect(rawEnv().vars.MY_VALUE).toBe(VALUE);
    await save({ secrets: ['MY_VALUE'] });
    expectChosen(VALUE);
    expect(envText()).not.toContain(VALUE);
  }, LONG);

  it('a name that is a secret by itself is taken and not listed; one that is hidden by its value alone is listed', async () => {
    await save({ settings: { DISCORD_TOKEN: NEWER, MY_LINK: ADDRESS }, secrets: ['DISCORD_TOKEN', 'MY_LINK'] });
    expect(rawEnv().secret).toEqual(['MY_LINK']);
    expect(envManager.getEnvVars('b1')).toMatchObject({ DISCORD_TOKEN: NEWER, MY_LINK: ADDRESS });
    await putEnv({ vars: { MY_LINK: 'https://example.com/x' } });
    expect(rawEnv().vars).not.toHaveProperty('MY_LINK');
  }, LONG);

  it('only names that are secrets by themselves: the file gets no list', async () => {
    await save({ settings: { DISCORD_TOKEN: NEWER }, secrets: ['DISCORD_TOKEN'] });
    expect(envManager.getEnvVars('b1').DISCORD_TOKEN).toBe(NEWER);
    expect(rawEnv()).not.toHaveProperty('secret');
  }, LONG);

  it.each<[string, (vars: Record<string, string>, chosen: string[]) => void]>([
    ['setEnvVars', (vars, chosen) => envManager.setEnvVars('b1', vars, chosen)],
    ['changeEnvVars', (vars, chosen) => { envManager.changeEnvVars('b1', vars, [], chosen); }],
  ])('%s takes the names as its last argument, lists each once, and the reader answers them', (_name, store) => {
    store({ MY_VALUE: VALUE, LOG_LEVEL: 'debug' }, ['MY_VALUE']);
    store({ MY_VALUE: NEWER, MY_SECOND: SECOND, DISCORD_TOKEN: TOKEN }, ['MY_VALUE', 'MY_SECOND', 'DISCORD_TOKEN']);
    expectChosen(NEWER, ['MY_SECOND', 'MY_VALUE']);
    const read = envManager.getEnvVarsWithStatus('b1');
    expect([...read.chosen].sort()).toEqual(['MY_SECOND', 'MY_VALUE']);
    expect(read).toMatchObject({ corrupt: false, undecryptable: [], vars: { MY_VALUE: NEWER, MY_SECOND: SECOND, LOG_LEVEL: 'debug' } });
  });

  it('the one question: a chosen name is a secret, and without the list the name and the value decide as before', () => {
    expect(envManager.isSensitive('MY_VALUE', 'x', ['MY_VALUE'])).toBe(true);
    expect(envManager.isSensitive('MY_VALUE', undefined, ['MY_VALUE'])).toBe(true);
    for (const [key, value, answer] of [['MY_VALUE', 'x', false], ['MY_VALUE', ADDRESS, true], ['my_api_key', 'x', true], ['DATA_BACKEND_URL', 'x', true]] as const) {
      expect(envManager.isSensitive(key, value, [])).toBe(answer);
      expect(envManager.isSensitive(key, value, ['MY_SECOND'])).toBe(answer);
    }
  });

  it('a bot without an env store has nothing chosen', () => {
    fs.rmSync(envFile);
    expect(envManager.getEnvVarsWithStatus('b1')).toEqual({ vars: {}, undecryptable: [], encrypted: [], corrupt: false, chosen: [] });
  });
});

describe('NM239 row 2: a removal takes the choice off with the value', () => {
  it.each<[string, (key: string) => Promise<Reply>]>([
    ['POST /changes', key => save({ removed: [key] })],
    ['PUT /env', key => putEnv({ removed: [key] })],
    ['DELETE /env/:key', key => good('DELETE', `/api/bots/b1/env/${key}`)],
  ])('through %s: the other choice stays, the setting added anew is plain, and with the last one the list goes', async (_door, remove) => {
    choose({ MY_VALUE: VALUE, MY_SECOND: SECOND });
    await remove('MY_VALUE');
    expect(Object.keys(rawEnv().encrypted).sort()).toEqual(['DISCORD_TOKEN', 'MY_SECOND']);
    expect(rawEnv().vars).not.toHaveProperty('MY_VALUE');
    expect(rawEnv().secret).toEqual(['MY_SECOND']);

    await putEnv({ vars: { MY_VALUE: 'shown' } });
    expect(rawEnv().vars.MY_VALUE).toBe('shown');
    expect(rawEnv().secret).toEqual(['MY_SECOND']);
    expect(await envRow('MY_VALUE')).toMatchObject({ sensitive: false, value: 'shown', isSet: true });

    await remove('MY_SECOND');
    expect(Object.keys(rawEnv())).toEqual(['vars', 'encrypted']);
  }, LONG);
});

describe('NM239 row 3: the put-back after a refused save of the record', () => {
  const PUT_BACK = `Error: The instance record could not be written (${NO_ROOM}), so nothing was saved; the env store was put back as it was`;
  const NOT_REMOVED = `Error: The instance record could not be written (${NO_ROOM}), so MY_VALUE was not removed; retry the removal`;

  it.each<[string, () => Promise<Reply>, string]>([
    ['a new value', () => request('PUT', '/api/bots/b1/env', { vars: { MY_VALUE: NEWER, LOG_LEVEL: 'debug' } }), PUT_BACK],
    ['a rename', () => request('PUT', '/api/bots/b1/env', { vars: {}, removed: ['MY_VALUE'], renamed: { MY_NEW: 'MY_VALUE' } }), PUT_BACK],
    ['a removal', () => request('DELETE', '/api/bots/b1/env/MY_VALUE'), NOT_REMOVED],
  ])('%s: the stored form and the choice are as they were', async (_what, send, error) => {
    choose({ MY_VALUE: VALUE, MY_SECOND: SECOND });
    const before = rawEnv();
    refuseRegistry(1);
    const r = await send();
    expect([r.status, r.body]).toEqual([500, { success: false, error }]);
    expect(rawEnv().vars).toEqual(before.vars);
    expect(rawEnv().encrypted).toEqual(before.encrypted);
    expect(chosenNow()).toEqual(['MY_SECOND', 'MY_VALUE']);
  }, LONG);

  it('a setting that was plain is plain and not chosen again', async () => {
    await putEnv({ vars: { MY_VALUE: 'shown' } });
    const before = envText();
    const snap = envManager.snapshotStoredKeys('b1', ['MY_VALUE']);
    envManager.setEnvVars('b1', { MY_VALUE: VALUE }, ['MY_VALUE']);
    expectChosen(VALUE);
    envManager.restoreStoredKeys('b1', snap);
    expect(rawEnv()).toEqual(JSON.parse(before));
  }, LONG);

  it('POST /changes puts the whole file back byte for byte', async () => {
    choose({ MY_VALUE: VALUE });
    const before = envText();
    let stores = 0;
    h.onRename = (target) => {
      if (target === envFile) stores++;
      if (target === registryFile && stores === 1) throw Object.assign(new Error(NO_ROOM), { code: 'ENOSPC' });
    };
    const r = await request('POST', '/api/bots/b1/changes', { settings: { MY_VALUE: NEWER } });
    expect([r.status, r.body]).toEqual([500, expect.objectContaining({ success: false, error: `Nothing was saved: ${NO_ROOM}.` })]);
    expect(stores).toBe(2);
    expect(envText()).toBe(before);
  }, LONG);
});

describe('NM239 row 6: a save of the registry', () => {
  it('goes by the name and the value, and reads no env store', () => {
    patchRecord({ OLD_SECRET: VALUE, MY_LINK: ADDRESS });
    fs.writeFileSync(envFile, 'not json');
    printed = [];
    containerManager.updateInstanceAutoUpdate('b1', true);
    expect(stored()).toMatchObject({ autoUpdate: true, envVars: { COLOUR: 'red', LOG_LEVEL: 'info' } });
    for (const gone of ['OLD_SECRET', 'MY_LINK']) expect(stored().envVars).not.toHaveProperty(gone);
    expect(printed.filter(line => line.includes('[EnvManager]'))).toEqual([]);
    expect(fs.readdirSync(path.dirname(envFile)).filter(name => name.includes('.corrupt-'))).toEqual([]);
  });

  it('the next save of the settings takes a plain copy of a chosen setting off the record', async () => {
    choose({ MY_VALUE: VALUE });
    patchRecord({ MY_VALUE: VALUE });
    await save({ settings: { LOG_LEVEL: 'debug' } });
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug', COLOUR: 'red' });
    expect(fs.readFileSync(registryFile, 'utf-8')).not.toContain(VALUE);
    expectChosen(VALUE);
  }, LONG);

  it.each(DOORS)('a stored value that no longer decrypts: a save of another setting keeps the plain copy on the record, and a new value takes it off (%s)', async (_door, send) => {
    choose({ MY_VALUE: VALUE, MY_SECOND: SECOND });
    const raw = rawEnv();
    raw.encrypted.MY_VALUE = LOST;
    fs.writeFileSync(envFile, JSON.stringify(raw, null, 2));
    patchRecord({ MY_VALUE: VALUE, MY_SECOND: SECOND });
    await send({ LOG_LEVEL: 'debug' });
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug', COLOUR: 'red', MY_VALUE: VALUE });
    expect(rawEnv().encrypted.MY_VALUE).toBe(LOST);
    await send({ MY_VALUE: NEWER });
    expect(stored().envVars).toEqual({ DATA_BACKEND: 'file', LOG_LEVEL: 'debug', COLOUR: 'red' });
    expectChosen(NEWER, ['MY_SECOND', 'MY_VALUE']);
  }, LONG);
});

describe('NM239 row 16: the settings of a bot, GET /:id/env', () => {
  const SEEN = { sensitive: true, value: '', isSet: true };

  it.each([['the source describes it as plain', 'MY_VALUE=shown\n'], ['the source does not have it', 'OTHER=1\n']])('a chosen setting is hidden: %s', async (_what, example) => {
    repoFile('.env.example', example);
    try {
      choose({ MY_VALUE: VALUE });
      expect(await envRow('MY_VALUE')).toMatchObject(SEEN);
      await putEnv({ vars: { MY_VALUE: NEWER } });
      const r = await good('GET', '/api/bots/b1/env');
      expect(r.body.vars.find((v: any) => v.key === 'MY_VALUE')).toMatchObject(SEEN);
      expect(r.text).not.toContain(NEWER);
      expect(await envRow('COLOUR')).toMatchObject({ sensitive: false, value: 'red', isSet: true });
    } finally { repoFile('.env.example', null); }
  }, LONG);

  it('a chosen setting whose value no longer decrypts is hidden and named so, and another save keeps its stored form and the choice', async () => {
    choose({ MY_VALUE: VALUE });
    const raw = rawEnv();
    raw.encrypted.MY_VALUE = LOST;
    fs.writeFileSync(envFile, JSON.stringify(raw, null, 2));
    expect(await envRow('MY_VALUE')).toMatchObject({ ...SEEN, undecryptable: true });
    await putEnv({ vars: { LOG_LEVEL: 'debug' } });
    expect(rawEnv().encrypted.MY_VALUE).toBe(LOST);
    expect(rawEnv().secret).toEqual(['MY_VALUE']);
  }, LONG);
});

describe('NM249: a row that the source marks for its example value, under a plain name', () => {
  const PLAIN = 'redis://cache:6379';
  const WITH_PASSWORD = `redis://user:${NEWER}@cache:6379`;
  const HIDDEN = { sensitive: true, value: '', isSet: true };
  const SHOWN = { sensitive: false, value: PLAIN, isSet: true };
  beforeEach(() => repoFile('config.example.json', JSON.stringify({ cacheUri: `redis://user:${SECOND}@cache:6379` })));

  /** What each place of the manager has for a setting of b1, and the text of the three answers. */
  async function places(key: string) {
    const list = await good('GET', '/api/bots');
    const vault = await good('GET', '/api/vault');
    const settings = await good('GET', '/api/bots/b1/env');
    return {
      values: {
        store: rawEnv().vars[key], record: stored().envVars[key], list: list.body.bots.find((b: any) => b.id === 'b1').envVars[key],
        vault: vault.body.groups.find((g: any) => g.id === 'b1').entries.find((e: any) => e.key === key).value,
        settings: settings.body.vars.find((v: any) => v.key === key).value,
      },
      text: list.text + vault.text + settings.text,
    };
  }

  it('N3: the row is hidden while nothing is stored, and then by what the store made of the value', async () => {
    const r = await good('GET', '/api/bots/b1/env');
    expect(r.body.vars.find((v: any) => v.key === 'cacheUri')).toMatchObject({ sensitive: true, value: '', isSet: false });
    expect(r.text).not.toContain(SECOND);
    await save({ settings: { cacheUri: PLAIN } });
    expect(await envRow('cacheUri')).toMatchObject(SHOWN);
    await save({ settings: { cacheUri: WITH_PASSWORD } });
    expect(await envRow('cacheUri')).toMatchObject(HIDDEN);
    await save({ settings: { cacheUri: PLAIN } });
    expect(await envRow('cacheUri')).toMatchObject(SHOWN);
    await save({ settings: { cacheUri: PLAIN }, secrets: ['cacheUri'] });
    expect(await envRow('cacheUri')).toMatchObject(HIDDEN);
  }, LONG);

  it.each(DOORS)('N4: a value without a password is the same in the store, on the record, in the list, in the vault and in the settings (%s)', async (_door, send) => {
    await send({ cacheUri: PLAIN });
    expect((await places('cacheUri')).values).toEqual({ store: PLAIN, record: PLAIN, list: PLAIN, vault: PLAIN, settings: PLAIN });
  }, LONG);

  it.each(DOORS)('N4: a token that a source file names is encrypted, off the record and in no answer (%s)', async (_door, send) => {
    repoFile('index.js', 'start(process.env.MUSICBOT_TOKEN);\n');
    expect(await envRow('MUSICBOT_TOKEN')).toMatchObject({ sensitive: true, required: true, isSet: false });
    await send({ MUSICBOT_TOKEN: NEWER });
    expect(envManager.decryptOrNull(rawEnv().encrypted.MUSICBOT_TOKEN ?? '')).toBe(NEWER);
    const { values, text } = await places('MUSICBOT_TOKEN');
    expect(values).toEqual({ store: undefined, record: undefined, list: undefined, vault: '', settings: '' });
    expect(text).not.toContain(NEWER);
  }, LONG);

  it('N6: a stored value that no longer decrypts is hidden and named so', async () => {
    await save({ settings: { cacheUri: WITH_PASSWORD } });
    const raw = rawEnv();
    raw.encrypted.cacheUri = LOST;
    fs.writeFileSync(envFile, JSON.stringify(raw, null, 2));
    expect(await envRow('cacheUri')).toMatchObject({ ...HIDDEN, undecryptable: true });
  }, LONG);

  it.each(DOORS)('N7: a setting that is hidden for its stored address alone is shown once a value without a password takes its place, and stays hidden when `secrets` names it (%s)', async (_door, send) => {
    repoFile('.env.example', 'REDIS_URL=\n');
    await send({ REDIS_URL: WITH_PASSWORD });
    expect(await envRow('REDIS_URL')).toMatchObject(HIDDEN);
    await send({ REDIS_URL: PLAIN });
    expect(rawEnv().vars.REDIS_URL).toBe(PLAIN);
    expect(rawEnv().encrypted).not.toHaveProperty('REDIS_URL');
    expect(await envRow('REDIS_URL')).toMatchObject(SHOWN);
    await send({ REDIS_URL: WITH_PASSWORD });
    await save({ settings: { REDIS_URL: PLAIN }, secrets: ['REDIS_URL'] });
    expect(rawEnv().vars).not.toHaveProperty('REDIS_URL');
    expect(await envRow('REDIS_URL')).toMatchObject(HIDDEN);
  }, LONG);
});

describe('NM239 row 26: the settings that a source offers for a new bot', () => {
  it('go by the name and the default alone, also when a bot of that source has the setting chosen', async () => {
    repoFile('.env.example', 'MY_VALUE=shown\nMY_API_KEY=\n');
    try {
      const ask = async () => (await good('GET', '/api/sources/src1/envs')).body.vars;
      const before = await ask();
      expect(before.find((v: any) => v.key === 'MY_VALUE')).toMatchObject({ sensitive: false, defaultValue: 'shown' });
      choose({ MY_VALUE: VALUE });
      expect(await ask()).toEqual(before);
    } finally { repoFile('.env.example', null); }
  }, LONG);
});

describe('NM239: a `secret` in the file that is no list of names', () => {
  const DAMAGED = 'The env store cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it first. Nothing was saved.';
  const REFUSED = 'Error: The env store for bot b1 exists but cannot be read; refusing to overwrite it. Repair or replace storage.json (a copy of the damaged file is kept beside it as storage.json.corrupt-<time> when it could be read), or delete storage.json to deliberately start with an empty store and re-enter the values.';

  it.each<[string, unknown]>([
    ['a text', 'MY_VALUE'], ['an object', { MY_VALUE: true }], ['null', null], ['true', true], ['a list with a number', ['MY_VALUE', 5]], ['a list with null', [null]],
  ])('%s: the store does not read, and no save writes over it', async (_what, secret) => {
    choose({ MY_VALUE: VALUE });
    const text = JSON.stringify({ ...rawEnv(), secret }, null, 2);
    fs.writeFileSync(envFile, text);

    const seen = (await good('GET', '/api/bots/b1/env')).body;
    expect(seen).toMatchObject({ storeBroken: true, valid: false });
    expect(seen.corruptCopies).toHaveLength(1);
    expect(envManager.getEnvVarsWithStatus('b1')).toEqual({ vars: {}, undecryptable: [], encrypted: [], corrupt: true, chosen: [] });

    const changes = await request('POST', '/api/bots/b1/changes', { settings: { LOG_LEVEL: 'debug' } });
    expect([changes.status, changes.body]).toEqual([409, { success: false, error: DAMAGED }]);
    const put = await request('PUT', '/api/bots/b1/env', { vars: { LOG_LEVEL: 'debug' } });
    expect([put.status, put.body]).toEqual([500, { success: false, error: REFUSED }]);
    expect(envText()).toBe(text);
    expect(stored().envVars.LOG_LEVEL).toBe('info');
  }, LONG);

  it('an empty list reads as nothing chosen, and the next save leaves it out', async () => {
    fs.writeFileSync(envFile, JSON.stringify({ ...rawEnv(), secret: [] }, null, 2));
    await putEnv({ vars: { MY_VALUE: 'shown' } });
    expect(rawEnv().vars.MY_VALUE).toBe('shown');
    expect(Object.keys(rawEnv())).toEqual(['vars', 'encrypted']);
  }, LONG);
});
