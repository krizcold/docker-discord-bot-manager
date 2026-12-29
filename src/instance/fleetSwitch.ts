/**
 * The switch of a bot's main database between machines: Hand over on the main and Take over on the copy (a planned
 * move, joined through the hand-over row the copy replays), the unplanned Take over with its warnings, the old main's
 * rejoin as a copy, Keep this machine as the main, and the tick that writes the generation row, sends the switch
 * notice and finds a main that another database replaced. Every switch raises the generation row (contract 4).
 */
import { startProcess } from '../docker/processStart';
import { keepOutput } from '../docker/childOutput';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as containerManager from '../docker/containerManager';
import * as envManager from '../env/manager';
import * as dbLogin from './dbLogin';
import { MANAGER_DB_ROLE } from './dbLogin';
import * as fleetBackup from './fleetBackup';
import * as fleetJoin from './fleetJoin';
import * as fleetReplica from './fleetReplica';
import * as maintenance from './maintenance';
import { stopBoth } from './stopTexts';
import { callAppHook, capabilityRefusal } from './appHookClient';
import { notifyOwner } from './backupCheck';
import { claimFleetBackupBusy, releaseFleetBackupBusy } from './fleetBackupGuards';
import { machineLoginsTickRuns, managedDbPassword } from './fleetReplication';
import { certFingerprint, decodeJoinCode, encodeJoinCode, formatBackendUrlList, JoinCode, lsnToBigInt, machineText, sqlLiteral } from '../config/joinCode';
import { findAppCapabilities } from '../config/appCapabilities';
import { backupDir, DM_RETRY_MS, utcText } from './backupFiles';
import {
  BASE_BACKUPS_SQL, BLOCKED_SESSIONS_SQL, closedCount, COPIES_READ_SQL, COPIES_SYNC_SQL, COPY_LOGIN_RE, copyLogin, copySlot, DB_OID_SQL, FOREIGN_READ_SQL, ForeignStream, LOBJ_SWEEP_SQL, NEW_LOGINS_READ_SQL, parseForeignStreams, parseRemoveBlock, REMOVE_BLOCK_SQL, TAINTED_SLOT_SQL, ensureGenerationSql, FORMER_LISTED_SQL, GEN_READ_SQL, GENERATION_SCHEMA_SQL, GenRow, generationBefore, HANDOVER_READ_SQL, handedOverNoAddress, handoverNoAddress, joinOwed, machineNameOf, missingTable, moveBesideMain, moveModeText, RecordedMove, recordedMoves,
  parseGenRow, parseReceiveMark, parseRestoreState, raiseSql, RECEIVE_MARK_READ_SQL, RECEIVED_OF_SQL, receiveMarkClearSql, receiveMarkVerdict, RESTORE_STATE_CLEAR, RESTORE_STATE_READ, RestoreState, TAKEOVER_ROLE_RE,
  SaveRows, SHARD_CAP_DO_SQL, takeoverBlockScript, takeoverLiftScript, LIST_READS_ENSURE_SQL, setWaysClause, ucFirst, type WayOpts,
} from './switchSql';
import { FleetDbConflict, FleetDbFormerMain, FleetDbHandover, FleetDbReplaced, FleetDbReplicaRecord, FleetDbSwitchNotice, InstanceConfig, JoinAddress, MaintenanceHeld, MaintenanceRecord, OwnerDm } from '../types';

export const SWITCH_TIMING = {
  readMs: 30_000,
  catchUpMs: 60_000,
  pollMs: 1_000,
  replayWaitMs: 30_000,
  promoteMs: 90_000,
  noticeMs: 30_000,
  baseBackupMs: 10_000,
  tickMs: 60_000,
  peerEveryMs: 5 * 60_000,
  rejoinRetryMs: 30 * 60_000,
  noticeSoonMs: 15 * 60_000,
  firstMs: 5_000,
  blockProbeMs: 15_000,
  blockGapMs: 250,
};

const SLOT_RE = /^[a-z0-9_]{1,63}$/;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const lastLine = (text: string) => text.trim().split('\n').map(l => l.trim()).filter(l => l && !/(^|: )(WARNING|NOTICE): /.test(l)).pop() || 'no reason given';
const errorOf = (stderr: string) => {
  const lines = stderr.split('\n').map(l => l.trim()).filter(l => l && !/(^|: )(WARNING|NOTICE): /.test(l));
  return (lines.find(l => /\b(ERROR|FATAL):/.test(l)) ?? lines[lines.length - 1] ?? 'no reason given').replace(/^psql: error: /, '');
};
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const NOTHING = '; nothing was changed';
const END_AGAIN = 'Press Run the main here again to end it.';

// ─── Process starts ───

/** `timedOut`: the call ended on its time limit, so what the server did is not known. `unstarted`: the process never ran. */
export type Guarded = { ok: boolean; code: number | null; stdout: string; stderr: string; error?: string; timedOut?: true; unstarted?: true };

/**
 * One process start, guarded for Node 24's fork faults: a synchronous throw (ENOMEM) and a child with no stdio that
 * emits 'error' on the next tick (EMFILE, ENFILE) both answer ok false. Input is a string, or a file streamed in.
 */
export function runGuarded(cmd: string, args: string[], opts: { input?: string; inputPath?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<Guarded> {
  return new Promise(resolve => {
    const started = startProcess(cmd, args, opts.env ? { env: opts.env } : {});
    if (!started.child) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', error: started.error, unstarted: true });
      return;
    }
    const child = started.child;
    const out = keepOutput(child);
    let done = false;
    let timer: NodeJS.Timeout | null = null;
    const finish = (r: Guarded) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        finish({ ok: false, code: null, ...out, error: `no answer within ${Math.round(opts.timeoutMs! / 1000)} seconds`, timedOut: true });
      }, opts.timeoutMs);
    }
    child.on('error', err => finish({ ok: false, code: null, ...out, error: `${cmd} failed (${errText(err)})`, ...(child.pid === undefined ? { unstarted: true as const } : {}) }));
    child.on('close', code => finish({ ok: code === 0, code, ...out, ...(code === 0 ? {} : { error: errorOf(out.stderr) }) }));
    child.stdin?.on('error', () => { /* EPIPE when the child ends first; close answers */ });
    if (opts.inputPath && child.stdin) {
      const input = fs.createReadStream(opts.inputPath);
      input.on('error', err => {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        finish({ ok: false, code: null, ...out, error: `the file could not be read (${errText(err)})` });
      });
      input.pipe(child.stdin);
    } else {
      child.stdin?.end(opts.input ?? '');
    }
  });
}

type Target = { container: string; user: string };

/** One of dbLogin's psql calls as a quiet script on stdin; a failed plain login drops the container from the confirmed set. */
async function loginSql(t: Target, call: dbLogin.PsqlCall, timeoutMs: number): Promise<Guarded> {
  const r = await runGuarded('docker', [...call.args, '-q'], { input: call.input, timeoutMs });
  if (!r.ok && call.login !== MANAGER_DB_ROLE) dbLogin.noteLoginFault(t.container);
  return r;
}

/** As dbm_admin on postgres: roles, slots, settings, recovery, and the cluster's receive mark and restore record (S1). */
export function clusterSql(t: Target, sql: string, timeoutMs = SWITCH_TIMING.readMs): Promise<Guarded> {
  return loginSql(t, dbLogin.clusterPsql(t.container, sql, { stdin: true }), timeoutMs);
}

/** As dbm_meta in the bot's database: smdb_manager. */
export function metaSql(t: Target, db: string, sql: string, timeoutMs = SWITCH_TIMING.readMs): Promise<Guarded> {
  return loginSql(t, dbLogin.metaPsql(t.container, db, sql, { stdin: true }), timeoutMs);
}

/** As dbm_work in the bot's database: the bot's own objects. */
export function workSql(t: Target, db: string, sql: string, timeoutMs = SWITCH_TIMING.readMs): Promise<Guarded> {
  return loginSql(t, dbLogin.workPsql(t.container, db, sql, { stdin: true }), timeoutMs);
}

const RLS_REFUSAL_RE = /query would be affected by row-level security policy for table "([^"]+)"/;

/** TK-RLS when psql's stderr, on any line, holds Postgres's row-security refusal; null otherwise. */
export function rowSecurityRefusal(stderr: string, copy: { container: string; db: string; user: string }): string | null {
  const table = RLS_REFUSAL_RE.exec(stderr)?.[1];
  if (!table) return null;
  return `The copy is promoted, but its shard claims could not be capped: row-level security is forced on smdb_data.${table}, so Take over fails the same way until it is lifted. The generation was not raised, so bots may not choose this copy over the old main, and the bot's login to it stays blocked. The manager has no SQL console; on this machine, run docker exec -it ${copy.container} psql -U dbm_work -d ${copy.db} -c 'SET ROLE "${copy.user}"; ALTER TABLE smdb_data.${table} NO FORCE ROW LEVEL SECURITY'. Then press Take over again.`;
}

const failText = (r: Guarded) => r.error || errorOf(r.stderr);
/** psql stops a script at its first error with 3 (ON_ERROR_STOP) and docker exec with 125 to 127 when psql never ran. A docker process that a signal ended may have run the script. */
const nothingCommitted = (r: Guarded) => r.code === 3 || (r.code !== null && r.code >= 125 && r.code <= 127) || r.unstarted === true;
/** What a failed raise of the main's generation did, as a clause with its reason. */
const notRaised = (r: Guarded) => `${nothingCommitted(r) ? 'its generation could not be raised' : "the manager can't confirm whether its generation was raised"} (${failText(r)})`;

const HBA_REJECTS = 'pg_hba.conf rejects connection';

/** A bot-role login over TCP on the copy: whether pg_hba rejects it (a NOLOGIN refusal or a success both read false). */
async function hbaRejects(t: Target, db: string): Promise<boolean> {
  const r = await runGuarded('docker', ['exec', t.container, 'psql', '-X', '-h', '127.0.0.1', '-U', t.user, '-d', db, '-w', '-tAc', 'SELECT 1'], { timeoutMs: SWITCH_TIMING.readMs });
  return r.stderr.includes(HBA_REJECTS);
}

/** Polls the TCP login until pg_hba rejects it (want true) or no longer does (want false), within blockProbeMs. */
async function hbaProof(t: Target, db: string, want: boolean): Promise<boolean> {
  const deadline = Date.now() + SWITCH_TIMING.blockProbeMs;
  for (;;) {
    if (await hbaRejects(t, db) === want) return true;
    if (Date.now() >= deadline) return false;
    await pause(SWITCH_TIMING.blockGapMs);
  }
}

/** Runs one of the take-over pg_hba scripts as root in the copy, then reloads the configuration. */
async function hbaScript(t: Target, script: string): Promise<string | null> {
  const run = await runGuarded('docker', ['exec', '-u', 'root', t.container, 'sh', '-c', script], { timeoutMs: SWITCH_TIMING.readMs });
  if (!run.ok) return failText(run);
  const reload = await clusterSql(t, 'SELECT pg_reload_conf();');
  return reload.ok ? null : failText(reload);
}

/** T-e2 (D35): the bot role refused over TCP on the copy, proven, and its sessions ended; null when in force. */
async function blockBotOnCopy(t: Target, db: string): Promise<string | null> {
  if (!TAKEOVER_ROLE_RE.test(t.user)) return `the bot's role name ${t.user} is not a plain identifier`;
  const file = await clusterSql(t, "SELECT current_setting('hba_file');");
  if (!file.ok) return failText(file);
  const hbaFile = lastLine(file.stdout);
  if (hbaFile !== fleetBackup.FENCE_HBA_FILE) return `the database reads its pg_hba from ${hbaFile || 'an unnamed file'}, not ${fleetBackup.FENCE_HBA_FILE}`;
  const written = await hbaScript(t, takeoverBlockScript(t.user));
  if (written) return written;
  if (!await hbaProof(t, db, true)) return `a login over TCP was still admitted after ${Math.round(SWITCH_TIMING.blockProbeMs / 1000)} seconds`;
  const login = await dbLogin.readBotLogin(t);
  if (!login.ok) return login.error;
  if (login.login.canLogin === true) {
    // A login that began before the reload can still finish within authentication_timeout.
    const timeout = await clusterSql(t, "SELECT setting FROM pg_settings WHERE name = 'authentication_timeout';");
    const seconds = timeout.ok ? Number(lastLine(timeout.stdout)) : NaN;
    if (!Number.isFinite(seconds)) return `authentication_timeout could not be read (${timeout.ok ? lastLine(timeout.stdout) : failText(timeout)})`;
    await pause(seconds * 1000);
  }
  const ended = await dbLogin.endBotSessions(t, 1000);
  if (ended.ok) return null;
  return 'left' in ended && typeof ended.left === 'number' ? `${ended.left} session(s) of the bot's role did not end` : ended.error;
}

/** T-g2 and T43: the take-over line removed, reloaded, and proven gone; null when done. */
async function liftBotBlock(t: Target, db: string): Promise<string | null> {
  const removed = await hbaScript(t, takeoverLiftScript());
  if (removed) return removed;
  return await hbaProof(t, db, false) ? null : `pg_hba still rejected the bot's login after ${Math.round(SWITCH_TIMING.blockProbeMs / 1000)} seconds`;
}

/** The generation row; null when absent. */
export async function readGeneration(t: Target, db: string): Promise<{ ok: true; row: GenRow | null } | { ok: false; error: string; stderr?: string }> {
  const r = await metaSql(t, db, GEN_READ_SQL);
  if (!r.ok) return missingTable(r.stderr) ? { ok: true, row: null } : { ok: false, error: failText(r), stderr: r.stderr };
  const row = parseGenRow(r.stdout);
  return row === undefined ? { ok: false, error: `the generation read answered '${lastLine(r.stdout)}'` } : { ok: true, row };
}

export const ADMIN_GEN_READ = `SELECT coalesce((SELECT relkind::text FROM pg_catalog.pg_class WHERE oid = pg_catalog.to_regclass('smdb_manager.generation')), '-') AS kind,
  coalesce((SELECT relkind = 'r' FROM pg_catalog.pg_class WHERE oid = pg_catalog.to_regclass('smdb_manager.generation')), false) AS is_table \\gset
\\echo :kind
\\if :is_table
${GEN_READ_SQL};
\\endif
`;

/**
 * The generation row of a cluster without dbm_meta, read as dbm_admin in the bot's database, read-only, and only where
 * the bot role is itself a superuser; a missing table is no row, and anything but a plain table is not read.
 */
export async function readGenerationAsAdmin(t: Target, db: string): Promise<{ ok: true; row: GenRow | null } | { ok: false; error: string }> {
  const sup = await clusterSql(t, `SELECT coalesce((SELECT rolsuper::text FROM pg_catalog.pg_roles WHERE rolname = ${sqlLiteral(t.user)}), 'missing')`);
  if (!sup.ok) return { ok: false, error: failText(sup) };
  const superuser = lastLine(sup.stdout);
  if (superuser === 'missing') return { ok: false, error: `the bot's role ${t.user} does not exist in the database's cluster` };
  if (superuser !== 'true') return { ok: false, error: `the database has no ${dbLogin.META_LOGIN} login, and the bot's role ${t.user} is not a superuser, so the manager does not read the bot's database as one` };
  const r = await runGuarded('docker', [...dbLogin.adminReadArgs(t.container, db), '-q'], { input: ADMIN_GEN_READ, timeoutMs: SWITCH_TIMING.readMs });
  if (!r.ok) return { ok: false, error: failText(r) };
  return parseAdminGenRead(r.stdout);
}

/** ADMIN_GEN_READ's answer: '-' is no row, a kind other than 'r' is not read, then the generation row. */
export function parseAdminGenRead(stdout: string): { ok: true; row: GenRow | null } | { ok: false; error: string } {
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
  const kind = lines[0] ?? '';
  if (kind === '-') return { ok: true, row: null };
  if (kind !== 'r') return { ok: false, error: `smdb_manager.generation is not a plain table (${kind ? `relkind ${kind}` : 'no answer'}), so the manager did not read it` };
  const row = parseGenRow(lines[1] ?? '');
  return row === undefined ? { ok: false, error: `the generation read answered '${lines[1] ?? ''}'` } : { ok: true, row };
}

/** The restore record in the cluster's postgres database; null when absent. */
export async function readRestoreState(t: Target): Promise<{ ok: true; state: RestoreState | null } | { ok: false; error: string }> {
  const r = await clusterSql(t, RESTORE_STATE_READ);
  if (!r.ok) return missingTable(r.stderr) ? { ok: true, state: null } : { ok: false, error: failText(r) };
  const state = parseRestoreState(r.stdout);
  return state === undefined ? { ok: false, error: `the restore record answered '${lastLine(r.stdout)}'` } : { ok: true, state };
}

/** The higher of the generation row and the restore record's floor. */
export async function ownGeneration(t: Target, db: string): Promise<{ ok: true; row: GenRow | null; restore: RestoreState | null } | { ok: false; error: string }> {
  const live = await readGeneration(t, db);
  if (!live.ok) return live;
  const rs = await readRestoreState(t);
  if (!rs.ok) return rs;
  return { ok: true, row: generationBefore(live.row, rs.state?.floor ?? null), restore: rs.state };
}

const ensureLogged = new Map<string, string>();

export type EnsureOutcome = { kind: 'skipped'; why: string } | { kind: 'wrote' } | { kind: 'failed'; error: string };

/** N-a: the generation row on a main that has none; skipped while a restore notice stands, never fence-exempt. */
export async function ensureMainGeneration(botId: string): Promise<EnsureOutcome> {
  const inst = containerManager.getBot(botId);
  const db = inst?.fleetDb;
  if (!inst || !db || db.retiringAt) return { kind: 'skipped', why: containerManager.faultReason('this instance holds no main database') };
  // D42: a receiving main writes nothing of its own into the database a push replaces.
  if (db.receive || db.pushBroken) return { kind: 'skipped', why: db.receive ? 'this database is waiting to receive a push' : 'a push into this database did not finish' };
  if (fleetBackup.shownRestoreNoticeFile(botId)) return { kind: 'skipped', why: 'a restore notice stands' };
  const t = { container: db.containerName, user: db.user };
  const read = await readGeneration(t, db.db);
  if (read.ok && read.row) return { kind: 'skipped', why: 'the row was already there' };
  const r = await metaSql(t, db.db, ensureGenerationSql(machineNameOf(inst)));
  const error = r.ok ? '' : failText(r);
  if (ensureLogged.get(botId) !== error) {
    ensureLogged.set(botId, error);
    if (error) console.warn(`[Switch] ${inst.displayName}: the generation row could not be written (${error}); the manager tries again every minute`);
  }
  return error ? { kind: 'failed', error } : { kind: 'wrote' };
}

// ─── Pure verdicts ───

export type Noun = 'hand-over' | 'push' | 'move';

export type HeldVerdict = { go: true } | { ask: string } | { refuse: string };

/** The move a resumed lane has recorded, whose Cancel comes first in its way out; Move by file never resumes. */
const cancelOf = (noun: Noun, mode: string | null): 'hand-over' | 'push' | null => (mode && noun !== 'move' ? noun : null);

/** Decision 6's 'stopped' answer of a save-order app (J2, L3, G7-3), refused under the owner's ruling of 2026-11-16. */
function stoppedRefusal(held: Extract<MaintenanceHeld, { state: 'stopped' }>, noun: Noun, reason: string, mode: string | null): string {
  const b = held.before;
  const unconfirmed = "This machine's bot answered that it can't confirm every change it held was saved";
  const counts = b?.state === 'no' ? `This machine's bot reported changes it could not save (${b.guilds} guild(s), ${b.files} file(s))` : '';
  const unsure = `before the manager confirmed that its database login was blocked with no session open`;
  let body: string;
  if (held.shut) {
    body = !b ? `This machine's bot was stopped before it confirmed that it saved what it held (${reason}), so the manager can't confirm that it saved what it accepted after its last save. Whatever it had not saved was lost at that stop, not by this ${noun}, which loses nothing more.`
      : b.state === 'no' ? `${counts}, then it was stopped with its login blocked, so those changes were lost at that stop, not by this ${noun}, which loses nothing more. Its log names them.`
      : `${unconfirmed}, then it was stopped with its login blocked, so the manager can't confirm whether anything was lost at that stop. This ${noun} loses nothing more.`;
  } else {
    body = !b ? `This machine's bot was stopped before it confirmed that it saved what it held (${reason}) and ${unsure}, so its exit drain may have saved what it held; the manager can't confirm whether anything was lost at that stop. This ${noun} loses nothing more.`
      : b.state === 'no' ? `${counts}, then it was stopped ${unsure}, so its exit drain may have saved them; the manager can't confirm whether they were lost at that stop. Its log names them. This ${noun} loses nothing more.`
      : `${unconfirmed}, then it was stopped ${unsure}, so its exit drain may have saved what it held; the manager can't confirm whether anything was lost at that stop. This ${noun} loses nothing more.`;
  }
  return `${body} The ${noun} was refused and nothing was changed, since a ${noun} goes only once every bot confirmed its save. ${maintenance.againText(cancelOf(noun, mode))}.`;
}

/** Contract 1's answer, as a planned move reads it. */
export function heldVerdict(held: MaintenanceHeld | undefined, confirm: boolean, noun: Noun = 'hand-over', reason = 'it did not answer', saveOrder = false, mode: string | null = null): HeldVerdict {
  const refused = `the ${noun} was refused and nothing was changed`;
  if (!held) {
    return { refuse: `The bot did not answer the maintenance order (${reason}), so the manager can't confirm it saved the changes it holds; ${refused}. Choose Maintenance again while the bot runs, or choose Off.` };
  }
  if (held.state === 'yes' || held.state === 'not-running') return { go: true };
  if (held.state === 'stopped') {
    if (saveOrder) return { refuse: stoppedRefusal(held, noun, reason, mode) };
    if (confirm) return { go: true };
    const q = noun === 'hand-over' ? 'Hand over anyway?' : noun === 'push' ? 'Push anyway?' : 'Make the backup anyway?';
    return { ask: `The bot was stopped without confirming that it saved what it held. Whatever it had not saved was lost at that stop, not by this ${noun}, which loses nothing more. ${q}` };
  }
  if (held.state === 'no') {
    return { refuse: `The bot reports changes it could not save (${held.guilds} guild(s), ${held.files} file(s)), so ${refused}: a ${noun} now would leave them behind. Choose Maintenance again so the bot tries the save again; the bot's log names what it could not save.` };
  }
  return { refuse: `The bot could not confirm that it saved every change it holds, so ${refused}. Choose Maintenance again; the bot answers whether its changes are saved.` };
}

/**
 * Decision 6: whether the rows read under the blocked login let a planned move go. It goes only on this record's
 * own order row with the login blocked since its answers, and then on a restore's row or on every expected process
 * answering true to a row not written under a blocked login. `mode` is the recorded move's mode on a resumed lane.
 */
export function saveVerdict(rows: SaveRows, record: MaintenanceRecord, noun: Noun, mode: string | null): { go: true } | { refuse: string } {
  const T = maintenance.SAVE_TEXTS;
  const again = maintenance.againText(cancelOf(noun, mode));
  const lane = `The ${noun} was refused and nothing was changed: `;
  const refuse = (text: string) => ({ refuse: text });
  const f = record.fleet;
  if (!f) return refuse(`${lane}this maintenance began before this manager asked the bots to confirm their saves. ${again}.`);
  if (!maintenance.rowIsOrders(rows, f)) {
    const e = f.orderError;
    if (e?.login === 'unread') return refuse(`${lane}the manager can't confirm that this maintenance asked the bots to save (it could not read the bot's database login before writing the order: ${maintenance.loginErrorOf(e.reason)}). ${again}.`);
    if (e) return refuse(`${lane}the manager could not ask the bots to save (${e.reason}). ${again}.`);
    return refuse(`${lane}the database's save order is not the one this maintenance wrote (a switch, a restore, another order, or the database's first generation record replaced it). ${again}.`);
  }
  if (!f.blockedAt) return refuse(`${lane}the bot's login was open after the bots confirmed (a migration ran, or the login was opened outside this manager). ${again}.`);
  const row = rows.order!;
  if (row.reason === 'restore') return { go: true };
  if (f.askedBlocked) return refuse(T.askedBlocked(again));
  if (!rows.claims || row.upMs === null) return refuse(T.cant(T.noTables, true, again));
  const first = maintenance.uncoveredOf(rows, f.orderId!)[0];
  if (!first) return { go: true };
  if (first.ack?.saved === false) {
    return refuse(`The bot on ${first.name} reports changes it could not save (${maintenance.unsavedCountText(first.ack.unsavedGuilds, first.ack.unsavedFiles)}), so the ${noun} was refused and nothing was changed: a ${noun} now would leave them behind. The bot's log names what it could not save. ${again} once the bot on ${first.name} can save them.`);
  }
  return refuse(`${lane}the bot on ${first.name} did not confirm that it saved what it holds before its login was blocked, so a ${noun} now could drop changes it accepted. ${again} once the bot on ${first.name} reaches this database.`);
}

export type OldMain = 'writable' | 'in-recovery' | 'fenced' | 'unreachable' | 'login-refused' | 'other-system' | 'no-code';

export interface ModeInput {
  inRecovery: boolean;
  handover: { slot: string; generation: number; machine: string } | null;
  gen: number | null;
  intent: { generation: number; planned: boolean; inherit?: { file: string; at: string } } | null;
  oldMain: OldMain;
  slot: string;
  restore: { pending: boolean; file: string; at: string } | null;
  confirm: boolean;
  /** The highest generation this machine knows of elsewhere: read from the main before, or from a copy that answered. */
  known?: number;
  /** The machine a hand-over row of another slot names was read and did not answer. */
  otherDown?: boolean;
}

export type ModeVerdict =
  | { mode: 'resume' | 'planned' | 'unplanned' | 'promoted'; target: number; inherit?: { file: string; at: string }; ask?: 'W-UNPLANNED' | 'W-PROMOTED' }
  | { refusal: 'TK-MAINUP' | 'TK-MAINFENCED' | 'TK-MAINCOPY' | 'TK-OTHER' | 'TK-MAINUP-P' | 'TK-MAINFENCED-P' };

export function takeoverMode(p: ModeInput): ModeVerdict {
  const next = (p.gen ?? 0) + 1;
  // Above every generation this machine knows: a returning old main then reads lower and is reached.
  const above = Math.max(p.gen ?? 0, p.known ?? 0) + 1;
  const inherit = p.restore?.pending ? { file: p.restore.file, at: p.restore.at } : undefined;
  if (!p.inRecovery) {
    if (p.intent) return { mode: 'resume', target: p.intent.generation, ...(p.intent.inherit ? { inherit: p.intent.inherit } : {}) };
    if (p.oldMain === 'writable') return { refusal: 'TK-MAINUP-P' };
    if (p.oldMain === 'fenced') return { refusal: 'TK-MAINFENCED-P' };
    if (p.oldMain === 'in-recovery') return { refusal: 'TK-MAINCOPY' };
    return { mode: 'promoted', target: above, ...(inherit ? { inherit } : {}), ...(p.confirm ? {} : { ask: 'W-PROMOTED' as const }) };
  }
  if (p.oldMain === 'writable') return { refusal: 'TK-MAINUP' };
  if (p.oldMain === 'fenced') return { refusal: 'TK-MAINFENCED' };
  if (p.oldMain === 'in-recovery') return { refusal: 'TK-MAINCOPY' };
  if (p.handover && p.handover.slot === p.slot && p.handover.generation === next && (p.known ?? 0) < next) return { mode: 'planned', target: p.handover.generation };
  if (p.handover && p.handover.slot !== p.slot && (p.known ?? 0) < p.handover.generation && !p.otherDown) return { refusal: 'TK-OTHER' };
  return { mode: 'unplanned', target: above, ...(inherit ? { inherit } : {}), ...(p.confirm ? {} : { ask: 'W-UNPLANNED' as const }) };
}

/** A database that answered a take-over's search; `own`: the one at the join code's own address. */
export type SeenDb = fleetJoin.ListRead & { own: boolean };

export interface MainPlace {
  /** The database that is the main, or the ones tied for it; none when nothing at or above the floor accepts writes. */
  mains: SeenDb[];
  fenced: SeenDb | null;
  /** They accept writes below the floor or below the main that was found, or a push into them runs or broke off. */
  old: SeenDb[];
  /** Copies that hold a generation above this copy's. */
  newer: SeenDb[];
  unread: SeenDb[];
  /** The receive mark of the one main found did not read. */
  unsure: boolean;
}

export const genOf = (s: fleetJoin.ListRead) => ('gen' in s ? s.gen?.generation ?? 0 : 0);

const markOf = (s: fleetJoin.ListRead) => ('receiveMark' in s ? s.receiveMark : false);

/**
 * Where the main is among the databases that answered. The floor is the higher of this copy's own generation and the
 * one read from the main before: a switch and a restore both raise it, so a database below it is an old main. A push
 * that runs or broke off gives its receiver the pushing machine's generation, so that one is no main at any generation.
 */
export function placeMain(seen: SeenDb[], own: number, readBefore: number): MainPlace {
  const floor = Math.max(own, readBefore);
  const writable = seen.filter(s => s.kind === 'writable');
  const counted = writable.filter(s => markOf(s) !== true);
  const top = Math.max(...counted.map(genOf));
  const mains = counted.filter(s => genOf(s) === top && top >= floor);
  return {
    mains,
    fenced: seen.find(s => s.kind === 'fenced') ?? null,
    old: writable.filter(s => !mains.includes(s)),
    newer: seen.filter(s => s.kind === 'in-recovery' && genOf(s) > own),
    unread: seen.filter(s => s.kind === 'unread'),
    unsure: mains.length === 1 && markOf(mains[0]) === null,
  };
}

/**
 * Another database that accepts writes, against this one's generation: `receiving` while a push runs or broke off in it,
 * at any generation, because the generation there is the pushing machine's. A mark that did not read leaves one at or
 * above this one's unknown.
 */
function writableVerdict(own: number, generation: number, receiveMark: boolean | null): 'receiving' | 'below' | 'unknown' | 'tie' | 'replaced' {
  if (receiveMark === true) return 'receiving';
  if (generation < own) return 'below';
  if (receiveMark !== false) return 'unknown';
  return generation > own ? 'replaced' : 'tie';
}

/** A live copy above this main's generation follows a main that this one is not, so it shows that this database may be an old main. */
const copyAbove = (own: number, peer: fleetJoin.PeerProbe) => peer.kind === 'in-recovery' && (peer.gen?.generation ?? 0) > own;

export type PeerVerdict = 'none' | 'replaced' | 'tie' | 'receiving' | 'unknown';

export function peerVerdict(own: number, peer: fleetJoin.PeerProbe | null, systemId: string | null): PeerVerdict {
  if (!peer || (peer.kind !== 'writable' && peer.kind !== 'in-recovery') || copyAbove(own, peer)) return 'unknown';
  if (peer.kind === 'in-recovery' || (systemId !== null && peer.systemId !== systemId)) return 'none';
  const v = writableVerdict(own, peer.gen?.generation ?? 0, peer.receiveMark);
  return v === 'below' ? 'none' : v;
}

export type FormerVerdict = 'replaced' | 'tie' | 'receiving' | 'lower' | 'gone' | 'unknown';

/** N-d's read of the main this database took over from (D45): `lower` is the reach, `gone` clears the record, `receiving` does neither. */
export function formerVerdict(own: number, peer: fleetJoin.PeerProbe | null, systemId: string | null): FormerVerdict {
  if (!peer || (peer.kind !== 'writable' && peer.kind !== 'in-recovery') || copyAbove(own, peer)) return 'unknown';
  if (peer.kind === 'in-recovery' || (systemId !== null && peer.systemId !== systemId)) return 'gone';
  const v = writableVerdict(own, peer.gen?.generation ?? 0, peer.receiveMark);
  return v === 'below' ? 'lower' : v;
}

/** The pin, the copy or the tie notice is missing. No field names a missing tie notice: the copy is then 'failed', or without an owner messages channel only the note tells it. */
function tieUnfinished(record: FleetDbSwitchNotice | undefined): boolean {
  if (record?.state !== 'sent' || !record.tie) return false;
  if (record.pinned === false || record.channel === 'failed') return true;
  return record.channel !== 'posted' && record.channel !== 'already' && !!record.note;
}

export function noticeDue(row: GenRow | null, record: FleetDbSwitchNotice | undefined, now: number, appRunning: boolean): boolean {
  if (!row || row.generation < 2 || !appRunning) return false;
  if (!record || record.generation < row.generation) return true;
  if (record.generation > row.generation) return false;
  if (record.soonUntil !== undefined && now < record.soonUntil) return true;
  return (record.state === 'pending' || record.state === 'unknown' || record.state === 'refused' || tieUnfinished(record)) && now - (record.again?.at ?? record.triedAt ?? 0) >= DM_RETRY_MS;
}

/** Contract 5's answer as the record keeps it (D30); `standing`: an earlier answer said that the notice is in the owner's DMs. */
export function noticeState(r: { ok: boolean; status?: number; unknown?: boolean; cut?: boolean; error?: string; body?: unknown }, standing = false): Pick<FleetDbSwitchNotice, 'state' | 'note' | 'channel' | 'error' | 'tie' | 'present' | 'pinned'> {
  const body = (r.body ?? {}) as { posted?: unknown; present?: unknown; pinned?: unknown; note?: unknown; channel?: unknown };
  const note = typeof body.note === 'string' && body.note ? { note: body.note } : {};
  const channel = typeof body.channel === 'string' ? { channel: body.channel } : {};
  if (r.ok && body.posted === false) return { state: 'already', ...note };
  if (r.ok) return { state: 'sent', ...note, ...channel };
  if (r.status === 404) return { state: 'unsupported' };
  if (r.status === 409) {
    const error = r.error || 'no reason given';
    const present = body.posted === true || body.present === true;
    const tie = { tie: true, error, ...note, ...channel, ...(present ? { present } : {}), ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}) };
    if (body.posted === true || (standing && present)) return { state: 'sent', ...tie };
    if (body.posted === null) return { state: 'unknown', ...tie };
    if (body.posted === false) return { state: 'refused', ...tie };
    return { state: 'refused', error };
  }
  if (r.unknown || r.cut) return { state: 'unknown', error: r.error || 'no reason given' };
  return { state: 'pending', error: r.error || 'no reason given' };
}

