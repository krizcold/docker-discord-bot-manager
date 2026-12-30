import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14, cases 27, 28, 29, 32, 46 and 86 for POST /api/bots/:id/changes/check: what a save would need and what refuses
// it, asked over the manager's local socket. The real app, stores and containerManager run over nm72-fake.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-check-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  delete process.env.BOT_DOMAIN_BASE;
  delete process.env.DEPLOYMENT_MODE;
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    /** Whether the clone has the commit in place. */
    holds: true,
    sources: {} as Record<string, Record<string, unknown>>,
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
  const getSource = (id: string) => (h.sources[id] ? { id, branch: 'main', lastCommitHash: h.head, lastChecked: '2026-12-22T00:00:00.000Z', ...h.sources[id] } : null);
  return {
    ...real,
    getSource, getAllSources: () => Object.keys(h.sources).map(getSource), sourceHoldsCommit: async () => h.holds,
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
// The rows of the real app with four more: the sheet's "from 1 to 9" and "a, b", a number without bounds, a row without a label.
vi.mock('../../src/config/appCapabilities', async (o) => {
  const caps: any = await (await import('./nx5-nosave')).capsWithoutSaveOrder(await o());
  const row = { description: '', defaultValue: '', required: false, source: 'compose', sensitive: false, autoWired: false };
  const more = [
    { ...row, key: 'WORKERS', displayLabel: 'Workers', inputType: 'number', min: 1, max: 9, step: 1 },
    { ...row, key: 'COLOUR', displayLabel: 'Colour', options: [{ value: 'a' }, { value: 'b' }] },
    { ...row, key: 'RATIO', displayLabel: 'Ratio', inputType: 'number' },
    { ...row, key: 'PLAIN_COUNT', displayLabel: '', inputType: 'number' },
  ];
  return { ...caps, findAppCapabilities: (url: string) => { const c = caps.findAppCapabilities(url); return c?.wizardFields ? { ...c, wizardFields: [...c.wizardFields, ...more] } : c; } };
});
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { format, inspect } from 'util';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { chainRefusal } from '../../src/instance/chain';
import { createServers } from '../../src/webui/server';
import { SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { buildBench } from './nm86-bot';

const { stored, reset, writeBot, runningBot, builtImages, configHostFile } = buildBench(h);

const LONG = 60_000;
/** Stands in every typed value and file text that a test sends; no piece of it may come back or reach a log. */
const SECRET = 'q7Zk4Wx9Jv2Rb8Ty';
/** Stands in the values that are stored before the request. */
const KEPT = 'm3Hd6Fs1Lc5Np0Gu';
const P = '/app/settings.json';
const NOTHING = 'Nothing was saved.';
const NO_DOCKER = `Docker did not answer, so the manager can't tell how to use the changes. ${NOTHING}`;
const TOO_LARGE = `The changes are too large to send at once: more than 2 MB. ${NOTHING}`;
const DAMAGED = `The changes arrived damaged, so they could not be read. Send them again. ${NOTHING}`;
const WHICH_VERSION = "The manager can't tell which version B1 has. Saving these changes builds the newest one, so B1 is updated too. Go on?";
const HOLDS_SOME = 'B1 has changes it could not save yet (2 servers, 1 file). Restarting it now loses them. Go on?';
const MAY_HOLD = "The manager can't confirm that B1 saved the changes it holds. Restarting it now loses any it still holds. Go on?";
const RESTARTS = 'Saving restarts B1. It is offline while it restarts.';
const BUILDS = 'Saving builds B1 again and then restarts it. It stays online while it is built and is offline while it restarts.';

const registryFile = path.join(h.dir, 'instances.json');
const envFile = (name: string) => path.join(h.dir, 'bots', 'b1', 'env', name);

// ─── The request ───

type Reply = { status: number; body: any; text: string };
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\m10-14-check-${process.pid}` : path.join(h.dir, 'manager.sock');
let servers: ReturnType<typeof createServers>;

function request(method: string, url: string, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) };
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

let printed: string[] = [];
let written: string[] = [];

/** The 6 character pieces of the two secrets that a text holds. */
function pieces(text: string): string[] {
  return [SECRET, KEPT].flatMap(secret => Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(i, i + 6)).filter(piece => text.includes(piece)));
}

/** Every file of the manager's folder, by its bytes and the time of its last write. */
function onDisk(dir = h.dir, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { out[path.relative(h.dir, file)] = 'folder'; onDisk(file, out); }
    else if (entry.isFile()) out[path.relative(h.dir, file)] = `${fs.statSync(file).mtimeMs} ${fs.readFileSync(file, 'base64')}`;
  }
  return out;
}
const workLines = () => containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);
const state = () => ({ disk: onDisk(), containers: structuredClone(fake.containers), images: structuredClone(fake.images), busy: containerManager.isBotBusy('b1'), lines: workLines() });
/** The docker calls that change something. */
const CHANGES_DOCKER = /^(build|pull|rmi|rm|run|stop|start|restart|kill|exec|tag|volume (rm|create)|network (rm|create)|compose .* (up|down|rm|stop|start|restart|pull|build|create)( |$))/;

/** Sends a body to the check route and asserts what holds for every answer of it: nothing changed, and nothing typed or stored came out. */
async function sendRaw(body: string, url = '/api/bots/b1/changes/check'): Promise<Reply> {
  const before = state();
  const from = fake.calls.length;
  printed = [];
  written = [];
  const r = await request('POST', url, body);
  expect(state()).toEqual(before);
  expect(written).toEqual([]);
  expect(fake.calls.slice(from).filter(c => CHANGES_DOCKER.test(c))).toEqual([]);
  expect({ answer: pieces(r.text), log: pieces(printed.join('\n')) }).toEqual({ answer: [], log: [] });
  return r;
}
const check = (changes: unknown) => sendRaw(JSON.stringify(changes));

/** The check answers what the save would need. */
async function allowed(changes: unknown): Promise<any> {
  const r = await check(changes);
  expect([r.status, r.body]).toEqual([200, expect.objectContaining({ success: true })]);
  expect(r.body).not.toHaveProperty('problems');
  return r.body;
}
/** The check refuses, with a text that says that nothing was saved, and names no need. */
async function refused(status: number, changes: unknown): Promise<string> {
  const r = await check(changes);
  expect([r.status, r.body]).toEqual([status, expect.objectContaining({ success: false, error: expect.any(String) })]);
  for (const field of ['need', 'asks']) expect(r.body).not.toHaveProperty(field);
  return r.body.error;
}
const endsSaved = (text: string) => expect(text.endsWith(` ${NOTHING}`), text).toBe(true);
/** A refusal that another route gives today too: its text stands first, and the whole says that nothing changed. */
const startsAs = (text: string, today: string) => {
  expect(text.startsWith(today.replace(/\.$/, '')), text).toBe(true);
  expect(text).toMatch(/nothing was (saved|changed|written)\.?$/i);
};

// ─── The bot ───

function patchRecord(patch: Record<string, unknown>): void {
  const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
  const b1 = { ...reg.instances.b1, ...patch };
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete b1[key];
  reg.instances.b1 = b1;
  fs.writeFileSync(registryFile, JSON.stringify(reg));
}
/** b1 built and running, with one plain setting, one secret and one settings file. */
async function running(kind: 'built' | 'ready image' = 'built'): Promise<void> {
  writeBot(false, kind === 'built' ? {} : { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
  await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'info', DISCORD_TOKEN: KEPT } });
  configFileManager.setConfigFiles('b1', [{ path: P, body: `{"key":"${KEPT}"}` }]);
  await runningBot(false);
}
const appNow = () => Object.values(fake.containers).find(c => c.state === 'running');
const maintenance = (state: string, held: unknown) => ({ state, message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: state === 'running' ? 'running' : 'maintenance', held });
const migration = { to: 'postgres', from: 'file', destination: null, companion: false, jobId: 'j1', jobIds: ['j1'], posted: false, started: 0, kept: 0, phase: 'waiting', loginOpened: false, sharers: [], sharersStopped: [], openedAt: '2026-12-22T00:00:00.000Z' };
const newStart = { op: 'new-start', set: 's1', stamp: 'st1', parts: ['folder'], step: 'stopped', sharers: [], openedAt: '2026-12-22T00:00:00.000Z' };
const chain = { id: '11111111-1111-4111-8111-111111111111', kind: 'refit', step: 'one', startedAt: '2026-12-01T10:00:00.000Z', before: { state: 'running', ran: true } };

const WEB = { webAuth: 'public' };
const PLAIN = { settings: { LOG_LEVEL: SECRET } };
const file = (over: Record<string, unknown> = {}) => ({ path: '/app/new.json', body: SECRET, was: null, ...over });
/** The hash of a file's stored text, as the form gets it. */
async function storedHash(p = P): Promise<string> {
  const { body } = await request('GET', '/api/bots/b1/config');
  const hash = body.files.find((f: any) => f.path === p).storedHash;
  expect(hash).toEqual(expect.any(String));
  return hash;
}

beforeAll(async () => {
  servers = createServers();
  await new Promise<void>(resolve => servers.local.listen(socketPath, () => resolve()));
});
beforeEach(async () => {
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { printed.push(format(...args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: null }))))); });
  }
  reset();
  h.holds = true;
  h.sources = {
    src1: { url: SMDB }, src2: { url: 'https://github.com/other/fully-modular-discord-bot' },
    image1: { url: '', sourceType: 'docker-image', imageRef: 'example/other:1' },
  };
  fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
  for (const left of fs.readdirSync(h.dir)) if (left === 'work-logs' || left === 'active-ops.json' || left.includes('.corrupt-')) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((target, ...rest) => { written.push(path.relative(h.dir, String(target))); return write(target, ...rest); });
});
afterEach(() => {
  delete process.env.BOT_DOMAIN_BASE;
  containerManager.releaseDatabaseLane(['b1']);
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>(resolve => { servers.local.close(() => resolve()); servers.local.closeAllConnections(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('M10-14 the check route: what a save would need', () => {
  it('a plain value and a secret on a running bot: a start, in the whole answer', async () => {
    await running();
    expect(await allowed({ settings: { LOG_LEVEL: SECRET, DISCORD_TOKEN: `${SECRET}.token` } }))
      .toMatchObject({ need: 'start', starts: true, because: [], version: 'kept', waits: false, asks: [], text: RESTARTS });
  }, LONG);

  it('every kind of change at once: a build with each reason; the same request again has the same answer, and nothing was stored', async () => {
    await running();
    const changes = {
      settings: { LOG_LEVEL: SECRET, API_KEY: SECRET }, removed: ['DISCORD_TOKEN'],
      files: [{ path: P, body: `{"key":"${SECRET}"}`, was: await storedHash() }, file()], webAuth: 'public', source: 'src2', devSite: 'none',
    };
    const first = await allowed(changes);
    expect(first).toMatchObject({ need: 'build', starts: true, version: 'newest', asks: [], text: BUILDS });
    expect([...first.because].sort()).toEqual(['mounts', 'source', 'web']);
    expect(await allowed(changes)).toEqual(first);
    expect(stored()).toMatchObject({ sourceId: 'src1', envVars: { LOG_LEVEL: 'info' } });
    expect(stored()).not.toHaveProperty('webAuth');
    expect(envManager.getEnvVars('b1')).toMatchObject({ LOG_LEVEL: 'info', DISCORD_TOKEN: KEPT });
    expect(configFileManager.getConfigFiles('b1').map(f => [f.path, f.body])).toEqual([[P, `{"key":"${KEPT}"}`]]);
  }, LONG);

  it.each([['an empty request', {}], ['the stored value', { settings: { LOG_LEVEL: 'info' } }]])('%s: nothing changed', async (_what, changes) => {
    await running();
    expect(await allowed(changes)).toMatchObject({ need: 'none', because: [], waits: false, asks: [], text: 'Nothing changed.' });
  }, LONG);

  it('the hash that the form gets with a stored file is the one the check compares; it changes with the text alone', async () => {
    await running();
    const first = await storedHash();
    expect(await allowed({ files: [{ path: P, enabled: true, was: first }] })).toMatchObject({ need: 'none' });
    configFileManager.setConfigFiles('b1', [{ path: P, body: `{"key":"${KEPT}"}`, readOnly: true }]);
    expect(await storedHash()).toBe(first);
    configFileManager.setConfigFiles('b1', [{ path: P, body: 'other' }]);
    expect(await storedHash()).not.toBe(first);
  }, LONG);
});

describe('M10-14 27 to 29: a question is an answer of 200 with asks', () => {
  /** The image that b1's compose file names. */
  const image = () => {
    const name = builtImages()[0];
    expect(fake.images[name].labels?.['dbm.commit']).toBe('a'.repeat(40));
    return fake.images[name];
  };

  it.each([
    ['the image names no commit', () => { delete image().labels!['dbm.commit']; }],
    ['the clone does not have its commit', () => { image(); h.holds = false; }],
  ] as Array<[string, () => void]>)('27: a build while %s asks for the version, and a yes ends the question', async (_what, prepare) => {
    await running();
    prepare();
    const asked = await allowed(WEB);
    expect(asked).toMatchObject({ need: 'build', starts: true, because: ['web'], waits: false, asks: [{ kind: 'version', text: WHICH_VERSION }], text: BUILDS });
    expect(asked).toHaveProperty('version');
    expect(await allowed({ ...WEB, accept: ['version'] })).toMatchObject({ need: 'build', version: 'newest', asks: [] });
    expect(await allowed(PLAIN)).toMatchObject({ need: 'start', asks: [] });
  }, LONG);

  it('27: a build at a commit that is known asks nothing', async () => {
    await running();
    image();
    expect(await allowed(WEB)).toMatchObject({ need: 'build', version: 'kept', asks: [] });
  }, LONG);

  it('27: docker silent at the label of the image is no question: 503', async () => {
    await running();
    fake.silent = ['image'];
    expect(await refused(503, WEB)).toBe(NO_DOCKER);
  }, LONG);

  it('28: a bot from a ready image that needs a build: its image is here, is gone, docker is silent', async () => {
    await running('ready image');
    expect(await allowed(WEB)).toMatchObject({ need: 'build', because: ['web'], version: 'kept', asks: [] });
    delete fake.images['example/bot:1'];
    expect(await allowed(WEB)).toMatchObject({ need: 'build', asks: [{ kind: 'version', text: WHICH_VERSION }] });
    expect(await allowed({ ...WEB, accept: ['version'] })).toMatchObject({ need: 'build', asks: [] });
    fake.silent = ['image'];
    expect(await refused(503, WEB)).toBe(NO_DOCKER);
  }, LONG);

  it.each([
    ['maintenance', 'no', { state: 'no', guilds: 2, files: 1 }, HOLDS_SOME],
    ['maintenance', 'no, in other numbers', { state: 'no', guilds: 1, files: 2 }, HOLDS_SOME.replace('2 servers, 1 file', '1 server, 2 files')],
    ['maintenance', 'unknown', { state: 'unknown' }, MAY_HOLD],
    ['maintenance', 'yes', { state: 'yes' }, null],
    ['running', 'no', { state: 'no', guilds: 2, files: 1 }, null],
    ['running', 'unknown', { state: 'unknown' }, null],
  ] as const)('29: a running app in %s that answered %s about the changes it holds', async (order, _answer, held, text) => {
    await running();
    patchRecord({ maintenance: maintenance(order, held) });
    const asks = text ? [{ kind: 'unsaved', text }] : [];
    expect(await allowed(PLAIN)).toMatchObject({ need: 'start', starts: true, asks, text: RESTARTS });
    expect(await allowed(WEB)).toMatchObject({ need: 'build', asks });
    expect(await allowed({ ...PLAIN, accept: ['unsaved'] })).toMatchObject({ need: 'start', asks: [] });
    expect(await allowed({})).toMatchObject({ need: 'none', asks: [] });
  }, LONG);

  it('both questions stand in one answer, and a yes to one leaves the other', async () => {
    await running();
    delete image().labels!['dbm.commit'];
    patchRecord({ maintenance: maintenance('maintenance', { state: 'unknown' }) });
    const version = { kind: 'version', text: WHICH_VERSION };
    const unsaved = { kind: 'unsaved', text: MAY_HOLD };
    expect((await allowed(WEB)).asks).toEqual([version, unsaved]);
    expect((await allowed({ ...WEB, accept: ['version'] })).asks).toEqual([unsaved]);
    expect((await allowed({ ...WEB, accept: ['unsaved'] })).asks).toEqual([version]);
    expect((await allowed({ ...WEB, accept: ['unsaved', 'version'] })).asks).toEqual([]);
  }, LONG);

  it('an app that runs while the State is Off is asked about only when the save replaces it', async () => {
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    await running();
    patchRecord({ maintenance: maintenance('off', { state: 'no', guilds: 2, files: 1 }) });
    expect(appNow()).toBeDefined();
    expect(await allowed(PLAIN)).toMatchObject({ need: 'none', starts: false, asks: [], text: 'B1 is Off, so saving does not restart it. It uses the changes from its next start.' });
    expect(await allowed({ devSite: 'on', settings: { DISCORD_CLIENT_SECRET: SECRET, DEVS: '1,2', CLIENT_ID: '111222333444555666' } }))
      .toMatchObject({ need: 'build', starts: true, asks: [{ kind: 'unsaved', text: HOLDS_SOME }] });
  }, LONG);
});

describe('M10-14 32: each refusal of the checks', () => {
  it.each([
    ['bogus', { bogus: 1 }],
    ['settings', { settings: ['LOG_LEVEL'] }],
    ['settings', { settings: { LOG_LEVEL: { is: SECRET } } }],
    ['settings', { settings: { WORKERS: 5 } }],
    ['removed', { removed: 'LOG_LEVEL' }],
    ['removed', { removed: [1] }],
    ['files', { files: { path: P, body: SECRET, was: null } }],
    ['was', { files: [{ path: '/app/new.json', body: SECRET }] }],
    ['body', { files: [file({ body: 5 })] }],
    ['defaultHash', { files: [file({ defaultHash: 'x' })] }],
    ['removedFiles', { removedFiles: [P] }],
    ['webAuth', { webAuth: 'open' }],
    ['devSite', { devSite: 'yes' }],
    ['source', { source: 5 }],
    ['accept', { accept: ['everything'] }],
  ])('check 1: a wrong shape is named by its field (%s)', async (field, changes) => {
    writeBot(false);
    const text = await refused(400, changes);
    endsSaved(text);
    expect(text.slice(0, -NOTHING.length)).toMatch(new RegExp(`\\b${field}\\b`));
  });

  it('check 1: a body that is a list', async () => {
    writeBot(false);
    endsSaved(await refused(400, [PLAIN]));
  });

  it('check 2: no such bot answers as every route does today', async () => {
    writeBot(false);
    const r = await sendRaw(JSON.stringify(PLAIN), '/api/bots/nobody/changes/check');
    expect([r.status, r.body]).toEqual([404, { success: false, error: 'Bot not found' }]);
  });

  it('check 2: a registry that does not read answers as every route does today', async () => {
    writeBot(false);
    fs.writeFileSync(registryFile, '{');
    const today = containerManager.registryFault();
    const r = await check(PLAIN);
    expect([r.status, r.body]).toEqual([503, { success: false, broken: true, error: today }]);
  });

  it.each(['start', 'update'])('check 3: an operation runs on the bot (%s)', async (op) => {
    writeBot(false);
    let release = () => {};
    const held = containerManager.withExternalBotOp('b1', op, () => new Promise<void>(resolve => { release = resolve; }));
    try {
      expect(containerManager.isBotBusy('b1')).toBe(op);
      expect(await refused(409, PLAIN)).toBe(`B1 is being worked on (${op}). ${NOTHING}`);
    } finally {
      release();
      await held;
    }
  });

  it('check 4: a chain is open', async () => {
    writeBot(false);
    patchRecord({ chain });
    const today = chainRefusal(stored());
    expect(today).toContain('Its refit has not ended.');
    startsAs(await refused(409, PLAIN), today!);
  });

  it.each([
    ['', 'an empty name'], ['A=B', 'an equals sign'], ['A B', 'a space'], ['A\nB', 'a line end'], ['A\0B', 'a NUL'],
    ['BOT_ID', 'a name of the manager'], ['BOT_MANAGER_UPDATE_TOKEN', 'a name of the manager'], ['DEV_SITE_URL', 'the address of the dev site'],
  ])('check 5: a setting named %j (%s)', async (name) => {
    writeBot(false);
    const text = await refused(400, { settings: { LOG_LEVEL: 'debug', [name]: SECRET } });
    if (name) expect(text.startsWith(`The setting ${name} can't be saved: `), text).toBe(true);
    else expect(text).toMatch(/^The setting .*can't be saved: /);
    endsSaved(text);
  });

  it('check 5: a setting that the request changes and removes', async () => {
    writeBot(false);
    const text = await refused(400, { settings: { LOG_LEVEL: SECRET }, removed: ['LOG_LEVEL'] });
    expect(text.startsWith("The setting LOG_LEVEL can't be saved: "), text).toBe(true);
    endsSaved(text);
  });

  it('check 6: a value with a NUL', async () => {
    writeBot(false);
    const text = await refused(400, { settings: { LOG_LEVEL: `${SECRET}\0` } });
    expect(text).toContain('LOG_LEVEL');
    endsSaved(text);
  });

  it('check 6: a value with a NUL hides no other wrong value', async () => {
    writeBot(false);
    const r = await check({ settings: { LOG_LEVEL: `${SECRET}\0`, RATIO: `${SECRET}\0`, WORKERS: '10' } });
    expect(r.status).toBe(400);
    expect(r.body.problems.map((p: any) => p.key)).toEqual(['LOG_LEVEL', 'RATIO', 'WORKERS']);
  });

  it('check 7: an env store that does not read', async () => {
    writeBot(false);
    fs.writeFileSync(envFile('storage.json'), '{');
    expect(envManager.getEnvVarsWithStatus('b1').corrupt).toBe(true);
    const text = await refused(409, PLAIN);
    expect(text).toMatch(/env store.*cannot be read/i);
    endsSaved(text);
  });

  it('check 7: damaged key material refuses a secret and a file, and lets a plain value pass', async () => {
    await running();
    vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('the key file is damaged');
    for (const changes of [{ settings: { API_KEY: SECRET } }, { settings: { DATABASE: `https://me:${SECRET}@db.example` } }, { files: [file()] }]) {
      const text = await refused(409, changes);
      expect(text).toContain('the key file is damaged');
      expect(text).toMatch(/nothing was (saved|written)\.$/i);
    }
    expect(await allowed(PLAIN)).toMatchObject({ need: 'start' });
  }, LONG);

  it('check 8: an open migration, for the parts that touch it', async () => {
    writeBot(false);
    patchRecord({ migrate: migration });
    const cases: Array<[unknown, { error: string } | null]> = [
      [{ settings: { DATA_BACKEND: 'postgres' } }, containerManager.migrateEnvRefusal('b1', { vars: { DATA_BACKEND: 'postgres' } })],
      [{ removed: ['DATA_BACKEND'] }, containerManager.migrateEnvRefusal('b1', { removed: ['DATA_BACKEND'] })],
      [{ files: [file()] }, containerManager.migrateRefusal('b1', 'files')],
      [{ removedFiles: [{ path: P, was: 'x' }] }, containerManager.migrateRefusal('b1', 'files')],
      [{ source: 'src2' }, containerManager.migrateRefusal('b1', 'setup')],
    ];
    for (const [changes, today] of cases) {
      expect(today?.error).toContain('A data migration to Postgres is open on this bot');
      startsAs(await refused(409, changes), today!.error);
    }
  });

  it('check 8: an open Start on a new database, for the parts that touch it', async () => {
    writeBot(false);
    patchRecord({ keptOp: newStart });
    const cases: Array<[unknown, { error: string } | null]> = [
      [{ settings: { DATA_BACKEND: 'postgres' } }, containerManager.migrateEnvRefusal('b1', { vars: { DATA_BACKEND: 'postgres' } })],
      [{ files: [file()] }, containerManager.keptOpRefusal('b1', 'files')],
      [{ source: 'src2' }, containerManager.keptOpRefusal('b1', 'setup')],
    ];
    for (const [changes, today] of cases) {
      expect(today?.error).toContain('did not finish on this bot');
      startsAs(await refused(409, changes), today!.error);
    }
  });

  it.each([
    ['a path without a slash at its start', 'app/new.json', { files: [file({ path: 'app/new.json' })] }],
    ['a path that stands twice', '/app/new.json', { files: [file(), file()] }],
    ['a path that is changed and removed', '/app/new.json', { files: [file()], removedFiles: [{ path: '/app/new.json', was: null }] }],
    ['a file that is not stored, without a text', '/app/new.json', { files: [{ path: '/app/new.json', readOnly: false, was: null }] }],
  ])('check 9: %s', async (_what, named, changes) => {
    writeBot(false);
    const text = await refused(400, changes);
    expect(text).toContain(named);
    endsSaved(text);
  });

  it('check 9: a files store that does not read', async () => {
    writeBot(false);
    fs.writeFileSync(envFile('configFiles.json'), '{');
    expect(configFileManager.getConfigFilesWithStatus('b1').corrupt).toBe(true);
    endsSaved(await refused(409, { files: [file()] }));
  });

  it.each([
    ['check 7', 'storage.json', PLAIN], ['check 9', 'configFiles.json', { files: [file()] }],
  ])('%s: the check is the first to read a damaged %s: the store is left as it is, one copy of it is kept beside it, and the refusal names the copy', async (_check, name, changes) => {
    writeBot(false);
    fs.writeFileSync(envFile(name), `{"cut":"${KEPT}`);
    const before = onDisk();
    printed = [];
    const r = await request('POST', '/api/bots/b1/changes/check', JSON.stringify(changes));
    const after = onDisk();
    const added = Object.keys(after).filter(f => !(f in before));
    expect(added).toEqual([expect.stringContaining(`${name}.corrupt-`)]);
    expect(fs.readFileSync(path.join(h.dir, added[0]))).toEqual(fs.readFileSync(envFile(name)));
    delete after[added[0]];
    expect(after).toEqual(before);
    expect([r.status, r.body.success]).toEqual([409, false]);
    expect(r.body.error).toMatch(/cannot be read \(a copy /);
    expect(r.body.error).toContain(`kept beside it as ${name}.corrupt-<time> when it could be read`);
    endsSaved(r.body.error);
    expect({ answer: pieces(r.text), log: pieces(printed.join('\n')) }).toEqual({ answer: [], log: [] });
  });

  it('check 9: a file that was changed, added or removed elsewhere since the form was read', async () => {
    writeBot(false);
    configFileManager.setConfigFiles('b1', [{ path: P, body: 'A' }]);
    const was = await storedHash();
    configFileManager.setConfigFiles('b1', [{ path: P, body: 'B' }]);
    const changed = (p: string) => `The settings file ${p} was changed elsewhere since you opened it. ${NOTHING}`;
    expect(await refused(409, { files: [{ path: P, body: SECRET, was }] })).toBe(changed(P));
    expect(await refused(409, { files: [{ path: P, enabled: false, was }] })).toBe(changed(P));
    expect(await refused(409, { files: [{ path: P, body: SECRET, was: null }] })).toBe(changed(P));
    expect(await refused(409, { removedFiles: [{ path: P, was }] })).toBe(changed(P));
    expect(await refused(409, { files: [file(), { path: P, body: SECRET, was }] })).toBe(changed(P));
    expect(await refused(409, { files: [file({ was })] })).toBe(changed('/app/new.json'));
  });

  it('check 10: a source that is not in the list, one that is no git source, and a bot from a ready image', async () => {
    writeBot(false);
    endsSaved(await refused(409, { source: 'nowhere' }));
    endsSaved(await refused(409, { source: 'image1' }));
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
    startsAs(await refused(409, { source: 'src2' }), new containerManager.ReadyImageSourceError().message);
  });

  it.each(['on', 'off', 'none'])('check 11: the choice %s for an app that has no dev site', async (devSite) => {
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
    expect(await refused(400, { devSite })).toBe(`This bot has no dev site. ${NOTHING}`);
  });

  it('check 11: on where this server can serve no dev site', async () => {
    const values = { DISCORD_CLIENT_SECRET: SECRET, DEVS: '1,2', CLIENT_ID: '111222333444555666' };
    writeBot(false);
    endsSaved(await refused(409, { devSite: 'on', settings: values }));
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    h.mode = 'casaos';
    endsSaved(await refused(409, { devSite: 'on', settings: values }));
  });

  it('check 11: on needs the values that stand after the change', async () => {
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    await running();
    await containerManager.updateBot('b1', { envVars: { DEVS: '1,2', CLIENT_ID: '111222333444555666' } });
    const secretMissing = `The dev site also needs the Discord client secret. ${NOTHING}`;
    expect(await refused(409, { devSite: 'on' })).toBe(secretMissing);
    expect(await refused(409, { devSite: 'on', settings: { DISCORD_CLIENT_SECRET: '  ' } })).toBe(secretMissing);
    expect(await refused(409, { devSite: 'on', settings: { DISCORD_CLIENT_SECRET: SECRET }, removed: ['DEVS'] })).toBe(`The dev site also needs the dev list (DEVS). ${NOTHING}`);
    const two = await refused(409, { devSite: 'on', removed: ['DEVS'] });
    expect(two).toMatch(/^The dev site also needs the Discord client secret.*the dev list \(DEVS\)\. Nothing was saved\.$/);
    expect(await allowed({ devSite: 'on', settings: { DISCORD_CLIENT_SECRET: SECRET } })).toMatchObject({ need: 'build', because: ['site'] });
    expect(await allowed({ devSite: 'off' })).not.toHaveProperty('error');
  }, LONG);

  it('check 12: docker does not say whether the app runs', async () => {
    await running();
    fake.silent = ['ps'];
    expect(await refused(503, PLAIN)).toBe(NO_DOCKER);
  }, LONG);

  it('check 13: what refuses a start, and what refuses a build alone', async () => {
    await running();
    containerManager.holdForDatabaseLane(['b1'], 'A restore');
    startsAs(await refused(409, PLAIN),"A restore is running on this instance's database; Start is refused until it ends");
    containerManager.releaseDatabaseLane(['b1']);
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    containerManager.holdForDatabaseLane(['b1'], 'A restore');
    expect(await allowed(PLAIN)).toMatchObject({ need: 'none', starts: false, text: 'B1 does not run. It uses the changes from its next start.' });
    startsAs(await refused(409, WEB), "A restore is running on this instance's database; Build is refused until it ends");
  }, LONG);

  it('check 13: the source of the bot is gone, which refuses a build, and each save too, since nothing tells that the bot runs that code', async () => {
    await running();
    delete h.sources.src1;
    for (const changes of [WEB, PLAIN, {}]) startsAs(await refused(409, changes), 'The source of this instance is not in the source list');
  }, LONG);

  it('check 13: a bot that was never built, its source gone, the dev site turned on: the build of that start is refused', async () => {
    process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    writeBot(false, { devSiteChoice: 'off' });
    await containerManager.updateBot('b1', { envVars: { DISCORD_CLIENT_SECRET: KEPT, DEVS: '1,2', CLIENT_ID: '111222333444555666' } });
    expect(await allowed({ devSite: 'on' })).toMatchObject({ need: 'start', starts: true, version: 'newest' });
    delete h.sources.src1;
    startsAs(await refused(409, { devSite: 'on' }), 'The source of this instance is not in the source list');
    expect(await allowed(PLAIN)).toMatchObject({ need: 'none' });
  }, LONG);

  it('check 13: a build that would move the bot to the other deployment mode', async () => {
    await running();
    h.mode = 'casaos';
    const today = await containerManager.buildBot('b1');
    expect(today).toMatchObject({ success: false, error: expect.stringContaining('This instance was deployed under docker mode') });
    startsAs(await refused(409, WEB), today.error!);
  }, LONG);

  it('the checks run in the order of the sheet', async () => {
    await running();
    delete fake.images[builtImages()[0]].labels!['dbm.commit'];
    patchRecord({ chain, migrate: migration });
    containerManager.holdForDatabaseLane(['b1'], 'A restore');
    fake.silent = ['ps'];
    const key = vi.spyOn(envManager, 'secretKeyProblem').mockReturnValue('the key file is damaged');
    let release = () => {};
    const held = containerManager.withExternalBotOp('b1', 'start', () => new Promise<void>(resolve => { release = resolve; }));
    const changes: any = { bogus: 1, settings: { 'A B': SECRET, WORKERS: '0' }, files: [file({ path: 'app/new.json' })], source: 'nowhere', devSite: 'on' };
    try {
      expect(await refused(400, changes)).toContain('bogus');
      delete changes.bogus;
      expect(await refused(409, changes)).toContain('B1 is being worked on (start).');
    } finally {
      release();
      await held;
    }
    expect(await refused(409, changes)).toContain('Its refit has not ended.');
    patchRecord({ chain: undefined });
    expect(await refused(400, changes)).toContain("The setting A B can't be saved: ");
    delete changes.settings['A B'];
    expect(await refused(400, changes)).toBe(`Workers takes a whole number from 1 to 9. ${NOTHING}`);
    changes.settings.WORKERS = '5';
    expect(await refused(409, changes)).toContain('the key file is damaged');
    key.mockReturnValue(null);
    expect(await refused(409, changes)).toContain('A data migration to Postgres is open on this bot');
    patchRecord({ migrate: undefined });
    expect(await refused(400, changes)).toContain('app/new.json');
    changes.files = [file()];
    const noSource = await refused(409, changes);
    expect(noSource).not.toMatch(/dev site/i);
    delete changes.source;
    expect(await refused(409, changes)).toMatch(/dev site|web pages/i);
    delete changes.devSite;
    expect(await refused(503, changes)).toBe(NO_DOCKER);
    fake.silent = [];
    expect(await refused(409, changes)).toContain("A restore is running on this instance's database");
    containerManager.releaseDatabaseLane(['b1']);
    expect(await allowed(changes)).toMatchObject({ need: 'build', because: ['mounts'], asks: [{ kind: 'version', text: WHICH_VERSION }] });
  }, LONG);
});

