// NM68: the main's record of when each machine login last read the database list. The SQL texts, the parse, the
// words, the dump readers and counts compares that pass the record over, and the tick's ensure. The real Postgres
// rows are nm68-pg's.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm68-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});
vi.mock('child_process', async (importOriginal) => (await import('./nm22-lane-fake')).laneChildProcess(await importOriginal<typeof import('child_process')>()));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import {
  ADDRESS_DDL_SQL, agoText, LIST_READ_OF_SQL, LIST_READS_DDL_SQL, LIST_READS_ENSURE_SQL, LIST_READS_READ_SQL, parseListReads, parseMetaRows, readWho,
} from '../../src/instance/switchSql';
import { countsToCompare, metaTransactionSql, unrecordedCounts, withoutSaveOrder } from '../../src/instance/fleetBackup';
import { compareCounts } from '../../src/instance/backupFiles';
import { parseAddressRows } from '../../src/instance/fleetJoin';
import { parseLogins } from '../../src/instance/fleetReplication';
import { ensureListReads } from '../../src/instance/fleetSwitch';
import { readAgo } from '../../src/cli/tui/dbtext';
import { lane, resetLane } from './nm22-lane-fake';

afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

const A = 'smdb_copy_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'smdb_copy_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OWN = 'smdb_copy_0f1e2d3c4b5a49688776655443322110';
const READ_A = { login: A, machine: 'y.example.net', bot: 'SMDB Test', readAt: '2026-12-12T20:00:00Z', agoSeconds: 300 };
const answer = (over: Record<string, unknown> = {}) => JSON.stringify({ since: '2026-12-01T00:00:00Z', sinceSeconds: 1000000, reads: [READ_A], ...over });

describe('NM68 the record in smdb_manager', () => {
  it('rides in ADDRESS_DDL_SQL, so Enable, a push and a restore make it', () => {
    expect(ADDRESS_DDL_SQL.endsWith(LIST_READS_DDL_SQL)).toBe(true);
    expect(metaTransactionSql('')).toContain(LIST_READS_DDL_SQL);
  });

  it('note_list_read is SECURITY DEFINER with a fixed search_path, EXECUTE for smdb_copies only, and takes the login from session_user', () => {
    expect(LIST_READS_DDL_SQL).toContain('CREATE OR REPLACE FUNCTION smdb_manager.note_list_read(p_machine text, p_bot text) RETURNS void\nLANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$');
    expect(LIST_READS_DDL_SQL).toContain('DECLARE v_login text := session_user;');
    expect(LIST_READS_DDL_SQL).toContain("pg_catalog.pg_has_role(v_login, 'smdb_copies', 'MEMBER')");
    expect(LIST_READS_DDL_SQL).toContain('REVOKE ALL ON FUNCTION smdb_manager.note_list_read(text, text) FROM PUBLIC;');
    expect(LIST_READS_DDL_SQL.match(/GRANT [^;]*;/g)).toEqual([
      'GRANT SELECT ON smdb_manager.list_reads, smdb_manager.list_reads_since TO dbm_work;',
      'GRANT EXECUTE ON FUNCTION smdb_manager.note_list_read(text, text) TO smdb_copies;',
    ]);
    expect(LIST_READS_DDL_SQL).toContain('VALUES (v_login, p_machine, p_bot, pg_catalog.now())');
  });

  it('every path that makes the two tables grants dbm_work SELECT on them, as the other smdb_manager tables are granted, so the dump\'s snapshot and counts read them', () => {
    const grant = 'GRANT SELECT ON smdb_manager.list_reads, smdb_manager.list_reads_since TO dbm_work;';
    const made = (sql: string) => sql.indexOf('CREATE TABLE IF NOT EXISTS smdb_manager.list_reads_since');
    for (const sql of [ADDRESS_DDL_SQL, metaTransactionSql(''), LIST_READS_ENSURE_SQL]) {
      expect(made(sql)).toBeGreaterThanOrEqual(0);
      expect(sql.indexOf(grant)).toBeGreaterThan(made(sql));
    }
  });

  it('the ensure reads all three objects and recovery before it writes, and writes in one transaction only when one is missing', () => {
    const check = LIST_READS_ENSURE_SQL.slice(0, LIST_READS_ENSURE_SQL.indexOf('\\gset'));
    expect(check).toContain('NOT pg_catalog.pg_is_in_recovery()');
    expect(check).toContain("pg_catalog.to_regclass('smdb_manager.list_reads') IS NULL");
    expect(check).toContain("pg_catalog.to_regclass('smdb_manager.list_reads_since') IS NULL");
    expect(check).toContain("pg_catalog.to_regprocedure('smdb_manager.note_list_read(text, text)') IS NULL");
    expect(LIST_READS_ENSURE_SQL).toContain(`\\if :smdb_reads_missing\nBEGIN;\n`);
    expect(LIST_READS_ENSURE_SQL.endsWith(`${LIST_READS_DDL_SQL}COMMIT;\n\\endif\n`)).toBe(true);
  });

  it('the read of one login names it after the pattern check; another name throws', () => {
    expect(LIST_READ_OF_SQL(A)).toContain(`FROM smdb_manager.list_reads WHERE login = '${A}'`);
    expect(LIST_READS_READ_SQL).not.toContain('WHERE login');
    expect(() => LIST_READ_OF_SQL("smdb_copy_x' OR true --")).toThrow('is not a machine login name');
  });
});

