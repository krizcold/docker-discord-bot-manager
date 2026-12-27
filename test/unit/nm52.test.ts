import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NM52: the restore of a backup placed in the backups folder without a counts file counts its rows from the file and
// compares the restored tables with them. The restore lane is faked as in nm18-restore; the count's pg_restore answers
// pg.script.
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

import { constants } from 'buffer';
import * as fs from 'fs';
import * as path from 'path';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { ArchiveCountReader, compareCounts, uploadedDumpMeta, validateDumpMeta } from '../../src/instance/backupFiles';
import { restoreOutcome } from '../../src/cli/tui/dbtext';
import { fenceOwners } from './fence-fake';
import { resetHolder } from './dump-fake';
import { claimDb, resetClaimDb, MAINTAINED } from './restore-fake';
import { WHOLE } from './whole-input';

const REGISTRY = path.join(tmp.dir, 'instances.json');
const DIR = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const primary = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };
const AT = Date.parse('2026-12-02T10:00:00.000Z');
const FILE = 'moved-2026-12-02T10-00-00-000Z.dump';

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

const LIMIT = 16 * 1024 * 1024;
const STATEMENT_LIMIT = 1024 * 1024;
const STATEMENT_LONG = 'a COPY or CREATE TABLE statement of the script is longer than 1 MB';
const failed = (error: string) => ({ ok: false, error });