describe('M10-14 46: the numbers and the choices of the app', () => {
  const whole = (label: string, range: string) => `${label} takes a whole number from ${range}.`;

  it.each([
    ['WORKERS', '0', whole('Workers', '1 to 9')],
    ['WORKERS', '10', whole('Workers', '1 to 9')],
    ['WORKERS', '1.5', whole('Workers', '1 to 9')],
    ['WORKERS', '-3', whole('Workers', '1 to 9')],
    ['WORKERS', `5${SECRET}`, 'Workers takes a number.'],
    ['FLEET_SHARD_COUNT', '0', whole('Fleet Shard Count', '1')],
    ['FLEET_TAKEOVER_SECONDS', '14', whole('Fleet Takeover Seconds', '15 to 3600')],
    ['FLEET_TAKEOVER_SECONDS', '3601', whole('Fleet Takeover Seconds', '15 to 3600')],
    ['RATIO', SECRET, 'Ratio takes a number.'],
    ['PLAIN_COUNT', SECRET, 'PLAIN_COUNT takes a number.'],
    ['COLOUR', SECRET, 'Colour takes one of: a, b.'],
    ['FLEET_SHARD_RETURN', SECRET, 'Fleet Shard Return takes one of: true, false.'],
  ])('%s=%s is refused by its label, and the value is not quoted', async (key, value, text) => {
    writeBot(false);
    const r = await check({ settings: { LOG_LEVEL: 'debug', [key]: value } });
    expect([r.status, r.body]).toEqual([400, { success: false, error: `${text} ${NOTHING}`, problems: [{ key, text }] }]);
  });

  it('several wrong values: a problem for each, a sentence for each, and none for the good ones', async () => {
    writeBot(false);
    const r = await check({ settings: { WORKERS: '10', LOG_LEVEL: SECRET, COLOUR: SECRET, RATIO: '1.5', PLAIN_COUNT: SECRET } });
    const problems = [
      { key: 'WORKERS', text: whole('Workers', '1 to 9') },
      { key: 'COLOUR', text: 'Colour takes one of: a, b.' },
      { key: 'PLAIN_COUNT', text: 'PLAIN_COUNT takes a number.' },
    ];
    expect([r.status, r.body.success, r.body.problems]).toEqual([400, false, problems]);
    expect(r.body.error).toBe(`${problems.map(p => p.text).join(' ')} ${NOTHING}`);
  });

  it('a blank passes in each row, and so do the bounds and a listed choice', async () => {
    await running();
    const good = [
      { WORKERS: '', COLOUR: '', RATIO: '', PLAIN_COUNT: '', FLEET_SHARD_COUNT: '', FLEET_TAKEOVER_SECONDS: '', FLEET_SHARD_RETURN: '' },
      { WORKERS: '1', COLOUR: 'a', RATIO: '-1.5', FLEET_SHARD_CAPACITY: '0', FLEET_TAKEOVER_SECONDS: '15', FLEET_SHARD_RETURN: 'true' },
      { WORKERS: '9', COLOUR: 'b', RATIO: '0', FLEET_SHARD_CAPACITY: '400', FLEET_TAKEOVER_SECONDS: '3600', FLEET_SHARD_RETURN: 'false' },
    ];
    for (const settings of good) expect(await allowed({ settings })).toMatchObject({ need: 'start' });
  }, LONG);
});

