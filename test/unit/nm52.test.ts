import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';

// NM52: an uploaded backup's rows are counted from the file and written as its counts file, and its restore compares
// the restored tables with them. The restore lane is faked as in nm18-restore; the count's pg_restore answers pg.script.
const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm52-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

const pg = vi.hoisted(() => ({
  events: [] as string[],
  live: {} as Record<string, string[] | null>,
  sidecar: true,
  shutdown: false,
  restoreCode: 0,
  urls: {} as Record<string, string>,
  script: '',
  scriptChunk: 0,
  countCode: 0,
  countStderr: '',
  countArgs: [] as string[][],
  countInput: '',
  countGate: null as Promise<void> | null,
}));

vi.mock('../../src/config/appCapabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/appCapabilities')>();
  return { ...real, findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }) };
});
vi.mock('../../src/env/manager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/env/manager')>();
  return {
    ...real,
    getEnvVarsWithStatus: (id: string) => ({ vars: { DATABASE_URL: pg.urls[id] ?? '' }, corrupt: false, undecryptable: [], encrypted: [] }),
    getEnvVars: (id: string) => ({ DATABASE_URL: pg.urls[id] ?? '' }),
  };
});
vi.mock('../../src/instance/appHookClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/instance/appHookClient')>();
  return { ...real, callAppHook: async () => ({ ok: true, status: 200, body: { success: true } }) };
});
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    isShuttingDown: () => pg.shutdown,
    runningInstanceContainers: async (id: string) => (id in pg.live ? pg.live[id] : []),
    startFleetDbSidecar: async () => { pg.sidecar = true; return { success: true }; },
    stopBot: async (id: string) => { pg.live[id] = []; return { success: true }; },
    startBot: async (id: string) => { pg.events.push(`start:${id}`); return { success: true }; },
    stopBotInOp: async (id: string) => { pg.live[id] = []; pg.sidecar = false; return { success: true }; },
    startBotInOp: async () => ({ success: true }),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = require('events') as typeof import('events');
  const { PassThrough } = require('stream') as typeof import('stream');
  const execFile = vi.fn((_cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (err: Error | null, stdout: string, stderr: string) => void;
    const sql = args.join(' ');
    if (args[0] === 'inspect') return cb(null, args[args.length - 1] === 'bot-a-postgres' ? `${pg.sidecar}\n` : 'true\n', '');
    const readOnlyOn = ((globalThis as any).__fenceOwners as Map<string, string> | undefined)?.has('bot-a-postgres') === true;
    if (sql.includes('rolsuper')) return cb(null, 'true\n', '');
    if (sql.endsWith("SELECT current_setting('default_transaction_read_only')")) return cb(null, readOnlyOn ? 'on\n' : 'off\n', '');
    if (args[0] === 'stop') {
      for (const id of Object.keys(pg.live)) pg.live[id] = pg.live[id]?.filter(n => n !== args[1]) ?? null;
      return cb(null, '', '');
    }
    if (sql.includes('ALTER SYSTEM SET default_transaction_read_only = on')) return cb(null, '0\n', '');
    if (sql.includes('SHOW default_transaction_read_only')) return cb(null, 'off\n', '');
    if (sql.includes('FROM pg_database WHERE datname')) return cb(null, '1\n', '');
    if (sql.includes('DROP DATABASE')) pg.events.push('drop');
    return cb(null, '', '');
  });
  const exec = (_cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    done(null, { stdout: '', stderr: '' });
  };
  const spawn = vi.fn((_cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.resume();
    child.kill = () => true;
    const isDump = args.includes('pg_dump');
    pg.events.push(isDump ? 'dump' : 'pg_restore');
    const code = isDump ? 0 : pg.restoreCode;
    setTimeout(() => {
      child.stdout.end(isDump ? 'dump' : '');
      child.stderr.end(code ? 'pg_restore: error: out of disk' : '');
      setTimeout(() => child.emit('close', code), 5);
    }, 5);
    return child;
  });
  const isCountRead = (args: string[]) => args.includes('pg_restore') && args.includes('-f') && !args.includes('--data-only') && !args.includes('-l');
  const countChild = (args: string[]) => {
    pg.countArgs.push([...args]);
    pg.countInput = '';
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => true;
    child.stdin.on('data', (d: Buffer) => { pg.countInput += d.toString(); });
    child.stdin.on('finish', () => {
      void (async () => {
        if (pg.countGate) await pg.countGate;
        const out = pg.countCode ? '' : pg.script;
        const step = pg.scriptChunk || out.length || 1;
        for (let i = 0; i < out.length; i += step) child.stdout.write(Buffer.from(out.slice(i, i + step)));
        child.stdout.end();
        child.stderr.end(pg.countStderr);
        setTimeout(() => child.emit('close', pg.countCode), 2);
      })();
    });
    return child;
  };
  const fakes = await import('./restore-fake');
  const fencedExecFile = (await import('./fence-fake')).withFence(fakes.withRestoreFakes(execFile as any));
  const heldSpawn = (await import('./dump-fake')).withDumpHolder(fakes.withTocFake(spawn as any));
  const countSpawn = (cmd: string, args: string[], opts?: any) => (cmd === 'docker' && isCountRead(args) ? countChild(args) : (heldSpawn as any)(cmd, args, opts));
  return { ...real, execFile: fencedExecFile, exec, spawn: countSpawn, default: { ...real, execFile: fencedExecFile, exec, spawn: countSpawn } };
});

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vm from 'vm';
import { PassThrough } from 'stream';
import { AddressInfo } from 'net';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { receiveUpload } from '../../src/instance/fleetMove';
import { ArchiveCountReader, compareCounts, uploadedDumpMeta, validateDumpMeta } from '../../src/instance/backupFiles';
import { restoreOutcome } from '../../src/cli/tui/dbtext';
import { fenceOwners } from './fence-fake';
import { resetHolder } from './dump-fake';
import { claimDb, resetClaimDb, MAINTAINED } from './restore-fake';

