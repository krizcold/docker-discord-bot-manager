import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm5-l5-g-push-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

const g = vi.hoisted(() => ({ pull: null as string | null, reseedArgs: [] as unknown[][] }));

vi.mock('child_process', async (o) => (await import('./switch-harness')).childProcessMock(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./switch-harness')).dbLoginMock(await o()));
vi.mock('../../src/instance/maintenance', async (o) => (await import('./switch-harness')).maintenanceMock(await o()));
vi.mock('../../src/docker/containerManager', async (o) => (await import('./switch-harness')).containerManagerMock(await o()));
vi.mock('../../src/instance/fleetBackup', async (o) => (await import('./switch-harness')).fleetBackupMock(await o()));
vi.mock('../../src/instance/fleetJoin', async (o) => {
  const m = (await import('./switch-harness')).fleetJoinMock(await o());
  return { ...m, ensureClientImage: async () => g.pull };
});
vi.mock('../../src/instance/fleetReplica', async (o) => {
  const m = (await import('./switch-harness')).fleetReplicaMock(await o()) as Record<string, (...a: unknown[]) => unknown>;
  const inner = m.reseedStalePrimary;
  return { ...m, reseedStalePrimary: (...a: unknown[]) => { g.reseedArgs.push(a); return inner(...a); } };
});
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./switch-harness')).appHookMock(await o()));
vi.mock('../../src/instance/backupCheck', async (o) => (await import('./switch-harness')).backupCheckMock(await o()));
vi.mock('../../src/env/manager', async (o) => (await import('./switch-harness')).envMock(await o()));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./switch-harness')).capsMock(await o()));

import * as fs from 'fs';
import * as path from 'path';
import { encodeMoveCode } from '../../src/config/joinCode';
import { moveOut, moveOutByFile, push, pushMain, receive, stopReceive } from '../../src/instance/fleetMove';
import { SWITCH_TIMING } from '../../src/instance/fleetSwitch';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import * as containerManager from '../../src/docker/containerManager';
import { fake, fakeJoin, freshDb, h, mainFixture, resetHarness, stored, writeRegistry } from './switch-harness';
import { breakRegistry, fault, mendRegistry, reason } from './nm165-registry';
import { WHOLE } from './whole-input';

const NOTHING = '; nothing was changed';
const FILE = 'pre-push-2026-10-28T12-00-00-000Z.dump';
const MOVE_FILE = 'pre-move-2026-10-28T12-00-00-000Z.dump';
const SUM = 'checksum|"public"."t"|0123456789abcdef0123456789abcdef';
const PUSH_ID = '0123456789abcdef01234567';
const codeFor = (host: string, port: number) => encodeMoveCode({ ...fakeJoin({ host, port, machine: 'win.example', db: 'app', app: { user: 'app', password: 'apppw' } }), recv: { user: 'smdb_receive', password: 'recvpw', id: PUSH_ID }, recvMeta: { user: 'smdb_receive_meta', password: 'metapw' } } as any);
const CODE = codeFor('win.example', 5440);
const PUSH_MARK = { mode: 'push', machine: 'win.example', host: 'win.example', port: 5440, generation: 4, file: FILE, phase: 'pushing', at: '2026-10-28T12:00:00.000Z' };
const S_PUSH = `The database was pushed to win.example and checked: 1 tables and 3 rows, with the same counts and checksums on both. win.example is the main now (generation 4); choose Running on its State screen, then press Start on its bot screen if the bot is still stopped. This machine now rebuilds itself as a copy of win.example; a dump of its database from before the push is kept with the backups (${FILE}). Once this machine serves as a copy, choose Running on the State screen to start the bot here.`;
const S_PUSH_START = S_PUSH.replace(' to start the bot here.', ', then press Start on the bot screen if the bot is still stopped.');
const S_FILE = `The backup ${MOVE_FILE} is ready in this bot's backups folder. Copy only the dump to the other machine's backups folder for that bot, rename it there from pre-move-<time>.dump to moved-<time>.dump, and restore it with the bot in Maintenance or Off. This bot stays stopped here, with its database login blocked, until you Cancel the move.`;
const DSN = (db: string) => `postgresql://smdb_receive@win.example:5440/${db}?sslmode=verify-full&sslrootcert=/primary-ca.crt`;
const META_DSN = (db: string) => `postgresql://smdb_receive_meta@win.example:5440/${db}?sslmode=verify-full&sslrootcert=/primary-ca.crt`;
const DIR = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const TWO_LINES = 'ERROR:  first\nlast line';

type Step = 'probe' | 'create' | 'meta' | 'push' | 'counts' | 'sums' | 'cap' | 'commit' | 'last' | 'last-meta';
let answers: Partial<Record<Step, { code: number; stdout: string; stderr: string }>> = {};
const steps: Step[] = [];
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const bad = (stderr: string) => ({ code: 1, stdout: '', stderr });
const withDb = (over: Record<string, unknown>) => mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), ...over } });
const client = (step: Step) => {
  const args = fake.calls.find(c => c.args[0] === 'run' && c.args.includes(`a-fleet-move-${step}`))!.args;
  const i = args.indexOf('postgres:16-alpine');
  return { script: args[i + 2], rest: args.slice(i + 4) };
};