/** An answer that says nothing was posted because the bot was not there or had not read its databases yet, as while it starts. */
const notReady = (r: { ok: boolean; status?: number }, answer: Pick<FleetDbSwitchNotice, 'state' | 'tie'>) =>
  !r.ok && answer.state !== 'unknown' && !answer.tie && (r.status === undefined || r.status === 409);

export type ReplacedPlan = 'none' | 'maintenance' | 'off' | 'wait';

/** N-g's step for a replaced main's bot (D36): Off only once it holds nothing it could not save. */
export function replacedPlan(rec: MaintenanceRecord, off: FleetDbReplaced['off'] | undefined, now: number): ReplacedPlan {
  if (rec.state === 'off' && rec.settled) return 'none';
  if (rec.state === 'running' || !rec.settled) return 'maintenance';
  const held = rec.held?.state;
  if (held === 'yes' || held === 'not-running' || rec.hook === 'missing' || rec.hook === 'none') return 'off';
  return off?.askedAt === undefined || now - off.askedAt >= SWITCH_TIMING.peerEveryMs ? 'maintenance' : 'wait';
}

/** Whether an owner message is sent (again) now (D37): never after a posted, repeated or unsupported answer. */
export function dmDue(dm: OwnerDm | undefined, now: number): boolean {
  if (!dm) return true;
  return (dm.state === 'failed' || dm.state === 'unknown') && now - dm.triedAt >= DM_RETRY_MS;
}

export function rejoinDue(mark: FleetDbHandover | undefined, probe: fleetJoin.PeerProbe | null, now: number, systemId: string | null): boolean {
  if (!mark || mark.mode !== 'stream' || mark.phase !== 'stopped' || handoverNoAddress(mark) || mark.rejoinCancelledAt) return false;
  if (!probe || probe.kind !== 'writable' || (probe.gen?.generation ?? 0) < (mark.generation ?? Infinity)) return false;
  if (systemId !== null && probe.systemId !== systemId) return false;
  if (probe.receiveMark !== false) return false;
  return !mark.rejoinTriedAt || now - mark.rejoinTriedAt >= SWITCH_TIMING.rejoinRetryMs;
}

/** A join code for another database of this bot, from its registered address and this machine's own logins. */
export function composeJoinCode(instance: InstanceConfig, target: { host: string; port: number; cert: string; machine: string }): { ok: true; text: string; code: JoinCode } | { ok: false; error: string } {
  const db = instance.fleetDb;
  if (!db) return { ok: false, error: 'this instance holds no main database' };
  const own = instance.fleetLogin?.password;
  if (!own) return { ok: false, error: "this machine's own login to the other databases is not stored" };
  const app = managedDbPassword(instance);
  if (!app.ok) {
    return { ok: false, error: app.why === 'lost' ? "the managed database's password on record no longer decrypts" : "the managed database's password is not on record (a join code or Enable records it from a Database URL whose password this database accepts)" };
  }
  const password = app.password;
  let fp: string;
  try { fp = certFingerprint(target.cert); } catch { return { ok: false, error: 'the registered certificate does not read' }; }
  const code: JoinCode = { v: 1, host: target.host, port: target.port, db: db.db, fp, machine: machineText(target.machine), repl: { user: copyLogin(instance.id), password: own }, app: { user: db.user, password } };
  return { ok: true, text: encodeJoinCode(code), code };
}

/** Whether a recorded certificate is the one a join code names (D56); one that does not read is not. */
function sameCert(pem: string, fp: string): boolean {
  try { return certFingerprint(pem).toLowerCase() === fp.toLowerCase(); } catch { return false; }
}

/**
 * The code to reach another database of this bot: the old main's own code when the target is formerMain and has no
 * recorded certificate or the one that code names (J14); else composed from the recorded certificate (D56).
 */
export function peerCode(instance: InstanceConfig, target: { host: string; port: number; cert: string; machine: string }): { ok: true; text: string; code: JoinCode } | { ok: false; error: string } {
  const fm = instance.fleetDb?.formerMain;
  if (fm && fm.host === target.host && fm.port === target.port) {
    const d = decodeJoinCode(fm.code);
    if (d.ok && (!target.cert || sameCert(target.cert, d.code.fp))) return { ok: true, text: fm.code, code: d.code };
  }
  return composeJoinCode(instance, target);
}

// ─── Lane plumbing ───

export type LaneOutcome = {
  success: boolean; text: string; status?: number; needsConfirm?: boolean; confirmFlag?: 'confirmUnchecked'; moveCode?: string; file?: string;
  /** Run the main here again's question names this dump ('' for none); a confirm must send it back. */
  confirmDump?: string;
  /** Cancel of a push: what the question says was read there; a confirm must send it back. */
  confirmRead?: string;
  /** The steps that run once the op lock is released (a Running order, a rejoin): their outcome replaces this one. */
  after?: () => Promise<LaneOutcome>;
};

const settle = async (r: LaneOutcome): Promise<LaneOutcome> => (r.after ? r.after() : r);

const refusal = (text: string, status = 409): LaneOutcome => ({ success: false, text, status });
/** The refusal of a lane that found no record of its bot before it changed anything: 503 while the list of bots cannot be read. */
export const noBotRefusal = (): LaneOutcome => {
  const r = containerManager.noBot();
  return refusal(r.error, r.status);
};
/** Run the main here again's op name. */
export const RUN_AGAIN_OP = 'run-again';
const opName = (op: string) => (op === RUN_AGAIN_OP ? 'running the main here again' : op);
const busyText = (op: string) => `Operation '${opName(op)}' is running on this bot; wait for it to finish${NOTHING}`;
const laneError = (op: string, err: unknown) => (op === RUN_AGAIN_OP ? `Running the main here again stopped on an unexpected error: ${errText(err)}` : `The ${op} stopped on an unexpected error: ${errText(err)}`);
const SLOT_BUSY = `A backup or restore operation is in progress on this database; wait for it to finish${NOTHING}`;

/**
 * Runs one lane under the bot's op lock. admit() marks the point after which the route has answered "accepted": an
 * outcome before it is the route's answer; after it, onDone gets the outcome.
 */
export async function startLane(botId: string, op: string, fn: (admit: () => void) => Promise<LaneOutcome>, onDone: (r: LaneOutcome) => void): Promise<{ accepted: true } | LaneOutcome> {
  if (containerManager.isShuttingDown()) return refusal(containerManager.SHUTDOWN_REFUSAL, 503);
  const busy = containerManager.isBotBusy(botId);
  if (busy) return refusal(busyText(busy));
  const fault = containerManager.operationFault();
  if (fault) return refusal(fault, 503);
  const migrating = containerManager.migrateRefusal(botId, 'db') ?? containerManager.keptOpRefusal(botId, 'db') ?? containerManager.migrationHoldRefusal(botId);
  if (migrating) return refusal(migrating.error);
  let admitted = false;
  let answer!: (r: { accepted: true } | LaneOutcome) => void;
  const answered = new Promise<{ accepted: true } | LaneOutcome>(resolve => { answer = resolve; });
  containerManager.withExternalBotOp(botId, op, () => fn(() => { if (!admitted) { admitted = true; answer({ accepted: true }); } }))
    .then(settle)
    .then(r => (admitted ? onDone(r) : answer(r)))
    .catch(err => {
      const r = { success: false, text: laneError(op, err), status: 500 };
      if (admitted) onDone(r); else answer(r);
    });
  return answered;
}

/** Runs a lane without a route (tests and the tick): the outcome at its end. */
export async function runLane(botId: string, op: string, fn: (admit: () => void) => Promise<LaneOutcome>): Promise<LaneOutcome> {
  if (containerManager.isShuttingDown()) return refusal(containerManager.SHUTDOWN_REFUSAL, 503);
  const busy = containerManager.isBotBusy(botId);
  if (busy) return refusal(busyText(busy));
  const fault = containerManager.operationFault();
  if (fault) return refusal(fault, 503);
  const migrating = containerManager.migrateRefusal(botId, 'db') ?? containerManager.keptOpRefusal(botId, 'db') ?? containerManager.migrationHoldRefusal(botId);
  if (migrating) return refusal(migrating.error);
  try {
    return await settle(await containerManager.withExternalBotOp(botId, op, () => fn(() => undefined)));
  } catch (err) {
    return { success: false, text: laneError(op, err), status: 500 };
  }
}

/**
 * H29 to H31 and their kin: the restore notice (memory or registry) and the read-only layer, read live. `refused` is
 * the clause that names what was refused ("the hand-over was refused").
 */
export function noticeRefusal(botId: string, refused: string): string | null {
  const file = fleetBackup.shownRestoreNoticeFile(botId);
  return file ? `A restore of ${file} has not finished cleanly (its notice is on the Database screen), so ${refused} and nothing was changed: the database would move in that state. Restore a dump again, or dismiss the notice, first.` : null;
}

export async function switchAdmissionNotice(botId: string, refused: string, opts: { skipNotice?: boolean } = {}): Promise<string | null> {
  if (!opts.skipNotice) {
    const notice = noticeRefusal(botId, refused);
    if (notice) return notice;
  }
  const db = containerManager.getBot(botId)?.fleetDb;
  const unread = db ? null : containerManager.registryFault();
  if (unread) return `The manager could not read whether the bot's database is READ-ONLY (${unread.replace(/\.$/, '')}), so ${refused} and nothing was changed`;
  if (!db) return null;
  return fenceRefusal(await dbLogin.readWriteFence({ container: db.containerName, user: db.user }), refused);
}

type FenceRead = Awaited<ReturnType<typeof dbLogin.readWriteFence>>;

/** Why a lane that a write fence stops is refused; null when none is on. */
function fenceRefusal(fence: FenceRead, refused: string): string | null {
  if (!fence.ok) return `The manager could not read whether the bot's database is READ-ONLY (${fence.error}), so ${refused} and nothing was changed`;
  if (!fence.on) return null;
  const w = maintenance.fenceWords(fence);
  const remedy = w.remedy ? `; ${w.remedy}` : '';
  return w.owned
    ? `The bot's database is READ-ONLY under ${w.state}, so ${refused} and nothing was changed${remedy}`
    : `The bot's database is READ-ONLY, and ${w.state}. ${ucFirst(refused)} and nothing was changed${remedy}`;
}

/** What a reply says of a write fence that a raise passed: '' when none is on. */
function fenceLeftText(fence: FenceRead): string {
  if (!fence.ok || !fence.on) return '';
  const w = maintenance.fenceWords(fence);
  return ` This database is READ-ONLY${w.owned ? ` under ${w.state}` : `, and ${w.state}`}, so Running is refused until that is lifted. ${w.retry ?? "A restore of a dump with the bot in Maintenance or Off lifts it, and replaces the data with the dump's"}.`;
}

/** A raise that passes a write fence: for a recorded move beside which nothing else here lifts one. */
const raisePastFence = (t: Target, db: string, sql: string): Promise<Guarded> =>
  loginSql(t, dbLogin.metaPsql(t.container, db, sql, { stdin: true, exempt: true }), SWITCH_TIMING.readMs);

export { handedOverNoAddress, handoverNoAddress };

/** What docker shows after a stop of the main's database: stopped, running, or no answer (null). */
export type DbStop = { runs: false } | { runs: true | null; error: string };

/** The main's database stopped when docker does not read it stopped, then read back; a failed stop command is the error. */
export async function stopAndReadDb(botId: string, container: string): Promise<DbStop> {
  let error = '';
  if (await dbLogin.sidecarRunning(container) !== false) {
    const r = await containerManager.stopFleetDbSidecar(botId);
    if (!r.success) error = r.error || 'no reason given';
  }
  const down = await dbLogin.sidecarRunning(container);
  if (down === false) return { runs: false };
  return { runs: down, error: error || (down ? 'the stop command reported no error' : 'docker did not say whether it still runs') };
}

export type WaitingFinish = { state: 'none' | 'finished' } | { state: 'open'; db: boolean | null; app: boolean | null } | { state: 'failed'; error: string };

export const sentence = (text: string) => (/[.?!]$/.test(text) ? text : `${text}.`);
/** A refusal's text without its claim that nothing was changed, for a reply that goes on to say what was. */
export const withoutNothing = (text: string) => text.replace(/(;|, so|,? and|,) nothing (else )?was changed\.?|(?<=[.?!]) Nothing (else )?was changed\./g, '');

/**
 * A waiting stream record with no address is saved as stopped when docker shows the database and the bot stopped.
 * Docker's answer is all this knows: not which lane stopped them. No lane runs while the caller holds the bot.
 */
export async function finishWaitingHandover(botId: string): Promise<WaitingFinish> {
  const inst = containerManager.getBot(botId);
  const h = inst?.fleetDb?.handover;
  if (!inst?.fleetDb || !h || !handoverNoAddress(h) || h.phase !== 'waiting') return { state: 'none' };
  const db = await dbLogin.sidecarRunning(inst.fleetDb.containerName);
  const app = await containerManager.appContainerRunning(botId, inst.sanitizedName);
  if (db !== false || app !== false) return { state: 'open', db, app };
  const error = saveSwitch(botId, { handover: { ...h, phase: 'stopped' } });
  return error ? { state: 'failed', error } : { state: 'finished' };
}

/** The main's database stopped and read back as stopped; the reason when it is not. */
export async function stopMainDb(botId: string, container: string): Promise<string | null> {
  if (await dbLogin.sidecarRunning(container) !== false) {
    const r = await containerManager.stopFleetDbSidecar(botId);
    if (!r.success) return r.error || 'no reason given';
  }
  const down = await dbLogin.sidecarRunning(container);
  return down === false ? null : down === true ? 'it still runs after the stop' : 'docker did not say whether it still runs';
}

/** H-a's checks shared by the lanes that start from a main; null admits. */
export function mainAdmission(inst: InstanceConfig, need: { replication: boolean; noun: string; resume?: (h: FleetDbHandover) => boolean; allowPushBroken?: boolean }): string | null {
  const db = inst.fleetDb;
  if (!db || db.retiringAt) return `This instance holds no main database, so there is nothing to ${need.noun}${NOTHING}`;
  if (need.replication && !db.replication) return `Replication is not enabled on this database, so no copy follows it; enable it and add a live copy first${NOTHING}`;
  if (inst.fleetDbReplica) return `This instance also holds a live copy; remove it first${NOTHING}`;
  if (inst.fleetDbReplicaSeed) return `A live copy seed is recorded on this instance; wait for it or dismiss it first${NOTHING}`;
  if (db.receive) return `This database is waiting to receive a main from another machine; Stop receiving first${NOTHING}`;
  if (db.replacedBy) return `Another database replaced this one as the main; ${waysText(inst)}${NOTHING}`;
  if (db.mainConflict) return `Two databases accept writes as the main; choose one first: ${waysText(inst)}${NOTHING}`;
  if (db.pushBroken && !need.allowPushBroken) return `A push into this database did not finish; restore the dump ${db.pushBroken.safetyDump} or receive a push again first${NOTHING}`;
  if (db.handover && !need.resume?.(db.handover)) {
    if (db.handover.mode === 'stream' && db.handover.phase === 'waiting') {
      return `A hand-over to ${db.handover.machine || 'another machine'} is recorded; press Hand over with that copy, or Cancel the hand-over${NOTHING}`;
    }
    return `A move of this database is already recorded (${moveModeText(db.handover)}); finish it or Cancel it first${NOTHING}`;
  }
  const fault = containerManager.registryFault();
  if (fault) return fault;
  return null;
}

/** What the maintenance record says about why the bot gave no held answer. */
function noAnswerReason(inst: InstanceConfig): string {
  const rec = maintenance.maintenanceOf(inst);
  if (rec.hook === 'missing') return 'its build has no maintenance hook';
  if (rec.hook === 'none') return 'this app declares no maintenance hook';
  return rec.hookError || rec.lastError || 'it did not answer';
}

/** H-c: maintenance proven, the save order's verdict (decision 6), the held answer, then the read-only layer. */
export async function provenMaintenance(botId: string, noun: Noun, confirm: boolean): Promise<LaneOutcome | null> {
  const proof = await maintenance.requireMaintenance(botId, 'database');
  if (!proof.ok) return refusal(`The ${noun} was refused and nothing was changed: ${proof.error}`);
  const inst = containerManager.getBot(botId);
  if (!inst?.fleetDb) return refusal(`The ${noun} was refused and nothing was changed: ${containerManager.noBotText()}`, containerManager.noBot().status);
  const saveOrder = maintenance.declaresSaveOrder(inst);
  const mode = inst.fleetDb?.handover?.mode ?? null;
  if (saveOrder) {
    const db = inst.fleetDb;
    const read = await maintenance.readSaveRows({ container: db.containerName, user: db.user }, db.db);
    if (!read.ok) return refusal(`The ${noun} was refused and nothing was changed: the manager could not read whether every bot process saved what it held (${read.error}). Try again.`);
    const save = saveVerdict(read.rows, maintenance.maintenanceOf(inst), noun, mode);
    if ('refuse' in save) return refusal(save.refuse);
  }
  const held = heldVerdict(proof.held, confirm, noun, noAnswerReason(inst), saveOrder, mode);
  if ('refuse' in held) return refusal(held.refuse);
  if ('ask' in held) return { success: false, text: held.ask, needsConfirm: true, status: 409 };
  const fence = await switchAdmissionNotice(botId, `the ${noun} was refused`, { skipNotice: true });
  return fence ? refusal(fence) : null;
}

function saveSwitch(botId: string, patch: Parameters<typeof containerManager.updateInstanceFleetDbSwitch>[1]): string | null {
  try {
    containerManager.updateInstanceFleetDbSwitch(botId, patch);
    return null;
  } catch (err) {
    return errText(err);
  }
}

const NOTREC_TAIL = (e: string) => ` The manager could not record this (${e}); choose the same action again to finish recording it.`;

/**
 * Stops the bot for a lane whose end tells the operator that Running starts it: the mark is saved before the stop, and
 * taken back when no stop ran. An Off bot takes no mark: Running starts it anyway. notSent: nothing was sent to the bot.
 */
export async function stopBotForLane(botId: string, op: string): Promise<{ success: boolean; error?: string; notSent?: boolean }> {
  const inst = containerManager.getBot(botId);
  if (!inst && containerManager.registryFault()) return { success: false, notSent: true, error: `the manager could not record that it stops the bot: ${containerManager.faultReason('Bot not found')}` };
  const kept = !inst || inst.laneStoppedAt !== undefined || maintenance.maintenanceOf(inst).state === 'off';
  const unsaved = kept ? null : saveSwitch(botId, { laneStoppedAt: new Date().toISOString() });
  if (unsaved) return { success: false, notSent: true, error: `the manager could not record that it stops the bot: ${unsaved}` };
  const r = await containerManager.stopBotInOp(botId, op);
  const notSent = !r.success && (r.error === 'Bot is not running' || r.error === containerManager.STOP_UNSEEN);
  if (notSent && !kept) {
    const left = saveSwitch(botId, { laneStoppedAt: null });
    if (left) console.error(`[Switch] ${botId}: the mark that a lane stopped the bot could not be removed although no stop ran: ${left}`);
  }
  return { ...r, ...(notSent ? { notSent } : {}) };
}

/** What starts the bot here once the main serves again: Running alone, or Start too when no lane stopped the bot. */
export async function startHere(botId: string): Promise<string> {
  const inst = containerManager.getBot(botId);
  const starts = !!inst && (maintenance.maintenanceOf(inst).state === 'off' || inst.laneStoppedAt !== undefined
    || await containerManager.appContainerRunning(botId) === true);
  return starts ? 'choose Running on the State screen to start the bot here' : 'choose Running on the State screen, then press Start on the bot screen if the bot is still stopped';
}

// ─── O1 Hand over ───

const SLOT_READ = (slot: string) => `SELECT coalesce((SELECT s.active::text || '|' || coalesce(r.state, '') || '|' || coalesce(r.replay_lsn::text, '')
  FROM pg_replication_slots s LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid WHERE s.slot_name = ${sqlLiteral(slot)}), 'absent');`;
const ADDRESS_OF_SLOT = (slot: string) => `SELECT coalesce((SELECT 'addr|' || host || '|' || port || '|' || machine || '|' || replace(cert, E'\\n', '~')
  FROM smdb_manager.addresses WHERE slot = ${sqlLiteral(slot)}), 'addr|');`;

type SlotFacts = { active: boolean; state: string; replay: bigint | null };

function parseSlot(line: string): SlotFacts | 'absent' | null {
  if (line === 'absent') return 'absent';
  const [active, state, replay] = line.split('|');
  if (active !== 'true' && active !== 'false') return null;
  return { active: active === 'true', state: state || '', replay: lsnToBigInt(replay) };
}

const DELETE_ROW_SQL = 'DELETE FROM smdb_manager.handover;\nSELECT pg_current_wal_lsn();';

type ReplayProof = { seen: true } | { seen: false; behind: string; state: string };

/** Whether the copy on this slot replayed past lsn (D43): read every pollMs, at most catchUpMs. */
async function replayProof(t: Target, db: string, slot: string | undefined, lsn: bigint): Promise<ReplayProof> {
  const deadline = Date.now() + SWITCH_TIMING.catchUpMs;
  let last: SlotFacts | null = null;
  for (;;) {
    if (slot && SLOT_RE.test(slot)) {
      const s = await clusterSql(t, SLOT_READ(slot));
      const facts = s.ok ? parseSlot(lastLine(s.stdout)) : null;
      if (facts && facts !== 'absent') {
        last = facts;
        if (facts.replay !== null && facts.replay >= lsn) return { seen: true };
      }
    }
    if (Date.now() >= deadline) {
      return {
        seen: false,
        behind: last?.replay != null ? (lsn - last.replay).toString() : 'an unknown number of',
        state: last ? (last.active ? last.state || 'no state' : 'not connected') : 'not read',
      };
    }
    await pause(SWITCH_TIMING.pollMs);
  }
}

/** The hand-over row's delete and its WAL position; lsn null when the table is missing (nothing to replay). */
async function deleteHandoverRow(t: Target, db: string): Promise<{ ok: true; lsn: bigint | null } | { ok: false; error: string }> {
  const del = await metaSql(t, db, DELETE_ROW_SQL);
  if (!del.ok) return missingTable(del.stderr) ? { ok: true, lsn: null } : { ok: false, error: failText(del) };
  const lsn = lsnToBigInt(lastLine(del.stdout));
  return lsn === null ? { ok: false, error: `the delete answered '${lastLine(del.stdout)}'` } : { ok: true, lsn };
}

function parseAddress(line: string): { host: string; port: number; machine: string; cert: string } | null {
  const parts = line.split('|');
  if (parts[0] !== 'addr' || parts.length < 5) return null;
  const port = Number(parts[2]);
  if (!parts[1] || !Number.isInteger(port)) return null;
  return { host: parts[1], port, machine: parts[3], cert: parts.slice(4).join('|').replace(/~/g, '\n') };
}

export async function handOverMain(botId: string, slot: string, confirm: boolean, admit: () => void = () => undefined): Promise<LaneOutcome> {
  const inst = containerManager.getBot(botId);
  if (!inst) return noBotRefusal();
  if (!SLOT_RE.test(slot)) return refusal(`No copy uses the slot ${slot} any more; open the Database screen again and pick a copy that is streaming`);
  const resumeOf = (h: FleetDbHandover) => h.mode === 'stream' && h.phase === 'waiting' && h.slot === slot;
  const admission = mainAdmission(inst, { replication: true, noun: 'hand over', resume: resumeOf });
  if (admission) return refusal(admission);
  const notice = noticeRefusal(botId, 'the hand-over was refused');
  if (notice) return refusal(notice);
  if (!claimFleetBackupBusy(botId)) return refusal(containerManager.isShuttingDown() ? containerManager.SHUTDOWN_REFUSAL : SLOT_BUSY, containerManager.isShuttingDown() ? 503 : 409);
  try {
    return await handOverLocked(botId, slot, confirm, admit);
  } finally {
    releaseFleetBackupBusy(botId);
  }
}

/**
 * Receive under a waiting stream record with no address while the database or the bot runs: when the bot's login reads
 * blocked and the copy's slot is not connected, the bot and the database are stopped and the record is saved as
 * stopped. Nothing else is written: no row delete, no generation, no switch notice, no clear.
 */