describe('NM95 the count at the edges of the script', () => {
  it('T1 a script whose last line has no line break is read to its end', () => {
    expect(read(`${HEAD}${table('public.a')}--\n-- PostgreSQL database dump complete`)).toEqual({ ok: true, counts: { 'public.a': 0 } });
  });

  it('T2 a script cut inside a CREATE TABLE, or inside a quoted name, ended inside a statement', () => {
    expect(read(`${HEAD}CREATE TABLE public.a (\n    id integer\n`)).toEqual(failed('the script ended inside a statement'));
    expect(read(`${HEAD}CREATE TABLE public."a\n`)).toEqual(failed('the script ended inside a statement'));
  });

  it('T3 a script without its first lines is not a whole dump script', () => {
    expect(read(`${table('public.a')}${TAIL}`)).toEqual(failed('pg_restore did not print a whole dump script'));
  });

  it('T4 an empty table whose COPY block is the first of the script counts 0', () => {
    expect(read(script(table('public.e'), data('public.e', [])))).toEqual({ ok: true, counts: { 'public.e': 0 } });
  });

  it('T5 the rows of a table without columns are counted', () => {
    const text = script('CREATE TABLE public.z (\n);\n\n', data('public.z', ['', ''], ''));
    expect(text).toContain('\nCOPY public.z  FROM stdin;\n\n\n\\.\n');
    expect(read(text)).toEqual({ ok: true, counts: { 'public.z': 2 } });
  });

  it('T6 a COPY line with text between the name and the columns, or after the semicolon, fails the count', () => {
    for (const line of ['COPY public.aX (id) FROM stdin;', 'COPY public.a (id) FROM stdin; --']) {
      expect(read(script(table('public.a'), `${line}\n1\n\\.\n\n`))).toEqual(failed(`a COPY line of the script read back as ${line}`));
    }
  });

  it('T7 a name that is not two identifiers joined by a dot fails the count', () => {
    expect(read(script('COPY public.1x (id) FROM stdin;\n1\n\\.\n\n'))).toEqual(failed('a statement of the script read back as COPY public.1x (id) FROM stdin;'));
    expect(read(script('CREATE TABLE a b (\n    id integer\n);\n\n'))).toEqual(failed('a statement of the script read back as CREATE TABLE a b ('));
  });

  it('T8 a CREATE TABLE may end right after the name, by a semicolon or a line break, and by nothing else', () => {
    expect(read(script('CREATE TABLE public.z;\n\n'))).toEqual({ ok: true, counts: { 'public.z': 0 } });
    expect(read(script('CREATE TABLE public.y\n(\n    id integer\n);\n\n'))).toEqual({ ok: true, counts: { 'public.y': 0 } });
    expect(read(script('CREATE TABLE public.aX (\n    id integer\n);\n\n'))).toEqual(failed('a statement of the script read back as CREATE TABLE public.aX ('));
  });

  it('T9 table data that ends with two dashes is not taken for a comment', () => {
    const line = 'INSERT INTO public.a VALUES (1); --';
    expect(read(script(table('public.a'), `${header('a', 'TABLE DATA', 'public')}${line}\n\n`))).toEqual(failed(`the dump holds table data that is not a COPY block: ${line}`));
  });

  it('T10 an error quotes the first 200 characters of a longer line', () => {
    const long = 'x'.repeat(300);
    const copy = `COPY public.a (${long}) FROM '/tmp/x';`;
    const insert = `INSERT INTO public.a VALUES ('${long}');`;
    const unnamed = `CREATE TABLE a (${long}`;
    const glued = `CREATE TABLE public.aX${long} (`;
    expect(read(script(`${copy}\n`))).toEqual(failed(`a COPY line of the script read back as ${copy.slice(0, 200)}`));
    expect(read(script(`${header('a', 'TABLE DATA', 'public')}${insert}\n`))).toEqual(failed(`the dump holds table data that is not a COPY block: ${insert.slice(0, 200)}`));
    expect(read(script(`${unnamed}\n`))).toEqual(failed(`a statement of the script read back as ${unnamed.slice(0, 200)}`));
    expect(read(script(`${glued}\n`))).toEqual(failed(`a statement of the script read back as ${glued.slice(0, 200)}`));
  });

  it('T11 a character cut off by the end of the output is still read', () => {
    const r = new ArchiveCountReader();
    r.push(Buffer.from(script(table('public.a'), header('a', 'TABLE DATA', 'public')), 'utf-8'));
    r.push(Buffer.from([0xc3]));
    expect(r.end()).toEqual(failed('the dump holds table data that is not a COPY block: \ufffd'));
  });

  it('T13 the counts come sorted by table name, whatever the order in the script', () => {
    const r = read(script(table('public.b'), table('public.a')));
    expect(Object.keys((r as { counts: Record<string, number> }).counts)).toEqual(['public.a', 'public.b']);
  });

  it('T14 a line of 16 MB is read, and one character more fails the count', () => {
    const line = (length: number) => `-- ${'x'.repeat(length - 3)}\n`;
    expect(read(script(table('public.a'), line(LIMIT)))).toEqual({ ok: true, counts: { 'public.a': 0 } });
    expect(read(script(table('public.a'), line(LIMIT + 1)))).toEqual(failed('a line of the script is longer than 16 MB'));
  });

  it('T15 a statement of 1 MB over two lines is read, and one character more fails the count', () => {
    const start = 'CREATE TABLE public."a\nb" (';
    const statement = (length: number) => `${start}${'x'.repeat(length - start.length)}\n    id integer\n);\n\n`;
    expect(read(script(statement(STATEMENT_LIMIT)))).toEqual({ ok: true, counts: { 'public."a\nb"': 0 } });
    expect(read(script(statement(STATEMENT_LIMIT + 1)))).toEqual(failed(STATEMENT_LONG));
  });

  it('T16 a column default with a semicolon at a line\'s end does not end the CREATE TABLE of a partitioned parent', () => {
    const parent = 'CREATE TABLE public.p (\n    g text DEFAULT \'x;\n    y\'::text\n)\nPARTITION BY HASH (g);\n\n';
    expect(read(script(parent, table('public.a')))).toEqual({ ok: true, counts: { 'public.a': 0 } });
  });

  it('T17 only the header of a table\'s data asks for a COPY block: a large object\'s data and other comments do not', () => {
    const blob = `--\n-- Data for Name: 16400; Type: BLOB; Schema: -; Owner: app\n--\n\nSELECT pg_catalog.lo_open('16400', 131072);\n\n`;
    const comment = '-- Name: a; Type: TABLE DATA; Schema: public; Owner: app\n\nSELECT 1;\n\n';
    expect(read(script(table('public.a'), blob))).toEqual({ ok: true, counts: { 'public.a': 0 } });
    expect(read(script(table('public.a'), comment))).toEqual({ ok: true, counts: { 'public.a': 0 } });
  });

  it('T18 a long row that ends like the end marker is one row when it comes one byte at a time', () => {
    expect(read(script(table('public.a', '    t text'), data('public.a', ['ab\\\\.'], '(t)')), 1)).toEqual({ ok: true, counts: { 'public.a': 1 } });
  });

  it('T19 a script that starts with its head line, with nothing before it, is whole', () => {
    expect(read(`-- PostgreSQL database dump\n--\n\n${table('public.a')}${TAIL}`)).toEqual({ ok: true, counts: { 'public.a': 0 } });
  });

  it('T20 a script cut right after a first line of 1 MB with an open quote ended inside a statement', () => {
    const start = 'CREATE TABLE public."';
    expect(read(`${HEAD}${start}${'x'.repeat(STATEMENT_LIMIT - start.length)}\n`)).toEqual(failed('the script ended inside a statement'));
  });

  it('T21 a row longer than the longest string of the engine is one row', () => {
    const r = new ArchiveCountReader();
    r.push(`${HEAD}${table('public.a', '    t text')}${header('a', 'TABLE DATA', 'public')}COPY public.a (t) FROM stdin;\n`);
    const piece = 'x'.repeat(LIMIT);
    for (let sent = 0; sent <= constants.MAX_STRING_LENGTH; sent += LIMIT) r.push(piece);
    r.push(`\n\\.\n\n\n${TAIL}`);
    expect(r.end()).toEqual({ ok: true, counts: { 'public.a': 1 } });
  });

  it('T22 a table name of 16 MB fails the count with the error of the line that is too long', () => {
    expect(read(`${HEAD}CREATE TABLE public."${'x'.repeat(LIMIT)}" (\n`)).toEqual(failed('a line of the script is longer than 16 MB'));
  });
});

