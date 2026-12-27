/**
 * The backup schedule's pure parts: the dump file names, when a dump or a test restore is due, which dumps the trim
 * deletes, the table counts taken with each dump and their comparison, and the alert step. The scheduler
 * (fleetBackup) and the test restore (backupCheck) read the folder and the registry and pass the facts in.
 */
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { isErrorLine, opensStatement } from '../docker/childOutput';
import { BackupFamily, FleetBackupAlert, FleetBackupTestRecord } from '../types';

export type { BackupFamily };
export type DumpKind = 'hourly' | 'daily' | 'safety' | 'other';
export type ScheduledKind = 'hourly' | 'daily';

export interface ParsedDump { file: string; family: BackupFamily; kind: DumpKind; stamp: number | null }

/**
 * The counts file written beside every dump as <dump>.json. readFromFile marks counts read from a moved- dump itself
 * by its restore: takenAt is the time of that read, and inRecovery, dataAt and dbBytes were not measured (false, null, 0).
 */
export interface DumpMeta {
  file: string;
  takenAt: number;
  family: BackupFamily;
  kind: DumpKind;
  inRecovery: boolean;
  dataAt: number | null;
  dbBytes: number;
  tables: number;
  rows: number;
  counts: Record<string, number>;
  readFromFile?: true;
  /** Taken while the database waited for a push or held one that did not finish. */
  unfinishedPush?: true;
  /** Of a schema dump: the server's start time in microseconds and the oid of the dumped database, as `<start>|<oid>`. */
  database?: string;
}

const HOUR_MS = 3_600_000;
export const HOURLY_KEEP_MS = 48 * HOUR_MS;
export const DAILY_KEEP_MS = 30 * 24 * HOUR_MS;
export const ALERT_AFTER_MS = 3 * HOUR_MS;
/** A stamp further ahead of the clock than this means the clock stepped back. */
export const CLOCK_SLACK_MS = 5 * 60_000;
export const DM_RETRY_MS = HOUR_MS;

export const COPY_FILE_PREFIX = 'copy-';

export function backupDir(botId: string): string {
  return path.join(process.env.DATA_DIR || '/data/data', 'backups', botId, 'fleet-postgres');
}

export function stampOf(at: number): string {
  return new Date(at).toISOString().replace(/[:.]/g, '-');
}

export function dumpFileName(family: BackupFamily, kind: ScheduledKind, at: number): string {
  return `${family === 'copy' ? COPY_FILE_PREFIX : ''}${kind}-${stampOf(at)}.dump`;
}

const SCHEDULED_RE = /^(copy-)?(hourly|daily)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.dump$/;

export function parseDumpName(file: string): ParsedDump {
  const m = SCHEDULED_RE.exec(file);
  if (m) {
    const stamp = Date.parse(`${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`);
    if (Number.isFinite(stamp) && stampOf(stamp) === `${m[3]}T${m[4]}-${m[5]}-${m[6]}-${m[7]}Z`) {
      return { file, family: m[1] ? 'copy' : 'main', kind: m[2] as ScheduledKind, stamp };
    }
  }
  if (file.startsWith('pre-')) return { file, family: 'main', kind: 'safety', stamp: null };
  return { file, family: file.startsWith(COPY_FILE_PREFIX) ? 'copy' : 'main', kind: 'other', stamp: null };
}

/** The start of the name of a dump made before a bot changes its database from one schema version to another. */
export const schemaDumpPrefix = (from: number, to: number): string => `pre-schema-${from}-to-${to}-`;
const SCHEMA_DUMP_RE = /^(pre-schema-\d+-to-\d+-)\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.dump$/;

/** The schema dumps in a folder listing, oldest first; only those of one change when its prefix is given. */
export function schemaDumps(files: string[], prefix?: string): string[] {
  return files.filter(f => {
    const own = SCHEMA_DUMP_RE.exec(f)?.[1];
    return own !== undefined && (prefix === undefined || own === prefix);
  }).sort();
}

