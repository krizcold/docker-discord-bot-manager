import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8B: the last work of a bot in the list of bots, its seen mark, its log, and the works of bots that are gone.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-routes-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    pgDump: null as null | (() => any), broadcasts: [] as Array<{ type: string; data: any }>,
  };
});

vi.mock('child_process', async (importOriginal) => {
  const mod: any = (await import('./nm72-fake')).childProcessMock(await importOriginal());
  const { withDumpHolder } = await import('./dump-fake');
  const spawn = withDumpHolder((cmd, args, opts) => (args.includes('pg_dump') ? h.pgDump!() : mod.spawn(cmd, args, opts)));
  return { ...mod, spawn, default: { ...mod, spawn } };
});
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
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string, data: any) => { h.broadcasts.push({ type, data }); } }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => {
    if (h.fetchError) throw new Error(h.fetchError);
    return { hasUpdates: false, behindBy: 0 };
  };
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, getCommitsBehind: async () => 0,
    fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld), sourceHoldsCommit: async () => true,
  };
});
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async () => ({ dm: 'sent' }),
}));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import { EventEmitter } from 'events';
import express from 'express';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { PassThrough } from 'stream';
import { logCollectors } from '../../src/build/logCollector';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { FLEET_DB, resetMigrate, SMDB } from './migrate-fake';
import { fake } from './nm72-fake';
import { buildBench } from './nm86-bot';

const { stored, reset, writeBot } = buildBench(h);

const registryFile = path.join(h.dir, 'instances.json');
const registry = (): any => JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
const folderOf = (bot: string) => path.join(h.dir, 'work-logs', bot);
const fileOf = (id: string, bot = 'b1') => path.join(folderOf(bot), `${id}.json`);
const NOT_KEPT = 'The lines of this work were not kept.';
const TS_LINE = "src/index.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";

// ─── The routes, over the router the manager mounts ───