const REGISTRY = path.join(tmp.dir, 'instances.json');
const DIR = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const primary = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };
const AT = Date.parse('2026-12-02T10:00:00.000Z');
const FILE = 'moved-2026-12-02T10-00-00-000Z.dump';
const NEXT = 'Put the bot in Maintenance or Off, then restore this file: the restore makes this machine the main.';

function writeRegistry(): void {
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {
    a: { id: 'a', displayName: 'a', sanitizedName: 'bot-a', status: 'running', sourceUrl: 'https://example.invalid/fake/app', createdAt: '2026-10-01T00:00:00.000Z', fleetDb: primary, fleetBackup: { enabled: false, hour: 4, keep: 7 }, ...MAINTAINED },
  } }, null, 2));
}
const registryA = () => JSON.parse(fs.readFileSync(REGISTRY, 'utf-8')).instances.a;

// ─── pg_restore -f - output, in pg_dump 16's form ───

const HEAD = '--\n-- PostgreSQL database dump\n--\n\n-- Dumped from database version 16.4\n-- Dumped by pg_dump version 16.4\n\nSET statement_timeout = 0;\nSET client_encoding = \'UTF8\';\nSELECT pg_catalog.set_config(\'search_path\', \'\', false);\n\n';
const TAIL = '--\n-- PostgreSQL database dump complete\n--\n\n';
const header = (name: string, type: string, schema: string) => `--\n-- ${type === 'TABLE DATA' ? 'Data for ' : ''}Name: ${name}; Type: ${type}; Schema: ${schema}; Owner: app\n--\n\n`;
const table = (q: string, cols = '    id integer') => `${header('t', 'TABLE', 's')}CREATE TABLE ${q} (\n${cols}\n);\n\n\nALTER TABLE ${q} OWNER TO app;\n\n`;
const data = (q: string, rows: string[], cols = '(id)') => `${header('t', 'TABLE DATA', 's')}COPY ${q} ${cols} FROM stdin;\n${rows.map(r => `${r}\n`).join('')}\\.\n\n\n`;
const script = (...parts: string[]) => `${HEAD}${parts.join('')}${TAIL}`;