/**
 * The dumps of one change to delete once `written` is complete: all but the newest two before it and the protected names.
 * Nothing when one is dated after `written`: the clock was set back, so the names no longer tell which is newer.
 */
export function schemaTrimVictims(files: string[], prefix: string, written: string, protect: Array<string | null | undefined>): string[] {
  const dumps = schemaDumps(files, prefix);
  return dumps.at(-1) === written ? dumps.filter(f => f !== written && !protect.includes(f)).slice(0, -2) : [];
}

/** The family's hourly and daily dumps in a folder listing. */
function scheduled(files: string[], family: BackupFamily): ParsedDump[] {
  return files.map(parseDumpName).filter(p => p.family === family && (p.kind === 'hourly' || p.kind === 'daily') && p.stamp !== null);
}

/** The start of the local hour holding now. */
export function hourSlot(now: number): number {
  const d = new Date(now);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

/** Today at hour:00 local time, or yesterday's when today's is still ahead. */
export function dailyBoundary(now: number, hour: number): number {
  const d = new Date(now);
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() <= now) return d.getTime();
  d.setDate(d.getDate() - 1);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

/** Which dump of the family is due now; null when none, or when this hour slot was already attempted. */
export function dumpDue(files: string[], family: BackupFamily, now: number, hour: number, attemptedSlot?: number): ScheduledKind | null {
  const slot = hourSlot(now);
  if (attemptedSlot === slot) return null;
  const valid = scheduled(files, family).filter(p => p.stamp! <= now + CLOCK_SLACK_MS);
  const boundary = dailyBoundary(now, hour);
  if (!valid.some(p => p.kind === 'daily' && p.stamp! >= boundary)) return 'daily';
  if (!valid.some(p => p.stamp! >= slot)) return 'hourly';
  return null;
}

/** The newest hourly or daily dump of the family, by its stamp; null when none. */
export function newestScheduled(files: string[], family: BackupFamily): ParsedDump | null {
  return scheduled(files, family).reduce<ParsedDump | null>((a, p) => (!a || p.stamp! > a.stamp! ? p : a), null);
}

/**
 * The family's dumps past their keep, oldest kept rules applied: never the family's newest, never a protected name
 * (the last tested good dump, the dump just written, the dump a failed restore names), never a safety or other file.
 * Nothing when a stamp of the family is ahead of the clock.
 */
export function trimVictims(files: string[], family: BackupFamily, now: number, protect: Array<string | null | undefined>): { victims: string[]; clockAhead: boolean } {
  const mine = scheduled(files, family);
  if (mine.some(p => p.stamp! > now + CLOCK_SLACK_MS)) return { victims: [], clockAhead: true };
  const newest = newestScheduled(files, family)?.file;
  const kept = new Set(protect.filter((f): f is string => typeof f === 'string'));
  const victims = mine.filter(p => p.file !== newest && !kept.has(p.file) && pastKeep(p, now)).map(p => p.file).sort();
  return { victims, clockAhead: false };
}

function pastKeep(p: ParsedDump, now: number): boolean {
  return now - p.stamp! > (p.kind === 'hourly' ? HOURLY_KEEP_MS : DAILY_KEEP_MS);
}

/**
 * The dumps past their keep of a family this machine does not back up now. Kept: the newest hourly or daily dump of the
 * whole folder (either family), the family's last tested good dump while the family backed up here has none in the
 * folder (heldLastGood null or not among files), the protected names, and every safety or other file. Nothing when any stamp in the folder is
 * ahead of the clock.
 */
export function strayTrimVictims(files: string[], family: BackupFamily, now: number, lastGood: string | null | undefined, heldLastGood: string | null | undefined, protect: Array<string | null | undefined>): { victims: string[]; clockAhead: boolean } {
  const all = [...scheduled(files, 'main'), ...scheduled(files, 'copy')];
  if (all.some(p => p.stamp! > now + CLOCK_SLACK_MS)) return { victims: [], clockAhead: true };
  const newest = all.reduce<ParsedDump | null>((a, p) => (!a || p.stamp! > a.stamp! ? p : a), null)?.file;
  const heldHasGood = !!heldLastGood && files.includes(heldLastGood);
  const kept = new Set([...protect, heldHasGood ? null : lastGood].filter((f): f is string => typeof f === 'string'));
  const victims = all.filter(p => p.family === family && p.file !== newest && !kept.has(p.file) && pastKeep(p, now)).map(p => p.file).sort();
  return { victims, clockAhead: false };
}

export function testDue(last: FleetBackupTestRecord | undefined, now: number, hour: number): boolean {
  if (!last) return true;
  if (last.result === 'interrupted') return true;
  return last.startedAt < dailyBoundary(now, hour);
}

/** format('%I.%I') with \ as \\, a line feed as \n and a carriage return as \r, so each name stays on one psql line. */
const ESCAPED_NAME_SQL = "replace(replace(replace(format('%I.%I', n.nspname, c.relname), E'\\\\', E'\\\\\\\\'), E'\\n', E'\\\\n'), E'\\r', E'\\\\r')";

/** The format('%I.%I') text back from ESCAPED_NAME_SQL's form; null when an escape is not one it writes. */
function unescapeName(text: string): string | null {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = text[++i];
    if (next === '\\') out += '\\';
    else if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else return null;
  }
  return out;
}