beforeEach(() => {
  resetHarness();
  releaseFleetBackupBusy('a');
  g.pull = null;
  g.reseedArgs.length = 0;
  fake.dbs['a-pg'] = freshDb();
  writeRegistry({ a: mainFixture() });
  steps.length = 0;
  answers = { probe: ok('false\n2|win.example|\n0\n'), push: ok(), counts: ok('count|"public"."t"|3\n'), sums: ok(`${SUM}\n`), commit: ok() };
  fake.run = (args) => {
    const name = args[args.indexOf('--name') + 1];
    const step = name.split('-fleet-move-')[1] as Step;
    steps.push(step);
    h.events.push(`client:${step}`);
    return answers[step] ?? ok();
  };
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, FILE), 'PGDMP');
  fs.writeFileSync(path.join(DIR, `${FILE}.json`), JSON.stringify({ file: FILE, takenAt: 1, family: 'main', kind: 'safety', inRecovery: false, dataAt: null, dbBytes: 1, counts: { '"public"."t"': 3 }, tables: 1, rows: 3 }));
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('pushMain admission', () => {
  it.each([
    ['a file mark naming the same address', { mode: 'file', host: 'win.example', port: 5440, file: 'x.dump', phase: 'done', at: 'x' }],
    ['a push mark for another host', { ...PUSH_MARK, host: 'other.example' }],
    ['a push mark for another port', { ...PUSH_MARK, port: 9999 }],
  ])('%s is not resumed: the move refused, nothing pushed', async (_n, mark) => {
    writeRegistry({ a: withDb({ handover: mark }) });
    expect((await push('a', CODE)).text).toMatch(/^A move of this database is already recorded \(.*\); finish it or Cancel it first; nothing was changed$/);
    expect(steps).toEqual([]);
  });
  it('a main without replication can push', async () => {
    writeRegistry({ a: withDb({ replication: undefined }) });
    expect((await push('a', CODE)).success).toBe(true);
  });
  it('a retiring main names the push in its refusal', async () => {
    writeRegistry({ a: withDb({ retiringAt: '2026-10-28T00:00:00.000Z' }) });
    expect((await push('a', CODE)).text).toBe(`This instance holds no main database, so there is nothing to push${NOTHING}`);
  });
  it.each([
    ['another host on the own port', 'win.example', 5433],
    ['the own host on another port', 'main.example', 5440],
  ])('a code for %s is not refused as the own database', async (_n, host, port) => {
    const r = await push('a', codeFor(host, port));
    expect(r.text).not.toMatch(/own database/);
    expect(steps[0]).toBe('probe');
  });
  it('Push without a confirm asks when the bot stopped without confirming its save', async () => {
    h.proof = { ok: true, state: 'maintenance', enforcement: 'database', botConfirmed: true, held: { state: 'stopped' } };
    const r = await push('a', CODE);
    expect(r.needsConfirm).toBe(true);
    expect(steps).toEqual([]);
  });
});