/** The schema of restore-fake's TOC.claims (contract 8), with 2 and 1 rows: what COUNTS_OF.claims counts. */
const CLAIMS = script(
  'CREATE SCHEMA smdb_data;\n\n',
  table('smdb_data.guild_ownership', '    guild_id text NOT NULL,\n    claim bigint'),
  table('smdb_data.meta', '    k text,\n    v text'),
  'CREATE SEQUENCE smdb_data.claim_seq\n    START WITH 1\n    INCREMENT BY 1;\n\n',
  data('smdb_data.guild_ownership', ['g1\t1', 'g2\t2'], '(guild_id, claim)'),
  data('smdb_data.meta', ['schema\t8'], '(k, v)'),
  'SELECT pg_catalog.setval(\'smdb_data.claim_seq\', 7, true);\n\n',
);
const CLAIM_COUNTS = { 'smdb_data.guild_ownership': 2, 'smdb_data.meta': 1 };

const read = (text: string, chunk = 0) => {
  const r = new ArchiveCountReader();
  const buf = Buffer.from(text, 'utf-8');
  const step = chunk || buf.length || 1;
  for (let i = 0; i < buf.length; i += step) r.push(buf.subarray(i, i + step));
  return r.end();
};

describe('NM52 the count read from pg_restore -f -', () => {
  it('C1 rows per table, and an empty table counts 0', () => {
    expect(read(script(table('public.a'), table('public.e'), data('public.a', ['1', '2', '3']), data('public.e', [])))).toEqual({ ok: true, counts: { 'public.a': 3, 'public.e': 0 } });
    expect(read(CLAIMS)).toEqual({ ok: true, counts: CLAIM_COUNTS });
  });

  it('C2 a value with an escaped line break, an empty row and a value that is a backslash and a dot are one row each', () => {
    expect(read(script(table('public.v', '    t text'), data('public.v', ['a\\nb\\r\\nc', '', '\\\\.', '\\N'], '(t)')))).toEqual({ ok: true, counts: { 'public.v': 4 } });
  });

  it('C3 quoted schema and table names, one with a quote, one with a line break, one not ASCII', () => {
    const q1 = '"My Schema"."Ta""ble"';
    const q2 = 'public."two\nlines"';
    const q3 = 'public."tablé"';
    const r = read(script(table(q1), table(q2), table(q3), data(q1, ['1']), data(q2, ['1', '2'], '("col\numn")'), data(q3, ['1', '2', '3'])));
    expect(r).toEqual({ ok: true, counts: { [q1]: 1, [q2]: 2, [q3]: 3 } });
  });

  it('C4 the tables COUNTS_SQL counts: no partitioned parent, unlogged, foreign or extension table; a table without data counts 0', () => {
    const text = script(
      `${header('p', 'TABLE', 'public')}CREATE TABLE public.p (\n    g text NOT NULL\n)\nPARTITION BY HASH (g);\n\n`,
      table('public.p0', '    g text NOT NULL'),
      `CREATE UNLOGGED TABLE public.u (\n    x integer\n);\n\n`,
      `CREATE FOREIGN TABLE public.f (\n    x integer\n)\nSERVER s;\n\n`,
      `CREATE TABLE public.typed OF public.ty;\n\n`,
      table('public.nodata'),
      data('public.p0', ['a', 'b']),
      data('public.u', ['1']),
      data('public.ext_config', ['1', '2']),
      data('public.typed', ['1']),
    );
    expect(read(text)).toEqual({ ok: true, counts: { 'public.nodata': 0, 'public.p0': 2, 'public.typed': 1 } });
  });

  it('C5 the same counts whatever the chunks: one byte at a time splits lines, the end marker and a UTF-8 character', () => {
    const text = script(table('public."tablé"'), table('public."two\nlines"'), data('public."tablé"', ['x', '\\\\.']), data('public."two\nlines"', ['1']));
    const whole = read(text);
    expect(whole).toEqual({ ok: true, counts: { 'public."tablé"': 2, 'public."two\nlines"': 1 } });
    for (const chunk of [1, 2, 3, 7]) expect(read(text, chunk)).toEqual(whole);
  });

  it('C6 a script it cannot read fails the count', () => {
    expect(read(`${HEAD}${table('public.a')}${data('public.a', ['1'])}`)).toEqual({ ok: false, error: 'pg_restore did not print a whole dump script' });
    expect(read('')).toEqual({ ok: false, error: 'pg_restore did not print a whole dump script' });
    expect(read(`${HEAD}${table('public.a')}COPY public.a (id) FROM stdin;\n1\n`)).toEqual({ ok: false, error: 'the script ended inside the rows of public.a' });
    expect(read(script(table('public.a'), `${header('a', 'TABLE DATA', 'public')}INSERT INTO public.a VALUES (1);\n\n`)))
      .toEqual({ ok: false, error: 'the dump holds table data that is not a COPY block: INSERT INTO public.a VALUES (1);' });
    expect(read(script(table('public.a'), 'COPY public.a (id) FROM \'/tmp/x\';\n')))
      .toEqual({ ok: false, error: 'a COPY line of the script read back as COPY public.a (id) FROM \'/tmp/x\';' });
    expect(read(script(table('public.a'), data('public.a', ['1']), data('public.a', ['2']))))
      .toEqual({ ok: false, error: 'a COPY line of the script read back as COPY public.a (id) FROM stdin;' });
    expect(read(script('CREATE TABLE a (\n);\n'))).toEqual({ ok: false, error: 'a statement of the script read back as CREATE TABLE a (' });
  });
});