export async function finishUnconnectedHandover(botId: string, open: { db: boolean | null; app: boolean | null }): Promise<{ ok: true; note: string } | { ok: false; text: string; status?: number }> {
  const inst = containerManager.getBot(botId);
  const db = inst?.fleetDb;
  const h = db?.handover;
  const no = (text: string, status?: number) => ({ ok: false as const, text, ...(status ? { status } : {}) });
  if (!db || !h) return no(`Receiving was refused and nothing was changed: ${containerManager.registryFault() ?? 'the hand-over is no longer recorded.'}`, containerManager.registryFault() ? 503 : undefined);
  const machine = h.machine || 'another machine';
  const lead = `Receiving was refused and nothing was changed: the hand-over to ${machine} did not finish`;
  if (open.db === null) return no(`${lead}, and docker did not say whether this database runs. Press Receive a main again.`);
  if (open.db) {
    const t = { container: db.containerName, user: db.user };
    const running = `${lead} and this database runs, and`;
    const login = await dbLogin.readBotLogin(t);
    if (!login.ok) return no(`${running} the manager can't confirm that the bot's database login is blocked (${login.error}). Press Receive a main again.`);
    if (login.login.inRecovery) return no(`${running} it is a live copy in recovery, so it is not this bot's main database.`);
    if (login.login.canLogin === null) return no(`${running} the manager can't confirm that the bot's database login is blocked (the bot's role was not found). Press Receive a main again.`);
    if (login.login.canLogin) return no(`${running} the bot's database login reads open. The manager's maintenance check blocks it within 30 seconds; then press Receive a main again.`);
    if (login.login.sessions > 0) return no(`${running} ${login.login.sessions} session(s) of the bot's database role are open. Press Receive a main again in a moment.`);
    const slot = h.slot && SLOT_RE.test(h.slot) ? await clusterSql(t, SLOT_READ(h.slot)) : null;
    const facts = slot?.ok ? parseSlot(lastLine(slot.stdout)) : null;
    if (!slot || facts === null) {
      const why = !slot ? 'the record names no slot' : slot.ok ? `the slot read answered '${lastLine(slot.stdout)}'` : failText(slot);
      return no(`${lead}, and the manager can't confirm whether its copy is connected to this database (${why}). Press Receive a main again.`);
    }
    if (facts !== 'absent' && facts.active) return no(`${lead}, and its copy is connected to this database (${facts.state || 'no state'}). Press Hand over again to finish it, or Cancel the hand-over.`);
  }
  if (!claimFleetBackupBusy(botId)) return containerManager.isShuttingDown() ? no(containerManager.SHUTDOWN_REFUSAL, 503) : no(SLOT_BUSY);
  try {
    const dbRan = open.db === true;
    const botSent = open.app !== false;
    const cause = dbRan ? ' and its copy was not connected' : '';
    const what = !dbRan ? 'the bot' : botSent ? 'the bot and this database' : 'this database';
    const sent = `Receiving was refused: the hand-over to ${machine} did not finish${cause}, so the manager sent a stop to ${what} to finish it, but`;
    const kept = 'The hand-over stays recorded as not finished; press Receive a main again.';
    if (botSent) {
      const op = containerManager.isBotBusy(botId) || 'receive';
      // Docker that did not say whether the bot runs leaves no mark: the lane cannot know that it stopped a running bot.
      const r: { success: boolean; error?: string; notSent?: boolean } = open.app ? await stopBotForLane(botId, op) : await containerManager.stopBotInOp(botId, op);
      if (!r.success && (r.error === containerManager.STOP_UNSEEN || r.notSent && r.error !== 'Bot is not running')) return no(`${lead}${dbRan ? `${cause}, but` : ', and'} the stop of the bot did not run (${r.error}). Press Receive a main again.`);
      if (!r.success && r.error !== 'Bot is not running') return no(`Receiving was refused: the hand-over to ${machine} did not finish${cause}, so the manager sent a stop to the bot to finish it, but that stop failed (${r.error || 'no reason given'}). ${kept}`);
    }
    if (dbRan) {
      const stop = await stopAndReadDb(botId, db.containerName);
      if (stop.runs !== false) return no(`${sent} ${stop.runs ? `the database still runs (${stop.error})` : `the manager can't confirm that the database stopped (${stop.error})`}. ${kept}`);
    } else {
      const runs = await dbLogin.sidecarRunning(db.containerName);
      if (runs !== false) return no(`${sent} ${runs ? 'this database runs now' : 'docker did not say whether this database is still stopped'}. ${kept}`);
    }
    const app = await containerManager.appContainerRunning(botId, inst.sanitizedName);
    if (app !== false) return no(`${sent} ${app ? 'the bot still runs' : 'docker did not say whether the bot runs'}. ${kept}`);
    const error = saveSwitch(botId, { handover: { ...h, phase: 'stopped' } });
    if (error) {
      const shown = !dbRan ? 'it and this database' : botSent ? 'both' : 'it and the bot';
      return no(`Receiving was refused: the manager stopped ${what} under the unfinished hand-over to ${machine}${dbRan ? ', whose copy was not connected,' : ''} and docker shows ${shown} stopped, but the hand-over could not be saved as finished (${error}). Press Receive a main again.`);
    }
    return { ok: true, note: dbRan
      ? ` The hand-over to ${machine} is now recorded as finished: its copy was not connected, and the manager stopped ${what} first.`
      : ` The hand-over to ${machine} is now recorded as finished: the manager stopped the bot, and docker showed this database stopped.` };
  } finally {
    releaseFleetBackupBusy(botId);
  }
}

async function handOverLocked(botId: string, slot: string, confirm: boolean, admit: () => void): Promise<LaneOutcome> {
  const inst = containerManager.getBot(botId)!;
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  const resuming = !!db.handover;
  // A resumed press that started a database docker read as stopped stops it again when it refuses before the row write.
  let startedHere = false;
  const back = async (out: LaneOutcome): Promise<LaneOutcome> => {
    if (!startedHere) return out;
    const stop = await stopAndReadDb(botId, db.containerName);
    if (stop.runs === false) return out;
    const shown = stop.runs
      ? ` This database was started for the hand-over and did not stop again (${stop.error}); it runs.`
      : ` This database was started for the hand-over, and the manager can't confirm that it stopped again (${stop.error}).`;
    return { ...out, text: `${sentence(withoutNothing(out.text))}${shown}` };
  };
  if (resuming) {
    const ran = await dbLogin.sidecarRunning(db.containerName);
    if (ran !== true) {
      startedHere = ran === false;
      const up = await containerManager.startFleetDbSidecar(botId, { handedOver: true });
      if (!up.success) return back(refusal(`The hand-over was refused and nothing was changed: the database did not start (${up.error})`));
    }
  }
  const proven = await provenMaintenance(botId, 'hand-over', confirm);
  if (proven) return back(proven);

  const slotRead = await clusterSql(t, SLOT_READ(slot));
  if (!slotRead.ok) return back(refusal(`The manager could not read this database's copies (${failText(slotRead)})${NOTHING}`));
  const addressRead = await metaSql(t, db.db, ADDRESS_OF_SLOT(slot));
  if (!addressRead.ok && !missingTable(addressRead.stderr)) return back(refusal(`The manager could not read this database's copies (${failText(addressRead)})${NOTHING}`));
  const firstLine = (text: string) => text.split('\n').map(l => l.trim()).find(Boolean) ?? '';
  let slotLine = firstLine(slotRead.stdout);
  let slotFacts = parseSlot(slotLine);
  // The copy can reconnect only while this database is up, so a press that started it waits for the slot before it refuses.
  const reconnectBy = Date.now() + SWITCH_TIMING.catchUpMs;
  while (startedHere && slotFacts !== null && slotFacts !== 'absent' && !(slotFacts.active && slotFacts.state === 'streaming') && Date.now() < reconnectBy) {
    await pause(SWITCH_TIMING.pollMs);
    const again = await clusterSql(t, SLOT_READ(slot));
    if (!again.ok) return back(refusal(`The manager could not read this database's copies (${failText(again)})${NOTHING}`));
    slotLine = firstLine(again.stdout);
    slotFacts = parseSlot(slotLine);
  }
  if (slotFacts === null) return back(refusal(`The manager could not read this database's copies (the slot read answered '${slotLine}')${NOTHING}`));
  if (slotFacts === 'absent') return back(refusal(`No copy uses the slot ${slot} any more; open the Database screen again and pick a copy that is streaming${NOTHING}`));
  const address = addressRead.ok ? parseAddress(firstLine(addressRead.stdout)) : null;
  const machine = address ? machineText(address.machine) : slot;
  if (!slotFacts.active || slotFacts.state !== 'streaming') {
    return back(refusal(`The copy ${machine} is not streaming from this database now (${slotFacts.active ? slotFacts.state || 'no state' : 'not connected'}), so it cannot prove it holds every change; start it on its machine and try again${NOTHING}`));
  }
  await ensureMainGeneration(botId);
  const own = await ownGeneration(t, db.db);
  if (!own.ok) return back(refusal(`The manager could not read this database's copies (${own.error})${NOTHING}`));
  const target = (own.row?.generation ?? 0) + 1;
  // D66: H-a refused receive and pushBroken, so a row standing now is left over; H-g's proof covers its removal.
  const left = await removeStaleMark(t, () => true);
  if (!left.ok) return back(refusal(`A receive mark that no receive or unfinished push on this machine stands for could not be removed (${left.error}), and ${machine} would refuse to take over while it stands, so the hand-over was refused; nothing was changed`));
  if (left.removed) {
    staleMarkLogged.delete(botId);
    staleMarkRemoved(inst.displayName);
  }

  const mark: FleetDbHandover = {
    mode: 'stream', slot, machine, ...(address ? { host: address.host, port: address.port, cert: address.cert } : {}),
    generation: target, phase: 'waiting', at: new Date().toISOString(),
  };
  const noRec = saveSwitch(botId, { handover: mark });
  if (noRec) return back(refusal(left.removed
    ? `The hand-over could not be recorded (${noRec}); a left-over receive mark was removed before it, and nothing else was changed`
    : `The hand-over could not be recorded (${noRec}), so nothing was changed`));
  admit();

  // H32, H33: the main returns to service only once the copy replayed the row's delete.
  const undo = async (text: string, cause: string, login?: string): Promise<LaneOutcome> => {
    const del = await deleteHandoverRow(t, db.db);
    const proof: ReplayProof = del.ok && del.lsn !== null ? await replayProof(t, db.db, slot, del.lsn) : { seen: true };
    if (del.ok && !proof.seen && login) {
      return refusal(`${cause}; the hand-over row was deleted here, but the copy ${machine} has not confirmed that it dropped it (${proof.behind} bytes behind, ${proof.state}), so the hand-over stays recorded and this database must not return to service: ${machine} could take it over as if every change were there. ${login} Press Hand over again once the copy streams, or Cancel the hand-over.`);
    }
    if (del.ok && !proof.seen) {
      return refusal(`${cause}; the hand-over row was deleted here, but the copy ${machine} has not confirmed that it dropped it (${proof.behind} bytes behind, ${proof.state}), so the hand-over stays recorded and the bot's login stays blocked: back in service, this database could be taken over by ${machine} as if every change were there. Press Hand over again once the copy streams, or Cancel the hand-over.`);
    }
    const failed = del.ok ? saveSwitch(botId, { handover: null }) : del.error;
    return refusal(failed ? `${text} Undoing it failed too (${failed}), so the hand-over stays recorded: press Hand over again, or Cancel the hand-over.` : text);
  };

  const row = await metaSql(t, db.db, `BEGIN;
${GENERATION_SCHEMA_SQL}
DELETE FROM smdb_manager.handover;
INSERT INTO smdb_manager.handover (slot, machine, generation) VALUES (${sqlLiteral(slot)}, ${sqlLiteral(machine)}, ${target});
${COPIES_SYNC_SQL}
COMMIT;
SELECT pg_current_wal_lsn();`);
  const L = row.ok ? lsnToBigInt(lastLine(row.stdout)) : null;
  if (!row.ok || L === null) {
    const error = row.ok ? `it answered '${lastLine(row.stdout)}'` : failText(row);
    return undo(`The hand-over row could not be written (${error}); the hand-over was undone and nothing else was changed`, `The hand-over row could not be written (${error})`);
  }

  const deadline = Date.now() + SWITCH_TIMING.catchUpMs;
  let last: SlotFacts | null = null;
  for (;;) {
    const login = await dbLogin.readBotLogin(t);
    const AGAIN = 'so it was undone. Choose Maintenance again, then hand over.';
    if (!login.ok || login.login.canLogin === null) {
      const cause = `The manager could not read the bot's database login during the hand-over (${login.ok ? "the bot's role was not found" : login.error})`;
      return undo(`${cause}, ${AGAIN}`, cause, "The manager can't confirm whether the bot's login is blocked now.");
    }
    if (login.login.canLogin) {
      const cause = "The bot's database login read open during the hand-over";
      // The reconciler blocks the login again and drops the block mark, so a save-order app needs Running before Maintenance.
      const again = maintenance.declaresSaveOrder(inst) ? 'so it was undone. Choose Running, then Maintenance again, then hand over.' : AGAIN;
      return undo(`${cause}, ${again}`, cause, "This lane did not block the login again; the manager's maintenance check blocks it at its next pass (every 30 seconds), since the bot's state is Maintenance or Off and cannot change while the hand-over is recorded.");
    }
    if (login.login.sessions > 0) {
      const cause = `${login.login.sessions} session(s) of the bot's database role appeared during the hand-over`;
      return undo(`${cause}, ${AGAIN}`, cause, 'The login itself read blocked; this lane did not end those sessions.');
    }
    const s = await clusterSql(t, SLOT_READ(slot));
    const facts = s.ok ? parseSlot(lastLine(s.stdout)) : null;
    if (facts && facts !== 'absent') {
      last = facts;
      if (facts.replay !== null && facts.replay >= L) break;
    }
    if (Date.now() >= deadline) {
      const behind = last?.replay != null ? (L - last.replay).toString() : 'an unknown number of';
      const state = last ? (last.active ? last.state || 'no state' : 'not connected') : 'not read';
      const within = `The copy ${machine} did not reach this database's position within ${Math.round(SWITCH_TIMING.catchUpMs / 1000)} seconds`;
      return undo(`${within} (${behind} bytes behind, ${state}); the hand-over was undone, and the database and the bot are as they were. Check the copy's link and try again.`, within);
    }
    await pause(SWITCH_TIMING.pollMs);
  }

  const app = await containerManager.appContainerRunning(botId, inst.sanitizedName);
  let stopError: string | null = null;
  if (app === true) {
    const r = await stopBotForLane(botId, 'handover');
    if (!r.success && r.error !== 'Bot is not running') stopError = r.error || 'no reason given';
  }
  if (!stopError) stopError = await stopMainDb(botId, db.containerName);
  if (stopError) {
    return refusal(`The copy holds every change, but this database did not stop (${stopError}), so the hand-over is not finished. Press Hand over again to retry the stop, or Cancel the hand-over.`);
  }
  const phaseError = saveSwitch(botId, { handover: { ...mark, phase: 'stopped' } });
  let text = `The main database on this machine is stopped, and the live copy on ${machine} holds every change it had. Open ${machine}'s manager and press Take over on the bot's Database screen. This machine rejoins as a copy of ${machine} by itself once ${machine} is the main; until then its database stays stopped, unless you Cancel the hand-over.`;
  if (!address) text += ` The copy on ${machine} has no address for other machines, so after it takes over it is the main only while it runs alone, and this machine does not rejoin it as a copy by itself. To move the main back later, press Receive a main here, then Push the main in ${machine}'s manager.`;
  if (phaseError) text += NOTREC_TAIL(phaseError);
  console.log(`[Switch] ${inst.displayName}: handed the main over to ${machine} (generation ${target} on take-over)${resuming ? ', resumed' : ''}`);
  return { success: true, text };
}

// ─── O2 Cancel ───

export async function cancelMove(botId: string, confirm: boolean, confirmRead = ''): Promise<LaneOutcome> {
  const inst = containerManager.getBot(botId);
  if (!inst) return noBotRefusal();
  const h = inst.fleetDb?.handover;
  if (!h) return refusal('No hand-over or move is recorded on this instance');
  const machine = h.machine || 'another machine';
  if (h.mode === 'push') {
    if (h.phase === 'done') return cancelFinishedPush(inst, h, confirm, confirmRead);
    return cancelPush(inst, h, confirm, confirmRead);
  }
  if (h.mode === 'file') {
    if (!confirm) return { success: false, needsConfirm: true, status: 409, text: `Cancel the move only if the backup ${h.file || ''} was not restored on another machine: if it was, two machines would each run the bot as the main. Cancel the move?` };
    const e = saveSwitch(botId, { handover: null });
    if (e) return refusal(`The move could not be cancelled: ${e}; try again.`, 500);
    return { success: true, text: `The move is cancelled; ${await startHere(botId)}.` };
  }
  if (handoverNoAddress(h)) return cancelNoAddress(botId);
  const probe = await probeTarget(inst, h);
  const p = probe.verdict;
  if (p && p.kind === 'writable' && (p.gen?.generation ?? 0) >= (h.generation ?? Infinity)) {
    const when = p.gen?.since ? utcText(Date.parse(p.gen.since)) : 'an unknown time';
    return refusal(`${machine} took over as the main on ${when}, so the hand-over can no longer be cancelled; this machine rejoins it as a copy.`);
  }
  if (!(p && p.kind === 'in-recovery') && !confirm) {
    const reason = !p ? probe.reason : p.kind === 'writable' ? `it answers as a main with generation ${p.gen?.generation ?? 0}` : 'reason' in p ? p.reason : p.kind;
    return { success: false, needsConfirm: true, status: 409, text: `The manager can't confirm whether ${machine} took over (${reason}). Cancel only if ${machine}'s manager shows its copy still following this database. If ${machine} does not receive the cancel, this database gets generation ${h.generation ?? 0}, the one a take-over there writes; if ${machine} took over or takes over later, both databases then hold that generation, and each manager blocks the bot's login on its side once it finds the other, until you choose one. Cancel the hand-over?` };
  }
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  if (await dbLogin.sidecarRunning(db.containerName) !== true) {
    const up = await containerManager.startFleetDbSidecar(botId, { handedOver: true });
    if (!up.success) return refusal(`The database did not start (${up.error}), so the hand-over is still recorded; try again.`);
  }
  const del = await deleteHandoverRow(t, db.db);
  if (!del.ok) return refusal(`The database runs, but the hand-over row could not be deleted (${del.error}), so the hand-over is still recorded; try again.`);
  const proof: ReplayProof = del.lsn !== null ? await replayProof(t, db.db, h.slot, del.lsn) : { seen: true };
  let raisedTail = '';
  if (!proof.seen) {
    const g = h.generation ?? 0;
    if (!confirm) {
      return { success: false, needsConfirm: true, status: 409, text: `This database runs again and the hand-over row is deleted here, but the copy ${machine} has not received that within ${Math.round(SWITCH_TIMING.catchUpMs / 1000)} seconds (${proof.behind} bytes behind, ${proof.state}), so the hand-over is still recorded and the bot's login stays blocked. If ${machine}'s manager presses Take over before its copy receives the cancel, it takes over as if it held every change. If you cancel anyway, this database gets generation ${g}, the one that take-over would write, so both databases would hold it, and each manager blocks the bot's login on its side once it finds the other, until you choose one. Cancel the hand-over?` };
    }
    // X16: a take-over from the row the copy kept writes this generation, so it ties with this database instead of beating it.
    const recorded = saveSwitch(botId, { switchNotice: { generation: g, machine: machineNameOf(inst), since: null, state: 'not-owed' } });
    if (recorded) console.error(`[Switch] ${inst.displayName}: the manager could not record that this cancel owes no switch notice (${recorded}); the bot may post one for generation ${g}`);
    const raised = await metaSql(t, db.db, raiseSql(machineNameOf(inst), g));
    if (!raised.ok) return refusal(`This database runs and the hand-over row is deleted here, but ${notRaised(raised)}, so the hand-over is still recorded and the bot's login stays blocked; try again.`);
    raisedTail = ` The copy ${machine} had not received the cancel, so this database now holds generation ${g}, the one a take-over there would write: if ${machine} takes over, each manager blocks the bot's login on its side once it finds the other, until you choose one.`;
  }
  const clear = saveSwitch(botId, { handover: null });
  return { success: true, text: `The hand-over is cancelled: this database runs again as the main, with the bot's login still blocked. ${ucFirst(await startHere(botId))}.${raisedTail}${clear ? NOTREC_TAIL(clear) : ''}` };
}

/**
 * Cancel for a copy this manager cannot read, in either phase: the record clears only once the copy's slot replayed
 * the row's delete, which a copy that took over never does. The generation and the switch notice are never written.
 */
async function cancelNoAddress(botId: string): Promise<LaneOutcome> {
  const db = containerManager.getBot(botId)!.fleetDb!;
  const file = db.pushBroken ? null : fleetBackup.shownRestoreNoticeFile(botId);
  if (file) return refusal(`A restore of ${file} has not finished cleanly (its notice is on the Database screen), so the hand-over was not cancelled and nothing was changed: this database would run as the main in that state. Dismiss the notice to keep the restored data, then cancel the hand-over again.`);
  const machine = db.handover?.machine || 'another machine';
  const finish = await finishWaitingHandover(botId);
  if (finish.state === 'failed') return refusal(`The hand-over was not cancelled and nothing was changed: docker shows this database and the bot stopped, but the manager could not save the hand-over to ${machine} as finished (${finish.error}); try again.`);
  const out = await cancelByReplay(botId);
  if (finish.state !== 'finished' || out.success) return out;
  return { ...out, text: `${out.text} The hand-over to ${machine} is now recorded as finished: docker showed this database and the bot stopped.` };
}

async function cancelByReplay(botId: string): Promise<LaneOutcome> {
  const db = containerManager.getBot(botId)?.fleetDb;
  const h = db?.handover;
  if (!db || !h) return refusal(`The hand-over was not cancelled: ${containerManager.registryFault() ?? 'it is no longer recorded.'}`, containerManager.registryFault() ? 503 : 409);
  const machine = h.machine || 'another machine';
  if (db.receive) return refusal('This database is waiting to receive a main; Stop receiving first, then cancel the hand-over.');
  if (db.pushBroken) return refusal(`A push replaced this database and did not finish, so it is no longer the database that was handed over; press Receive a main again so ${machine} can push again. If ${machine} is lost for good, press Run the main here again, which restores the dump ${db.pushBroken.safetyDump} first.`);
  const t = { container: db.containerName, user: db.user };
  // started: this press may stop the database again. Under a waiting record that needs docker to have read it stopped.
  let started = false;
  let unread = false;
  const dbNow = async (): Promise<string> => {
    if (unread) return 'and the manager left the database as it is: docker did not say whether it ran before this press';
    if (!started) return 'and the database runs as it did before this press';
    const stop = await stopAndReadDb(botId, db.containerName);
    return stop.runs === false ? 'and the database is stopped again' : stop.runs ? `and the database still runs (${stop.error})` : `and the manager can't confirm whether the database still runs (${stop.error})`;
  };
  try {
    const ran = await dbLogin.sidecarRunning(db.containerName);
    if (ran !== true) {
      started = ran === false || h.phase === 'stopped';
      unread = !started;
      const up = await containerManager.startFleetDbSidecar(botId, { handedOver: true });
      if (!up.success) {
        if (unread) return refusal(`The database did not start (${up.error}), so the hand-over is still recorded, ${await dbNow()}; try again.`);
        const stop = await stopAndReadDb(botId, db.containerName);
        const shown = stop.runs === false ? '' : stop.runs ? `, and its container still runs (${stop.error})` : `, and the manager can't confirm whether its container runs (${stop.error})`;
        return refusal(`The database did not start (${up.error}), so the hand-over is still recorded${shown}; try again.`);
      }
    }
    const del = await deleteHandoverRow(t, db.db);
    if (!del.ok) {
      return refusal(started || unread
        ? `The hand-over row could not be deleted (${del.error}), so the hand-over is still recorded, ${await dbNow()}; try again.`
        : `The database runs, but the hand-over row could not be deleted (${del.error}), so the hand-over is still recorded; try again.`);
    }
    const proof = del.lsn !== null ? await replayProof(t, db.db, h.slot, del.lsn) : null;
    if (proof?.seen) {
      const clear = saveSwitch(botId, { handover: null });
      return { success: true, text: `The hand-over is cancelled: this database runs again as the main, with the bot's login still blocked. ${ucFirst(await startHere(botId))}.${clear ? NOTREC_TAIL(clear) : ''}` };
    }
    const sent = proof
      ? `, and its copy did not receive the cancel within ${Math.round(SWITCH_TIMING.catchUpMs / 1000)} seconds (${proof.behind} bytes behind, ${proof.state}).`
      : ', and this database holds no hand-over table, so no cancel was sent to its copy.';
    const back = (containerManager.getBot(botId)?.fleetDb?.handover ?? h).phase === 'waiting'
      ? `If ${machine}'s manager shows it as the main, move the main back: press Receive a main here, which first stops this database and the bot when ${machine}'s copy is not connected; then Push the main there. If it shows its copy still following this database, start that copy and press Cancel the hand-over again; while this database runs and the copy streams, Hand over again finishes the hand-over instead. If ${machine} is lost for good, press Run the main here again.`
      : `If ${machine}'s manager shows it as the main, move the main back: press Receive a main here, then Push the main there. If it shows its copy still following this database, start that copy and press Cancel the hand-over again. If ${machine} is lost for good, press Run the main here again.`;
    return refusal(`The manager can't confirm whether ${machine} took over: ${machine} registered no address, so this manager cannot read it${sent} The hand-over stays recorded, the bot's login stays blocked, this database's generation was not changed, ${await dbNow()}. ${back}`);
  } catch (err) {
    const recorded = !!containerManager.getBot(botId)?.fleetDb?.handover;
    const unread = recorded ? null : containerManager.registryFault();
    if (unread) return { success: false, status: 500, text: `The cancel stopped on an unexpected error (${errText(err)}); the manager can't confirm whether the hand-over is still recorded (${unread.replace(/\.$/, '')}), ${await dbNow()}.` };
    return { success: false, status: 500, text: `The cancel stopped on an unexpected error (${errText(err)}); ${recorded ? `the hand-over is still recorded, ${await dbNow()}` : 'the hand-over is no longer recorded'}.` };
  }
}

/** The steps of a push, each a throwaway client container of its own name. */
export const PUSH_STEPS = ['probe', 'create', 'meta', 'push', 'counts', 'sums', 'cap', 'commit', 'last', 'last-meta'] as const;
export type PushStep = (typeof PUSH_STEPS)[number];
export const pushStepContainer = (inst: InstanceConfig, step: PushStep): string => `${inst.sanitizedName}-fleet-move-${step}`;

/**
 * The step containers of this bot's push removed: one outlives a manager that died, with its whole script, and could
 * still commit. The caller holds the bot's op lock, so no push runs. Why they may still stand, or null.
 */
export async function stopPushSteps(inst: InstanceConfig): Promise<string | null> {
  const names = PUSH_STEPS.map(step => pushStepContainer(inst, step));
  const standing = async (): Promise<string[] | string> => {
    const r = await runGuarded('docker', ['ps', '-a', '--format', '{{.Names}}'], { timeoutMs: SWITCH_TIMING.readMs });
    if (!r.ok) return `docker did not list the containers: ${failText(r)}`;
    const all = r.stdout.split(/[\s,]+/);
    return names.filter(n => all.includes(n));
  };
  const found = await standing();
  if (typeof found === 'string') return found;
  if (found.length === 0) return null;
  for (const name of found) await runGuarded('docker', ['rm', '-f', name], { timeoutMs: SWITCH_TIMING.readMs });
  const left = await standing();
  if (typeof left === 'string') return left;
  return left.length ? `${left.join(', ')} could not be removed` : null;
}

/** `login`: this machine's own login stands on the database that was read; `skipped`: why no probe ran. */
type TargetRead = { verdict: fleetJoin.PeerProbe | null; reason: string; fpError?: string; login?: boolean; skipped?: 'pull' | 'code' };

/** `answered`: what the receiver's database showed, whatever the push left in it; 'fenced': it runs under a write fence. */
type PushRead = { login: boolean; answered?: { main: boolean; generation: number; receiveMark: boolean | null } | 'fenced' } & (
  | { state: 'main'; generation: number; since: string | null; receiveMark: boolean | null }
  | { state: 'follows'; generation: number }
  | { state: 'unproven'; generation: number }
  | { state: 'below'; generation: number; receiveMark: boolean | null }
  | { state: 'unread'; reason: string });

/**
 * The receiver of a push, read with the join code its record keeps. The receive logins end with the Receive, so this
 * reads as this machine's own login, which the code's join login mints when the receiver does not have it yet. The
 * receiver took over only with the push's generation or a later one and the push's received row: a restore there
 * reaches that generation without the push. Its receive mark says whether another push runs or broke off in it since.
 */
async function readPushReceiver(inst: InstanceConfig, h: FleetDbHandover): Promise<PushRead> {
  const unread = (reason: string, login = false): PushRead => ({ state: 'unread', reason, login });
  const decoded = h.code ? decodeJoinCode(h.code) : null;
  if (!decoded?.ok) return unread('the record of the push holds no join code of that machine that this manager can read');
  if (h.generation === undefined) return unread('the record of the push holds no generation');
  if (!h.pushId) return unread('the record of the push holds no push id');
  const read = await readPeer(inst, decoded.code, true, h.pushId);
  const p = read.verdict;
  if (!p || (p.kind !== 'writable' && p.kind !== 'in-recovery')) return { ...unread(read.reason, !!read.login), ...(p?.kind === 'fenced' ? { answered: 'fenced' as const } : {}) };
  const generation = p.gen?.generation ?? 0;
  const answered = { main: p.kind === 'writable', generation, receiveMark: p.receiveMark };
  if (generation < h.generation) {
    return p.received ? { ...unread(`it holds the record of this push, but generation ${generation}`, true), answered } : { state: 'below', generation, receiveMark: p.receiveMark, login: true, answered };
  }
  if (p.received === false) return { state: 'unproven', generation, login: true, answered };
  if (!p.received) return { ...unread(`it answered with generation ${generation}, but whether this push finished there could not be read`, true), answered };
  return p.kind === 'writable' ? { state: 'main', generation, since: p.gen?.since ?? null, receiveMark: p.receiveMark, login: true, answered } : { state: 'follows', generation, login: true, answered };
}

const loginTail = (inst: InstanceConfig, h: FleetDbHandover, r: PushRead): string =>
  (r.login ? ` This machine's login ${copyLogin(inst.id)} stands on ${h.machine || 'another machine'}'s database until it is removed on the Database screen there.` : '');

/** How this machine follows a main that Rejoin as a copy does not reach, or what has to end first. */
function followInstead(inst: InstanceConfig, code = "that main's join code"): string {
  const way = followWay(inst, { noRejoin: true, code });
  return way?.text ?? `${decommissionText(inst, code)}, which is refused now: ${closedText(inst)}`;
}

/** Whether the main recorded here, which Rejoin as a copy follows without a code, is another than the push's receiver. */
function otherMain(inst: InstanceConfig, h: FleetDbHandover): boolean {
  const main = inst.fleetDb?.replacedBy ?? inst.fleetDb?.mainConflict;
  return !!main && !(h.host && h.port && fleetJoin.sameAddress(main, { host: h.host, port: h.port }));
}

/** How this machine follows the receiver that took its push, after `lead`; or what refuses that now. */
function followReceiver(inst: InstanceConfig, h: FleetDbHandover, lead = ''): string {
  const machine = h.machine || 'another machine';
  const way = followWay(inst, otherMain(inst, h) ? { code: `${machine}'s join code` } : {});
  if (!way) return `This machine cannot rejoin ${machine} as a copy now: ${closedText(inst)}.`;
  const press = way.kind === 'decommission' ? way.text
    : `${inOrder([way.first, 'stop the bot here if it runs'])}, then press Rejoin as a copy${way.kind === 'code' ? ` with ${machine}'s join code` : ''}: it dumps this database, then replaces it with a copy of ${machine}'s`;
  return `${lead ? `${lead}${press}` : ucFirst(press)}.`;
}

/** Why a push that the receiver took is not cancelled, and what to do. */
function pushTakenText(inst: InstanceConfig, h: FleetDbHandover, r: Extract<PushRead, { state: 'main' | 'follows' }>): string {
  const machine = h.machine || 'another machine';
  if (r.state === 'main' && r.receiveMark === true) {
    return `This push finished: ${machine}'s database holds its record, so it can no longer be cancelled. Another push into that database came after it: ${machine} ${fleetJoin.RECEIVING}, so its database is not the main now. To follow the machine that pushed there, ${followInstead(inst)}.${loginTail(inst, h, r)}`;
  }
  if (r.state === 'main') {
    return `${machine} took over as the main: it answers as a main with generation ${r.generation}${r.since ? ` (since ${whenText(r.since)})` : ''} and holds the record of this push, which writes generation ${h.generation}. The push can no longer be cancelled. ${followReceiver(inst, h)}${loginTail(inst, h, r)}`;
  }
  return `${machine}'s database follows another database now and holds generation ${r.generation} and the record of this push, so another database is the main. The push can no longer be cancelled. To follow that main, ${followInstead(inst)}.${loginTail(inst, h, r)}`;
}

/** The question of a push's Cancel, bound to what was read. */
function cancelPushQuestion(inst: InstanceConfig, h: FleetDbHandover, r: Extract<PushRead, { state: 'below' | 'unproven' | 'unread' }>): LaneOutcome {
  const machine = h.machine || 'another machine';
  const lead = `The push to ${machine} did not finish here`;
  const twoMains = 'two machines would each run the bot as the main';
  const read = r.state === 'below'
    ? `${lead}. ${machine}'s database answers with generation ${r.generation}, below the ${h.generation} this push writes${r.receiveMark ? `, and it ${fleetJoin.RECEIVING}` : ''}, so ${machine} has not taken over as the main with this push.`
    : r.state === 'unproven'
    ? `${lead}. ${machine}'s database answers with generation ${r.generation}, and this push writes ${h.generation}, but it holds no record that this push finished there. A restore on ${machine} or another push into it leaves it so, also after this push finished, so the manager can't confirm whether ${machine} holds this machine's data. Cancel only if the bot will not run on ${machine}: otherwise ${twoMains}.`
    : `${lead}, and the manager can't confirm whether ${machine} took over as the main: it could not read ${machine}'s database (${r.reason}). Cancel only if ${machine}'s manager does not show the database as received: if it does, ${twoMains}.`;
  return { success: false, needsConfirm: true, status: 409, confirmRead: r.state, text: `${read}${loginTail(inst, h, r)} Cancelling keeps this machine's database as the main. Cancel the push?` };
}

/** Cancel of a push that is not recorded as finished: refused when the receiver took the main over. */
async function cancelPush(inst: InstanceConfig, h: FleetDbHandover, confirm: boolean, confirmRead: string): Promise<LaneOutcome> {
  const botId = inst.id;
  const machine = h.machine || 'another machine';
  const steps = await stopPushSteps(inst);
  if (steps) return refusal(`The manager can't confirm that the push to ${machine} stopped (${steps}), so the push was not cancelled; press Cancel the move again.`);
  const r = await readPushReceiver(inst, h);
  if (r.state === 'main' || r.state === 'follows') return refusal(pushTakenText(inst, h, r));
  if (!confirm || confirmRead !== r.state) return cancelPushQuestion(inst, h, r);
  const now = containerManager.getBot(botId)?.fleetDb?.handover;
  const unread = now ? null : containerManager.registryFault();
  if (unread) return refusal(`The push to ${machine} was not cancelled: ${unread} Once the file reads again, press Cancel the move again.`, 503);
  if (now?.mode !== 'push' || now.phase !== h.phase || now.at !== h.at) return refusal(`The record of the push to ${machine} changed while the manager read that machine, so the push was not cancelled; press Cancel the move again.`);
  const e = saveSwitch(botId, { handover: null });
  if (e) return refusal(`The push could not be cancelled: ${e}; try again.`, 500);
  const start = await startHere(botId);
  const then = `press Stop receiving on ${machine}; then ${start}.`;
  const kept = "The push changed none of the bot's data in this database.";
  const tail = loginTail(inst, h, r);
  if (r.state === 'below') {
    return { success: true, text: `The push is cancelled. To push again with the same code, leave Receive on there and press Push the main. Otherwise first ${then} ${machine}'s database answered with generation ${r.generation}, below the ${h.generation} this push writes. ${kept}${tail}` };
  }
  if (r.state === 'unproven') {
    return { success: true, text: `The push is cancelled. If the bot will not run on ${machine}, first ${then} The manager can't confirm whether ${machine} holds this machine's data: its database answered with generation ${r.generation}, and this push writes ${h.generation}, with no record that this push finished there. A push from here to ${machine} is refused while its generation is above this database's. ${kept}${tail}` };
  }
  return { success: true, text: `The push is cancelled. If ${machine}'s manager does not show the database as received, first ${then} The manager can't confirm whether ${machine} took over as the main: it could not read ${machine}'s database (${r.reason}). ${kept}${tail}` };
}

/**
 * This machine's database started for one press when docker shows it stopped, past the refusal of a recorded move: why
 * it did not start, and the stop that ends the press, which answers what it could not stop. Null when nothing was started.
 */
async function startForPress(inst: InstanceConfig): Promise<{ failed: string | null; stopAgain: () => Promise<string | null> } | null> {
  const { containerName } = inst.fleetDb!;
  if (await dbLogin.sidecarRunning(containerName) !== false) return null;
  const up = await containerManager.startFleetDbSidecar(inst.id, { handedOver: true });
  return {
    failed: up.success ? null : up.error || 'no reason given',
    stopAgain: async () => {
      const stop = await stopAndReadDb(inst.id, containerName);
      return stop.runs === false ? null
        : stop.runs ? `This database, which the manager started for this, still runs (${stop.error}).`
        : `The manager can't confirm whether this database, which it started for this, still runs (${stop.error}).`;
    },
  };
}

/** Runs a press on this machine's database, started for it when it is stopped and then stopped again, except after a success that `stays`. */
async function onStartedDb(inst: InstanceConfig, refused: string, stays: boolean, run: () => Promise<LaneOutcome>): Promise<LaneOutcome> {
  const started = await startForPress(inst);
  if (!started) return run();
  const { failed, stopAgain } = started;
  if (failed !== null) {
    const left = await stopAgain();
    return refusal(`This machine's database is stopped and did not start (${failed}), so ${refused}${left ? `. ${left}` : ' and nothing was changed'}`);
  }
  let out: LaneOutcome;
  try {
    out = await run();
  } catch (err) {
    await stopAgain();
    throw err;
  }
  if (out.success && stays) return out;
  const left = await stopAgain();
  if (left) return { ...out, text: `${sentence(out.success ? out.text : withoutNothing(out.text))} ${left}` };
  return out.success ? { ...out, text: `${sentence(out.text)} This database, which the manager started for this, is stopped again.` } : out;
}

/** Why a finished push is not cancelled while its receiver answers, and what to do. */
function finishedPushAnswers(inst: InstanceConfig, h: FleetDbHandover, r: PushRead): string {
  const machine = h.machine || 'another machine';
  const a = r.answered;
  const here = `If the bot is to run here again all the same, ${stopBoth(` on ${machine}`, a !== 'fenced' && a?.receiveMark === true)}, then press Cancel the move again: once the manager cannot read that database, it asks.${loginTail(inst, h, r)}`;
  if (!a || a === 'fenced') return `The push to ${machine} finished, and ${machine}'s database runs there under a write fence (a restore or another step on ${machine} sets one), so the push was not cancelled. ${here}`;
  if (r.state === 'main' && r.receiveMark !== true) {
    return `${machine} is the main: its database answers as a main with generation ${r.generation}${r.since ? ` (since ${whenText(r.since)})` : ''} and holds the record of this push, so the push was not cancelled. ${followReceiver(inst, h, 'To follow it, ')} ${here}`;
  }
  const follow = a.main ? '' : `To follow the main that ${machine} follows, ${followInstead(inst)}. `;
  return `The push to ${machine} finished, and ${machine}'s database answers ${a.main ? 'as a main' : 'as a live copy of another database'} with generation ${a.generation}, not below the ${h.generation} the push gave it${a.receiveMark ? `, and it ${fleetJoin.RECEIVING}` : ''}, so the push was not cancelled. ${follow}${here}`;
}

/** What a Cancel of a finished push needs first beside a recorded main, and how to follow that main instead. */
function cancelBesideMain(inst: InstanceConfig, machine: string): string {
  const { follow, stay, closed } = waysOn(inst);
  if (!follow && !stay) return `${ucFirst(closed)}.`;
  return [
    ...(stay ? [stay.text === PRESS_KEEP ? `Press ${KEEP} first, which says what it finds of ${machine} and asks; then press Cancel the move again.` : `${ucFirst(stay.text)}; then press Cancel the move again.`] : []),
    ...(follow ? [`To follow a main that runs, ${follow.text}.`] : []),
  ].join(' ');
}

/**
 * Cancel of a push that finished: refused while the receiver's database answers at or above the generation the push gave
 * it, or another database this one knows is a main there, else one question. The yes raises this database above every
 * generation read, also under a write fence that a rebuild left on, and ends the record. The bot's state and login stay
 * as they are.
 */