describe('NM97 quoted text in a statement, and a statement of any length', () => {
  /** A column whose default holds these lines, as pg_dump prints it: the text as it is, its single quotes doubled. */
  const column = (...lines: string[]) => `    g text DEFAULT '${lines.join('\n').replace(/'/g, "''")}'::text NOT NULL`;
  const parent = (q: string, cols: string, by = 'HASH (g)') => `CREATE TABLE ${q} (\n${cols}\n)\nPARTITION BY ${by};\n\n`;
  const DEFAULTS: Array<[string, string]> = [
    ['a line that ends with a semicolon', column('one', 'two;', 'three')],
    ['a line that begins with PARTITION BY', column('one', 'PARTITION BY RANGE (x)', 'three')],
    ['a line that is a whole PARTITION BY', column('one', 'PARTITION BY RANGE (x);', 'three')],
    ['a doubled quote before such a line', column("it's", 'two;', 'PARTITION BY x')],
    ['a line of one quote', column('one', "'", 'two;', 'PARTITION BY x')],
    ['a double quote before such a line', column('3" of', 'two;', 'PARTITION BY x')],
    ['a line that looks like the end of the statement, and one like the next table', column(');', 'CREATE TABLE public.no (', ');', 'COPY public.no (id) FROM stdin;')],
  ];

  it.each(DEFAULTS)('Q1 a default that holds %s: the parent is not counted, the plain table is', (_what, col) => {
    const text = script(parent('public.p', col), table('public.a', col), data('public.a', ['1', '2'], '(g)'));
    expect(read(text)).toEqual({ ok: true, counts: { 'public.a': 2 } });
  });

  it('Q2 the same answer one character at a time, and cut in two at every place', () => {
    const col = column("it's 3\"", 'two;', 'PARTITION BY RANGE (x);', '"', ');');
    const text = script(parent('public.p', col), table('public.a', col), data('public.a', ['1'], '(g)'));
    const want = { ok: true, counts: { 'public.a': 1 } };
    const one = new ArchiveCountReader();
    for (const ch of text) one.push(ch);
    expect(one.end()).toEqual(want);
    for (let cut = 0; cut <= text.length; cut++) {
      const r = new ArchiveCountReader();
      r.push(text.slice(0, cut));
      r.push(text.slice(cut));
      expect(r.end(), `cut at ${cut}`).toEqual(want);
    }
  });

  it('Q3 a name with a quote, a semicolon or PARTITION BY in it, of a table and of a column', () => {
    const q1 = `public."o'clock"`;
    const q2 = 'public."say ""it\'s;\nPARTITION BY x;\n"""';
    const col = '    "it\'s ""\none;\nPARTITION BY x;\n" integer';
    const text = script(parent('public."p\'"', col, 'HASH ("it\'s")'), table(q1, col), table(q2, col), data(q1, ['1']), data(q2, ['1', '2']));
    expect(read(text)).toEqual({ ok: true, counts: { [q1]: 1, [q2]: 2 } });
  });

  it('Q4 a partition key whose text holds a line break ends its statement on a line that begins with a space', () => {
    const text = script(parent('public.p', '    g text', "LIST (((g || 'a\n b;\n c'::text)))"), table('public.a'));
    expect(read(text)).toEqual({ ok: true, counts: { 'public.a': 0 } });
  });

  it('Q5 a script cut inside a default ended inside a statement', () => {
    expect(read(`${HEAD}CREATE TABLE public.a (\n    g text DEFAULT 'one\n);\n${TAIL}`)).toEqual(failed('the script ended inside a statement'));
  });

  it('Q6 a COPY or CREATE TABLE line of 1 MB is read, and one character more fails the count', () => {
    const fill = (before: string, after: string, length: number) => `${before}${'x'.repeat(length - before.length - after.length)}${after}`;
    const copy = (length: number) => script(table('public.a'), `${fill('COPY public.a ("', '") FROM stdin;', length)}\n1\n\\.\n\n`);
    expect(read(copy(STATEMENT_LIMIT))).toEqual({ ok: true, counts: { 'public.a': 1 } });
    expect(read(copy(STATEMENT_LIMIT + 1))).toEqual(failed(STATEMENT_LONG));
    const create = (length: number) => script(`${fill('CREATE TABLE public."', '" (', length)}\n    id integer\n);\n\n`);
    const r = read(create(STATEMENT_LIMIT));
    expect(r.ok && Object.values(r.counts)).toEqual([0]);
    expect(read(create(STATEMENT_LIMIT + 1))).toEqual(failed(STATEMENT_LONG));
  });

  it('Q7 a quoted name that never ends is refused at 1 MB, however short its lines', () => {
    expect(read(`${HEAD}CREATE TABLE public."${'\n'.repeat(LIMIT)}`)).toEqual(failed(STATEMENT_LONG));
  });

  it('Q8 a default longer than 1 MB, in one line and in many, is read', () => {
    for (const col of [column('x'.repeat(STATEMENT_LIMIT), 'two;'), column('two;\n'.repeat(STATEMENT_LIMIT / 4))]) {
      expect(read(script(parent('public.p', col), table('public.a', col)))).toEqual({ ok: true, counts: { 'public.a': 0 } });
    }
  });

  /** A function as pg_dump prints it: its body as it is, between dollar quotes. */
  const fn = (body: string, tag = '$$') => `${header('rebuild()', 'FUNCTION', 'public')}CREATE FUNCTION public.rebuild() RETURNS void\n    LANGUAGE sql\n    AS ${tag}\n${body}\n${tag};\n\n\nALTER FUNCTION public.rebuild() OWNER TO app;\n\n`;
  const REBUILD = (rest: string) => `DROP TABLE IF EXISTS public.cache;\nCREATE TABLE public.cache (\n    id integer${rest}\n    v text\n);`;
  const tables = [table('public.cache'), table('public.a'), data('public.a', ["it's", '2']), data('public.cache', ['1'])];
  const COUNTS = { ok: true, counts: { 'public.a': 2, 'public.cache': 1 } };

  it.each([
    ['an apostrophe in a comment of a CREATE TABLE', fn(REBUILD(", -- the user's id"))],
    ['an apostrophe in a block comment of a CREATE TABLE', fn(REBUILD(", /* the user's id */"))],
    ['an apostrophe in a comment outside a CREATE TABLE', fn("-- the user's cache\nSELECT 1;")],
    ['a CREATE TABLE and a COPY of tables the dump does not hold', fn("CREATE TABLE public.no (\n    id integer\n);\nCOPY public.no (id) FROM '/tmp/x';")],
    ['a table data header', fn('-- Data for Name: a; Type: TABLE DATA; Schema: public; Owner: app\nSELECT 1;')],
    ['two dollar signs, between tagged quotes', fn("EXECUTE $$it's$$;\nCREATE TABLE public.no (\n    id integer -- it's\n);", '$_$')],
  ])('Q9 a function body with %s: every table after it is counted', (_what, body) => {
    expect(read(script(body, ...tables))).toEqual(COUNTS);
    expect(read(script(body, ...tables), 1)).toEqual(COUNTS);
  });

  it('Q10 a comment on a table and a view whose quoted text holds a line that begins with CREATE TABLE', () => {
    const comment = "COMMENT ON TABLE public.a IS 'it''s made by\nCREATE TABLE public.no (\n    id integer\n);';\n\n";
    const view = "CREATE VIEW public.w AS\n SELECT $1 AS \"it's\", 'one\nCOPY public.no (id) FROM stdin;\n'::text AS t;\n\n";
    expect(read(script(comment, view, ...tables))).toEqual(COUNTS);
  });

  it('Q11 an apostrophe in an entry\'s comment line opens no quote', () => {
    expect(read(script(header("o'clock", 'TABLE', 'public'), ...tables))).toEqual(COUNTS);
  });

  it('Q12 a script cut inside a function body ended inside a statement', () => {
    expect(read(`${HEAD}${table('public.a')}CREATE FUNCTION public.f() RETURNS void\n    LANGUAGE sql\n    AS $$\nSELECT 1;\n${TAIL}`)).toEqual(failed('the script ended inside a statement'));
  });

  it.each(["'", '$', '$a', '- '])('Q13 a line of 16 MB of "%s" is read within two seconds, in a function body and outside one', (piece) => {
    const long = piece.repeat(Math.floor((LIMIT - 10) / piece.length));
    const timed = (text: string) => {
      const at = performance.now();
      const got = read(text);
      expect(performance.now() - at).toBeLessThan(2000);
      return got;
    };
    expect(timed(script(fn(long, '$_$'), ...tables))).toEqual(COUNTS);
    timed(script(`${long}\n`, ...tables));
  });
});