type Answer = { status: number; body: any };
let server: http.Server;
let port = 0;
async function listen(routes: typeof createBotRoutes): Promise<{ server: http.Server; port: number }> {
  const app = express();
  app.use(express.json());
  app.use('/api/bots', routes({ clients: new Set() } as any));
  const s = http.createServer(app);
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', () => resolve()));
  return { server: s, port: (s.address() as net.AddressInfo).port };
}
/** `body` is null for an answer that is not JSON, such as the one for a route that does not exist. */
function call(method: string, route: string, body?: unknown, at = port): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const headers = text ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } : {};
    const req = http.request({ host: '127.0.0.1', port: at, method, path: `/api/bots${route}`, agent: false, headers }, (res) => {
      let all = '';
      res.on('data', c => { all += c; });
      res.on('end', () => {
        let parsed: any = null;
        try { parsed = JSON.parse(all); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(text);
  });
}
const list = async (at = port): Promise<any> => {
  const { status, body } = await call('GET', '', undefined, at);
  expect(status).toBe(200);
  return body;
};
const listed = async (id = 'b1'): Promise<any> => (await list()).bots.find((b: any) => b.id === id);
const seen = (bot: string, body: unknown) => call('PUT', `/${encodeURIComponent(bot)}/last-work/seen`, body);
const workLog = (bot: string, query = '') => call('GET', `/${encodeURIComponent(bot)}/work-log${query}`);

// ─── The works ───

/** The outcome of a work that just ended on b1. */
function ended(kind: string, outcome: string): any {
  const work = stored().lastWork;
  expect(work, `the ${kind} left no outcome`).toMatchObject({ id: expect.any(String), kind, outcome });
  return work;
}
async function goodBuild(): Promise<any> {
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  return ended('build', 'good');
}
async function badBuild(): Promise<any> {
  fake.buildFail = () => TS_LINE;
  try { expect(await containerManager.buildBot('b1')).toMatchObject({ success: false }); } finally { fake.buildFail = null; }
  return ended('build', 'bad');
}

const dumps: Array<() => void> = [];
let dumpFails: string | null = null;
/** Presses Back up now; resolves once pg_dump runs, with `end`, which lets it end and answers what the route said. */
async function backupRuns(bot = 'b1'): Promise<{ end: () => Promise<Answer> }> {
  const before = dumps.length;
  const answer = call('POST', `/${bot}/fleet-backups/now`);
  answer.catch(() => {});
  await vi.waitFor(() => expect(dumps.length).toBe(before + 1), { timeout: 15_000, interval: 5 });
  return { end: () => { dumps[before](); return answer; } };
}
h.pgDump = () => {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  const fails = dumpFails;
  dumps.push(() => {
    child.stdout.end(fails ? '' : 'PGDMP');
    child.stderr.end(fails ? `${fails}\n` : '');
    setImmediate(() => child.emit('close', fails ? 1 : 0));
  });
  return child;
};

/** A stopped bot that was never built and whose own database runs. */
function addDatabaseBot(id: string, name: string): void {
  const reg = fs.existsSync(registryFile) ? registry() : { instances: {} };
  const containerName = `${id}-fleet-postgres`;
  fake.containers[containerName] = { project: id, service: 'fleet-postgres', image: 'postgres:16-alpine', imageId: 'sha256:pg', state: 'running', created: 1, def: '{}' };
  reg.instances[id] = {
    id, sanitizedName: id, displayName: name, titleName: name, status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB, envVars: {}, lastBuiltCommit: null,
    fleetDb: { ...FLEET_DB, containerName, volume: `${containerName}-data`, password: 'Db7Pw2Gx9Ns4' }, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
  };
  fs.mkdirSync(path.join(h.dir, 'bots', id, 'env'), { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify(reg));
  envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: `postgresql://${FLEET_DB.user}:Db7Pw2Gx9Ns4@${containerName}:5432/${FLEET_DB.db}` });
}
/** A backup that ends after its bot was deleted; answers the entry it leaves. */
async function goneBackup(id: string, name: string): Promise<any> {
  addDatabaseBot(id, name);
  const backup = await backupRuns(id);
  try {
    expect(await call('DELETE', `/${id}?keepData=true&keepEnv=false`)).toMatchObject({ status: 200, body: { success: true } });
  } finally {
    await backup.end();
  }
  const entry = registry().goneWork?.[0];
  expect(entry, `the backup of the deleted ${name} left no outcome`).toMatchObject({ botId: id, name, work: { kind: 'backup' } });
  return entry;
}

/** Refuses every write of this file whose text matches, until it is lifted. */
function refuseWrites(file: RegExp, match: (text: string) => boolean = () => true): () => void {
  const write = storeFile.writeFileAtomic;
  const spy = vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((target, data, ...rest) => {
    if (file.test(String(target)) && match(String(data))) throw new Error('ENOSPC: no space left on device');
    return write(target, data, ...rest);
  });
  return () => spy.mockRestore();
}

beforeAll(async () => { ({ server, port } = await listen(createBotRoutes)); });
beforeEach(() => {
  reset();
  resetMigrate();
  resetHolder();
  dumpFails = null;
  h.broadcasts.length = 0;
  for (const name of ['active-ops.json', 'work-logs', 'backups', 'outside']) fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
});
afterEach(() => {
  for (const end of dumps.splice(0)) end();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(async () => {
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('M10-8 53. a window that opens while a backup runs', () => {
  it('the list shows the backup and no operation, and neither after its end', async () => {
    addDatabaseBot('b1', 'B1');
    const before = await goodBuild();
    const backup = await backupRuns();
    try {
      const bot = await listed();
      expect(bot.backupRunning).toEqual({ id: expect.any(String), startedAt: expect.any(String) });
      expect(Number.isNaN(Date.parse(bot.backupRunning.startedAt))).toBe(false);
      expect(bot.activeOp).toBeNull();
      expect(bot.lastWork).toEqual(before);
      expect(stored().backupRunning).toEqual({ ...bot.backupRunning, after: before.id });
    } finally {
      expect(await backup.end()).toMatchObject({ status: 200, body: { success: true, file: expect.any(String) } });
    }
    const after = await listed();
    expect(after.backupRunning).toBeNull();
    expect(after.lastWork).toMatchObject({ kind: 'backup', by: 'person', outcome: 'good', seen: false, steps: [], log: true });
    expect(stored()).not.toHaveProperty('backupRunning');
  }, 40_000);

  it('the list names no other work that ran beside the last one', async () => {
    addDatabaseBot('b1', 'B1');
    const backup = await backupRuns();
    try {
      await goodBuild();
      const bot = await listed();
      expect(stored().ranBeside).toEqual([bot.backupRunning.id]);
      expect(bot).not.toHaveProperty('ranBeside');
    } finally {
      await backup.end();
    }
  }, 40_000);

  it('a backup that a restart of the manager cut is not shown as running', async () => {
    writeBot(false);
    const reg = registry();
    reg.instances.b1.backupRunning = { id: 'w1', startedAt: '2026-12-27T00:00:00.000Z' };
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    expect((await listed()).backupRunning).toBeNull();
  });
});

describe('M10-8 54. a bot on which nothing ran', () => {
  it('each field is null, and the works of bots that are gone are an empty list', async () => {
    writeBot(false);
    const all = await list();
    const none = { lastWork: null, failedWork: null, backupRunning: null };
    expect(all.bots[0]).toMatchObject(none);
    expect(all.goneWork).toEqual([]);
    expect((await call('GET', '/b1')).body.bot).toMatchObject(none);
  });

  it('a push of the bot carries the same fields', async () => {
    writeBot(false);
    expect(await call('PUT', '/b1/auto-update', { enabled: true })).toMatchObject({ status: 200 });
    const push = h.broadcasts.find(b => b.type === 'bot:updated');
    expect(push?.data).toMatchObject({ id: 'b1', lastWork: null, failedWork: null, backupRunning: null });
  });
});

describe('M10-8 55. the seen mark', () => {
  it.each([
    ['no body', undefined],
    ['no id', {}],
    ['an empty id', { id: '' }],
    ['an id that is not a text', { id: 7 }],
  ])('%s: 400', async (_name, body) => {
    writeBot(false);
    expect(await seen('b1', body)).toEqual({ status: 400, body: { success: false, error: 'id is required' } });
  });

  it('neither a bot nor one that is gone: 404', async () => {
    writeBot(false);
    expect(await seen('b9', { id: 'w1' })).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  });

  it("the last work's id: seen, saved and told to the open windows; marked again, the same answer", async () => {
    writeBot(false);
    const work = await goodBuild();
    expect(work.seen).toBe(false);
    h.broadcasts.length = 0;
    expect(await seen('b1', { id: work.id })).toEqual({ status: 200, body: { success: true, seen: true } });
    expect(stored().lastWork).toEqual({ ...work, seen: true });
    expect((await listed()).lastWork).toEqual({ ...work, seen: true });
    expect(h.broadcasts.filter(b => b.type === 'bot:updated').map(b => [b.data.id, b.data.lastWork])).toEqual([['b1', { ...work, seen: true }]]);
    expect(await seen('b1', { id: work.id })).toEqual({ status: 200, body: { success: true, seen: true } });
    expect(stored().lastWork.seen).toBe(true);
  }, 40_000);

  it('another work ended between the list and the mark: nothing is written, and the newer outcome stays unseen', async () => {
    writeBot(false);
    await goodBuild();
    const read = (await listed()).lastWork;
    const newer = await badBuild();
    expect(newer.id).not.toBe(read.id);
    const bytes = fs.readFileSync(registryFile);
    const writes = vi.spyOn(storeFile, 'writeFileAtomic');
    expect(await seen('b1', { id: read.id })).toEqual({ status: 200, body: { success: true, seen: false } });
    expect(writes).not.toHaveBeenCalled();
    expect(fs.readFileSync(registryFile).equals(bytes)).toBe(true);
    expect((await listed()).lastWork).toEqual(newer);
  }, 40_000);

  it('a bot on which nothing ran yet: no such work, and nothing is written', async () => {
    writeBot(false);
    const bytes = fs.readFileSync(registryFile);
    expect(await seen('b1', { id: 'w1' })).toEqual({ status: 200, body: { success: true, seen: false } });
    expect(fs.readFileSync(registryFile).equals(bytes)).toBe(true);
  });

  it('the save is refused: 500 with the reason, and still unseen after a new read', async () => {
    writeBot(false);
    const work = await goodBuild();
    const bytes = fs.readFileSync(registryFile);
    const lift = refuseWrites(/instances\.json$/);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await seen('b1', { id: work.id })).toEqual({ status: 500, body: { success: false, error: 'The mark could not be saved: ENOSPC: no space left on device' } });
    lift();
    expect(fs.readFileSync(registryFile).equals(bytes)).toBe(true);
    expect((await listed()).lastWork).toEqual(work);
    expect(await seen('b1', { id: work.id })).toEqual({ status: 200, body: { success: true, seen: true } });
  }, 40_000);

  it('a bot that is gone: another id changes nothing; its id takes the entry and its lines away, and then there is no such bot', async () => {
    const entry = await goneBackup('g1', 'Gone 1');
    expect(fs.existsSync(fileOf(entry.work.id, 'g1'))).toBe(true);
    expect(await seen('g1', { id: 'another' })).toEqual({ status: 200, body: { success: true, seen: false } });
    expect(registry().goneWork).toEqual([entry]);

    const lift = refuseWrites(/instances\.json$/);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await seen('g1', { id: entry.work.id })).toEqual({ status: 500, body: { success: false, error: 'The mark could not be saved: ENOSPC: no space left on device' } });
    lift();
    expect((await list()).goneWork).toEqual([entry]);

    expect(await seen('g1', { id: entry.work.id })).toEqual({ status: 200, body: { success: true, seen: true } });
    expect((await list()).goneWork).toEqual([]);
    expect(fs.existsSync(folderOf('g1'))).toBe(false);
    expect(await seen('g1', { id: entry.work.id })).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  }, 40_000);
});

describe('NM225 the end of a move of the data', () => {
  const AT = '2026-12-12T09:16:00.000Z';
  const move = (over: Record<string, unknown> = {}) => ({ to: 'postgres', outcome: 'done', jobId: 'mgr-a', text: 'Moved.', at: AT, ...over });
  /** A bot with an unseen last work, the mark of a backup that a restart cut, and the end of a move. */
  function moved(over: Record<string, unknown> = {}): any {
    writeBot(false);
    const reg = registry();
    // Each save encrypts it anew.
    delete reg.instances.b1.updateToken;
    Object.assign(reg.instances.b1, {
      lastWork: { id: 'w1', kind: 'build', by: 'person', outcome: 'good', text: 'Built.', startedAt: AT, endedAt: AT, seen: false, steps: [], log: false },
      backupRunning: { id: 'w0', startedAt: AT }, migrateLast: move(over),
    });
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    return stored();
  }
  const SEEN = { status: 200, body: { success: true, seen: true } };

  it('its time marks it seen, on a record without the mark, and nothing else of the record changes', async () => {
    const before = moved();
    expect((await listed()).migrateLast).toEqual(move());
    h.broadcasts.length = 0;
    expect(await seen('b1', { id: AT })).toEqual(SEEN);
    expect(stored()).toEqual({ ...before, migrateLast: move({ seen: true }) });
    expect((await listed()).migrateLast).toEqual(move({ seen: true }));
    expect(h.broadcasts.filter(b => b.type === 'bot:updated').map(b => [b.data.id, b.data.migrateLast, b.data.lastWork.seen])).toEqual([['b1', move({ seen: true }), false]]);
  });

  it('marked again: the same answer, and nothing is written', async () => {
    moved({ seen: true });
    const writes = vi.spyOn(storeFile, 'writeFileAtomic');
    expect(await seen('b1', { id: AT })).toEqual(SEEN);
    expect(writes).not.toHaveBeenCalled();
  });

  it('another move ended since: nothing is written, and the newer end stays unseen', async () => {
    moved({ at: '2026-12-13T09:16:00.000Z' });
    const bytes = fs.readFileSync(registryFile);
    expect(await seen('b1', { id: AT })).toEqual({ status: 200, body: { success: true, seen: false } });
    expect(fs.readFileSync(registryFile).equals(bytes)).toBe(true);
  });

  it('the save is refused: 500 with the reason, still unseen, and a second try saves', async () => {
    moved();
    const bytes = fs.readFileSync(registryFile);
    const lift = refuseWrites(/instances\.json$/);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await seen('b1', { id: AT })).toEqual({ status: 500, body: { success: false, error: 'The mark could not be saved: ENOSPC: no space left on device' } });
    lift();
    expect(fs.readFileSync(registryFile).equals(bytes)).toBe(true);
    expect((await listed()).migrateLast).toEqual(move());
    expect(await seen('b1', { id: AT })).toEqual(SEEN);
    expect(stored().migrateLast).toEqual(move({ seen: true }));
  });
});

describe('M10-8 both routes while the manager cannot serve them', () => {
  it('the list of bots cannot be read: 503 with its sentence', async () => {
    fs.writeFileSync(registryFile, '{broken');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const refusal = { status: 503, body: { success: false, broken: true, error: expect.stringContaining('The instance registry (instances.json) cannot be read') } };
    expect(await seen('b1', { id: 'w1' })).toEqual(refusal);
    expect(await workLog('b1')).toEqual(refusal);
    expect(fs.readFileSync(registryFile, 'utf-8')).toBe('{broken');
  });

  it('the manager is shutting down: the mark is refused, the log is still read', async () => {
    writeBot(false);
    vi.spyOn(containerManager, 'isShuttingDown').mockReturnValue(true);
    expect(await seen('b1', { id: 'w1' })).toEqual({ status: 503, body: { success: false, error: containerManager.SHUTDOWN_REFUSAL } });
    expect(await workLog('b1')).toEqual({ status: 200, body: { success: true, work: null, lines: [] } });
  });
});

describe('M10-8 57. the log of a work', () => {
  it('another which: 400', async () => {
    writeBot(false);
    for (const which of ['other', '', '../last']) {
      expect(await workLog('b1', `?which=${encodeURIComponent(which)}`)).toEqual({ status: 400, body: { success: false, error: expect.any(String) } });
    }
  });

  it('neither a bot nor one that is gone: 404', async () => {
    writeBot(false);
    expect(await workLog('b9')).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  });

  it('no such work yet: no work and no lines', async () => {
    writeBot(false);
    const none = { status: 200, body: { success: true, work: null, lines: [] } };
    expect(await workLog('b1')).toEqual(none);
    expect(await workLog('b1', '?which=failed')).toEqual(none);
    await goodBuild();
    expect(await workLog('b1', '?which=failed')).toEqual(none);
  }, 40_000);

  it('its file reads: the work and the lines of the file, of the last work and of the last one that failed', async () => {
    writeBot(false);
    const failed = await badBuild();
    const last = await goodBuild();
    expect(stored().failedWork).toEqual({ id: failed.id, kind: 'build', endedAt: failed.endedAt });
    const fileOfWork = (work: any) => JSON.parse(fs.readFileSync(fileOf(work.id), 'utf-8'));
    expect(fileOfWork(last)).toEqual({ work: last, lines: expect.any(Array) });

    for (const query of ['', '?which=last']) expect(await workLog('b1', query)).toEqual({ status: 200, body: { success: true, ...fileOfWork(last) } });
    const answer = await workLog('b1', '?which=failed');
    expect(answer).toEqual({ status: 200, body: { success: true, ...fileOfWork(failed) } });
    expect(answer.body.work).toEqual(failed);
    expect(answer.body.lines.some((l: any) => l.message.includes(TS_LINE))).toBe(true);
    expect(answer.body.lines.at(-1).message).toBe(failed.text);
  }, 40_000);

  it('the file could not be written, or is gone: the work, no lines and the reason', async () => {
    writeBot(false);
    const lift = refuseWrites(/[\\/]work-logs[\\/]/);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const unkept = await goodBuild();
    lift();
    expect(unkept.log).toBe(false);
    expect(await workLog('b1')).toEqual({ status: 200, body: { success: true, work: unkept, lines: null, why: NOT_KEPT } });

    const failed = await badBuild();
    fs.rmSync(fileOf(failed.id));
    expect(await workLog('b1')).toEqual({ status: 200, body: { success: true, work: failed, lines: null, why: NOT_KEPT } });
    expect(await workLog('b1', '?which=failed')).toEqual({ status: 200, body: { success: true, work: stored().failedWork, lines: null, why: NOT_KEPT } });
  }, 40_000);

  it('the file does not read: the work, no lines, and the code of the error', async () => {
    writeBot(false);
    const work = await goodBuild();
    fs.rmSync(fileOf(work.id));
    fs.mkdirSync(fileOf(work.id));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await workLog('b1')).toEqual({ status: 200, body: { success: true, work, lines: null, why: expect.stringContaining('EISDIR') } });

    fs.rmSync(fileOf(work.id), { recursive: true });
    fs.writeFileSync(fileOf(work.id), '{"work":');
    expect(await workLog('b1')).toEqual({ status: 200, body: { success: true, work, lines: null, why: expect.any(String) } });
  }, 40_000);

  it('a bot that is gone: its work and its lines', async () => {
    dumpFails = 'pg_dump: error: connection refused';
    const entry = await goneBackup('g1', 'Gone 1');
    expect(entry.work).toMatchObject({ outcome: 'bad', text: expect.stringMatching(/^The backup of Gone 1 failed: .*connection refused/) });
    const answer = await workLog('g1');
    expect(answer).toMatchObject({ status: 200, body: { success: true, work: entry.work } });
    expect(answer.body.lines.map((l: any) => l.message)).toEqual([entry.work.text]);
  }, 40_000);

  it('an id that leads out of the folder names no file', async () => {
    writeBot(false);
    const work = await goodBuild();
    const outside = path.join(h.dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'x.json'), JSON.stringify({ work: { ...work, id: 'x' }, lines: [{ message: 'OUTSIDE', type: 'info', timestamp: 1 }] }));
    for (const id of ['../outside', '..\\outside', '../work-logs/b1', 'b1/../../outside']) {
      expect(await workLog(id)).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
      expect(await seen(id, { id: 'x' })).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
    }
    expect((await workLog('b1', `?id=${encodeURIComponent('../../outside/x')}`)).body.work).toEqual(work);
    expect(await seen('b1', { id: '../../outside/x' })).toEqual({ status: 200, body: { success: true, seen: false } });
    expect(fs.existsSync(path.join(outside, 'x.json'))).toBe(true);
    expect(fs.existsSync(fileOf(work.id))).toBe(true);
  }, 40_000);
});