describe('NM52 the counts file of an upload', () => {
  it('M1 its shape is a counts file, marked as read from the file; a mark that is not true is refused', () => {
    const meta = uploadedDumpMeta(FILE, AT, CLAIM_COUNTS);
    expect(meta).toEqual({ file: FILE, takenAt: AT, family: 'main', kind: 'other', inRecovery: false, dataAt: null, dbBytes: 0, tables: 2, rows: 3, counts: CLAIM_COUNTS, readFromFile: true });
    expect(validateDumpMeta(JSON.parse(JSON.stringify(meta)))).toEqual({ ok: true, meta });
    expect(validateDumpMeta({ ...meta, readFromFile: 'yes' })).toEqual({ ok: false, error: 'the counts file has a mark that is not true' });
  });

  it('M2 the difference names the counts it compared with', () => {
    expect(compareCounts({ 'a.b': 1 }, { 'a.b': 0 }).text).toBe('1 table(s) differ from the counts recorded when the backup was taken: a.b: 1 recorded, 0 restored');
    expect(compareCounts({ 'a.b': 1 }, { 'a.b': 0 }, 'the counts read from the uploaded file').text).toBe('1 table(s) differ from the counts read from the uploaded file: a.b: 1 recorded, 0 restored');
  });
});

const logs = { log: [] as string[], warn: [] as string[], error: [] as string[] };

function reset(): void {
  Object.assign(pg, { sidecar: true, shutdown: false, restoreCode: 0, script: CLAIMS, scriptChunk: 0, countCode: 0, countStderr: '', countGate: null, countInput: '' });
  pg.events.length = 0;
  pg.countArgs.length = 0;
  pg.urls = { a: 'postgres://app:pw@bot-a-postgres/app' };
  pg.live = { a: ['bot-a-app'] };
  resetClaimDb();
  resetHolder();
  fenceOwners.clear();
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  fleetBackup.clearClaimFloor('a');
  fleetBackup.dismissFleetRestoreError('a');
  writeRegistry();
  fs.mkdirSync(path.join(tmp.dir, 'bots', 'a'), { recursive: true });
  for (const k of ['log', 'warn', 'error'] as const) logs[k].length = 0;
}

beforeEach(() => {
  reset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AT);
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs[k].push(a.map(String).join(' ')); });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => { fs.rmSync(tmp.dir, { recursive: true, force: true }); });

const BODY = 'PGDMP the archive';

async function upload(body = BODY): Promise<{ status: number; body: any }> {
  const server = http.createServer((req, res) => {
    void receiveUpload('a', req as any).then(r => { res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body)); });
  });
  const port = await new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers: { 'content-type': 'application/octet-stream', 'content-length': String(Buffer.byteLength(body)) } }, res => {
        let text = '';
        res.on('data', d => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(body);
    });
  } finally {
    server.close();
  }
}

const left = () => fs.readdirSync(DIR).sort();
const metaOf = (file = FILE) => JSON.parse(fs.readFileSync(path.join(DIR, `${file}.json`), 'utf-8'));
const NOT_COUNTED = (why: string) => `Uploaded as ${FILE}, but the rows in the file could not be counted now (${why}; the bot's database may be stopped). Its restore starts the database and counts the rows in the file again; when they can be counted, it compares the restored tables with them. ${NEXT}`;