describe('NM52 the counts file read from a dump file', () => {
  it('M1 its shape is a counts file, marked as read from the file; a mark that is not true is refused', () => {
    const meta = uploadedDumpMeta(FILE, AT, CLAIM_COUNTS);
    expect(meta).toEqual({ file: FILE, takenAt: AT, family: 'main', kind: 'other', inRecovery: false, dataAt: null, dbBytes: 0, tables: 2, rows: 3, counts: CLAIM_COUNTS, readFromFile: true });
    expect(validateDumpMeta(JSON.parse(JSON.stringify(meta)))).toEqual({ ok: true, meta });
    expect(validateDumpMeta({ ...meta, readFromFile: 'yes' })).toEqual({ ok: false, error: 'the counts file has a mark that is not true' });
    expect(validateDumpMeta({ ...meta, unfinishedPush: true })).toMatchObject({ ok: true, meta: { unfinishedPush: true } });
    expect(validateDumpMeta({ ...meta, unfinishedPush: 'yes' })).toEqual({ ok: false, error: 'the counts file has a mark that is not true' });
  });

  it('M2 the difference names the counts it compared with', () => {
    expect(compareCounts({ 'a.b': 1 }, { 'a.b': 0 }).text).toBe('1 table(s) differ from the counts recorded when the backup was taken: a.b: 1 recorded, 0 restored');
    expect(compareCounts({ 'a.b': 1 }, { 'a.b': 0 }, 'the counts read from the dump file itself').text).toBe('1 table(s) differ from the counts read from the dump file itself: a.b: 1 recorded, 0 restored');
  });
});