/** One `count|"schema"."table"|<n>` line per permanent table (the name escaped as ESCAPED_NAME_SQL writes it), ordered by name; extension members and unlogged tables are left out. */
export const COUNTS_SQL = "SELECT 'count|' || " + ESCAPED_NAME_SQL + " || '|' || "
  + "(xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text "
  + 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
  + "WHERE c.relkind = 'r' AND c.relpersistence = 'p' AND n.nspname NOT IN ('pg_catalog', 'information_schema') "
  + "AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' "
  + "AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') "
  + 'ORDER BY n.nspname, c.relname';

/**
 * One `checksum|"schema"."table"|<md5>` line per table of COUNTS_SQL's selection, the name escaped the same way: the md5
 * of every row's text form, sorted, so row order and physical layout do not change it.
 */
export const CHECKSUM_SQL = "SELECT 'checksum|' || " + ESCAPED_NAME_SQL + " || '|' || "
  + "(xpath('/row/h/text()', query_to_xml(format('SELECT md5(coalesce(string_agg(md5(t::text), '''' ORDER BY md5(t::text)), '''')) AS h FROM %I.%I t', n.nspname, c.relname), false, true, '')))[1]::text "
  + 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
  + "WHERE c.relkind = 'r' AND c.relpersistence = 'p' AND n.nspname NOT IN ('pg_catalog', 'information_schema') "
  + "AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%' "
  + "AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') "
  + 'ORDER BY n.nspname, c.relname';

/** The checksums in psql output; a `checksum|` line whose value is not an md5 refuses the lot. */
export function parseChecksumLines(text: string): { ok: true; sums: Record<string, string> } | { ok: false; error: string } {
  const sums: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('checksum|')) continue;
    const cut = line.lastIndexOf('|');
    const name = unescapeName(line.slice('checksum|'.length, cut));
    const h = line.slice(cut + 1);
    if (!name || !/^[0-9a-f]{32}$/.test(h)) return { ok: false, error: `a table checksum read back as ${line.slice(0, 200)}` };
    sums[name] = h;
  }
  return { ok: true, sums };
}

/** Same tables, same checksums; text names the first difference. A table on one side only differs. */
export function compareChecksums(here: Record<string, string>, there: Record<string, string>): { ok: boolean; text: string } {
  for (const name of Object.keys(here).sort()) {
    if (!(name in there)) return { ok: false, text: `${name} is missing on the other side` };
    if (there[name] !== here[name]) return { ok: false, text: `${name} holds different rows` };
  }
  for (const name of Object.keys(there).sort()) {
    if (!(name in here)) return { ok: false, text: `${name} is not in this database` };
  }
  return { ok: true, text: '' };
}