describe('NM52 the upload counts the file', () => {
  it('U1 the counts file is written beside the dump, from pg_restore -f - in the database container with the file on stdin', async () => {
    const r = await upload();
    expect(r).toEqual({ status: 200, body: { success: true, file: FILE, tables: 2, rows: 3, message: `Uploaded as ${FILE}, with 2 tables and 3 rows counted from the file; its restore compares the restored tables with these counts. ${NEXT}` } });
    expect(left()).toEqual([FILE, `${FILE}.json`]);
    expect(metaOf()).toEqual(uploadedDumpMeta(FILE, AT, CLAIM_COUNTS));
    expect(pg.countArgs).toEqual([['exec', '-i', 'bot-a-postgres', 'timeout', '-s', 'KILL', '600', 'pg_restore', '-f', '-']]);
    expect(pg.countInput).toBe(BODY);
    expect(logs.log).toContain(`[Switch] a: uploaded a backup as ${FILE} (2026-12-02 10:00 UTC); 2 tables and 3 rows counted from the file`);
  });

  it('U2 a pg_restore that fails: the file kept, no counts file, the answer says the rows were not counted', async () => {
    pg.countCode = 1;
    pg.countStderr = 'pg_restore: error: could not read from input file: end of file';
    const r = await upload();
    const why = 'pg_restore exited with code 1: pg_restore: error: could not read from input file: end of file';
    expect(r).toEqual({ status: 200, body: { success: true, file: FILE, message: NOT_COUNTED(why) } });
    expect(left()).toEqual([FILE]);
    expect(logs.warn).toContain(`[Switch] a: uploaded a backup as ${FILE} (2026-12-02 10:00 UTC), but its rows could not be counted now (${why}); its restore counts them once the database runs`);
  });

  it('U3 output it cannot read, and a counts file of the same name left from before is removed', async () => {
    pg.script = `${HEAD}${table('public.a')}`;
    fs.writeFileSync(path.join(DIR, `${FILE}.json`), JSON.stringify(uploadedDumpMeta(FILE, AT - 1, { 'public.old': 9 })));
    const r = await upload();
    expect(r.body.message).toBe(NOT_COUNTED('pg_restore did not print a whole dump script'));
    expect(left()).toEqual([FILE]);
  });

  it('U4 a counts file that cannot be written: the file kept, no counts file, a true answer', async () => {
    fs.mkdirSync(path.join(DIR, `${FILE}.json.tmp`));
    const r = await upload();
    expect(r.status).toBe(200);
    expect(r.body.message).toMatch(new RegExp(`^Uploaded as ${FILE.replace(/[.]/g, '\\.')}, but the rows in the file could not be counted now \\(its counts file could not be written: E[A-Z]+: .*; the bot's database may be stopped\\)\\. Its restore starts the database`));
    expect(left().filter(n => n !== `${FILE}.json.tmp`)).toEqual([FILE]);
  });

  it('U5 the output in small chunks counts the same', async () => {
    pg.scriptChunk = 5;
    expect((await upload()).body.tables).toBe(2);
    expect(metaOf().counts).toEqual(CLAIM_COUNTS);
  });

  it('U6 once the body is in, the idle timeout is off and a request event during the count deletes nothing', async () => {
    let open!: () => void;
    pg.countGate = new Promise(resolve => { open = resolve; });
    const req: any = new PassThrough();
    req.headers = { 'content-length': String(BODY.length) };
    const timeouts: number[] = [];
    req.setTimeout = (ms: number) => { timeouts.push(ms); return req; };
    const answer = receiveUpload('a', req);
    req.end(BODY);
    await vi.waitFor(() => expect(pg.countArgs).toHaveLength(1), TEST_WAIT_MS);
    expect(timeouts).toEqual([60_000, 0]);
    req.emit('aborted');
    req.emit('error', new Error('ECONNRESET'));
    open();
    const r = await answer;
    expect(r.status).toBe(200);
    expect(left()).toEqual([FILE, `${FILE}.json`]);
  });
});

const restore = (file = FILE) => fleetBackup.restoreFleetBackup('a', file);
const UP_CT = '1 table(s) differ from the counts read from the uploaded file: smdb_data.meta: 1 recorded, 0 restored';