describe('pushLocked reads before the dump', () => {
  it('the client image pull fails: its text and nothing changed', async () => {
    g.pull = 'The client image postgres:16-alpine could not be pulled (x)';
    expect((await push('a', CODE)).text).toBe(`The client image postgres:16-alpine could not be pulled (x)${NOTHING}`);
    expect(steps).toEqual([]);
  });
  it('the identity read times out: its error is named', async () => {
    const was = SWITCH_TIMING.readMs;
    SWITCH_TIMING.readMs = 50;
    fake.dbs['a-pg'].beforeAnswer = (sql) => (sql.includes('pg_control_system') ? new Promise<void>(() => undefined) : undefined);
    try {
      expect((await push('a', CODE)).text).toBe(`The manager could not read this database's identity (no answer within 0 seconds)${NOTHING}`);
    } finally {
      SWITCH_TIMING.readMs = was;
    }
    expect(steps).toEqual([]);
  });
  it('the probe fails without a login error: the last stderr line is the reason', async () => {
    answers.probe = { code: 3, stdout: '', stderr: TWO_LINES };
    expect((await push('a', CODE)).text).toBe(`win.example:5440 did not answer the move code's login (last line)${NOTHING}`);
    expect(steps).toEqual(['probe']);
  });
  it.each([
    ['a leading blank line', '\nfalse\n2|win.example|\n0\n'],
    ['CRLF line ends', 'false\r\n2|win.example|\r\n0\r\n'],
    ['no received count line', 'false\n2|win.example|\n'],
  ])('the probe answer with %s is read as not received: the push runs', async (_n, stdout) => {
    answers.probe = ok(stdout);
    const r = await push('a', CODE);
    expect(r.text).toBe(S_PUSH);
    expect(steps).toEqual(['probe', 'create', 'meta', 'push', 'counts', 'sums', 'cap', 'commit', 'last', 'last-meta']);
  });
  it('a CRLF recovery answer is still read as in recovery', async () => {
    answers.probe = ok('true\r\n2|win.example|\r\n0\r\n');
    expect((await push('a', CODE)).text).toBe(`The database at win.example:5440 follows another database, so it cannot receive a main${NOTHING}`);
    expect(steps).toEqual(['probe']);
  });
  it('the new generation is one above this side when this side is the higher', async () => {
    fake.dbs['a-pg'].generation = { generation: 7, machine: 'main.example', since: null };
    answers.probe = ok('false\n6|win.example|2026-11-01T00:00:00Z\n0\n');
    expect((await push('a', CODE)).text).toContain('win.example is the main now (generation 8);');
  });
  it('the generation read fails: its error is named', async () => {
    fake.dbs['a-pg'].fail['gen-read'] = 'ERROR:  boom';
    expect((await push('a', CODE)).text).toBe(`The manager could not read this database's generation (ERROR:  boom)${NOTHING}`);
  });
  it('the dump fails without a reason', async () => {
    h.dump = { success: false };
    expect((await push('a', CODE)).text).toBe('The dump of this database failed (no reason given), so nothing was pushed');
  });
});