async function cancelFinishedPush(inst: InstanceConfig, h: FleetDbHandover, confirm: boolean, confirmRead: string): Promise<LaneOutcome> {
  const botId = inst.id;
  const machine = h.machine || 'another machine';
  const n = h.generation ?? 0;
  const REFUSED = 'the push was not cancelled';
  while (switchTickOn(botId)) await pause(100);
  const db = containerManager.getBot(botId)?.fleetDb;
  if (!db) return refusal(`This instance holds no main database${NOTHING}`);
  if (db.retiringAt) return refusal(`${containerManager.unfinishedRetireRefusal(db.retiringAt)}${NOTHING}`);
  const other = db.replacedBy ?? db.mainConflict;
  if (other) {
    return refusal(`${other.machine} is recorded here as ${db.replacedBy ? 'the main that replaced this database' : 'a second main'}, so ${REFUSED} and nothing was changed. ${cancelBesideMain(inst, other.machine)}`);
  }
  const r = await readPushReceiver(inst, h);
  const a = r.answered;
  if (a === 'fenced' || (a && a.generation >= n)) return refusal(finishedPushAnswers(inst, h, r));

  return onStartedDb(inst, REFUSED, true, async () => {
    const others = await readOtherMains(inst, { machine, host: h.host, port: h.port, generation: n }, {
      level: `the ${n} the push gave ${machine}`,
      refused: m => `so ${REFUSED}. To follow it, ${followInstead(inst, `${m}'s join code`)}`,
      again: 'press Cancel the move again.',
      follow: followInstead(inst, "that machine's join code"), press: 'a Cancel',
    });
    if ('refuse' in others) return refusal(others.refuse);
    const read = `${a ? 'below' : 'unread'}${others.found}`;
    if (!confirm || confirmRead !== read) {
      const found = a
        ? `${machine}'s database answers with generation ${a.generation} now, below the ${n} the push gave it${a.receiveMark ? `, and it ${fleetJoin.RECEIVING}` : ''}, so it is no longer the database the push left there`
        : `the manager could not read ${machine}'s database now (${r.state === 'unread' ? r.reason : 'no reason given'})`;
      const floor = others.above > n ? `${others.above}, the highest the manager read` : `the ${n} the push gave ${machine}`;
      return {
        success: false, needsConfirm: true, status: 409, confirmRead: read,
        text: `The push to ${machine} finished, so ${machine} became the main, and ${found}.${others.found}${others.since} Cancel only if ${machine} is lost for good. What the bot saved on ${machine} since the push is not in this machine's database, and it is lost if this machine goes on. If ${machine} comes back, two machines may run the bot, and ${machine}'s manager may not find this database: choose Off for the bot there then.${loginTail(inst, h, r)} Cancelling makes this machine the main again, with a generation above ${floor}; the bot's state here does not change until you choose Running. Cancel the push?`,
      };
    }
    const now = containerManager.getBot(botId)?.fleetDb;
    if (now?.handover?.mode !== 'push' || now.handover.phase !== h.phase || now.handover.at !== h.at || now.replacedBy || now.mainConflict) {
      return refusal(`The record of the push to ${machine} changed while the manager read that machine, so ${REFUSED}; press Cancel the move again.`);
    }
    const t = { container: db.containerName, user: db.user };
    const own = await ownGeneration(t, db.db);
    if (!own.ok) return refusal(`This database's generation could not be read (${own.error}), so ${REFUSED} and nothing was changed`);
    const fence = await dbLogin.readWriteFence(t);
    if (!fence.ok) return refusal(`The manager could not read whether the bot's database is READ-ONLY (${fence.error}), so ${REFUSED} and nothing was changed`);
    const target = Math.max(own.row?.generation ?? 0, others.above) + 1;
    const raised = await raisePastFence(t, db.db, raiseSql(machineNameOf(inst), target));
    if (!raised.ok && nothingCommitted(raised)) return refusal(`This database's generation could not be raised to ${target} (${failText(raised)}), so ${REFUSED} and nothing was changed`);
    const row = raised.ok ? parseGenRow(raised.stdout) : null;
    if (!row) {
      const why = raised.ok ? `the raise answered '${lastLine(raised.stdout)}'` : failText(raised);
      return refusal(`The manager can't confirm whether this database's generation was raised to ${target} (${why}), so the push to ${machine} stays recorded and the bot does not start here. Press Cancel the move again: it reads ${machine} and asks again.`);
    }
    const e = saveSwitch(botId, { handover: null });
    if (e) return refusal(`This database holds generation ${row.generation} now, but the manager could not record that the push is cancelled (${e}), so the push to ${machine} stays recorded and the bot does not start here. Press Cancel the move again to finish recording it.`, 500);
    console.log(`[Switch] ${inst.displayName}: cancelled the finished push to ${machine} (generation ${row.generation})`);
    return { success: true, text: `The push is cancelled: this machine is the main again, and its database holds generation ${row.generation}, above the ${n} the push gave ${machine}. The bot's state here did not change; ${await startHere(botId)}.${fenceLeftText(fence)} What the bot saved on ${machine} since the push is not here. If ${machine} comes back, choose Off for the bot in its manager: until then two machines may run the bot.${loginTail(inst, h, r)}` };
  });
}

/** Another database of this bot read as this machine's login; `mint` makes that login there first when it is missing. */
async function readPeer(inst: InstanceConfig, code: JoinCode, mint = false, pushId?: string): Promise<TargetRead> {
  const cert = await fleetJoin.mainCertificate(code);
  if (!cert.ok) return { verdict: null, reason: cert.reason, ...(cert.kind === 'fingerprint' ? { fpError: cert.reason } : {}) };
  const pulled = await fleetJoin.ensureClientImage();
  if (pulled) return { verdict: null, reason: pulled, skipped: 'pull' };
  let reader = inst;
  let minted: fleetJoin.MintAnswer | null = null;
  if (mint) {
    const own = await fleetJoin.ensureCopyLogin(inst, code, cert.pem);
    if (!own.ok) return { verdict: null, reason: withoutNothing(own.error).replace(/\.$/, '') };
    reader = { ...inst, fleetLogin: { password: own.login.password } };
    minted = own.minted;
  }
  const verdict = await fleetJoin.peerProbe(reader, code, cert.pem, 'switch', pushId);
  const reason = 'reason' in verdict ? verdict.reason : verdict.kind;
  if (verdict.kind === 'login-refused' && minted && 'reason' in minted) return { verdict, reason: `${reason}; making this machine's login there failed: ${minted.reason}` };
  return { verdict, reason, ...(minted && !('reason' in minted) ? { login: true } : {}) };
}

/** The hand-over target read with a code composed from its registered address. */
async function probeTarget(inst: InstanceConfig, h: { host?: string; port?: number; cert?: string; machine?: string }): Promise<TargetRead> {
  const composed = peerCode(inst, { host: h.host!, port: h.port!, cert: h.cert!, machine: h.machine || h.host! });
  return composed.ok ? readPeer(inst, composed.code) : { verdict: null, reason: composed.error, skipped: 'code' };
}

// ─── Run the main here again ───

/** What follows on the copy, which this manager cannot read: `below` and `equals` name this database's generation. */
function runAgainOutcomes(c: string, n: number, below: string, equals: string): string {
  return `This manager cannot read ${c}'s generation: ${c}'s take-over wrote ${n}, and one restore on ${c} after it writes ${n + 1}. If ${c}'s generation is below ${below}, ${c}'s manager blocks the bot's login there once it reaches this machine, and puts that bot in Off when it holds nothing it could not save. If it equals ${equals}, ${c}'s manager blocks the bot's login there and asks the owner to choose; Keep this machine as the main on ${c} then makes two mains that no manager reports. If it is higher, or ${c}'s manager lost the join code it kept at its take-over (its take-over said so), both machines run the bot as the main and no manager reports it. While this database's generation is at or above ${c}'s, a push from ${c} is refused. If ${c} comes back as a copy that has not reconnected to this database, remove its copy there (Remove replica) instead of pressing Take over: while it cannot reach this machine, a take-over there asks nothing and runs the bot as a second main until ${c}'s manager reaches this machine.`;
}

/** The question of Run the main here again, bound to the dump a press restores first ('' for none). */
function runAgainQuestion(h: FleetDbHandover, pushBroken: { safetyDump: string } | undefined): LaneOutcome {
  const c = h.machine || 'another machine';
  const n = h.generation ?? 0;
  const gt = !pushBroken && h.runAgainGeneration !== undefined ? `${h.runAgainGeneration}` : `${n + 1} or more`;
  const ends = `above ${n} (the generation a take-over on ${c} writes) and ends the hand-over; the bot's login stays blocked until you choose Running.`;
  const lead = pushBroken
    ? `Run the main here again only if ${c} is lost for good. A push replaced this database and did not finish; the machine that pushed ran as the main, so its database holds changes this one lacks, and running the main here makes two mains with different data. The manager first restores the dump ${pushBroken.safetyDump}, taken here before receiving, which holds this machine's data as they were then; when the push left a database, the restore dumps it first and keeps that dump with the backups. When a step after the restore fails and you press again, the manager runs the restore again only while the push is still recorded as not finished, and each restore it runs raises this database's generation once more. Then it raises this database's generation ${ends}`
    : `Run the main here again only if ${c} is lost for good. ${c} registered no address, so this manager cannot read it and can't confirm whether ${c} took over the main after the hand-over on ${whenText(h.at)}. If it did, ${c}'s database holds the bot's changes made there since, and this database lacks them: running the main here makes two mains with different data. The manager starts this database when it is stopped, raises its generation ${ends}`;
  return {
    success: false, needsConfirm: true, status: 409, confirmDump: pushBroken?.safetyDump ?? '',
    text: `${lead} ${runAgainOutcomes(c, n, `this database's new generation, ${gt}`, 'it')} Run the main here again?`,
  };
}

/** Run the main here again's checks of stored facts, before its file checks and its question; null when it may ask. */
export function runAgainAdmission(inst: InstanceConfig): string | null {
  const db = inst.fleetDb;
  if (!db || db.retiringAt) return `This instance holds no main database, so there is no main to run here${NOTHING}`;
  const h = db.handover;
  if (!h) return `No hand-over to a machine without an address is recorded here, so there is nothing to run again${NOTHING}`;
  if (!handoverNoAddress(h)) {
    const m = h.machine || 'another machine';
    return h.mode === 'stream'
      ? `This machine handed its main database to ${m}, which registered an address, so this manager reads ${m} itself, and the Database screen's lines say what ends the hand-over${NOTHING}`
      : `This action is for a hand-over to a machine without an address, and the move recorded here (${moveModeText(h)}) is not one${NOTHING}`;
  }
  const admission = mainAdmission(inst, { replication: false, noun: 'run the main here again', resume: handoverNoAddress, allowPushBroken: true });
  if (admission) return admission;
  if (!db.pushBroken) {
    const file = fleetBackup.shownRestoreNoticeFile(inst.id);
    if (file) return `Running the main here again was refused and nothing was changed: the restore of ${file} left a notice on the Database screen. Dismiss it to keep the restored data, then press Run the main here again, which ends the hand-over without restoring again; to restore ${file} again or another dump instead, do the same, then restore with the bot in Maintenance or Off.`;
  }
  return null;
}

/**
 * Run the main here again: on the old main of a hand-over to a copy that registered no address, for a copy lost for
 * good. After a push that did not finish it first restores the pre-receive dump; then it raises this database's
 * generation to a target above the hand-over's, fixed in the record before the raise, and ends the hand-over.
 */
export async function runAgainMain(botId: string, confirm: boolean, admit: () => void = () => undefined, confirmDump = ''): Promise<LaneOutcome> {
  const inst = containerManager.getBot(botId);
  if (!inst) return noBotRefusal();
  const refused = runAgainAdmission(inst);
  if (refused) return refusal(refused);
  const db = inst.fleetDb!;
  const h = db.handover!;
  const pb = db.pushBroken;
  if (pb) {
    const F = pb.safetyDump;
    const has = (name: string) => fs.existsSync(path.join(backupDir(botId), name));
    const dump = has(F);
    const counts = has(`${F}.json`);
    if (!dump || !counts) {
      const missing = !dump && !counts ? `the dump ${F} and its counts file ${F}.json` : !dump ? `the dump ${F}` : `its counts file ${F}.json`;
      return refusal(`Running the main here again was refused and nothing was changed: a push replaced this database and did not finish, and ${missing}, kept from before that push, ${!dump && !counts ? 'are' : 'is'} not in this bot's backups, so there is nothing to restore this machine's data from. If copies exist, put them back in the backups under the same names, then press Run the main here again.`);
    }
  }
  if (!confirm || confirmDump !== (pb?.safetyDump ?? '')) return runAgainQuestion(h, pb);

  const c = h.machine || 'another machine';
  const n = h.generation ?? 0;
  const t = { container: db.containerName, user: db.user };
  // The push sentence is owed once this database may be at or above the generation a take-over on the copy wrote.
  let pushedUp = h.runAgainGeneration !== undefined || (!!pb && fleetBackup.restoreNoticePastDrop(botId, pb.safetyDump));
  let startedHere = false;
  let loginProven = false;
  let ended = false;
  let restored: { file: string; pre: string | null; warning?: string } | null = null;
  const restoredText = () => (!restored ? ''
    : restored.pre ? ` The dump ${restored.file} was restored first; the database as the push left it is kept in ${restored.pre}.`
      : ` The dump ${restored.file} was restored first; the push had left no database to keep.`);
  const pushText = () => (pushedUp ? ` A push from ${c} is refused while this database's generation is at or above ${c}'s.` : '');
  const STOPPED_AGAIN = ' This database is stopped again.';
  const tail = async (): Promise<string> => {
    if (!startedHere || ended) return '';
    const stop = await stopAndReadDb(botId, db.containerName);
    if (stop.runs === false) return STOPPED_AGAIN;
    if (stop.runs) {
      return loginProven
        ? ` It did not stop again (${stop.error}); it runs with the bot's login blocked, and the hand-over stays recorded.`
        : ` It did not stop again (${stop.error}); it runs, the manager can't confirm that the bot's login is blocked, and the hand-over stays recorded.`;
    }
    return ` The manager can't confirm that it stopped again (${stop.error}); the hand-over stays recorded.`;
  };
  // "Nothing was changed" stands only while no restore ran and docker shows the database as it was before the press.
  const refuse = async (text: string): Promise<LaneOutcome> => {
    const after = await tail();
    const body = !restored && (after === '' || after === STOPPED_AGAIN) ? text : withoutNothing(text);
    return refusal(`${sentence(body)}${restoredText()}${pushText()}${after}`);
  };

  if (!claimFleetBackupBusy(botId)) {
    return containerManager.isShuttingDown() ? refusal(containerManager.SHUTDOWN_REFUSAL, 503) : refusal(pushedUp ? `${sentence(SLOT_BUSY)}${pushText()}` : SLOT_BUSY);
  }
  try {
    const ran = await dbLogin.sidecarRunning(db.containerName);
    if (ran === null) return await refuse('Running the main here again was refused and nothing was changed: docker did not say whether this database runs. Press Run the main here again.');
    if (ran === false) {
      const up = await containerManager.startFleetDbSidecar(botId, { handedOver: true });
      startedHere = true;
      if (!up.success) {
        const why = up.error || 'no reason given';
        if (await dbLogin.sidecarRunning(db.containerName) === false) {
          startedHere = false;
          return await refuse(`Running the main here again was refused: this database did not start (${why})${NOTHING}`);
        }
        return await refuse(`Running the main here again was refused: this database did not start (${why})`);
      }
    }
    const proof = await maintenance.requireMaintenance(botId, 'database');
    if (!proof.ok) return await refuse(`Running the main here again was refused: ${withoutNothing(proof.error).replace(/\.$/, '')}${startedHere ? '' : NOTHING}`);
    loginProven = true;
    admit();

    if (pb) {
      const F = pb.safetyDump;
      const r = await fleetBackup.restoreUnderLane(botId, F, RUN_AGAIN_OP);
      if (r.steps.generation !== null) pushedUp = true;
      if (!r.success) {
        const still = containerManager.getBot(botId)?.fleetDb?.pushBroken;
        if (still && fleetBackup.restoreNoticePastDrop(botId, F)) pushedUp = true;
        const head = `Running the main here again stopped at the restore of ${F}: ${(r.error || 'no reason given').replace(/\.$/, '')}.`;
        const wayOut = `a readable copy of ${F} and ${F}.json put back in this bot's backups under the same names, or a push from another machine that finishes here (press Receive a main again), is the way out.`;
        let text: string;
        if (r.refusedAs === 'read') {
          text = `${head} The dump ${F} or its counts file ${F}.json could not be read, so this action cannot restore this machine's data until a readable copy of both is put back in this bot's backups under the same names; a push from another machine that finishes here (press Receive a main again) also ends the hand-over. The hand-over to ${c} stays recorded, and nothing else was changed.`;
        } else if (r.refusedAs === 'shape') {
          text = `${head} This action cannot restore that dump, so it cannot run the main here; a push from another machine that finishes here (press Receive a main again) ends the hand-over. The hand-over to ${c} stays recorded, and nothing else was changed.`;
        } else {
          text = `${head} The hand-over to ${c} stays recorded and the bot does not start here.`;
          if (still) {
            text += r.saysAgain
              ? " Each restore that gets as far as writing the generation raises this database's generation once more."
              : " Pressing Run the main here again tries again and restores that dump again; each restore that gets as far as writing the generation raises this database's generation once more.";
            if (r.failedAt === 'pg_restore') text += ` If the data fail to restore the same way again, ${wayOut}`;
            else if (r.failedAt === 'dumpRead') text += ` If the same error repeats, ${wayOut}`;
          }
        }
        return await refuse(text);
      }
      restored = { file: F, pre: r.steps.preRestoreDump, ...(r.warning ? { warning: r.warning } : {}) };
    }

    // A fence that is on does not stop it: a restore, which lifts one, is refused while this hand-over is recorded.
    const fence = await dbLogin.readWriteFence(t);
    if (!fence.ok) return await refuse(fenceRefusal(fence, 'running the main here again was refused')!);
    const layers = await fleetBackup.fenceLayers(db);
    if (!layers) return await refuse("Running the main here again was refused: the manager can't confirm whether this database still refuses the bot's connections (its write fence could not be read).");

    const now = containerManager.getBot(botId)?.fleetDb?.handover;
    if (!now) return await refuse(`Running the main here again stopped: ${containerManager.faultReason(`the hand-over to ${c} is no longer recorded here`)}, so the generation was not raised`);
    let target = restored ? undefined : now.runAgainGeneration;
    if (target === undefined) {
      const own = await ownGeneration(t, db.db);
      if (!own.ok) return await refuse(`Running the main here again was refused: this database's generation could not be read (${own.error}).`);
      const g = own.row?.generation ?? 0;
      if (g >= n) pushedUp = true;
      target = Math.max(g, n) + 1;
    }
    if (restored || now.runAgainGeneration !== target) {
      const saved = saveSwitch(botId, { handover: { ...now, runAgainGeneration: target }, ...(restored ? { pushBroken: null } : {}) });
      if (saved) return await refuse(`Running the main here again was refused: the manager could not record the generation it writes (${saved}).`);
    }

    const raised = await raisePastFence(t, db.db, raiseSql(machineNameOf(inst), target));
    if (!raised.ok) {
      if (nothingCommitted(raised)) return await refuse(`Running the main here again was refused: this database's generation could not be raised to ${target} (${failText(raised)}), so the hand-over to ${c} stays recorded. ${END_AGAIN}`);
      pushedUp = true;
      return await refuse(`Running the main here again stopped: the manager can't confirm whether this database's generation was raised to ${target} (${failText(raised)}), so the hand-over to ${c} stays recorded. ${END_AGAIN}`);
    }
    pushedUp = true;
    const row = parseGenRow(raised.stdout);
    if (!row) return await refuse(`Running the main here again stopped: the raise to ${target} answered '${lastLine(raised.stdout)}', so the manager can't confirm this database's generation; the hand-over to ${c} stays recorded. ${END_AGAIN}`);
    const g = row.generation;

    const cleared = saveSwitch(botId, { handover: null });
    if (cleared) {
      pushedUp = true;
      return await refuse(`This database holds generation ${g} now, above the ${n} a take-over on ${c} writes, but the manager could not record that the hand-over ended (${cleared}), so it stays recorded and the bot does not start here. Press Run the main here again to finish recording it.`);
    }
    ended = true;
    containerManager.broadcastBotUpdated(botId);
    console.log(`[Switch] ${inst.displayName}: ran the main here again after the hand-over to ${c} (generation ${g})${restored ? `, after a restore of ${restored.file}` : ''}`);

    const lead = restored
      ? 'The machine whose push did not finish ran as the main, so its database holds changes this one lacks.'
      : `The manager can't confirm whether ${c} took over.`;
    const outcomes = runAgainOutcomes(c, n, `generation ${g}`, `generation ${g}${g === n + 1 ? ` (what one restore on ${c} after its take-over writes)` : ''}`);
    const head = `This machine runs the main again: the hand-over to ${c} is ended, and this database holds generation ${g}, above the ${n} a take-over on ${c} writes.${restoredText()}${fenceLeftText(fence)}`;
    let text = layers.hba
      ? `${head} ${lead} This database still refuses the bot's connections: the lines of a write fence stand in its pg_hba.conf. Until ${fence.on ? 'they are lifted too' : 'a restore lifts them, which the end of the hand-over now allows (restore a dump with the bot in Maintenance or Off)'}, the bot cannot connect here, and ${c}'s manager cannot read this database's generation, so it does not stop the bot on ${c}. Once that fence is lifted: ${outcomes}`
      : `${head} The bot's login stays blocked; ${await startHere(botId)}. ${lead} ${outcomes}`;
    if (restored?.warning) text += ` ${ucFirst(sentence(restored.warning))}`;
    return { success: true, text };
  } catch (err) {
    const lead = `Running the main here again stopped on an unexpected error (${errText(err)}); `;
    const unread = containerManager.registryFault();
    if (unread) return { success: false, status: 500, text: `${lead}the manager can't confirm whether the hand-over is still recorded (${unread.replace(/\.$/, '')}).${restoredText()}${pushText()}${await tail()}` };
    if (!containerManager.getBot(botId)?.fleetDb?.handover) return { success: false, status: 500, text: `${lead}the hand-over is no longer recorded.${restoredText()}${pushText()}` };
    return { success: false, status: 500, text: `${lead}the hand-over is still recorded.${restoredText()}${pushText()}${await tail()}` };
  } finally {
    releaseFleetBackupBusy(botId);
  }
}

// ─── O3 Take over ───

const TAKEOVER_FACTS_SQL = `SELECT coalesce(to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '') || '|'
  || coalesce(pg_last_wal_receive_lsn()::text, '') || '|' || coalesce(pg_last_wal_replay_lsn()::text, '');`;

function copyAdmission(inst: InstanceConfig): string | null {
  const rec = inst.fleetDbReplica;
  if (!rec) return `This instance holds no live copy to take over with${NOTHING}`;
  if (inst.fleetDb) return `This instance already holds a main database${NOTHING}`;
  if (inst.fleetDbReplicaSeed) return `A seed of this copy is running or stopped; wait for it, or dismiss it first${NOTHING}`;
  if (rec.copyCleared === true) return `This copy was cleared for a re-seed and holds nothing; re-seed it first${NOTHING}`;
  if (typeof rec.seededAt !== 'number') return `This copy has not finished its first seed${NOTHING}`;
  if (!rec.user || !rec.db) return `This copy's record has no database identity; remove it and add it again${NOTHING}`;
  if (envManager.getEnvVarsWithStatus(inst.id).corrupt) {
    return `The env store for this instance cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it before taking over${NOTHING}`;
  }
  const fault = containerManager.registryFault();
  if (fault) return fault;
  const cap = capabilityRefusal(inst);
  if (cap) return `${cap}${NOTHING}`;
  return null;
}

const whenText = (iso: string | null | undefined) => (iso && Number.isFinite(Date.parse(iso)) ? utcText(Date.parse(iso)) : 'an unknown time');

export async function takeOver(botId: string, opts: { confirm?: boolean; confirmUnchecked?: boolean; start?: boolean; confirmRead?: string } = {}, admit: () => void = () => undefined): Promise<LaneOutcome> {
  const inst = containerManager.getBot(botId);
  if (!inst) return noBotRefusal();
  const admission = copyAdmission(inst);
  if (admission) return refusal(admission);
  if (!claimFleetBackupBusy(botId)) return refusal(containerManager.isShuttingDown() ? containerManager.SHUTDOWN_REFUSAL : SLOT_BUSY, containerManager.isShuttingDown() ? 503 : 409);
  let tail: TakeoverTail | LaneOutcome;
  try {
    tail = await takeOverLocked(botId, opts.confirm === true, opts.confirmUnchecked === true, admit, opts.confirmRead ?? '');
  } finally {
    releaseFleetBackupBusy(botId);
  }
  if ('text' in tail) return tail;
  const done = tail;
  return { success: true, text: '', after: () => finishTakeover(botId, done, opts.start !== false) };
}

/** The lanes as one call each, under the op lock (the routes use startLane for the same functions). */
export const handOver = (botId: string, slot: string, confirm = false) => runLane(botId, 'handover', admit => handOverMain(botId, slot, confirm, admit));
export const cancelHandOver = (botId: string, confirm = false, confirmRead = '') => runLane(botId, 'handover', () => cancelMove(botId, confirm, confirmRead));
export const takeOverMain = (botId: string, opts: { confirm?: boolean; confirmUnchecked?: boolean; start?: boolean; confirmRead?: string } = {}) => runLane(botId, 'takeover', admit => takeOver(botId, opts, admit));
export async function keepThisMain(botId: string, confirm = false, confirmRead = ''): Promise<LaneOutcome> {
  const refused = keepRefusal(botId);
  return refused ? refusal(refused) : runLane(botId, 'keep-main', () => keepMain(botId, confirm, confirmRead));
}
export const runAgain = (botId: string, confirm = false, confirmDump = '') => runLane(botId, RUN_AGAIN_OP, admit => runAgainMain(botId, confirm, admit, confirmDump));

const TK_PUSHED = "When this copy last received a change, the main still held the mark of a Receive, and its database had been replaced since that Receive (by a push or a restore) with no record that a push finished, so a take-over could run the bot on data no one checked; nothing was changed. If the main's machine still runs, its Database screen says what stands there: let the push finish, or restore the dump it names with the bot in Maintenance or Off. If that screen names no unfinished push and no receive, the mark was left over: start that database if it is stopped, and its manager removes the mark within a minute; then hand over from there. If that machine is gone, the machine that pushed keeps its own database until its push finishes or is cancelled: Cancel the push in its manager to keep that database as the main, then remove this copy and join that main. If no machine pushed, keep this copy, which may hold the bot's only database: when the manager cannot check the old main, Take over asks whether to take over anyway.";
const W_UNCHECKED_Q = " The manager could not check the old main (the warning above says why), so it cannot tell whether a push into it finished; you can take over anyway. Do so only if you know that no machine was pushing into the old main, or that the machine that pushed holds no newer database than this copy. If that is wrong, this copy becomes the main with a database a push may have emptied or only partly filled; the machine that pushed keeps its own database and the pre-push- dump it made, and the data is recovered from there by a restore. Take over anyway?";
const W_RECEIVING = " The main was waiting to receive a push from another machine when this copy last received a change, and no push had replaced its database yet, so this copy holds the main's database as it was when Receive was pressed. Receive needs the bot Off, so the bot's later changes, if it made any, are on the machine that was to push: if that machine still runs, keep it as the main (Cancel the push in its manager) instead of taking over here.";

/** W-PROMOTED's or W-UNPLANNED's text without its closing question, W-RESTORE included where a restore had not finished. */
function switchWarning(ask: 'W-PROMOTED' | 'W-UNPLANNED', where: string, reason: string, lastAt: string | null, inherit?: { file: string; at: string }): string {
  const restoreWarn = inherit ? ` The main was restoring the dump ${inherit.file} (started ${whenText(inherit.at)}) and had not finished it when this copy last received a change, so this copy may hold a missing or partial database. If you take over, the Database screen here shows a restore notice and the bot is not started.` : '';
  return ask === 'W-PROMOTED'
    ? `This copy no longer follows a main: it was promoted outside the manager. The main at ${where} did not answer (${reason}). Taking over raises this copy's generation so bots use it as the main, and files it as this machine's database; changes the old main took after this copy stopped following it are not here. If you take over, power the old main's machine off in its provider's panel if you can, so it cannot run as a second main.${restoreWarn}`
    : `The main at ${where} did not answer (${reason}). Taking over now makes this copy the main without the main's last changes: the last change this copy received is from ${whenText(lastAt)}. If the main can come back, waiting for it loses nothing; then hand over from its manager. If you take over, power the old main's machine off in its provider's panel if you can, so it cannot run as a second main.${restoreWarn}`;
}

const dbAt = (c: Pick<JoinCode, 'machine' | 'host' | 'port'>) => (c.machine && c.machine !== c.host ? `${c.machine} (${c.host}:${c.port})` : `${c.host}:${c.port}`);
const oldMainText = (s: SeenDb, above: string) => `${dbAt(s.code)} accepts writes with generation ${genOf(s)}, ${markOf(s) === true ? `but it ${fleetJoin.RECEIVING}` : `below ${above}`}`;
const PUSHER_KEEPS = 'The machine that pushed keeps its own database until the push finishes: if that machine still runs, keep its database as the main instead of taking over here.';

/** The addresses of the list other than the join code's own, read one after another as this machine's login; this machine's own address is left out. */
async function searchMain(inst: InstanceConfig, rec: FleetDbReplicaRecord, code: JoinCode, systemId: string, rows: JoinAddress[]): Promise<SeenDb[]> {
  const mine = (a: { host: string; port: number }) => !!rec.publicHost && !!rec.hostPort && fleetJoin.sameAddress(a, { host: rec.publicHost, port: rec.hostPort });
  const others = fleetJoin.otherAddresses(inst, rows.filter(a => a.slot !== rec.slot && !mine(a)), code);
  const pulled = others.length > 0 ? await fleetJoin.ensureClientImage() : null;
  const seen: SeenDb[] = [];
  for (const other of others) {
    const read: fleetJoin.ListRead = pulled ? { code: other, kind: 'unread', reason: pulled } : await fleetJoin.readListed(inst, other, systemId, 'takeover-list');
    seen.push({ ...read, own: false });
  }
  return seen;
}

/** The copy's replicated address table, read whole: on a standby the slots and roles ADDRESS_READ_SQL checks do not exist. */
export const REPLICATED_ADDRESSES_SQL = `SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object('host', host, 'port', port, 'slot', slot, 'cert', cert, 'machine', machine) ORDER BY host, port), '[]') FROM smdb_manager.addresses;`;

/** The listed certificate of a database the take-over found, kept with the unfinished take-over. */
const movedCert = (c: JoinCode, rows: JoinAddress[]) => rows.find(a => fleetJoin.sameAddress(a, c) && (() => { try { return certFingerprint(a.cert) === c.fp; } catch { return false; } })())?.cert;

/** The list's rows, then the replicated rows at an address the list does not hold. */
export function mergeRows(listed: JoinAddress[], replicated: JoinAddress[]): JoinAddress[] {
  return [...listed, ...replicated.filter(r => !listed.some(a => fleetJoin.sameAddress(a, r)))];
}

/** The main as it was last known: the highest generation among the machine the list was last read from, this copy's own row and the rows of the databases that answered, each with an address here; else the join code's own machine. */
function lastKnownMain(inst: InstanceConfig, code: JoinCode, copyGen: GenRow | null, seen: SeenDb[], listRows: JoinAddress[]): { code: JoinCode; generation: number } {
  const join = inst.fleetJoin;
  const rec = inst.fleetDbReplica;
  const rows = listRows.filter(a => a.slot === null || a.slot !== rec?.slot);
  const codeOf = (row: JoinAddress | undefined) => (row ? fleetJoin.codeOfRow(inst, code, row) : null);
  const readFrom = join?.readFrom;
  let best = { code, generation: readFrom ? 0 : join?.generation ?? 0 };
  const offer = (c: JoinCode | null, generation: number) => { if (c && generation > best.generation) best = { code: c, generation }; };
  if (readFrom) offer(codeOf(rows.find(a => fleetJoin.sameAddress(a, readFrom))), join?.generation ?? 0);
  for (const row of [copyGen, ...seen.map(s => ('gen' in s ? s.gen : null))]) {
    if (!row || row.machine === machineNameOf(inst)) continue;
    // The list read from the main first: a replicated row can be a stale entry of the same machine.
    const listed = (join?.addresses ?? []).filter(a => (a.slot === null || a.slot !== rec?.slot) && a.machine === row.machine);
    const named = listed.length > 0 ? listed : rows.filter(a => a.machine === row.machine);
    const addresses = new Set(named.map(a => `${a.host.toLowerCase()}:${a.port}`));
    offer(row.machine === code.machine ? code : addresses.size === 1 ? codeOf(named[named.length - 1]) : null, row.generation);
  }
  return best;
}