/** `snap|<snapshot id>|<t|f>|<database bytes>|<dataAt ms or -1>` from the transaction that holds the snapshot. */
export const SNAP_SQL = "SELECT 'snap|' || pg_export_snapshot() || '|' || (CASE WHEN pg_is_in_recovery() THEN 't' ELSE 'f' END) || '|' || "
  + 'pg_database_size(current_database()) || \'|\' || '
  + "coalesce((extract(epoch FROM (CASE WHEN pg_is_in_recovery() THEN pg_last_xact_replay_timestamp() ELSE now() END)) * 1000)::bigint::text, '-1')";

/** What the dump's snapshot holder reads on stdin before the dump runs; COMMIT follows once the dump is written. */
export function holderStdin(idleTimeoutSec: number): string {
  return `SET idle_in_transaction_session_timeout = '${idleTimeoutSec}s';\nBEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n${SNAP_SQL};\n${COUNTS_SQL};\nSELECT 'end|';\n`;
}

/** The counts in psql output; a `count|` line whose count is not a whole number refuses the lot. */
export function parseCountLines(text: string): { ok: true; counts: Record<string, number> } | { ok: false; error: string } {
  const counts: Record<string, number> = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('count|')) continue;
    const cut = line.lastIndexOf('|');
    const name = unescapeName(line.slice('count|'.length, cut));
    const n = line.slice(cut + 1);
    if (!name || !/^\d+$/.test(n) || !Number.isSafeInteger(Number(n))) return { ok: false, error: `a table count read back as ${line.slice(0, 200)}` };
    counts[name] = Number(n);
  }
  return { ok: true, counts };
}

/** Free KB from `df -Pk <dir>`: field 4 of line 2; null when it does not read that way. */
export function parseDfFreeKb(text: string): number | null {
  const line = text.trim().split('\n')[1];
  const field = line?.trim().split(/\s+/)[3];
  return field && /^\d+$/.test(field) ? Number(field) : null;
}

export const RECORDED_COUNTS = 'the counts recorded when the backup was taken';
export const UPLOADED_COUNTS = 'the counts read from the dump file itself';

/** Same tables, same numbers, both ways; text is the X-MISMATCH reason when they differ, naming the counts as source says. */
export function compareCounts(recorded: Record<string, number>, restored: Record<string, number>, source = RECORDED_COUNTS): { ok: boolean; text: string } {
  const diffs: string[] = [];
  for (const name of Object.keys(recorded).sort()) {
    if (!(name in restored)) diffs.push(`${name}: missing after the restore`);
    else if (restored[name] !== recorded[name]) diffs.push(`${name}: ${recorded[name]} recorded, ${restored[name]} restored`);
  }
  for (const name of Object.keys(restored).sort()) {
    if (!(name in recorded)) diffs.push(`${name}: not in the recorded counts`);
  }
  if (diffs.length === 0) return { ok: true, text: '' };
  const more = diffs.length > 5 ? `, and ${diffs.length - 5} more` : '';
  return { ok: false, text: `${diffs.length} table(s) differ from ${source}: ${diffs.slice(0, 5).join('; ')}${more}` };
}

const IDENT = '("(?:[^"]|"")+"|[^."]+)';
const QUALIFIED_RE = new RegExp(`^${IDENT}\\.${IDENT}$`);
const unquote = (ident: string) => (ident.startsWith('"') ? ident.slice(1, -1).replace(/""/g, '"') : ident);

/** A counts file's table name, `schema.table` with either part quoted as format('%I') quotes it; null for anything else. */
export function parseQualifiedName(name: string): { schema: string; table: string } | null {
  const m = QUALIFIED_RE.exec(name);
  return m ? { schema: unquote(m[1]), table: unquote(m[2]) } : null;
}