describe('NM52 the restore of an uploaded file compares its counts', () => {
  it('S1 equal counts: matched, marked as read from the file, and the log says so', async () => {
    await upload();
    const r = await restore();
    expect(r.success).toBe(true);
    expect(r.steps.counts).toEqual({ result: 'matched', tables: 2, rows: 3, text: null, fromFile: true });
    expect(logs.log).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: 2 tables and 3 rows match the counts read from the uploaded file`);
  });

  it('S2 a table restored with fewer rows: the difference names the uploaded file, and the login stays blocked', async () => {
    await upload();
    claimDb.restoredCounts = { 'smdb_data.guild_ownership': 2, 'smdb_data.meta': 0 };
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.steps.counts).toEqual({ result: 'differ', tables: 2, rows: 2, text: UP_CT, fromFile: true });
    expect(r.error).toContain(`The dump ${FILE} was restored, but ${UP_CT}.`);
    expect(registryA().fleetRestoreError.text).toContain(`Restore of ${FILE} ran, but ${UP_CT}. The bot's login stays blocked`);
    expect(logs.error).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: ${UP_CT}`);
  });

  it('S3 a file whose rows neither the upload nor the restore could count restores without the comparison, as before', async () => {
    pg.countCode = 1;
    pg.countStderr = 'Error response from daemon: container bot-a-postgres is not running';
    await upload();
    const r = await restore();
    expect(r.success).toBe(true);
    expect(r.steps.counts).toEqual({ result: 'unrecorded', tables: 2, rows: 3, text: null });
    expect(pg.countArgs).toHaveLength(2);
    expect(logs.warn).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: the rows in the uploaded backup could not be counted (pg_restore exited with code 1: Error response from daemon: container bot-a-postgres is not running), so the restored tables will not be compared`);
    expect(logs.log).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: the uploaded backup has no counts file, so the restored 2 tables and 3 rows were not compared`);
  });

  it('S5 a file uploaded while the database was stopped: the restore starts it, counts the file and compares', async () => {
    pg.countCode = 1;
    pg.countStderr = 'Error response from daemon: container bot-a-postgres is not running';
    pg.sidecar = false;
    await upload();
    expect(left()).toEqual([FILE]);
    pg.countCode = 0;
    pg.countStderr = '';
    pg.live = { a: [] };
    const r = await restore();
    expect(r.success).toBe(true);
    expect(r.steps.counts).toEqual({ result: 'matched', tables: 2, rows: 3, text: null, fromFile: true });
    expect(pg.countArgs).toHaveLength(2);
    expect(pg.countArgs[1]).toEqual(['exec', '-i', 'bot-a-postgres', 'timeout', '-s', 'KILL', '600', 'pg_restore', '-f', '-']);
    expect(logs.log).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: 2 tables and 3 rows match the counts read from the uploaded file`);
  });

  it('S6 the restore of a file counted at upload does not count it again', async () => {
    await upload();
    await restore();
    expect(pg.countArgs).toHaveLength(1);
  });

  it('S4 the restore texts of the page and the console say where the counts came from', () => {
    const page = fs.readFileSync(path.resolve(__dirname, '../../src/webui/public/index.html'), 'utf8');
    const start = page.indexOf('const c = s.counts;');
    const body = page.slice(start, page.indexOf(';', page.indexOf("could not be counted (${c.text})`", start)) + 1);
    const pageText = (c: unknown) => vm.runInNewContext(`(() => { const s = { counts: C }; ${body} return counts; })()`.replace('C }', `${JSON.stringify(c)} }`));
    const steps = (counts: unknown) => ({ restored: true, preRestoreDump: 'pre.dump', guildsRaised: [], counts, botState: 'maintenance', stopped: [], restarted: [] });
    const tuiText = (c: unknown) => restoreOutcome('old.dump', { ok: true, value: { success: true, steps: steps(c) as any } }).text;
    const up = { result: 'matched', tables: 2, rows: 3, text: null, fromFile: true };
    const own = { result: 'matched', tables: 2, rows: 3, text: null };
    expect(pageText(up)).toBe(', 2 tables and 3 rows matched the counts read from the uploaded file');
    expect(pageText(own)).toBe(", 2 tables and 3 rows matched the dump's counts");
    expect(tuiText(up)).toContain(', 2 tables and 3 rows matched the counts read from the uploaded file,');
    expect(tuiText(own)).toContain(", 2 tables and 3 rows matched the dump's counts,");
  });
});