describe('pushLocked clients', () => {
  it('every client runs its own script with its own arguments', async () => {
    expect((await push('a', CODE)).success).toBe(true);
    const probe = client('probe');
    expect(probe.script).toBe('psql -X "$1" -v ON_ERROR_STOP=1 -Atc "SELECT pg_is_in_recovery()::text" || exit 2; '
      + 'psql -X "$2" -v ON_ERROR_STOP=1 -Atc "$3" 2>/tmp/g.err || { if grep -q "does not exist" /tmp/g.err; then echo "0||"; else cat /tmp/g.err >&2; exit 3; fi; }; '
      + 'psql -X "$2" -v ON_ERROR_STOP=1 -Atc "$4" 2>/tmp/r.err || { if grep -q "does not exist" /tmp/r.err; then echo "0"; else cat /tmp/r.err >&2; exit 4; fi; }');
    // NM20 R3.6: the probe, the drop and create, the meta rows and the raise run as smdb_receive_meta; the pg_restore
    // (S2's list), counts, checksums and the cap as smdb_receive.
    expect(probe.rest.slice(0, 2)).toEqual([META_DSN('postgres'), META_DSN('app')]);
    expect(probe.rest).toHaveLength(4);
    const created = client('create');
    expect(created.script).toBe(`psql -X "$1" -v ON_ERROR_STOP=1 -c 'DROP DATABASE IF EXISTS "app" WITH (FORCE)' -c 'CREATE DATABASE "app" OWNER "app"' -c 'GRANT CONNECT, CREATE ON DATABASE "app" TO dbm_meta' -c 'GRANT CONNECT ON DATABASE "app" TO dbm_work'`);
    expect(created.rest).toEqual([META_DSN('postgres')]);
    const meta = client('meta');
    expect(meta.script).toBe('psql -X "$1" -v ON_ERROR_STOP=1 -q');
    expect(meta.rest).toEqual([META_DSN('app')]);
    const pushed = client('push');
    expect(pushed.script).toBe(WHOLE[2]);
    expect(pushed.rest).toEqual(['sh', '-c', 'pg_restore -d "$1" --role="$2" --no-owner --no-privileges --single-transaction --exit-on-error -L /tmp/smdb-restore.list', 'sh', DSN('app'), 'app']);
    for (const step of ['counts', 'sums'] as const) {
      const c = client(step);
      expect(c.script).toBe('psql -X "$1" -v ON_ERROR_STOP=1 -Atc "$2"');
      expect(c.rest).toHaveLength(2);
      expect(c.rest[0]).toBe(DSN('app'));
    }
    expect(client('counts').rest[1]).toMatch(/count/);
    expect(client('sums').rest[1]).toMatch(/checksum/);
    const cap = client('cap');
    expect(cap.script).toBe('psql -X "$1" -v ON_ERROR_STOP=1 -tAq -c "$2"');
    expect(cap.rest[0]).toBe(DSN('app'));
    const commit = client('commit');
    expect(commit.script).toBe('psql -X "$1" -v ON_ERROR_STOP=1 -tAq');
    expect(commit.rest).toEqual([META_DSN('app')]);
  });
  it('the push fails with two stderr lines: the ERROR line is named, and the mark keeps it as lastError', async () => {
    answers.push = bad(TWO_LINES);
    const text = "The push to win.example failed (ERROR:  first). The bot's data in this machine's database is unchanged; win.example's database is incomplete, and its bot stays Off. To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main. Otherwise press Cancel the move here, then Stop receiving on win.example, before you choose Running here.";
    expect((await push('a', CODE)).text).toBe(text);
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing', lastError: text });
  });
  it('the dump meta file is gone: the counts could not be read', async () => {
    fs.rmSync(path.join(DIR, `${FILE}.json`));
    expect((await push('a', CODE)).text).toMatch(/^The pushed copy on win\.example does not match this database \(the counts could not be read \(ENOENT.+\)\), so win\.example was not made the main\. To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main\. Otherwise press Cancel the move here, then Stop receiving on win\.example, before you choose Running here\.$/);
    expect(steps).toEqual(['probe', 'create', 'meta', 'push']);
  });
  it('the counts read fails: its ERROR line is named', async () => {
    answers.counts = bad(TWO_LINES);
    expect((await push('a', CODE)).text).toBe('The pushed copy on win.example does not match this database (the counts could not be read (ERROR:  first)), so win.example was not made the main. To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main. Otherwise press Cancel the move here, then Stop receiving on win.example, before you choose Running here.');
  });
  it('the counts answer cannot be parsed', async () => {
    answers.counts = ok('count|"public"."t"|many\n');
    expect((await push('a', CODE)).text).toBe('The pushed copy on win.example does not match this database (the counts could not be read (a table count read back as count|"public"."t"|many)), so win.example was not made the main. To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main. Otherwise press Cancel the move here, then Stop receiving on win.example, before you choose Running here.');
    expect(steps).not.toContain('sums');
  });
  it('the checksum read there fails: its ERROR line is named', async () => {
    answers.sums = bad(TWO_LINES);
    expect((await push('a', CODE)).text).toBe('The pushed copy on win.example does not match this database (the checksums could not be read (ERROR:  first)), so win.example was not made the main. To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main. Otherwise press Cancel the move here, then Stop receiving on win.example, before you choose Running here.');
  });
  it('the commit fails with two stderr lines: the ERROR line is named', async () => {
    answers.commit = bad(TWO_LINES);
    expect((await push('a', CODE)).text).toBe('The data reached win.example and matched, but win.example could not be made the main (ERROR:  first). To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main. Otherwise press Cancel the move here, then Stop receiving on win.example, before you choose Running here.');
  });
});

describe('pushMain admit and the done step', () => {
  it('a new push calls admit once', async () => {
    const admit = vi.fn();
    expect((await pushMain('a', CODE, false, admit)).success).toBe(true);
    expect(admit).toHaveBeenCalledTimes(1);
  });
  it('an already received push calls admit once', async () => {
    writeRegistry({ a: withDb({ handover: PUSH_MARK }) });
    answers.probe = ok('false\n4|win.example|\n1\n');
    const admit = vi.fn();
    expect((await pushMain('a', CODE, false, admit)).success).toBe(true);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['probe']);
  });
  it('an already received push whose meta file is gone says every table', async () => {
    writeRegistry({ a: withDb({ handover: PUSH_MARK }) });
    answers.probe = ok('false\n4|win.example|\n1\n');
    fs.rmSync(path.join(DIR, `${FILE}.json`));
    expect((await push('a', CODE)).text).toContain('The database was pushed to win.example and checked: every table, with the same counts and checksums on both.');
  });
  it('the app not running: no stop', async () => {
    h.app = false;
    expect((await push('a', CODE)).text).toBe(S_PUSH_START);
    expect(h.events).not.toContain('stop-bot:push');
  });
  it('the stop answers that the bot is not running: no stop failure, and the rejoin runs', async () => {
    h.stop = { success: false, error: 'Bot is not running' };
    expect((await push('a', CODE)).text).toBe(S_PUSH);
    expect(h.events).toContain('reseed');
  });
  it('the rejoin is started without a confirm, and the log names the push', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect((await push('a', CODE)).success).toBe(true);
      expect(log.mock.calls.map(c => c[0])).toContain('[Switch] A: pushed the main to win.example (generation 4)');
    } finally {
      log.mockRestore();
    }
    expect(g.reseedArgs).toHaveLength(1);
    expect(g.reseedArgs[0][4]).toBe(false);
  });
});