describe('M10-14 86: a large and a damaged body', () => {
  /** Two new settings files whose request is exactly this long. */
  function sized(bytes: number): string {
    const make = (a: number, b: number) => JSON.stringify({ files: [file({ path: '/app/one.json', body: SECRET + 'x'.repeat(a) }), file({ path: '/app/two.json', body: SECRET + 'x'.repeat(b) })] });
    const rest = bytes - make(0, 0).length;
    const text = make(Math.floor(rest / 2), Math.ceil(rest / 2));
    expect(Buffer.byteLength(text)).toBe(bytes);
    return text;
  }
  const MB = 1024 * 1024;
  const URL = '/api/bots/b1/changes/check';
  /** The one line that the server's error handler may write about a body it could not take. */
  const logsAtMostTheKind = (type: string, status: number) => {
    const line = `[Server] POST ${URL} refused: the request body could not be taken (${type}, status ${status})`;
    expect(printed.filter(l => l !== line)).toEqual([]);
    expect(printed.length).toBeLessThanOrEqual(1);
  };

  it.each([
    ['its address', URL], ['its address in capitals', '/API/BOTS/b1/CHANGES/CHECK'], ['a slash at the end', `${URL}/`], ['both', '/API/Bots/b1/Changes/Check/'],
  ])('settings files of 1.5 MB together are answered (%s)', async (_what, url) => {
    await running();
    const r = await sendRaw(sized(1.5 * MB), url);
    expect([r.status, r.body]).toEqual([200, expect.objectContaining({ success: true, need: 'build', because: ['mounts'], asks: [], text: BUILDS })]);
  }, LONG);

  it('2 MB is taken, a byte more and 2.1 MB are refused with the text of the route', async () => {
    await running();
    expect((await sendRaw(sized(2 * MB))).status).toBe(200);
    for (const bytes of [2 * MB + 1, Math.round(2.1 * MB)]) {
      const r = await sendRaw(sized(bytes));
      expect([r.status, r.body]).toEqual([413, { success: false, error: TOO_LARGE }]);
      logsAtMostTheKind('entity.too.large', 413);
    }
  }, LONG);

  it.each([
    ['cut in the middle of a typed secret', `{"settings":{"DISCORD_TOKEN":"${SECRET.slice(0, 11)}`],
    ['a value without its quotes', `{"settings":{"DISCORD_TOKEN":${SECRET}}}`],
    ['no JSON at all', SECRET],
  ])('a damaged body is refused, and no piece of it is answered or logged (%s)', async (_what, body) => {
    writeBot(false);
    const r = await sendRaw(body);
    expect([r.status, r.body]).toEqual([400, { success: false, error: DAMAGED }]);
    logsAtMostTheKind('entity.parse.failed', 400);
  });

  it.each([
    ['PUT', '/api/bots/b1/config'], ['PUT', URL], ['POST', '/api/bots/b1/changes/checked'], ['POST', '/api/bots/b1/fs/create'],
  ])('150 kB to another route are refused as today (%s %s)', async (method, url) => {
    writeBot(false);
    const before = state();
    const r = await request(method, url, sized(150_000));
    expect([r.status, r.body]).toEqual([413, { success: false, error: 'The request body is over 100 KB. Nothing was changed.' }]);
    expect(state()).toEqual(before);
  });

  it('the save of the Files editor takes 1.5 MB as today, and refuses 2.1 MB and a damaged body with its own texts', async () => {
    await running();
    const write = '/api/bots/b1/fs/write';
    // Each line end takes two bytes in JSON, so the file itself stays under the editor's 1 MB.
    const body = '\n'.repeat(750_000);
    const sent = JSON.stringify({ target: 'host', path: 'large.txt', body });
    expect(Buffer.byteLength(sent)).toBeGreaterThan(1_500_000);
    const saved = await request('PUT', write, sent);
    expect([saved.status, saved.body]).toEqual([200, expect.objectContaining({ success: true, bytes: 750_000 })]);
    expect(fs.readFileSync(saved.body.path, 'utf-8')).toBe(body);
    const large = await request('PUT', write, JSON.stringify({ target: 'host', path: 'large.txt', body: 'x'.repeat(Math.round(2.1 * MB)) }));
    expect([large.status, large.body]).toEqual([413, { success: false, error: 'Too large to save here (over 1 MB); the file was not changed' }]);
    printed = [];
    const damaged = await request('PUT', write, `{"target":"host","path":"large.txt","body":"${SECRET}`);
    expect([damaged.status, damaged.body]).toEqual([400, { success: false, error: 'The save request was not valid JSON; the file was not changed' }]);
    expect(pieces(printed.join('\n') + damaged.text)).toEqual([]);
    expect(fs.readFileSync(saved.body.path, 'utf-8')).toBe(body);
  }, LONG);
});