/**
 * Each table of a counts file that a dump's table of contents (`pg_restore -l`) does not hold: no TABLE entry, or rows
 * recorded and no TABLE DATA entry. pg_restore prints a line break in a name as a space.
 */
export function metaTocGaps(counts: Record<string, number>, toc: string): string[] {
  const entries: string[] = [];
  for (const raw of toc.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const head = /^\d+; \d+ \d+ /.exec(line);
    if (head) entries.push(line.slice(head[0].length));
  }
  const holds = (prefix: string) => entries.some(e => e === prefix || e.startsWith(`${prefix} `));
  const gaps: string[] = [];
  for (const name of Object.keys(counts).sort()) {
    const parsed = parseQualifiedName(name);
    if (!parsed) { gaps.push(`${name}: not a schema and table name`); continue; }
    const s = parsed.schema.replace(/[\r\n]/g, ' ');
    const t = parsed.table.replace(/[\r\n]/g, ' ');
    if (!holds(`TABLE ${s} ${t}`)) gaps.push(`${name}: no table in the dump`);
    else if (counts[name] > 0 && !holds(`TABLE DATA ${s} ${t}`)) gaps.push(`${name}: ${counts[name]} row(s) recorded, no data in the dump`);
  }
  return gaps;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Every reader of a counts file goes through this. */
export function validateDumpMeta(value: unknown): { ok: true; meta: DumpMeta } | { ok: false; error: string } {
  const m = value as DumpMeta | null;
  if (!m || typeof m !== 'object') return { ok: false, error: 'the counts file holds no object' };
  if (typeof m.file !== 'string' || !m.file.endsWith('.dump')) return { ok: false, error: 'the counts file names no dump' };
  if (!Number.isFinite(m.takenAt)) return { ok: false, error: 'the counts file has no time it was taken' };
  if (m.family !== 'main' && m.family !== 'copy') return { ok: false, error: 'the counts file names no family' };
  if (!['hourly', 'daily', 'safety', 'other'].includes(m.kind)) return { ok: false, error: 'the counts file names no kind' };
  if (typeof m.inRecovery !== 'boolean' || (m.dataAt !== null && !Number.isFinite(m.dataAt)) || !isCount(m.dbBytes)) {
    return { ok: false, error: 'the counts file has no database state' };
  }
  if (!m.counts || typeof m.counts !== 'object' || Array.isArray(m.counts)) return { ok: false, error: 'the counts file has no counts' };
  const values = Object.values(m.counts);
  if (!values.every(isCount)) return { ok: false, error: 'a count in the counts file is not a whole number of 0 or more' };
  if (m.tables !== values.length || m.rows !== values.reduce((a, b) => a + b, 0)) return { ok: false, error: 'the totals in the counts file do not match its counts' };
  if ([m.readFromFile, m.unfinishedPush].some(mark => mark !== undefined && mark !== true)) return { ok: false, error: 'the counts file has a mark that is not true' };
  if (m.database !== undefined && typeof m.database !== 'string') return { ok: false, error: 'the counts file names its database in another form than text' };
  return { ok: true, meta: m };
}

/** The counts of a moved- dump without a counts file, from the counts ArchiveCountReader read out of it. */
export function uploadedDumpMeta(file: string, at: number, counts: Record<string, number>): DumpMeta {
  const parsed = parseDumpName(file);
  const values = Object.values(counts);
  return {
    file, takenAt: at, family: parsed.family, kind: parsed.kind, inRecovery: false, dataAt: null, dbBytes: 0,
    tables: values.length, rows: values.reduce((a, b) => a + b, 0), counts, readFromFile: true,
  };
}

const PAIR_IDENT = /^(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_]*)/;