const logs = { log: [] as string[], warn: [] as string[], error: [] as string[] };

function reset(): void {
  Object.assign(pg, { sidecar: true, shutdown: false, restoreCode: 0, script: CLAIMS, scriptChunk: 0, countCode: 0, countStderr: '', countInput: '' });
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

// One file call of the restore was measured waiting 51 s on a busy disk; the restore ends once the disk answers.
const DISK_WAIT_MS = 120_000;
let running: Promise<unknown> | null = null;

beforeEach(() => {
  reset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(AT);
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs[k].push(a.map(String).join(' ')); });
}, DISK_WAIT_MS);
afterEach(async () => {
  const last = running;
  running = null;
  await Promise.allSettled([last]);
  vi.useRealTimers();
  vi.restoreAllMocks();
}, DISK_WAIT_MS);
afterAll(() => { fs.rmSync(tmp.dir, { recursive: true, force: true }); }, DISK_WAIT_MS);

const BODY = 'PGDMP the archive';

/** The file as the operator puts it in the backups folder, carried from the other manager without its counts file. */
const place = (body = BODY) => fs.writeFileSync(path.join(DIR, FILE), body);
const restore = (file = FILE) => {
  const run = fleetBackup.restoreFleetBackup('a', file);
  running = run;
  return run;
};
const COUNT_ARGS = ['exec', '-i', 'bot-a-postgres', ...WHOLE, 'timeout', '-s', 'KILL', '600', 'pg_restore', '-f', '-'];
const UP_CT = '1 table(s) differ from the counts read from the dump file itself: smdb_data.meta: 1 recorded, 0 restored';