async function takeOverLocked(botId: string, confirm: boolean, confirmUnchecked: boolean, admit: () => void, confirmRead = '') {
  const inst = containerManager.getBot(botId)!;
  const rec = inst.fleetDbReplica as FleetDbReplicaRecord & { user: string; db: string };
  const t = { container: rec.containerName, user: rec.user };

  // Start is refused while the bot's database list is owed, and the main may be gone: the copy is started here.
  if (joinOwed(inst)) {
    const down = await fleetJoin.startOwedCopy(inst);
    if (down) return refusal(`The copy's container is stopped and did not start (${down})${NOTHING}. Once docker can start it, press Take over again.`);
    await fleetJoin.readCopyFactsWhenUp(rec);
  }
  const again = joinOwed(inst) ? 'press Take over again' : 'start the instance and try again';

  const rs = await readRestoreState(t);
  const restore = rs.ok ? rs.state : null;
  const restoreClause = restore?.pending ? `: the main was restoring the dump ${restore.file} (started ${whenText(restore.at)}) when this copy last received a change` : '';
  const exists = await clusterSql(t, `SELECT count(*) FROM pg_database WHERE datname = ${sqlLiteral(rec.db)};`);
  if (!exists.ok) return refusal(`The copy's database did not answer (${failText(exists)}); ${again}${NOTHING}`);
  if (lastLine(exists.stdout) === '0') return refusal(`The bot's database is missing on this copy (it replayed the drop of a restore), so there is nothing to take over${restoreClause}${NOTHING}`);
  const facts = await fleetJoin.readCopyFacts(rec);
  if (!facts.ok) return refusal(`The copy's database did not answer (${facts.reason}); ${again}${NOTHING}`);
  if (!rs.ok) return refusal(`The copy's database did not answer (${rs.error}); ${again}${NOTHING}`);
  const inRecovery = facts.facts.inRecovery;
  let lastAt: string | null = null;
  if (inRecovery) {
    const deadline = Date.now() + SWITCH_TIMING.replayWaitMs;
    for (;;) {
      const r = await clusterSql(t, TAKEOVER_FACTS_SQL);
      const [at, recv, replay] = r.ok ? lastLine(r.stdout).split('|') : ['', '', ''];
      lastAt = at || null;
      const a = lsnToBigInt(recv);
      const b = lsnToBigInt(replay);
      if (r.ok && (a === null || (b !== null && b >= a))) break;
      if (Date.now() >= deadline) return refusal(`The copy received changes it has not applied yet after ${Math.round(SWITCH_TIMING.replayWaitMs / 1000)} seconds; try again in a moment${NOTHING}`);
      await pause(SWITCH_TIMING.pollMs);
    }
  }
  const gen = await readGeneration(t, rec.db);
  if (!gen.ok) return refusal(`The copy's database did not answer (${gen.error}); ${again}${NOTHING}`);
  const copyGen = generationBefore(gen.row, restore?.floor ?? null);
  const code = fleetJoin.storedJoin(inst);
  const intent = rec.takeover ?? null;
  // T43: the intent and the line exist only for a promotion that did not happen.
  const withdraw = async (text: string): Promise<LaneOutcome> => {
    if (!inRecovery || !rec.takeover) return refusal(text);
    const lifted = await liftBotBlock(t, rec.db);
    if (lifted) return refusal(`${text} The unfinished take-over stays recorded, and this copy still refuses the bot's login (${lifted}); press Take over again to retry the withdrawal.`);
    try {
      containerManager.updateInstanceFleetDbReplicaTakeover(botId, null);
    } catch (err) {
      return refusal(`${text} The unfinished take-over stays recorded, and this copy still refuses the bot's login (${errText(err)}); press Take over again to retry the withdrawal.`);
    }
    return refusal(`${text} The unfinished take-over recorded here was withdrawn: this copy was never promoted.`);
  };
  // D63: a push into the main the copy replayed, which the main had not finished checking.
  let markWarn = false;
  let unchecked = false;
  if (inRecovery || !intent) {
    const copyDown = (error: string) => refusal(`The copy's database did not answer (${error}); ${again}${NOTHING}`);
    const read = await clusterSql(t, RECEIVE_MARK_READ_SQL);
    if (!read.ok && !missingTable(read.stderr)) return copyDown(failText(read));
    const mark = read.ok ? parseReceiveMark(read.stdout) : null;
    if (mark === undefined) return copyDown(`the receive mark answered '${lastLine(read.stdout)}'`);
    let oidNow = '';
    let received = false;
    if (mark) {
      const oid = await clusterSql(t, DB_OID_SQL(rec.db));
      if (!oid.ok) return copyDown(failText(oid));
      oidNow = oid.stdout.trim();
      if (oidNow !== mark.dbOid || mark.dbOid === '') {
        const got = await metaSql(t, rec.db, RECEIVED_OF_SQL(mark.pushIds));
        if (!got.ok && !missingTable(got.stderr)) return copyDown(failText(got));
        received = got.ok && got.stdout.trim() !== '';
      }
    }
    const v = receiveMarkVerdict(mark, oidNow, received);
    unchecked = v === 'unchecked';
    markWarn = v === 'untouched';
  }
  const ho = await metaSql(t, rec.db, HANDOVER_READ_SQL);
  if (!ho.ok && !missingTable(ho.stderr)) return refusal(`The copy's database did not answer (${failText(ho)}); ${again}${NOTHING}`);
  const [hSlot, hGen, hMachine] = ho.ok ? lastLine(ho.stdout).split('|') : [];
  const handover = hSlot && /^\d+$/.test(hGen || '') ? { slot: hSlot, generation: Number(hGen), machine: hMachine || hSlot } : null;

  let oldMain: OldMain = 'no-code';
  let reason = 'the join code stored here cannot be read, so the main was not checked';
  let hostGen: GenRow | null = null;
  let seen: SeenDb[] = [];
  const where = code ? `${code.host}:${code.port}` : `${rec.primaryHost}:${rec.primaryPort}`;
  const searched = !!code && (inRecovery || !intent);
  const replicated = searched ? await metaSql(t, rec.db, REPLICATED_ADDRESSES_SQL) : null;
  const replicatedError = replicated && !replicated.ok && !missingTable(replicated.stderr) ? failText(replicated) : null;
  const listRows = mergeRows(inst.fleetJoin?.addresses ?? [], replicated?.ok ? fleetJoin.parseAddressRows(replicated.stdout) : []);
  // T-c: a promoted copy without an intent probes the old main too (D47); a resume does not.
  if (code && (inRecovery || !intent)) {
    const cert = await fleetJoin.mainCertificate(code);
    if (!cert.ok) { oldMain = 'unreachable'; reason = cert.reason; }
    else {
      const pulled = await fleetJoin.ensureClientImage();
      if (pulled) { oldMain = 'unreachable'; reason = pulled; }
      else {
        const p = await fleetJoin.peerProbe(inst, code, cert.pem, 'takeover');
        if (p.kind === 'writable' || p.kind === 'in-recovery') {
          oldMain = p.systemId !== facts.facts.systemId ? 'other-system' : p.kind;
          reason = oldMain === 'other-system' ? `another database answers there (system id ${p.systemId})` : p.kind;
          hostGen = oldMain === 'other-system' ? null : p.gen;
          if (oldMain !== 'other-system') seen.push({ code, kind: p.kind, pem: cert.pem, gen: p.gen, receiveMark: p.receiveMark, own: true });
        } else if (p.kind === 'fenced') {
          oldMain = p.systemId !== facts.facts.systemId ? 'other-system' : 'fenced';
          reason = p.reason;
        } else {
          oldMain = p.kind as OldMain;
          reason = 'reason' in p ? p.reason : p.kind;
        }
      }
    }
  }
  if (searched && code) seen = [...seen, ...await searchMain(inst, rec, code, facts.facts.systemId, listRows)];
  if (inRecovery) {
    const now = await fleetJoin.readCopyFacts(rec);
    if (!now.ok) return withdraw(`The copy's database did not answer (${now.reason}); ${again}${NOTHING}`);
    if (now.facts.inRecovery && now.facts.streaming) {
      return withdraw(`This copy still shows a connection to ${rec.primaryHost}:${rec.primaryPort}, the database it follows, so it was not promoted: a take-over now could make two mains. If that database answers, hand over from its manager (that loses nothing); if its machine is gone, press Take over again in a minute${NOTHING}`);
    }
  }
  const ownGen = copyGen?.generation ?? 0;
  const readBefore = inst.fleetJoin?.generation ?? 0;
  const place = placeMain(seen, ownGen, readBefore);
  const main = place.mains[0] ?? null;
  const elsewhere = !!main && (!main.own || place.mains.length > 1);
  const fencedAt = oldMain !== 'fenced' && place.fenced ? place.fenced : null;
  if (main) oldMain = 'writable';
  else if (fencedAt && oldMain !== 'writable') oldMain = 'fenced';
  const above = ownGen >= readBefore ? `the ${ownGen} this copy holds` : `the ${readBefore} this manager read from the main before`;
  const known = Math.max(readBefore, ...place.newer.map(genOf), ...place.old.map(genOf));
  const otherRow = handover && handover.slot !== rec.slot ? listRows.find(a => a.slot === handover.slot) : undefined;
  const otherRead = otherRow ? seen.find(s => !s.own && fleetJoin.sameAddress(s.code, otherRow)) : undefined;
  const otherDown = !!handover && handover.slot !== rec.slot && (!otherRow || otherRead?.kind === 'unread');
  // The take-over then lands on the target's generation, so the later check reads a tie once the target answers.
  const toTarget = code && otherDown && otherRow && handover && known < handover.generation && !(intent && !inRecovery) ? fleetJoin.codeOfRow(inst, code, otherRow) : null;
  const former = !code ? null
    : toTarget && handover ? { code: toTarget, generation: handover.generation }
    : intent && !inRecovery ? { code: (intent.former?.cert && fleetJoin.codeOfRow(inst, code, { ...intent.former, cert: intent.former.cert, slot: null }))
      || (intent.former && fleetJoin.otherAddresses(inst, listRows, code).find(c => fleetJoin.sameAddress(c, intent.former!))) || code, generation: 0 }
    : lastKnownMain(inst, code, copyGen, seen, listRows);
  const moved = former && former.code !== code ? former.code : null;
  const shownMoved = toTarget ? null : moved;
  const verdict = takeoverMode({ inRecovery, handover, gen: copyGen?.generation ?? null, intent, oldMain, slot: rec.slot, restore, confirm: confirm || confirmUnchecked, known, otherDown });
  const unreadList = place.unread.map(s => `${dbAt(s.code)} (${'reason' in s ? s.reason : ''})`);
  // 7: a confirm holds only for the reads its question named.
  const readKey = seen.filter(s => !s.own).map(s => `${s.code.host}:${s.code.port}=${s.kind}:${genOf(s)}${markOf(s) === true ? ':push' : ''}`).sort().join(',') + (replicatedError ? ',replicated-unread' : '');
  if ('refusal' in verdict) {
    const promoted = !inRecovery;
    const not = promoted ? 'so this copy, which was promoted outside the manager, was not made the main' : 'so this copy was not promoted';
    const also = place.old.length > 0 && main ? ` ${place.old.map(s => oldMainText(s, `the main's ${genOf(main)}`)).join('; ')}.` : '';
    const found = verdict.refusal === 'TK-MAINUP' || verdict.refusal === 'TK-MAINUP-P' || verdict.refusal === 'TK-MAINFENCED' || verdict.refusal === 'TK-MAINFENCED-P';
    const oldHost = place.old.find(s => s.own);
    const elsewhereText = !found ? null
      : place.unsure ? `The database at ${dbAt(main!.code)} accepts writes with generation ${genOf(main!)}, but whether it holds a push that did not finish could not be read. The manager can't confirm whether it is the main, ${not}. Press Take over again; if that read keeps failing, first ${stopBoth(' there', true)}${NOTHING}`
      : place.mains.length > 1 ? `${place.mains.length} databases accept writes with the same generation ${genOf(main!)}: ${place.mains.map(s => dbAt(s.code)).join(' and ')}. The manager can't confirm which one is the main, ${not}. Choose the one that stays the main in their managers; then Join here with its join code and press Re-seed${NOTHING}`
      : elsewhere ? `The main is at ${dbAt(main!.code)} now: it answers as the main (generation ${genOf(main!)}), ${not}. ${fleetJoin.sameAddress(main!.code, code!) ? 'The join code here names another certificate for that address.' : `The join code here still names ${where}.`}${also}${unreadList.length > 0 ? ` The manager could not read these other addresses of the list: ${unreadList.join('; ')}.` : ''} ${promoted
        ? "Both databases accept writes now. To keep that main, remove this copy, Join with that main's join code and add the copy again, which deletes every change made to it since it was promoted; nothing was changed."
        : `To move the main here, Join with that main's join code, press Re-seed, then hand over from that main's manager (that loses nothing)${NOTHING}`}`
      : !main && oldMain === 'writable' && markOf(oldHost!) === true ? `The database at ${oldMainText(oldHost!, above)}, so it was not taken for the main, and ${not.replace(/^so /, '')}: two databases would accept writes. ${PUSHER_KEEPS} Otherwise ${stopBoth(' there', true)}, then press Take over again${NOTHING}`
      : !main && oldMain === 'writable' ? `The database at ${oldMainText(oldHost!, above)}, so it is an old main, and ${not.replace(/^so /, '')}: two databases would accept writes. ${ucFirst(stopBoth(' there'))}, then press Take over again${NOTHING}`
      : fencedAt && !main ? `The database at ${dbAt(fencedAt.code)} answers, but refuses every session except replication (${'reason' in fencedAt ? fencedAt.reason : ''}): a lane on its machine, such as a restore, holds a write fence on it, and it may be the main, ${not}. Let that lane finish there, then press Take over again${NOTHING}`
      : null;
    const movedRead = shownMoved && seen.find(s => !s.own && fleetJoin.sameAddress(s.code, shownMoved));
    const movedTo = shownMoved ? ` (last known at ${dbAt(shownMoved)}${movedRead?.kind === 'unread' ? `, which could not be read: ${movedRead.reason}` : ''})`
      : hostGen?.machine && code && hostGen.machine !== code.machine ? ` (its generation ${hostGen.generation} was written by ${hostGen.machine})` : '';
    const copyAhead = hostGen && hostGen.generation > ownGen ? `. If that main is gone for good, take over in the manager of the database at ${where}, which holds generation ${hostGen.generation}, above this copy's ${ownGen}` : '';
    const text = elsewhereText !== null ? elsewhereText
      : verdict.refusal === 'TK-MAINUP' ? `The main at ${where} still answers as the main, so this copy was not promoted. Hand it over from its own manager (that loses nothing), or ${stopBoth(' there')}${NOTHING}`
      : verdict.refusal === 'TK-MAINFENCED' ? `The main at ${where} answers, but refuses every session except replication (${reason}): a lane on its machine, such as a restore, holds a write fence on it. Let that lane finish there, then hand over from its manager${NOTHING}`
      : verdict.refusal === 'TK-MAINCOPY' ? `The database at ${where} now follows another database, so the main moved somewhere else${movedTo}; Join with the current main's code${copyAhead}${NOTHING}`
      : verdict.refusal === 'TK-MAINUP-P' ? `The main at ${where} still answers as the main, so this copy, which was promoted outside the manager, was not made the main; nothing was changed. Both databases accept writes now. ${ucFirst(stopBoth(" on the old main's machine"))}, then press Take over again; or remove this copy and add it again, which deletes every change made to it since it was promoted.`
      : verdict.refusal === 'TK-MAINFENCED-P' ? `The main at ${where} answers, but refuses every session except replication (${reason}): a lane on its machine, such as a restore, holds a write fence on it. This copy, which was promoted outside the manager, was not made the main; nothing was changed. Let that lane finish, then ${stopBoth(" on the old main's machine")} and press Take over again; or remove this copy and add it again.`
      : `The main was handed over to ${handover?.machine ?? 'another machine'}, not to this copy${otherRead && 'pem' in otherRead ? ` (it answers, as ${otherRead.kind === 'writable' ? 'a database that accepts writes' : 'a copy'})` : ''}; take over on ${handover?.machine ?? 'that machine'}'s manager${NOTHING}`;
    return withdraw(unchecked ? `${/[.?!]$/.test(text) ? text : `${text}.`} ${TK_PUSHED}` : text);
  }
  if (unchecked && verdict.mode === 'planned') return withdraw(TK_PUSHED);
  const rebound = 'mode' in verdict && (verdict.mode === 'unplanned' || verdict.mode === 'promoted') && confirmRead !== readKey;
  const ask = verdict.ask ?? (rebound ? (verdict.mode === 'promoted' ? 'W-PROMOTED' : 'W-UNPLANNED') : undefined);
  if (ask || (unchecked && !confirmUnchecked)) {
    const movedRead = shownMoved && seen.find(s => s.kind === 'unread' && fleetJoin.sameAddress(s.code, shownMoved));
    const unread = place.unread.filter(s => s !== movedRead).map(s => `${dbAt(s.code)} (${'reason' in s ? s.reason : ''})`);
    if (movedRead) unread.unshift(`${where}, which the join code names (${reason})`);
    const note = (movedRead ? ' This copy does not follow that main: to hand over from it, Join with its join code and Re-seed first.' : '')
      + (unread.length > 0 ? ` The manager could not read these other addresses of the list, so it can't confirm that none of them is the main: ${unread.join('; ')}.` : '')
      + (replicatedError ? ` The list this copy replicated from its main could not be read (${replicatedError}), so only the list this manager read${inst.fleetJoin?.addressesReadAt ? ` on ${utcText(inst.fleetJoin.addressesReadAt)}` : ''} was searched.` : '')
      + (handover && handover.slot !== rec.slot ? ((known >= handover.generation)
        ? ` This copy holds a hand-over to ${handover.machine} with generation ${handover.generation}, but generation ${known} is known here, so that hand-over was overtaken.`
        : !otherRow ? ` The main was being handed over to ${handover.machine} when this copy last received a change; that machine has no address here, so the manager can't read it; if it took over, taking over here makes two mains.`
        : ` The main was being handed over to ${otherRead ? dbAt(otherRead.code) : handover.machine} when this copy last received a change, and that machine did not answer (${otherRead && 'reason' in otherRead ? otherRead.reason : 'not read'}): if it took over, taking over here makes two mains.`) : '')
      + place.old.map(s => ` ${oldMainText(s, above)}, so it was not taken for the main. ${markOf(s) === true ? PUSHER_KEEPS :`Its bot may still run there: ${stopBoth(' there')}; no manager stops it after this take-over.`}`).join('')
      + place.newer.map(s => ` ${dbAt(s.code)} follows another database and holds generation ${genOf(s)}${'gen' in s && s.gen?.machine ? `, written by ${s.gen.machine}` : ''}, above this copy's ${ownGen}: this copy lacks the changes made since a switch or a restore raised it.`).join('')
      + (readBefore > ownGen ? ` This manager read generation ${readBefore} from the main before, above this copy's ${ownGen}: this copy lacks the changes made since a switch or a restore raised it.` : '');
    const body = switchWarning(ask === 'W-PROMOTED' || ('mode' in verdict && verdict.mode === 'promoted') ? 'W-PROMOTED' : 'W-UNPLANNED', movedRead ? dbAt(movedRead.code) : where, movedRead && 'reason' in movedRead ? movedRead.reason : reason, lastAt, verdict.inherit) + note;
    const bound = readKey ? { confirmRead: readKey } : {};
    if (unchecked) return { success: false, needsConfirm: true, status: 409, confirmFlag: 'confirmUnchecked' as const, ...bound, text: `${TK_PUSHED} ${body}${W_UNCHECKED_Q}` };
    return { success: false, needsConfirm: true, status: 409, ...bound, text: `${body}${markWarn ? W_RECEIVING : ''} Take over now?` };
  }
  if (unchecked) console.warn(`[Switch] ${inst.displayName}: taking over a copy whose main had not finished checking a push that replaced its database; the operator confirmed that no machine was pushing into the old main, or that the machine that pushed holds no newer database`);
  const planned = verdict.mode === 'planned' || (verdict.mode === 'resume' && intent?.planned === true);
  if (verdict.mode !== 'resume') {
    try {
      containerManager.updateInstanceFleetDbReplicaTakeover(botId, { startedAt: new Date().toISOString(), planned, generation: verdict.target, ...(verdict.inherit ? { inherit: verdict.inherit } : {}), ...(unchecked ? { unchecked: true } : {}), ...(moved ? { former: { machine: moved.machine, host: moved.host, port: moved.port, ...(movedCert(moved, listRows) ? { cert: movedCert(moved, listRows) } : {}) } } : {}) });
    } catch (err) {
      return refusal(`The take-over could not be recorded (${errText(err)})${NOTHING}`);
    }
  }
  admit();

  const blocked = await blockBotOnCopy(t, rec.db);
  if (blocked) return refusal(`The copy was not promoted: the bot's login to it could not be blocked first (${blocked}), and a copy promoted with that login open could be taken for the main before its generation is raised. The copy still follows the main; press Take over again.`);

  if (inRecovery) {
    const pr = await clusterSql(t, 'SELECT pg_promote(true, 60);', SWITCH_TIMING.promoteMs);
    if (!pr.ok || lastLine(pr.stdout) !== 't') {
      const again = await fleetJoin.readCopyFacts(rec);
      if (!again.ok || again.facts.inRecovery) {
        return refusal(`The copy was not promoted (${pr.ok ? 'it answered that the promotion did not finish within 60 seconds' : failText(pr)}); nothing else was changed. Press Take over again.`);
      }
    }
  }

  const othersRead = await metaSql(t, rec.db, COPIES_READ_SQL(rec.slot));
  const others: TakeoverTail['others'] = othersRead.ok ? { ok: true, names: copyNames(lastLineOrEmpty(othersRead.stdout)) } : { ok: false, error: failText(othersRead) };
  const oldRow = `
DO $$ BEGIN
IF to_regclass('smdb_manager.addresses') IS NOT NULL THEN
  DELETE FROM smdb_manager.addresses;
END IF;
END $$;
`;
  // D18, D19: over an unchecked mark the rows hold the pushing machine's live claims; a resume caps as the press that saved its intent did.
  const capShards = unchecked || (verdict.mode === 'resume' && intent?.unchecked === true);
  if (capShards) {
    const capped = await workSql(t, rec.db, SHARD_CAP_DO_SQL);
    if (!capped.ok) {
      return refusal(rowSecurityRefusal(capped.stderr, { container: rec.containerName, db: rec.db, user: rec.user })
        ?? `The copy is promoted, but its generation could not be raised (${failText(capped)}), so bots may not choose it over the old main. Press Take over again to finish.`);
    }
  }
  const raised = await metaSql(t, rec.db, raiseSql(machineNameOf(inst), verdict.target, oldRow));
  if (!raised.ok) return refusal(`The copy is promoted, but ${notRaised(raised)}, so bots may not choose it over the old main. Press Take over again to finish.`);
  const lifted = await liftBotBlock(t, rec.db);
  if (lifted) return refusal(`This machine's database is the main now (generation ${verdict.target}), but the bot's login to it is still blocked (${lifted}): the line the take-over put in its pg_hba.conf could not be removed. Press Take over again to finish.`);

  const intentNow = containerManager.getBot(botId)?.fleetDbReplica?.takeover;
  const inherit = intentNow?.inherit ?? verdict.inherit;
  const restoreNotice = inherit ? {
    file: inherit.file,
    text: `The main this copy took over from was restoring the dump ${inherit.file} (started ${whenText(inherit.at)}) and had not finished it when this copy last received a change, so this database may be missing data or hold a partial restore. Restore a dump before choosing Running (if this machine has none, copy one from the old main into this bot's backups folder: the Database screen says where), or dismiss this notice if the old main's manager showed that restore finished.`,
    at: new Date().toISOString(),
    doubt: true,
  } : undefined;
  const fresh = containerManager.getBot(botId);
  if (!fresh) return refusal(`The copy is promoted and its generation raised, but it could not be filed as this machine's database (${containerManager.faultReason('Bot not found')}). Press Take over again to finish.`);
  const formerMain = former ? { machine: former.code.machine, generation: Math.max(former.generation, ownGen), ...(moved ? { code: encodeJoinCode(moved) } : {}) } : undefined;
  const adopted = await fleetReplica.adoptPromotedReplica(fresh, { op: 'takeover', alone: !rec.publicHost, ...(restoreNotice ? { restoreNotice } : {}), ...(formerMain ? { formerMain } : {}) });
  if (!adopted.success && !adopted.flipped) {
    return refusal(`The copy is promoted and its generation raised, but it could not be filed as this machine's database (${adopted.error}). Press Take over again to finish.`);
  }
  console.log(`[Switch] ${inst.displayName}: took over as the main (generation ${verdict.target}, ${planned ? 'planned' : 'unplanned'})`);
  const filed = containerManager.getBot(botId);
  // An unreadable record says nothing about replication: the adopt answers success only with it enabled.
  const follows = filed ? !!filed.fleetDb?.replication : adopted.success;
  return {
    planned, target: verdict.target, others, noticeHere: !!restoreNotice, alone: adopted.alone === true, lastAt,
    former: (!code ? 'nocode' : adopted.alone === true ? 'alone' : follows ? 'follow' : 'norepl') as TakeoverTail['former'],
    ...(moved && code ? { formerAt: { main: dbAt(moved), code: fleetJoin.sameAddress(moved, code) ? `${where} with another certificate` : where, ...(toTarget ? { handover: true } : {}) } } : {}),
    ...(adopted.success ? {} : { enable: adopted.error || 'no reason given' }), ...(adopted.addresses ? { addresses: adopted.addresses } : {}),
  };
}

type TakeoverTail = {
  planned: boolean; target: number; others: { ok: true; names: string[] } | { ok: false; error: string }; noticeHere: boolean; enable?: string; alone: boolean;
  lastAt: string | null; addresses?: fleetJoin.AddressesOutcome; former: 'follow' | 'alone' | 'nocode' | 'norepl';
  formerAt?: { main: string; code: string; handover?: boolean };
};

const lastLineOrEmpty = (text: string) => text.trim().split('\n').map(l => l.trim()).filter(l => l && !/(^|: )(WARNING|NOTICE): /.test(l)).pop() ?? '';

/** T-OTHERS' entries from COPIES_READ_SQL's `<machine>|<client>` list (D50). */
function copyNames(line: string): string[] {
  if (!line) return [];
  return line.split(',').map(entry => {
    const [machine, client] = entry.split('|');
    if (machine) return machineText(machine);
    return client ? `a machine without an address (last connected from ${client})` : 'a machine without an address';
  });
}

const FORMER_TAIL: Record<TakeoverTail['former'], string> = {
  follow: ` This manager checks the old main every 5 minutes; if it runs again as a main below generation {target}, this manager adds this machine to its copy list, and the old main's manager then blocks its bot's login there and puts the bot in Off once it holds nothing it could not save. Rebuild it as a copy with Rejoin as a copy in its manager, which keeps a dump of it first. If it holds a higher generation (a restore or a switch there that this machine never read), this manager blocks the bot's login here instead. At the same generation, both managers block the bot's login and ask you to choose. While this manager cannot reach the old main, no manager reports two mains: if it still runs, ${stopBoth(' there')}.`,
  alone: " This machine has no address for other machines, so the old main's manager cannot learn of this switch: if the old main runs again, choose Off for the bot in its manager.",
  norepl: ' Replication is not enabled here, so this manager checks the old main every 5 minutes but cannot add this machine to its copy list, and the old main\'s manager does not learn of this switch: if the old main runs again, choose Off for the bot in its manager.',
  nocode: ' The join code stored here could not be read, so this manager cannot check the old main: if it runs again, choose Off for the bot in its manager, then rejoin it there as a copy of this machine.',
};

async function finishTakeover(botId: string, r: TakeoverTail, start: boolean): Promise<LaneOutcome> {
  const date = utcText(Date.now());
  let text = r.planned
    ? `This machine is the main now (generation ${r.target}, ${date}): the copy held every change of the old main and was promoted.`
    : `This machine is the main now (generation ${r.target}, ${date}). The old main's changes after ${whenText(r.lastAt)} are not here.${r.formerAt?.handover ? ` This manager checks ${r.formerAt.main} as the old main: the main was being handed over to it when this copy last received a change.` : r.formerAt ? ` The old main, as this machine last knew it, is at ${r.formerAt.main}; the join code named ${r.formerAt.code}.` : ''}${FORMER_TAIL[r.former].replace('{target}', String(r.target))}`;
  if (r.enable) text += ` Replication could not be enabled here (${r.enable}); enable it in the Replication section so other machines can use this database.`;
  if (r.alone) text += " This copy has no address for other machines, so it is the main only while it runs alone; other machines' bots cannot reach it.";
  text += fleetJoin.addressesText(r.addresses);
  if (r.others.ok && r.others.names.length > 0) text += ` The copies on ${r.others.names.join(', ')} followed the old main: on each of those machines, Join with this machine's join code, then Re-seed the copy.`;
  if (!r.others.ok) text += ` The manager could not read which other machines held copies of the old main (${r.others.error}); on each machine that did, Join with this machine's join code, then Re-seed the copy.`;
  const inst = containerManager.getBot(botId);
  const unread = inst ? null : containerManager.registryFault();
  if (unread) text += ` The bot was not started: ${unread} Once the file reads again, choose Running on the State screen.`;
  if (!inst) return { success: true, text };
  if (r.noticeHere || fleetBackup.shownRestoreNoticeFile(botId)) {
    text += " The bot was not started: the old main's restore had not finished, and its notice is on the Database screen.";
  } else if (!start) {
    text += ' The bot was not started; choose Running on the State screen when ready.';
  } else if (maintenance.maintenanceOf(inst).state === 'off') {
    text += " The bot's state is Off; choose Running on the State screen to start it here.";
  } else {
    const order = await maintenance.runMaintenanceOrder(botId, 'running', maintenance.maintenanceOf(inst).message);
    text += ` ${order.text}`;
    if (order.settled && await containerManager.appContainerRunning(botId, inst.sanitizedName) === false) {
      const started = await containerManager.startBot(botId, { step: true }).catch(err => ({ success: false, error: errText(err) }));
      if (!started.success) text += ` The bot did not start (${(started.error || 'no reason given').replace(/\.$/, '')}); press Start.`;
    }
  }
  const notice = await stepNotice(botId);
  const noticeText = notice ? noticeLine(notice, containerManager.getBot(botId)?.fleetDb, maintenance.maintenanceOf(containerManager.getBot(botId) ?? inst)) : '';
  if (noticeText) text += ` ${noticeText}`;
  const host = containerManager.getBot(botId)?.fleetDb?.replication?.publicHost;
  if (notice?.state === 'unsupported' && host && net.isIP(host)) {
    text += ` Other machines reach this database at the IP address ${host}; a bot build that cannot check a certificate by IP address cannot connect to it (this bot's build has no switch-notice hook, so it is such a build). Update the bots, or give this machine a DNS name and enable replication with it.`;
  }
  return { success: true, text };
}

// ─── Switch notice ───

/** The bot's login is open only in a settled Running, and without it the bot refuses the request for a notice. */
const settledRunning = (rec: MaintenanceRecord) => rec.state === 'running' && rec.settled;

/** The V-NOTICE line; '' when no notice is owed. stepNotice asks nothing while `db` is replaced or two mains are recorded, or outside a settled Running of `rec`. */
export function noticeLine(n: FleetDbSwitchNotice, db?: InstanceConfig['fleetDb'], rec?: MaintenanceRecord): string {
  const date = n.triedAt ? utcText(n.triedAt) : 'an unknown date';
  if (n.state === 'not-owed') return '';
  const noMain = db?.replacedBy ? ' The manager requests no switch notice here, because another database replaced this one as the main.'
    : db?.mainConflict ? ' The manager requests no switch notice here until you choose between the two mains.' : '';
  if (n.waiting) return noMain ? `The switch notice for generation ${n.generation} is not sent yet.${noMain}` : "The switch notice waits until the bot runs and its state is Running.";
  const paused = noMain || (rec && !settledRunning(rec) ? " The manager asks again only once the bot's state is Running." : '');
  const soon = n.soonUntil !== undefined && Date.now() + SWITCH_TIMING.tickMs < n.soonUntil;
  const hourly = paused || (soon ? ' The manager asks again within a minute.' : ' The manager asks again every hour while this database holds that generation.');
  const copy = n.channel === 'posted' ? ' A copy is in the owner messages channel.' : '';
  const note = n.note ? ` ${n.note}` : '';
  if (n.tie) {
    // The bot's text says what happened to the notice and what the tie means, so this line adds neither.
    const next = n.state !== 'sent' ? (n.present && !paused ? ' The manager asks again within an hour.' : hourly)
      : tieUnfinished(n) ? hourly : ' The manager does not ask again for that generation.';
    const last = n.again ? ` The manager's last request was on ${utcText(n.again.at)} (${n.again.error || 'no answer is recorded'}).` : '';
    return `The bot answered the request for a switch notice for generation ${n.generation} on ${date}: ${(n.error || 'no reason given').replace(/\.$/, '')}.${copy}${next}${note}${last}`;
  }
  if (n.state === 'sent') return `The owner was sent a switch notice for generation ${n.generation} on ${date}.${copy}${note}`;
  if (n.state === 'already') return `The bot posted no new switch notice for generation ${n.generation} on ${date}: ${n.note || 'no reason given'}`;
  if (n.state === 'refused') return `The bot did not post the switch notice for generation ${n.generation} (${n.error || 'no reason given'}).${hourly}`;
  if (n.state === 'unsupported') return "This bot's build has no switch-notice hook, so the owner got no message about this switch.";
  if (n.state === 'unknown') return `Whether the switch notice for generation ${n.generation} was posted can't be confirmed (${n.error || 'no reason given'})${paused ? `.${paused}` : '; the manager asks again within an hour, and the bot posts it only if it finds no notice of that generation.'}`;
  return `The switch notice for generation ${n.generation} is not sent yet (${n.error || 'not tried yet'})${paused ? `.${paused}` : soon ? '; the manager tries again within a minute.' : '; the manager tries again every hour.'}`;
}

/** N-b: the notice for the generation this main holds, sent at least once; null when none is owed. */
export async function stepNotice(botId: string, now = Date.now()): Promise<FleetDbSwitchNotice | null> {
  const inst = containerManager.getBot(botId);
  const db = inst?.fleetDb;
  if (!inst || !db) return null;
  if (db.replacedBy || db.mainConflict) return db.switchNotice ?? null;
  const read = await readGeneration({ container: db.containerName, user: db.user }, db.db);
  if (!read.ok || !read.row || read.row.generation < 2) return db.switchNotice ?? null;
  const row = read.row;
  const record = db.switchNotice?.generation === row.generation ? db.switchNotice : undefined;
  const app = await containerManager.appContainerRunning(botId);
  if (app !== true || !settledRunning(maintenance.maintenanceOf(containerManager.getBot(botId) ?? inst))) {
    if (record && !record.waiting) return record;
    const waiting: FleetDbSwitchNotice = { generation: row.generation, machine: row.machine, since: row.since, state: 'pending', waiting: true };
    if (!record) saveSwitch(botId, { switchNotice: waiting });
    return record ?? waiting;
  }
  if (!noticeDue(row, record?.waiting ? undefined : record, now, true)) return record ?? db.switchNotice ?? null;
  const pending: FleetDbSwitchNotice = { generation: row.generation, machine: row.machine, since: row.since, state: 'pending', triedAt: now };
  const standing = record?.present ? record : null;
  const pre = saveSwitch(botId, { switchNotice: standing ? { ...standing, again: { at: now } } : pending });
  if (pre) {
    console.error(`[Switch] ${inst.displayName}: the switch notice was not sent, because the manager could not record it first (${pre})`);
    return record ?? null;
  }
  const r = await callAppHook(inst, 'switch-notice', 'POST', { machine: row.machine, generation: row.generation, date: row.since ?? new Date(now).toISOString(), ...(standing ? { repeat: true } : {}) }, SWITCH_TIMING.noticeMs);
  const answer = noticeState(r, !!standing);
  const soonUntil = !record || record.waiting ? now + SWITCH_TIMING.noticeSoonMs : record.soonUntil;
  const next: FleetDbSwitchNotice = standing && !r.ok && !answer.tie
    ? { ...standing, again: { at: now, error: r.error || 'no reason given' } }
    : { ...pending, ...answer, ...(soonUntil !== undefined && now < soonUntil && notReady(r, answer) ? { soonUntil } : {}) };
  const after = saveSwitch(botId, { switchNotice: next });
  if (after) console.error(`[Switch] ${inst.displayName}: the switch notice outcome could not be recorded (${after})`);
  console.log(`[Switch] ${inst.displayName}: switch notice for generation ${row.generation}: ${next.state}${next.error ? ` (${next.error})` : ''}${next.again?.error ? `; the request to finish it failed (${next.again.error})` : ''}`);
  return next;
}

// ─── O11 Keep this machine as the main ───

const KEEP_REFUSED = 'this machine was not kept as the main';
const KEEP = 'Keep this machine as the main';

const PRESS_KEEP = `press ${KEEP}`;

type KeepBlock = { retiring: string } | { moves: RecordedMove[] } | { notice: string };

/** What the records hold against Keep this machine as the main, in the order its refusal names them; null when a press asks. */
function keepBlock(inst: InstanceConfig): KeepBlock | null {
  const db = inst.fleetDb!;
  if (db.retiringAt) return { retiring: containerManager.unfinishedRetireRefusal(db.retiringAt) };
  const moves = moveBesideMain(db) ? [] : recordedMoves(db);
  if (moves.length) return { moves };
  const notice = fleetBackup.shownRestoreNoticeFile(inst.id);
  return notice ? { notice } : null;
}