/** `schema.table` as pg_restore prints it (format('%I.%I')'s form) at s[at]; null when it is not two identifiers. */
function identPairAt(s: string, at: number): { name: string; end: number } | null {
  const first = PAIR_IDENT.exec(s.slice(at));
  if (!first || s[at + first[0].length] !== '.') return null;
  const second = PAIR_IDENT.exec(s.slice(at + first[0].length + 1));
  if (!second) return null;
  const end = at + first[0].length + 1 + second[0].length;
  return { name: s.slice(at, end), end };
}

// Of a bounded length, so a line of dollar signs and letters is read in one pass; pg_dump's own tags are a few characters.
const DOLLAR_TAG = /\$(?:[A-Za-z_]\w{0,62})?\$/y;

/**
 * The quote still open at the end of a line when `open` was at its start: `'`, `"` or a function body's `$tag$`; null for
 * none. A doubled quote closes and opens again. Outside quotes `--` begins a comment, and the rest of the line is not read.
 */
function quoteAfter(line: string, open: string | null): string | null {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (open !== null) {
      if (ch !== open[0] || !line.startsWith(open, i)) continue;
      i += open.length - 1;
      open = null;
    } else if (ch === '"' || ch === "'") {
      open = ch;
    } else if (ch === '-' && line[i + 1] === '-') {
      return null;
    } else if (ch === '$') {
      DOLLAR_TAG.lastIndex = i;
      open = DOLLAR_TAG.exec(line)?.[0] ?? null;
      if (open !== null) i += open.length - 1;
    }
  }
  return open;
}

const COPY_TAIL = /^ (?:\(.*\))? FROM stdin;$/s;
const SQL_LINE_MAX = 16 * 1024 * 1024;
// 1600 columns with names of 63 bytes are under 250 KB.
const STATEMENT_MAX = 1024 * 1024;

/**
 * Counts the rows of a dump from `pg_restore -f -` (the whole script, read as text and never run): each table its
 * `CREATE TABLE` creates, so the tables COUNTS_SQL counts (no unlogged, foreign or extension table, and no partitioned
 * parent, which has `PARTITION BY` and no rows of its own), with the rows of its `COPY ... FROM stdin;` block, one per
 * line up to `\.` (COPY's text form escapes a line break in a value), or 0 without one. Table data that is not a COPY
 * block, a script without its first and last lines, or a line it cannot read fails the count. Quoted text, such as
 * a name, a column default or a function's body, may hold line breaks: its lines are never taken for the script's own.
 */
export class ArchiveCountReader {
  private decoder = new StringDecoder('utf8');
  private partial = '';
  private longLine = false;
  private copying: { name: string; rows: number } | null = null;
  private joined: string | null = null;
  private quote: string | null = null;
  private creating: { name: string; partitioned: boolean } | null = null;
  private dataNext = false;
  private head = false;
  private tail = false;
  private error: string | null = null;
  private created = new Map<string, boolean>();
  private copied = new Map<string, number>();

  push(chunk: Buffer | string): void {
    if (this.error) return;
    this.scan(typeof chunk === 'string' ? chunk : this.decoder.write(chunk));
  }

  end(): { ok: true; counts: Record<string, number> } | { ok: false; error: string } {
    if (!this.error) this.scan(this.decoder.end());
    if (!this.error && !this.copying && this.partial !== '') this.sqlLine(this.partial);
    if (this.error) return { ok: false, error: this.error };
    if (this.copying) return { ok: false, error: `the script ended inside the rows of ${this.copying.name}` };
    if (this.quote !== null || this.creating) return { ok: false, error: 'the script ended inside a statement' };
    if (!this.head || !this.tail) return { ok: false, error: 'pg_restore did not print a whole dump script' };
    const counts: Record<string, number> = {};
    for (const name of [...this.created.keys()].sort()) if (!this.created.get(name)) counts[name] = this.copied.get(name) ?? 0;
    return { ok: true, counts };
  }

  private fail(error: string): void {
    this.error ??= error;
  }

