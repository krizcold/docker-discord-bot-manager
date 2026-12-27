import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';

// NM185 M1, M2 and M6: the backup a bot asks its manager for before it changes the layout of its database.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm185-schema-'));
  process.env.DATA_DIR = dir;
  return { dir, url: 'postgresql://app:pw@bot-a-postgres:5432/app', corrupt: false, freeBytes: null as number | null, readDelayMs: 0, failSecondCounts: false };
});

vi.mock('child_process', async (importOriginal) => {
  const mock: any = await (await import('./nm2-docker')).childProcessMock(await importOriginal());
  const execFile = (cmd: string, args: string[], ...rest: unknown[]) => {
    if (h.readDelayMs === 0 || !args.join(' ').includes('pg_postmaster_start_time')) return mock.execFile(cmd, args, ...rest);
    setTimeout(() => mock.execFile(cmd, args, ...rest), h.readDelayMs);
  };
  return { ...mock, execFile, default: { ...mock.default, execFile } };
});
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const statfsSync = (p: any, o?: any) => (h.freeBytes !== null ? { bavail: h.freeBytes / 4096, bsize: 4096 } : (real.statfsSync as any)(p, o));
  // A finished dump carries the time of the test's clock, as a real one carries the time of the machine's.
  const renameSync = (from: any, to: any) => {
    if (h.failSecondCounts && String(to).endsWith('.dump.json') && real.existsSync(to)) throw new Error('EIO: i/o error, rename');
    real.renameSync(from, to);
    if (/\.dump(\.json)?$/.test(String(to))) real.utimesSync(to, Date.now() / 1000, Date.now() / 1000);
  };
  return { ...real, statfsSync, renameSync, default: { ...real, statfsSync, renameSync } };
});
vi.mock('../../src/config/appCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/appCapabilities')>()),
  findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }),
}));
vi.mock('../../src/env/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/env/manager')>()),
  getEnvVars: () => ({ DATABASE_URL: h.url }),
  getEnvVarsWithStatus: () => ({ vars: { DATABASE_URL: h.url }, undecryptable: [], corrupt: h.corrupt }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { schemaTrimVictims } from '../../src/instance/backupFiles';
import { callsWith, docker, resetDocker } from './nm2-docker';
import { holder } from './dump-fake';
import { fenceOwners } from './fence-fake';
import {
  clearRegistry, dumps, dumpsDir, files, localAt, PRIMARY, putDump, realNow, registryPath, REPLICA, restartedManager, seedBot, setNow, stampText, startedWithTick, tickOnce,
} from './nm2-harness';

const NOW = localAt(10, 30);
const SEC = 1000;
const MIN = 60 * SEC;
const H = 60 * MIN;
const TOKEN = 'tok-a-0123456789';
const SERVER = '1793097000123456';
const OTHER_SERVER = '1793097000123457';
const OID = '16384';
const idOf = (server: string, oid = OID) => `${server}|${oid}`;
const START_SQL = '(extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint::text';
const BUSY = 'A backup, a restore or another operation on this database is in progress; wait for it to finish';
const NOTICE = 'Backups wait while the notice of the last restore stands: restore a dump again, or dismiss the notice to keep the database as it is now';

type SchemaBackup = typeof import('../../src/instance/schemaBackup');
type Answer = { status: number; body: any };
let fb: typeof import('../../src/instance/fleetBackup');
let tick: () => void;
let server: http.Server | null = null;
let serverStart = SERVER;
let databaseOid = OID;
let startReadFails: string | null = null;

async function closeServer(): Promise<void> {
  const open = server;
  server = null;
  if (open) await new Promise<void>((r) => { open.close(() => r()); open.closeAllConnections?.(); });
}

/** A manager that has just started on the files as they are: its scheduler with the tick in the test's hand, and its hooks on a port. */
async function startManager(): Promise<void> {
  await closeServer();
  fb = await restartedManager();
  tick = startedWithTick(fb);
  const { createHookApp } = await import('../../src/webui/routes/hooks');
  const opened = http.createServer(createHookApp({ clients: new Set() } as any));
  await new Promise<void>((r) => opened.listen(0, '127.0.0.1', () => r()));
  server = opened;
}

// Named through a value, so that a missing file fails the cases that use it and not the whole file.
const SCHEMA_BACKUP = path.resolve(__dirname, '../../src/instance/schemaBackup.ts').replace(/\\/g, '/');
const schemaBackupModule = async (): Promise<SchemaBackup> => import(/* @vite-ignore */ SCHEMA_BACKUP);

function post(text: string, token: string | null = TOKEN, id = 'a'): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(token === null ? {} : { 'x-bot-token': token }), 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) };
    const req = http.request({ host: '127.0.0.1', port: (server!.address() as net.AddressInfo).port, method: 'POST', path: `/api/bots/${id}/schema-backup`, agent: false, headers }, (res) => {
      let all = '';
      res.on('data', (c) => { all += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode || 0, body: JSON.parse(all) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(text);
  });
}

const request = (extra: Record<string, unknown> = {}) => ({ from: 10, to: 12, database: idOf(SERVER), ask: 'ask-one-0001', ...extra });
const ask = (extra: Record<string, unknown> = {}): Promise<Answer> => post(JSON.stringify(request(extra)));

const ok = (rest: Record<string, unknown>): Answer => ({ status: 200, body: { success: true, ...rest } });
const RUNNING = ok({ state: 'running' });
const OTHER = ok({ state: 'other-database' });
const done = (file: string, endedAgoMs: number): Answer => ok({ state: 'done', file, endedAgoMs });
const failed = (error: string): Answer => ok({ state: 'failed', error });
const refused = (reason: string): Answer => ok({ state: 'refused', reason });

/** The same request, repeated as the bot repeats it, until its answer is another one than running. */
async function askToEnd(extra: Record<string, unknown> = {}): Promise<Answer> {
  let last: Answer = RUNNING;
  await vi.waitFor(async () => {
    last = await ask(extra);
    expect(last).not.toEqual(RUNNING);
  }, { timeout: TEST_WAIT_MS, interval: 5 });
  return last;
}

const schemaFile = (at: number, from = 10, to = 12) => `pre-schema-${from}-to-${to}-${stampText(at)}.dump`;
const pgDumps = () => callsWith('pg_dump').filter(a => a.includes('pg_dump'));
const nothingTried = () => {
  expect(holder.spawned).toEqual([]);
  expect(pgDumps()).toEqual([]);
  expect(files()).toEqual([]);
};
const dumpStarted = (count: number) => vi.waitFor(() => expect(pgDumps()).toHaveLength(count), { timeout: TEST_WAIT_MS, interval: 5 });

let freeDumps: () => void = () => {};

/** Holds every pg_dump until the answered function is called. */
function holdDumps(): () => void {
  let release: () => void = () => {};
  docker.dumpHold = new Promise<void>(r => { release = r; });
  freeDumps = () => { docker.dumpHold = null; release(); };
  return freeDumps;
}

/** Ends what a case that failed left running, so that it does not reach the next one. */
async function settle(): Promise<void> {
  freeDumps();
  const guards = await import('../../src/instance/fleetBackupGuards');
  await vi.waitFor(() => expect(guards.busy.size).toBe(0), { timeout: 2000, interval: 5 }).catch(() => {});
}

const mainBot = (extra: Record<string, unknown> = {}) => seedBot({ fleetDb: PRIMARY, updateToken: TOKEN, ...extra });

beforeEach(async () => {
  setNow(NOW);
  resetDocker();
  fenceOwners.clear();
  Object.assign(h, { url: 'postgresql://app:pw@bot-a-postgres:5432/app', corrupt: false, freeBytes: null, readDelayMs: 0, failSecondCounts: false });
  serverStart = SERVER;
  databaseOid = OID;
  startReadFails = null;
  docker.overrides.push({
    match: a => a.join(' ').includes('pg_postmaster_start_time'),
    answer: () => {
      if (docker.running[PRIMARY.containerName] === false) return { ok: false, stderr: `Error response from daemon: container ${PRIMARY.containerName} is not running` };
      return startReadFails ? { ok: false, stderr: startReadFails } : { ok: true, stdout: `${serverStart}|${databaseOid}\n` };
    },
  });
  fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
  clearRegistry();
  mainBot();
  await startManager();
});
afterEach(async () => { await settle(); await closeServer(); realNow(); });
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('NM185 M1: who may ask, and with what', () => {
  it('no token 401, a wrong token and an unknown bot 403, before the body is read; nothing runs', async () => {
    for (const body of [JSON.stringify(request()), '{ not json']) {
      expect(await post(body, null)).toEqual({ status: 401, body: { success: false, error: 'X-Bot-Token header required' } });
      expect(await post(body, 'wrong')).toEqual({ status: 403, body: { success: false, error: 'Invalid token' } });
      expect(await post(body, TOKEN, 'nobody')).toEqual({ status: 403, body: { success: false, error: 'Invalid token' } });
    }
    nothingTried();
  });

  it('a list of bots that does not read answers 503, as the other hooks do', async () => {
    fs.writeFileSync(registryPath(), '{ not json');
    expect(await ask()).toEqual({ status: 503, body: { success: false, error: "The manager cannot read its list of bots, so it can't confirm this token. Nothing was changed." } });
    nothingTried();
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['no from', { from: undefined }, /from/],
    ['from as text', { from: '10' }, /from/],
    ['from as a fraction', { from: 10.5 }, /from/],
    ['from 0', { from: 0 }, /from/],
    ['no to', { to: undefined }, /to/],
    ['to over 99999', { to: 100000 }, /to/],
    ['to as text', { to: '12' }, /to/],
    ['from equal to to', { from: 12 }, /from/],
    ['from above to', { from: 13 }, /from/],
    ['no database', { database: undefined }, /database/],
    ['database as a number', { database: 1793097000123456 }, /database/],
    ['database empty', { database: '' }, /database/],
    ['database with no oid', { database: SERVER }, /database/],
    ['database with an empty oid', { database: `${SERVER}|` }, /database/],
    ['database with no start time', { database: `|${OID}` }, /database/],
    ['database with more than digits', { database: `${SERVER}.5|${OID}` }, /database/],
    ['database with a third part', { database: `${SERVER}|${OID}|1` }, /database/],
    ['no ask', { ask: undefined }, /ask/],
    ['ask of 7 characters', { ask: 'a'.repeat(7) }, /ask/],
    ['ask of 65 characters', { ask: 'a'.repeat(65) }, /ask/],
    ['ask with a capital', { ask: 'Ask-one-0001' }, /ask/],
    ['ask with an underscore', { ask: 'ask_one_0001' }, /ask/],
    ['ask with a line break at its end', { ask: 'ask-one-0001\n' }, /ask/],
  ])('%s: 400 that names the field, and nothing runs', async (_name, extra, names) => {
    const r = await ask(extra);
    expect(r).toEqual({ status: 400, body: { success: false, error: expect.stringMatching(names) } });
    nothingTried();
  });

  it.each(['{ not json', '[]', 'null', '""', ''])('the body %j: 400 with a reason, and nothing runs', async (text) => {
    const r = await post(text);
    expect(r).toEqual({ status: 400, body: { success: false, error: expect.stringMatching(/\S/) } });
    nothingTried();
  });

  it('the shortest and the longest values that are allowed are taken', async () => {
    expect(await askToEnd({ from: 1, to: 99999, ask: 'a-0-b-9z' })).toEqual(done(schemaFile(NOW, 1, 99999), 0));
    expect(await ask({ from: 1, to: 99999, ask: '0'.repeat(64) })).toEqual(done(schemaFile(NOW, 1, 99999), 0));
  });
});

describe('NM185 M1: the answers', () => {
  it('running while the dump is made, then done with the file and how long ago it ended', async () => {
    const release = holdDumps();
    expect(await ask()).toEqual(RUNNING);
    await dumpStarted(1);
    setNow(NOW + 4 * MIN);
    expect(await ask()).toEqual(RUNNING);
    expect(await ask({ ask: 'ask-two-0002' })).toEqual(RUNNING);
    expect(dumps()).toEqual([]);
    release();
    const file = schemaFile(NOW);
    expect(await askToEnd()).toEqual(done(file, 0));
    setNow(NOW + 7 * MIN);
    expect(await ask()).toEqual(done(file, 3 * MIN));
    expect(await ask({ ask: 'ask-two-0002' })).toEqual(done(file, 3 * MIN));
    expect(pgDumps()).toHaveLength(1);
    expect(files()).toEqual([file, `${file}.json`]);
    expect(JSON.parse(fs.readFileSync(path.join(dumpsDir(), `${file}.json`), 'utf-8'))).toMatchObject({ file, takenAt: NOW, family: 'main', kind: 'safety', counts: { '"public"."t"': 3 }, database: idOf(SERVER) });
  });

  it("the server's start time is read as dbm_work in the bot's database", async () => {
    await askToEnd();
    const reads = callsWith('pg_postmaster_start_time');
    expect(reads.length).toBeGreaterThan(0);
    for (const args of reads) {
      expect(args.slice(args.indexOf(PRIMARY.containerName))).toEqual([PRIMARY.containerName, 'psql', '-X', '-U', 'dbm_work', '-d', PRIMARY.db, '-tA', '-v', 'ON_ERROR_STOP=1', '-c', expect.stringContaining(START_SQL)]);
    }
  });

  it('three requests at the same moment make one dump', async () => {
    h.readDelayMs = 150;
    const release = holdDumps();
    expect(await Promise.all([ask(), ask(), ask({ ask: 'ask-two-0002' })])).toEqual([RUNNING, RUNNING, RUNNING]);
    await dumpStarted(1);
    release();
    await askToEnd();
    expect(pgDumps()).toHaveLength(1);
    expect(dumps()).toEqual([schemaFile(NOW)]);
  });

  it('it runs while the schedule is off, and while an Update holds the bot', async () => {
    mainBot({ fleetBackup: { enabled: false, hour: 4 } });
    const cm = await import('../../src/docker/containerManager');
    await cm.withExternalBotOp('a', 'update', async () => {
      expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
    });
  });

  it('it holds the backup slot while it runs, and gives it back also after a failure', async () => {
    const guards = await import('../../src/instance/fleetBackupGuards');
    const older = `hourly-${stampText(NOW - 2 * H)}.dump`;
    putDump(older, { takenAt: NOW - 2 * H, mtime: NOW - 2 * H });
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: connection lost' }];
    for (const id of ['ask-one-0001', 'ask-two-0002']) {
      const before = pgDumps().length;
      const release = holdDumps();
      expect(await ask({ ask: id })).toEqual(RUNNING);
      await dumpStarted(before + 1);
      expect(guards.isFleetBackupBusy('a')).toBe(true);
      expect((await fb.restoreFleetBackup('a', older)).error).toBe('A backup operation is already in progress');
      release();
      await askToEnd({ ask: id });
      await vi.waitFor(() => expect(guards.isFleetBackupBusy('a')).toBe(false), { timeout: TEST_WAIT_MS, interval: 5 });
    }
  });

  it('a dump that fails is failed to its own ask each time, and another ask starts a new dump', async () => {
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: connection lost' }];
    const why = failed('pg_dump exited with code 1: pg_dump: error: connection lost');
    expect(await askToEnd()).toEqual(why);
    setNow(NOW + 5 * MIN);
    expect(await ask()).toEqual(why);
    expect(pgDumps()).toHaveLength(1);
    expect(files()).toEqual([]);
    const release = holdDumps();
    expect(await ask({ ask: 'ask-two-0002' })).toEqual(RUNNING);
    release();
    expect(await askToEnd({ ask: 'ask-two-0002' })).toEqual(done(schemaFile(NOW + 5 * MIN), 0));
    expect(pgDumps()).toHaveLength(2);
  });

  it('a dump whose table counts cannot be read is failed, with that reason', async () => {
    holder.failQueue = ['psql:<stdin>:3: ERROR:  permission denied for table t'];
    expect(await askToEnd()).toEqual(failed("the dump's snapshot and table counts could not be taken (psql:<stdin>:3: ERROR:  permission denied for table t)"));
    expect(files()).toEqual([]);
  });

  it('an error of several lines is one sentence, with the password as ***', async () => {
    mainBot({ fleetDb: { ...PRIMARY, password: 'sidecar-secret-1' } });
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: connection failed\nDETAIL:  postgresql://app:sidecar-secret-1@x/app' }];
    const answer = await askToEnd();
    expect(answer.body.error).toMatch(/^pg_dump exited with code 1: pg_dump: error: connection failed DETAIL: .*\*\*\*/);
    expect(answer.body.error).not.toContain('sidecar-secret-1');
  });

  // Windows cannot open a folder to sync it, which stands here for a disk that fails; the code lets that pass by the platform's name.
  it.runIf(process.platform === 'win32').each([
    ['by the same manager', false],
    ['by a manager that restarted', true],
  ])('a dump whose folder could not be synced is failed, and its file is no backup to another ask, also after a second failure: asked %s', async (_name, restarts) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    try {
      expect(await askToEnd()).toEqual(failed(expect.stringContaining('could not be synced to disk') as unknown as string));
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(files()).toEqual([schemaFile(NOW), `${schemaFile(NOW)}.json`]);
    if (restarts) await startManager();
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: connection lost' }];
    setNow(NOW + MIN);
    expect((await askToEnd({ ask: 'ask-two-0002' })).body.state).toBe('failed');
    if (restarts) await startManager();
    setNow(NOW + 2 * MIN);
    expect(await askToEnd({ ask: 'ask-three-03' })).toEqual(done(schemaFile(NOW + 2 * MIN), 0));
  });

  it('a dump whose counts file could not record its database is failed, and its file is no backup to another ask', async () => {
    h.failSecondCounts = true;
    expect(await askToEnd()).toEqual(failed(`The dump ${schemaFile(NOW)} was written, but which database it holds could not be recorded in its counts file: EIO: i/o error, rename`));
    expect(dumps()).toEqual([schemaFile(NOW)]);
    h.failSecondCounts = false;
    setNow(NOW + MIN);
    expect(await askToEnd({ ask: 'ask-two-0002' })).toEqual(done(schemaFile(NOW + MIN), 0));
  });
});

describe('NM185 M1: other-database', () => {
  it.each<[string, Record<string, unknown>]>([
    ['no database', { updateToken: TOKEN }],
    ['only a live copy', { updateToken: TOKEN, fleetDbReplica: { ...REPLICA, seededAt: NOW - 30 * 24 * H } }],
  ])('this manager runs %s for the bot', async (_name, record) => {
    seedBot({ ...record });
    expect(await ask()).toEqual(OTHER);
    expect(holder.spawned).toEqual([]);
    expect(files()).toEqual([]);
  });

  it('the database this manager runs has another start time', async () => {
    serverStart = OTHER_SERVER;
    expect(await ask()).toEqual(OTHER);
    expect(holder.spawned).toEqual([]);
    expect(pgDumps()).toEqual([]);
    expect(files()).toEqual([]);
  });

  it('the bot uses another database of the same server: this manager makes no dump of its own one for it', async () => {
    expect(await ask({ database: idOf(SERVER, '16999') })).toEqual(OTHER);
    expect(pgDumps()).toEqual([]);
    expect(files()).toEqual([]);
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
    expect(await ask({ database: idOf(SERVER, '16999'), ask: 'ask-two-0002' })).toEqual(OTHER);
    expect(pgDumps()).toHaveLength(1);
  });

  it('a dump that runs is not answered to a bot that uses another database of the same server', async () => {
    expect(await ask()).toEqual(RUNNING);
    expect(await ask({ database: idOf(SERVER, '16999'), ask: 'ask-two-0002' })).toEqual(OTHER);
  });

  it('a dump of a few minutes ago is not answered to a bot whose database has another start time', async () => {
    const file = schemaFile(NOW);
    expect(await askToEnd()).toEqual(done(file, 0));
    setNow(NOW + MIN);
    expect(await ask({ database: idOf(OTHER_SERVER), ask: 'ask-two-0002' })).toEqual(OTHER);
    expect(await ask({ ask: 'ask-two-0002' })).toEqual(done(file, MIN));
    expect(pgDumps()).toHaveLength(1);
  });

  it.each<[string, () => string]>([
    ['another dump was restored: the same server, a new database', () => { databaseOid = '16999'; return idOf(SERVER, '16999'); }],
    ['a kept database was put back: another server, a database with the same oid', () => { serverStart = OTHER_SERVER; return idOf(OTHER_SERVER); }],
  ])('a dump of a few minutes ago is no backup of the database that took the place of the dumped one: %s', async (_name, replace) => {
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
    setNow(NOW + 7 * MIN);
    const asks = { database: replace(), ask: 'ask-two-0002' };
    expect(await askToEnd(asks)).toEqual(done(schemaFile(NOW + 7 * MIN), 0));
    expect(pgDumps()).toHaveLength(2);
    await startManager();
    setNow(NOW + 8 * MIN);
    expect(await ask(asks)).toEqual(done(schemaFile(NOW + 7 * MIN), MIN));
  });

  it.each<[string, Record<string, unknown> | null]>([
    ['no counts file', null],
    ['a counts file that names no database', {}],
    ['a counts file whose totals are wrong', { database: idOf(SERVER), rows: 99 }],
  ])('a recent dump with %s is not answered', async (_name, meta) => {
    putDump(schemaFile(NOW - MIN), { takenAt: NOW - MIN, mtime: NOW - MIN, meta });
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
    expect(pgDumps()).toHaveLength(1);
  });

  it("the machine of the main from before: the bot's URL names the new main, and the start time is that one's", async () => {
    h.url = 'postgresql://app:pw@new-main.example:5432/app';
    expect(await ask({ database: idOf(OTHER_SERVER) })).toEqual(OTHER);
    expect(files()).toEqual([]);
  });
});

describe('NM185 M1: refused, with the reason, and nothing is tried', () => {
  const notice = (extra: Record<string, unknown>) => ({ fleetRestoreError: { file: 'x.dump', text: 'Restore of x.dump failed: y', at: '2026-10-27T10:00:00.000Z', doubt: true, ...extra } });

  it.each<[string, () => void, string]>([
    ['the notice of a restore into a new database stands', () => mainBot(notice({ asWas: { file: 'x.dump', kept: 'bot-a-old' } })), NOTICE],
    ['the new database is empty', () => mainBot(notice({ aside: true })), "Backups wait until a dump is restored into the new database, which does not hold the bot's data yet"],
    ['a Start on a new database did not finish', () => mainBot({ keptOp: { op: 'new-start', set: 's', stamp: 's', parts: ['db'], sharers: [], step: 'db-out' } }), "This bot's Start on a new database or Put back did not finish; finish it on the Database screen first"],
    ['the Database URL names another host', () => { h.url = 'postgresql://app:pw@elsewhere:5432/app'; }, 'The stored Database URL does not point at the database this manager provisioned, so the manager takes no backup of it'],
  ])('%s', async (_name, arrange, reason) => {
    arrange();
    expect(await ask()).toEqual(refused(reason));
    nothingTried();
  });

  it('the env store does not read', async () => {
    h.corrupt = true;
    expect(await ask()).toEqual(refused(expect.stringMatching(/^the env store cannot be read /) as unknown as string));
    nothingTried();
  });

  it('a full disk is refused and not failed: the same ask starts the dump once there is room', async () => {
    h.freeBytes = 100 * 1048576;
    const r = await askToEnd();
    expect(r).toEqual(refused(`only 100 MB is free under ${h.dir}, and a dump needs about 512 MB; free space there (backups past their 48-hour or 30-day keep are deleted after each hourly run)`));
    nothingTried();
    h.freeBytes = null;
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
  });

  it('the database container does not run', async () => {
    docker.running[PRIMARY.containerName] = false;
    expect(await askToEnd()).toEqual(refused(expect.stringMatching(/not running/) as unknown as string));
    nothingTried();
  });

  it('the start time cannot be read: refused with the error, and never other-database', async () => {
    startReadFails = 'psql: error: FATAL:  sorry, too many clients already';
    expect(await ask()).toEqual(refused(expect.stringContaining('sorry, too many clients already') as unknown as string));
    nothingTried();
    startReadFails = null;
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
  });

  it('the manager shuts down', async () => {
    const cm = await import('../../src/docker/containerManager');
    cm.beginShutdown();
    expect(await ask()).toEqual(refused(cm.SHUTDOWN_REFUSAL));
    nothingTried();
  });

  it('another operation than a dump holds the slot; the same ask starts the dump once it is free', async () => {
    const guards = await import('../../src/instance/fleetBackupGuards');
    expect(guards.claimFleetBackupBusy('a')).toBe(true);
    expect(await ask()).toEqual(refused(BUSY));
    nothingTried();
    guards.releaseFleetBackupBusy('a');
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
  });
});

describe('NM185 M1: the hourly dump holds the slot', () => {
  it('running until it ends, then the schema dump is made', async () => {
    const release = holdDumps();
    const ticking = tickOnce(fb, tick);
    await dumpStarted(1);
    expect(await ask()).toEqual(RUNNING);
    expect(await ask()).toEqual(RUNNING);
    expect(pgDumps()).toHaveLength(1);
    setNow(NOW + 2 * MIN);
    release();
    await ticking;
    const file = schemaFile(NOW + 2 * MIN);
    expect(await askToEnd()).toEqual(done(file, 0));
    expect(dumps()).toEqual([`daily-${stampText(NOW)}.dump`, file]);
    expect(pgDumps()).toHaveLength(2);
  });

  it('the same for an hourly dump that a person asked for', async () => {
    const release = holdDumps();
    const asked = fb.backupNow('a');
    await dumpStarted(1);
    expect(await ask()).toEqual(RUNNING);
    expect(pgDumps()).toHaveLength(1);
    release();
    expect(await asked).toMatchObject({ success: true });
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
  });
});

describe('NM185: lastEnd and waitEnd, which the check of an Update reads', () => {
  it('no end before the first dump; waitEnd ends with the dump, and lastEnd is its end', async () => {
    const sb = await schemaBackupModule();
    expect(sb.lastEnd('a')).toBeNull();
    const release = holdDumps();
    expect(await ask()).toEqual(RUNNING);
    await dumpStarted(1);
    let ended = false;
    const waiting = Promise.resolve(sb.waitEnd('a')).then(() => { ended = true; });
    setNow(NOW + 12 * MIN);
    await ask();
    expect(ended).toBe(false);
    expect(sb.lastEnd('a')).toBeNull();
    release();
    await waiting;
    expect(sb.lastEnd('a')).toBe(NOW + 12 * MIN);
    expect(sb.lastEnd('b')).toBeNull();
  });

  it('a dump that failed has an end too', async () => {
    const sb = await schemaBackupModule();
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: connection lost' }];
    const release = holdDumps();
    expect(await ask()).toEqual(RUNNING);
    await dumpStarted(1);
    const waiting = sb.waitEnd('a');
    setNow(NOW + 3 * MIN);
    release();
    await waiting;
    expect(sb.lastEnd('a')).toBe(NOW + 3 * MIN);
  });

  it('the module answers as the hook does', async () => {
    const sb = await schemaBackupModule();
    expect(await sb.schemaBackup('a', { from: 10, to: 12, database: idOf(OTHER_SERVER), ask: 'ask-one-0001' })).toEqual({ state: 'other-database' });
    await askToEnd();
    setNow(NOW + MIN);
    expect(await sb.schemaBackup('a', { from: 10, to: 12, database: idOf(SERVER), ask: 'ask-one-0001' })).toEqual({ state: 'done', file: schemaFile(NOW), endedAgoMs: MIN });
  });
});

describe('NM185 M2: one dump per change, and which dumps stay', () => {
  it('the 10 minutes count from the end of the dump: one dump within them, a second one after 11', async () => {
    const release = holdDumps();
    expect(await ask()).toEqual(RUNNING);
    await dumpStarted(1);
    const end = NOW + 12 * MIN;
    setNow(end);
    release();
    const file = schemaFile(NOW);
    expect(await askToEnd()).toEqual(done(file, 0));
    setNow(end + 10 * MIN - SEC);
    expect(await ask({ ask: 'ask-two-0002' })).toEqual(done(file, 10 * MIN - SEC));
    expect(pgDumps()).toHaveLength(1);
    setNow(end + 11 * MIN);
    const again = holdDumps();
    expect(await ask()).toEqual(RUNNING);
    again();
    expect(await askToEnd()).toEqual(done(schemaFile(end + 11 * MIN), 0));
    expect(dumps()).toEqual([file, schemaFile(end + 11 * MIN)]);
    expect(pgDumps()).toHaveLength(2);
  });

  it('a dump of another step is not answered', async () => {
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
    setNow(NOW + MIN);
    expect(await askToEnd({ to: 13 })).toEqual(done(schemaFile(NOW + MIN, 10, 13), 0));
    expect(await askToEnd({ from: 12, to: 13 })).toEqual(done(schemaFile(NOW + MIN, 12, 13), 0));
    expect(pgDumps()).toHaveLength(3);
  });

  it('a manager that restarted finds the file and counts from its end, not from its start', async () => {
    const release = holdDumps();
    expect(await ask()).toEqual(RUNNING);
    await dumpStarted(1);
    const end = NOW + 12 * MIN;
    setNow(end);
    release();
    await askToEnd();
    setNow(end + 3 * MIN);
    await startManager();
    expect(await ask()).toEqual(done(schemaFile(NOW), 3 * MIN));
    expect(await ask({ ask: 'ask-two-0002' })).toEqual(done(schemaFile(NOW), 3 * MIN));
    expect(pgDumps()).toHaveLength(1);
    setNow(end + 11 * MIN);
    expect(await askToEnd()).toEqual(done(schemaFile(end + 11 * MIN), 0));
    expect(pgDumps()).toHaveLength(2);
  });

  // The counts files are whole and name the right database, so that only the names of the files keep them out.
  it.each<[string, string[]]>([
    ['a dump that was cut', ['.tmp', '.tmp.json', '.json']],
    ['a counts file whose dump is gone', ['.json']],
  ])('%s is no backup, and holds back no dump of the schedule', async (_name, left) => {
    const whole = schemaFile(NOW - MIN);
    putDump(whole, { takenAt: NOW - MIN, meta: { database: idOf(SERVER) } });
    const counts = fs.readFileSync(path.join(dumpsDir(), `${whole}.json`));
    fs.rmSync(path.join(dumpsDir(), whole));
    for (const end of left) {
      fs.writeFileSync(path.join(dumpsDir(), `${whole}${end}`), counts);
      fs.utimesSync(path.join(dumpsDir(), `${whole}${end}`), (NOW - MIN) / 1000, (NOW - MIN) / 1000);
    }
    await tickOnce(fb, tick);
    expect(dumps()).toEqual([`daily-${stampText(NOW)}.dump`]);
    expect(await askToEnd()).toEqual(done(schemaFile(NOW), 0));
    expect(pgDumps()).toHaveLength(2);
  });

  /** One schema dump at each time, each made because the one before is too old. */
  async function dumpAt(times: number[]): Promise<void> {
    for (const at of times) {
      setNow(at);
      expect(await askToEnd({ ask: `ask-${at}` })).toEqual(done(schemaFile(at), 0));
    }
  }
  const T = [0, 1, 2, 3, 4].map(k => NOW + k * 20 * MIN);

  it("the fourth dump deletes the first with its counts file, and no other step's and no other safety dump", async () => {
    const others = [schemaFile(NOW - 5 * H, 9, 10), schemaFile(NOW - 5 * H, 10, 13), schemaFile(NOW - 5 * H, 10, 123), schemaFile(NOW - 5 * H, 9, 12), `pre-restore-${stampText(NOW - 5 * H)}.dump`, `hourly-${stampText(NOW - 5 * H)}.dump`];
    for (const name of others) putDump(name, { takenAt: NOW - 5 * H, mtime: NOW - 5 * H });
    await dumpAt(T.slice(0, 3));
    expect(dumps()).toEqual([...others, ...T.slice(0, 3).map(at => schemaFile(at))].sort());
    await dumpAt([T[3]]);
    const left = [...others, ...T.slice(1, 4).map(at => schemaFile(at))];
    expect(files()).toEqual(left.flatMap(f => [f, `${f}.json`]).sort());
  });

  it('a dump that the notice of a restore names stays, and the next one goes in its turn', async () => {
    await dumpAt([T[0]]);
    const first = schemaFile(T[0]);
    mainBot({ fleetRestoreError: { file: first, text: `Restore of ${first} failed: y`, at: '2026-10-27T10:00:00.000Z', doubt: true, asWas: { file: first, dump: 'pre-restore-x.dump' } } });
    await dumpAt(T.slice(1, 4));
    expect(dumps()).toEqual(T.slice(0, 4).map(at => schemaFile(at)));
    await dumpAt([T[4]]);
    expect(dumps()).toEqual([T[0], T[2], T[3], T[4]].map(at => schemaFile(at)));
  });

  it('a dump that fails deletes none', async () => {
    await dumpAt(T.slice(0, 3));
    setNow(T[3]);
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: connection lost' }];
    expect(await askToEnd({ ask: 'ask-last-0009' })).toEqual(failed('pg_dump exited with code 1: pg_dump: error: connection lost'));
    expect(dumps()).toEqual(T.slice(0, 3).map(at => schemaFile(at)));
  });
});

describe('NM185 M6: a schema dump over the turn of the hour', () => {
  const START = localAt(17, 55);
  const END = localAt(18, 4);
  const seeded = [`daily-${stampText(localAt(4, 10))}.dump`, `hourly-${stampText(localAt(17, 5))}.dump`];
  const file = schemaFile(START);
  const hourlies = () => dumps().filter(f => /^(hourly|daily)-/.test(f) && !seeded.includes(f));

  /** The dump asked for at 17:55 that ends at 18:04, with a tick of the schedule at 18:01. */
  async function overTheHour(): Promise<void> {
    putDump(seeded[0], { takenAt: localAt(4, 10), mtime: localAt(4, 10) });
    putDump(seeded[1], { takenAt: localAt(17, 5), mtime: localAt(17, 5) });
    setNow(START);
    const release = holdDumps();
    expect(await ask()).toEqual(RUNNING);
    await dumpStarted(1);
    setNow(localAt(18, 1));
    await tickOnce(fb, tick);
    expect(pgDumps()).toHaveLength(1);
    setNow(END);
    release();
    expect(await askToEnd()).toEqual(done(file, 0));
  }

  it('no hourly dump before 18:14, then one', async () => {
    await overTheHour();
    for (const at of [END, localAt(18, 9), localAt(18, 13), localAt(18, 14) - SEC]) {
      setNow(at);
      await tickOnce(fb, tick);
      expect(hourlies()).toEqual([]);
    }
    setNow(localAt(18, 14));
    await tickOnce(fb, tick);
    expect(hourlies()).toEqual([`hourly-${stampText(localAt(18, 14))}.dump`]);
    setNow(localAt(18, 15));
    await tickOnce(fb, tick);
    expect(hourlies()).toHaveLength(1);
  });

  it('a manager that restarts in these minutes waits for their end as well', async () => {
    await overTheHour();
    setNow(localAt(18, 6));
    await startManager();
    await tickOnce(fb, tick);
    expect(hourlies()).toEqual([]);
    setNow(localAt(18, 14));
    await tickOnce(fb, tick);
    expect(hourlies()).toEqual([`hourly-${stampText(localAt(18, 14))}.dump`]);
  });

  it('it is listed as a safety dump, and the hourly trim keeps it past the 48 hours', async () => {
    await overTheHour();
    expect(fb.listFleetBackups('a').find(b => b.file === file)).toMatchObject({ kind: 'safety', family: 'main', takenAt: START, tables: 1, rows: 3 });
    setNow(localAt(18, 30, 3));
    await tickOnce(fb, tick);
    expect(dumps()).not.toContain(seeded[1]);
    expect(files()).toEqual(expect.arrayContaining([file, `${file}.json`]));
  });

  it('a pre-schema file that lies in the folder is a safety dump to the list and to the trim (as today)', async () => {
    putDump(file, { takenAt: START, mtime: START });
    putDump(seeded[1], { takenAt: localAt(17, 5), mtime: localAt(17, 5) });
    setNow(localAt(18, 30, 3));
    await tickOnce(fb, tick);
    expect(fb.listFleetBackups('a').find(b => b.file === file)).toMatchObject({ kind: 'safety', family: 'main' });
    expect(dumps()).toEqual([`daily-${stampText(localAt(18, 30, 3))}.dump`, file]);
  });
});

describe('NM185: which dumps of a change are deleted', () => {
  const dump = (stamp: string) => `pre-schema-10-to-12-2027-01-${stamp}Z.dump`;
  const [a, b, c, d] = ['01T10-00-00-000', '02T10-00-00-000', '03T10-00-00-000', '04T10-00-00-000'].map(dump);

  it('all but the newest two before the one just made', () => {
    expect(schemaTrimVictims([d, a, c, b], 'pre-schema-10-to-12-', d, [])).toEqual([a]);
  });
  it('none while one is dated after the one just made, since the clock was set back', () => {
    expect(schemaTrimVictims([a, b, c, d], 'pre-schema-10-to-12-', c, [])).toEqual([]);
    expect(schemaTrimVictims([a, b, d, dump('09T10-00-00-000')], 'pre-schema-10-to-12-', a, [])).toEqual([]);
  });
});