describe('NM52 the restore of a placed file counts it and compares', { timeout: DISK_WAIT_MS }, () => {
  it('S1 equal counts: counted by pg_restore -f - in the database container with the file on stdin, matched, marked as read from the file', async () => {
    place();
    const r = await restore();
    expect(r.success).toBe(true);
    expect(r.steps.counts).toEqual({ result: 'matched', tables: 2, rows: 3, text: null, fromFile: true });
    expect(pg.countArgs).toEqual([COUNT_ARGS]);
    expect(pg.countInput).toBe(BODY);
    expect(logs.log).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: 2 tables and 3 rows match the counts read from the dump file itself`);
  });

  it('S2 a table restored with fewer rows: the difference names the dump file, and the login stays blocked', async () => {
    place();
    claimDb.restoredCounts = { 'smdb_data.guild_ownership': 2, 'smdb_data.meta': 0 };
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.steps.counts).toEqual({ result: 'differ', tables: 2, rows: 2, text: UP_CT, fromFile: true });
    expect(r.error).toContain(`The dump ${FILE} was restored, but ${UP_CT}.`);
    expect(registryA().fleetRestoreError.text).toContain(`Restore of ${FILE} ran, but ${UP_CT}. The bot's login stays blocked`);
    expect(logs.error).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: ${UP_CT}`);
  });

  it('S3 a file whose rows the restore could not count restores without the comparison, as before', async () => {
    pg.countCode = 1;
    pg.countStderr = 'Error response from daemon: container bot-a-postgres is not running';
    place();
    const r = await restore();
    expect(r.success).toBe(true);
    expect(r.steps.counts).toEqual({ result: 'unrecorded', tables: 2, rows: 3, text: null });
    expect(pg.countArgs).toHaveLength(1);
    expect(logs.warn).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: the rows in the moved- dump could not be counted (pg_restore exited with code 1: Error response from daemon: container bot-a-postgres is not running), so the restored tables will not be compared`);
    expect(logs.log).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: the moved- dump has no counts file and the rows in it could not be counted, so the restored 2 tables and 3 rows were not compared`);
  });

  it('S5 a file placed while the database was stopped: the restore starts it, counts the file and compares', async () => {
    pg.sidecar = false;
    pg.live = { a: [] };
    place();
    const r = await restore();
    expect(r.success).toBe(true);
    expect(r.steps.counts).toEqual({ result: 'matched', tables: 2, rows: 3, text: null, fromFile: true });
    expect(pg.countArgs).toEqual([COUNT_ARGS]);
    expect(logs.log).toContain(`[FleetBackup] Restore of ${FILE} on bot-a-postgres: 2 tables and 3 rows match the counts read from the dump file itself`);
  });

  it('S6 a file with a counts file beside it is not counted again', async () => {
    place();
    await fleetBackup.writeCountsFile(path.join(DIR, `${FILE}.json`), uploadedDumpMeta(FILE, AT, CLAIM_COUNTS));
    const r = await restore();
    expect(r.steps.counts).toEqual({ result: 'matched', tables: 2, rows: 3, text: null, fromFile: true });
    expect(pg.countArgs).toHaveLength(0);
  });

  it('S7 the output in small chunks counts the same', async () => {
    pg.scriptChunk = 5;
    place();
    const r = await restore();
    expect(r.steps.counts).toEqual({ result: 'matched', tables: 2, rows: 3, text: null, fromFile: true });
  });

  it('S4 the terminal\'s restore text says where the counts came from', () => {
    const steps = (counts: unknown) => ({ restored: true, preRestoreDump: 'pre.dump', guildsRaised: [], counts, botState: 'maintenance', stopped: [], restarted: [] });
    const tuiText = (c: unknown) => restoreOutcome('old.dump', { ok: true, value: { success: true, steps: steps(c) as any } }).text;
    const up = { result: 'matched', tables: 2, rows: 3, text: null, fromFile: true };
    const own = { result: 'matched', tables: 2, rows: 3, text: null };
    expect(tuiText(up)).toContain(', 2 tables and 3 rows matched the counts read from the dump file itself,');
    expect(tuiText(own)).toContain(", 2 tables and 3 rows matched the dump's counts,");
  });
});