describe('M10-8 58. backups that end after their bot was deleted', () => {
  it('each leaves an entry with its name, the newest first; past 20 the oldest goes with its folder; a seen one goes with its folder', async () => {
    for (let i = 1; i <= 20; i++) await goneBackup(`g${i}`, `Gone ${i}`);
    expect(fs.existsSync(folderOf('g1'))).toBe(true);
    await goneBackup('g21', 'Gone 21');

    const names = Array.from({ length: 20 }, (_, i) => `Gone ${21 - i}`);
    const { goneWork, bots } = await list();
    expect(bots).toEqual([]);
    expect(goneWork.map((g: any) => g.name)).toEqual(names);
    expect(registry().goneWork).toEqual(goneWork);
    expect(goneWork[0]).toEqual({
      botId: 'g21', name: 'Gone 21',
      work: {
        id: expect.any(String), kind: 'backup', by: 'person', outcome: 'good', text: expect.stringMatching(/^The backup of Gone 21 is made: \S+\.dump$/),
        startedAt: expect.any(String), endedAt: expect.any(String), seen: false, steps: [], log: true,
      },
    });
    expect(fs.existsSync(folderOf('g1'))).toBe(false);
    expect(fs.readdirSync(path.join(h.dir, 'work-logs')).sort()).toEqual(goneWork.map((g: any) => g.botId).sort());

    const gone = goneWork[5];
    expect(await seen(gone.botId, { id: gone.work.id })).toEqual({ status: 200, body: { success: true, seen: true } });
    expect((await list()).goneWork).toEqual(goneWork.filter((g: any) => g !== gone));
    expect(fs.existsSync(folderOf(gone.botId))).toBe(false);
    expect(fs.existsSync(folderOf('g2'))).toBe(true);
  }, 120_000);
});