describe('moveOut', () => {
  it('an unknown bot', async () => {
    expect(await moveOut('zz', false)).toEqual({ success: false, text: 'Bot not found', status: 404 });
  });
  it('a main without replication can move out', async () => {
    writeRegistry({ a: withDb({ replication: undefined }) });
    expect(await moveOut('a', false)).toMatchObject({ success: true, text: S_FILE });
  });
  it('a retiring main names the move in its refusal', async () => {
    writeRegistry({ a: withDb({ retiringAt: '2026-10-28T00:00:00.000Z' }) });
    expect((await moveOut('a', false)).text).toBe(`This instance holds no main database, so there is nothing to move${NOTHING}`);
  });
  it('a failed dump names no reason given and frees the slot for the next try', async () => {
    h.dump = { success: false };
    expect((await moveOut('a', false)).text).toBe('The dump failed (no reason given), so nothing was changed');
    expect((await moveOut('a', false)).text).toBe('The dump failed (no reason given), so nothing was changed');
  });
  it('the app not running: no stop', async () => {
    h.app = false;
    expect((await moveOut('a', false)).text).toBe(S_FILE);
    expect(h.events).not.toContain('stop-bot:move-out');
  });
  it('the stop answers that the bot is not running: no stop failure', async () => {
    h.stop = { success: false, error: 'Bot is not running' };
    expect((await moveOut('a', false)).text).toBe(S_FILE);
  });
});

describe('the lane wrappers', () => {
  it('each runs under its own operation name', async () => {
    const spy = vi.spyOn(containerManager, 'withExternalBotOp').mockImplementation((async () => ({ success: false, text: 'held' })) as any);
    try {
      await receive('a');
      await stopReceive('a');
      await push('a', CODE);
      await moveOutByFile('a');
      expect(spy.mock.calls.map(c => [c[0], c[1]])).toEqual([['a', 'receive'], ['a', 'receive'], ['a', 'push'], ['a', 'move-out']]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('NM165 a push whose instances.json stops reading', () => {
  const breakAt = (step: Step) => {
    const run = fake.run!;
    fake.run = (args, ...rest) => { const r = run(args, ...rest); if (steps[steps.length - 1] === step) breakRegistry(); return r; };
  };
  afterEach(() => mendRegistry());

  it('a step that fails: the push\'s own failure is answered, not a TypeError', async () => {
    answers.meta = bad('ERROR:  disk full');
    breakAt('meta');
    const r = await push('a', CODE);
    expect(r.success).toBe(false);
    expect(r.text).toMatch(/^The push to win\.example failed \(ERROR: +disk full\)\. The bot's data in this machine's database is unchanged;/);
    mendRegistry();
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing' });
  });

  it('after the push finished, with the bot running: the bot that was not stopped is told', async () => {
    breakAt('last');
    const r = await push('a', CODE);
    expect(r.success).toBe(true);
    expect(r.text).toContain(` The bot here did not stop (the manager could not record that it stops the bot: ${reason()}); stop it, then press Rejoin as a copy.`);
    expect(g.reseedArgs).toEqual([]);
  });

  it('after the push finished, with the bot stopped: the rebuild that did not start is told', async () => {
    h.app = false;
    breakAt('last');
    const r = await push('a', CODE);
    expect(r.success).toBe(true);
    expect(r.text).toContain(' win.example is the main now (generation 4);');
    expect(r.text.endsWith(` Rejoining as a copy did not start: ${fault()} Once the file reads again, press Rejoin as a copy.`)).toBe(true);
    expect(g.reseedArgs).toEqual([]);
  });
});