  private scan(text: string): void {
    let at = 0;
    while (!this.error && at < text.length) {
      const nl = text.indexOf('\n', at);
      const piece = text.slice(at, nl < 0 ? text.length : nl);
      at = nl < 0 ? text.length : nl + 1;
      if (this.copying) {
        if (!this.longLine) {
          this.partial += piece;
          if (this.partial.length > 2) { this.partial = ''; this.longLine = true; }
        }
        if (nl < 0) continue;
        if (!this.longLine && this.partial === '\\.') {
          this.copied.set(this.copying.name, this.copying.rows);
          this.copying = null;
        } else {
          this.copying.rows++;
        }
        this.partial = '';
        this.longLine = false;
        continue;
      }
      this.partial += piece;
      if (this.partial.length > SQL_LINE_MAX) return this.fail('a line of the script is longer than 16 MB');
      if (nl < 0) continue;
      const line = this.partial;
      this.partial = '';
      this.sqlLine(line);
    }
  }

  private sqlLine(line: string): void {
    if (this.joined !== null) return this.join(`${this.joined}\n`, line);
    if (this.creating) {
      if (this.quote === null && line.startsWith('PARTITION BY ')) this.creating.partitioned = true;
      this.quote = quoteAfter(line, this.quote);
      if (this.quote === null && line.endsWith(';')) {
        this.created.set(this.creating.name, this.creating.partitioned);
        this.creating = null;
      }
      return;
    }
    if (this.quote === null) {
      if (line === '-- PostgreSQL database dump') this.head = true;
      else if (line === '-- PostgreSQL database dump complete') this.tail = true;
      else if (line.startsWith('-- Data for Name: ') && line.includes('; Type: TABLE DATA; ')) this.dataNext = true;
      else if (line.startsWith('COPY ') || line.startsWith('CREATE TABLE ')) return this.join('', line);
      else if (this.dataNext && line !== '' && !line.startsWith('--')) {
        return this.fail(`the dump holds table data that is not a COPY block: ${line.slice(0, 200)}`);
      }
    }
    this.quote = quoteAfter(line, this.quote);
  }

  /** Adds a line to the statement's first part, which is read once no quote is open. */
  private join(before: string, line: string): void {
    const text = before + line;
    if (text.length > STATEMENT_MAX) return this.fail('a COPY or CREATE TABLE statement of the script is longer than 1 MB');
    this.quote = quoteAfter(line, this.quote);
    this.joined = this.quote === null ? null : text;
    if (this.joined === null) this.statement(text);
  }

  private statement(stmt: string): void {
    const copy = stmt.startsWith('COPY ');
    const pair = identPairAt(stmt, copy ? 'COPY '.length : 'CREATE TABLE '.length);
    if (!pair) return this.fail(`a statement of the script read back as ${stmt.slice(0, 200)}`);
    const rest = stmt.slice(pair.end);
    if (copy) {
      if (!COPY_TAIL.test(rest) || this.copied.has(pair.name)) return this.fail(`a COPY line of the script read back as ${stmt.slice(0, 200)}`);
      this.dataNext = false;
      this.copying = { name: pair.name, rows: 0 };
      return;
    }
    if (rest !== '' && !rest.startsWith(' ') && rest !== ';') return this.fail(`a statement of the script read back as ${stmt.slice(0, 200)}`);
    if (rest.endsWith(';')) this.created.set(pair.name, false);
    else this.creating = { name: pair.name, partitioned: false };
  }
}

/** A live copy's replay cancelled a statement or ended the session. */
export function isRecoveryConflict(stderr: string): boolean {
  return /conflict with recovery/i.test(stderr);
}

/** psql's first ERROR or FATAL line, which names the failure (its DETAIL, HINT and later lines do not), else its own "psql: error:" line, else the last line; '' for none. */
export function errorLine(stderr: string): string {
  const lines = stderr.split('\n').map(l => l.trim()).filter(l => l && !/(^|: )(WARNING|NOTICE): /.test(l));
  return lines.find(l => /\b(ERROR|FATAL):/.test(l)) ?? lines.find(l => isErrorLine(l)) ?? lines[lines.length - 1] ?? '';
}