/** What the records alone refuse of Keep this machine as the main; null when it may read. */
export function keepRefusal(botId: string): string | null {
  const fault = containerManager.registryFault();
  if (fault) return fault;
  const inst = containerManager.getBot(botId);
  if (!inst) return null;
  const db = inst.fleetDb;
  if (!db) return `This instance holds no main database, so there is nothing to keep as the main${inst.fleetDbReplica ? ': press Take over to make its live copy the main' : ''}${NOTHING}`;
  const block = keepBlock(inst);
  if (!block) return null;
  if ('retiring' in block) return `${block.retiring}${NOTHING}`;
  const lead = 'notice' in block
    ? `A restore of ${block.notice} has not finished cleanly here (its notice is on the Database screen), so ${KEEP_REFUSED} and nothing was changed. `
    : `${ucFirst(KEEP_REFUSED)} and nothing was changed: ${block.moves[0].what}. `;
  if (db.replacedBy || db.mainConflict) return `${lead}${ucFirst(waysText(inst, { named: true }))}.`;
  if ('notice' in block) {
    const refused = fleetBackup.restoreRefusal(inst);
    const ends = [...(refused === null ? ['restore a dump again'] : []), ...(fleetBackup.noticeDismissable(botId) ? ['dismiss the notice'] : [])];
    return ends.length ? `${lead}${ucFirst(ends.join(' or '))} first.` : `${lead}The notice stays until a dump is restored, and a restore is refused now: ${refused}.`;
  }
  const { stays, follows } = block.moves[0];
  return `${lead}${ucFirst(stays)}; then ${PRESS_KEEP}.${follows ? ` ${ucFirst(follows)}.` : ''}`;
}

// ─── The ways on ───

/** `first`: what this machine lacks for it (fleetReplica.copyNeeds); `text` begins with it. */
interface Way { kind: 'rejoin' | 'code' | 'decommission' | 'keep' | 'restore'; text: string; first: string }
export interface WaysOpts extends WayOpts {
  /** Rejoin as a copy was refused by what it read: neither it nor its pasted code is named. */
  noRejoin?: boolean;
  /** The machine of the recorded hand-over was found to be the main, so its Cancel is refused. */
  noCancel?: boolean;
  /** Names the recorded main in the rejoin. */
  named?: boolean;
  /** Whose join code a pasted one is; the recorded main's when absent. */
  code?: string;
}
/** `follow` makes this machine a copy of the main, after a dump; `stay` goes on with this database; `closed` says why neither is open. */
export interface Ways { follow: Way | null; stay: Way | null; closed: string }

/** A decommission removes the app's mode key, and the join of the live copy is refused without it. */
function decommissionText(inst: InstanceConfig, code: string): string {
  const mode = findAppCapabilities(inst.sourceUrl)?.companionDb?.env.mode;
  return `decommission this database${mode ? `, set Data Backend to ${mode.value} in the env editor` : ''} and add a live copy with ${code}`;
}

const inOrder = (presses: string[]): string => presses.filter(Boolean).join(' and then ');

/** The presses that give this machine what copyNeeds names. */
const firstText = (inst: InstanceConfig): string => inOrder(fleetReplica.copyNeeds(inst).map(n => n.first));

/** Why the Build that a missing compose file needs is refused now; null when none is needed or it is open. */
const buildRefused = (inst: InstanceConfig, opts: WaysOpts): string | null =>
  (fleetReplica.copyNeeds(inst).some(n => n.kind === 'compose') ? containerManager.buildPreflightRefusal(inst.id, opts.laneOver)?.error ?? null : null);

/** The first way open of those that make this machine a copy: each is asked of its own admission check, also as if the bot were stopped. */
function followWay(inst: InstanceConfig, opts: WaysOpts): Way | null {
  if (operationOn(inst, opts) ?? buildRefused(inst, opts)) return null;
  const first = firstText(inst);
  const ask = (stopped: boolean) => ({ stopped: stopped || opts.stopped === true, laneOver: opts.laneOver === true, ready: true });
  const open = (kind: Way['kind'], text: string, refused: (a: fleetReplica.WayAsk) => unknown): Way | null =>
    (!refused(ask(false)) ? { kind, first, text: inOrder([first, text]) } : !refused(ask(true)) ? { kind, first, text: inOrder([first, 'stop the bot here', text]) } : null);
  const main = inst.fleetDb!.replacedBy ?? inst.fleetDb!.mainConflict;
  const rejoin = (a: fleetReplica.WayAsk) => fleetReplica.reseedRefusal(inst, a);
  const code = opts.code ?? `${main ? main.machine : 'the main'}'s join code`;
  return (opts.noRejoin || opts.code || !(pushWithCode(inst.fleetDb!) || recordedMainCode(inst).ok) ? null : open('rejoin', `rejoin this machine as a copy${opts.named && main ? ` of ${main.machine}` : ''}`, rejoin))
    ?? (opts.noRejoin ? null : open('code', `rejoin this machine as a copy with ${code}`, a => pastedCodeRefusal(inst) ?? rejoin(a)))
    ?? open('decommission', decommissionText(inst, opts.code ?? "that main's join code"), a => fleetReplica.decommissionRefusal(inst, a));
}

/** Keep this machine as the main, or the restore that ends an unfinished push, after the presses that end what the records hold against it. */
function stayWay(inst: InstanceConfig, opts: WaysOpts): Way | null {
  if (operationOn(inst, opts)) return null;
  const db = inst.fleetDb!;
  const block = keepBlock(inst);
  if (block && 'retiring' in block) return null;
  const ending = block && 'moves' in block ? block.moves.filter(m => m.kind !== 'push-here') : [];
  if (ending.some(m => !m.first || (opts.noCancel && m.kind === 'hand-over'))) return null;
  const then: InstanceConfig = { ...inst, ...(opts.laneOver ? { migrate: undefined } : {}), ...(ending.length ? { fleetDb: { ...db, receive: undefined, handover: undefined } } : {}) };
  // A stopped database starts from the deployed compose file, and whether it runs is not on record.
  const noBuild = buildRefused(inst, opts);
  const first = !noBuild && fleetReplica.copyNeeds(inst).some(n => n.kind === 'compose') ? firstText(inst) : '';
  const running = noBuild ? `while this database runs (a stopped one needs a Build first, which is refused now: ${withoutNothing(noBuild).replace(/\.$/, '')}), ` : '';
  const way = (kind: Way['kind'], ...presses: string[]): Way => ({ kind, first, text: `${running}${inOrder([first, ...ending.map(m => m.first!), ...presses])}` });
  const left = keepBlock(then);
  if (!left) return way('keep', PRESS_KEEP);
  if ('notice' in left && fleetBackup.noticeDismissable(inst.id)) return way('keep', 'dismiss the restore notice', PRESS_KEEP);
  if (opts.noRestore || fleetBackup.restoreRefusal(then) !== null) return null;
  return way('restore', `restore ${'moves' in left ? `the dump ${db.pushBroken!.safetyDump}` : 'a dump'} with the bot in Maintenance or Off`);
}

/** The operation that refuses every way on until it ends. A refused Build is none: Keep needs it only for a stopped database. */
const operationOn = (inst: InstanceConfig, opts: WaysOpts): string | null => containerManager.registryFault() ?? fleetReplica.openOperationRefusal(inst.id, opts.laneOver)?.error ?? null;

function closedText(inst: InstanceConfig, opts: WaysOpts = {}): string {
  const why = operationOn(inst, opts) ?? buildRefused(inst, opts) ?? fleetReplica.decommissionRefusal(inst, {})?.error ?? fleetReplica.reseedRefusal(inst, {})?.error;
  return why ? withoutNothing(why).replace(/\.$/, '') : 'no action is open here';
}

/** What this bot's records admit now to a main that another database replaced, or that ties with a second one; the one that follows the other main first. */
export function waysOn(inst: InstanceConfig, opts: WaysOpts = {}): Ways {
  const follow = followWay(inst, opts);
  const stay = stayWay(inst, opts);
  return { follow, stay, closed: follow || stay ? '' : `every way on is refused now: ${closedText(inst, opts)}` };
}

function waysText(inst: InstanceConfig, opts: WaysOpts = {}): string {
  const { follow, stay, closed } = waysOn(inst, opts);
  const shared = follow?.first && follow.first === stay?.first ? `${stay.first} and then ` : '';
  return [follow?.text, stay?.text.slice(shared.length)].filter(Boolean).join(', or ') || closed;
}
setWaysClause(waysText);

/** Why a press of Keep is refused now, and what comes before it. */
function keepClosed(inst: InstanceConfig, stay: Way | null): string {
  const block = keepBlock(inst);
  if (!block) return '';
  if ('retiring' in block) return `${KEEP} is refused now. ${block.retiring}.`;
  const what = 'notice' in block ? `a restore of ${block.notice} has not finished cleanly here` : block.moves[0].what;
  return `${KEEP} is refused now, because ${what}${stay ? `: ${stay.text}` : ''}.`;
}

/** The ways on as the line and the badges of a replaced main say them; null while none is recorded. */
export function replacedWays(inst: InstanceConfig): string | null {
  if (!inst.fleetDb?.replacedBy) return null;
  const { follow, stay, closed } = waysOn(inst);
  if (!follow && !stay) return `${ucFirst(closed)}.`;
  return [
    ...(follow ? [`${ucFirst(follow.text)}.`] : []),
    keepClosed(inst, stay) || `To keep this database instead, ${stay?.text ?? PRESS_KEEP}; it says what it found before it acts.`,
  ].join(' ');
}

interface KeepDb {
  machine: string; host: string; port: number; cert?: string;
  /** How a sentence about a failed read names it. */
  who: string;
  record?: { at: string; generation: number; as: string };
  /** The generation it answered with and, of one that accepts writes, its receive mark; null when it was not read, for the reason in `unread`. */
  read: { main: boolean; generation: number; receiveMark: boolean | null } | null;
  unread: string;
}
interface SwitchNotice { generation: number; machines: string[]; date: string }
interface KeepFacts { own: GenRow | null; dbs: KeepDb[]; notice: SwitchNotice | null; unread: string[] }

/** The newest switch notice, read by the bot, or why it was not read. */
async function readSwitchNotice(inst: InstanceConfig): Promise<{ ok: true; notice: SwitchNotice | null } | { ok: false; cause: string }> {
  const rec = maintenance.maintenanceOf(inst);
  if (rec.state === 'off' && rec.settled) return { ok: false, cause: 'the bot is Off here' };
  const app = await containerManager.appContainerRunning(inst.id);
  if (app !== true) {
    return { ok: false, cause: rec.state === 'off' ? 'the bot is Off here' : app === false ? 'the bot does not run here' : 'docker did not say whether the bot runs' };
  }
  const r = await callAppHook(inst, 'switch-notice', 'GET', undefined, SWITCH_TIMING.noticeMs);
  if (!r.ok) return { ok: false, cause: r.error || 'no reason given' };
  const n = (r.body as { notice?: unknown } | undefined)?.notice;
  if (n === null) return { ok: true, notice: null };
  const { generation, machines, date } = (n ?? {}) as { generation?: unknown; machines?: unknown; date?: unknown };
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || !Array.isArray(machines) || !machines.length || !machines.every(m => typeof m === 'string')) {
    return { ok: false, cause: 'the bot answered no notice the manager can read' };
  }
  return { ok: true, notice: { generation, machines: machines.map(machineText), date: typeof date === 'string' ? date : '' } };
}

/** Everything Keep's question and its target rest on; it writes nothing, blocks no login and sends no message. */
async function keepRead(inst: InstanceConfig): Promise<{ ok: true; facts: KeepFacts } | { ok: false; error: string }> {
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  const own = await ownGeneration(t, db.db);
  if (!own.ok) return own;
  const notice = await readSwitchNotice(inst);
  const others = await listOthers(inst);
  const h = db.handover;
  const receiver = h?.mode === 'push' && h.host && h.port ? { host: h.host, port: h.port } : null;
  for (const d of others.dbs) {
    if (receiver && fleetJoin.sameAddress(d, receiver)) d.unread = `${KEEP} does not read the machine of a recorded push`;
    else await readOther(inst, d);
  }
  // The question's own sentence about the push names a receiver that has no record of its own.
  const shown = others.dbs.filter(d => d.record || !receiver || !fleetJoin.sameAddress(d, receiver));
  return { ok: true, facts: {
    own: own.row, dbs: shown, notice: notice.ok ? notice.notice : null,
    unread: [
      ...(notice.ok ? [] : [`the switch notices could not be read (${notice.cause})`]),
      ...shown.filter(d => !d.read && !d.record).map(d => d.unread),
      ...others.unlisted,
    ],
  } };
}

/** The other databases of this bot that this one knows, none of them read yet; `unlisted`: what kept one from the list; `listFailed`: its list of copies did not read. */
async function listOthers(inst: InstanceConfig): Promise<{ dbs: KeepDb[]; unlisted: string[]; listFailed: boolean }> {
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  const dbs: KeepDb[] = [];
  const add = (d: Pick<KeepDb, 'machine' | 'host' | 'port' | 'cert' | 'record'>, who = d.machine) => {
    const known = dbs.find(k => fleetJoin.sameAddress(k, d));
    if (!known) dbs.push({ ...d, who, read: null, unread: '' });
    else if (!known.cert) known.cert = d.cert;
  };
  const recorded = (r: FleetDbReplaced | FleetDbConflict, as: string) => add({ machine: r.machine, host: r.host, port: r.port, cert: r.cert, record: { at: r.at, generation: r.generation, as } });
  if (db.replacedBy) recorded(db.replacedBy, 'the main that replaced this database');
  if (db.mainConflict) recorded(db.mainConflict, 'a second main');
  const listErrors: string[] = [];
  if (db.replication) {
    const list = await readOwnPeers(inst);
    if (list.ok) list.rows.forEach(p => add(p));
    else listErrors.push(list.error);
  }
  const fm = db.formerMain;
  if (fm) add({ machine: fm.machine, host: fm.host, port: fm.port }, `the old main ${fm.machine}`);
  const nameless: string[] = [];
  if (db.replication) {
    const copies = await metaSql(t, db.db, COPIES_READ_SQL(copySlot(inst.id)));
    if (copies.ok) nameless.push(...copyNames(lastLineOrEmpty(copies.stdout)).filter(name => !dbs.some(d => machineText(d.machine) === name)));
    else listErrors.push(failText(copies));
  }
  return { dbs, listFailed: listErrors.length > 0, unlisted: [
    ...[...new Set(listErrors)].map(e => `the list of this database's copies could not be read (${e})`),
    ...nameless.map(name => `a copy on ${name} has no address this manager can read, so whether it took over is not known`),
  ] };
}

async function readOther(inst: InstanceConfig, d: KeepDb): Promise<void> {
  const probe = await probeTarget(inst, d);
  const p = probe.verdict;
  if (p && (p.kind === 'writable' || p.kind === 'in-recovery')) d.read = { main: p.kind === 'writable', generation: p.gen?.generation ?? 0, receiveMark: p.receiveMark };
  else d.unread = peerUnchecked(d.who, probe);
}

const uncheckedText = (unread: string[]) => `The manager could not check everything: ${unread.join('; ')}. What it could not read can hold a higher generation.`;

/**
 * The other databases this one knows, for a press that makes this machine the main again after `gone` took over: the
 * refusal while one of them is a main at `gone`'s generation or above it; else `found`, what was read of them and what
 * was not, `since`, that a machine this one does not know can have taken over, the highest generation on record or read,
 * and whether the list of copies did not read. `words`: `level` names that generation, `refused` continues the refusal after it. The copies are listed only
 * while this machine's database runs.
 */
async function readOtherMains(
  inst: InstanceConfig, gone: { machine: string; host?: string; port?: number; generation: number },
  words: { level: string; refused: (machine: string) => string; again: string; follow: string; press: string },
): Promise<{ refuse: string } | { found: string; since: string; above: number; listFailed: boolean }> {
  const list = await listOthers(inst);
  const { host, port } = gone;
  const others = list.dbs.filter(d => !host || !port || !fleetJoin.sameAddress(d, { host, port }));
  for (const d of others) await readOther(inst, d);
  const main = others.find(d => d.read?.main && d.read.generation >= gone.generation && d.read.receiveMark !== true);
  if (main) {
    return { refuse: `${main.machine} (${main.host}:${main.port}) accepts writes now with generation ${main.read!.generation}, not below ${words.level}, ${words.refused(main.machine)}. If the bot is to go on here all the same, ${stopBoth(` on ${main.machine}`)}, then ${words.again}` };
  }
  const seen = others.flatMap(d => {
    if (!d.read || (!d.read.main && d.read.generation <= gone.generation)) return [];
    const its = ` ${d.machine} (${d.host}:${d.port})`;
    return !d.read.main ? [`${its} is a live copy with generation ${d.read.generation}, above ${words.level}, so another database can be the main.`]
      : [`${its} accepts writes with generation ${d.read.generation}${d.read.receiveMark === true ? `, but it ${fleetJoin.RECEIVING}` : `, below ${gone.generation}`}.`];
  }).join('');
  const unread = [...others.filter(d => !d.read).map(d => d.unread), ...list.unlisted];
  return {
    found: `${seen}${unread.length ? ` ${uncheckedText(unread)}` : ''}`,
    since: ` Another machine can have taken over from ${gone.machine} since, with a higher generation. If one did, answer no${words.follow ? ` and ${words.follow}` : ''}: ${words.press} here makes a second main beside it, without what the bot saved there.`,
    above: Math.max(gone.generation, ...others.flatMap(d => [d.read?.generation ?? 0, d.record?.generation ?? 0])),
    listFailed: list.listFailed,
  };
}

/**
 * What a restore meets while a replacement is recorded: the refusal while that machine, or one that took over from it,
 * answers as the main, else the question that names it, and the highest generation on record or read elsewhere. Null
 * when none is recorded. A stopped database runs only while its list of copies is read; `left`: it did not stop again;
 * `unlisted`: that list did not read, whatever the cause.
 */
export async function replacedRestore(botId: string, file: string): Promise<({ refuse: string } | { ask: string; above: number; unlisted?: boolean }) & { left?: string } | null> {
  while (switchTickOn(botId)) await pause(100);
  const inst = containerManager.getBot(botId);
  const w = inst?.fleetDb?.replacedBy;
  if (!inst || !w) return null;
  const at = `${w.machine} (${w.host}:${w.port})`;
  const probe = await probeTarget(inst, w);
  const p = probe.verdict;
  const g = p && 'gen' in p ? p.gen?.generation ?? 0 : 0;
  if (p?.kind === 'fenced' || (p?.kind === 'writable' && g >= w.generation && p.receiveMark !== true)) {
    const instead = followWay(inst, {});
    const found = p.kind === 'fenced' ? `${at} replaced this database as the main, and its database runs there under a write fence (a restore or another step on ${w.machine} sets one)`
      : `${at} replaced this database as the main and accepts writes now with generation ${g}`;
    return { refuse: `${found}, so a restore here would make a second main${instead ? `; ${instead.text} instead` : ''}. If the bot is to go on here all the same, ${stopBoth(` on ${w.machine}`)}, then restore again` };
  }
  const found = p?.kind === 'in-recovery' ? `${w.machine} is a live copy with generation ${g} now, so another database can be the main`
    : p?.kind === 'writable' ? `its database accepts writes with generation ${g} now, ${p.receiveMark === true ? `but it ${fleetJoin.RECEIVING}` : `below ${w.generation}`}`
      : `it could not be read now: ${peerUnchecked(w.machine, probe)}`;
  // Only a database with replication lists copies; one whose volume was set aside has none, and its start is the restore's own.
  const started = inst.fleetDb!.replication ? await startForPress(inst) : null;
  let others: Awaited<ReturnType<typeof readOtherMains>>;
  let left: string | null = null;
  try {
    others = await readOtherMains(inst, w, {
      level: `the ${w.generation} of ${w.machine}`,
      refused: m => {
        const instead = followWay(inst, { code: `${m}'s join code` });
        return `the main recorded here as the one that replaced this database, so a restore here would make a second main${instead ? `; ${instead.text} instead` : ''}`;
      },
      again: 'restore again',
      follow: followWay(inst, { code: "that machine's join code" })?.text ?? '', press: 'a restore',
    });
  } finally {
    if (started) left = await started.stopAgain();
  }
  const stands = left ? { left } : {};
  if ('refuse' in others) return { ...others, ...stands };
  const above = Math.max(g, others.above);
  const pushed = inst.fleetDb!.pushBroken ? ' The machine whose push into this database did not finish is not on record here; it ran as the main, so what the bot saved there that is not in this dump is lost here too.' : '';
  return { ...stands, ...(others.listFailed ? { unlisted: true } : {}), above, ask: `${at} was recorded here on ${whenText(w.at)} as the main that replaced this database, with generation ${w.generation}, and ${found}.${others.found}${others.since} Restore ${file} here only if ${w.machine} is lost for good: this machine is then the main again, above generation ${above}, with what this dump holds. What the bot saved on ${w.machine} that is not in this dump is lost if this machine goes on.${pushed} If ${w.machine} comes back, two machines may run the bot until its manager reads this database or you choose Off for the bot there. Restore ${file}?` };
}

/** The recorded move Keep leaves standing: its name, and what the question says of its machine. */
function keepMoveTexts(db: NonNullable<InstanceConfig['fleetDb']>, kind: RecordedMove['kind']): { name: string; asks: string; push: string } {
  const h = db.handover;
  const m = h?.machine || 'another machine';
  const g = h?.generation === undefined ? 'a generation that is not on record here' : `generation ${h.generation}`;
  const push = (from: string) => ` A push from ${from} into this database is refused while this database's generation is the higher one. Before that push, press ${KEEP} in that machine's manager, and again if the push is still refused for the generation.`;
  if (kind === 'no-address') {
    return {
      name: `The hand-over to ${m}`, push: push(m),
      asks: `${m} has no address for other machines, so the manager cannot read it and can't confirm whether it took over. A take-over there writes ${g}, and what ${m} saved after it is not here. If ${m} is a main with a lower generation than this database's new one, its manager stops the bot there once it reads this database.`,
    };
  }
  if (kind === 'push') {
    return {
      name: `The push to ${m}`, push: '',
      asks: h?.phase === 'done' ? `${m} took over as the main with ${g} and was not read now.` : `${m} was not read now; if the push finished there, ${m} is the main with ${g} or higher.`,
    };
  }
  return {
    name: 'The push into this database that did not finish', push: push('the machine that pushed'),
    asks: 'The machine that pushed is not on record here and was not read; it ran as the main, so it can hold changes this database lacks.',
  };
}

const unsettledLogin = (rec: MaintenanceRecord) => `The bot's change to ${STATE_NAME[rec.state]} is not confirmed yet, so this leaves its login as it is, and the manager can't confirm whether that login is open. Choose Running to open it.`;

/** The target, the question and the sentences of the reply, all from one read, so the press and the yes cannot differ. */
function keepPlan(inst: InstanceConfig, facts: KeepFacts): { target: number; question: string; move: { still: string } | null; tail: string } {
  const db = inst.fleetDb!;
  const { own, dbs, notice, unread } = facts;
  const rec = maintenance.maintenanceOf(inst);
  const mine = own?.generation ?? 0;
  const numbers = [1, mine, ...dbs.flatMap(d => [d.read?.generation, d.record?.generation]), notice?.generation, db.switchNotice?.generation, db.handover?.generation, db.handover?.runAgainGeneration];
  const target = Math.max(...numbers.filter((n): n is number => n !== undefined)) + 1;

  const at = (d: KeepDb) => `${d.machine} (${d.host}:${d.port})`;
  const recordText = (r: NonNullable<KeepDb['record']>) => `recorded here on ${whenText(r.at)} as ${r.as}, with generation ${r.generation}`;
  const writable = dbs.filter(d => d.read?.main);
  const mains = writable.filter(d => d.read!.receiveMark === false);
  const accepts = (d: KeepDb) => `accepts writes with generation ${d.read!.generation}${d.read!.receiveMark === true ? `, but it ${fleetJoin.RECEIVING}, so it is not a main`
    : d.read!.receiveMark === false ? '' : ", but whether it holds a push that did not finish could not be read, so the manager can't confirm that it is a main"}.`;
  const copies = dbs.filter(d => d.read && !d.read.main && (d.record || d.read.generation > mine));
  const lost = dbs.filter(d => !d.read && d.record);
  const found = [
    ...[...writable, ...copies].flatMap(d => [
      `${at(d)} ${d.read!.main ? accepts(d) : `is a live copy with generation ${d.read!.generation}.`}`,
      ...(d.record ? [`It was ${recordText(d.record)}.`] : []),
    ]),
    ...lost.map(d => `${at(d)} was ${recordText(d.record!)}, and could not be read now: ${d.unread}.`),
  ];
  // This database's own notice carries the name in its row, which can differ from the machine's present one.
  const noticeShown = !!notice && (notice.generation > mine || (notice.generation === mine && notice.machines.some(m => m !== own?.machine)));
  if (noticeShown) found.push(`The newest switch notice, dated ${whenText(notice.date)}, names ${notice.machines.join(' and ')} as the main with generation ${notice.generation}.`);
  if (!found.length) found.push(unread.length ? 'The manager found no other main in what it could read.' : 'The manager found no other main.');
  const unreadText = unread.length ? [uncheckedText(unread)] : [];

  const others = noticeShown ? notice.machines.filter(m => m !== own?.machine && m !== machineNameOf(inst)) : [];
  const beside = moveBesideMain(db);
  const texts = beside && keepMoveTexts(db, beside.kind);
  const moved = beside && db.handover?.machine ? machineText(db.handover.machine) : null;
  const notMoved = (names: string[]) => [...new Set(names)].filter(m => machineText(m) !== moved);
  const named = notMoved([...mains, ...copies, ...lost].map(d => d.machine).concat(others));
  const login = !rec.settled ? unsettledLogin(rec)
    : rec.state === 'running' ? 'The bots that reach it then use it, and no database with a lower generation.'
      : `The bot's state here is ${STATE_NAME[rec.state]}, so its login stays blocked until you choose Running; the bots that reach this database use it after that.`;
  const question = [
    `Make this machine the main of ${inst.displayName}? This database has generation ${mine}.`,
    ...found, ...unreadText,
    ...(texts ? [`${texts.name} stays recorded, and the bot does not start here until that is ended.`, texts.asks] : []),
    `Confirm to raise this database to generation ${target}.`,
    ...(texts ? [] : [login]),
    'Nothing is copied from another database: what was saved only there stays there.',
    ...(named.length ? [`To go on with ${named.join(' or ')} instead, answer no, make it the main in its own Bot Manager, and rejoin this machine as its copy.`] : []),
  ].join(' ');

  const told = notMoved([...writable.filter(d => d.read!.receiveMark !== true), ...copies.filter(d => d.record), ...lost].map(d => d.machine).concat(others));
  const tail = [
    ...told.flatMap(w => (db.replication
      ? [
        `The manager can't confirm when ${w}'s manager reads this generation: it checks every 5 minutes while it can reach this machine, then blocks its bot's login there and puts the bot in Off once it holds nothing it could not save.`,
        `To make ${w} a copy of this database, press Rejoin as a copy in its manager, which keeps a dump of its database first. When that is refused because of the timelines of the two databases, decommission the database there, which also dumps it first, and add a live copy with this machine's join code.`,
      ]
      : [`This machine has no address for other machines, so ${w}'s manager cannot learn of this choice: choose Off for the bot in that machine's manager.`])),
    ...unreadText,
  ].join(' ');
  const receiving = db.receive ? ' This database still waits to receive a main: for every way but the move back, press Stop receiving first.' : '';
  return { target, question, move: beside && texts && { still: `${texts.name} is still recorded: ${beside.ends}.${receiving}${texts.push}` }, tail };
}

/**
 * A press reads, asks and changes nothing; a stopped database runs only while it is read. The yes carries the question it
 * answers (`confirmRead`): it reads again, and raises this database above everything read or on record only when the
 * question is still the same.
 */
export async function keepMain(botId: string, confirm = false, confirmRead = ''): Promise<LaneOutcome> {
  // A check that read this database before the raise would record a replacement after it, and its probes use the same container name.
  while (switchTickOn(botId)) await pause(100);
  const refused = keepRefusal(botId);
  if (refused) return refusal(refused);
  const inst = containerManager.getBot(botId);
  if (!inst) return noBotRefusal();
  return onStartedDb(inst, KEEP_REFUSED, false, () => keepStarted(inst, confirm, confirmRead));
}

async function keepStarted(inst: InstanceConfig, confirm: boolean, confirmRead: string): Promise<LaneOutcome> {
  const botId = inst.id;
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  const fence = await dbLogin.readWriteFence(t);
  // Beside these two moves a restore, which lifts a fence, is refused, and what ends the move is refused until Keep.
  const passes = !!moveBesideMain(db) && (handoverNoAddress(db.handover) || (db.handover?.mode === 'push' && db.handover.phase === 'done'));
  const fenced = fence.ok && passes ? null : fenceRefusal(fence, KEEP_REFUSED);
  if (fenced) return refusal(fenced);
  const read = await keepRead(inst);
  if (!read.ok) return refusal(`The generation could not be raised (${read.error})${NOTHING}`);
  const changed = keepRefusal(botId);
  if (changed) return refusal(changed);
  const plan = keepPlan(containerManager.getBot(botId) ?? inst, read.facts);
  if (!confirm || confirmRead !== plan.question) return { success: false, needsConfirm: true, status: 409, text: plan.question, confirmRead: plan.question };

  const raised = await (passes ? raisePastFence : metaSql)(t, db.db, raiseSql(machineNameOf(inst), plan.target));
  if (!raised.ok && nothingCommitted(raised)) return refusal(`The generation could not be raised (${failText(raised)})${NOTHING}`);
  const row = raised.ok ? parseGenRow(raised.stdout) : null;
  if (!row) {
    const why = raised.ok ? `the raise answered '${lastLine(raised.stdout)}'` : failText(raised);
    return refusal(`The manager can't confirm whether this database's generation was raised to ${plan.target} (${why}); the bot's login and the records here were not changed. Press ${KEEP} again: it reads the generation and asks again.`);
  }
  const holds = `This database holds generation ${row.generation} now`;
  console.log(`[Switch] ${inst.displayName}: kept as the main on the owner's choice (generation ${row.generation})`);

  const now = containerManager.getBot(botId) ?? inst;
  const rec = maintenance.maintenanceOf(now);
  const record = now.fleetDb?.replacedBy ?? now.fleetDb?.mainConflict;
  let login: string;
  const left = fenceLeftText(fence);
  if (plan.move) login = `. ${plan.move.still}${left && `${left} End the ${handoverNoAddress(db.handover) ? 'hand-over' : 'push'} first: a restore is refused while it is recorded, and ${handoverNoAddress(db.handover) ? 'Run the main here again' : 'Cancel the move'} does not need the fence lifted.`}`;
  else if (!rec.settled) login = `. ${unsettledLogin(rec)}`;
  else if (rec.state !== 'running') login = `; the bot's state here is ${STATE_NAME[rec.state]}, so its login stays blocked until you choose Running.`;
  else {
    const opened = await dbLogin.openBotLogin(t);
    if (!opened.ok) return refusal(`${holds}, but the bot's login here could not be opened (${opened.error})${record ? `, so ${record.machine} stays recorded here` : ''}. Press ${KEEP} again: it asks again and raises once more.`);
    login = ", and the bot's login is open here.";
  }
  const clear = record ? saveSwitch(botId, { mainConflict: null, replacedBy: null, ...withoutOwedRebuild(now.fleetDb?.handover) }) : null;
  return { success: true, text: `${holds}${login}${plan.tail ? ` ${plan.tail}` : ''}${clear ? NOTREC_TAIL(clear) : ''}` };
}

/** The record of a finished push once Keep was confirmed beside it: the check starts the rebuild it owed no more, only Rejoin as a copy does. */
function withoutOwedRebuild(h: FleetDbHandover | undefined): { handover?: FleetDbHandover } {
  if (h?.mode !== 'push' || !(h.rejoinOwed || h.rejoinError)) return {};
  const { rejoinOwed: _owed, rejoinError: _reason, rejoinTriedAt: _at, ...kept } = h;
  return { handover: kept };
}

const STATE_NAME: Record<string, string> = { running: 'Running', maintenance: 'Maintenance', off: 'Off' };

// ─── The tick ───

const peerCheckedAt = new Map<string, number>();
const rejoinCheckedAt = new Map<string, number>();
const syncLogged = new Map<string, string>();
const formerLogged = new Map<string, string>();
let tickTimer: NodeJS.Timeout | null = null;
let firstTimer: NodeJS.Timeout | null = null;
let tickRunning = false;

/** R5: the rows ownPeers probes. */
export function ownPeersSql(ownSlot: string): string {
  if (!SLOT_RE.test(ownSlot)) throw new Error(`${ownSlot} is not a slot name`);
  return `SELECT 'addr|' || a.host || '|' || a.port || '|' || a.machine || '|' || replace(a.cert, E'\\n', '~')
FROM smdb_manager.addresses a
WHERE a.slot ~ '^fleet_standby_[0-9a-f]{32}$' AND a.slot <> '${ownSlot}'
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_auth_members m ON m.member = r.oid
              WHERE r.rolname = 'smdb_copy_' || pg_catalog.substr(a.slot, 15) AND r.rolcanlogin
                AND m.roleid = pg_catalog.to_regrole('smdb_copies'))
ORDER BY a.host, a.port;`;
}

type OwnPeer = NonNullable<ReturnType<typeof parseAddress>>;

/** This main's own copies, as its address list holds them: rows of member logins with LOGIN, the own slot left out (R5). */
async function readOwnPeers(inst: InstanceConfig): Promise<{ ok: true; rows: OwnPeer[] } | { ok: false; error: string }> {
  const db = inst.fleetDb!;
  const r = await metaSql({ container: db.containerName, user: db.user }, db.db, ownPeersSql(copySlot(inst.id)));
  if (!r.ok) return { ok: false, error: failText(r) };
  return { ok: true, rows: r.stdout.split('\n').map(l => parseAddress(l.trim())).filter((a): a is OwnPeer => a !== null) };
}