describe('M10-8 59. a delete', () => {
  it.each([true, false])('its last save is refused once (keepData %s): the log files are gone and the bot is still there, then both are gone', async (keepData) => {
    writeBot(false);
    const work = await goodBuild();
    expect(fs.existsSync(fileOf(work.id))).toBe(true);
    const lift = refuseWrites(/instances\.json$/, text => !JSON.parse(text).instances.b1);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const press = () => call('DELETE', `/b1?keepData=${keepData}&keepEnv=false&confirmFleetData=true`);
    expect(await press()).toMatchObject({ status: 500, body: { success: false, error: expect.stringContaining('its record could not be cleared') } });
    lift();
    expect(fs.existsSync(folderOf('b1'))).toBe(false);
    expect((await listed()).lastWork).toEqual(work);
    expect(await workLog('b1')).toEqual({ status: 200, body: { success: true, work, lines: null, why: NOT_KEPT } });

    expect(await press()).toMatchObject({ status: 200, body: { success: true } });
    expect(fs.existsSync(folderOf('b1'))).toBe(false);
    const all = await list();
    expect(all.bots).toEqual([]);
    expect(all.goneWork).toEqual([]);
    expect(await workLog('b1')).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  }, 40_000);
});

// Stands last: after resetModules the modules are second copies.
describe('M10-8 56. a mark and a restart of the manager', () => {
  it('the outcome is still seen', async () => {
    writeBot(false);
    const work = await goodBuild();
    expect(await seen('b1', { id: work.id })).toEqual({ status: 200, body: { success: true, seen: true } });
    vi.resetModules();
    const fresh = await listen((await import('../../src/webui/routes/bots')).createBotRoutes);
    try {
      expect((await list(fresh.port)).bots[0].lastWork).toEqual({ ...work, seen: true });
    } finally {
      await new Promise<void>(resolve => { fresh.server.close(() => resolve()); fresh.server.closeAllConnections?.(); });
    }
  }, 60_000);
});