const EXIT_TEXT_MAX = 500;

/**
 * What a failed pg_dump or pg_restore printed, in 500 characters at most: all of it when it fits. Of more, the WARNING
 * and NOTICE lines go; when the rest is still more, the text starts at the last error line, whose detail lines follow
 * it, and with no error line it is the last lines that fit.
 */
export function exitText(stderr: string): string {
  const text = stderr.trim();
  if (text.length <= EXIT_TEXT_MAX) return text;
  const all = text.split('\n');
  const own = all.filter(l => l.trim() && !/(^|: )(WARNING|NOTICE): /.test(l.trim()));
  const lines = own.length > 0 ? own : all;
  const fits = (from: number) => lines.slice(from).join('\n').length <= EXIT_TEXT_MAX;
  let from = -1;
  let inStatement = false;
  lines.forEach((l, i) => {
    if (isErrorLine(l, inStatement)) {
      from = i;
      inStatement = false;
    } else if (opensStatement(l)) inStatement = true;
  });
  if (from >= 0) {
    if (fits(0)) from = 0;
  } else {
    from = lines.length - 1;
    while (from > 0 && fits(from - 1)) from--;
  }
  const shown = lines.slice(from).join('\n').trim();
  if (shown.length <= EXIT_TEXT_MAX) return shown;
  // Cut at a blank, so no password is cut in two: redactSecrets finds whole ones only.
  let cut = EXIT_TEXT_MAX;
  while (cut > 0 && !/\s/.test(shown[cut])) cut--;
  return shown.slice(0, cut || EXIT_TEXT_MAX).trimEnd();
}

/** One tick of an alert: what to keep, and whether to send the owner the DM now. */
export function alertStep(prev: FleetBackupAlert | undefined, on: boolean, kind: FleetBackupAlert['kind'], text: string, now: number): { next: FleetBackupAlert | null; send: boolean } {
  if (!on) return { next: null, send: false };
  if (!prev) return { next: { kind, text, since: now, dm: 'pending' }, send: true };
  const next = { ...prev, text };
  const send = (prev.dm === 'pending' || prev.dm === 'failed') && now - (prev.dmAt ?? 0) >= DM_RETRY_MS;
  return { next, send };
}

/** Contract 7's key: the bot, the case and when it began, from the case's saved record, so a resend after a restart repeats it. */
export function ownerMessageKey(botId: string, kase: string, since: number): string {
  return `${botId}:${kase}:${since}`.slice(0, 200);
}

/** What a message's outcome reads as on the panel: T-40, T-41 or T-42; null while it waits for its first send. */
export function dmOutcomeText(alert: Pick<FleetBackupAlert, 'dm' | 'dmError' | 'dmPlace' | 'dmNote' | 'dmRepeat'>): string | null {
  if (alert.dm === 'sent') {
    const line = alert.dmRepeat ? 'The bot had already posted this message, so it posted nothing new.'
      : alert.dmPlace === 'channel' ? 'The owner was sent a Discord message in the owner messages channel.'
      : alert.dmPlace === 'dm' ? 'The owner was sent a Discord message by DM.'
      : 'The owner was sent a Discord message.';
    return alert.dmNote ? `${line} The bot's note: ${alert.dmNote}` : line;
  }
  if (alert.dm === 'unknown') return `Whether the owner was messaged can't be confirmed: ${alert.dmError || 'the bot took the message but did not answer in time'}.`;
  if (alert.dm === 'unsupported') return 'The owner could not be messaged: this app has no notify-owner hook.';
  if (alert.dm === 'failed') return `The owner could not be messaged: ${alert.dmError || 'notify-owner failed'}.`;
  return null;
}

/** A time as DMs and logs write it: YYYY-MM-DD HH:MM UTC. */
export function utcText(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