/** Those rows for the peer check, which keeps a failed read for the view. */
async function ownPeers(inst: InstanceConfig): Promise<OwnPeer[]> {
  const read = await readOwnPeers(inst);
  peerStep(inst, 'peers', 'unread', read.ok ? '' : `the list of its copies could not be read (${read.error})`);
  return read.ok ? read.rows : [];
}

/** R3's failures and unread lines, logged once per distinct text; keyed by bot and step. */
const loginsLogged = new Map<string, string>();
const unreadLogged = new Map<string, Set<string>>();
/** The members of smdb_copies seen since the manager started, per bot (W15). */
const knownLogins = new Map<string, Set<string>>();

function stepError(inst: InstanceConfig, step: string, what: string, error: string): void {
  const key = `${inst.id}:${step}`;
  if ((loginsLogged.get(key) ?? '') === error) return;
  loginsLogged.set(key, error);
  if (error) console.warn(`[Switch] ${inst.displayName}: ${what} (${error}); the manager tries again every 5 minutes`);
}

/** NM68: the record of list reads made on a main whose manager was updated; a database that has it gets no write. */
export async function ensureListReads(inst: InstanceConfig, t: Target, db: string): Promise<void> {
  const r = await metaSql(t, db, LIST_READS_ENSURE_SQL);
  stepError(inst, 'reads', 'the record of when machines read the database list could not be set up', r.ok ? '' : failText(r));
}

type PeerFailure = { state: 'unread' | 'failed'; reason: string };
/** NM53: the peer check's standing failures per bot and step, for the view; a step its pass did not reach is cleared. */
const peerFailures = new Map<string, Map<string, PeerFailure>>();
const peerPass = new Map<string, Set<string>>();

function peerStep(inst: InstanceConfig, step: string, state: PeerFailure['state'], reason: string): void {
  stepError(inst, step, 'the manager could not check whether another database replaced this one as the main', reason);
  if (!reason) loginsLogged.delete(`${inst.id}:${step}`);
  peerPass.get(inst.id)?.add(step);
  const standing = peerFailures.get(inst.id) ?? new Map<string, PeerFailure>();
  if (reason) standing.set(step, { state, reason });
  else standing.delete(step);
  if (standing.size) peerFailures.set(inst.id, standing);
  else peerFailures.delete(inst.id);
}

/** Per bot and step, for the view: the machine in whose database a push runs or broke off. */
const peersReceiving = new Map<string, Map<string, string>>();

function peerReceiving(inst: InstanceConfig, step: string, machine: string | null): void {
  const standing = peersReceiving.get(inst.id) ?? new Map<string, string>();
  const known = standing.has(step);
  if (machine !== null) standing.set(step, machine);
  else standing.delete(step);
  if (standing.size) peersReceiving.set(inst.id, standing);
  else peersReceiving.delete(inst.id);
  if (machine !== null && !known) console.log(`[Switch] ${inst.displayName}: ${machine} ${fleetJoin.RECEIVING}, so it is not counted as a main`);
}

function endPeerPass(inst: InstanceConfig): void {
  const seen = peerPass.get(inst.id);
  peerPass.delete(inst.id);
  if (seen) clearPeerSteps(inst, seen);
}

function clearPeerSteps(inst: InstanceConfig, keep = new Set<string>()): void {
  for (const step of [...(peersReceiving.get(inst.id)?.keys() ?? [])]) if (!keep.has(step)) peerReceiving(inst, step, null);
  for (const step of [...(peerFailures.get(inst.id)?.keys() ?? [])]) if (!keep.has(step)) peerStep(inst, step, 'failed', '');
}

/** Why a peer could not be checked, by the probe's kind only: the probe's reasons can name its address. */
function peerUnchecked(who: string, read: Pick<TargetRead, 'verdict' | 'reason' | 'fpError' | 'skipped'>): string {
  if (read.fpError) return `${who} shows another certificate than the one it registered`;
  if (read.skipped === 'pull') return `${who} was not checked: the manager ${read.reason}`;
  if (read.skipped === 'code') return `${who} was not checked: its join code could not be composed (${read.reason})`;
  if (read.verdict?.kind === 'login-refused') return `${who} refused this machine's login`;
  if (read.verdict?.kind === 'fenced') return `${who} is under a write fence`;
  if (read.verdict?.kind === 'in-recovery') return `${who} is a live copy with generation ${read.verdict.gen?.generation ?? 0}, above this database's, so it may follow a newer main`;
  if (read.verdict?.kind === 'writable') return `${who} accepts writes with generation ${read.verdict.gen?.generation ?? 0}, and whether it holds a push that did not finish could not be read`;
  return `${who} did not answer`;
}

/** R25: the database that still holds this machine's own login's password, when one does. */
function ownPasswordHolder(inst: InstanceConfig): string | null {
  const db = inst.fleetDb;
  const handover = db?.handover?.mode === 'stream' ? db.handover.machine : undefined;
  return db?.replacedBy?.machine ?? db?.mainConflict?.machine ?? db?.formerMain?.machine ?? handover ?? null;
}

/** R3 step 1b's answer as the two fragments of the log line; null when its last line is not one of the two forms. */
function taintedFragments(out: string, blockEnded = false): { stream: string; slot: string } | null {
  const lines = out.split('\n').map(l => l.trim()).filter(Boolean);
  const last = lines.pop();
  if (last !== 'slot|kept' && last !== 'slot|dropped') return null;
  if (lines.length > 1 || (lines.length === 1 && lines[0] !== 'true' && lines[0] !== 'false')) return null;
  const ended = lines[0];
  const stream = ended === 'true' ? 'was ended' : ended === 'false' ? 'could not be ended, and the next check tries again'
    : blockEnded ? 'was ended when the login was blocked' : 'had already ended';
  const slot = last === 'slot|dropped' ? 'was dropped, so its machine rebuilds its copy'
    : ended === 'false' ? 'was kept, since the stream on it still runs'
    : 'was kept because its machine streams on it again; if that copy stops following, re-seed it on its machine';
  return { stream, slot };
}

/** R3 step 1 for one line: a machine login other than this machine's is blocked first; then the stream ends and the slot goes. */
async function foreignStream(inst: InstanceConfig, t: Target, s: ForeignStream): Promise<void> {
  const bot = inst.displayName;
  const own = copyLogin(inst.id);
  const machine = COPY_LOGIN_RE.test(s.user) && s.user !== own;
  let blockEnded = false;
  if (machine) {
    const blocked = await clusterSql(t, REMOVE_BLOCK_SQL(s.user));
    const answer = blocked.ok ? parseRemoveBlock(blocked.stdout) : null;
    if (!answer || answer.state !== 'blocked') {
      // Under -q a committed block and a failed one print alike; only the 'again' state is known to have failed.
      const said = answer?.state === 'again' ? `blocking the login failed (a check after the block found it undone (${answer.line}))`
        : `the manager can't confirm the login was blocked (${!answer ? failText(blocked) : 'no blocked line came back'})`;
      console.warn(`[Switch] ${bot}: a stream on the slot ${s.slot} by ${s.user} was not handled: ${said}; the next check tries again`);
      return;
    }
    blockEnded = closedCount(blocked.stdout) > 0;
  }
  const tainted = await clusterSql(t, TAINTED_SLOT_SQL(s.slot));
  const f = tainted.ok ? taintedFragments(tainted.stdout, blockEnded) : null;
  const slotWhat = `the stream on the slot ${s.slot} by ${s.user} could not be ended and its slot could not be dropped`;
  if (!f) {
    stepError(inst, `tainted:${s.slot}`, slotWhat, tainted.ok ? `the answer was not in the form the manager reads: ${lastLine(tainted.stdout)}` : failText(tainted));
    return;
  }
  stepError(inst, `tainted:${s.slot}`, slotWhat, '');
  if (machine) {
    console.warn(`[Switch] ${bot}: the login ${s.user} streamed on the slot ${s.slot}, which belongs to another machine. The login is now blocked (it cannot log in, and other machines stop listing its machine within an hour); its stream ${f.stream}; the slot ${f.slot}. Remove the login on the Database screen.`);
  } else if (s.user === own) {
    const holder = ownPasswordHolder(inst);
    const tail = holder
      ? ` New join code keeps this password while the database on ${holder} still holds it for this machine; until then this check ends such streams every 5 minutes.`
      : " Press New join code to give this machine's own login a new password.";
    console.warn(`[Switch] ${bot}: this machine's own login ${own} streamed on the slot ${s.slot}, which belongs to another machine, so its password is known outside this manager. Its stream ${f.stream}; the slot ${f.slot}.${tail}`);
  } else {
    console.warn(`[Switch] ${bot}: the role ${s.user} streamed on the slot ${s.slot}, which belongs to a machine login. Its stream ${f.stream}; the slot ${f.slot}. It is not a machine login, so it was not blocked.`);
  }
}

/** 3.8 as R3 gives it: on a main with replication, as dbm_admin on postgres, every tick. */
export async function machineLoginsCheck(inst: InstanceConfig, t: Target): Promise<void> {
  const bot = inst.displayName;
  const foreign = await clusterSql(t, FOREIGN_READ_SQL);
  stepError(inst, 'foreign', "the streams on the machines' slots could not be read", foreign.ok ? '' : failText(foreign));
  if (foreign.ok) {
    const { streams, unread } = parseForeignStreams(foreign.stdout);
    const logged = unreadLogged.get(inst.id) ?? new Set<string>();
    unreadLogged.set(inst.id, logged);
    for (const line of unread) {
      if (logged.has(line)) continue;
      logged.add(line);
      console.warn(`[Switch] ${bot}: a line of the streams on the machines' slots is not in the form the manager reads (${line})`);
    }
    for (const s of streams) await foreignStream(inst, t, s);
  }

  const sessions = await clusterSql(t, BLOCKED_SESSIONS_SQL);
  stepError(inst, 'sessions', 'the open sessions of blocked machine logins could not be checked', sessions.ok ? '' : failText(sessions));
  if (sessions.ok) {
    for (const line of sessions.stdout.split('\n')) {
      const m = /^(smdb_copy_[0-9a-f]{32})\|(true|false)$/.exec(line.trim());
      if (!m) continue;
      console.warn(m[2] === 'true'
        ? `[Switch] ${bot}: ended an open session of the blocked login ${m[1]}`
        : `[Switch] ${bot}: an open session of the blocked login ${m[1]} could not be ended; the next check tries again`);
    }
  }

  const lobj = await clusterSql(t, LOBJ_SWEEP_SQL);
  stepError(inst, 'lobj', 'the large objects in the postgres database could not be checked', lobj.ok ? '' : failText(lobj));
  if (lobj.ok) {
    for (const line of lobj.stdout.split('\n')) {
      const m = /^(.+)\|(\d+)$/.exec(line.trim());
      if (!m || m[1] === 'unlinked') continue;
      console.warn(`[Switch] ${bot}: removed ${m[2]} large objects that ${m[1]} made in the postgres database; the manager keeps none there`);
    }
  }

  const members = await clusterSql(t, NEW_LOGINS_READ_SQL);
  stepError(inst, 'members', 'the machine logins could not be read', members.ok ? '' : failText(members));
  if (members.ok) {
    const names = lastLineOrEmpty(members.stdout).split(',').map(n => n.trim()).filter(Boolean);
    const known = knownLogins.get(inst.id);
    if (!known) {
      knownLogins.set(inst.id, new Set(names));
      return;
    }
    for (const name of names) {
      if (known.has(name)) continue;
      known.add(name);
      console.log(`[Switch] ${bot}: a machine got a login with the join code: ${name}`);
    }
  }
}

const replacedDm = (inst: InstanceConfig, r: FleetDbReplaced) => ({
  key: `${inst.id}:replaced:${r.generation}`,
  text: r.blockError
    ? `The main database of ${inst.displayName} moved to ${r.machine} on ${r.since ? utcText(Date.parse(r.since)) : utcText(Date.parse(r.at) || Date.now())}, and the old main on ${machineNameOf(inst)} is running again. Its manager could not block the bot's login there (${r.blockError}) and tries again every 5 minutes; it stops the bot there once it holds no change it could not save. Rejoin it as a copy in that machine's manager.`
    : `The main database of ${inst.displayName} moved to ${r.machine} on ${r.since ? utcText(Date.parse(r.since)) : utcText(Date.parse(r.at) || Date.now())}, and the old main on ${machineNameOf(inst)} is running again. Its manager blocked the bot's login there and stops the bot there once it holds no change it could not save; rejoin it as a copy in that machine's manager.`,
});
const conflictDm = (inst: InstanceConfig, c: FleetDbConflict) => ({
  key: `${inst.id}:two-mains:${c.generation}`,
  text: c.blockError
    ? `Two databases of ${inst.displayName} are mains with the same generation: ${machineNameOf(inst)} and ${c.machine}. The manager on ${machineNameOf(inst)} could not block the bot's database login there (${c.blockError}) and tries again every 5 minutes; choose which one stays the main in either machine's manager (the bot's Database screen).`
    : `Two databases of ${inst.displayName} are mains with the same generation: ${machineNameOf(inst)} and ${c.machine}. The manager on ${machineNameOf(inst)} blocked the bot's database login there; choose which one stays the main in either machine's manager (the bot's Database screen).`,
});

/** Sends the owner message of a standing replacedBy or mainConflict when dmDue says so, and keeps its outcome there. */
async function ownerMessage(botId: string, field: 'replacedBy' | 'mainConflict', now: number): Promise<void> {
  const inst = containerManager.getBot(botId);
  const mark = inst?.fleetDb?.[field];
  if (!inst || !mark || !dmDue(mark.dm, now)) return;
  const { key, text } = field === 'replacedBy' ? replacedDm(inst, mark as FleetDbReplaced) : conflictDm(inst, mark as FleetDbConflict);
  const r: Awaited<ReturnType<typeof notifyOwner>> = await notifyOwner(inst, text, key).catch(err => ({ dm: 'failed' as const, dmError: errText(err) }));
  const dm: OwnerDm = r.dm === 'sent'
    ? { key, state: r.posted === false ? 'repeat' : 'posted', ...(r.posted !== false && r.place ? { place: r.place } : {}), ...(r.note ? { note: r.note } : {}), triedAt: now }
    : r.dm === 'unsupported' || r.notFound ? { key, state: 'unsupported', triedAt: now }
    : { key, state: r.dm === 'unknown' ? 'unknown' : 'failed', error: r.dmError || 'no reason given', triedAt: now };
  const fresh = containerManager.getBot(botId)?.fleetDb?.[field];
  if (!fresh || fresh.generation !== mark.generation) return;
  const e = saveSwitch(botId, { [field]: { ...fresh, dm } });
  if (e) console.error(`[Switch] ${inst.displayName}: the outcome of the message to the owner could not be recorded (${e})`);
}

async function markReplaced(inst: InstanceConfig, r: { machine: string; host: string; port: number; generation: number; own: number; since: string | null; cert?: string }, now = Date.now()): Promise<void> {
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  const blocked = await dbLogin.blockBotLogin(t);
  const ended = blocked.ok ? await dbLogin.endBotSessions(t, 0) : blocked;
  const blockError = ended.ok ? undefined : ended.error;
  const prior = containerManager.getBot(inst.id)?.fleetDb?.replacedBy;
  const kept = prior && prior.generation === r.generation ? { ...(prior.off ? { off: prior.off } : {}), ...(prior.dm ? { dm: prior.dm } : {}) } : {};
  saveSwitch(inst.id, { replacedBy: { ...kept, ...r, at: prior?.at ?? new Date().toISOString(), ...(blockError ? { blockError } : {}) }, mainConflict: null });
  if (!prior || prior.generation !== r.generation) {
    console.warn(`[Switch] ${inst.displayName}: replaced as the main by ${r.machine} (generation ${r.generation}); the bot's database login is ${blockError ? `not blocked (${blockError})` : 'blocked'}`);
  }
  await ownerMessage(inst.id, 'replacedBy', now);
}

const offLogged = new Map<string, string>();
const replacedListLogged = new Map<string, string>();

const OFFER_FAILED: Partial<Record<fleetJoin.AddressesOutcome['state'], (e: string) => string>> = {
  refused: e => `the bot refused the list (${e})`,
  files: () => 'the bot keeps its data in files',
  unsupported: () => "this bot's build has no hook for a new database list",
  pending: e => `the bot did not confirm the list (${e})`,
};

/** NM55: why the new main's address could not be given to the bot; null once the bot took it, undefined when it does not run. */
async function offerNewMain(inst: InstanceConfig, r: FleetDbReplaced): Promise<string | null | undefined> {
  if (!r.cert) return `no certificate is recorded for ${r.machine}`;
  let fp: string;
  try { fp = certFingerprint(r.cert); } catch { return `the certificate recorded for ${r.machine} does not read`; }
  const app = managedDbPassword(inst);
  if (!app.ok) return app.why === 'lost' ? "the managed database's password on record no longer decrypts" : "the managed database's password is not on record";
  const list = fleetJoin.replacedList(inst, { user: inst.fleetDb!.user, password: app.password }, { host: r.host, port: r.port, fp });
  if (!list) return 'this instance holds no database';
  const certError = await fleetJoin.writeCertFiles(inst, [r.cert]);
  if (certError) return certError;
  const o = await fleetJoin.offerAddresses(inst.id, formatBackendUrlList(list));
  if (o.state === 'not-running') return undefined;
  if (o.state === 'applied') return null;
  const e = 'error' in o ? o.error : '';
  return OFFER_FAILED[o.state]?.(e) ?? `the bot answered ${o.state}`;
}

async function replacedAddresses(inst: InstanceConfig, r: FleetDbReplaced): Promise<void> {
  let error: string | null | undefined;
  try { error = await offerNewMain(inst, r); } catch (err) { error = errText(err); }
  if (error === undefined) return;
  const line = error
    ? `[Switch] ${inst.displayName}: the address of the new main on ${r.machine} could not be given to the bot, so it cannot save there what it holds (${error}); the manager tries again every 5 minutes`
    : `[Switch] ${inst.displayName}: the bot took an address list that names the new main on ${r.machine}; it saves there what it holds once it reaches that database`;
  if (replacedListLogged.get(inst.id) === line) return;
  replacedListLogged.set(inst.id, line);
  (error ? console.warn : console.log)(line);
}

/** N-g (D36): Maintenance first, which asks the bot what it holds, then Off once it holds nothing it could not save. */
async function replacedStep(botId: string, now: number): Promise<void> {
  const inst = containerManager.getBot(botId);
  const replaced = inst?.fleetDb?.replacedBy;
  if (!inst || !replaced) return;
  const message = maintenance.maintenanceOf(inst).message;
  let plan = replacedPlan(maintenance.maintenanceOf(inst), replaced.off, now);
  if (plan === 'none' || plan === 'wait') return;
  let off: NonNullable<FleetDbReplaced['off']> | null = null;
  let askedAt = replaced.off?.askedAt;
  if (plan === 'maintenance') {
    askedAt = now;
    const order = await maintenance.runMaintenanceOrder(botId, 'maintenance', message);
    if (!order.settled) off = { state: 'failed', askedAt, at: new Date(now).toISOString(), error: order.text };
    else {
      const rec = maintenance.maintenanceOf(containerManager.getBot(botId) ?? inst);
      plan = replacedPlan(rec, { state: 'held', askedAt, at: '' }, now);
      if (plan !== 'off') off = { state: 'held', ...(rec.held ? { held: rec.held } : {}), askedAt, at: new Date(now).toISOString() };
    }
  }
  if (!off) {
    const order = await maintenance.runMaintenanceOrder(botId, 'off', message);
    const rec = maintenance.maintenanceOf(containerManager.getBot(botId) ?? inst);
    off = order.settled
      ? { state: 'off', ...(rec.held && rec.hook === 'confirmed' ? { held: rec.held } : {}), ...(askedAt !== undefined ? { askedAt } : {}), at: new Date(now).toISOString() }
      : { state: 'failed', ...(askedAt !== undefined ? { askedAt } : {}), at: new Date(now).toISOString(), error: order.text };
  }
  const fresh = containerManager.getBot(botId)?.fleetDb?.replacedBy;
  if (!fresh) return;
  const e = saveSwitch(botId, { replacedBy: { ...fresh, off } });
  if (e) console.error(`[Switch] ${inst.displayName}: the replaced main's state could not be recorded (${e})`);
  const logLine = off.state === 'off' ? `[Switch] ${inst.displayName}: the replaced main's bot is Off`
    : off.state === 'held' ? `[Switch] ${inst.displayName}: the replaced main's bot stays in Maintenance: it holds changes it could not save`
    : `[Switch] ${inst.displayName}: the replaced main's bot could not be put in Off: ${off.error}`;
  if (offLogged.get(botId) !== off.state) {
    offLogged.set(botId, off.state);
    (off.state === 'failed' ? console.warn : console.log)(logLine);
  }
  if (plan === 'maintenance' || off.state === 'held') await replacedAddresses(containerManager.getBot(botId) ?? inst, fresh);
}

/** Re-blocks the bot's login when it reads open (N17, N48). */
async function keepBlocked(inst: InstanceConfig, what: string): Promise<void> {
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  const login = await dbLogin.readBotLogin(t);
  if (!login.ok || login.login.canLogin !== true) return;
  maintenance.clearBlockedAt(inst.id);
  const again = await dbLogin.blockBotLogin(t);
  if (again.ok) await dbLogin.endBotSessions(t, 0);
  console.warn(`[Switch] ${inst.displayName}: the bot's database login was open ${what}; ${again.ok ? 'blocked it again' : `it could not be blocked (${again.error})`}`);
}

/** N12 (D44): this database's login blocked and its sessions ended before the conflict is recorded, then the owner message. */
async function markTie(inst: InstanceConfig, peer: { machine: string; host: string; port: number; cert?: string }, mine: number, now: number): Promise<void> {
  const db = inst.fleetDb!;
  const t = { container: db.containerName, user: db.user };
  const blocked = await dbLogin.blockBotLogin(t);
  const ended = blocked.ok ? await dbLogin.endBotSessions(t, 0) : blocked;
  const blockError = ended.ok ? undefined : ended.error;
  const prior = containerManager.getBot(inst.id)?.fleetDb?.mainConflict;
  const same = prior && prior.generation === mine && prior.host === peer.host && prior.port === peer.port;
  saveSwitch(inst.id, { mainConflict: {
    machine: peer.machine, host: peer.host, port: peer.port, generation: mine, at: same ? prior.at : new Date(now).toISOString(),
    ...(peer.cert ? { cert: peer.cert } : {}), ...(blockError ? { blockError } : {}), ...(same && prior.dm ? { dm: prior.dm } : {}),
  } });
  if (!same) console.warn(`[Switch] ${inst.displayName}: ${peer.machine} also accepts writes as the main with generation ${mine}; the bot's database login is ${blockError ? `not blocked (${blockError})` : 'blocked'}`);
  await ownerMessage(inst.id, 'mainConflict', now);
}

/** N49: the conflict with this peer ends, for the reason in `now`; the login opens again when the state is a settled Running. */
async function endTie(inst: InstanceConfig, host: string, port: number, now = 'no longer accepts writes as a main', so = '; this database is the only main'): Promise<void> {
  const fresh = containerManager.getBot(inst.id) ?? inst;
  const c = fresh.fleetDb?.mainConflict;
  if (!c || c.host !== host || c.port !== port) return;
  const rec = maintenance.maintenanceOf(fresh);
  if (rec.state === 'running' && rec.settled) {
    const db = fresh.fleetDb!;
    const opened = await dbLogin.openBotLogin({ container: db.containerName, user: db.user });
    if (!opened.ok) {
      console.warn(`[Switch] ${inst.displayName}: ${c.machine} ${now}, but the bot's database login could not be opened (${opened.error}); the manager tries again every 5 minutes`);
      return;
    }
  }
  saveSwitch(inst.id, { mainConflict: null });
  console.log(`[Switch] ${inst.displayName}: ${c.machine} ${now}${so}`);
}

/** Whether a push may replace this database or replaced it without finishing: its generation can then be the pushing machine's own. */
function ownPushOpen(botId: string): boolean {
  const db = containerManager.getBot(botId)?.fleetDb;
  return !!(db?.receive || db?.pushBroken);
}

/** N-d: whether another database of this bot took over from this one, or ties with it. */
async function peerCheck(inst: InstanceConfig, now: number): Promise<void> {
  const db = inst.fleetDb!;
  if (now - (peerCheckedAt.get(inst.id) ?? 0) < SWITCH_TIMING.peerEveryMs) return;
  peerCheckedAt.set(inst.id, now);
  const t = { container: db.containerName, user: db.user };
  peerPass.set(inst.id, new Set());
  try {
    const own = await ownGeneration(t, db.db);
    peerStep(inst, 'generation', 'unread', own.ok || db.replacedBy ? '' : `this database's generation could not be read (${own.error})`);
    if (!own.ok) return;
    const mine = own.row?.generation ?? 0;
    const sys = await clusterSql(t, 'SELECT system_identifier FROM pg_control_system();');
    const systemId = sys.ok ? lastLine(sys.stdout) : null;
    await peerChecks(inst, t, mine, systemId, now);
  } finally {
    endPeerPass(inst);
  }
}

async function peerChecks(inst: InstanceConfig, t: Target, mine: number, systemId: string | null, now: number): Promise<void> {
  const db = inst.fleetDb!;
  if (db.replacedBy) {
    await keepBlocked(inst, 'on a replaced main');
    return;
  }
  if (db.mainConflict) await keepBlocked(inst, 'while two mains stand');
  if (db.replication) {
    // D50: the copies list a take-over on any copy reads; not while a push may replace this database (D42).
    if (machineLoginsTickRuns(db)) {
      const sync = await metaSql(t, db.db, COPIES_SYNC_SQL);
      const error = sync.ok ? '' : failText(sync);
      if (syncLogged.get(inst.id) !== error) {
        syncLogged.set(inst.id, error);
        if (error) console.warn(`[Switch] ${inst.displayName}: the list of this database's copies could not be written (${error}); the manager tries again every 5 minutes`);
      }
      await ensureListReads(inst, t, db.db);
      await machineLoginsCheck(inst, t);
    }
    for (const peer of await ownPeers(inst)) {
      const probe = await probeTarget(inst, peer);
      const verdict = peerVerdict(mine, probe.verdict, systemId);
      const p = probe.verdict;
      peerStep(inst, `peer:${peer.host}:${peer.port}`, 'failed', verdict === 'unknown' ? peerUnchecked(peer.machine, probe) : '');
      peerReceiving(inst, `peer:${peer.host}:${peer.port}`, verdict === 'receiving' ? peer.machine : null);
      if (verdict === 'replaced' && p && 'gen' in p) {
        await markReplaced(inst, { machine: peer.machine, host: peer.host, port: peer.port, generation: p.gen?.generation ?? 0, own: mine, since: p.gen?.since ?? null, cert: peer.cert }, now);
        return;
      }
      if (verdict === 'tie' && !ownPushOpen(inst.id)) {
        await markTie(inst, peer, mine, now);
        return;
      }
      if (verdict === 'none') await endTie(inst, peer.host, peer.port);
      if (verdict === 'receiving') await endTie(inst, peer.host, peer.port, fleetJoin.RECEIVING, ', so it is not counted as a main');
    }
  }
  await formerCheck(inst, mine, systemId, now);
}

/** N50 to N54 (D45): the main this database took over from, probed with its own join code. */
async function formerCheck(inst: InstanceConfig, mine: number, systemId: string | null, now: number): Promise<void> {
  const fm = containerManager.getBot(inst.id)?.fleetDb?.formerMain;
  if (!fm) return;
  const db = inst.fleetDb!;
  if (db.replication) {
    const listed = await metaSql({ container: db.containerName, user: db.user }, db.db, FORMER_LISTED_SQL(fm.host, fm.port));
    if (listed.ok && Number(lastLine(listed.stdout)) > 0) {
      if (!saveSwitch(inst.id, { formerMain: null })) console.log(`[Switch] ${inst.displayName}: the old main ${fm.machine} is a copy of this database now; the manager no longer checks it as a former main`);
      return;
    }
  }
  const decoded = decodeJoinCode(fm.code);
  if (!decoded.ok) {
    formerError(inst, fm, { kind: 'code', reason: decoded.why });
    return;
  }
  const who = `the old main ${fm.machine}`;
  const cert = await fleetJoin.mainCertificate(decoded.code);
  if (!cert.ok) {
    if (cert.kind === 'fingerprint') formerError(inst, fm, { kind: 'cert', reason: cert.reason });
    else peerStep(inst, 'former', 'failed', peerUnchecked(who, { verdict: null, reason: cert.reason }));
    return;
  }
  if (fm.checkError) {
    const { checkError: _cleared, ...kept } = fm;
    saveSwitch(inst.id, { formerMain: kept });
  }
  const pulled = await fleetJoin.ensureClientImage();
  if (pulled) {
    peerStep(inst, 'former', 'failed', peerUnchecked(who, { verdict: null, reason: pulled, skipped: 'pull' }));
    return;
  }
  const p = await fleetJoin.peerProbe(inst, decoded.code, cert.pem, 'former');
  const verdict = formerVerdict(mine, p, systemId);
  peerStep(inst, 'former', 'failed', verdict === 'unknown' ? peerUnchecked(who, { verdict: p, reason: '' }) : '');
  peerReceiving(inst, 'former', verdict === 'receiving' ? fm.machine : null);
  const target = { machine: fm.machine, host: fm.host, port: fm.port, cert: cert.pem };
  if (verdict === 'replaced' && 'gen' in p) {
    await markReplaced(inst, { ...target, generation: p.gen?.generation ?? 0, own: mine, since: p.gen?.since ?? null }, now);
    return;
  }
  if (verdict === 'tie') {
    if (!ownPushOpen(inst.id)) await markTie(inst, target, mine, now);
    return;
  }
  if (verdict === 'receiving') {
    await endTie(inst, fm.host, fm.port, fleetJoin.RECEIVING, ', so it is not counted as a main');
    return;
  }
  if (verdict === 'gone') {
    saveSwitch(inst.id, { formerMain: null });
    await endTie(inst, fm.host, fm.port);
    return;
  }
  if (verdict !== 'lower') return;
  await endTie(inst, fm.host, fm.port);
  const repl = inst.fleetDb?.replication;
  if (!repl) return;
  // The reach: the old main's own check then finds this machine and blocks its bot there.
  const own = await fleetJoin.readCopyCert(inst.fleetDb!.containerName);
  const error = own
    ? await fleetJoin.registerAddress(inst, decoded.code, cert.pem, { host: repl.publicHost, port: repl.hostPort, cert: own, machine: machineNameOf(inst) })
    : "this database's certificate could not be read";
  const outcome = error ?? '';
  if (formerLogged.get(inst.id) !== outcome) {
    formerLogged.set(inst.id, outcome);
    if (error) console.warn(`[Switch] ${inst.displayName}: the old main ${fm.machine} runs again as a main; this machine's address could not be added to its copy list (${error})`);
    else console.log(`[Switch] ${inst.displayName}: the old main ${fm.machine} runs again as a main; this machine's address was added to its copy list`);
  }
}

/** N59, N60: why the old main cannot be checked, saved and logged only when it changes. */
function formerError(inst: InstanceConfig, fm: FleetDbFormerMain, checkError: NonNullable<FleetDbFormerMain['checkError']>): void {
  if (fm.checkError?.kind === checkError.kind && fm.checkError.reason === checkError.reason) return;
  if (saveSwitch(inst.id, { formerMain: { ...fm, checkError } })) return;
  console.warn(checkError.kind === 'cert'
    ? `[Switch] ${inst.displayName}: the old main ${fm.machine} shows another certificate than the join code kept here (${checkError.reason}); the manager can't check it`
    : `[Switch] ${inst.displayName}: the join code kept from the old main ${fm.machine} does not read (${checkError.reason}); the manager can't check it`);
}

/** A finished push with nothing else recorded about the main or a removal: only then does the tick try, and rejoinComposed read the push's receiver first. */
const pushRejoins = (db: NonNullable<InstanceConfig['fleetDb']>): boolean =>
  db.handover?.mode === 'push' && db.handover.phase === 'done' && !db.replacedBy && !db.mainConflict && !db.pushBroken && !db.receive && !db.retiringAt;

/** The bot and its hand-over as the registry holds them now; null once `h` is not that hand-over any more, or a rebuild runs. */
function rejoinRecord(botId: string, h: FleetDbHandover): { inst: InstanceConfig; handover: FleetDbHandover } | null {
  const inst = containerManager.getBot(botId);
  const handover = inst?.fleetDb?.handover;
  if (!inst || !handover || handover.mode !== h.mode || handover.at !== h.at) return null;
  const seed = fleetReplica.seedView(inst);
  return seed && seed.parked !== true ? null : { inst, handover };
}

/** Why the tick must not start the rebuild of `h` now, on the records as they stand; null when it may. */
function rejoinHeld(botId: string, h: FleetDbHandover): string | null {
  const record = rejoinRecord(botId, h);
  if (!record) return 'the record of the move changed, or a rebuild runs already';
  const db = record.inst.fleetDb!;
  if (db.retiringAt) return containerManager.unfinishedRetireRefusal(db.retiringAt);
  if (record.handover.rejoinCancelledAt) return 'the rebuild was cancelled';
  if (h.mode === 'push' && !pushRejoins(db)) return 'the record of the move changed';
  return (containerManager.migrateRefusal(botId, 'db') ?? containerManager.migrationHoldRefusal(botId))?.error ?? null;
}

/**
 * Why a rejoin as a copy did not start, saved with the time of the try on the hand-over `h`; the tick tries again by
 * them. Answers the saved text, or null when nothing was saved: the record changed, a rebuild runs or was cancelled, the
 * database is being removed, or the save failed.
 */