describe('NM68 parseListReads', () => {
  it('reads the start of the record and each read', () => {
    expect(parseListReads(`${answer()}\n`)).toEqual({ since: '2026-12-01T00:00:00Z', sinceSeconds: 1000000, reads: [READ_A] });
    expect(parseListReads(answer({ reads: [] }))).toEqual({ since: '2026-12-01T00:00:00Z', sinceSeconds: 1000000, reads: [] });
  });

  it.each([
    ['no answer', ''],
    ['text that is not JSON', 'ERROR'],
    ['no since', answer({ since: null })],
    ['a since that is not a UTC time', answer({ since: '2026-12-01 00:00' })],
    ['a negative since age', answer({ sinceSeconds: -1 })],
    ['a list that is not a list', answer({ reads: {} })],
    ['a login off the pattern', answer({ reads: [{ ...READ_A, login: 'smdb_join' }] })],
    ['a bot that is not text', answer({ reads: [{ ...READ_A, bot: 7 }] })],
    ['a fractional age', answer({ reads: [{ ...READ_A, agoSeconds: 1.5 }] })],
    ['a read time that is not a UTC time', answer({ reads: [{ ...READ_A, readAt: 'yesterday' }] })],
  ])('refuses %s', (_n, text) => {
    expect(parseListReads(text)).toBeUndefined();
  });
});

describe('NM68 the words', () => {
  it.each([
    [0, 'less than a minute ago'], [59, 'less than a minute ago'], [60, '1 minute ago'], [119, '1 minute ago'], [120, '2 minutes ago'],
    [7199, '119 minutes ago'], [7200, '2 hours ago'], [172799, '47 hours ago'], [172800, '2 days ago'], [3 * 86400 + 5, '3 days ago'],
  ])('%i seconds: %s, the same in the terminal', (seconds, text) => {
    expect(agoText(seconds)).toBe(text);
    expect(readAgo(seconds)).toBe(text);
  });

  it('names the bot alone when the machine name is the bot name', () => {
    expect(readWho({ machine: 'SMDB Test', bot: 'SMDB Test' })).toBe('SMDB Test');
    expect(readWho({ machine: 'y.example.net', bot: 'SMDB Test' })).toBe('SMDB Test on y.example.net');
  });
});

describe('NM68 parseLogins', () => {
  const logins = JSON.stringify([OWN, A, B].map(login => ({ login, member: true, canLogin: true, slot: null, active: null, walStatus: null, client: null })));
  it('sets each login\'s read, null without a row, and null for the own login even with a row', () => {
    const own = { ...READ_A, login: OWN };
    const parsed = parseLogins(logins, OWN, () => null, [READ_A, own])!;
    expect(parsed.map(l => [l.login, l.read])).toEqual([
      [OWN, null],
      [A, { machine: 'y.example.net', bot: 'SMDB Test', at: '2026-12-12T20:00:00Z', agoSeconds: 300 }],
      [B, null],
    ]);
  });
});

const check = (row: unknown) => parseAddressRows(JSON.stringify([row]))[0] ?? null;
const TS = '2026-12-12 20:05:00.5+00';
const entry = (t: string, cols: string, rows: string[]) => `--\n-- Data for Name: ${t}; Type: TABLE DATA; Schema: smdb_manager; Owner: dbm_meta\n--\n\nCOPY smdb_manager.${t} (${cols}) FROM stdin;\n${rows.map(r => `${r}\n`).join('')}\\.\n\n\n`;
const dump = (...entries: string[]) => `--\n-- PostgreSQL database dump\n--\n\n${entries.join('')}--\n-- PostgreSQL database dump complete\n--\n\n`;
const FOUR = [
  entry('copies', 'slot, machine, client, seen_at', [`fleet_standby_a\tcopy.example\t172.18.0.5\t${TS}`]),
  entry('generation', 'one_row, machine, generation, since', [`t\tmain.example\t3\t${TS}`]),
  entry('handover', 'one_row, slot, machine, generation, at', []),
  entry('received', 'push_id, from_system_id, from_machine, generation, at', []),
];
const READS = entry('list_reads', 'login, machine, bot, read_at', [`${A}\ty.example.net\tSMDB Test\t${TS}`, `${B}\tSMDB Test\tSMDB Test\t${TS}`]);
const SINCE = entry('list_reads_since', 'one_row, since', [`t\t${TS}`]);

describe('NM68 the dump readers pass the record over', () => {
  it('a dump with both blocks reads as without them, and its script holds neither table', () => {
    const plain = parseMetaRows(dump(...FOUR), check);
    expect(plain.ok).toBe(true);
    const r = parseMetaRows(dump(FOUR[0], FOUR[1], READS, SINCE, FOUR[2], FOUR[3]), check);
    expect(r).toEqual(plain);
    expect(r.ok && r.script).not.toMatch(/list_reads/);
  });

  it('a dump that ends inside the list_reads block refuses', () => {
    expect(parseMetaRows(`${dump(...FOUR)}COPY smdb_manager.list_reads (login, machine, bot, read_at) FROM stdin;\n${A}\tm\tb\t${TS}\n`, check))
      .toEqual({ ok: false, problem: 'the dump ends inside the rows of smdb_manager.list_reads' });
  });

  it('a second list_reads_since block refuses', () => {
    const r = parseMetaRows(dump(SINCE, SINCE, ...FOUR), check);
    expect(r.ok).toBe(false);
    expect((r as { problem: string }).problem).toMatch(/^line \d+: smdb_manager\.list_reads_since has a second block of rows$/);
  });
});

describe("NM68 the restore's and the push's counts compares leave the record out", () => {
  const RECORDED = { '"public"."t"': 3, 'smdb_manager.generation': 1, 'smdb_manager.list_reads': 4, 'smdb_manager.list_reads_since': 1 };
  it('the counts file holds both tables, and the restored database holds them empty: the counts match', () => {
    const c = countsToCompare(RECORDED, { '"public"."t"': 3, 'smdb_manager.generation': 1, 'smdb_manager.list_reads': 0, 'smdb_manager.list_reads_since': 1 }, 0);
    expect(c).toEqual({ recorded: { '"public"."t"': 3, 'smdb_manager.generation': 1 }, restored: { '"public"."t"': 3, 'smdb_manager.generation': 1 } });
    expect(compareCounts(c.recorded, c.restored).ok).toBe(true);
  });
  it('a dump without a counts file: the restored totals leave both tables out', () => {
    expect(unrecordedCounts({ '"public"."t"': 3, 'smdb_manager.list_reads': 0, 'smdb_manager.list_reads_since': 1 }, '')).toEqual({ '"public"."t"': 3 });
  });
  it('withoutSaveOrder, which the push compare goes through, drops both', () => {
    expect(withoutSaveOrder(RECORDED)).toEqual({ '"public"."t"': 3, 'smdb_manager.generation': 1 });
  });
});

describe("NM68 the main's tick makes the record", () => {
  const inst = { id: 'm1', displayName: 'M' } as any;
  const t = { container: 'm-fleet-postgres', user: 'smdb' };
  beforeEach(() => resetLane());

  it('sends the ensure as dbm_meta on stdin and logs nothing when it runs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ensureListReads(inst, t, 'smdb');
    expect(lane.calls).toHaveLength(1);
    expect(lane.calls[0].stdin).toBe(LIST_READS_ENSURE_SQL);
    expect(lane.calls[0].args).toContain('-i m-fleet-postgres psql -X -U dbm_meta -d smdb');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('logs a failure once per distinct text, and again after a success', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const inst2 = { id: 'm2', displayName: 'M2' } as any;
    lane.rules.push({ match: 'smdb_reads_missing', code: 3, err: 'psql:<stdin>:9: ERROR:  permission denied for schema smdb_manager\n' });
    await ensureListReads(inst2, t, 'smdb');
    await ensureListReads(inst2, t, 'smdb');
    expect(warn.mock.calls.map(c => c[0])).toEqual([
      '[Switch] M2: the record of when machines read the database list could not be set up (psql:<stdin>:9: ERROR:  permission denied for schema smdb_manager); the manager tries again every 5 minutes',
    ]);
    lane.rules = [];
    await ensureListReads(inst2, t, 'smdb');
    lane.rules.push({ match: 'smdb_reads_missing', code: 3, err: 'psql:<stdin>:9: ERROR:  permission denied for schema smdb_manager\n' });
    await ensureListReads(inst2, t, 'smdb');
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