export function saveRejoinFailure(botId: string, h: FleetDbHandover, r: { error?: string; needsConfirm?: boolean }, now: number): string | null {
  const record = rejoinRecord(botId, h);
  if (!record || record.inst.fleetDb!.retiringAt || record.handover.rejoinCancelledAt || (h.mode === 'push' && !pushRejoins(record.inst.fleetDb!))) return null;
  const machine = h.machine || h.host || 'the main';
  const why = sentence(r.error || 'no reason given');
  const rejoinError = r.needsConfirm
    ? `Rejoining ${machine} as a copy did not start, because it needs your confirmation first: ${why} Press Rejoin as a copy, which asks for it. The manager never confirms it by itself: it looks again in 30 minutes, and starts only when there is nothing left to confirm.`
    : `Rejoining ${machine} as a copy did not start: ${why} The manager tries again in 30 minutes, or press Rejoin as a copy.`;
  return saveSwitch(botId, { handover: { ...record.handover, rejoinTriedAt: now, rejoinError } }) ? null : rejoinError;
}

/** A try of the tick that did not start: recorded, and logged when the record held another reason. */
function rejoinNotStarted(inst: InstanceConfig, h: FleetDbHandover, r: { error?: string; needsConfirm?: boolean }, now: number): void {
  const saved = saveRejoinFailure(inst.id, h, r, now);
  if (saved === null) console.warn(`[Switch] ${inst.displayName}: rejoining as a copy of ${h.machine || h.host || 'the main'} did not start: ${r.error}`);
  else if (saved !== h.rejoinError) console.warn(`[Switch] ${inst.displayName}: ${saved}`);
}

/** What only a pasted join code gets past: saved on the hand-over and logged when it is not the reason on record already. */
function rejoinBlocked(inst: InstanceConfig, h: FleetDbHandover, rejoinError: string): void {
  if (h.rejoinError === rejoinError) return;
  saveSwitch(inst.id, { handover: { ...h, rejoinError } });
  console.warn(`[Switch] ${inst.displayName}: ${rejoinError}`);
}

const codeNotComposed = (machine: string, why: string) => `The manager can't rebuild this machine as a copy of ${machine} by itself: the join code could not be composed (${why}). Copy ${machine}'s join code and paste it into Rejoin as a copy.`;

/** The rebuild of a finished push's old main that did not start, tried again the way the operator's Rejoin goes. */
async function pushRejoinCheck(inst: InstanceConfig, h: FleetDbHandover, now: number): Promise<void> {
  if (!pushRejoins(inst.fleetDb!) || !(h.rejoinOwed || h.rejoinError) || now - (h.rejoinTriedAt ?? 0) < SWITCH_TIMING.rejoinRetryMs) return;
  if (now - (rejoinCheckedAt.get(inst.id) ?? 0) < SWITCH_TIMING.peerEveryMs) return;
  rejoinCheckedAt.set(inst.id, now);
  const machine = h.machine || 'another machine';
  if (!h.code) {
    const record = rejoinRecord(inst.id, h);
    if (record) rejoinBlocked(inst, record.handover, `The manager can't rebuild this machine as a copy of ${machine} by itself: the join code recorded with the push is missing or no longer decrypts. Copy ${machine}'s join code and paste it into Rejoin as a copy.`);
    return;
  }
  // Above the push's generation this database was raised after it, by Keep: the owner's choice stands also when its record could not be saved.
  const db = inst.fleetDb!;
  const own = await readGeneration({ container: db.containerName, user: db.user }, db.db);
  if (own.ok && own.row && h.generation && own.row.generation > h.generation) {
    const record = rejoinRecord(inst.id, h);
    if (record) saveSwitch(inst.id, withoutOwedRebuild(record.handover));
    console.log(`[Switch] ${inst.displayName}: this database holds generation ${own.row.generation}, above the push to ${machine}, so the manager does not rebuild it by itself; Rejoin as a copy does`);
    return;
  }
  const r: Awaited<ReturnType<typeof rejoinComposed>> = await rejoinComposed(inst.id, { held: () => rejoinHeld(inst.id, h) }).catch(err => ({ success: false, error: errText(err) }));
  if (r.success) {
    console.log(`[Switch] ${inst.displayName}: ${machine} is the main now and holds the finished push (generation ${h.generation}); rebuilding this machine's database as its copy after a dump of it`);
    return;
  }
  rejoinNotStarted(inst, h, r, now);
}

/** N-e: the old main of a planned move rejoins as a copy once its target is the main; that of a push when its rebuild did not start. */
async function rejoinCheck(listed: InstanceConfig, now: number): Promise<void> {
  const before = listed.fleetDb?.handover;
  if (before?.mode === 'push') return pushRejoinCheck(listed, before, now);
  if (!before || before.mode !== 'stream' || before.phase !== 'stopped' || handoverNoAddress(before) || before.rejoinCancelledAt) return;
  if (now - (rejoinCheckedAt.get(listed.id) ?? 0) < SWITCH_TIMING.peerEveryMs) return;
  rejoinCheckedAt.set(listed.id, now);
  const machine = before.machine || before.host;
  const probe = await probeTarget(listed, before);
  const record = rejoinRecord(listed.id, before);
  if (!record || containerManager.isBotBusy(listed.id) || rejoinHeld(listed.id, before)) return;
  const { inst, handover: h } = record;
  if (probe.skipped === 'code') return rejoinBlocked(inst, h, codeNotComposed(machine || 'the main', probe.reason));
  if (probe.fpError) return rejoinBlocked(inst, h, `${machine} shows another certificate than the one it registered (${probe.fpError}), so this machine did not rejoin it. Copy ${machine}'s join code and paste it into Rejoin as a copy.`);
  const p = probe.verdict;
  if (p?.kind === 'login-refused') return rejoinBlocked(inst, h, `${machine} refused this machine's own login (${p.reason}). Copy ${machine}'s join code and paste it into Rejoin as a copy.`);
  if (!rejoinDue(h, p, now, null)) {
    const marked = p?.kind === 'writable' && (p.gen?.generation ?? 0) >= (h.generation ?? Infinity) ? p.receiveMark : false;
    const reason = !p ? probe.reason : p.kind === 'in-recovery' ? `${machine} still follows another database`
      : marked === true ? `${machine} is receiving a push from another machine, or holds one that did not finish`
      : marked === null ? `the manager can't confirm whether ${machine} is receiving a push (its receive mark did not read)`
      : p.kind === 'writable' ? `${machine} has generation ${p.gen?.generation ?? 0}` : 'reason' in p ? p.reason : p.kind;
    if (h.lastCheck !== reason) saveSwitch(inst.id, { handover: { ...h, lastCheck: reason } });
    return;
  }
  await rejoinNow(inst, h, now);
}

async function rejoinNow(inst: InstanceConfig, h: FleetDbHandover, now: number): Promise<void> {
  const machine = h.machine || h.host || 'the main';
  const composed = composeJoinCode(inst, { host: h.host!, port: h.port!, cert: h.cert!, machine });
  if (!composed.ok) return rejoinBlocked(inst, h, codeNotComposed(machine, composed.error));
  const repl = inst.fleetDb?.replication;
  const r = await fleetReplica.reseedStalePrimary(inst, composed.text, repl?.publicHost, repl?.hostPort, false, { held: () => rejoinHeld(inst.id, h) });
  if (r.success) {
    console.log(`[Switch] ${inst.displayName}: ${machine} is the main now (generation ${h.generation}); rebuilding this machine's database as its copy after a dump of it`);
    return;
  }
  rejoinNotStarted(inst, h, r, now);
}

/** The join code of the main recorded here, composed from its address on record. */
function recordedMainCode(inst: InstanceConfig): { ok: true; text: string } | { ok: false; error: string } {
  const db = inst.fleetDb!;
  const t = db.replacedBy ?? db.mainConflict ?? (db.handover?.mode === 'stream' ? db.handover : null);
  if (!t || !t.host || !t.port || !t.cert) return { ok: false, error: 'No main is recorded to rejoin; paste its join code instead' };
  const composed = peerCode(inst, { host: t.host, port: t.port, cert: t.cert, machine: t.machine || t.host });
  return composed.ok ? composed : { ok: false, error: `The join code could not be composed (${composed.error}); paste the main's join code instead` };
}

/** The recorded push whose own join code Rejoin as a copy uses; null when another main is recorded, or no code. */
function pushWithCode(db: NonNullable<InstanceConfig['fleetDb']>): (FleetDbHandover & { code: string }) | null {
  const h = db.handover;
  return h?.mode === 'push' && h.code && !db.replacedBy && !db.mainConflict ? { ...h, code: h.code } : null;
}

/** Why a pasted join code cannot rebuild this database as a copy; null when the records take one. */
export function pastedCodeRefusal(inst: InstanceConfig): string | null {
  const db = inst.fleetDb;
  if (!db || db.replication || db.replacedBy || db.mainConflict || db.handover?.mode === 'push' || (db.handover?.mode === 'stream' && db.handover.phase === 'stopped')) return null;
  return `Replication is not enabled on this database, so it cannot rejoin as a copy from a join code; enable it in the Replication section first${NOTHING}`;
}

/**
 * The operator's Rejoin of a replaced main or a handed-over one, with the code composed from the recorded target; after
 * a push, with the code its record keeps, and only while the receiver answers as a main that holds the push. A question
 * of the re-seed is answered as it comes; `opts` carries the operator's yes to it, or the tick's `held`.
 */
export async function rejoinComposed(botId: string, opts: { confirm?: boolean; confirmVolume?: string; held?: () => string | null } = {}): Promise<{ success: boolean; error?: string; started?: boolean; needsConfirm?: boolean; confirmVolume?: string }> {
  const inst = containerManager.getBot(botId);
  if (!inst?.fleetDb) return { success: false, error: containerManager.faultReason('This instance holds no main database to rebuild') };
  const h = pushWithCode(inst.fleetDb);
  if (h) {
    const machine = h.machine || 'another machine';
    const untouched = 'and the database here was not touched';
    const read = await runLane(botId, 'rejoin', async () => {
      const steps = await stopPushSteps(inst);
      if (steps) return refusal(`The manager can't confirm that the push to ${machine} stopped (${steps}), ${untouched}; press Rejoin as a copy again`);
      const r = await readPushReceiver(inst, h);
      const tail = loginTail(inst, h, r);
      if (r.state === 'main' && r.receiveMark === true) return refusal(`${pushTakenText(inst, h, r)} The database here was not touched.`);
      if (r.state === 'main' && r.receiveMark === null) return refusal(`Whether ${machine}'s database holds another push that did not finish could not be read, so the manager can't confirm that it holds the bot's whole data, ${untouched}; press Rejoin as a copy again.${tail}`);
      if (r.state === 'main') return { success: true, text: '' };
      if (r.state === 'follows') return refusal(pushTakenText(inst, h, r));
      if (r.state === 'below') return refusal(`${machine}'s database answers with generation ${r.generation}, below the ${h.generation} this push writes, so ${machine} has not taken over as the main with this push, ${untouched}.${tail}`);
      if (r.state === 'unproven') return refusal(`${machine}'s database answers with generation ${r.generation}, and this push writes ${h.generation}, but it holds no record that this push finished there (a restore on ${machine} or another push into it leaves it so), so the manager can't confirm that it holds this machine's data, ${untouched}. If ${machine} is to be the main all the same, ${followInstead(inst)}.${tail}`);
      return refusal(`The manager could not read ${machine}'s database (${r.reason}), so it can't confirm whether ${machine} took over as the main, ${untouched}.${tail}`);
    });
    if (!read.success) return { success: false, error: read.text };
    const fresh = containerManager.getBot(botId);
    if (!fresh && containerManager.registryFault()) return { success: false, error: `${containerManager.faultReason('Bot not found')}, ${untouched}` };
    if (!fresh?.fleetDb?.handover || fresh.fleetDb.handover.at !== h.at) return { success: false, error: `The record of the push to ${machine} changed while the manager read that machine, ${untouched}` };
    return await fleetReplica.reseedStalePrimary(fresh, h.code, fresh.fleetDb.replication?.publicHost, fresh.fleetDb.replication?.hostPort, opts.confirm === true, { confirmVolume: opts.confirmVolume, held: opts.held });
  }
  const composed = recordedMainCode(inst);
  if (!composed.ok) {
    console.warn(`[Switch] ${inst.displayName}: Rejoin as a copy was refused: ${composed.error}`);
    return { success: false, error: composed.error };
  }
  const repl = inst.fleetDb.replication;
  return await fleetReplica.reseedStalePrimary(inst, composed.text, repl?.publicHost, repl?.hostPort, opts.confirm === true, { confirmVolume: opts.confirmVolume });
}

/** N-f: the restore record's pending flag cleared on a main that holds no notice and no read-only layer. */
async function clearRestorePending(inst: InstanceConfig): Promise<void> {
  const db = inst.fleetDb!;
  if (fleetBackup.shownRestoreNoticeFile(inst.id)) return;
  const t = { container: db.containerName, user: db.user };
  const rs = await readRestoreState(t);
  if (!rs.ok) return;
  if (!rs.state?.pending) {
    fleetBackup.restoreRecordCleared(inst.id);
    return;
  }
  const fence = await dbLogin.readWriteFence(t);
  if (!fence.ok || fence.on) return;
  const login = await dbLogin.readBotLogin(t);
  if (!login.ok || login.login.inRecovery) return;
  const r = await clusterSql(t, RESTORE_STATE_CLEAR);
  if (r.ok) fleetBackup.restoreRecordCleared(inst.id);
  else console.warn(`[Switch] ${inst.displayName}: the restore record could not be marked finished (${failText(r)})`);
}

/** The RV-LOG-STALEFAIL error last logged per bot; deleted when a stale mark is removed. */
const staleMarkLogged = new Map<string, string>();

/** N-j (D62): a receive mark row on a main whose record holds neither receive nor pushBroken, removed by its own id. */
async function clearStaleReceiveMark(inst: InstanceConfig): Promise<void> {
  const idle = () => {
    const db = containerManager.getBot(inst.id)?.fleetDb;
    return !!db && !db.receive && !db.pushBroken && !containerManager.isBotBusy(inst.id);
  };
  if (!idle()) return;
  const db = inst.fleetDb!;
  const left = await removeStaleMark({ container: db.containerName, user: db.user }, idle);
  if (!left.ok) {
    if (staleMarkLogged.get(inst.id) === left.error) return;
    staleMarkLogged.set(inst.id, left.error);
    console.warn(`[Switch] ${inst.displayName}: a receive mark that no receive or unfinished push on this machine stands for could not be removed (${left.error}); the manager tries again every minute`);
    return;
  }
  if (!left.removed) return;
  staleMarkLogged.delete(inst.id);
  staleMarkRemoved(inst.displayName);
}

const staleMarkRemoved = (name: string) => console.log(`[Switch] ${name}: removed a receive mark that no receive or unfinished push on this machine stands for`);

/** Reads the cluster's receive mark and removes its row by its own mark id while `stale()` holds after the read. */
async function removeStaleMark(t: Target, stale: () => boolean): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
  const read = await clusterSql(t, RECEIVE_MARK_READ_SQL);
  if (!read.ok) return missingTable(read.stderr) ? { ok: true, removed: false } : { ok: false, error: failText(read) };
  const mark = parseReceiveMark(read.stdout);
  if (mark === undefined) return { ok: false, error: `the receive mark answered '${lastLine(read.stdout)}'` };
  if (!mark || !stale()) return { ok: true, removed: false };
  const r = await clusterSql(t, receiveMarkClearSql(mark.markId));
  if (!r.ok) return { ok: false, error: failText(r) };
  return { ok: true, removed: true };
}

/** N-c is in fleetMove; it is passed in to keep the import one way. */
let receiveStep: ((inst: InstanceConfig, now: number) => Promise<void>) | null = null;
export function setReceiveStep(fn: ((inst: InstanceConfig, now: number) => Promise<void>) | null): void {
  receiveStep = fn;
}

async function tickBot(listed: InstanceConfig, now: number): Promise<void> {
  if (containerManager.isBotBusy(listed.id) || containerManager.getBot(listed.id)?.migrate || (containerManager.migrationHolds(listed.id)?.length ?? 1) > 0) return;
  await fleetJoin.retryAddresses(listed.id);
  const inst = containerManager.getBot(listed.id);
  const db = inst?.fleetDb;
  if (!inst || !db || db.retiringAt) return;
  await rejoinCheck(inst, now);
  if (await dbLogin.sidecarRunning(db.containerName) !== true) return;
  const fresh = containerManager.getBot(inst.id);
  if (!fresh?.fleetDb || containerManager.isBotBusy(inst.id) || containerManager.newDatabaseUnchecked(fresh)) return;
  await ensureMainGeneration(inst.id);
  await stepNotice(inst.id, now);
  if (receiveStep) await receiveStep(fresh, now);
  const after = containerManager.getBot(inst.id)?.fleetDb;
  // The expiry stopped the database again under a hand-over with no address: nothing below has a database to read.
  if (fresh.fleetDb.receive && !after?.receive && handedOverNoAddress(after?.handover)) return;
  await clearStaleReceiveMark(fresh);
  if (fresh.fleetDb.replication || fresh.fleetDb.formerMain) await peerCheck(fresh, now);
  else clearPeerSteps(fresh);
  await clearRestorePending(fresh);
  if (containerManager.getBot(inst.id)?.fleetDb?.replacedBy) {
    await replacedStep(inst.id, now);
    await ownerMessage(inst.id, 'replacedBy', now);
  }
  if (containerManager.getBot(inst.id)?.fleetDb?.mainConflict) await ownerMessage(inst.id, 'mainConflict', now);
}

/** One pass over every bot; a pass that finds the previous one still running does nothing. */
let tickOn: string | null = null;

export async function switchTick(now = Date.now()): Promise<void> {
  if (tickRunning) return;
  tickRunning = true;
  try {
    if (containerManager.registryFault() || containerManager.isShuttingDown()) return;
    for (const inst of containerManager.getAllBots()) {
      if (containerManager.isShuttingDown()) return;
      try {
        tickOn = inst.id;
        await tickBot(inst, now);
      } catch (err) {
        console.error(`[Switch] ${inst.displayName}: the switch check failed: ${errText(err)}`);
      } finally {
        tickOn = null;
      }
    }
  } finally {
    tickRunning = false;
    tickOn = null;
  }
}

/** Whether the switch tick's pass is on this bot now (Migrate refuses a new record meanwhile, A34). */
export function switchTickOn(botId: string): boolean {
  return tickOn === botId;
}

export function startFleetSwitchTick(): void {
  if (tickTimer || firstTimer) return;
  firstTimer = setTimeout(() => {
    firstTimer = null;
    void switchTick();
    tickTimer = setInterval(() => { void switchTick(); }, SWITCH_TIMING.tickMs);
    tickTimer.unref?.();
  }, SWITCH_TIMING.firstMs);
  firstTimer.unref?.();
}

export function stopFleetSwitchTick(): void {
  if (firstTimer) clearTimeout(firstTimer);
  if (tickTimer) clearInterval(tickTimer);
  firstTimer = null;
  tickTimer = null;
}

export function resetSwitchState(): void {
  tickOn = null;
  peerCheckedAt.clear();
  rejoinCheckedAt.clear();
  ensureLogged.clear();
  offLogged.clear();
  replacedListLogged.clear();
  syncLogged.clear();
  formerLogged.clear();
  loginsLogged.clear();
  unreadLogged.clear();
  knownLogins.clear();
  staleMarkLogged.clear();
  peerFailures.clear();
  peersReceiving.clear();
  peerPass.clear();
  tickRunning = false;
}

// ─── The view ───

export interface SwitchView {
  lines: string[];
  badges: Array<{ text: string; title: string; danger: boolean }>;
  handover: FleetDbHandover | null;
  receive: { startedAt: string; expiresAt: string; safetyDump: string } | null;
  replacedBy: { machine: string; generation: number } | null;
  mainConflict: { machine: string; host: string; port: number; generation: number } | null;
  takeover: { planned: boolean; generation: number } | null;
  /** handedOverNoAddress of the record: Receive is offered under it. */
  takeBack: boolean;
  /** handoverNoAddress of the record, in either phase: Cancel decides by the copy's replay and asks nothing. */
  noAddress: boolean;
  /** runAgainAdmission admits: both UIs offer Run the main here again. */
  runAgain: boolean;
  /** NM53: the peer check's standing failure, absent once a pass checks every peer. */
  peerCheck?: { state: 'unread' | 'failed'; text: string };
}

function peerCheckView(botId: string): SwitchView['peerCheck'] {
  const standing = [...(peerFailures.get(botId)?.values() ?? [])];
  if (!standing.length) return undefined;
  return {
    state: standing.some(f => f.state === 'unread') ? 'unread' : 'failed',
    text: `This machine could not check whether another database replaced it as the main: ${standing.map(f => f.reason).join('; ')}. It keeps checking every 5 minutes.`,
  };
}

/** The N-g line after the replaced line (D36). */
function offClause(r: FleetDbReplaced): string {
  const off = r.off;
  if (!off) return '';
  if (off.state === 'off') {
    return off.held
      ? ` The bot is Off here: the manager stopped it on ${whenText(off.at)}, after it answered that it holds no change it could not save.`
      : ` The bot is Off here: the manager stopped it on ${whenText(off.at)}. Its build has no maintenance hook, so the manager can't confirm whether it held changes it could not save; any it held were dropped at the stop.`;
  }
  if (off.state === 'held') {
    return off.held?.state === 'no'
      ? ` The bot runs in Maintenance here with its login blocked: it reports ${off.held.guilds ?? 0} guild(s) and ${off.held.files ?? 0} file(s) of changes it could not save, and Off would drop them. It saves them on ${r.machine} once it reaches that database; the manager asks it again every 5 minutes and puts it in Off once nothing is left. Choose Off to stop it now and drop them.`
      : " The bot runs in Maintenance here with its login blocked: it could not confirm that it saved every change it holds, and Off would drop what it holds. The manager asks it again every 5 minutes and puts it in Off once it confirms; choose Off to stop it now and drop what it holds.";
  }
  return ` The manager could not put the bot in Off yet (${off.error || 'no reason given'}); it tries again every minute, and the bot's database login stays blocked.`;
}

/** The owner message clause after the replaced or tie line (D37). */
function dmClause(dm: OwnerDm | undefined): string {
  if (!dm) return '';
  if (dm.state === 'posted') return ` The owner was told on ${utcText(dm.triedAt)} (${dm.place === 'channel' ? 'in the owner messages channel' : "in the owner's DMs"}).${dm.note ? ` ${dm.note}` : ''}`;
  if (dm.state === 'repeat') return ` The bot had already posted this message: ${dm.note || 'no reason given'}`;
  if (dm.state === 'failed') return ` The message to the owner was not posted (${dm.error || 'no reason given'}); the manager tries again every hour.`;
  if (dm.state === 'unknown') return ` Whether the message to the owner was posted can't be confirmed (${dm.error || 'no reason given'}); the manager sends it again within an hour, and the bot drops a repeat.`;
  return " This bot's build cannot message the owner, so the owner was not told.";
}

/** GET /fleet-switch and the card: what the records say, as the operator reads it. */
export function switchView(inst: InstanceConfig): SwitchView {
  const db = inst.fleetDb;
  const lines: string[] = [];
  const badges: SwitchView['badges'] = [];
  const h = db?.handover ?? null;
  if (h) {
    const machine = h.machine || 'another machine';
    if (h.mode === 'stream' && h.phase === 'waiting' && handoverNoAddress(h)) {
      const title = `The hand-over to ${machine} did not finish, and ${machine} has no address for other machines. Hand over again finishes it while ${machine}'s copy streams from this database; Receive a main takes the main back when ${machine}'s copy is not connected; Cancel the hand-over ends it when ${machine}'s copy receives the cancel; if ${machine} is lost for good, press Run the main here again.`;
      lines.push(title);
      badges.push({ text: 'Hand-over not finished', title, danger: true });
    } else if (h.mode === 'stream' && h.phase === 'waiting') {
      lines.push('The hand-over did not finish. Press Hand over again, or Cancel the hand-over.');
      badges.push({ text: 'Hand-over not finished', title: 'Press Hand over again, or Cancel the hand-over', danger: true });
    } else if (h.mode === 'stream') {
      const title = handedOverNoAddress(h)
        ? `Handed over to ${machine}, which has no address for other machines, so this machine does not rejoin it as a copy by itself. ${db?.receive
          ? `Its database runs to receive the main back; the hand-over stays recorded until a push from ${machine}'s manager finishes, or until you press Stop receiving and then Run the main here again if ${machine} is lost for good.`
          : `Its database stays stopped. To move the main back, press Receive a main here, then Push the main in ${machine}'s manager.${db?.pushBroken ? '' : ` Cancel the hand-over only if ${machine} never took over.`} If ${machine} is lost for good, press Run the main here again.`}`
        : `Handed over to ${machine} on ${whenText(h.at)}. ${db?.retiringAt
          ? `A removal of this database began on ${whenText(db.retiringAt)} and has not finished; until it ends, the manager starts no rebuild of this machine as a copy by itself.`
          : h.rejoinCancelledAt
            ? `The rebuild of this machine as its copy was cancelled on ${whenText(h.rejoinCancelledAt)}, so the manager starts none by itself. Press Rejoin as a copy to start it.`
            : `This machine rejoins as its copy once ${machine} is the main; last check: ${h.lastCheck || 'not checked yet'}.`}`;
      lines.push(title);
      if (h.rejoinError && !db?.retiringAt && !h.rejoinCancelledAt) lines.push(h.rejoinError);
      badges.push({ text: 'Handed over', title, danger: false });
    } else {
      const lost = db && pushRejoins(db) ? ` If ${machine} is lost for good, press Cancel the move, which makes this machine the main again.` : '';
      lines.push(`A move is recorded: ${moveModeText(h)}${h.phase === 'done' ? '' : ', not finished'}.${lost}`);
      if (h.lastError) lines.push(h.lastError);
      if (db && pushRejoins(db)) {
        if (h.rejoinError) lines.push(h.rejoinError);
        else if (h.rejoinOwed) lines.push(`The rebuild of this machine as a copy of ${machine} has not started. The manager tries it once 30 minutes have passed since the push finished, or press Rejoin as a copy.`);
      }
      badges.push({ text: h.phase === 'done' ? 'Handed over' : 'Hand-over not finished', title: moveModeText(h), danger: h.phase !== 'done' });
    }
  }
  if (db?.receive) {
    lines.push(`Waiting for a push until ${whenText(db.receive.expiresAt)}.`);
    badges.push({ text: 'Receiving', title: `Waiting for a push until ${whenText(db.receive.expiresAt)}`, danger: false });
  }
  if (db?.replacedBy) {
    const r = db.replacedBy;
    lines.push(`${r.machine} replaced this database as the main on ${whenText(r.since ?? r.at)} (generation ${r.generation}, this one ${r.own}). The manager blocked the bot's database login here so nothing writes to it. ${replacedWays(inst)}${r.blockError ? ` The login could not be blocked (${r.blockError}); the manager tries again every 5 minutes.` : ''}${offClause(r)}${dmClause(r.dm)}`);
    badges.push({ text: `Replaced by ${r.machine}`, title: lines[lines.length - 1], danger: true });
  }
  if (db?.mainConflict) {
    const c = db.mainConflict;
    const blocked = c.blockError
      ? `The manager could not block the bot's database login here (${c.blockError}) and tries again every 5 minutes, so bots may still write to this database.`
      : `The manager blocked the bot's database login here, so no bot writes to this database until you choose; ${c.machine}'s manager does the same when it finds this one (it checks every 5 minutes while it can reach it).`;
    const { follow, stay, closed } = waysOn(inst, { named: true });
    const ways = !follow && !stay ? [`${ucFirst(closed)}.`] : [
      keepClosed(inst, stay) || `${stay && stay.text !== PRESS_KEEP ? `${ucFirst(stay.text)}, which` : KEEP} says what it found, asks, and then raises this one's generation; the bot's login here opens only in Running.`,
      ...(follow ? [`Or ${follow.text}${follow.kind === 'decommission' ? '' : ', which replaces this database after a dump of it'}.`] : []),
    ];
    lines.push(`Two databases of ${inst.displayName} are mains with the same generation ${c.generation}: this one and ${c.machine} (${c.host}:${c.port}). ${blocked} ${ways.join(' ')}${dmClause(c.dm)}`);
    badges.push({ text: 'Two mains', title: lines[lines.length - 1], danger: true });
  }
  for (const machine of db ? peersReceiving.get(inst.id)?.values() ?? [] : []) {
    lines.push(`${machine}'s database ${fleetJoin.RECEIVING}, so the manager does not count it as a main. The Database screen in ${machine}'s manager says which.`);
  }
  const fmError = db?.formerMain?.checkError;
  if (fmError) {
    const m = db!.formerMain!.machine;
    lines.push(fmError.kind === 'cert'
      ? `The manager can't check the old main ${m} any more: it shows another certificate than the join code kept here (${fmError.reason}), as it does after it was rebuilt as a copy or its certificate was replaced. If ${m} runs again as a main, choose Off for the bot in its manager.`
      : `The manager can't check the old main ${m}: the join code kept from it does not read (it no longer decrypts or decodes). If ${m} runs again as a main, choose Off for the bot in its manager.`);
  }
  if (db?.pushBroken) {
    const text = handedOverNoAddress(h)
      ? `A push replaced this database on or before ${whenText(db.pushBroken.at)} and did not finish, so the bot cannot run on it. Press Receive a main again so ${h?.machine || 'another machine'} can push again. The dump ${db.pushBroken.safetyDump} (taken before receiving) stays with the backups; a restore is refused while the hand-over is recorded. If ${h?.machine || 'another machine'} is lost for good, press Run the main here again, which restores that dump first.`
      : `A push replaced this database on or before ${whenText(db.pushBroken.at)} and did not finish, so the bot cannot run on it. ${db.replacedBy ? ucFirst(waysText(inst, { named: true })) : `Restore the dump ${db.pushBroken.safetyDump} (taken before receiving) with the bot in Maintenance or Off${db.mainConflict ? '' : ', or press Receive again so the other machine can push again'}`}.`;
    lines.push(text);
    badges.push({ text: 'Push not finished', title: text, danger: true });
  }
  const noticeText = db?.switchNotice ? noticeLine(db.switchNotice, db, maintenance.maintenanceOf(inst)) : '';
  if (noticeText) lines.push(noticeText);
  const offer = inst.addressesPush;
  if (offer?.state === 'pending') lines.push(`The manager can't confirm that the running bot took its new database list (${offer.error || 'no reason given'}); it sends the list again every minute until the bot answers.`);
  if (offer?.state === 'refused') lines.push(`The bot refused its new database list (${offer.error || 'no reason given'}); it uses the list from its next start (Apply or Restart on the bot screen).`);
  const tk = inst.fleetDbReplica?.takeover ?? null;
  if (tk) {
    lines.push('A take-over did not finish. Press Take over again.');
    badges.push({ text: 'Take-over not finished', title: 'Press Take over again', danger: true });
  }
  const pc = peerCheckView(inst.id);
  return {
    lines, badges, handover: h ? { ...h, cert: undefined, code: undefined } as FleetDbHandover : null,
    receive: db?.receive ?? null,
    replacedBy: db?.replacedBy ? { machine: db.replacedBy.machine, generation: db.replacedBy.generation } : null,
    mainConflict: db?.mainConflict ? { machine: db.mainConflict.machine, host: db.mainConflict.host, port: db.mainConflict.port, generation: db.mainConflict.generation } : null,
    takeover: tk ? { planned: tk.planned, generation: tk.generation } : null,
    takeBack: handedOverNoAddress(h),
    noAddress: handoverNoAddress(h),
    runAgain: runAgainAdmission(inst) === null,
    ...(pc ? { peerCheck: pc } : {}),
  };
}

/** The main's own generation for the Database screen: undefined when this bot holds no main or its database is not running. */
export async function generationView(inst: InstanceConfig): Promise<{ machine: string; generation: number; since: string | null } | null | { error: string } | undefined> {
  const db = inst.fleetDb;
  if (!db) return undefined;
  const running = await dbLogin.sidecarRunning(db.containerName);
  if (running === null) return { error: 'docker did not answer' };
  if (!running) return undefined;
  const own = await ownGeneration({ container: db.containerName, user: db.user }, db.db);
  if (!own.ok) return { error: own.error };
  return own.row ? { machine: own.row.machine, generation: own.row.generation, since: own.row.since } : null;
}

/**
 * The machine that takes a base backup from this main now; null when none does, and for a bot without a main that has
 * replication and runs. `unread`: why the main could not be asked.
 */
export async function baseBackupFrom(inst: InstanceConfig): Promise<{ machine: string } | { unread: string } | null> {
  const db = inst.fleetDb;
  if (!db?.replication) return null;
  const runs = await dbLogin.sidecarRunning(db.containerName);
  if (runs === null) return { unread: 'docker did not answer' };
  if (!runs) return null;
  const r = await metaSql({ container: db.containerName, user: db.user }, db.db, BASE_BACKUPS_SQL, SWITCH_TIMING.baseBackupMs);
  if (!r.ok) return { unread: failText(r) };
  const first = /^([^|\s]*)\|(.*)$/m.exec(r.stdout);
  if (!first) return null;
  const [, address, machine] = first;
  return { machine: machine.trim() ? machineText(machine.trim()) : `A machine that connects from ${address || "the database's own socket"}` };
}

/** The streaming copies of this main, for the Hand over buttons; empty when the database does not answer. */
export async function streamingCopies(inst: InstanceConfig): Promise<Array<{ slot: string; machine: string; streaming: boolean }>> {
  const db = inst.fleetDb;
  if (!db?.replication || await dbLogin.sidecarRunning(db.containerName) !== true) return [];
  const r = await metaSql({ container: db.containerName, user: db.user }, db.db,
    `SELECT s.slot_name || '|' || (s.active AND coalesce(r.state, '') = 'streaming')::text || '|' || coalesce((SELECT a.machine FROM smdb_manager.addresses a WHERE a.slot = s.slot_name), s.slot_name)
     FROM pg_replication_slots s LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid WHERE s.slot_type = 'physical' ORDER BY s.slot_name;`);
  if (!r.ok) return [];
  return r.stdout.split('\n').map(l => l.trim().split('|')).filter(p => p.length === 3 && SLOT_RE.test(p[0]))
    .map(([slot, streaming, machine]) => ({ slot, streaming: streaming === 'true', machine: machineText(machine) }));
}
