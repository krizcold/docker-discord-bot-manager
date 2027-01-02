/**
 * Fleet Postgres Sidecar Backup Scheduler
 *
 * Runs on a 1-minute tick. Hourly pg_dump of every database the manager holds
 * for a bot: the main's sidecar (in scope while its stored database URL, under
 * the capability record's key, still points at that sidecar) and the live copy.
 * External databases are never dumped. Each dump runs in a snapshot whose table
 * counts are written beside it as <dump>.json; hourly dumps are kept 48 hours
 * and daily ones 30 days, and the newest dump is test-restored daily
 * (backupCheck). Dumps live in <DATA_DIR>/backups/<botId>/fleet-postgres/;
 * pre-*.dump safety files are never trimmed. The restore's order is on
 * restoreFleetBackup.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ChildProcess } from 'child_process';
import { startProcess, execFileGuarded } from '../docker/processStart';
import { keepStderr } from '../docker/childOutput';
import { feedStdin, wholeInput } from '../docker/childStdin';
import * as containerManager from '../docker/containerManager';
import * as dockerClient from '../docker/dockerClient';
import * as envManager from '../env/manager';
import { findAppCapabilities } from '../config/appCapabilities';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../config/fileModes';
import { flushPath } from '../config/storeFile';
import { ContainerInfo, InstanceConfig, FleetBackupConfig, BackupFamily, FleetBackupAlert, FleetBackupTestRecord, FleetDbHandover, FleetFenceStuckEntry, FleetRestoreNotice, JoinAddress } from '../types';
import {
  ALERT_AFTER_MS, ArchiveCountReader, backupDir, compareCounts, COPY_FILE_PREFIX, COUNTS_SQL, DumpKind, errorLine, exitText, isRecoveryConflict, DumpMeta, dumpDue, dumpFileName, hourSlot, holderStdin, metaTocGaps, newestScheduled, parseCountLines, parseDumpName,
  RECORDED_COUNTS, ScheduledKind, schemaDumpPrefix, schemaDumps, schemaTrimVictims, stampOf, strayTrimVictims, testDue, trimVictims, UPLOADED_COUNTS, uploadedDumpMeta, utcText, validateDumpMeta,
} from './backupFiles';
import * as backupCheck from './backupCheck';
import { probeErrorTail, redactSecrets } from '../config/secretText';
import * as fleetReplica from './fleetReplica';
import * as dbLogin from './dbLogin';
import { MANAGER_DB_ROLE } from './dbLogin';
import { addressTableSql } from './fleetReplication';
import { parseAddressRows, readCopyCert, validAddress } from './fleetJoin';
import {
  ADDRESS_DDL_SQL, besideMain, COPY_GROUP, copiesInsertSql, copyGroupEnsureSql, cutAddressesSql, GENERATION_SCHEMA_SQL, GEN_READ_SQL, MetaParse, MetaRowsReader, OWN_COPIES_READ_SQL, GenRow, generationAfterRestore, generationBefore, handoverNoAddress, machineNameOf, missingTable, moveModeText, noAddressRestoreRefusal, parseGenRow, parseRestoreStateBefore, restoreStateBackSql,
  raiseSql, recordedMoves, receiveMarkClearSql, RESTORE_STATE_CLEAR, restoreFloorLowerSql, restoreKindOf, restoreOrderSql, restoreStateUpsertSql, SAVE_ORDER_TABLES, LIST_READ_TABLES, SHARD_CAP_SET, ucFirst, waysClause,
  type RestoreKind,
} from './switchSql';
import { readDatabaseUrl } from '../config/databaseUrl';
import { chainRefusal } from './chain';
// It imports this module too, so neither uses the other while it loads. Its load sets the rule without which no chain of a restore begins.
import { restoreAsWork } from './restoreChain';
import * as maintenance from './maintenance';
import { READ_ONLY_REASON } from './dbImagePin';
import { databaseDown, watchDatabase, watchTiming } from './dbWatch';
import { clearRecordedStore, DumpStore, RecordedStore, recordedStore, sameStore, StoreIdReader } from './storeIdentity';
import { busy, destroyLaneWayOut, FENCE_HBA_COUNT_SQL, HAND_LIFT, NEEDS_RUNNING, FENCE_HBA_OWNER_SQL, FENCE_OWNER_FILE, FENCE_OWNER_FILE_SQL, FENCE_OWNER_TAG, FenceLane, fenceOwnerLane, fenceOwnerText, parseFenceOwner, WRITE_FENCE_MARK } from './fleetBackupGuards';

const TICK_INTERVAL_MS = 60 * 1000; // 1 minute
const DUMP_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
/** A docker read (inspect, a SELECT or SHOW): a hung CLI must not hold its lane; a timed-out read is unknown. */
const READ_TIMEOUT_MS = 30_000;
/**
 * The dump's bounds: its snapshot and counts, pg_dump itself, the snapshot session's exit after COMMIT, and the time
 * after which a recovery conflict starts no new attempt.
 */
export const dumpTiming = { snapshotTimeoutMs: 5 * 60_000, dumpTimeoutMs: DUMP_TIMEOUT_MS, holderExitMs: 10_000, conflictBudgetMs: 10 * 60_000 };
const CONFLICT_ATTEMPTS = 3;
const MIN_FREE_BYTES = 512 * 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

const DATA_DIR = process.env.DATA_DIR || '/data/data';

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let tickRunning = false;
let schedulerStartedAt = 0;
// Each tick's dump loop starts one bot further on, so a slow bot does not cost the same later bots their slot.
let dumpRotation = 0;
// Orphan throwaways from before a restart; the first test waits for their removal.
let orphansRemoved: Promise<void> = Promise.resolve();
// The one test restore running, outside the tick; dbBytes sizes the disk it holds.
let runningTest: { botId: string; family: BackupFamily; file: string; dbBytes: number } | null = null;

export function isTickRunning(): boolean {
  return tickRunning;
}

export function isTestRunning(): boolean {
  return runningTest !== null;
}

const familyKey = (botId: string, family: BackupFamily) => `${botId}:${family}`;
// The last dump error of each family (in memory; the dumps alert is the record that survives a restart).
const lastErrors: Map<string, string> = new Map();
// The hour slot each family's scheduled dump was last attempted in.
const attemptedSlots: Map<string, number> = new Map();
// The hour slot each bot's trim of a family it does not back up last ran in.
const strayTrimSlots: Map<string, number> = new Map();
// Bots whose backup slot an hourly or daily dump holds, the schedule's or one a person asked for.
const slotOfHourly: Set<string> = new Set();
// When a tick last found the family's database stopped.
const pausedAt: Map<string, number> = new Map();
const pausedNow: Set<string> = new Set();
// Family starts the registry refused, and the hour slot their refusal was last logged in.
const unsavedStarts: Map<string, number | null> = new Map();
const startLoggedSlots: Map<string, number> = new Map();
// dataAt of copy dumps, by file name, read once from their counts files.
const dataAtCache: Map<string, number | null> = new Map();
/** docker's stderr can quote a DSN or a password, so a stored error text carries the instance's secrets as ***. */
function scrubbed(botId: string, text: string): string {
  const instance = containerManager.getBot(botId);
  return instance ? redactSecrets(text, containerManager.recordSecrets(instance)) : text;
}
/** An exception of a restore goes on with its message through the secret filter: the route answers with that message. */
const throwScrubbed = (botId: string) => (err: unknown): never => {
  const message = err instanceof Error ? err.message : String(err);
  const told = scrubbed(botId, message);
  throw told === message ? err : new Error(told, { cause: err });
};
// A stuck restore write fence, tracked apart from lastErrors: a read-only
// database still DUMPS successfully, so the nightly dump's success would wipe
// a warning parked in the shared slot while the fence still stands.
// One warning per database (the primary and its copy are fenced apart), keyed by container name.
// Saved in the instance's record; carried: loaded at start and not read since; unread: why a later check did not read it.
type StuckEntry = FleetFenceStuckEntry & { carried?: true; unread?: 'unchecked' | 'failed' };
const fenceStuck: Map<string, Map<string, StuckEntry>> = new Map();
const stuckRecorded: Set<string> = new Set();
let stuckLoadPending = false;
const stuckKey = (botId: string, containerName: string) => `${botId}\n${containerName}`;
function saveStuck(botId: string, containerName: string, entry: FleetFenceStuckEntry | null, atLoad = false): void {
  const key = stuckKey(botId, containerName);
  try {
    containerManager.updateInstanceFleetFenceStuck(botId, containerName, entry);
    if (entry) stuckRecorded.add(key);
    else stuckRecorded.delete(key);
  } catch (err) {
    if (!entry && !stuckRecorded.has(key)) return;
    const what = entry ? 'could not be saved, so a manager restart drops it'
      : atLoad ? 'could not be removed from the instance registry; the manager drops it again at its next start'
      : 'could not be removed from the instance registry, so after a manager restart it shows again until the database is read';
    console.error(`[FleetBackup] ${botId}: the write fence warning of ${containerName} ${what} (${err instanceof Error ? err.message : String(err)})`);
  }
}
function setStuck(botId: string, db: RestoreFleetDb, text: string, source: FleetFenceStuckEntry['source']): void {
  const entries = fenceStuck.get(botId) ?? new Map();
  const entry: FleetFenceStuckEntry = { text: scrubbed(botId, text), at: new Date().toISOString(), source, db: { containerName: db.containerName, user: db.user, db: db.db, volume: db.volume } };
  entries.set(db.containerName, entry);
  fenceStuck.set(botId, entries);
  saveStuck(botId, db.containerName, entry);
}
function clearStuck(botId: string, containerName: string): void {
  const entries = fenceStuck.get(botId);
  if (entries) {
    entries.delete(containerName);
    if (entries.size === 0) fenceStuck.delete(botId);
  }
  saveStuck(botId, containerName, null);
}
const isStuck = (botId: string, containerName: string) => fenceStuck.get(botId)?.has(containerName) === true;

/** Loads the warnings saved before a restart, each shown as last read until the database is read again. */
function loadStuckFences(): void {
  if (containerManager.registryFault()) { stuckLoadPending = true; return; }
  stuckLoadPending = false;
  for (const instance of containerManager.getAllBots()) {
    for (const [name, saved] of Object.entries(instance.fleetFenceStuck ?? {})) {
      if (isStuck(instance.id, name)) continue;
      stuckRecorded.add(stuckKey(instance.id, name));
      if (instance.fleetDb?.containerName !== name && instance.fleetDbReplica?.containerName !== name) { saveStuck(instance.id, name, null, true); continue; }
      if (!wholeStuckEntry(name, saved)) {
        console.error(`[FleetBackup] ${instance.id}: the saved write fence warning of ${name} was dropped: it is not a whole warning for that database`);
        saveStuck(instance.id, name, null, true);
        continue;
      }
      const entries = fenceStuck.get(instance.id) ?? new Map();
      const unchecked = containerManager.newDatabaseUnchecked(instance);
      entries.set(name, { text: saved.text, at: saved.at, source: saved.source, db: { ...saved.db }, carried: true, ...(unchecked ? { unread: 'unchecked' as const } : {}) });
      fenceStuck.set(instance.id, entries);
    }
  }
}

function wholeStuckEntry(name: string, saved: unknown): saved is FleetFenceStuckEntry {
  const e = saved as Partial<FleetFenceStuckEntry> | null;
  const db = e?.db;
  return !!e && typeof e.text === 'string' && typeof e.at === 'string' && (e.source === 'read' || e.source === 'left' || e.source === 'may-have-left')
    && !!db && db.containerName === name && typeof db.user === 'string' && typeof db.db === 'string' && typeof db.volume === 'string';
}

/** A warning loaded at start: what the manager knew, and when, before it restarted; then whether it can read it now. */
function carriedStuckText(entry: StuckEntry): string {
  const parsed = Date.parse(entry.at);
  const at = Number.isFinite(parsed) ? `at ${utcText(parsed)}` : 'at a time the record does not say';
  const did = entry.source === 'read' ? 'found' : entry.source === 'left' ? 'left' : 'may have left';
  const since = `The manager ${did} this write fence ${at} and has not read the database since it restarted`;
  if (entry.unread === 'unchecked') {
    return `${since}. It can't confirm whether the fence still stands: its regular check does not read this bot's databases until the database of the bot's new start passes its start checks. The warning it saved: ${entry.text}`;
  }
  if (entry.unread === 'failed') {
    return `${since}. The database runs, but the manager can't confirm whether the fence still stands: its fence settings could not be read. The warning it saved: ${entry.text}`;
  }
  return `${since} (it reads it again once the database runs): ${entry.text}`;
}

type RestoreNotice = FleetRestoreNotice;
type AsWas = FleetRestoreNotice['asWas'];
type NoticeExtra = Pick<FleetRestoreNotice, 'asWas' | 'beforeDrop' | 'ends' | 'aside' | 'pushUndone'>;
const extraOf = (extra: NoticeExtra): NoticeExtra => ({ ...(extra.asWas ? { asWas: extra.asWas } : {}), ...(extra.beforeDrop ? { beforeDrop: true as const } : {}), ...(extra.ends ? { ends: extra.ends } : {}), ...(extra.aside ? { aside: true as const } : {}), ...(extra.pushUndone === undefined ? {} : { pushUndone: extra.pushUndone }) });

/** Whether a set under Kept data still holds this database volume. */
export const volumeKept = (inst: InstanceConfig | null | undefined, volume: string): boolean => !!inst?.keptSets?.some(s => s.db?.volume === volume);

/** The offer to put the kept data back, while a kept set holds a database other than an empty one a restore made after a set-aside. */
export const orPutBack = (inst: InstanceConfig | null | undefined): string => (inst?.keptSets?.some(s => s.db && s.restoreNotice?.aside !== true) ? ', or put the kept data back' : '');

/** The volumes the notice's text says are under Kept data that no kept set holds any more. */
function noticeGone(botId: string, notice: RestoreNotice, text: string): string {
  const inst = containerManager.getBot(botId);
  const gone = [notice.asWas?.kept, notice.asWas?.partial].flatMap(v => (v && !volumeKept(inst, v)
    && (text.includes(`${v} under Kept data`) || text.includes(`${v} was set aside under Kept data`))
    && !text.includes(`The volume ${v} is no longer under Kept data`) ? [`. The volume ${v} is no longer under Kept data`] : [])).join('');
  return gone && notice.aside && !orPutBack(inst) ? `${gone}, and no kept database is left to put back: restore a dump` : gone;
}

/** The notice's text as shown: with ends, the ending that fits whether the push is still recorded as not finished now; then the volumes it names that left Kept data. */
function noticeText(botId: string, notice: RestoreNotice): string {
  const unsaved = notice.text.endsWith(UNSAVED_MARK);
  const body = unsaved ? notice.text.slice(0, -UNSAVED_MARK.length) : notice.text;
  const still = !!containerManager.getBot(botId)?.fleetDb?.pushBroken;
  const full = notice.ends ? `${body}. ${still ? notice.ends.still : notice.ends.cleared}` : body;
  return `${full}${noticeGone(botId, notice, full)}${unsaved ? UNSAVED_MARK : ''}`;
}

/** The restore notice's text: a restore that has not finished, or did not end with its fence lifted. */
export function getFleetRestoreError(botId: string): string | null {
  const notice = restoreNotice(botId);
  return notice ? noticeText(botId, notice) || null : null;
}

/** False when there was no notice to dismiss. */
export function dismissFleetRestoreError(botId: string): boolean {
  if (!restoreNotice(botId)) return false;
  if (containerManager.getBot(botId)?.fleetRestoreError) containerManager.updateInstanceFleetRestoreError(botId, null);
  unsavedRestoreErrors.delete(botId);
  return true;
}

/**
 * The operator's Dismiss: refused as dismissShownRestoreNotice refuses. A notice that offers to keep data restored over a
 * push that did not finish ends that push first, as a clean end of the restore does; when that fails the notice stays.
 */
export async function dismissRestoreNotice(botId: string, at: string): Promise<{ dismissed: boolean; error?: string }> {
  const undone = restoreNotice(botId)?.pushUndone;
  if (undone === undefined || !containerManager.getBot(botId)?.fleetDb?.pushBroken) return dismissShownRestoreNotice(botId, at);
  const refused = dismissRefusal(botId, at);
  if (refused) return refused;
  return containerManager.withExternalBotOp(botId, 'dismiss-notice', async () => {
    const error = await endPushBroken(botId, undone);
    if (error) return { dismissed: false, error: `The notice was kept, because the record of the push that did not finish could not be ended (${error}), and Running stays refused while it stands; start the database if it is stopped, then dismiss the notice again` };
    return { dismissed: dismissFleetRestoreError(botId) };
  });
}

/** Refused while an operation holds the bot; clears only the notice written at `at` (any notice that has no time). */
export function dismissShownRestoreNotice(botId: string, at: string): { dismissed: boolean; error?: string } {
  return dismissRefusal(botId, at) ?? { dismissed: dismissFleetRestoreError(botId) };
}

function dismissRefusal(botId: string, at: string): { dismissed: false; error?: string } | null {
  const op = containerManager.isBotBusy(botId);
  if (op === 'restore') return { dismissed: false, error: 'A restore of this bot is running; dismiss its notice when it ends' };
  if (op) return { dismissed: false, error: `Operation '${op}' is running on this bot; dismiss the restore notice when it ends` };
  const notice = restoreNotice(botId);
  if (!notice) return { dismissed: false };
  if (notice.at && notice.at !== at) return { dismissed: false, error: 'A newer restore notice replaced the one shown, so it was kept; read it, then dismiss it again' };
  if (!noticeDismissable(botId)) return { dismissed: false, error: "This notice stays until a dump is restored, because the new database holds none of the bot's data: restore a dump" + orPutBack(containerManager.getBot(botId)) };
  return null;
}

/** Whether Dismiss takes the notice that stands: one over a new, empty database stays until a restore. */
export const noticeDismissable = (botId: string): boolean => !restoreNotice(botId)?.aside;

/** Drops a notice the registry could not save, for a bot whose database record is gone. */
export function forgetRestoreNotice(botId: string): void {
  unsavedRestoreErrors.delete(botId);
}

/** The file of the notice the Database screen shows; null when none stands. */
export function shownRestoreNoticeFile(botId: string): string | null {
  return restoreNotice(botId)?.file ?? null;
}

// Notices the registry could not save; read before the record, which then holds an older notice or none.
const unsavedRestoreErrors: Map<string, RestoreNotice> = new Map();

// The file of a good restore whose restore record could not be marked finished, per bot: a pending record for it
// is not a restore that did not finish.
const unclearedRecords: Map<string, string> = new Map();

/** The restore record of the bot was marked finished. */
export function restoreRecordCleared(botId: string): void {
  unclearedRecords.delete(botId);
}

function restoreNotice(botId: string): RestoreNotice | null {
  const instance = containerManager.getBot(botId);
  if (!instance?.fleetDb) {
    unsavedRestoreErrors.delete(botId);
    return null;
  }
  return unsavedRestoreErrors.get(botId) || instance.fleetRestoreError || null;
}

/** Saves a notice, stamped now unless at is given, with what `also` changes of the record in the same save; the registry's error when it could not. */
function saveNotice(botId: string, file: string, text: string, doubt: boolean, extra: NoticeExtra = {}, at = new Date().toISOString(), also?: (inst: InstanceConfig) => void): string | null {
  try {
    containerManager.updateInstanceFleetRestoreError(botId, { file, text, at, doubt, ...extraOf(extra) }, also);
    unsavedRestoreErrors.delete(botId);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Saves a notice, or holds it in memory, marked as such, when the registry cannot save it; true when the registry saved it. */
function keepNotice(botId: string, file: string, text: string, doubt: boolean, given: NoticeExtra = {}, at = new Date().toISOString(), also?: (inst: InstanceConfig) => void): boolean {
  const scrubbedText = scrubbed(botId, text);
  const extra = given.ends ? { ...given, ends: { cleared: scrubbed(botId, given.ends.cleared), still: scrubbed(botId, given.ends.still) } } : given;
  const failed = saveNotice(botId, file, scrubbedText, doubt, extra, at, also);
  if (!failed) return true;
  console.error(`[FleetBackup] Could not save the restore notice for ${botId}: ${failed}`);
  unsavedRestoreErrors.set(botId, { file, text: `${scrubbedText}${UNSAVED_MARK}`, at, doubt, ...extraOf(extra) });
  return false;
}

const UNSAVED_MARK = ' (this notice is not saved and a manager restart drops it)';

function setRestoreError(botId: string, file: string, reason: string, consequence: string, asWas: AsWas, lane = false): void {
  const again = lane ? `press Run the main here again, which restores ${file} again, before the bot relies on it` : 'restore a dump again before the bot relies on it';
  keepNotice(botId, file, `Restore of ${file} failed: ${reason}. ${consequence}; ${again}`, true, { asWas });
}

/** The notice when it is of a restore that did not finish; one written before any drop and naming no dump left the database as it was. */
export const unfinishedRestore = (notice: RestoreNotice | null | undefined): RestoreNotice | null =>
  (notice && notice.doubt !== false && !(notice.beforeDrop && !notice.asWas) ? notice : null);

/** What a volume set aside holds, or held when it is no longer under Kept data. */
const keptHolds = (inst: InstanceConfig | null | undefined, volume: string, what: string): string => (volumeKept(inst, volume)
  ? `the volume ${volume} under Kept data holds ${what}, which could not start`
  : `the volume ${volume} held ${what}, which could not start, and is no longer under Kept data`);

/** What holds the database as it was before the restore the record names. */
export function asWasText(was: NonNullable<AsWas>, inst: InstanceConfig | null | undefined): string {
  if (was.dump) return `the pre-restore dump ${was.dump} holds the database as it was before the restore of ${was.file}`;
  if (was.kept) return keptHolds(inst, was.kept, `the database as it was before the restore of ${was.file}`);
  if (was.dump === null) return `there was no database before the restore of ${was.file}`;
  return `the manager has no record of which dump holds the database as it was before the restore of ${was.file}`;
}

/** Whether the shown restore notice names this dump and was written past the restore's drop of the database. */
export function restoreNoticePastDrop(botId: string, file: string): boolean {
  const notice = restoreNotice(botId);
  return !!notice && notice.file === file && notice.beforeDrop !== true;
}

/** The write fences a lane left on, one text per database; null when none. */
export function getFleetFenceStuck(botId: string): string | null {
  return Array.from(fenceStuck.get(botId)?.values() ?? [], e => (e.carried ? carriedStuckText(e) : e.text)).join('; ') || null;
}

/** A held backup slot or op lock, named; null when neither is held. A shutdown and a self-update wait on these, bounded. */
export function inFlightLaneBlocker(): string | null {
  const name = (id: string) => containerManager.getBot(id)?.displayName || id;
  const ops = containerManager.activeBotOps();
  // The image step holds the slot and its op lock; its op names it.
  const image = ops.find(([id, op]) => op === 'db-image' && busy.has(id));
  if (image) return `operation 'db-image' is running on ${name(image[0])}`;
  const slot = Array.from(busy)[0];
  if (slot) return `a database dump, restore or replication change is running on ${name(slot)}`;
  const op = ops[0];
  if (op) return `operation '${op[1]}' is running on ${name(op[0])}`;
  return null;
}

/** Waits, bounded, until inFlightLaneBlocker answers null; the lane still running at the bound, or null. */
export async function waitForInFlightLanes(boundMs: number, pollMs = 1_000): Promise<string | null> {
  const deadline = Date.now() + boundMs;
  let lane = inFlightLaneBlocker();
  if (lane) console.log(`[Shutdown] Waiting up to ${Math.round(boundMs / 1000)} s: ${lane}`);
  while (lane && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollMs));
    lane = inFlightLaneBlocker();
  }
  return lane;
}

/**
 * The lane a manager self-update would cut short, named; null when none runs. Parked runs are left out: they
 * wait for the operator and resume after a restart by design. A run is read as its card reads it, so one whose
 * park or clear the registry refused, or that no runner of this process drives, counts as parked.
 */
export function databaseLaneBlocker(): string | null {
  const inFlight = inFlightLaneBlocker();
  if (inFlight) return inFlight;
  for (const b of containerManager.getAllBots()) {
    const seed = fleetReplica.seedView(b);
    if (seed && !seed.parked) return `a standby seed is running on ${b.displayName}`;
  }
  return null;
}

/** Effective schedule for an instance; absent config means the defaults. */
export function effectiveFleetBackup(instance: InstanceConfig): FleetBackupConfig {
  return { enabled: instance.fleetBackup?.enabled ?? true, hour: instance.fleetBackup?.hour ?? 4 };
}

/**
 * Scope guard: dump only what the manager provisioned. True when the instance
 * has a fleetDb record AND the stored database URL's hostname (under the
 * record-declared key) still equals the sidecar container name.
 */
export function isFleetBackupScoped(instance: InstanceConfig): boolean {
  if (!instance.fleetDb) return false;
  const urlKey = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  if (!urlKey) return false;
  const url = (envManager.getEnvVars(instance.id)[urlKey] || '').trim();
  if (!url) return false;
  const a = readDatabaseUrl(url).addresses[0];
  if (!a) return false;
  // The replication posture's canonical URL points at the same sidecar
  // through the published port; it stays in dump scope.
  return a.host === instance.fleetDb.containerName.toLowerCase()
    || (!!instance.fleetDb.replication && a.host === instance.fleetDb.replication.publicHost.replace(/^\[|\]$/g, '').toLowerCase());
}

/**
 * The dump guard cannot verify scope when the store is unreadable or the URL
 * key ITSELF no longer decrypts. An unrelated damaged ciphertext leaves the
 * scope fully verifiable and must not stop the safety net.
 */
function backupScopeUnverifiable(instance: InstanceConfig): { corrupt: boolean; urlUndecryptable: boolean } {
  const { corrupt, undecryptable } = envManager.getEnvVarsWithStatus(instance.id);
  const urlKey = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  return { corrupt, urlUndecryptable: !!urlKey && undecryptable.includes(urlKey) };
}

/** Null when the stored URL cannot be read, so its scope was never checked. */
export function fleetBackupScopeState(instance: InstanceConfig): boolean | null {
  const { corrupt, urlUndecryptable } = backupScopeUnverifiable(instance);
  if (corrupt || urlUndecryptable) return null;
  return isFleetBackupScoped(instance);
}


/**
 * The highest claim number the bot's database had handed out before a restore, kept so a retry after a failed
 * restore (the live database is gone or partial by then) still raises the restored claims above it. Ratchets upward
 * only; .json so listFleetBackups' .dump filter never shows it.
 */
export function claimFloorPath(botId: string): string {
  return path.join(backupDir(botId), 'claim-floor.json');
}

// A floor this process observed but could not write to disk; a retry in the same process still uses it.
const heldClaimFloors: Map<string, number> = new Map();

function readClaimFloorDisk(botId: string): { ok: true; claim: number | null } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(fs.readFileSync(claimFloorPath(botId), 'utf-8'));
    if (!Number.isSafeInteger(parsed?.claim)) return { ok: false, error: 'it holds no whole-number claim' };
    return { ok: true, claim: parsed.claim };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { ok: true, claim: null };
    return { ok: false, error: err?.message || String(err) };
  }
}

/** The floor kept on disk or held in memory, whichever is higher (claim), and the disk value alone (disk); null when none was kept; an error when the file cannot be read. */
export function readClaimFloor(botId: string): { ok: true; claim: number | null; disk: number | null } | { ok: false; error: string } {
  const disk = readClaimFloorDisk(botId);
  if (!disk.ok) return disk;
  let claim = disk.claim;
  const held = heldClaimFloors.get(botId);
  if (held !== undefined && (claim === null || held > claim)) claim = held;
  return { ok: true, claim, disk: disk.claim };
}

// The last floor write under way per bot: two share one temp file, so the next one starts when it ends.
const claimFloorWrites: Map<string, Promise<string | null>> = new Map();

/**
 * Hold the floor in memory at once, then write it through a synced temp file and a rename, never below the value on
 * disk; the error text when it was not kept on disk. Writes of one bot's floor run one after the other.
 */
export async function writeClaimFloor(botId: string, claim: number): Promise<string | null> {
  const held = heldClaimFloors.get(botId);
  if (held === undefined || claim > held) heldClaimFloors.set(botId, claim);
  const write = (claimFloorWrites.get(botId) ?? Promise.resolve(null)).then(() => storeClaimFloor(botId, claim));
  claimFloorWrites.set(botId, write);
  try {
    return await write;
  } finally {
    if (claimFloorWrites.get(botId) === write) claimFloorWrites.delete(botId);
  }
}

async function storeClaimFloor(botId: string, claim: number): Promise<string | null> {
  const disk = readClaimFloorDisk(botId);
  if (disk.ok && disk.claim !== null && disk.claim >= claim) return null;
  const target = claimFloorPath(botId);
  const tmp = `${target}.tmp`;
  try {
    ensurePrivateDir(backupDir(botId));
    fs.writeFileSync(tmp, JSON.stringify({ claim }), { mode: PRIVATE_FILE_MODE });
    await flushPath(tmp, 'r+');
    fs.renameSync(tmp, target);
  } catch (err: any) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    const text = err?.message || String(err);
    console.error(`[FleetBackup] Could not keep the claim floor for ${botId} on disk: ${text}`);
    return text;
  }
  try {
    await flushPath(backupDir(botId), 'r');
  } catch (err: any) {
    // Windows cannot open a folder to sync it; NTFS journals the rename itself.
    if (process.platform !== 'win32') return `the floor was written, but its folder could not be synced to disk: ${err?.message || err}`;
  }
  return null;
}

/**
 * A decommission ends the claim space: a rebuilt database numbers its claims from 1 again, and a floor carried over
 * from the destroyed database would raise a later restore's claims to the dead one's numbers.
 */
export function clearClaimFloor(botId: string): void {
  heldClaimFloors.delete(botId);
  try {
    fs.rmSync(claimFloorPath(botId), { force: true });
  } catch (err: any) {
    console.error(`[FleetBackup] Could not clear the claim floor for ${botId}: ${err?.message || err}`);
  }
}

/** Takes the secrets out of what docker or Postgres printed, before it is cut to a line or a length. */
type CleanText = (text: string) => string;
const asItCame: CleanText = text => text;

/** running true or false as docker says it; null with docker's error when docker could not be asked. */
type ContainerState = { running: boolean; error?: undefined } | { running: null; error: string };
function containerState(containerName: string, clean: CleanText = asItCame): Promise<ContainerState> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['inspect', '-f', '{{.State.Running}}', containerName], { timeout: READ_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (!err) return resolve({ running: String(stdout).trim() === 'true' });
      const text = String(stderr || err || '');
      resolve(/no such object|no such container/i.test(text) ? { running: false } : { running: null, error: probeErrorTail(clean(text)) });
    });
  });
}

async function isContainerRunning(containerName: string): Promise<boolean> {
  return (await containerState(containerName)).running === true;
}

/** The refusal for a database that is not up: docker's own "not running", or why it could not be asked. */
function dbDownText(state: ContainerState, stopped: string): string {
  return state.running === null ? `Could not probe the database container (${state.error})` : stopped;
}

function execDocker(args: string[], timeout?: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFileGuarded('docker', args, { maxBuffer: 4 * 1024 * 1024, ...(timeout ? { timeout } : {}) }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr || (err?.killed ? `docker did not answer within ${(timeout ?? 0) / 1000} s` : '')) });
    });
  });
}

/** A docker call that only reads; one that changes data runs through execDocker with no bound, since killing it mid-write is worse than the wait. */
function readDocker(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return execDocker(args, READ_TIMEOUT_MS);
}

type DockerOut = { ok: boolean; stdout: string; stderr: string };

/** A psql call of part 1's builders; a failed dbm_meta or dbm_work call drops the container from the confirmed set (U2). */
async function loginExec(container: string, call: dbLogin.PsqlCall, timeout?: number): Promise<DockerOut> {
  const r = await execDocker(call.args, timeout);
  if (!r.ok && call.login !== MANAGER_DB_ROLE) dbLogin.noteLoginFault(container);
  return r;
}

/** psql's quiet mode, so a write's command tag is not read as its answer. */
const quiet = (call: dbLogin.PsqlCall): dbLogin.PsqlCall => ({ ...call, args: call.args.flatMap(a => (a === 'ON_ERROR_STOP=1' ? [a, '-q'] : [a])) });

// stopBot/startBot THROW on an op-lock conflict; inside the restore lane a
// throw would skip the restart obligations and turn a finished restore into
// a 500, so any rejection from these container ops becomes an ordinary
// failure here.
function asResult(op: Promise<{ success: boolean; error?: string }>): Promise<{ success: boolean; error?: string }> {
  return op.catch(err => ({ success: false, error: String((err as Error)?.message || err) }));
}

type RestoreFleetDb = { containerName: string; user: string; db: string; volume: string };
type DockerAnswer = { ok: boolean; stdout: string; stderr: string };

/**
 * lifted: no layer is left. stripped: the live lift failed and the volume's files no longer hold the fence, so a
 * restart clears it. failed: the read-only setting could not be lifted or stripped. unreloaded: as failed, and the
 * fence's pg_hba lines are out of pg_hba.conf but every reload sent failed, so the database may refuse the bot
 * until it reloads or restarts. locked: the fence's pg_hba lines could not be removed, so the database refuses every
 * connection but the manager's through a restart too. gone: the volume is gone. unknown: docker did not say whether
 * the volume exists, so nothing was mounted.
 */
export type FenceLift = 'lifted' | 'stripped' | 'failed' | 'unreloaded' | 'locked' | 'gone' | 'unknown' | 'held';

/** The two layers of the write fence: the read-only default, and the pg_hba lines that refuse every outside connection. */
export type FenceLayers = { readOnly: boolean; hba: boolean };
const BOTH_LAYERS: FenceLayers = { readOnly: true, hba: true };
const NO_LAYERS: FenceLayers = { readOnly: false, hba: false };

/** The layers on a database and the owner each names (null: off, or it names no lane); ownerFile is the owner file's raw content, '' when missing. */
export type FenceState = FenceLayers & { readOnlyOwner: string | null; hbaOwner: string | null; ownerFile: string };

/**
 * Which layer an earlier fence left on a fence may take over: 'any' for the lanes that replace or destroy the data
 * (restore, re-seed, decommission), 'lane' for a fence that takes over only a layer its own lane left.
 */
export type FenceTakeOver = 'any' | 'lane';

/**
 * The layers a lift left on because another lane, or no lane, owns them; holder is that owner (null: no lane).
 * fromFiles: the volume strip removed a layer of this lane's from the files. detail: docker's last line when the strip failed.
 */
export type FenceHeld = { readOnly: boolean; hba: boolean; holder: string | null; fromFiles?: boolean; detail?: string };

/** owner is lane:<ms>; '<lane>:*' stands for any run of that lane. */
export function newFenceOwner(lane: FenceLane, at: number = Date.now()): string {
  return `${lane}:${at}`;
}

/** The owner as a grep pattern (BRE) for the shell scripts. */
function ownerPattern(owner: string): string {
  return owner.endsWith(':*') ? `${owner.slice(0, -1)}[0-9][0-9]*` : owner;
}

function ownerMatches(found: string, owner: string): boolean {
  const named = parseFenceOwner(found);
  if (!named) return false;
  return owner.endsWith(':*') ? fenceOwnerLane(named) === owner.slice(0, -2) : named === owner;
}

/** Writes the read-only layer's owner file through a temp file, postgres-owned and 600. Run as root. */
export function fenceOwnerFileScript(owner: string, dir = FENCE_PGDATA): string {
  return `f=${dir}/${FENCE_OWNER_FILE}; printf '%s' '${owner}' > "$f.new" && chown postgres:postgres "$f.new" && chmod 600 "$f.new" && mv -f "$f.new" "$f"`;
}

/** Removes the owner file only while it still names owner. Run as root. */
function dropOwnerFileScript(owner: string, dir = FENCE_PGDATA): string {
  return `f=${dir}/${FENCE_OWNER_FILE}; [ -e "$f" ] || exit 0; grep -qx '${ownerPattern(owner)}' "$f" || exit 0; rm -f "$f"`;
}

/** The sidecar's pg_hba.conf (its volume sits at the image's PGDATA); the fence refuses a database that reads another file. */
export const FENCE_HBA_FILE = '/var/lib/postgresql/data/pg_hba.conf';
export const FENCE_PGDATA = path.posix.dirname(FENCE_HBA_FILE);
/**
 * How long the fence waits for the reloaded pg_hba to refuse a TCP connection, how long a fenced start retries a TCP
 * probe that answered neither way, and the gap between probes.
 */
export const fenceTiming = { probeDeadlineMs: 15_000, startProbeDeadlineMs: 3_000, probeGapMs: 250 };

/** The fence's pg_hba lines: the machine logins' replication over TLS (only when ssl is on), then a reject for every other TCP client. */
function fenceHbaLines(ssl: boolean, owner: string): string[] {
  const tail = `${FENCE_OWNER_TAG}${owner} ${WRITE_FENCE_MARK}`;
  return [
    ...(ssl ? [`hostssl replication +${COPY_GROUP} all scram-sha-256 ${tail}`] : []),
    `host replication all all reject ${tail}`,
    `host all all all reject ${tail}`,
  ];
}

/** Rewrites pg_hba.conf through a temp file with the fence's lines, naming owner, first and every older fence line dropped. Run as root. */
export function fenceHbaScript(ssl: boolean, owner: string, file = FENCE_HBA_FILE): string {
  const lines = fenceHbaLines(ssl, owner).map(l => `'${l}'`).join(' ');
  return `f=${file}; { printf '%s\\n' ${lines} && { grep -v '${WRITE_FENCE_MARK}$' "$f" || [ $? -eq 1 ]; }; } > "$f.fence" && chown postgres:postgres "$f.fence" && chmod 600 "$f.fence" && mv -f "$f.fence" "$f"`;
}

/** Removes the fence's lines from <dir>/pg_hba.conf, keeping the file postgres-owned and 600; a file with none is left as it is. Run as root. */
export function stripFenceHbaScript(dir: string): string {
  return `(f=${dir}/pg_hba.conf; [ -e "$f" ] || exit 0; grep -q '${WRITE_FENCE_MARK}$' "$f"; r=$?; [ $r -eq 1 ] && exit 0; [ $r -eq 0 ] || exit $r; sed -i '/${WRITE_FENCE_MARK}$/d' "$f" && chown postgres:postgres "$f" && chmod 600 "$f")`;
}

/** For a copy, an adopt or a flip, which reset what the data inherited: the fence's lines and the owner file both go. Run as root. */
export function stripCopiedFenceScript(dir: string): string {
  return `${stripFenceHbaScript(dir)} && rm -f ${dir}/${FENCE_OWNER_FILE}`;
}

/** Sets default_transaction_read_only = 'on' in <dir>/postgresql.auto.conf through a temp file, every older line of it dropped. Run as root. */
function readOnlyAutoConfScript(dir: string): string {
  return `a=${dir}/postgresql.auto.conf; { if [ -e "$a" ]; then grep -v '^default_transaction_read_only' "$a" || [ $? -eq 1 ]; else printf '%s\\n' '# Do not edit this file manually!' '# It will be overwritten by the ALTER SYSTEM command.'; fi && printf '%s\\n' "default_transaction_read_only = 'on'"; } > "$a.fence" && chown postgres:postgres "$a.fence" && chmod 600 "$a.fence" && mv -f "$a.fence" "$a"`;
}

/**
 * The write fence written into a database's data directory, so the server starts under it: the owner file,
 * then the read-only default in postgresql.auto.conf, then the fence's pg_hba lines, each naming owner exactly as
 * applyWriteFence writes them (with the replication line when postgresql.auto.conf has ssl on, as ALTER SYSTEM saves
 * it). Postgres reads all three before it accepts its first connection. The three files are copied aside first and put
 * back when a step fails, so a failed write leaves no layer; stdout says "undone", or "undo-failed" when putting back
 * failed too. Run as root.
 */
export function startFenceScript(owner: string, dir: string): string {
  const hba = `${dir}/pg_hba.conf`;
  const names = `${FENCE_OWNER_FILE} postgresql.auto.conf pg_hba.conf`;
  const aside = `for n in ${names}; do rm -f "${dir}/$n.prefence"; if [ -e "${dir}/$n" ]; then cp -p "${dir}/$n" "${dir}/$n.prefence" || exit 1; fi; done`;
  const back = `for n in ${names}; do rm -f "${dir}/$n.new" "${dir}/$n.fence"; if [ -e "${dir}/$n.prefence" ]; then mv -f "${dir}/$n.prefence" "${dir}/$n" || u=1; else rm -f "${dir}/$n" || u=1; fi; done`;
  const write = `(${fenceOwnerFileScript(owner, dir)}) && (${readOnlyAutoConfScript(dir)}) && if [ $ssl = 1 ]; then ${fenceHbaScript(true, owner, hba)}; else ${fenceHbaScript(false, owner, hba)}; fi`;
  return `[ -s ${dir}/PG_VERSION ] || { echo 'the volume holds no database' >&2; exit 3; }; ssl=0; grep -qx "ssl = 'on'" ${dir}/postgresql.auto.conf 2>/dev/null && ssl=1; ${aside}; if ${write}; then for n in ${names}; do rm -f "${dir}/$n.prefence"; done; else u=0; ${back}; if [ $u = 0 ]; then echo undone; else echo undo-failed; fi; exit 4; fi`;
}

/**
 * Writes the write fence into a database's volume before its start (startFenceScript); null once written, else why
 * not. A write whose undo failed too sets the stuck-fence warning, since a layer may stand in the volume.
 */
export async function writeStartFence(botId: string, fleetDb: RestoreFleetDb, owner: string): Promise<string | null> {
  const r = await execDocker(['run', '--rm', '--network', 'none', '-v', `${fleetDb.volume}:/pgdata`, '--entrypoint', 'sh', 'postgres:16-alpine', '-c', startFenceScript(owner, '/pgdata')]);
  if (r.ok) return null;
  const undoFailed = r.stdout.includes('undo-failed');
  if (undoFailed) {
    setStuck(botId, fleetDb, `The database may be READ-ONLY or refuse the bot's connections whenever it runs from the volume ${fleetDb.volume}: the write fence of ${fenceOwnerText(owner)} could not be written into it before the start, and putting its files back failed too, so a layer of it may stand there; ${holderRemedy(owner)}`, 'may-have-left');
  }
  const left = undoFailed ? "; putting the volume's files back failed too, so a layer of it may stand in the volume"
    : r.stdout.includes('undone') ? '; the files it had changed were put back' : '';
  return `the write fence could not be written into the volume ${fleetDb.volume} before the start (${lastLine(r.stderr)}), so the database was not started${left}`;
}

/**
 * Whether a running database's fence may be rewritten in its volume before the lane's start: no layer stands, or each
 * one names this owner's lane. Another lane's live fence is left for applyWriteFence to take over, as before the start
 * wrote files; a read that failed writes nothing.
 */
export function startFenceMayWrite(layers: FenceState | null, owner: string): boolean {
  if (!layers) return false;
  const lane = fenceOwnerLane(owner);
  return (!layers.readOnly || fenceOwnerLane(layers.readOnlyOwner) === lane) && (!layers.hba || fenceOwnerLane(layers.hbaOwner) === lane);
}

/**
 * A lane's fence that stays on after it stopped: the stuck-fence warning, and the clause the lane's reply ends with.
 * inVolume: written into the volume of a database whose start failed, so nothing read it back in force; 'move' when a
 * recorded move also refuses a restore.
 */
export function keptLaneFence(botId: string, fleetDb: RestoreFleetDb, lane: string, remedy: string, inVolume: boolean | 'move' = false): string {
  if (inVolume) {
    const fenced = "it is READ-ONLY and refuses every connection but the manager's, so the bot cannot reach it";
    const started = inVolume === 'move' ? '' : '. A restore starts the database itself';
    setStuck(botId, fleetDb, `Whenever the database runs from the volume ${fleetDb.volume}, ${fenced}: ${lane} stopped and left its write fence written there; ${remedy}${started}`, 'left');
    return `; the write fence of ${lane} stays written in the volume ${fleetDb.volume}: whenever the database runs from it, ${fenced}; ${remedy}${started}`;
  }
  const state = "the database is READ-ONLY and refuses every connection but the manager's, so the bot cannot reach it";
  setStuck(botId, fleetDb, `${capitalized(state)}: ${lane} stopped and left its write fence on; ${remedy}`, 'left');
  return `; the write fence of ${lane} stays on, so ${state}; ${remedy}`;
}

/** A lane's fence left on where the manager did not see both layers in force: the stuck-fence warning, and the reply's clause. */
export function keptUnprovenFence(botId: string, fleetDb: RestoreFleetDb, lane: string, remedy: string, why: string): string {
  const state = `the database may be READ-ONLY or refuse the bot's connections: the write fence of ${lane} ${why}, and what stands of it was left on`;
  setStuck(botId, fleetDb, `${capitalized(state)}; ${remedy}`, 'may-have-left');
  return `; ${state}; ${remedy}`;
}

/**
 * What a database had in force before a lane wrote anything. 'open': it runs, neither layer stands and a TCP login is
 * not refused. 'stopped': it does not run and its volume's files hold no layer. 'closed': a layer stands, or a read
 * failed. The volume has to exist, since the read of a stopped one mounts it.
 */
export async function fenceBefore(fleetDb: RestoreFleetDb): Promise<'open' | 'stopped' | 'closed'> {
  const state = await dbLogin.sidecarState(fleetDb.containerName);
  if (state === null) return 'closed';
  if (state === 'running') return noLayer(await fenceLayers(fleetDb)) && await tcpOpen(fleetDb) ? 'open' : 'closed';
  // grep answers 1 only for a file it read that holds no such line.
  const script = `grep -q '^default_transaction_read_only' /pgdata/postgresql.auto.conf; [ $? -eq 1 ] || exit 3; grep -q '${WRITE_FENCE_MARK}$' /pgdata/pg_hba.conf; [ $? -eq 1 ] || exit 3; echo no-fence`;
  const read = await readDocker(['run', '--rm', '--network', 'none', '-v', `${fleetDb.volume}:/pgdata:ro`, '--entrypoint', 'sh', 'postgres:16-alpine', '-c', script]);
  return read.ok && read.stdout.trim() === 'no-fence' ? 'stopped' : 'closed';
}

/**
 * Removes the fence's lines from <dir>/pg_hba.conf only when every one names owner; prints "held-hba <owner>" and
 * changes nothing when a line names another lane or none. Run as root.
 */
function liftHbaScript(dir: string, owner: string): string {
  return `(f=${dir}/pg_hba.conf; [ -e "$f" ] || exit 0; grep -q '${WRITE_FENCE_MARK}$' "$f"; r=$?; [ $r -eq 1 ] && exit 0; [ $r -eq 0 ] || exit $r; if grep -v '${FENCE_OWNER_TAG}${ownerPattern(owner)} ${WRITE_FENCE_MARK}$' "$f" | grep -q '${WRITE_FENCE_MARK}$'; then echo "held-hba $(grep -o 'smdb-fence-owner=[a-z]*:[0-9]*' "$f" | head -n 1 | cut -d= -f2)"; exit 0; fi; sed -i '/${WRITE_FENCE_MARK}$/d' "$f" && chown postgres:postgres "$f" && chmod 600 "$f" && echo stripped-hba)`;
}

/** What a lift's scripts printed about a layer they left on. */
function heldFrom(stdout: string, held: FenceHeld): void {
  for (const m of stdout.matchAll(/held-(ro|hba) ?([^\s]*)/g)) {
    if (m[1] === 'ro') held.readOnly = true; else held.hba = true;
    held.holder = held.holder ?? parseFenceOwner(m[2]);
  }
}

const psqlArgs = (db: RestoreFleetDb, first: string, ...more: string[]) => [...dbLogin.clusterPsql(db.containerName, first).args, ...more.flatMap(c => ['-c', c])];
const READ_WRITE_SQL = 'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE';
const RELOAD_SQL = 'SELECT pg_reload_conf()';

/**
 * Lift the write fence, only the layers named and only those that name owner: a layer another lane, or no lane, owns
 * stays on and is reported in held ('held' when nothing else went wrong). The pg_hba lines go first, so a lift that
 * stops after them leaves the read-only default alone and not a lockout; the read-only reset goes before its owner
 * file, so a half lift leaves an owner file over an unfenced database (the reprobe removes it), never a layer with no
 * owner. ALTER SYSTEM persists in the volume's auto.conf and the lines in its pg_hba.conf, so when the live lift fails
 * both files are stripped instead: a running database then keeps what it loaded until it restarts, which is why
 * 'stripped' is not 'lifted'.
 */
export async function liftOwnedFence(fleetDb: RestoreFleetDb, owner: string, layers: FenceLayers = BOTH_LAYERS, held: FenceHeld = noneHeld()): Promise<FenceLift> {
  // The maintenance db, not the target db: the fence is cluster-level, and
  // the lift must work while the target db is dropped mid-restore.
  const hba = layers.hba ? await execDocker(['exec', '-u', 'root', fleetDb.containerName, 'sh', '-c', liftHbaScript(FENCE_PGDATA, owner)]) : null;
  if (hba?.ok) heldFrom(hba.stdout, held);
  const reload = await execDocker(psqlArgs(fleetDb, RELOAD_SQL));
  let reset: DockerAnswer = reload;
  if (layers.readOnly) {
    const read = await readDocker(psqlArgs(fleetDb, `SELECT current_setting('default_transaction_read_only') || '|' || ${FENCE_OWNER_FILE_SQL}`));
    const m = read.ok ? /^(on|off)\|([^|\n]*)$/.exec(read.stdout.trim()) : null;
    if (!m) {
      reset = { ok: false, stdout: '', stderr: read.ok ? `the read-only layer and its owner read back as ${read.stdout.trim().slice(0, 100) || 'nothing'}` : read.stderr };
    } else if (ownerMatches(m[2], owner)) {
      reset = await execDocker(psqlArgs(fleetDb, READ_WRITE_SQL, 'ALTER SYSTEM RESET default_transaction_read_only', RELOAD_SQL));
      if (reset.ok) await dropOwnerFile(fleetDb, m[2]);
    } else {
      reset = { ok: true, stdout: '', stderr: '' };
      if (m[1] === 'on') { held.readOnly = true; held.holder = held.holder ?? parseFenceOwner(m[2]); }
    }
  }
  const settled = (): FenceLift => held.readOnly || held.hba ? 'held' : 'lifted';
  // The reset's own reload also applies the stripped pg_hba file.
  const live = reset.ok;
  const reloaded = reload.ok || reset.ok;
  if (hba?.ok !== false && live) return settled();
  // The lines are out of the file and only the reload failed, which a restart also does.
  if (hba?.ok === true && !layers.readOnly) return held.hba ? 'held' : 'stripped';
  const strip = await stripVolumeFence(fleetDb, owner, layers);
  if (strip === 'gone' || strip === 'unknown') return strip;
  if (!strip.ok) {
    held.detail = lastLine(strip.stderr);
    return hba?.ok === false ? 'locked' : hba && !reloaded ? 'unreloaded' : 'failed';
  }
  heldFrom(strip.stdout, held);
  held.fromFiles = strip.stdout.includes('stripped-');
  // Nothing of this lane's was in the files: the layers left are another lane's.
  if ((held.readOnly || held.hba) && !strip.stdout.includes('stripped-') && !live) return 'held';
  // The database answered, so a reload applies the stripped pg_hba file live.
  if (live && (await execDocker(psqlArgs(fleetDb, RELOAD_SQL))).ok) return settled();
  return 'stripped';
}

/**
 * Strips the layers named that name owner from the volume's files, with no container: prints stripped-ro/-hba for
 * what it removed and held-ro/-hba for another owner's layer it left. 'gone' or 'unknown' when the volume is not
 * known to exist (the strip's docker run would mint an absent volume).
 */
async function stripVolumeFence(fleetDb: RestoreFleetDb, owner: string, layers: FenceLayers): Promise<DockerAnswer | 'gone' | 'unknown'> {
  const volState = await (await import('./fleetReplica')).dockerVolumeState(fleetDb.volume);
  if (volState !== 'exists') return volState === 'absent' ? 'gone' : 'unknown';
  const file = `/pgdata/${FENCE_OWNER_FILE}`;
  const script = [
    ...(layers.readOnly ? [`if grep -qx '${ownerPattern(owner)}' ${file} 2>/dev/null; then sed -i '/^default_transaction_read_only/d' /pgdata/postgresql.auto.conf && rm -f ${file} && echo stripped-ro; elif grep -q '^default_transaction_read_only' /pgdata/postgresql.auto.conf 2>/dev/null; then echo "held-ro $(cat ${file} 2>/dev/null)"; fi`] : []),
    ...(layers.hba ? [liftHbaScript('/pgdata', owner)] : []),
  ].join(' && ');
  return execDocker(['run', '--rm', '-v', `${fleetDb.volume}:/pgdata`, '--entrypoint', 'sh', 'postgres:16-alpine', '-c', script]);
}

/**
 * The start fence of a database that runs from another volume than the recorded one: stripped from the recorded
 * volume, since no lift through the container reaches it. The clause says what became of it; removed is false when
 * the fence may still stand there.
 */
export async function stripStartFenceFromVolume(fleetDb: RestoreFleetDb, owner: string): Promise<{ removed: boolean; text: string }> {
  const strip = await stripVolumeFence(fleetDb, owner, BOTH_LAYERS);
  if (strip === 'gone') return { removed: true, text: `the volume ${fleetDb.volume} is gone, so no write fence remains in it` };
  if (strip === 'unknown') return { removed: false, text: `the write fence could not be removed from the volume ${fleetDb.volume}: docker did not answer whether it exists` };
  if (!strip.ok) return { removed: false, text: `the write fence could not be removed from the volume ${fleetDb.volume} (${lastLine(strip.stderr)})` };
  return { removed: true, text: `the write fence written into the volume ${fleetDb.volume} was removed from it again` };
}

const noneHeld = (): FenceHeld => ({ readOnly: false, hba: false, holder: null });

// Owner files whose read-only layer was lifted but whose removal failed, by container: the reprobe removes them.
const staleOwnerFiles: Map<string, { db: RestoreFleetDb; owner: string }> = new Map();

/** Removes the owner file while it still names owner; one that stays is left for the reprobe. */
async function dropOwnerFile(db: RestoreFleetDb, owner: string): Promise<boolean> {
  const drop = await execDocker(['exec', '-u', 'root', db.containerName, 'sh', '-c', dropOwnerFileScript(owner)]);
  if (drop.ok) staleOwnerFiles.delete(db.containerName);
  else staleOwnerFiles.set(db.containerName, { db, owner });
  return drop.ok;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a lane does about a layer this owner holds. */
function holderRemedy(owner: string | null): string {
  const lane = fenceOwnerLane(owner);
  if (!lane) return `if nothing should hold it, ${HAND_LIFT}`;
  if (lane === 'migrate') return `no open migration holds it, so a restore of a dump into this database lifts it (a restore takes over every write fence line), or remove the lines ending in ${WRITE_FENCE_MARK} from pg_hba.conf by hand, then run SELECT pg_reload_conf(); ${NEEDS_RUNNING}`;
  if (lane === 'reseed' || lane === 'decommission') return destroyLaneWayOut(lane);
  return 'running that lane again lifts it';
}

/** The layers a lift left on for their owner, as a clause: what the database is, whose they are, and who lifts them. */
export function heldText(held: FenceHeld, lane: string): string {
  const both = held.readOnly && held.hba;
  const what = both ? 'both layers' : held.readOnly ? 'the read-only layer' : 'the pg_hba lines';
  return `${fencedState(held, 'the database')}: ${what} of the write fence ${both || held.hba && !held.readOnly ? 'belong' : 'belongs'} to ${fenceOwnerText(held.holder)}, so ${lane} left ${both || !held.readOnly ? 'them' : 'it'} on; ${holderRemedy(held.holder)}`;
}

/** What a database is under the fence layers found on it. */
function fencedState(layers: FenceLayers, subject: string): string {
  return layers.hba
    ? `${subject} refuses every connection but the manager's${layers.readOnly ? ' and is READ-ONLY' : ''}, so the bot cannot reach it`
    : `${subject} is READ-ONLY`;
}

/** The stuck-fence warning for a lift that did not land. */
function stuckLiftText(result: FenceLift, lane: string, volume: string, failedRemedy: string): string {
  return result === 'stripped'
    ? `The database is READ-ONLY, and may still refuse the bot's connections, until it restarts (${lane} write fence could not be lifted live); start or restart the bot to clear it`
    : result === 'unknown'
    ? `This manager can't confirm whether the database is still READ-ONLY or refusing the bot's connections (${lane} write fence could not be lifted live, and docker did not answer whether the volume ${volume} exists); ${failedRemedy}`
    : result === 'locked'
    ? `The database refuses every connection but the manager's, so the bot cannot reach it (the pg_hba lines of ${lane} write fence could not be removed, and a restart keeps them); ${failedRemedy}`
    : result === 'unreloaded'
    ? `The database is READ-ONLY (${lane} write fence could not be lifted or stripped), and it may still refuse the bot's connections until it reloads or restarts (the fence's pg_hba lines are out of pg_hba.conf, but the reload failed); ${failedRemedy}`
    : `The database is READ-ONLY (${lane} write fence could not be lifted or stripped); ${failedRemedy}`;
}

/** Records the restart that ends a stripped fence, whose pg_hba lines can still be loaded in a database that is not read-only any more; `lifted` drops it. */
function oweRestart(botId: string, containerName: string, lifted = false): void {
  const instance = containerManager.getBot(botId);
  const owner = (['fleetDb', 'fleetDbReplica'] as const).find(key => instance?.[key]?.containerName === containerName);
  if (!owner) return;
  try {
    if (lifted) containerManager.dropRestartOwed(botId, owner, READ_ONLY_REASON);
    else containerManager.markRestartOwed(botId, owner, READ_ONLY_REASON);
  } catch (err) {
    console.warn(`[Database] ${containerName}: ${lifted ? 'its write fence is lifted, but that it needs no restart' : 'the restart that ends its write fence'} could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Lift and keep the per-bot stuck-fence warning truthful. A restart only
 * clears a STRIPPED fence; a 'failed', 'unreloaded' or 'locked' one survives in the volume's
 * files and would be re-applied by the restart, so its remedy is a retried lift instead. */
async function liftAndTrack(botId: string, fleetDb: RestoreFleetDb, owner: string, lane = 'a restore', failedRemedy = 'running the restore again retries the lift', layers: FenceLayers = BOTH_LAYERS, held: FenceHeld = noneHeld()): Promise<FenceLift> {
  const result = await liftOwnedFence(fleetDb, owner, layers, held);
  if (result === 'lifted' || result === 'gone') {
    if (result === 'lifted') oweRestart(botId, fleetDb.containerName, true);
    clearStuck(botId, fleetDb.containerName);
    return result;
  }
  if (result === 'held') {
    setStuck(botId, fleetDb, capitalized(heldText(held, lane)), 'read');
    return result;
  }
  const heldNote = held.readOnly || held.hba ? `; and ${heldText(held, lane)}` : '';
  if (result === 'stripped') oweRestart(botId, fleetDb.containerName);
  setStuck(botId, fleetDb, stuckLiftText(result, lane, fleetDb.volume, failedRemedy) + heldNote, result === 'unknown' ? 'may-have-left' : 'left');
  return result;
}

const fenceSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// Refusals that prove the fence's catch-all reject line is not loaded: pg_hba matched no line, or one that admits.
const UNFENCED_REFUSAL = /FATAL:\s+.*(authentication failed|does not exist|no pg_hba\.conf entry|not permitted to log in|permission denied for database)|fe_sendauth: no password supplied/;

/**
 * One TCP login from inside the container: 'open' when it logs in, 'refused' by the fence's pg_hba reject line,
 * 'denied' when refused for another definite reason (so that line is not loaded), else 'unknown'.
 */
async function tcpProbe(db: RestoreFleetDb): Promise<'open' | 'refused' | 'denied' | 'unknown'> {
  const probe = await readDocker(['exec', db.containerName, 'psql', '-X', '-h', '127.0.0.1', '-U', MANAGER_DB_ROLE, '-d', 'postgres', '-w', '-tAc', 'SELECT 1']);
  if (probe.ok) return 'open';
  if (probe.stderr.includes('pg_hba.conf rejects connection')) return 'refused';
  return UNFENCED_REFUSAL.test(probe.stderr) ? 'denied' : 'unknown';
}

/**
 * Whether a TCP login from inside the container is open: true when one logs in or is refused for a reason other than
 * the fence's pg_hba line. A probe that answers neither way (a timeout, docker, too many clients) is tried again until
 * deadlineMs, then counts as not open.
 */
export async function tcpOpen(db: RestoreFleetDb, deadlineMs = fenceTiming.startProbeDeadlineMs): Promise<boolean> {
  const until = Date.now() + deadlineMs;
  for (;;) {
    const probe = await tcpProbe(db);
    if (probe !== 'unknown') return probe !== 'refused';
    if (Date.now() >= until) return false;
    await fenceSleep(fenceTiming.probeGapMs);
  }
}

/** Polls a TCP login from inside the container until the reloaded pg_hba refuses it; false when it never does by the deadline. */
async function rejectInForce(db: RestoreFleetDb): Promise<boolean> {
  const until = Date.now() + fenceTiming.probeDeadlineMs;
  for (;;) {
    if (await tcpProbe(db) === 'refused') return true;
    if (Date.now() >= until) return false;
    await fenceSleep(fenceTiming.probeGapMs);
  }
}

/**
 * Ends every client session and every walsender but the machine logins' physical ones; with admitted, every TCP session
 * from an address not in it, and with keepRole, leaves that role's client sessions open. The reason when one did not
 * end, else null.
 */
async function sweepSessions(db: RestoreFleetDb, admitted?: string[], keepRole?: string): Promise<string | null> {
  const where = admitted
    ? `pid <> pg_backend_pid() AND client_addr IS NOT NULL AND backend_type IN ('client backend', 'walsender') AND host(client_addr) NOT IN (${admitted.map(a => `'${a}'`).join(', ')})${keepRole ? ` AND (backend_type = 'walsender' OR usename IS DISTINCT FROM '${keepRole.replace(/'/g, "''")}')` : ''}`
    : `pid <> pg_backend_pid() AND (backend_type = 'client backend' OR (backend_type = 'walsender' AND NOT (datname IS NULL AND EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = usesysid AND m.roleid = pg_catalog.to_regrole('${COPY_GROUP}')))))`;
  const sweep = await execDocker(psqlArgs(db, `SELECT pid, pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE ${where}`));
  if (!sweep.ok) return `the open sessions could not be ended (${lastLine(sweep.stderr)})`;
  const kept = sweep.stdout.split('\n').map(l => l.trim().split('|')).filter(([pid, ended]) => /^\d+$/.test(pid) && ended !== 't').map(([pid]) => pid);
  if (kept.length === 0) return null;
  // A session that ended between the listing and its terminate also answers false.
  const left = await readDocker(psqlArgs(db, `SELECT count(*) FROM pg_stat_activity WHERE pid IN (${kept.join(', ')})`));
  if (left.ok && left.stdout.trim() === '0') return null;
  return `${kept.length} open session(s) did not end within 5 s of being terminated${left.ok ? '' : ' and whether they ended since could not be read'}`;
}

/**
 * The write fence every lane that dumps before a destroy uses: the
 * read-only default, then pg_hba lines that refuse every TCP connection but the managed role's replication, then
 * every other session ended, and once more after authentication_timeout (a login accepted before the reload can
 * finish under the old rules). A session that sets READ WRITE itself passes the default; it cannot pass the lines.
 * Each layer the fence sets names owner (the owner file before the read-only default, the line comments); a layer
 * already on is taken over only as takeOver allows, and one it does not take stays as it is, its owner's to lift.
 * changed: false when it refused before it changed the database; the caller says what it changed before the fence.
 * owned: the layers this fence named its own.
 */
export async function applyWriteFence(fleetDb: RestoreFleetDb, owner: string, takeOver: FenceTakeOver): Promise<DockerAnswer & { changed: boolean; owned: FenceLayers }> {
  const owned: FenceLayers = { ...NO_LAYERS };
  const refusedBefore = (reason: string) => ({ ok: false, stdout: '', stderr: reason, changed: false, owned });
  const refused = (reason: string) => ({ ok: false, stdout: '', stderr: reason, changed: true, owned });
  const read = await readDocker(psqlArgs(fleetDb,
    `SELECT current_setting('hba_file') || '|' || current_setting('ssl') || '|' || (SELECT setting FROM pg_settings WHERE name = 'authentication_timeout') || '|' || (SELECT count(*) FROM pg_subscription WHERE subenabled) || '|' || current_setting('default_transaction_read_only') || '|' || ${FENCE_OWNER_FILE_SQL} || '|' || (${FENCE_HBA_COUNT_SQL}) || '|' || (${FENCE_HBA_OWNER_SQL})`));
  if (!read.ok) return refusedBefore(`the database's settings could not be read before the fence (${lastLine(read.stderr)})`);
  const fields = read.stdout.trim().split('|');
  const [hbaFile, ssl, authTimeout, subscriptions, readOnlyNow, fileOwner, hbaCount, hbaOwners] = fields;
  if (fields.length !== 8 || !/^\d+$/.test(authTimeout ?? '') || !/^\d+$/.test(subscriptions ?? '') || !/^(on|off)$/.test(ssl ?? '')
    || !/^(on|off)$/.test(readOnlyNow ?? '') || !/^\d+$/.test(hbaCount ?? '')) {
    return refusedBefore(`the database's settings read back in an unknown form (${read.stdout.trim().slice(0, 200) || 'empty'})`);
  }
  if (hbaFile !== FENCE_HBA_FILE) return refusedBefore(`the database reads its pg_hba from ${hbaFile || 'an unnamed file'}, not ${FENCE_HBA_FILE}, so the fence could not refuse outside connections`);
  if (Number(subscriptions) > 0) return refusedBefore(`the database has ${subscriptions} enabled subscription(s), whose workers write past the fence; disable them (ALTER SUBSCRIPTION ... DISABLE) and retry`);
  const mayTake = (found: string | null): boolean => takeOver === 'any'
    || (found !== null && (found === owner || fenceOwnerLane(found) === fenceOwnerLane(owner)));
  const setReadOnly = readOnlyNow === 'off' || mayTake(parseFenceOwner(fileOwner));
  const setHba = hbaCount === '0' || mayTake(parseFenceOwner(hbaOwners));
  if (setReadOnly) {
    // Before the setting: a read-only layer is never on with this lane's work under it and no owner named.
    owned.readOnly = true;
    const file = await execDocker(['exec', '-u', 'root', fleetDb.containerName, 'sh', '-c', fenceOwnerFileScript(owner)]);
    if (!file.ok) return refused(`the fence's owner file could not be written (${lastLine(file.stderr)})`);
    // ON_ERROR_STOP so a failed ALTER SYSTEM cannot read as a fence.
    const readOnly = await execDocker(psqlArgs(fleetDb, READ_WRITE_SQL, 'ALTER SYSTEM SET default_transaction_read_only = on', RELOAD_SQL));
    if (!readOnly.ok) return { ...readOnly, changed: true, owned };
  }
  if (setHba) {
    owned.hba = true;
    const hba = await execDocker(['exec', '-u', 'root', fleetDb.containerName, 'sh', '-c', fenceHbaScript(ssl === 'on', owner)]);
    if (!hba.ok) return refused(`pg_hba.conf could not be rewritten (${lastLine(hba.stderr)})`);
  }
  const reload = await execDocker(psqlArgs(fleetDb, RELOAD_SQL));
  if (!reload.ok) return refused(`the rewritten pg_hba.conf could not be reloaded (${lastLine(reload.stderr)})`);
  if (!await rejectInForce(fleetDb)) return refused(`the database still did not refuse a TCP connection ${fenceTiming.probeDeadlineMs / 1000} s after the reload of its rewritten pg_hba.conf`);
  const first = await sweepSessions(fleetDb);
  if (first) return refused(first);
  await fenceSleep(Number(authTimeout) * 1000);
  const second = await sweepSessions(fleetDb);
  if (second) return refused(second);
  return { ok: true, stdout: '', stderr: '', changed: true, owned };
}

/**
 * A migration's pg_hba lines, naming owner, first: an admit line for each address of the bot's app container, then
 * a reject for every other replication and TCP client. Prints "held-hba <owner>" and changes nothing when a marked
 * line of another owner or of none stands; drops only this owner's older lines. Run as root.
 */
export function migrateFenceHbaScript(owner: string, admit: string[], file = FENCE_HBA_FILE): string {
  const tail = `${FENCE_OWNER_TAG}${owner} ${WRITE_FENCE_MARK}`;
  const lines = [
    ...admit.map(a => `host all all ${a}/${a.includes(':') ? 128 : 32} scram-sha-256 ${tail}`),
    `host replication all all reject ${tail}`,
    `host all all all reject ${tail}`,
  ].map(l => `'${l}'`).join(' ');
  return `f=${file}; if grep '${WRITE_FENCE_MARK}$' "$f" | grep -qv '${tail}$'; then echo "held-hba $(grep '${WRITE_FENCE_MARK}$' "$f" | grep -v '${tail}$' | grep -o 'smdb-fence-owner=[a-z]*:[0-9]*' | head -n 1 | cut -d= -f2)"; exit 0; fi; { printf '%s\\n' ${lines} && { grep -v '${tail}$' "$f" || [ $? -eq 1 ]; }; } > "$f.fence" && chown postgres:postgres "$f.fence" && chmod 600 "$f.fence" && mv -f "$f.fence" "$f" && echo fenced`;
}

/** Removes this owner's lines from <dir>/pg_hba.conf and nothing else; a file with none is left as it is. Run as root. */
export function liftMigrateFenceScript(owner: string, dir = FENCE_PGDATA): string {
  const tail = `${FENCE_OWNER_TAG}${owner} ${WRITE_FENCE_MARK}`;
  return `(f=${dir}/pg_hba.conf; [ -e "$f" ] || exit 0; grep -q '${tail}$' "$f"; r=$?; [ $r -eq 1 ] && exit 0; [ $r -eq 0 ] || exit $r; sed -i '/${tail}$/d' "$f" && chown postgres:postgres "$f" && chmod 600 "$f" && echo stripped-hba)`;
}

/**
 * D96: closes the bot's own managed database to every client but the bot's app container (by its addresses) and the
 * manager (over the local socket), then ends every other TCP session: every walsender, and every client session but
 * those of the bot's own role; unless refresh, it ends them again after authentication_timeout (a login accepted
 * before the reload can finish under the old rules). Null once the lines stand; else why they could not be set.
 */
export async function fenceMigrateSource(instance: InstanceConfig, owner: string, opts: { refresh?: boolean } = {}): Promise<string | null> {
  const db = instance.fleetDb;
  if (!db) return 'the bot has no managed database on record';
  const found = await containerManager.appContainerAddresses(instance.id);
  if (!found.ok) return `docker did not say which addresses the bot's container has (${found.error})`;
  if (found.addresses.length === 0) return "docker reports no address for the bot's container";
  const read = await readDocker(psqlArgs(db, "SELECT current_setting('hba_file') || '|' || (SELECT setting FROM pg_settings WHERE name = 'authentication_timeout') || '|' || (SELECT count(*) FROM pg_subscription WHERE subenabled)"));
  if (!read.ok) return `the database's settings could not be read (${lastLine(read.stderr)})`;
  const fields = read.stdout.trim().split('|');
  if (fields.length !== 3 || !/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[2])) return `the database's settings read back in an unknown form (${read.stdout.trim().slice(0, 200) || 'empty'})`;
  const [hbaFile, authTimeout, subscriptions] = fields;
  if (hbaFile !== FENCE_HBA_FILE) return `the database reads its pg_hba from ${hbaFile || 'an unnamed file'}, not ${FENCE_HBA_FILE}`;
  if (Number(subscriptions) > 0) return `the database has ${subscriptions} enabled subscription(s), whose workers write past the fence; disable them (ALTER SUBSCRIPTION ... DISABLE) and retry`;
  const write = await execDocker(['exec', '-u', 'root', db.containerName, 'sh', '-c', migrateFenceHbaScript(owner, found.addresses)]);
  if (!write.ok) return `pg_hba.conf could not be rewritten (${lastLine(write.stderr)})`;
  const held = /held-hba ?(\S*)/.exec(write.stdout);
  if (held) return `a write fence of ${fenceOwnerText(parseFenceOwner(held[1]))} stands in its pg_hba.conf`;
  if (!write.stdout.includes('fenced')) return `pg_hba.conf could not be rewritten (${lastLine(write.stdout || write.stderr)})`;
  const reload = await execDocker(psqlArgs(db, RELOAD_SQL));
  if (!reload.ok) return `the rewritten pg_hba.conf could not be reloaded (${lastLine(reload.stderr)})`;
  if (!await rejectInForce(db)) return `the database still did not refuse a TCP connection ${fenceTiming.probeDeadlineMs / 1000} s after the reload of its rewritten pg_hba.conf`;
  const first = await sweepSessions(db, found.addresses, db.user);
  if (first) return first;
  if (opts.refresh) return null;
  await fenceSleep(Number(authTimeout) * 1000);
  return sweepSessions(db, found.addresses, db.user);
}

/**
 * F10, F11, G21 and O43: removes this owner's lines and reloads. stripped: this lift removed lines, but no reload
 * reached the server; unconfirmed: the file held none and no reload reached the server, which may still apply lines an
 * earlier lift removed; locked: neither the container's file nor the volume's could be changed (detail says why).
 */
export async function liftMigrateFence(fleetDb: RestoreFleetDb, owner: string): Promise<{ result: 'lifted' | 'stripped' | 'unconfirmed' | 'gone' | 'unknown' | 'locked'; detail?: string }> {
  const live = await execDocker(['exec', '-u', 'root', fleetDb.containerName, 'sh', '-c', liftMigrateFenceScript(owner)]);
  if (live.ok) {
    const reload = await execDocker(psqlArgs(fleetDb, RELOAD_SQL));
    return { result: reload.ok ? 'lifted' : live.stdout.includes('stripped-hba') ? 'stripped' : 'unconfirmed' };
  }
  // The strip's docker run would mint an absent volume.
  const volState = await (await import('./fleetReplica')).dockerVolumeState(fleetDb.volume);
  if (volState !== 'exists') return { result: volState === 'absent' ? 'gone' : 'unknown' };
  const strip = await execDocker(['run', '--rm', '-v', `${fleetDb.volume}:/pgdata`, '--entrypoint', 'sh', 'postgres:16-alpine', '-c', liftMigrateFenceScript(owner, '/pgdata')]);
  return strip.ok ? { result: strip.stdout.includes('stripped-hba') ? 'stripped' : 'unconfirmed' } : { result: 'locked', detail: lastLine(strip.stderr) };
}

function liftNote(result: FenceLift, volume: string, remedy = 'running a restore again retries the lift', held: FenceHeld = noneHeld(), lane = 'this lane'): string {
  const heldNote = held.readOnly || held.hba ? `; ${heldText(held, lane)}` : '';
  return result === 'lifted' ? ''
    : result === 'held' ? heldNote
    : result === 'gone' ? `; the database volume ${volume} is gone, so no write fence remains on it`
    : `${result === 'unknown' ? `; the write fence could not be lifted live, and docker did not answer whether the database volume ${volume} exists, so this manager can't confirm whether the database is still READ-ONLY or refusing the bot's connections (${remedy})`
    : result === 'stripped' ? '; the write fence could not be lifted live, so the database is READ-ONLY, and may still refuse the bot\'s connections, until its container restarts'
    : result === 'locked' ? `; the pg_hba lines of the write fence could not be removed, so the database refuses every connection but the manager's and the bot cannot reach it, through a restart too (${remedy})`
    : result === 'unreloaded' ? `; the write fence could not be lifted, so the database stays READ-ONLY, and it may still refuse the bot's connections until it reloads or restarts (${remedy})`
    : `; the write fence could not be lifted, so the database stays READ-ONLY (${remedy})`}${heldNote}`;
}

/**
 * True only when the server on the recorded volume answers that it holds no database of the recorded name and no other
 * one; a text when it lacks the name but the volume is still not proven empty. False sends the lane to its dump, also
 * when the answer does not read.
 */
async function databaseMissing(fleetDb: RestoreFleetDb): Promise<boolean | string> {
  const name = `'${fleetDb.db.replace(/'/g, "''")}'`;
  const read = await readDocker(dbLogin.clusterPsql(fleetDb.containerName,
    `SELECT 'databases|' || (SELECT count(*) FROM pg_catalog.pg_database WHERE datname = ${name}) || '|' || coalesce((SELECT string_agg(datname::text, ', ' ORDER BY datname) FROM pg_catalog.pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1')), '')`).args);
  const m = read.ok ? /^databases\|0\|([^\n]*)$/.exec(read.stdout.trim()) : null;
  if (!m) return false;
  if (m[1]) {
    return `the server holds no database named ${fleetDb.db}, but it holds ${m[1]}, which a dump of ${fleetDb.db} would leave out, so no dump was taken. In psql as dbm_admin in the database container (docker exec -it ${fleetDb.containerName} psql -U dbm_admin -d postgres), run SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE, then rename the one that holds the bot's data to ${fleetDb.db}, or drop what is not needed, then decommission again`;
  }
  if (containerManager.dataMountStop(dockerClient.containerMounts(fleetDb.containerName, FENCE_PGDATA), fleetDb.volume)) {
    return `the server holds no database named ${fleetDb.db}, but docker did not show that it runs on the volume ${fleetDb.volume}, so the manager can't confirm that this volume holds none, and no dump was taken`;
  }
  return true;
}

/**
 * The safety dump a lane that destroys the database takes first (the B7-O19 order): the write fence, then the dump
 * under it, so the dump holds every write the destroy removes. A failed fence or dump lifts the fence and refuses.
 * The caller has stopped the writers it can see and brought the database up alone. The fence takes over any layer
 * (the lane destroys the data), named owner, which the caller passes to liftLaneFence. started: what the lane's
 * startFleetDbSidecar answered for its fence. 'held': the database runs under this owner's fence, so a failed fence or
 * dump leaves it on and its clause says so. 'files': the layers stand in the volume of a database that did not load
 * them, so a fence refused before it changed anything lifts them too. ('volume' comes only with a failed start.)
 * missingOk: a server that answers under the fence that it holds no database of that name and none of another needs no
 * dump, and `missing` is answered with the fence left on; `noDump` marks a refusal from that answer, before any dump.
 * keepFence: the database did not run open before this lane, so nothing here lifts a layer.
 */
export async function fencedSafetyDump(instance: InstanceConfig, prefix: string, lane: string, remedy: string, owner: string, started: 'held' | 'files' | 'volume' | undefined, opts: { missingOk: true; keepFence: boolean }): Promise<{ success: true; file: string } | { success: true; missing: true } | { success: false; error: string; noDump?: true }>;
export async function fencedSafetyDump(instance: InstanceConfig, prefix: string, lane: string, remedy: string, owner: string, started?: 'held' | 'files' | 'volume'): Promise<{ success: true; file: string } | { success: false; error: string }>;
export async function fencedSafetyDump(instance: InstanceConfig, prefix: string, lane: string, remedy: string, owner: string, started?: 'held' | 'files' | 'volume', opts?: { missingOk: true; keepFence: boolean }): Promise<{ success: true; file: string } | { success: true; missing: true } | { success: false; error: string; noDump?: true }> {
  const fleetDb = instance.fleetDb;
  if (!fleetDb) return { success: false, error: 'No fleet database record' };
  const fence = await applyWriteFence(fleetDb, owner, 'any');
  const kept = started === 'held';
  const keep = () => keptLaneFence(instance.id, fleetDb, lane, remedy);
  if (kept && (!fence.ok || !fence.changed)) return { success: false, error: `the write fence could not be applied (${lastLine(fence.stderr)}), so no dump was taken${keep()}` };
  if (!fence.changed && started !== 'files') return { success: false, error: `the write fence could not be applied (${lastLine(fence.stderr)}), so no dump was taken` };
  if (!fence.ok && opts?.keepFence) {
    return { success: false, error: `the write fence could not be applied (${lastLine(fence.stderr)}), so no dump was taken${keptUnprovenFence(instance.id, fleetDb, lane, remedy, 'was not applied whole')}` };
  }
  if (!fence.ok) {
    const held = noneHeld();
    const lifted = await liftAndTrack(instance.id, fleetDb, owner, lane, remedy, BOTH_LAYERS, held);
    return { success: false, error: `the write fence could not be applied (${lastLine(fence.stderr)}), so no dump was taken${liftNote(lifted, fleetDb.volume, remedy, held, lane)}` };
  }
  const missing = opts?.missingOk ? await databaseMissing(fleetDb) : false;
  if (missing === true) return { success: true, missing: true };
  const dump: Awaited<ReturnType<typeof runFleetDump>> = missing === false ? await runFleetDump(instance, prefix) : { success: false, error: missing };
  if (dump.success && dump.file) return { success: true, file: dump.file };
  const noDump = missing === false ? {} : { noDump: true as const };
  if (kept || opts?.keepFence) return { success: false, error: `${dump.error || 'unknown reason'}${keep()}`, ...noDump };
  const held = noneHeld();
  const lifted = await liftAndTrack(instance.id, fleetDb, owner, lane, remedy, BOTH_LAYERS, held);
  return { success: false, error: `${dump.error || 'unknown reason'}${liftNote(lifted, fleetDb.volume, remedy, held, lane)}`, ...noDump };
}

/** Lift a lane's fence, the layers that name owner, from a database its destroy left standing; the text names a fence left on. */
export async function liftLaneFence(botId: string, fleetDb: RestoreFleetDb, owner: string, lane: string, remedy: string): Promise<string> {
  const held = noneHeld();
  return liftNote(await liftAndTrack(botId, fleetDb, owner, lane, remedy, BOTH_LAYERS, held), fleetDb.volume, remedy, held, lane);
}

/** Which layers of the write fence the database holds now and whose they are; null when it cannot be asked. */
export async function fenceLayers(target: RestoreFleetDb): Promise<FenceState | null> {
  const probe = await readDocker(['exec', target.containerName, 'psql', '-X', '-U', MANAGER_DB_ROLE, '-d', 'postgres', '-tA', '-c',
    `SELECT current_setting('default_transaction_read_only') || '|' || (${FENCE_HBA_COUNT_SQL}) || '|' || ${FENCE_OWNER_FILE_SQL} || '|' || (${FENCE_HBA_OWNER_SQL})`]);
  const m = probe.ok ? /^(on|off)\|(\d+)\|([^|\n]*)\|([^|\n]*)$/.exec(probe.stdout.trim()) : null;
  if (!m) return null;
  const readOnly = m[1] === 'on';
  const hba = Number(m[2]) > 0;
  return { readOnly, hba, readOnlyOwner: readOnly ? parseFenceOwner(m[3]) : null, hbaOwner: hba ? parseFenceOwner(m[4]) : null, ownerFile: m[3] };
}

const anyLayer = (layers: FenceState | null): layers is FenceState => layers !== null && (layers.readOnly || layers.hba);
const noLayer = (layers: FenceLayers | null): boolean => layers !== null && !layers.readOnly && !layers.hba;

/** Who owns the layers on: one owner, or each layer's when they differ. */
function ownersText(layers: FenceState): string {
  if (layers.readOnly && layers.hba && layers.readOnlyOwner !== layers.hbaOwner) {
    return `the read-only layer belongs to ${fenceOwnerText(layers.readOnlyOwner)} and the pg_hba lines to ${fenceOwnerText(layers.hbaOwner)}`;
  }
  return `it belongs to ${fenceOwnerText(layers.readOnly ? layers.readOnlyOwner : layers.hbaOwner)}`;
}

/** O41, X25: the pg_hba lines are the bot's own open migration's, which admit the bot. */
function migrationOwnLines(instance: InstanceConfig | null, layers: FenceState): boolean {
  return !layers.readOnly && layers.hba && layers.hbaOwner !== null && layers.hbaOwner === instance?.migrate?.hbaFence;
}

/** The Start warning while the fence's pg_hba lines stand on the instance's database, or when they cannot be read; null when they do not. */
export async function fenceStartWarning(botId: string): Promise<string | null> {
  const instance = containerManager.getBot(botId);
  const db = instance?.fleetDb;
  if (!db) return null;
  const stuck = fenceStuck.get(botId)?.get(db.containerName);
  const layers = await fenceLayers(db);
  if (stuck?.carried) await refreshCarried(botId, instance!, stuck, layers);
  else if (stuck && noLayer(layers) && fenceStuck.get(botId)?.get(db.containerName) === stuck) clearStuck(botId, db.containerName);
  if (!layers) return "The manager can't confirm the database has no write fence on it: its fence settings could not be read, and a fence left on refuses the bot's connections";
  if (!layers.hba) return null;
  if (migrationOwnLines(containerManager.getBot(botId), layers)) return null;
  return `${fencedState(layers, 'The database')}: the pg_hba lines of a write fence (ending in ${WRITE_FENCE_MARK}) are still on it, and a restart keeps them; ${ownersText(layers)}, and ${holderRemedy(layers.hbaOwner)}`;
}

/**
 * Seed the stuck-fence warnings from OBSERVED live state at scheduler start,
 * so a manager restart does not silently forget a database a failed lift left
 * read-only. One probe per fleet-database host, once.
 */
async function seedStuckFences(): Promise<void> {
  for (const instance of containerManager.getAllBots()) {
    // A copy carries no fence of its own (its seed strips the setting), so one
    // reading 'on' is a promote's that was never lifted.
    const copy = instance.fleetDbReplica;
    if (copy?.user && !isStuck(instance.id, copy.containerName) && await isContainerRunning(copy.containerName)) {
      const copyDb = { containerName: copy.containerName, user: copy.user, db: copy.db ?? 'postgres', volume: copy.volume };
      const onCopy = await fenceLayers(copyDb);
      await dropStaleOwner(instance.id, copyDb, onCopy);
      if (anyLayer(onCopy)) setStuck(instance.id, copyDb, await copyFenceText(copyDb, onCopy), 'read');
    }
    const db = instance.fleetDb;
    if (!db || isStuck(instance.id, db.containerName) || containerManager.newDatabaseUnchecked(containerManager.getBot(instance.id))) continue;
    if (!await isContainerRunning(db.containerName)) continue;
    const layers = await fenceLayers(db);
    await dropStaleOwner(instance.id, db, layers);
    if (anyLayer(layers) && !migrationOwnLines(instance, layers)) setStuck(instance.id, db, await mainFenceText(instance, db, layers), 'read');
  }
}

/** The warning for layers read on a copy: whether it is still a standby decides who lifts them. */
async function copyFenceText(copyDb: RestoreFleetDb, layers: FenceState): Promise<string> {
  const recovery = await readDocker(dbLogin.clusterPsql(copyDb.containerName, 'SELECT pg_is_in_recovery()').args);
  const inRecovery = recovery.ok ? recovery.stdout.trim() : '';
  const remedy = inRecovery === 't' ? 're-seeding this copy on its Database screen clears it'
    : inRecovery === 'f' ? `this copy is promoted and the Database screen does not re-seed a promoted copy, so ${HAND_LIFT}`
      : 'whether this copy is still a standby could not be read: re-seeding on its Database screen clears a standby, and a promoted copy is lifted only by hand';
  return `${fencedState(layers, 'The copy')}: a write fence is on (${ownersText(layers)}); ${remedy}`;
}

/** The warning for layers read on the main's database. */
async function mainFenceText(instance: InstanceConfig, db: RestoreFleetDb, layers: FenceState): Promise<string> {
  return `${fencedState(layers, 'The database')} (a write fence was not lifted); ${await seededFenceRemedy(instance, db, layers)}`;
}

/** Whether the fence setting is saved in postgresql.auto.conf, so a restart re-applies it; null when that cannot be read. */
async function fencePersisted(db: RestoreFleetDb): Promise<boolean | null> {
  const read = await readDocker(dbLogin.clusterPsql(db.containerName, "SELECT count(*) FROM pg_file_settings WHERE name = 'default_transaction_read_only'").args);
  const text = read.ok ? read.stdout.trim() : '';
  return /^\d+$/.test(text) ? Number(text) > 0 : null;
}

/** The remedy for a fence found on at start, from the owners its layers name and whether a restart clears it. */
async function seededFenceRemedy(instance: InstanceConfig, db: RestoreFleetDb, layers: FenceState): Promise<string> {
  const owners = [layers.readOnly ? layers.readOnlyOwner : undefined, layers.hba ? layers.hbaOwner : undefined].filter((o): o is string | null => o !== undefined);
  const remedies = Array.from(new Set(owners.map(owner => {
    const lane = fenceOwnerLane(owner);
    // A restore takes over any layer, so it also lifts one no lane owns.
    if (lane === 'restore' || !lane) return restoreRetryRemedy(instance);
    return lane === 'decommission' ? decommissionRemedy(instance) : holderRemedy(owner);
  })));
  const lane = `${ownersText(layers)}, and ${remedies.join('; ')}`;
  if (layers.hba) return `its pg_hba lines are saved in pg_hba.conf, so a restart keeps it on; ${lane}`;
  const persisted = await fencePersisted(db);
  if (persisted === false) return `the setting is not saved in its configuration, so a Start or a Restart of the bot clears it; ${lane}`;
  if (persisted === true) return `the setting is saved in its configuration, so a restart keeps it on; ${lane}`;
  return `whether a restart clears it could not be confirmed (its saved configuration could not be read); ${lane}`;
}

/** A lane may be between writing an owner file and setting its layer on this instance's databases. */
function laneMayBeFencing(botId: string): boolean {
  return busy.has(botId) || containerManager.isBotBusy(botId) !== null;
}

/** An owner file over a database that reads not read-only is stale: it goes, unless a lane may be fencing right now. */
async function dropStaleOwner(botId: string, db: RestoreFleetDb, layers: FenceState | null): Promise<void> {
  if (!layers || layers.readOnly || laneMayBeFencing(botId)) return;
  const owner = parseFenceOwner(layers.ownerFile);
  if (owner) await dropOwnerFile(db, owner);
  else if (!layers.ownerFile) staleOwnerFiles.delete(db.containerName);
}

/**
 * Self-heal the stuck-fence warning: once the operator restarts the container
 * (the stripped auto.conf comes up clean) the live state is writable again and
 * the warning must go. Cheap - runs only while an entry exists.
 */
async function reprobeStuckFences(): Promise<void> {
  for (const [containerName, { db }] of Array.from(staleOwnerFiles.entries())) {
    const instance = containerManager.getAllBots().find(b => b.fleetDb?.containerName === containerName || b.fleetDbReplica?.containerName === containerName);
    if (!instance) { staleOwnerFiles.delete(containerName); continue; }
    if (containerManager.newDatabaseUnchecked(instance)) continue;
    if (!await isContainerRunning(containerName)) continue;
    const layers = await fenceLayers(db);
    // Read-only again: a lane fenced since, and the file is its owner now.
    if (layers?.readOnly) staleOwnerFiles.delete(containerName);
    else await dropStaleOwner(instance.id, db, layers);
  }
  for (const [id, entries] of Array.from(fenceStuck.entries())) {
    const instance = containerManager.getBot(id);
    if (!instance) {
      if (!containerManager.registryFault()) fenceStuck.delete(id);
      continue;
    }
    if (containerManager.newDatabaseUnchecked(instance)) {
      for (const entry of Array.from(entries.values())) {
        if (entry.carried) entry.unread = 'unchecked';
      }
      continue;
    }
    for (const entry of Array.from(entries.values())) {
      const { db } = entry;
      // A database the instance no longer records is gone, and its warning with it.
      if (instance.fleetDb?.containerName !== db.containerName && instance.fleetDbReplica?.containerName !== db.containerName) { clearStuck(id, db.containerName); continue; }
      if (!await isContainerRunning(db.containerName)) { delete entry.unread; continue; }
      const layers = await fenceLayers(db);
      await dropStaleOwner(id, db, layers);
      if (entry.carried) await refreshCarried(id, instance, entry, layers);
      else if (noLayer(layers) && fenceStuck.get(id)?.get(db.containerName) === entry) clearStuck(id, db.containerName);
    }
  }
}

/** A carried warning after a fresh read of its database: replaced by what the read found, cleared when it found none. */
async function refreshCarried(botId: string, instance: InstanceConfig, entry: StuckEntry, layers: FenceState | null): Promise<void> {
  const { db } = entry;
  // A lane may have set or cleared the warning during the reads.
  const current = () => fenceStuck.get(botId)?.get(db.containerName) === entry;
  if (!current()) return;
  if (!layers) { entry.unread = 'failed'; return; }
  delete entry.unread;
  const isCopy = instance.fleetDbReplica?.containerName === db.containerName;
  if (noLayer(layers) || (!isCopy && migrationOwnLines(instance, layers))) { clearStuck(botId, db.containerName); return; }
  const text = isCopy ? await copyFenceText(db, layers) : await mainFenceText(instance, db, layers);
  if (current()) setStuck(botId, db, text, 'read');
}

export type BackupEntry = {
  file: string; size: number; mtime: number; kind: DumpKind; family: BackupFamily; takenAt: number;
  tables: number | null; rows: number | null; dataAt: number | null; test: 'passed' | 'failed' | null;
};

/** The names in an instance's backup folder; none when it does not exist. Throws when it cannot be read. */
function readFolder(botId: string): string[] {
  try {
    return fs.readdirSync(backupDir(botId));
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw new Error(`The backup folder for ${botId} could not be read: ${err?.message || err}`);
  }
}

function readMeta(botId: string, file: string): DumpMeta | null {
  try {
    const checked = validateDumpMeta(JSON.parse(fs.readFileSync(path.join(backupDir(botId), `${file}.json`), 'utf-8')));
    return checked.ok && checked.meta.file === file ? checked.meta : null;
  } catch {
    return null;
  }
}

/**
 * List dump files for an instance, newest first, with what each one's counts file records and its test verdict.
 */
export function listFleetBackups(botId: string): BackupEntry[] {
  const names = readFolder(botId);
  const instance = containerManager.getBot(botId);
  const out: BackupEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.dump')) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(path.join(backupDir(botId), name));
    } catch { continue; /* raced deletion */ }
    const parsed = parseDumpName(name);
    const meta = readMeta(botId, name);
    const last = instance ? backupCheck.currentTests(instance, parsed.family).last : undefined;
    const test = last?.file === name && (last.result === 'passed' || last.result === 'failed') ? last.result : null;
    out.push({
      file: name, size: st.size, mtime: st.mtimeMs, kind: parsed.kind, family: parsed.family, takenAt: meta?.takenAt ?? parsed.stamp ?? st.mtimeMs,
      tables: meta?.tables ?? null, rows: meta?.rows ?? null, dataAt: meta?.dataAt ?? null, test,
    });
  }
  return out.sort((a, b) => b.takenAt - a.takenAt);
}

/**
 * Backup folders holding dumps for ids the registry no longer has: a
 * decommission's safety dump outlives a Remove of its instance. A folder that
 * cannot be read is listed with dumps null.
 */
export function orphanedFleetBackups(knownIds: ReadonlySet<string>): Array<{ id: string; dumps: number | null; folder: string }> {
  let ids: string[];
  try {
    ids = fs.readdirSync(path.join(DATA_DIR, 'backups'));
  } catch (err: any) {
    if (err?.code === 'ENOENT') return [];
    throw new Error(`The backups folder could not be read: ${err?.message || err}`);
  }
  const out: Array<{ id: string; dumps: number | null; folder: string }> = [];
  for (const id of ids.sort()) {
    if (knownIds.has(id)) continue;
    try { if (!fs.statSync(path.join(DATA_DIR, 'backups', id)).isDirectory()) continue; } catch { /* listed below as unreadable */ }
    let dumps: number | null;
    try { dumps = listFleetBackups(id).length; } catch { dumps = null; }
    if (dumps !== 0) out.push({ id, dumps, folder: `backups/${id}/fleet-postgres` });
  }
  return out;
}

/**
 * Deletes the family's dumps past their keep, each .dump before its .json. Kept: the family's newest, the last dump
 * that passed a test restore, the dump just written, the dump a failed restore names (backupFiles.trimVictims) and
 * the dump a running test restore reads.
 */
function trimFamily(instance: InstanceConfig, family: BackupFamily, justWritten: string | null): void {
  const label = backupCheck.familyText(instance, family);
  let names: string[];
  try {
    names = readFolder(instance.id);
  } catch (err) {
    console.warn(`[FleetBackup] Kept every backup of ${label}: ${err instanceof Error ? err.message : err}`);
    return;
  }
  const testing = runningTest?.botId === instance.id ? runningTest.file : null;
  const protect = [backupCheck.currentTests(instance, family).lastGood, justWritten, restoreNotice(instance.id)?.file, testing];
  const { victims, clockAhead } = trimVictims(names, family, Date.now(), protect);
  if (clockAhead) {
    console.warn(`[FleetBackup] Kept every backup of ${label}: a backup is dated ahead of the clock, so the clock may have stepped back`);
    return;
  }
  deleteDumps(instance.id, label, victims);
}

/** Deletes each dump before its counts file; the dumps deleted. */
function deleteDumps(botId: string, label: string, victims: string[]): string[] {
  const dir = backupDir(botId);
  const deleted: string[] = [];
  for (const file of victims) {
    try {
      fs.unlinkSync(path.join(dir, file));
      deleted.push(file);
      fs.rmSync(path.join(dir, `${file}.json`), { force: true });
    } catch (err) {
      console.warn(`[FleetBackup] Failed to trim ${file} of ${label}:`, err);
    }
  }
  return deleted;
}

/**
 * Once per hour slot, deletes the dumps past their keep of a family the instance does not back up now while it backs up
 * the other (backupFiles.strayTrimVictims); the family's last good dump is kept while the backed-up family has none.
 */
function trimStrayFamily(instance: InstanceConfig): void {
  if (!effectiveFleetBackup(instance).enabled || newDatabaseWait(instance)) return;
  const now = Date.now();
  if (strayTrimSlots.get(instance.id) === hourSlot(now)) return;
  if (busy.has(instance.id) || containerManager.isShuttingDown()) return;
  const held = FAMILIES.filter(f => familyPlan(instance, f) !== null);
  if (held.length !== 1) return;
  strayTrimSlots.set(instance.id, hourSlot(now));
  const family: BackupFamily = held[0] === 'main' ? 'copy' : 'main';
  const label = backupCheck.familyText(instance, family);
  let names: string[];
  try {
    names = readFolder(instance.id);
  } catch (err) {
    console.warn(`[FleetBackup] Kept every backup of ${label}: ${err instanceof Error ? err.message : err}`);
    return;
  }
  const testing = runningTest?.botId === instance.id ? runningTest.file : null;
  const { victims, clockAhead } = strayTrimVictims(names, family, now, backupCheck.currentTests(instance, family).lastGood,
    backupCheck.currentTests(instance, held[0]).lastGood, [restoreNotice(instance.id)?.file, testing]);
  if (clockAhead) {
    console.warn(`[FleetBackup] Kept every backup of ${label}: a backup is dated ahead of the clock, so the clock may have stepped back`);
    return;
  }
  const deleted = deleteDumps(instance.id, label, victims);
  if (deleted.length > 0) console.log(`[FleetBackup] Deleted backups of ${label}, which this machine does not back up now, each past its keep: ${deleted.join(', ')}`);
}

/** A counts file written through `<file>.tmp`, synced and renamed into place; rejects when a step fails. */
export async function writeCountsFile(metaPath: string, meta: DumpMeta): Promise<void> {
  const metaTmp = `${metaPath}.tmp`;
  fs.writeFileSync(metaTmp, JSON.stringify(meta), { mode: PRIVATE_FILE_MODE });
  await flushPath(metaTmp, 'r+');
  fs.renameSync(metaTmp, metaPath);
}

type DumpTarget = { containerName: string; user: string; db: string };
type RowSecurityTable = { schema: string | null; table: string };
type DumpResult = { success: boolean; file?: string; error?: string; meta?: DumpMeta; conflict?: boolean; rowSecurity?: RowSecurityTable };

const PRE_RESTORE_PREFIX = 'pre-restore-';

/**
 * One pg_dump of the instance's sidecar into a safety dump named `prefix` and the time (pre-restore-, pre-reseed-,
 * pre-decommission-, pre-schema-10-to-12-), with its counts file. Fails when the container is not running.
 */
export async function runFleetDump(
  instance: InstanceConfig,
  prefix = ''
): Promise<{ success: boolean; file?: string; error?: string; rowSecurity?: RowSecurityTable }> {
  const fleetDb = instance.fleetDb;
  if (!fleetDb) return { success: false, error: 'No fleet database record' };
  const at = Date.now();
  const kind: DumpKind = prefix.startsWith('pre-') ? 'safety' : 'other';
  const result = await dumpDatabase(instance, fleetDb, `${prefix}${stampOf(at)}.dump`, 'main', kind, at);
  return { success: result.success, ...(result.file ? { file: result.file } : {}), ...(result.error !== undefined ? { error: result.error } : {}), ...(result.rowSecurity ? { rowSecurity: result.rowSecurity } : {}) };
}

/**
 * The safety dump of this machine's live copy before a re-seed or an automatic rebuild deletes it: the copy family,
 * its counts file, renamed and synced. Claims nothing; the caller holds the backup slot.
 */
export async function dumpCopyForRebuild(instance: InstanceConfig, prefix: string): Promise<{ success: true; file: string } | { success: false; error: string }> {
  const rec = instance.fleetDbReplica;
  if (!rec?.user || !rec.db) return { success: false, error: 'the standby record has no database identity, so the copy could not be dumped' };
  const at = Date.now();
  const result = await dumpDatabase(instance, { containerName: rec.containerName, user: rec.user, db: rec.db }, `${COPY_FILE_PREFIX}${prefix}${stampOf(at)}.dump`, 'copy', 'safety', at);
  if (result.success && result.file) return { success: true, file: result.file };
  return { success: false, error: scrubbed(instance.id, result.error || 'unknown error') };
}

/**
 * Delete's dump of a scratch copy of kept data (NM31 X2): `target` is the scratch container, the file `<prefix><time>.dump`
 * with its counts file. Claims nothing; the caller holds the backup slot.
 */
export async function dumpKeptDatabase(instance: InstanceConfig, target: DumpTarget, family: BackupFamily, prefix: string): Promise<{ success: true; file: string; meta: DumpMeta } | { success: false; error: string }> {
  const at = Date.now();
  const result = await dumpDatabase(instance, target, `${prefix}${stampOf(at)}.dump`, family, 'safety', at);
  if (result.success && result.file && result.meta) return { success: true, file: result.file, meta: result.meta };
  return { success: false, error: scrubbed(instance.id, result.error || 'unknown error') };
}

const MIB = 1024 * 1024;

/**
 * D-DISK when the folder's disk has less free than max(512 MiB, twice the family's newest dump), plus what a running
 * test restore holds (twice its database's size and 1 GiB); a statfs error lets the dump go ahead.
 */
function diskRefusal(botId: string, family: BackupFamily, dir: string): string | null {
  let free: number;
  try {
    const st = fs.statfsSync(dir);
    free = Number(st.bavail) * Number(st.bsize);
  } catch (err) {
    console.warn(`[FleetBackup] The free space under ${dir} could not be read (${err}); the dump goes ahead`);
    return null;
  }
  let newest = 0;
  try {
    const last = newestScheduled(readFolder(botId), family);
    if (last) newest = fs.statSync(path.join(dir, last.file)).size;
  } catch { /* no size known: the floor applies */ }
  const held = runningTest ? 2 * runningTest.dbBytes + GIB : 0;
  const need = Math.max(MIN_FREE_BYTES, 2 * newest) + held;
  if (free >= need) return null;
  const testing = held ? `, of which ${Math.ceil(held / MIB)} MB is held for the test restore that is running` : '';
  return `only ${Math.floor(free / MIB)} MB is free under ${DATA_DIR}, and a dump needs about ${Math.ceil(need / MIB)} MB${testing}; free space there (backups past their 48-hour or 30-day keep are deleted after each hourly run)`;
}

/**
 * Dumps one database with its counts. A live copy whose replay cancels the dump is tried again at once, up to three
 * attempts in all, and no new attempt starts once the run has taken 10 minutes.
 */
async function dumpDatabase(instance: InstanceConfig, target: DumpTarget, fileName: string, family: BackupFamily, kind: DumpKind, at: number, clean?: CleanText): Promise<DumpResult> {
  const dbState = await containerState(target.containerName, clean);
  if (dbState.running !== true) {
    return { success: false, error: dbDownText(dbState, 'Database container is not running') };
  }
  const dir = backupDir(instance.id);
  ensurePrivateDir(dir);
  const disk = diskRefusal(instance.id, family, dir);
  if (disk) return { success: false, error: disk };
  const label = backupCheck.familyText(instance, family);
  const main = containerManager.getBot(instance.id)?.fleetDb;
  const unfinishedPush = main?.containerName === target.containerName && !!(main.receive || main.pushBroken);
  const runStart = Date.now();
  for (let attempt = 1; ; attempt++) {
    const last = await dumpOnce(target, dir, fileName, { family, kind, at, label, unfinishedPush }, clean);
    if (!last.success) dbLogin.noteLoginFault(target.containerName);
    if (last.success || !last.conflict) return last;
    if (attempt >= CONFLICT_ATTEMPTS) {
      return { success: false, error: "the live copy's replay cancelled the dump 3 times in a row (conflict with recovery); the next hourly run tries again" };
    }
    if (Date.now() - runStart >= dumpTiming.conflictBudgetMs) {
      const times = attempt === 1 ? 'once' : `${attempt} times in a row`;
      return { success: false, error: `the live copy's replay cancelled the dump ${times} (conflict with recovery), and no new attempt starts once a run has taken 10 minutes; the next hourly run tries again` };
    }
  }
}

/**
 * The holder (a psql session) exports a snapshot in a read-only repeatable-read transaction and prints the table
 * counts it sees; pg_dump then dumps that same snapshot, so the counts describe the dump. The dump and its counts
 * file go through synced temp files and renames, the counts file first; the holder commits once the dump is written.
 */
function dumpOnce(target: DumpTarget, dir: string, fileName: string, about: { family: BackupFamily; kind: DumpKind; at: number; label: string; unfinishedPush: boolean }, clean: CleanText = asItCame): Promise<DumpResult> {
  const finalPath = path.join(dir, fileName);
  const tmpPath = `${finalPath}.tmp`;
  const metaPath = `${finalPath}.json`;
  const metaTmp = `${metaPath}.tmp`;
  return new Promise<DumpResult>(resolve => {
    let settled = false;
    let holderOut = '';
    let dumpErr = { stderr: '' };
    let holderClosed = false;
    let onHolderClose: (() => void) | null = null;
    let snapshot: { id: string; inRecovery: boolean; dbBytes: number; dataAt: number | null; counts: Record<string, number> } | null = null;
    let dump: ChildProcess | null = null;
    let out: fs.WriteStream | null = null;
    let dumpTimer: ReturnType<typeof setTimeout> | null = null;

    const holderStart = startProcess('docker', dbLogin.workArgs(target.containerName, target.db, 'psql', ['-q', '-tA', '-v', 'ON_ERROR_STOP=1'], { stdin: true }));
    if (!holderStart.child) return resolve({ success: false, error: `Failed to run docker exec: ${holderStart.reason}` });
    const holder = holderStart.child;
    const holderErr = keepStderr(holder);
    const fail = (error: string) => {
      if (settled) return;
      settled = true;
      abandon(error);
    };
    const abandon = (error: string) => {
      clearTimeout(snapTimer);
      if (dumpTimer) clearTimeout(dumpTimer);
      holder.kill('SIGKILL');
      dump?.kill('SIGKILL');
      for (const f of [tmpPath, metaTmp]) {
        try { fs.unlinkSync(f); } catch { /* already gone */ }
      }
      const conflict = isRecoveryConflict(holderErr.stderr) || isRecoveryConflict(dumpErr.stderr);
      const rowSecurity = rowSecurityOf(`${holderErr.stderr}
${dumpErr.stderr}`);
      const result: DumpResult = { success: false, error, ...(conflict ? { conflict } : {}), ...(rowSecurity ? { rowSecurity } : {}) };
      // A stream still open can create its file after the unlink above, and the next attempt reuses the name.
      if (!out || out.closed) return resolve(result);
      out.once('close', () => {
        try { fs.unlinkSync(tmpPath); } catch { /* already gone */ }
        resolve(result);
      });
      out.destroy();
    };
    const snapTimer = setTimeout(() => fail('the database did not return its table counts within 5 minutes, so no dump was taken'), dumpTiming.snapshotTimeoutMs);
    const snapFailed = (detail: string) => fail(`the dump's snapshot and table counts could not be taken (${detail})`);

    const finish = async () => {
      if (settled) return;
      // Set before the first flush: from here only finish answers, whatever a child reports while the disk is busy.
      settled = true;
      if (dumpTimer) clearTimeout(dumpTimer);
      holder.stdin?.end('COMMIT;\n');
      const snap = snapshot!;
      const rows = Object.values(snap.counts).reduce((a, b) => a + b, 0);
      const meta: DumpMeta = {
        file: fileName, takenAt: about.at, family: about.family, kind: about.kind, inRecovery: snap.inRecovery, dataAt: snap.dataAt,
        dbBytes: snap.dbBytes, tables: Object.keys(snap.counts).length, rows, counts: snap.counts, ...(about.unfinishedPush ? { unfinishedPush: true as const } : {}),
      };
      try {
        await flushPath(tmpPath, 'r+');
      } catch (err) {
        return abandon(`Failed to finalize dump file: ${err}`);
      }
      try {
        await writeCountsFile(metaPath, meta);
      } catch (err: any) {
        return abandon(`the dump finished, but its counts file could not be written (${err?.message || err}), so the dump was not kept`);
      }
      try {
        fs.renameSync(tmpPath, finalPath);
      } catch (err) {
        try { fs.unlinkSync(metaPath); } catch { /* best effort */ }
        return abandon(`Failed to finalize dump file: ${err}`);
      }
      let result: DumpResult = { success: true, file: fileName, meta };
      try {
        await flushPath(dir, 'r');
      } catch (err) {
        // Windows cannot open a folder to sync it; NTFS journals the rename itself.
        if (process.platform !== 'win32') result = { success: false, error: `The dump ${fileName} was written, but its folder could not be synced to disk, so a crash could still lose it: ${err}` };
      }
      if (holderClosed) return resolve(result);
      // A late holder does not fail a complete dump; its session also ends on the idle timeout it set.
      const late = setTimeout(() => {
        holder.kill('SIGKILL');
        console.warn(`[FleetBackup] The snapshot session of ${about.label} did not end 10 s after the dump; it was stopped, and the dump ${fileName} is complete`);
        resolve(result);
      }, dumpTiming.holderExitMs);
      onHolderClose = () => { clearTimeout(late); resolve(result); };
    };

    const startDump = () => {
      const snap = snapshot!;
      const dumpStart = startProcess('docker', dbLogin.workArgs(target.containerName, target.db, 'pg_dump', ['-Fc', '-B', `--snapshot=${snap.id}`]));
      if (!dumpStart.child) return fail(`Failed to run docker exec: ${dumpStart.reason}`);
      dump = dumpStart.child;
      dumpErr = keepStderr(dump);
      out = fs.createWriteStream(tmpPath, { mode: PRIVATE_FILE_MODE });
      let killed = false;
      dumpTimer = setTimeout(() => { killed = true; dump?.kill('SIGKILL'); }, dumpTiming.dumpTimeoutMs);
      // A spawn that fails early (EMFILE) has no stdio, and its 'error' follows.
      dump.stdout?.pipe(out);
      dump.on('error', err => fail(`Failed to run docker exec: ${err.message}`));
      out.on('error', err => fail(`Failed to write dump file: ${err.message}`));
      dump.on('close', code => {
        if (settled) return;
        if (killed) return fail(`Dump timed out after ${DUMP_TIMEOUT_MS / 60000} minutes`);
        if (code !== 0) return fail(`pg_dump exited with code ${code}: ${exitText(clean(dumpErr.stderr))}`);
        // Node calls back here before it emits a failed last write; the callback's own argument can be set on a good dump too.
        out!.end(() => {
          if (out!.errored) return fail(`Failed to write dump file: ${out!.errored.message}`);
          void finish();
        });
      });
    };

    const onCounts = () => {
      const line = holderOut.split('\n').map(l => l.trim()).find(l => l.startsWith('snap|')) ?? '';
      const m = /^snap\|([^|]+)\|([tf])\|(\d+)\|(-?\d+)$/.exec(line);
      if (!m) return snapFailed(`the snapshot line read back as ${line.slice(0, 200) || 'nothing'}`);
      const parsed = parseCountLines(holderOut);
      if (!parsed.ok) return snapFailed(parsed.error);
      clearTimeout(snapTimer);
      snapshot = { id: m[1], inRecovery: m[2] === 't', dbBytes: Number(m[3]), dataAt: Number(m[4]) < 0 ? null : Number(m[4]), counts: parsed.counts };
      startDump();
    };

    holder.on('error', err => fail(`Failed to run docker exec: ${err.message}`));
    holder.stdin?.on('error', () => { /* EPIPE when the session ended first; close answers */ });
    holder.stdout?.on('data', d => {
      holderOut += d.toString();
      if (snapshot === null && !settled && /(^|\n)end\|/.test(holderOut)) onCounts();
    });
    holder.on('close', () => {
      holderClosed = true;
      onHolderClose?.();
      if (snapshot === null && !settled) snapFailed(errorLine(clean(holderErr.stderr)) || 'the session ended before its counts');
    });
    holder.stdin?.write(holderStdin(DUMP_TIMEOUT_MS / 1000 + 120));
  });
}

const FAMILIES: BackupFamily[] = ['main', 'copy'];

/** What the scheduler does with a family: nothing held, held and skipped, held and failing before a dump, or dumped. */
type FamilyPlan = { skip: 'scope' | 'seed' | 'kept' | 'aside' | 'notice' } | { error: string } | { target: DumpTarget };

/** A restore put a new database in the place of one that could not start: 'aside' while it is empty, 'notice' while a restore into it did not end clean. */
function newDatabaseWait(instance: InstanceConfig): 'aside' | 'notice' | null {
  const notice = restoreNotice(instance.id);
  if (notice?.aside === true) return 'aside';
  return (notice?.asWas?.kept ?? notice?.asWas?.partial) !== undefined ? 'notice' : null;
}

function familyPlan(instance: InstanceConfig, family: BackupFamily): FamilyPlan | null {
  if (family === 'main') {
    if (!instance.fleetDb) return null;
    if (containerManager.keptOpOpen(instance)) return { skip: 'kept' };
    const wait = newDatabaseWait(instance);
    if (wait) return { skip: wait };
    // A broken store cannot verify scope, and the dumps HAVE stopped: that counts as failing.
    const scope = backupScopeUnverifiable(instance);
    if (scope.corrupt) return { error: 'the env store cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read), so the scheduled dump cannot verify its scope' };
    if (scope.urlUndecryptable) return { error: 'the stored database URL no longer decrypts (the encryption key changed?), so the scheduled dump cannot verify its scope' };
    if (!isFleetBackupScoped(instance)) return { skip: 'scope' };
    return { target: instance.fleetDb };
  }
  const rec = instance.fleetDbReplica;
  if (!rec || rec.copyCleared) return null;
  if (containerManager.keptOpOpen(instance)) return { skip: 'kept' };
  const seed = fleetReplica.seedView(instance);
  if (seed && seed.parked !== true) return { skip: 'seed' };
  if (!rec.user || !rec.db) return { error: 'the standby record has no database identity, so no scheduled dump of this copy ran' };
  return { target: { containerName: rec.containerName, user: rec.user, db: rec.db } };
}

export type BackupNow = { success: true; file: string } | { success: false; error: string };

/** Why no backup of a family runs on request, by what the schedule skips it for. */
const NO_BACKUP: Record<'scope' | 'seed' | 'kept' | 'aside' | 'notice', string> = {
  scope: "The stored Database URL does not point at the database this manager provisioned, so the manager takes no backup of it",
  seed: 'A seed of this copy is running; its backups start after it finishes',
  kept: "This bot's Start on a new database or Put back did not finish; finish it on the Database screen first",
  aside: "Backups wait until a dump is restored into the new database, which does not hold the bot's data yet",
  notice: 'Backups wait while the notice of the last restore stands: restore a dump again, or dismiss the notice to keep the database as it is now',
};

const SLOT_TAKEN = 'A backup, a restore or another operation on this database is in progress; wait for it to finish';

/**
 * One backup at once: the schedule's own dump under the slot and checks a scheduled one takes, named as the one that is
 * due or as another hourly one, whether the schedule is on or off. A failed one leaves this hour to the schedule.
 */
export async function backupNow(botId: string): Promise<BackupNow> {
  const no = (error: string): BackupNow => ({ success: false, error: `${error}. No backup was made` });
  if (containerManager.isShuttingDown()) return { success: false, error: containerManager.SHUTDOWN_REFUSAL };
  const instance = containerManager.getBot(botId);
  if (!instance) return no(containerManager.noBotText().replace(/\.$/, ''));
  const family: BackupFamily = instance.fleetDb ? 'main' : 'copy';
  const plan = familyPlan(instance, family);
  if (!plan) return no('This manager holds no database of this bot');
  if ('skip' in plan) return no(NO_BACKUP[plan.skip]);
  if ('error' in plan) return no(scrubbed(botId, plan.error));
  if (busy.has(botId)) return no(SLOT_TAKEN);
  const now = Date.now();
  const key = familyKey(botId, family);
  let kind: ScheduledKind;
  try {
    kind = dumpDue(readFolder(botId), family, now, effectiveFleetBackup(instance).hour) ?? 'hourly';
  } catch (err) {
    return no(err instanceof Error ? err.message : String(err));
  }
  const attempted = attemptedSlots.get(key);
  const work = containerManager.beginBackupWork(botId);
  busy.add(botId);
  slotOfHourly.add(botId);
  let result: DumpResult | null;
  try {
    result = await runFamilyDump(instance, family, plan.target, kind, now, work ? text => containerManager.cleanForWork(work, text) : undefined);
    containerManager.endBackupWork(work, result && (result.success && result.file ? { file: result.file } : { error: result.error || 'unknown error' }));
  } catch (err) {
    containerManager.endBackupWork(work, { error: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    slotOfHourly.delete(botId);
    busy.delete(botId);
  }
  if (result?.success && result.file) return { success: true, file: result.file };
  if (attempted === undefined) attemptedSlots.delete(key);
  else attemptedSlots.set(key, attempted);
  return { success: false, error: result ? `The backup failed: ${scrubbed(botId, result.error || 'unknown error')}` : 'The database container is not running, so no backup was made' };
}

/** How long a schema dump counts as the backup of its change, and holds back the schedule's dumps of that database. */
const SCHEMA_DUMP_MS = 10 * 60_000;

/** The last ended of these schema dumps that ended within the last 10 minutes. */
function lastRecentDump(botId: string, files: string[]): { file: string; endedAt: number } | null {
  let last: { file: string; endedAt: number } | null = null;
  for (const file of files) {
    let endedAt: number;
    try { endedAt = Math.round(fs.statSync(path.join(backupDir(botId), file)).mtimeMs); } catch { continue; }
    const age = Date.now() - endedAt;
    if (age >= 0 && age < SCHEMA_DUMP_MS && (!last || endedAt > last.endedAt)) last = { file, endedAt };
  }
  return last;
}

/** The backup that stands now for this change of this database (DumpMeta's `database`); throws when the folder cannot be read. */
export function recentDumpOfChange(botId: string, from: number, to: number, database: string): { file: string; endedAt: number } | null {
  return lastRecentDump(botId, schemaDumps(readFolder(botId), schemaDumpPrefix(from, to)).filter(f => readMeta(botId, f)?.database === database));
}

/** `refused`: no dump can start and nothing was tried. `waits`: an hourly dump holds the slot. `ended` never rejects. */
export type SchemaDump = { refused: string } | { waits: true } | { ended: Promise<{ file: string } | { error: string }> };

/**
 * The dump of the main database before its bot changes it from one schema version to another, whether the schedule is on
 * or off; its counts file records `database` once the dump is synced to disk. The checks and the slot claim share one
 * synchronous segment.
 */
export function schemaDump(botId: string, from: number, to: number, database: string): SchemaDump {
  if (containerManager.isShuttingDown()) return { refused: containerManager.SHUTDOWN_REFUSAL };
  const instance = containerManager.getBot(botId);
  const plan = instance ? familyPlan(instance, 'main') : null;
  if (!instance || !plan) return { refused: 'This manager holds no database of this bot' };
  if ('skip' in plan) return { refused: NO_BACKUP[plan.skip] };
  if ('error' in plan) return { refused: scrubbed(botId, plan.error) };
  if (busy.has(botId)) return slotOfHourly.has(botId) ? { waits: true } : { refused: SLOT_TAKEN };
  try {
    const dir = backupDir(botId);
    ensurePrivateDir(dir);
    const disk = diskRefusal(botId, 'main', dir);
    if (disk) return { refused: disk };
  } catch (err) {
    return { refused: `the backup folder could not be made (${err instanceof Error ? err.message : String(err)})` };
  }
  busy.add(botId);
  return { ended: runSchemaDump(instance, from, to, database).finally(() => { busy.delete(botId); }) };
}

/** runFleetDump, then `database` in its counts file, which makes the dump the backup of the change; a dump without it is none. */
async function markedSchemaDump(instance: InstanceConfig, prefix: string, database: string): Promise<{ file: string } | { error: string }> {
  try {
    const result = await runFleetDump(instance, prefix);
    if (!result.success || !result.file) return { error: result.error || 'unknown error' };
    try {
      const meta = readMeta(instance.id, result.file);
      if (!meta) throw new Error('it could not be read back');
      await writeCountsFile(path.join(backupDir(instance.id), `${result.file}.json`), { ...meta, database });
    } catch (err) {
      return { error: `The dump ${result.file} was written, but which database it holds could not be recorded in its counts file: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { file: result.file };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function runSchemaDump(instance: InstanceConfig, from: number, to: number, database: string): Promise<{ file: string } | { error: string }> {
  const prefix = schemaDumpPrefix(from, to);
  const label = backupCheck.familyText(instance, 'main');
  const result = await markedSchemaDump(instance, prefix, database);
  if ('error' in result) {
    const error = scrubbed(instance.id, result.error).trim().replace(/\s*\n\s*/g, ' ');
    console.error(`[FleetBackup] Dump of ${label} before its change from schema version ${from} to ${to} failed: ${error}`);
    return { error };
  }
  console.log(`[FleetBackup] Dumped ${label} before its change from schema version ${from} to ${to} -> ${result.file}`);
  try {
    const notice = restoreNotice(instance.id);
    const testing = runningTest?.botId === instance.id ? runningTest.file : null;
    deleteDumps(instance.id, label, schemaTrimVictims(readFolder(instance.id), prefix, result.file, [notice?.file, notice?.asWas?.file, testing]));
  } catch (err) {
    console.warn(`[FleetBackup] Kept every backup of ${label}: ${err instanceof Error ? err.message : err}`);
  }
  return { file: result.file };
}

/** The scheduled dump of one family when one is due; the seed check, the due check and the slot claim share one synchronous segment. */
async function scheduledDump(instance: InstanceConfig, family: BackupFamily): Promise<void> {
  if (!effectiveFleetBackup(instance).enabled) return;
  const plan = familyPlan(instance, family);
  if (!plan || 'skip' in plan) return;
  const key = familyKey(instance.id, family);
  const now = Date.now();
  let names: string[];
  try {
    names = readFolder(instance.id);
  } catch (err) {
    lastErrors.set(key, err instanceof Error ? err.message : String(err));
    return;
  }
  const due = dumpDue(names, family, now, effectiveFleetBackup(instance).hour, attemptedSlots.get(key));
  if (!due) return;
  if ('error' in plan) {
    attemptedSlots.set(key, hourSlot(now));
    lastErrors.set(key, plan.error);
    console.error(`[FleetBackup] No scheduled dump of ${backupCheck.familyText(instance, family)}: ${plan.error}`);
    return;
  }
  // The bot may be changing its database in these minutes, and a dump would hold the tables it locks.
  if (family === 'main' && lastRecentDump(instance.id, schemaDumps(names))) return;
  if (busy.has(instance.id) || containerManager.isShuttingDown()) return;
  busy.add(instance.id);
  slotOfHourly.add(instance.id);
  try {
    await runFamilyDump(instance, family, plan.target, due, now);
  } finally {
    slotOfHourly.delete(instance.id);
    busy.delete(instance.id);
  }
}

/** The dump of one family with its log line, last error and trim; null when its database is stopped. */
async function runFamilyDump(instance: InstanceConfig, family: BackupFamily, target: DumpTarget, due: ScheduledKind, now: number, clean?: CleanText): Promise<DumpResult | null> {
  const key = familyKey(instance.id, family);
  const label = backupCheck.familyText(instance, family);
  const state = await containerState(target.containerName, clean);
  if (state.running === false) {
    pausedAt.set(key, now);
    pausedNow.add(key);
    return null;
  }
  pausedNow.delete(key);
  attemptedSlots.set(key, hourSlot(now));
  let written: string | null = null;
  const result: DumpResult = state.running === null
    ? { success: false, error: dbDownText(state, '') }
    : await dumpDatabase(instance, target, dumpFileName(family, due, now), family, due, now, clean);
  if (result.success && result.file) {
    written = result.file;
    lastErrors.delete(key);
    if (result.meta) dataAtCache.set(result.file, result.meta.dataAt);
    console.log(`[FleetBackup] Dumped ${label} -> ${result.file}`);
  } else {
    const error = scrubbed(instance.id, result.error || 'unknown error');
    lastErrors.set(key, error);
    console.error(`[FleetBackup] Dump of ${label} failed: ${error}`);
  }
  // The trim runs after a failed attempt too, so a disk filled by aging dumps frees itself; it waits while backups are off.
  const fresh = containerManager.getBot(instance.id);
  if (fresh && effectiveFleetBackup(fresh).enabled) trimFamily(fresh, family, written);
  return result;
}

/** The newest scheduled dump of the family when its daily test restore is due; null when none is. */
function dueTestFile(instance: InstanceConfig, family: BackupFamily): string | null {
  const config = effectiveFleetBackup(instance);
  if (!config.enabled) return null;
  const plan = familyPlan(instance, family);
  if (!plan || !('target' in plan)) return null;
  const now = Date.now();
  if (backupCheck.testSkippedThisSlot(instance.id, family, now)) return null;
  if (!testDue(backupCheck.currentTests(instance, family).last, now, config.hour)) return null;
  let names: string[];
  try { names = readFolder(instance.id); } catch { return null; }
  return newestScheduled(names, family)?.file ?? null;
}

/** Starts the first due test restore, not awaited, unless one is running: the test lane runs one at a time. */
function startOneTest(ids: string[]): void {
  if (runningTest || containerManager.isShuttingDown()) return;
  for (const id of ids) {
    for (const family of FAMILIES) {
      const instance = containerManager.getBot(id);
      const file = instance ? dueTestFile(instance, family) : null;
      if (!instance || !file) continue;
      runningTest = { botId: id, family, file, dbBytes: readMeta(id, file)?.dbBytes ?? 0 };
      backupCheck.runTestRestore(instance, family, file)
        .catch(err => console.error(`[FleetBackup] The test restore of ${backupCheck.familyText(instance, family)} stopped on an error:`, err))
        .finally(() => { runningTest = null; });
      return;
    }
  }
}

function familyStart(instance: InstanceConfig, family: BackupFamily): number | null {
  const key = familyKey(instance.id, family);
  return unsavedStarts.has(key) ? unsavedStarts.get(key)! : instance.fleetBackupStarts?.[family] ?? null;
}

/**
 * Saves when the scheduler first found the family to back up (a plan neither null nor skipped), and clears it when the
 * family's plan goes null or its backups are off (the caller passes null then); the start it now holds.
 */
function trackStart(instance: InstanceConfig, family: BackupFamily, plan: FamilyPlan | null, now: number): number | null {
  const key = familyKey(instance.id, family);
  const held = familyStart(instance, family);
  const want = !plan ? null : 'skip' in plan ? held : held ?? now;
  if (want === (instance.fleetBackupStarts?.[family] ?? null)) {
    unsavedStarts.delete(key);
    return want;
  }
  try {
    containerManager.updateInstanceFleetBackupStart(instance.id, family, want);
    unsavedStarts.delete(key);
  } catch (err) {
    unsavedStarts.set(key, want);
    if (startLoggedSlots.get(key) !== hourSlot(now)) {
      startLoggedSlots.set(key, hourSlot(now));
      const what = instance.fleetBackupStarts?.[family] == null
        ? `No start of the backups of ${backupCheck.familyText(instance, family)} is stored yet`
        : `The registry still holds the old start of the backups of ${backupCheck.familyText(instance, family)}`;
      console.error(`[FleetBackup] ${what}: ${want === null ? 'clearing it' : `saving ${utcText(want)}`} failed, and the manager tries again on every tick (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return want;
}

/** Since when the family has had no scheduled dump: its newest, its start, or the last tick that found its database stopped. */
function failingBaseline(instance: InstanceConfig, family: BackupFamily, names: string[], start = familyStart(instance, family)): number {
  return Math.max(newestScheduled(names, family)?.stamp ?? 0, start ?? 0, pausedAt.get(familyKey(instance.id, family)) ?? 0);
}

function dumpsAlertText(instance: InstanceConfig, family: BackupFamily, since: number): string {
  const error = lastErrors.get(familyKey(instance.id, family));
  return `No backup of ${backupCheck.familyText(instance, family)}${backupCheck.whereText(instance, family)} has succeeded since ${utcText(since)}.${error ? ` Last error: ${error}.` : ''} The manager tries again every hour; its Database screen has the details.`;
}

function testAlertText(instance: InstanceConfig, family: BackupFamily, last: FleetBackupTestRecord): string {
  const hour = String(effectiveFleetBackup(instance).hour).padStart(2, '0');
  return `The daily test restore of ${last.file}, a backup of ${backupCheck.familyText(instance, family)}${backupCheck.whereText(instance, family)}, failed: ${last.text ?? 'no reason was recorded'}. The manager tests the newest backup again after the daily backup at ${hour}:00.`;
}

/**
 * The dumps and test alerts of every family the instance holds; a family it does not back up now loses its last test.
 * A standing dumps alert stays while its condition holds; a new one also needs a dump attempt by this process, or
 * this process running for 3 hours, so a manager that was down does not alert before it tried.
 */
function alertConditions(instance: InstanceConfig, now: number): backupCheck.AlertCondition[] {
  const conditions: backupCheck.AlertCondition[] = [];
  const config = effectiveFleetBackup(instance);
  const standing = backupCheck.currentAlerts(instance.id);
  let names: string[] = [];
  try { names = readFolder(instance.id); } catch { /* the error stands; the baseline goes without stamps */ }
  for (const family of FAMILIES) {
    const plan = familyPlan(instance, family);
    const start = trackStart(instance, family, config.enabled ? plan : null, now);
    if (!plan) {
      backupCheck.clearLastTest(instance, family, now);
      continue;
    }
    const key = familyKey(instance.id, family);
    const since = failingBaseline(instance, family, names, start);
    const failing = config.enabled && !('skip' in plan) && !pausedNow.has(key) && now - since > ALERT_AFTER_MS;
    const tried = attemptedSlots.has(key) || now - schedulerStartedAt >= ALERT_AFTER_MS;
    const dumpsOn = failing && (!!standing[`${family}:dumps`] || tried);
    conditions.push({ family, kind: 'dumps', on: dumpsOn, text: dumpsAlertText(instance, family, since) });
    const last = backupCheck.currentTests(instance, family).last;
    const held = standing[`${family}:test`];
    if (last?.result === 'running' || last?.result === 'interrupted') conditions.push({ family, kind: 'test', on: !!held, text: held?.text ?? '' });
    else conditions.push({ family, kind: 'test', on: last?.result === 'failed', text: last ? testAlertText(instance, family, last) : '' });
  }
  // A start tried again after a manager restart keeps the alert that stood, so the owner is not told twice.
  const down = databaseDown(instance.id);
  const held = standing['main:down'];
  if (down?.error) conditions.push({ family: 'main', kind: 'down', on: true, text: downAlertText(instance, down.since, down.error) });
  else if (down && held) conditions.push({ family: 'main', kind: 'down', on: true, text: held.text });
  return conditions;
}

function downAlertText(instance: InstanceConfig, since: number, error: string): string {
  return `${backupCheck.familyText(instance, 'main')} has not run since ${utcText(since)} while the bot runs, and the manager could not start it: ${scrubbed(instance.id, error)}. It tries again every ${watchTiming.retryMs / 60_000} minutes; its Database screen has the details.`;
}

async function runFleetBackupTick(): Promise<void> {
  const fault = containerManager.registryFault();
  if (fault) { console.warn(`[FleetBackup] Tick skipped: ${fault}`); return; }
  if (stuckLoadPending) loadStuckFences();
  await reprobeStuckFences();
  const ids = containerManager.getAllBots().map(b => b.id);
  for (const id of ids) {
    if (!containerManager.isShuttingDown()) await watchDatabase(id, isFleetBackupScoped);
  }
  const first = ids.length > 0 ? dumpRotation++ % ids.length : 0;
  for (const id of [...ids.slice(first), ...ids.slice(0, first)]) {
    for (const family of FAMILIES) {
      const instance = containerManager.getBot(id);
      if (instance) await scheduledDump(instance, family);
    }
    const instance = containerManager.getBot(id);
    if (instance) trimStrayFamily(instance);
  }
  if (containerManager.isShuttingDown()) return;
  for (const id of ids) {
    const instance = containerManager.getBot(id);
    if (instance) await backupCheck.stepAlerts(instance, alertConditions(instance, Date.now()), Date.now());
  }
  await orphansRemoved;
  startOneTest(ids);
}

export type FamilyStatus = {
  family: BackupFamily; role: string; enabled: boolean; hour: number; paused: boolean;
  lastFile: string | null; lastAt: number | null; dataAt: number | null; lastError: string | null; failingSince: number | null; listError: string | null;
  /** Why the scheduler takes no dump of this family now: out of scope, its seed runs, a kept-data record is open, or a restore's new database waits for a dump. */
  skip: 'scope' | 'seed' | 'kept' | 'aside' | 'notice' | null;
  test: FleetBackupTestRecord | null; alerts: { dumps: FleetBackupAlert | null; test: FleetBackupAlert | null; down: FleetBackupAlert | null };
  /** The main's database does not run while the bot does, since when, and why the manager could not start it. */
  down: { since: number; error: string | null } | null;
};

function copyDataAt(botId: string, file: string): number | null {
  if (!dataAtCache.has(file)) dataAtCache.set(file, readMeta(botId, file)?.dataAt ?? null);
  return dataAtCache.get(file) ?? null;
}

/** What the Database screen and the card show about the instance's backups; null for an instance that holds no database. */
export function fleetBackupStatus(instance: InstanceConfig): {
  enabled: boolean; hour: number; scoped: boolean | null; restoreError: string | null; restoreErrorAt: string | null; main: FamilyStatus | null; copy: FamilyStatus | null;
} {
  const config = effectiveFleetBackup(instance);
  let names: string[] = [];
  let listError: string | null = null;
  try {
    names = readFolder(instance.id);
  } catch (err) {
    listError = `${err instanceof Error ? err.message : err}, so the last backup cannot be named`;
  }
  const alerts = backupCheck.currentAlerts(instance.id);
  const down = databaseDown(instance.id);
  const family = (f: BackupFamily): FamilyStatus | null => {
    const plan = familyPlan(instance, f);
    if (!plan) return null;
    const key = familyKey(instance.id, f);
    const newest = newestScheduled(names, f);
    const dumps = alerts[`${f}:dumps`] ?? null;
    return {
      family: f, role: backupCheck.roleText(f), enabled: config.enabled, hour: config.hour, paused: pausedNow.has(key),
      lastFile: newest?.file ?? null, lastAt: newest?.stamp ?? null, dataAt: f === 'copy' && newest ? copyDataAt(instance.id, newest.file) : null,
      lastError: lastErrors.get(key) ?? null, failingSince: dumps ? failingBaseline(instance, f, names) : null, listError,
      skip: 'skip' in plan ? plan.skip : null,
      test: backupCheck.currentTests(instance, f).last ?? null, alerts: { dumps, test: alerts[`${f}:test`] ?? null, down: alerts[`${f}:down`] ?? null },
      down: f === 'main' && down ? { since: down.since, error: down.error === null ? null : scrubbed(instance.id, down.error) } : null,
    };
  };
  return {
    enabled: config.enabled, hour: config.hour,
    scoped: instance.fleetDb ? fleetBackupScopeState(instance) : null,
    restoreError: getFleetRestoreError(instance.id),
    restoreErrorAt: restoreNotice(instance.id)?.at ?? null,
    main: family('main'), copy: family('copy'),
  };
}

/** At start: the temp files and orphan counts files a stopped manager left, in every folder whose bot holds no backup slot. */
function sweepUnfinished(): void {
  let ids: string[];
  try {
    ids = fs.readdirSync(path.join(DATA_DIR, 'backups'));
  } catch (err: any) {
    if (err?.code !== 'ENOENT') console.error(`[FleetBackup] The backups folder could not be read: ${err?.message || err}`);
    return;
  }
  for (const id of ids) {
    if (busy.has(id)) continue;
    const dir = backupDir(id);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') console.error(`[FleetBackup] The backup folder ${dir} could not be read: ${err?.message || err}`);
      continue;
    }
    const present = new Set(names);
    let deleted = 0;
    for (const name of names.filter(n => n.endsWith('.tmp') || (n.endsWith('.dump.json') && !present.has(n.slice(0, -'.json'.length))))) {
      try {
        fs.unlinkSync(path.join(dir, name));
        deleted++;
      } catch (err) {
        console.warn(`[FleetBackup] Could not delete the unfinished backup file ${name} in ${dir}: ${err}`);
      }
    }
    if (deleted > 0) console.log(`[FleetBackup] Deleted ${deleted} unfinished backup file(s) a stopped manager left in ${dir}`);
  }
}

type RestoreSteps = {
  stopped: string[]; preRestoreDump: string | null; restored: boolean; claimFloor: number | null; guildsRaised: string[] | null; claimRaisedTo: number | null;
  shardClaimsRaised: number | null; shardClaimsExpired: number | null; botState: 'maintenance' | 'off' | null; restarted: string[]; generation: number | null;
  counts: RestoreCounts | null;
  /** The machine that is no longer recorded as the main that replaced this database, since this restore ended well. */
  replacedEnded?: string;
};

/** The restored tables, counted right after pg_restore: compared with the dump's counts file (fromFile: counts read from a moved- dump itself, which has no counts file), or unrecorded when its rows could not be counted. */
type RestoreCounts = { result: 'matched' | 'differ' | 'unread' | 'unrecorded'; tables: number | null; rows: number | null; text: string | null; fromFile?: true };

const lastLine = (text: string) => text.trim().split('\n').map(l => l.trim()).filter(l => l && !/(^|: )(WARNING|NOTICE): /.test(l)).pop() || 'unknown reason';

/**
 * The instances on this manager that share the database: this one always, and every other whose stored URL names
 * the same host, port and database (a query-string difference such as ?sslmode does not hide one). The key is
 * resolved PER CANDIDATE: another app spells its DSN differently. It cannot see them all (a worker's DSN lives in
 * the bot's own env file, and other machines' instances are out of reach entirely), which is why the restore's
 * fence is the actual protection.
 */
function restoreSharers(instance: InstanceConfig, url: string): InstanceConfig[] | null {
  return databaseSharers(instance, url);
}

/** The host:port/db spellings of the database url names, with the managed database's own when the instance hosts one. */
function sharerAliases(instance: InstanceConfig, url: string): Set<string> {
  const fleetDb = instance.fleetDb;
  const aliases = new Set<string>();
  if (fleetDb) aliases.add(`${fleetDb.containerName.toLowerCase()}:5432/${fleetDb.db}`);
  const own = readDatabaseUrl(url).addresses[0];
  if (own) aliases.add(`${own.host}:${own.port}/${own.db}`);
  if (fleetDb?.replication) aliases.add(`${fleetDb.replication.publicHost.replace(/^\[|\]$/g, '').toLowerCase()}:${fleetDb.replication.hostPort}/${fleetDb.db}`);
  return aliases;
}

/**
 * restoreSharers for any instance, in registry order: this one, and every other whose stored Database URL the manager
 * can read and that names the database. A store that cannot be read, or a URL in a form of D88, leaves that bot out;
 * the fences keep it off the database. Null when the list of bots cannot be read.
 */
export function databaseSharers(instance: InstanceConfig, url: string): InstanceConfig[] | null {
  const bots = containerManager.listedBots();
  return bots && sharersIn(bots, instance, url);
}

type StoreReader = typeof envManager.getEnvVarsWithStatus;
const databaseUrlKey = (b: InstanceConfig) => findAppCapabilities(b.sourceUrl)?.companionDb?.env.url;

/**
 * For the list of the bots, which asks it for each: the ids of the other bots on this manager whose stored Database URL
 * names this bot's main; [] for none and for a bot without a main here, null while the bots or one of these URLs can't
 * be read, or while one is in a form of D88. Each env store is read once.
 */
export function databaseUserReader(): (instance: InstanceConfig) => string[] | null {
  const bots = containerManager.listedBots();
  const stores = new Map<string, ReturnType<StoreReader>>();
  const storeOf: StoreReader = (id) => {
    const store = stores.get(id) ?? envManager.getEnvVarsWithStatus(id);
    stores.set(id, store);
    return store;
  };
  const unread = (b: InstanceConfig): boolean => {
    const key = databaseUrlKey(b);
    if (!key) return false;
    try {
      const store = storeOf(b.id);
      return store.corrupt || store.undecryptable.includes(key) || readDatabaseUrl(store.vars[key] ?? '', store.vars).form !== null;
    } catch {
      return true;
    }
  };
  let anyUnread: boolean | undefined;
  return (instance) => {
    if (!instance.fleetDb) return [];
    if (!bots || (anyUnread ??= bots.some(unread))) return null;
    const key = databaseUrlKey(instance);
    return sharersIn(bots, instance, (key && storeOf(instance.id).vars[key]) || '', storeOf).filter(b => b.id !== instance.id).map(b => b.id);
  };
}

function sharersIn(bots: InstanceConfig[], instance: InstanceConfig, url: string, storeOf: StoreReader = envManager.getEnvVarsWithStatus): InstanceConfig[] {
  const aliases = sharerAliases(instance, url);
  const sharers: InstanceConfig[] = [];
  for (const b of bots) {
    if (b.id === instance.id) { sharers.push(b); continue; }
    const key = databaseUrlKey(b);
    if (!key) continue;
    let store: ReturnType<StoreReader>;
    try { store = storeOf(b.id); } catch { continue; }
    if (store.corrupt || store.undecryptable.includes(key)) continue;
    const read = readDatabaseUrl(store.vars[key] ?? '', store.vars);
    if (read.form) continue;
    if (read.addresses.some(a => aliases.has(`${a.host}:${a.port}/${a.db}`))) sharers.push(b);
  }
  return sharers;
}

/** M5's list (B37): databaseSharers, and each bot one of whose running containers has a deployed Database URL that names the database, in registry order; unchecked: the ids of the other bots with a Database URL key that docker did not answer for (no listing, or an inspect that failed and no other container of theirs that names the database). unlisted: why the list of bots could not be read, when nothing was searched. */
export async function runningDatabaseSharers(instance: InstanceConfig, url: string): Promise<{ bots: InstanceConfig[]; unchecked: string[]; unlisted?: string }> {
  const aliases = sharerAliases(instance, url);
  const unchecked: string[] = [];
  const all = containerManager.listedBots();
  if (!all) return { bots: [], unchecked, unlisted: containerManager.faultReason('the list of bots could not be read') };
  const ids = new Set(sharersIn(all, instance, url).map(b => b.id));
  let live: ((b: InstanceConfig) => ContainerInfo[]) | null | undefined;
  for (const b of all) {
    if (ids.has(b.id)) continue;
    const key = findAppCapabilities(b.sourceUrl)?.companionDb?.env.url;
    if (!key) continue;
    if (live === undefined) live = await containerManager.liveContainersNow();
    if (live === null) { unchecked.push(b.id); continue; }
    let named = false;
    let failed = false;
    for (const c of live(b)) {
      const deployed = await containerManager.containerEnv(c.id, [key, 'PGPORT']);
      if (!deployed.ok) { failed = true; continue; }
      const read = readDatabaseUrl(deployed.env[key] ?? '', deployed.env);
      if (!read.form && read.addresses.some(a => aliases.has(`${a.host}:${a.port}/${a.db}`))) { named = true; break; }
    }
    if (named) ids.add(b.id);
    else if (failed) unchecked.push(b.id);
  }
  return { bots: all.filter(b => ids.has(b.id)), unchecked };
}

/**
 * The instances a restore of this instance's database would stop, for its confirm: each sharer with whether docker
 * shows it running now, its live copy aside (null when docker did not answer). An error when the stored URL or the list of bots cannot be read.
 */
export async function previewFleetRestore(botId: string): Promise<{ success: true; instances: Array<{ id: string; displayName: string; running: boolean | null; copyRunning?: true }> } | { success: false; error: string }> {
  const instance = containerManager.getBot(botId);
  if (!instance?.fleetDb) return { success: false, error: 'No fleet database record' };
  const store = envManager.getEnvVarsWithStatus(botId);
  const urlKey = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  if (store.corrupt || (urlKey && store.undecryptable.includes(urlKey))) return { success: false, error: 'The stored database URL cannot be read' };
  const url = urlKey ? (store.vars[urlKey] || '').trim() : '';
  if (!url) return { success: false, error: 'Instance has no stored database URL' };
  const instances: Array<{ id: string; displayName: string; running: boolean | null; copyRunning?: true }> = [];
  const sharing = restoreSharers(instance, url);
  if (!sharing) return { success: false, error: containerManager.unlistedReason() };
  for (const b of sharing) {
    const live = await containerManager.runningInstanceContainers(b.id);
    const copy = b.fleetDbReplica?.containerName;
    const running = live === null ? null : live.some(name => name !== copy);
    instances.push({ id: b.id, displayName: b.displayName, running, ...(running === false && copy && live?.includes(copy) ? { copyRunning: true as const } : {}) });
  }
  return { success: true, instances };
}

const KEEP_LEAVES_FENCE = 'Keep this machine as the main leaves the database read-only, so after it press Cancel the move and run a restore with the bot in Maintenance or Off, which lifts that';

/**
 * The lane that holds this instance's database against a restore: the refusal, and the step that clears it (whole:
 * the step is the remedy itself, not a step before a restore); null when none does.
 */
function restoreAdmissionBlock(instance: InstanceConfig, lane = false): { refusal: string; step: string; whole?: boolean } | null {
  if (instance.migrate) return { refusal: 'A data migration of this bot is open; finish it before restoring a dump', step: 'finish the migration with Migrate' };
  const kept = containerManager.keptOpOpen(instance);
  if (kept) return { refusal: containerManager.keptGateText(kept, 'db'), step: `finish ${containerManager.keptOpName(kept.op)} on the Database screen` };
  const bots = containerManager.listedBots();
  if (!bots) return { refusal: containerManager.unlistedReason(), step: "repair or replace instances.json (the manager can't tell whether another bot's operation holds this database until it reads)" };
  const keptHold = containerManager.keptSharerText(instance.id, 'a restore of a dump', bots);
  if (keptHold) return { refusal: keptHold, step: "finish the other bot's operation on its Database screen" };
  const held = containerManager.migrationHolds(instance.id, bots)?.[0];
  if (held) {
    const other = held.other.displayName;
    const refusal = `${other}'s data migration to ${containerManager.migrateTo(held.rec)} is open on the database this bot's Database URL names; finish it with Migrate on ${other} before restoring a dump`;
    return { refusal, step: `finish ${other}'s migration with Migrate` };
  }
  const seed = fleetReplica.seedView(instance);
  if (seed && seed.parked !== true) return { refusal: 'A standby seed is running on this instance; wait for it before restoring a dump', step: 'wait for the standby seed to finish' };
  const db = instance.fleetDb;
  const noAddress = !!db && handoverNoAddress(db.handover);
  if (db && noAddress && !lane) {
    if (db.pushBroken) return { refusal: noAddressRestoreRefusal(db), step: 'press Run the main here again, which restores the dump again and retries the lift', whole: true };
    return { refusal: noAddressRestoreRefusal(db), step: db.handover?.phase === 'waiting' ? 'cancel the hand-over, move the main back, or press Run the main here again' : 'move the main back, or press Run the main here again' };
  }
  // Cancel of a finished push is refused while another main is recorded.
  const beside = db?.handover?.mode === 'push' && db.handover.phase === 'done' ? besideMain(db) : null;
  if (beside) {
    const ways = waysClause(instance, { noRestore: true });
    return { refusal: `${ucFirst(beside)}, so no dump is restored here while ${moveModeText(db!.handover!)} is recorded; ${ways}`, step: ways.includes('Keep this machine as the main') ? `${ways}; ${KEEP_LEAVES_FENCE}` : ways, whole: true };
  }
  if (db?.handover && !noAddress) return { refusal: `A move of this database is recorded (${moveModeText(db.handover)}); Cancel it on the Database screen before restoring a dump`, step: 'cancel the move' };
  if (db?.receive) return { refusal: 'This database is waiting to receive a main pushed from another machine; Stop receiving before restoring a dump', step: 'stop receiving' };
  // A restore by the operator asks about that machine first (replacedRestore); Run the main here again is refused before its restore.
  if (db?.replacedBy && lane) {
    const ways = waysClause(instance, { noRestore: true });
    return { refusal: `${db.replacedBy.machine} replaced this database as the main, so no dump is restored here; ${ways}`, step: ways, whole: true };
  }
  return null;
}

/** A restore retry as a fence remedy, after the step a restore would first refuse on. */
export function restoreRetryRemedy(instance: InstanceConfig): string {
  const block = restoreAdmissionBlock(instance);
  if (block?.whole) return block.step;
  return block ? `${block.step}, then run a restore again with the bot in Maintenance or Off to retry the lift` : RESTORE_RETRY_LIFT;
}

/** The ways out of a fence a decommission left on; a recorded hand-over or push refuses the restore and the start of the database, so they name what ends it. */
export function decommissionRemedy(instance: InstanceConfig): string {
  const db = instance.fleetDb;
  const move = db?.handover && recordedMoves(db).find(m => m.kind !== 'receive' && m.kind !== 'push-here');
  if (!move) return destroyLaneWayOut('decommission');
  const first = db.handover!.mode === 'stream'
    ? '; lift the fence first, since Cancel the hand-over fails while the database is READ-ONLY (it makes a removed database container again before it fails)' : '';
  return `running the decommission again takes it over and deletes this database once its dump is taken; to keep its data as it is, ${HAND_LIFT} (docker start ${db.containerName}, since Start is refused while ${move.what}). A restore of a dump is refused too until that ends: ${move.ends}${first}`;
}

const RESTORE_RETRY_LIFT = 'running a restore again with the bot in Maintenance or Off retries the lift';
const LANE_RETRY_LIFT = 'pressing Run the main here again restores the dump again and retries the lift';

/** What a restore's lift that did not end lifted left on the database, with its remedy. */
function restoreLiftClause(lift: FenceLift, held: FenceHeld, volume: string, restored: boolean, retry = RESTORE_RETRY_LIFT): string {
  return lift === 'held' ? heldText(held, 'the restore')
    : lift === 'gone' ? `the database volume ${volume} is gone now, so this manager can't confirm that the ${restored ? 'restored ' : ''}data exists`
    : lift === 'unknown' ? `the write fence could not be lifted live, and docker did not answer whether the database volume ${volume} exists, so this manager can't confirm whether the database is still READ-ONLY or refusing the bot's connections; ${retry}`
    : lift === 'stripped' ? 'the write fence could not be lifted live: the database is READ-ONLY, and may still refuse the bot\'s connections, until its container restarts'
    : lift === 'locked' ? `the pg_hba lines of the write fence could not be removed: the database refuses every connection but the manager's, so the bot cannot reach it, a restart does not clear it, and ${retry}`
    : lift === 'unreloaded' ? `the write fence could not be lifted or stripped: the database stays READ-ONLY, a restart does not clear it, and ${retry}; it may also refuse the bot's connections until it reloads or restarts`
    : `the write fence could not be lifted or stripped: the database stays READ-ONLY, a restart does not clear it, and ${retry}`;
}

/** The restore notice for a lift that did not end lifted: what happened, the clause, then what clears the notice. A
 * notice added to an earlier one, which is added only when that one left the data in doubt, gives no dismissal step.
 * doubtBack, for restored data whose counts were not confirmed, names the dump that holds the database as it was. */
function restoreLiftNotice(start: string, lift: FenceLift, held: FenceHeld, volume: string, restored: boolean, merged = false, doubtBack?: string, laneFile: string | null = null): string {
  const again = laneFile !== null ? `press Run the main here again, which restores ${laneFile} again` : 'restore a dump again';
  const then = doubtBack !== undefined ? (laneFile !== null ? `${again} (${doubtBack})` : `restore a dump again (${doubtBack}), or dismiss this notice to keep the restored data`)
    : merged ? again : 'dismiss this notice';
  // A Start is refused while the notice stands, and for the lane every start while the hand-over does.
  const tail = lift === 'stripped' ? (laneFile === null && !merged ? `; ${then}${doubtBack !== undefined ? ' and' : ','} then start or restart the bot` : `; ${again}${doubtBack !== undefined ? ` (${doubtBack})` : ''}`)
    : lift === 'held' ? `; once the fence is lifted, ${then}`
    : lift === 'gone' ? (laneFile !== null ? `; ${again}` : '; with the bot in Maintenance or Off, restore a dump again')
    : doubtBack !== undefined ? `; ${again} (${doubtBack})`
    : '';
  return `${start}, but ${restoreLiftClause(lift, held, volume, restored, laneFile !== null ? LANE_RETRY_LIFT : RESTORE_RETRY_LIFT)}${tail}`;
}

/** Whether the bot's database has contract 8's claim sequence, the guild ownership table and its claim column, and NB4's shard claims and claim clock. */
export type ClaimTables = { seq: boolean; table: boolean; claim: boolean; shards: boolean; clock: boolean };

const CLAIM_TABLES_SQL = "SELECT to_regclass('smdb_data.claim_seq') IS NOT NULL, to_regclass('smdb_data.guild_ownership') IS NOT NULL, EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('smdb_data.guild_ownership') AND attname = 'claim' AND NOT attisdropped), to_regclass('smdb_data.shard_claims') IS NOT NULL, to_regclass('smdb_data.claim_clock') IS NOT NULL";

/** Exactly `<seq>|<table>|<claim column>|<shard claims>|<claim clock>`, each t or f; anything else is null. */
export function parseClaimTables(stdout: string): ClaimTables | null {
  const m = /^([tf])\|([tf])\|([tf])\|([tf])\|([tf])$/.exec(stdout.replace(/\n$/, ''));
  return m ? { seq: m[1] === 't', table: m[2] === 't', claim: m[3] === 't', shards: m[4] === 't', clock: m[5] === 't' } : null;
}

/** The statement that reads the highest claim number the database handed out, of the sequence, the guilds and the shard claims; old for the term schema, none when no source exists. */
export function claimFloorSql(t: ClaimTables): { sql: string } | { old: true } | { none: true } {
  if (t.table && !t.claim) return { old: true };
  if (!t.seq && !t.table && !t.shards) return { none: true };
  const sources = [
    ...(t.seq ? ['(SELECT last_value FROM smdb_data.claim_seq)'] : []),
    ...(t.table ? ['(SELECT max(claim) FROM smdb_data.guild_ownership)'] : []),
    ...(t.shards ? ['(SELECT max(claim) FROM smdb_data.shard_claims)'] : []),
  ];
  return { sql: `SELECT coalesce(GREATEST(${sources.join(', ')}), -1)` };
}

/**
 * One statement, so the guild rows, the shard claims and the sequence move together or not at all: guild claims at or
 * below the floor go to floor+1, each shard claim at or below it gets its own number above it, every shard claim
 * expires at the restored claim clock (no write without its row), and the sequence goes above every claim, never back.
 */
export function claimRaiseSql(floor: number, t: ClaimTables): string | { error: string } {
  if (!t.seq) return { error: 'the restored database has no smdb_data.claim_seq' };
  if (t.table && !t.claim) return { error: 'the restored smdb_data.guild_ownership has no claim column' };
  if (t.shards && !t.clock) return { error: 'the restored database has smdb_data.shard_claims but no smdb_data.claim_clock' };
  const next = floor + 1;
  if (!Number.isSafeInteger(floor) || !Number.isSafeInteger(next)) return { error: `the claim floor ${floor} has no next whole number` };
  if (!t.shards) {
    const seq = `setval('smdb_data.claim_seq', GREATEST(last_value, ${next}))`;
    if (!t.table) return `SELECT 'seq|' || ${seq} FROM smdb_data.claim_seq`;
    return `WITH u AS (UPDATE smdb_data.guild_ownership SET claim = ${next}, updated_at = now() WHERE claim <= ${floor} RETURNING guild_id), s AS (SELECT ${seq} AS v FROM smdb_data.claim_seq) SELECT 'seq|' || v FROM s UNION ALL SELECT 'guild|' || guild_id FROM u`;
  }
  const u = t.table ? `, u AS (UPDATE smdb_data.guild_ownership SET claim = ${next}, updated_at = now() WHERE claim <= ${floor} AND EXISTS (SELECT 1 FROM k) RETURNING guild_id)` : '';
  const guildMax = t.table ? ', (SELECT coalesce(max(claim), 0) FROM smdb_data.guild_ownership)' : '';
  const guildLines = t.table ? " UNION ALL SELECT 'guild|' || guild_id FROM u" : '';
  return `WITH k AS (SELECT up_ms FROM smdb_data.claim_clock WHERE id = 1), r AS (SELECT shard_count, shard_id, ${floor} + row_number() OVER (ORDER BY shard_count, shard_id) AS n FROM smdb_data.shard_claims WHERE claim <= ${floor}), c AS (UPDATE smdb_data.shard_claims AS t SET claim = coalesce((SELECT r.n FROM r WHERE r.shard_count = t.shard_count AND r.shard_id = t.shard_id), t.claim), ${SHARD_CAP_SET} FROM k RETURNING t.shard_count, t.shard_id, t.claim)${u}, s AS (SELECT setval('smdb_data.claim_seq', GREATEST(q.last_value, ${next}, (SELECT coalesce(max(claim), 0) FROM c)${guildMax})) AS v FROM smdb_data.claim_seq AS q, k) SELECT 'seq|' || v FROM s UNION ALL SELECT 'clock|' || up_ms FROM k UNION ALL SELECT 'below|' || count(*) FROM r UNION ALL SELECT 'rows|' || count(*) FROM smdb_data.shard_claims UNION ALL SELECT 'capped|' || count(*) FROM c UNION ALL SELECT 'shard|' || c.shard_count || '|' || c.shard_id || '|' || c.claim FROM c JOIN r USING (shard_count, shard_id)${guildLines}`;
}

const COUNT_PREFIXES = ['below', 'rows', 'capped'] as const;

/** A count line's prefix and value, or null when the line is no count line. */
function countLine(line: string, prefixes: readonly string[]): { prefix: string; value: number } | null {
  const m = /^([a-z]+)\|(\d+)$/.exec(line);
  if (!m || !prefixes.includes(m[1]) || !Number.isSafeInteger(Number(m[2]))) return null;
  return { prefix: m[1], value: Number(m[2]) };
}

/** The checks the raise and the cap share: one clock value, and each count once. */
function clockAndCounts(clocks: number[], counts: Map<string, number[]>, prefixes: readonly string[], who: 'raise' | 'cap', noClock: string): { ok: true; clock: number; count: (p: string) => number } | { ok: false; error: string } {
  if (clocks.length > 1) return { ok: false, error: `the ${who} answered two clock values` };
  if (clocks.length === 0) return { ok: false, error: noClock };
  for (const p of prefixes) {
    const seen = counts.get(p) ?? [];
    if (seen.length === 0) return { ok: false, error: `the ${who} answered no '${p}' count` };
    if (seen.length > 1) return { ok: false, error: `the ${who} answered two '${p}' counts` };
  }
  return { ok: true, clock: clocks[0], count: (p: string) => counts.get(p)![0] };
}

/**
 * The raise's answer: exactly one sequence value above the floor and the raised guilds; with the shard claims also the
 * restored clock, the counts, and each renumbered shard claim, which must be floor+1 to floor+m once each.
 */
export function parseClaimRaise(stdout: string, floor: number, shards = false): { ok: true; seq: number; guilds: string[]; shards?: { raised: number; expired: number; clock: number } } | { ok: false; error: string } {
  let seq: number | null = null;
  const guilds: string[] = [];
  const clocks: number[] = [];
  const counts = new Map<string, number[]>();
  const claims: number[] = [];
  for (const line of stdout.split('\n').map(l => l.trim()).filter(Boolean)) {
    if (line.startsWith('seq|')) {
      if (seq !== null) return { ok: false, error: 'the raise answered two sequence values' };
      const value = line.slice('seq|'.length);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return { ok: false, error: `the raise answered '${line}'` };
      seq = Number(value);
    } else if (line.startsWith('guild|') && line.length > 'guild|'.length) {
      guilds.push(line.slice('guild|'.length));
    } else if (shards && countLine(line, ['clock', ...COUNT_PREFIXES])) {
      const c = countLine(line, ['clock', ...COUNT_PREFIXES])!;
      if (c.prefix === 'clock') clocks.push(c.value);
      else counts.set(c.prefix, [...(counts.get(c.prefix) ?? []), c.value]);
    } else if (shards && /^shard\|\d+\|\d+\|\d+$/.test(line) && line.split('|').slice(1).every(n => Number.isSafeInteger(Number(n)))) {
      claims.push(Number(line.split('|')[3]));
    } else {
      return { ok: false, error: `the raise answered '${line}'` };
    }
  }
  if (!shards) {
    if (seq === null) return { ok: false, error: 'the raise answered no sequence value' };
    if (seq < floor + 1) return { ok: false, error: `the sequence answered ${seq}, which is not above ${floor}` };
    return { ok: true, seq, guilds };
  }
  const checked = clockAndCounts(clocks, counts, COUNT_PREFIXES, 'raise', 'the restored smdb_data.claim_clock has no row, so no claim number was raised');
  if (!checked.ok) return checked;
  if (seq === null) return { ok: false, error: 'the raise answered no sequence value' };
  const m = checked.count('below');
  if (claims.length !== m) return { ok: false, error: `the raise answered ${claims.length} raised shard claim(s) for ${m} at or below ${floor}` };
  const seen = new Set<number>();
  for (const c of claims) {
    if (c < floor + 1 || c > floor + m || seen.has(c)) return { ok: false, error: `the raise answered shard claim ${c}, which is not one of ${floor + 1} to ${floor + m} once` };
    seen.add(c);
  }
  const rows = checked.count('rows');
  const capped = checked.count('capped');
  if (capped !== rows) return { ok: false, error: `the raise expired ${capped} of ${rows} restored shard claims` };
  if (m === 0 && seq < floor + 1) return { ok: false, error: `the sequence answered ${seq}, which is not above ${floor}` };
  if (seq < floor + m) return { ok: false, error: `the sequence answered ${seq}, which is below the highest raised shard claim ${floor + m}` };
  return { ok: true, seq, guilds, shards: { raised: m, expired: capped, clock: checked.clock } };
}

/** The cap with no floor: every restored shard claim expires at the restored claim clock; no write without its row. */
export function claimCapSql(): string {
  return `WITH k AS (SELECT up_ms FROM smdb_data.claim_clock WHERE id = 1), c AS (UPDATE smdb_data.shard_claims AS t SET ${SHARD_CAP_SET} FROM k RETURNING t.shard_count) SELECT 'clock|' || up_ms FROM k UNION ALL SELECT 'rows|' || count(*) FROM smdb_data.shard_claims UNION ALL SELECT 'capped|' || count(*) FROM c`;
}

/** The cap's answer: one restored clock value, and as many capped claims as restored rows. */
export function parseClaimCap(stdout: string): { ok: true; expired: number; clock: number } | { ok: false; error: string } {
  const clocks: number[] = [];
  const counts = new Map<string, number[]>();
  for (const line of stdout.split('\n').map(l => l.trim()).filter(Boolean)) {
    const c = countLine(line, ['clock', 'rows', 'capped']);
    if (!c) return { ok: false, error: `the cap answered '${line}'` };
    if (c.prefix === 'clock') clocks.push(c.value);
    else counts.set(c.prefix, [...(counts.get(c.prefix) ?? []), c.value]);
  }
  const checked = clockAndCounts(clocks, counts, ['rows', 'capped'], 'cap', 'the restored smdb_data.claim_clock has no row, so no shard claim was expired');
  if (!checked.ok) return checked;
  const rows = checked.count('rows');
  const capped = checked.count('capped');
  if (capped !== rows) return { ok: false, error: `the cap expired ${capped} of ${rows} restored shard claims` };
  return { ok: true, expired: capped, clock: checked.clock };
}

/** Whether a line of a `pg_restore -l` text matches re: split on \n only, since /m would also break lines at U+2028 and U+2029 inside a name. */
const tocHasLine = (toc: string, re: RegExp) => toc.split('\n').some(line => re.test(line));

/** Whether a dump's `pg_restore -l` lists NB4's shard claims table and its claim clock table (a TABLE DATA line alone counts for neither). */
export function dumpShardTables(toc: string): { shards: boolean; clock: boolean } {
  return { shards: tocHasLine(toc, /^\d+; \d+ \d+ TABLE smdb_data shard_claims /), clock: tocHasLine(toc, /^\d+; \d+ \d+ TABLE smdb_data claim_clock /) };
}

/** What a dump's `pg_restore -l` lists: the claim sequence, the term schema's ownership table without it, or neither (also for the header alone that a database with no objects lists); null when it is no table of contents. */
export function dumpClaimShape(toc: string): 'claims' | 'terms' | 'none' | null {
  if (!tocHasLine(toc, /^\d+; /)) return tocHasLine(toc, /^; Selected TOC Entries:\r?$/) && tocHasLine(toc, /^;\s+TOC Entries: [1-9]\d*\r?$/) ? 'none' : null;
  if (tocHasLine(toc, /^\d+; \d+ \d+ SEQUENCE smdb_data claim_seq /)) return 'claims';
  if (tocHasLine(toc, /^\d+; \d+ \d+ TABLE smdb_data guild_ownership /)) return 'terms';
  return 'none';
}

/** A dbm_work call in the bot's database; exempt runs it as the restore's own write under the fence. */
const workCall = (fleetDb: RestoreFleetDb, sql: string, exempt = false, timeout: number | undefined = READ_TIMEOUT_MS) =>
  loginExec(fleetDb.containerName, dbLogin.workPsql(fleetDb.containerName, fleetDb.db, sql, { exempt }), timeout);
/** A dbm_meta call on smdb_manager in the bot's database. */
const metaCall = (fleetDb: RestoreFleetDb, sql: string, exempt = false, timeout: number | undefined = READ_TIMEOUT_MS) =>
  loginExec(fleetDb.containerName, dbLogin.metaPsql(fleetDb.containerName, fleetDb.db, sql, { exempt }), timeout);
/** A dbm_admin call on the postgres database, quiet. */
const clusterCall = (fleetDb: RestoreFleetDb, sql: string, exempt = false, timeout: number | undefined = READ_TIMEOUT_MS) =>
  execDocker(quiet(dbLogin.clusterPsql(fleetDb.containerName, sql, { exempt })).args, timeout);

async function readClaimTables(fleetDb: RestoreFleetDb): Promise<{ ok: true; tables: ClaimTables } | { ok: false; error: string }> {
  const read = await workCall(fleetDb, CLAIM_TABLES_SQL);
  if (!read.ok) return { ok: false, error: lastLine(read.stderr) };
  const tables = parseClaimTables(read.stdout);
  return tables ? { ok: true, tables } : { ok: false, error: `the claim probe answered '${read.stdout.trim()}'` };
}

/**
 * The highest claim number the live database handed out (the sequence's last value, the highest guild or shard claim):
 * every process of the bot holds a claim at or below it. Shape shards when the shard claims exist, old for the term
 * schema; claim null when no source exists.
 */
export async function probeClaims(fleetDb: RestoreFleetDb): Promise<{ ok: true; shape: 'claims' | 'shards' | 'old' | 'none'; claim: number | null } | { ok: false; error: string }> {
  const read = await readClaimTables(fleetDb);
  if (!read.ok) return read;
  const plan = claimFloorSql(read.tables);
  if ('old' in plan) return { ok: true, shape: 'old', claim: null };
  if ('none' in plan) return { ok: true, shape: 'none', claim: null };
  const probe = await workCall(fleetDb, plan.sql);
  if (!probe.ok) return { ok: false, error: lastLine(probe.stderr) };
  const out = probe.stdout.trim();
  const claim = /^-?\d+$/.test(out) ? Number(out) : NaN;
  if (!Number.isSafeInteger(claim)) return { ok: false, error: `the claim probe answered '${out}'` };
  return { ok: true, shape: read.tables.shards ? 'shards' : 'claims', claim: claim < 0 ? null : claim };
}

/**
 * Raises every restored claim at or below the floor and the claim sequence above it, and expires every restored shard
 * claim, in the fence-exempt session, so no process that took its claim before the restore (claim at most floor) can
 * renew a restored claim or save over a restored row (contract 8). The guilds raised, and the shard counts.
 */
export async function raiseClaims(fleetDb: RestoreFleetDb, floor: number): Promise<{ ok: true; seq: number; guilds: string[]; shards?: { raised: number; expired: number; clock: number } } | { ok: false; error: string }> {
  const read = await readClaimTables(fleetDb);
  if (!read.ok) return read;
  const sql = claimRaiseSql(floor, read.tables);
  if (typeof sql !== 'string') return { ok: false, error: sql.error };
  const raise = await workCall(fleetDb, sql, true, undefined);
  if (!raise.ok) return { ok: false, error: errorLine(raise.stderr) };
  return parseClaimRaise(raise.stdout, floor, read.tables.shards);
}

/** Expires every restored shard claim when there is no floor, in the fence-exempt session; expired null when the restored database has no shard claims; unread when the restored tables could not be read. */
export async function capClaims(fleetDb: RestoreFleetDb): Promise<{ ok: true; expired: number | null; clock: number | null } | { ok: false; error: string; unread?: true }> {
  const read = await readClaimTables(fleetDb);
  if (!read.ok) return { ok: false, error: read.error, unread: true };
  if (!read.tables.shards) return { ok: true, expired: null, clock: null };
  if (!read.tables.clock) return { ok: false, error: 'the restored database has smdb_data.shard_claims but no smdb_data.claim_clock' };
  const cap = await workCall(fleetDb, claimCapSql(), true, undefined);
  if (!cap.ok) return { ok: false, error: errorLine(cap.stderr) };
  return parseClaimCap(cap.stdout);
}

export const tocTiming = { inContainerSec: 60, backstopMs: DUMP_TIMEOUT_MS + 30_000 };
export const TOC_MAX_CHARS = 8 * 1024 * 1024;
/** The count of the restored tables, bounded as the test restore's count is. */
export const restoreCountTiming = { ms: 300_000 };

/**
 * A dump's table of contents: `pg_restore -l` in the sidecar, the file on stdin, with `-n schema` when a schema is
 * given. pg_restore -l connects to no database and stops after the list; the rest of the file is read all the same
 * (wholeInput), so inContainerSec bounds pg_restore and backstopMs the whole file.
 */
export function readDumpToc(containerName: string, dumpPath: string, schema?: string): Promise<{ ok: true; toc: string } | { ok: false; error: string }> {
  return new Promise(resolve => {
    const startedAt = Date.now();
    const slow = `reading it took more than ${tocTiming.inContainerSec} seconds`;
    let settled = false;
    let input: fs.ReadStream | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: { ok: true; toc: string } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      input?.destroy();
      resolve(result);
    };
    const started = startProcess('docker', ['exec', '-i', containerName, ...wholeInput(['timeout', '-s', 'KILL', String(tocTiming.inContainerSec), 'pg_restore', '-l', ...(schema ? ['-n', schema] : [])])]);
    if (!started.child) {
      finish({ ok: false, error: `Failed to run docker exec: ${started.reason}` });
      return;
    }
    const child = started.child;
    let stdout = '';
    const err = keepStderr(child);
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, error: `sending the dump to the database container took more than ${DUMP_TIMEOUT_MS / 60000} minutes` });
    }, tocTiming.backstopMs);
    child.stdout?.on('data', d => { if (stdout.length < TOC_MAX_CHARS) stdout += d.toString(); });
    child.stdin?.on('error', () => { /* EPIPE when the child dies first; close answers */ });
    child.on('error', err => finish({ ok: false, error: `Failed to run docker exec: ${err.message}` }));
    child.on('close', code => {
      if (code === 137 && Date.now() - startedAt >= tocTiming.inContainerSec * 1000) return finish({ ok: false, error: slow });
      if (code !== 0) return finish({ ok: false, error: `pg_restore exited with code ${code}: ${exitText(err.stderr)}` });
      finish({ ok: true, toc: stdout });
    });
    if (child.stdin) {
      input = fs.createReadStream(dumpPath);
      input.on('error', err => {
        child.kill('SIGKILL');
        finish({ ok: false, error: `Failed to read dump file: ${err.message}` });
      });
      input.pipe(child.stdin);
    }
  });
}

/** Where the restore's `-L` list is written in the database container. */
export const RESTORE_LIST_PATH = '/tmp/smdb-restore.list';

const TOC_ENTRY_NUMBER = /^(\d+);/;
// The schema's own entry, comment, ACL and label: their namespace is empty, so pg_restore -n lists none of them.
const MANAGER_SCHEMA_OWN = /^\d+; (?:2615 \d+ SCHEMA - smdb_manager |0 0 (?:COMMENT|ACL|SECURITY LABEL) - SCHEMA smdb_manager )/;
// pg_restore prints the type right after the two catalog numbers, so no name reaches that place.
const LARGE_OBJECT_DATA = /^\d+; \d+ \d+ BLOBS? /;
const LARGE_OBJECT_OWN = /^\d+; 0 0 (?:COMMENT|ACL|SECURITY LABEL) - LARGE OBJECT \d+ /;

/**
 * S2, X1: the `-L` list of the dbm_work restore, made from `pg_restore -l` (toc) and `pg_restore -l -n smdb_manager`
 * (managerToc). It leaves out the entries managerToc lists, the schema's own entries and the large objects' entries;
 * every other line stays as it is. `refused` is the detail of the refusal of the dump: an entry managerToc lists that
 * toc lacks, or a line that starts as one of the schema's own entries or a large object's comment, ACL or label and
 * holds a space past its owner's place. Both callers refuse on it.
 */
export function restoreLists(toc: string, managerToc: string): { other: string; refused: string | null } {
  const idsOf = (text: string) => text.split('\n').flatMap(line => TOC_ENTRY_NUMBER.exec(line)?.[1] ?? []);
  const manager = new Set(idsOf(managerToc));
  const listed = new Set(idsOf(toc));
  const absent = [...manager].find(id => !listed.has(id));
  if (absent !== undefined) return { other: toc, refused: unreadEntryText(absent) };
  let refused: string | null = null;
  const other = toc.split('\n').filter(line => {
    const n = TOC_ENTRY_NUMBER.exec(line);
    if (!n) return true;
    if (manager.has(n[1]) || LARGE_OBJECT_DATA.test(line)) return false;
    const lo = LARGE_OBJECT_OWN.exec(line);
    if (lo) {
      if (line.slice(lo[0].length).includes(' ')) refused ??= `entry ${n[1]} of its table of contents cannot be told apart from a large object's entry`;
      return false;
    }
    const own = MANAGER_SCHEMA_OWN.exec(line);
    if (!own) return true;
    if (line.slice(own[0].length).includes(' ')) refused ??= `entry ${n[1]} of its table of contents cannot be told apart from the manager's own schema smdb_manager`;
    return false;
  });
  return { other: other.join('\n'), refused };
}

/** The detail of the refusal of a dump whose `-n smdb_manager` table of contents lists an entry its full one lacks. */
export const unreadEntryText = (entry: string) => `pg_restore lists entry ${entry} in the manager's schema smdb_manager but not in the dump's full table of contents`;

/**
 * X1's meta read: `pg_restore --data-only -n smdb_manager -f -` in the sidecar with the dump on stdin, which opens no
 * database connection; its output is parsed while it is read and never run. A read that fails answers error; the
 * parse's answer otherwise.
 */
export function readArchiveMeta(containerName: string, dumpPath: string): Promise<MetaParse | { ok: false; error: string }> {
  return readArchiveScript(containerName, dumpPath, ['--data-only', '-n', 'smdb_manager'], `reading its smdb_manager rows took more than ${DUMP_TIMEOUT_MS / 60000} minutes`, new MetaRowsReader(validAddress));
}

/**
 * NM52: the rows of each table of a dump, counted from `pg_restore -f -` in the sidecar with the dump on stdin, which
 * opens no database connection (ArchiveCountReader); the error when the count cannot be read.
 */
export function readArchiveCounts(containerName: string, dumpPath: string): Promise<{ ok: true; counts: Record<string, number> } | { ok: false; error: string }> {
  return readArchiveScript(containerName, dumpPath, [], `counting its rows took more than ${DUMP_TIMEOUT_MS / 60000} minutes`, new ArchiveCountReader());
}

/** `pg_restore <args> -f -` in the sidecar with the dump on stdin, its output fed to reader while it is read; the reader's answer, or the error of a read that failed. */
export function readArchiveScript<R>(containerName: string, dumpPath: string, args: string[], slow: string, reader: { push(d: Buffer): void; end(): R }): Promise<R | { ok: false; error: string }> {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let settled = false;
    let input: fs.ReadStream | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: R | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      input?.destroy();
      resolve(result);
    };
    const started = startProcess('docker', ['exec', '-i', containerName, ...wholeInput(['timeout', '-s', 'KILL', String(Math.floor(DUMP_TIMEOUT_MS / 1000)),
      'pg_restore', ...args, '-f', '-'])]);
    if (!started.child) {
      finish({ ok: false, error: `Failed to run docker exec: ${started.reason}` });
      return;
    }
    const child = started.child;
    const err = keepStderr(child);
    let killed = false;
    timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      finish({ ok: false, error: slow });
    }, DUMP_TIMEOUT_MS + 30_000);
    const readerFailed = (err: unknown) => {
      finish({ ok: false, error: `Failed to read the output of pg_restore: ${err instanceof Error ? err.message : String(err)}` });
      child.kill('SIGKILL');
    };
    child.stdout?.on('data', (d: Buffer) => {
      if (settled) return;
      try { reader.push(d); } catch (err) { readerFailed(err); }
    });
    child.stdin?.on('error', () => { /* EPIPE when the child dies first; close answers */ });
    child.on('error', err => finish({ ok: false, error: `Failed to run docker exec: ${err.message}` }));
    child.on('close', code => {
      if (settled) return;
      if (killed || (code === 137 && Date.now() - startedAt >= DUMP_TIMEOUT_MS)) return finish({ ok: false, error: slow });
      if (code !== 0) return finish({ ok: false, error: `pg_restore exited with code ${code}: ${exitText(err.stderr)}` });
      try { finish(reader.end()); } catch (err) { readerFailed(err); }
    });
    if (child.stdin) {
      input = fs.createReadStream(dumpPath);
      input.on('error', err => {
        child.kill('SIGKILL');
        finish({ ok: false, error: `Failed to read dump file: ${err.message}` });
      });
      input.pipe(child.stdin);
    }
  });
}

/** Writes text to a file inside a container through `sh -c 'cat > <file>'`, the text on stdin. */
function writeInContainer(containerName: string, file: string, text: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise(resolve => {
    const started = startProcess('docker', ['exec', '-i', containerName, 'sh', '-c', `cat > ${file}`]);
    if (!started.child) return resolve({ ok: false, error: `Failed to run docker exec: ${started.reason}` });
    const child = started.child;
    const err = keepStderr(child);
    let settled = false;
    const finish = (result: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, error: `docker did not answer within ${READ_TIMEOUT_MS / 1000} s` });
    }, READ_TIMEOUT_MS);
    child.on('error', err => finish({ ok: false, error: `Failed to run docker exec: ${err.message}` }));
    child.on('close', code => finish(code === 0 ? { ok: true } : { ok: false, error: err.stderr.trim() ? lastLine(err.stderr) : `docker exec exited with code ${code}` }));
    feedStdin(child.stdin, text);
  });
}

const dbName = (db: string) => `"${db.replace(/"/g, '""')}"`;

/** Step 4's grants on the bot's database to the manager's two logins. */
function databaseGrantsSql(db: string): string {
  return `GRANT CONNECT, CREATE ON DATABASE ${dbName(db)} TO ${dbLogin.META_LOGIN}; GRANT CONNECT ON DATABASE ${dbName(db)} TO ${dbLogin.WORK_LOGIN};`;
}

/** A3's reset: step 4's database statements and grants, so settings the bot's role made cannot stop the restore. */
function databaseResetSql(db: string): string {
  const d = dbName(db);
  return `ALTER DATABASE ${d} IS_TEMPLATE false; ALTER DATABASE ${d} ALLOW_CONNECTIONS true; ALTER DATABASE ${d} CONNECTION LIMIT -1; ALTER DATABASE ${d} RESET ALL; ${databaseGrantsSql(db)}`;
}

/** A refusal after A3's reset ran says what it changed in place of "nothing was changed". */
const RESET_ONLY = "; only the database's own settings and its grants to dbm_meta and dbm_work were reset (its connection limit, its template and connection flags, its database-level settings and those grants)";

const PG_IDENT = String.raw`("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const unquoteIdent = (name: string) => (name.startsWith('"') ? name.slice(1, -1).replace(/""/g, '"') : name);
const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * The table a dump's row-security refusal names. Postgres's ERROR line names the table only; the schema comes from the
 * holder's CONTEXT line (`FROM <schema>.<table>`) or pg_dump's `Command was: COPY <schema>.<table>`, else null.
 */
function rowSecurityOf(stderr: string): RowSecurityTable | null {
  const table = /query would be affected by row-level security policy for table "([^"]+)"/.exec(stderr)?.[1];
  if (!table) return null;
  for (const m of stderr.matchAll(new RegExp(`\\b(?:FROM|COPY) ${PG_IDENT}\\.${PG_IDENT}`, 'g'))) {
    if (unquoteIdent(m[2]) === table) return { schema: unquoteIdent(m[1]), table };
  }
  return { schema: null, table };
}

/** TK-RLS's statement for a pre-restore dump that forced row security refused, the names quoted for psql and the shell. */
function rowSecurityDumpText(found: RowSecurityTable, t: { containerName: string; user: string; db: string }): string {
  const name = `${found.schema === null ? '' : `${quoteIdent(found.schema)}.`}${quoteIdent(found.table)}`;
  const sql = `SET ROLE ${quoteIdent(t.user)}; ALTER TABLE ${name} NO FORCE ROW LEVEL SECURITY`.replace(/'/g, "'\\''");
  return `row-level security is forced on ${name}, so the database cannot be dumped before the restore replaces it. `
    + `The manager has no SQL console; on this machine, run docker exec -it ${t.containerName} psql -U ${dbLogin.WORK_LOGIN} -d ${t.db} -c '${sql}', then restore again`;
}

/** The addresses table and its two functions, without this machine's row. */
function addressDdlSql(): string {
  return ADDRESS_DDL_SQL;
}

/**
 * X1's one dbm_meta transaction after the recreate: the schema (S2), the manager's tables, the dump's rows of them as
 * the parse wrote them, and SELECT on every table of the schema to dbm_work (S3).
 */
export function metaTransactionSql(rowsScript: string): string {
  return `CREATE SCHEMA smdb_manager;
GRANT USAGE ON SCHEMA smdb_manager TO PUBLIC, ${dbLogin.WORK_LOGIN};
ALTER DEFAULT PRIVILEGES IN SCHEMA smdb_manager GRANT SELECT ON TABLES TO ${dbLogin.WORK_LOGIN};
${GENERATION_SCHEMA_SQL}
${addressDdlSql()}${rowsScript}GRANT SELECT ON ALL TABLES IN SCHEMA smdb_manager TO ${dbLogin.WORK_LOGIN};
`;
}

const MANAGER_TABLES = ['generation', 'handover', 'received', 'copies', 'addresses'].map(t => `smdb_manager.${t}`);

/** The save order's tables and the list read record's in a counts file: the restore and the push never write their rows back, so neither compares them. */
export function withoutSaveOrder<T>(rows: Record<string, T>): Record<string, T> {
  const rest = { ...rows };
  for (const t of [...SAVE_ORDER_TABLES, ...LIST_READ_TABLES]) delete rest[`smdb_manager.${t}`];
  return rest;
}

/**
 * The counts a restore compares (NM18, Y1): the backup's count of smdb_manager.addresses less the rows the parse left
 * out, no entry for a manager table the backup did not hold that the manager's DDL made empty, and none for the save
 * order's tables.
 */
export function countsToCompare(recorded: Record<string, number>, restored: Record<string, number>, addressesLeftOut: number): { recorded: Record<string, number>; restored: Record<string, number> } {
  const rec = withoutSaveOrder(recorded);
  if (addressesLeftOut > 0 && 'smdb_manager.addresses' in rec) rec['smdb_manager.addresses'] -= addressesLeftOut;
  const res = withoutSaveOrder(restored);
  for (const t of MANAGER_TABLES) if (!(t in rec) && res[t] === 0) delete res[t];
  return { recorded: rec, restored: res };
}

/** A dump without a counts file: the restored counts its counts file would hold, so no manager table the dump lacks that the manager's DDL made empty, and no save order table. */
export function unrecordedCounts(restored: Record<string, number>, toc: string): Record<string, number> {
  const res = withoutSaveOrder(restored);
  for (const t of MANAGER_TABLES) {
    const held = tocHasLine(toc, new RegExp(`^\\d+; \\d+ \\d+ TABLE smdb_manager ${t.slice('smdb_manager.'.length)} `));
    if (!held && res[t] === 0) delete res[t];
  }
  return res;
}

/** Stops the named containers of an instance and asks docker again: null when none runs, else what is left or unknown. */
async function stopListedContainers(botId: string, names: string[]): Promise<string | null> {
  for (const name of names) {
    const stop = await execDocker(['stop', name]);
    if (!stop.ok) console.warn(`[FleetBackup] Could not stop ${name}: ${scrubbed(botId, lastLine(stop.stderr))}`);
  }
  const after = await containerManager.runningInstanceContainers(botId);
  if (after === null) return "docker did not answer after the stop, so the manager can't confirm they stopped";
  return after.length > 0 ? `docker still runs ${after.join(', ')} after the stop` : null;
}

/** The sharers docker runs now and their containers, each one's own database sidecar aside; null when docker did not answer for one. */
async function sharersRunning(sharing: InstanceConfig[]): Promise<{ ids: string[]; names: string[] } | null> {
  const ids: string[] = [];
  const names: string[] = [];
  for (const b of sharing) {
    const live = await containerManager.runningInstanceContainers(b.id);
    if (live === null) return null;
    if (live.length > 0) ids.push(b.id);
    names.push(...live);
  }
  return { ids, names };
}

const RESTORE_OP = 'restore';

/** The question before a dump of another store, for the bots whose data folder records another id: the restored one (own) and the others on its database. */
function otherStoreText(file: string, none: boolean, own: boolean, others: string[]): string {
  const names = others.join(', ');
  const whose = !own ? `the data folder of ${names} records` : others.length > 0 ? `the data folders of this bot and of ${names} record` : "this bot's data folder records";
  const what = none
    ? `The dump ${file} holds no store id, and ${whose} one, so the manager can't confirm that the dump is a backup of this database.`
    : `The dump ${file} comes from another install of the bot, or from before a data migration: the store id in it is not the one ${whose}.`;
  const shared = others.length > 0 ? ` (${names} also ${others.length > 1 ? 'use' : 'uses'} it)` : '';
  return `${what} Restoring it replaces everything in this bot's database${shared} with what the dump holds. After the restore the manager clears ${others.length + (own ? 1 : 0) > 1 ? 'each of those recorded store ids' : 'the recorded store id'}, so that the restored store is taken at the next start; without that the database is refused.`;
}

/** The dump's counts file, read before the restore changes anything; meta null for a moved- dump, which has none. */
function readRestoreMeta(botId: string, file: string, lane = false): { ok: true; meta: DumpMeta | null } | { ok: false; error: string } {
  const other = lane ? 'Run the main here again restores only this dump' : 'restore another dump';
  const refused = `so the manager cannot check what it restores and the restore was refused (nothing was changed); ${other}`;
  const unread = (why: string) => ({ ok: false as const, error: `The counts file of the dump ${file} could not be read (${why}), ${refused}` });
  let text: string;
  try {
    text = fs.readFileSync(path.join(backupDir(botId), `${file}.json`), 'utf-8');
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return unread(err instanceof Error ? err.message : String(err));
    if (restoreKindOf(file) === 'moved') return { ok: true, meta: null };
    return { ok: false, error: `The dump ${file} has no counts file (${file}.json), ${refused}` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return unread('it is not JSON');
  }
  const checked = validateDumpMeta(value);
  if (!checked.ok) return unread(checked.error);
  if (checked.meta.file !== file) {
    return { ok: false, error: `The counts file ${file}.json names the dump ${checked.meta.file}, so it does not describe this dump and the restore was refused (nothing was changed); ${other}` };
  }
  if (checked.meta.unfinishedPush) {
    return { ok: false, error: `The dump ${file} was taken while this database waited for a push or held one that did not finish, so the manager can't confirm that it holds the bot's whole data and the restore was refused (nothing was changed); ${other}` };
  }
  return { ok: true, meta: checked.meta };
}

const totalsOf = (counts: Record<string, number>) => ({ tables: Object.keys(counts).length, rows: Object.values(counts).reduce((a, b) => a + b, 0) });

/**
 * Restore a dump of the whole bot into its sidecar, under the bot's op lock 'restore', as a work whose chain is open from
 * the first check under that lock to its end. It runs in parts, which a caller
 * that takes the bot offline between them uses too: admitRestore (the records), replacedQuestion, databaseUp, readBackup
 * (nothing is stopped yet) and replaceData (from the first stop to the end). Refused while another lane
 * holds the database (a seed run, an op lock on an instance that shares it) or a chain of the bot is open. In order: the
 * instances that share the database are held (Start, Restart, Update and Build refuse); the bot must be in a settled
 * Maintenance or Off with its database login blocked and none of its sessions open; the dump's table of contents is read
 * (a dump on the term schema is refused) and its smdb_manager rows are read as text and parsed, never run (a dump whose
 * rows do not read as the manager's tables is refused); with replication, the database's certificate is read; the bot's
 * database on record and the dump are compared with what was read; the sharers docker
 * shows running are stopped (the bot itself only when its state is Off and it runs) and the sidecar is brought back
 * alone; the restore notice is written; write fence; the database's own settings reset; pre-restore safety dump
 * under the fence (refusing the restore if it fails); the highest claim number the database handed out kept on disk
 * (refusing when it cannot be); the restore list without smdb_manager written into the container; the notice
 * rewritten with the safety dump's name, and only once that save returned the drop and recreate of the database (pg_restore --clean cannot restore this
 * schema: the partition PK drops it emits are refused as inherited constraints and the run exits 1 even when
 * everything applied; a fresh database makes any restore error a real failure); smdb_manager, its tables and the
 * dump's rows of them written by dbm_meta in one transaction; pg_restore --exit-on-error of the chosen file as
 * dbm_work with the bot's role and the list, in the session exempted from the fence; every restored claim
 * and the claim sequence raised above the kept number, and every restored shard claim expired; fence lifted; the notice cleared only when the lift ended
 * lifted, in one save with the record of an unfinished push and of a machine that replaced this main; the other stopped
 * instances started. When the manager is told to stop, the plain restore ends before its first stop or before the drop
 * and undoes what it did; an undo over a new, empty database leaves the other instances stopped. Of a stopped sharer whose live copy alone runs, only the copy is
 * stopped, and every end of the lane starts it again. The dump's counts file is checked against the dump before anything
 * changes, and the restored tables are counted and compared with it right after pg_restore: on a difference the lane
 * still raises and lifts, but leaves a notice, keeps the other instances stopped and reports no success (a moved-
 * dump without a counts file is compared with the counts read from the dump itself, and only counted when those cannot
 * be read). The bot keeps its state and its process; it loads the restored data
 * when the operator chooses Running. A failure or an exception past the drop keeps the fence on and the instances stopped. docker's
 * stderr can quote the database URL, so the answer passes the secret filter, as do the notices and logs built from
 * stderr.
 */
export async function restoreFleetBackup(
  botId: string,
  file: string,
  choices: RestoreChoices = {}
): Promise<{ success: boolean; error?: string; warning?: string; steps: RestoreSteps; confirm?: RestoreQuestion }> {
  const result = await runFleetRestore(botId, file, null, choices).catch(throwScrubbed(botId));
  return {
    ...result,
    ...(result.confirm ? { confirm: { ...result.confirm, text: scrubbed(botId, result.confirm.text), ...(result.confirm.cancelled !== undefined ? { cancelled: scrubbed(botId, result.confirm.cancelled) } : {}) } } : {}),
    ...(result.error !== undefined ? { error: scrubbed(botId, result.error) } : {}),
    ...(result.warning !== undefined ? { warning: scrubbed(botId, result.warning) } : {}),
  };
}

/** What the operator said yes to: setting the volume of a database that cannot start aside, restoring a dump of another store, and the question about the machine that replaced this database (its text, so that a yes counts only for what it said). */
export type RestoreChoices = { setAside?: boolean; otherStore?: boolean; replaced?: string };
/**
 * The question a restore stopped at before it replaced any data; the same restore with its choice goes on. cancelled: what
 * a no leaves, when a damaged volume was already set aside or a database started for the question did not stop.
 */
export type RestoreQuestion = { kind: 'set-aside' | 'other-store' | 'replaced'; text: string; cancelled?: string };

/**
 * refusedAs, on the lane only: 'read' when the dump's counts file or table of contents could not be used, 'shape' when
 * the dump's content is one this manager does not restore; both refuse before the fence. failedAt: pg_restore failed,
 * or 'dumpRead': docker or pg_restore failed to read the dump's table of contents or smdb_manager rows. saysAgain: the
 * error already says that the next press of Run the main here again restores the dump again.
 */
export type RestoreResult = { success: boolean; error?: string; warning?: string; steps: RestoreSteps; confirm?: RestoreQuestion; refusedAs?: 'read' | 'shape'; failedAt?: 'pg_restore' | 'dumpRead'; saysAgain?: true };

/**
 * The restore of Run the main here again, under the op lock `op` and the backup slot its caller holds: the plain
 * restore's checks and steps, admitted under a hand-over to a copy without an address, with the database started past
 * the hand-over's start refusal, and every remedy naming that button.
 */
export async function restoreUnderLane(botId: string, file: string, op: string): Promise<RestoreResult> {
  const result = await runFleetRestore(botId, file, op).catch(throwScrubbed(botId));
  return {
    ...result,
    ...(result.error !== undefined ? { error: scrubbed(botId, result.error) } : {}),
    ...(result.warning !== undefined ? { warning: scrubbed(botId, result.warning) } : {}),
  };
}

/** The lane restore's clear of an unfinished push. True when no pushBroken stands afterwards. */
export const clearPushBrokenMark = async (botId: string): Promise<boolean> => await endPushBroken(botId) === null;

/** Lowers the restore record's floor to `undone`, the generation a restore wrote when it undid an unfinished push, because it can hold the pushing machine's. The error, null when it is lowered or no push is on record. */
async function lowerPushFloor(botId: string, undone: number): Promise<string | null> {
  const inst = containerManager.getBot(botId);
  const db = inst?.fleetDb;
  if (!inst || !db?.pushBroken) return null;
  const lowered = await clusterCall(db, restoreFloorLowerSql(undone, machineNameOf(inst)), true);
  if (lowered.ok) return null;
  const error = `the generation kept with the restore record could not be lowered to ${undone}: ${scrubbed(botId, lastLine(lowered.stderr))}`;
  console.error(`[Switch] ${inst.displayName || botId}: the restore finished, but the push that did not finish stays recorded (${error})`);
  return error;
}

/** The hand-over as it stands once an unfinished push ended, without its run-again target; undefined when it has none. */
function withoutRunAgainTarget(h: FleetDbHandover | undefined): FleetDbHandover | undefined {
  if (h?.runAgainGeneration === undefined) return undefined;
  const { runAgainGeneration: _target, ...rest } = h;
  return rest;
}

/** Ends the mark that tells this database's copies a push did not finish. */
async function clearReceiveMark(botId: string, db: RestoreFleetDb): Promise<void> {
  const gone = await clusterCall(db, receiveMarkClearSql(null));
  if (!gone.ok) console.error(`[Switch] ${containerManager.getBot(botId)?.displayName || botId}: the restore finished, but the mark that tells this database's copies a push did not finish could not be removed (${scrubbed(botId, lastLine(gone.stderr))}); the switch check removes it within a minute`);
}

/**
 * An unfinished push ended by a restore whose notice stands: with `undone` the restore record's floor is lowered to it
 * first, then pushBroken and a stored run-again target go in one save, then the receive mark. The error while pushBroken
 * still stands, null once it is gone.
 */
async function endPushBroken(botId: string, undone?: number): Promise<string | null> {
  const inst = containerManager.getBot(botId);
  const db = inst?.fleetDb;
  if (!inst || !db?.pushBroken) return null;
  const name = inst.displayName || botId;
  const unlowered = undone === undefined ? null : await lowerPushFloor(botId, undone);
  if (unlowered) return unlowered;
  const handover = withoutRunAgainTarget(db.handover);
  try {
    containerManager.updateInstanceFleetDbSwitch(botId, { pushBroken: null, ...(handover ? { handover } : {}) });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[Switch] ${name}: the restore finished, but the mark of an unfinished push could not be cleared (${error})`);
    return error;
  }
  await clearReceiveMark(botId, db);
  return null;
}

/** What the records refuse of a restore of a dump of this kind, else what they give it. */
function restoreGate(instance: InstanceConfig, kind: RestoreKind, lane: boolean): { error: string } | { url: string; floorRead: Extract<ReturnType<typeof readClaimFloor>, { ok: true }> } {
  // Name the real problem when the store is broken: 'no stored database URL'
  // would steer the operator toward re-provisioning instead of the repair.
  const store = envManager.getEnvVarsWithStatus(instance.id);
  if (store.corrupt) {
    return { error: 'The env store for this instance cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it before restoring a dump' };
  }
  const urlKey = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  if (urlKey && store.undecryptable.includes(urlKey)) {
    return { error: 'The stored database URL no longer decrypts (the encryption key changed?); re-enter it or restore the key before restoring a dump' };
  }
  const url = urlKey ? (store.vars[urlKey] || '').trim() : '';
  if (!url) return { error: 'Instance has no stored database URL' };

  const admission = restoreAdmissionBlock(instance, lane);
  if (admission) return { error: `${admission.refusal} (nothing was changed)` };
  const db = instance.fleetDb;
  if (!lane && kind === 'ordinary' && db?.pushBroken && db.pushBroken.generation === undefined && !db.replacedBy) {
    return { error: "A push into this database did not finish, and the generation this database had before it is not on record, so the manager can't confirm that a restore leaves this machine below the one that kept the main; press Receive a main again so that machine can push again (nothing was changed)" };
  }

  const floorRead = readClaimFloor(instance.id);
  if (!floorRead.ok) {
    return { error: `The claim floor file ${claimFloorPath(instance.id)} could not be read (${floorRead.error}), so the highest claim number the bot used before is unknown and the restore was refused (nothing was changed); repair the file, then retry` };
  }
  return { url, floorRead };
}

/** What the records refuse of a restore of an ordinary backup by the operator; null when they admit it. */
export function restoreRefusal(instance: InstanceConfig): string | null {
  const gate = restoreGate(instance, 'ordinary', false);
  return 'error' in gate ? gate.error : null;
}

/** What a restore answers of a run that did nothing yet. */
export const noSteps = (): RestoreSteps => ({
  stopped: [], preRestoreDump: null, restored: false, claimFloor: null, guildsRaised: null, claimRaisedTo: null, shardClaimsRaised: null, shardClaimsExpired: null,
  botState: null, restarted: [], generation: null, counts: null,
});

const STOPPING = 'The manager is shutting down, so the restore was refused';
const AFTER_STOP = 'restore again once it is back up';
const BEFORE_STOPS = 'The restore was refused before it stopped anything';

/** The other databases of a replaced main, read again once this one answers in the restore: its list of copies did not read for the question. */
type ReadAgain = () => Promise<{ refuse: string } | { above: number } | null>;

/** What the records give a restore that they admit. `sharing`: the bots on the database, this one with them. */
export interface RestoreAdmission {
  instance: InstanceConfig;
  fleetDb: RestoreFleetDb;
  file: string;
  dumpPath: string;
  url: string;
  floorRead: { claim: number | null; disk: number | null };
  meta: DumpMeta | null;
  sharing: InstanceConfig[];
}

/** What the bot's record says when a run begins, or begins anew on the database that took the place of a damaged one. */
interface RunRecord {
  instance: InstanceConfig;
  fleetDb: RestoreFleetDb;
  /** The database in use is the new, empty one that a set-aside made. */
  aside: boolean;
  /** The notice that stood before this restore, put back by an exit before the drop whose lift ended lifted. */
  priorNotice: RestoreNotice | null;
  priorUnsaved: RestoreNotice | null;
  standing: RestoreNotice | null;
  /** A standing notice that leaves the data in doubt is a restore that did not finish. Its dump, not this restore's, holds the database as it was. */
  earlierRestore: { file: string; asWas: AsWas } | null;
  /** The replacement the operator's yes named: the restored database goes above it, and a clean end clears its record. */
  replaced: NonNullable<InstanceConfig['fleetDb']>['replacedBy'] | null;
}

/** One restore while it runs. */
export interface RestoreRun extends RestoreAdmission, RunRecord {
  /** The lock's name: 'restore', or the lane's. */
  op: string;
  /** Run the main here again: its op and its slot are the caller's, and every remedy names that button. */
  lane: boolean;
  /** The id of the chain whose record this restore keeps. */
  chain?: string;
  choices: RestoreChoices;
  /** Told of a step of the chain that this restore comes to by itself, once the record has it. */
  onStep?: (step: 'aside' | 'backup' | 'restore' | 'return') => void;
  /** The caller stops a database that was down before, so an undo leaves it running. */
  leavesDatabase?: true;
  /** The caller ordered the bot Off for it, so no exit says that nothing was changed. */
  orderedOff?: boolean;
  /** When the new database that this restore made got the bot's Off. */
  offAt?: string;
  /** The short reason why it did not end well, for the outcome of its chain; the answer has the long text alone. */
  why?: string;
  steps: RestoreSteps;
  /** The live copies of stopped sharers, stopped by name for this restore. */
  copiesStopped: Array<{ id: string; container: string }>;
  /** The bots whose starts and orders this restore holds off. */
  held: string[];
  /** The save of the second notice returned, so the drop may have been sent. */
  dropped: boolean;
  /** The restored data stands whole and raised: only the lift and the ends are left. */
  rebuilt: boolean;
  above: number;
  readAgain: ReadAgain | null;
  /** The restore takes over any layer on the database (it replaces the data) and names itself on each. */
  owner: string;
  /** A layer another lane set after this fence, which the lifts leave on. */
  layersHeld: FenceHeld;
  fenced: boolean;
  /** What the restore's own lift of its fence ended with; null until that lift has ended. */
  lastLift: FenceLift | null;
  sidecarStartedAlone: boolean;
  /** From this restore's first notice until the drop starts, an exit owes the notice back. */
  noticeOwed: boolean;
  resetRan: boolean;
  /** The others that docker named as running, or could not confirm stopped, after this restore stopped them; null when docker said nothing of any. */
  notDown: string[] | null;
  /** Set once the restore record is upserted: a refusal puts the record back as it stood, since nothing was dropped. */
  recordToPutBack: { before: { pending: boolean; file: string } | null } | null;
}

/** What a read of the backup gives the second half of a restore. `of`: what it was read for, compared before anything stops. */
export interface PreparedRestore {
  of: { botId: string; containerName: string; volume: string; user: string; db: string; stamp: string | null };
  toc: { toc: string };
  shape: 'claims' | 'none';
  shards: { shards: boolean; clock: boolean };
  lists: { other: string };
  meta: DumpMeta | null;
  metaRows: Extract<MetaParse, { ok: true }>;
  otherStores: Array<{ bot: InstanceConfig; store: RecordedStore }>;
  cert: string | null;
}

/** The checks of the records, with no lock and no docker. `own`: the id of the chain that the restore itself opened. */
export function admitRestore(botId: string, file: string, lane: string | null, own?: string): { end: RestoreResult } | RestoreAdmission {
  const refuse = (error: string, more: Partial<RestoreResult> = {}): { end: RestoreResult } => ({ end: { success: false, error, steps: noSteps(), ...more } });
  if (containerManager.isShuttingDown()) return refuse(containerManager.SHUTDOWN_REFUSAL);
  if (file.includes('/') || file.includes('\\') || file.includes('..') || !file.endsWith('.dump')) return refuse('Invalid dump file name');

  const instance = containerManager.getBot(botId);
  const fleetDb = instance?.fleetDb;
  if (!instance || !fleetDb) return refuse((!instance && containerManager.operationFault(lane !== null)) || 'No fleet database record');

  const dumpPath = path.join(backupDir(botId), file);
  if (!fs.existsSync(dumpPath)) return refuse('Dump file not found');

  const gate = restoreGate(instance, restoreKindOf(file), lane !== null);
  if ('error' in gate) return refuse(gate.error);
  const { url, floorRead } = gate;

  const metaRead = readRestoreMeta(botId, file, lane !== null);
  if (!metaRead.ok) return refuse(metaRead.error, lane !== null ? { refusedAs: 'read' } : {});

  const open = chainRefusal(instance, own);
  if (open) return refuse(open);
  const sharing = restoreSharers(instance, url);
  if (!sharing) return refuse(`${containerManager.unlistedReason()} (nothing was changed)`);
  return { instance, fleetDb, file, dumpPath, url, floorRead, meta: metaRead.meta, sharing };
}

function runRecord(instance: InstanceConfig, fleetDb: RestoreFleetDb, lane: boolean): RunRecord {
  const priorNotice = instance.fleetRestoreError ?? null;
  const priorUnsaved = unsavedRestoreErrors.get(instance.id) ?? null;
  const standing = priorUnsaved ?? priorNotice;
  const unfinished = unfinishedRestore(standing);
  return {
    instance, fleetDb: instance.fleetDb ?? fleetDb, aside: priorNotice?.aside === true, priorNotice, priorUnsaved, standing,
    earlierRestore: unfinished ? { file: unfinished.file, asWas: unfinished.asWas } : null,
    replaced: lane ? null : instance.fleetDb?.replacedBy ?? null,
  };
}

/** A restore that the records admitted, begun: nothing is held or changed yet. */
export function restoreRun(admitted: RestoreAdmission, how: Pick<RestoreRun, 'op' | 'lane' | 'chain' | 'choices' | 'onStep' | 'leavesDatabase'>): RestoreRun {
  return {
    ...admitted, ...runRecord(admitted.instance, admitted.fleetDb, how.lane), ...how,
    steps: noSteps(), copiesStopped: [], held: [], dropped: false, rebuilt: false, above: 0, readAgain: null,
    owner: newFenceOwner('restore'), layersHeld: noneHeld(), fenced: false, lastLift: null, sidecarStartedAlone: false,
    noticeOwed: false, resetRan: false, notDown: [], recordToPutBack: null,
  };
}

/** Takes the bot's record into the run again, after a question or a set-aside. */
export function takeRecord(run: RestoreRun, instance: InstanceConfig): void {
  Object.assign(run, runRecord(instance, run.fleetDb, run.lane));
}

/** For a run with a chain: what the save of a notice writes into that chain's record. It throws when that chain is not the open one, and nothing is saved then. */
const chainSave = (run: RestoreRun, step: string, safety?: string | null) => (run.chain === undefined ? undefined : (inst: InstanceConfig): void => {
  if (!containerManager.isOpenChain(inst, run.chain!)) throw new Error(containerManager.KEPT_RECORD_CLOSED);
  inst.chain = { ...inst.chain!, step, ...(safety === undefined ? {} : { restore: { file: run.file, ...inst.chain!.restore, safety } }) };
});

/** Lists the bots of the database anew. Why they can't be taken for this restore: the list does not read, or one that the run does not hold yet is busy. */
function listOthers(run: RestoreRun): string | null {
  const sharing = restoreSharers(run.instance, run.url);
  if (!sharing) return containerManager.unlistedReason();
  run.sharing = sharing;
  for (const b of sharing) {
    if (b.id === run.instance.id || run.held.includes(b.id)) continue;
    const op = containerManager.isBotBusy(b.id);
    if (op) return `Operation '${op}' is running on ${b.displayName}, which shares this database; wait for it before restoring a dump`;
  }
  return null;
}

/** Holds the bots that the run does not hold yet: the bot and every other one of the database. */
function holdAll(run: RestoreRun, bots = run.sharing): void {
  const ids = bots.map(b => b.id).filter(id => !run.held.includes(id));
  if (ids.length === 0) return;
  containerManager.holdForDatabaseLane(ids, 'A database restore');
  run.held.push(...ids);
}

/** listOthers, and holds the others alone: the bot itself still gets orders of the restore's chain. */
export function holdOthers(run: RestoreRun): string | null {
  const refused = listOthers(run);
  if (!refused) holdAll(run, run.sharing.filter(b => b.id !== run.instance.id));
  return refused;
}

export function releaseHeld(run: RestoreRun): void {
  if (run.held.length > 0) containerManager.releaseDatabaseLane(run.held.splice(0));
}

/** Stops the bot's database alone. Why it could not, else null. */
export async function stopDatabase(run: RestoreRun): Promise<string | null> {
  const stop = await execDocker(['stop', run.fleetDb.containerName]);
  return stop.ok ? null : scrubbed(run.instance.id, lastLine(stop.stderr));
}

/** The short reason out of the two halves of a refusal. */
function shortWhy(refused: string, detail: string): string {
  const lead = refused === BEFORE_STOPS || /was not restored$/.test(refused) ? '' : refused.replace(/, (?:so (?:the restore|it) was|restore) refused$/, '');
  return lead ? `${lead}${refused === STOPPING ? ';' : ':'} ${detail}` : detail;
}

/** The words of a restore and its ends before and after the drop, which its parts share. */
const endsOf = (run: RestoreRun) => {
  const { instance: { id: botId }, fleetDb, file, steps, owner, layersHeld, lane: isLane, replaced } = run;
  // With a volume set aside, the caller adds that to the answer instead.
  const unchangedText = (words: string) => (run.aside || run.orderedOff ? '' : words);
  const laneFile = isLane ? file : null;
  const retryLift = isLane ? LANE_RETRY_LIFT : RESTORE_RETRY_LIFT;
  const againText = `press Run the main here again, which restores ${file} again`;
  // The lane's errors that carry againText, so the caller's reply says it once.
  const saysAgain = isLane ? { saysAgain: true as const } : {};
  // The lifts whose clause carries retryLift.
  const liftSaysAgain = (lift: FenceLift) => (lift === 'unknown' || lift === 'locked' || lift === 'unreloaded' || lift === 'failed' ? saysAgain : {});
  const nameOf = (id: string) => run.sharing.find(b => b.id === id)?.displayName || id;
  const stillReplaced = replaced ? `. ${replaced.machine} stays recorded as the main that replaced this database, and Running stays refused, until a restore ends without a notice or you dismiss the notice and press Keep this machine as the main` : '';
  // What this lane's notices record from its pre-restore dump step on.
  const asWas = (): AsWas => (run.earlierRestore ? run.earlierRestore.asWas : { dump: steps.preRestoreDump, file });
  // Before the drop: what is known so far, or the mark that this lane left the database as it was.
  const knownAsWas = (): NoticeExtra => (run.earlierRestore ? { asWas: run.earlierRestore.asWas }
    : steps.preRestoreDump ? { asWas: { dump: steps.preRestoreDump, file } } : { beforeDrop: true });
  // Names the dump holding the database as it was; plain when no unfinished restore came before this one.
  const backText = (plain: string): string => {
    if (!run.earlierRestore) return plain;
    const own = steps.preRestoreDump
      ? `the pre-restore dump ${steps.preRestoreDump} holds the database ${run.earlierRestore.asWas ? `the unfinished restore of ${run.earlierRestore.file} left` : 'that restore left'}`
      : 'no pre-restore dump was taken now, because the database was missing';
    const was = run.earlierRestore.asWas;
    if (!was) return `a restore of ${run.earlierRestore.file} did not finish before this one, and the manager has no record of which dump holds the database as it was before it; ${own}`;
    const inst = containerManager.getBot(botId);
    const left = was.dump && was.kept ? `, ${keptHolds(inst, was.kept, 'the partial database that restore left')}` : '';
    const partial = was.partial ? `, ${keptHolds(inst, was.partial, 'what a restore that did not finish left')}` : '';
    return `${asWasText(was, inst)}${left}${partial}, and ${own}`;
  };
  const startDatabase = () => asResult(isLane ? containerManager.startFleetDbSidecar(botId, { handedOver: true }) : containerManager.startFleetDbSidecar(botId));
  const release = () => releaseHeld(run);
  // The answer names the state after the second attempt, so the finally has no lift left to change it.
  const finalLift = async (): Promise<FenceLift> => {
    let result = await liftAndTrack(botId, fleetDb, owner, 'a restore', retryLift, BOTH_LAYERS, layersHeld);
    if (result !== 'lifted' && result !== 'held') {
      const retry = await liftAndTrack(botId, fleetDb, owner, 'a restore', retryLift, BOTH_LAYERS, layersHeld);
      // A strip that landed stays in the file, so a failed second strip does not undo it.
      const keeps: FenceLift[] = result === 'stripped' ? ['failed', 'unreloaded', 'locked', 'unknown']
        : result === 'unreloaded' ? ['failed', 'locked', 'unknown'] : [];
      if (keeps.includes(retry)) setStuck(botId, fleetDb, stuckLiftText(result, 'a restore', fleetDb.volume, retryLift), 'left');
      else result = retry;
    }
    run.fenced = false;
    run.lastLift = result;
    return result;
  };

  // The clause names each live copy that did not start again.
  const startCopies = async (): Promise<string> => {
    let left = '';
    for (const { id, container } of run.copiesStopped.splice(0)) {
      const start = await execDocker(['start', container]);
      if (start.ok) continue;
      console.error(`[FleetBackup] Could not start the live copy of ${nameOf(id)} again after the restore: ${scrubbed(id, lastLine(start.stderr))}`);
      left += `; the live copy of ${nameOf(id)} was stopped and could not be started again (start it with docker start ${container})`;
    }
    return left;
  };

  // The others that this restore stopped and did not start again.
  const othersDown = () => steps.stopped.filter(id => id !== botId && !steps.restarted.includes(id));

  // Before the drop nothing was restored: bring back the other instances that were stopped (the bot itself keeps the
  // state it is in), and stop a sidecar this lane started alone. On a new, empty database the others stay stopped: one
  // that runs would save into it.
  const undo = async (): Promise<string> => {
    const copiesLeft = await startCopies();
    release();
    const unstarted: string[] = [];
    for (const id of run.aside ? [] : othersDown()) {
      const start = await asResult(containerManager.startBot(id, { step: true }));
      if (start.success) steps.restarted.push(id);
      else unstarted.push(nameOf(id));
    }
    if (run.sidecarStartedAlone && !run.leavesDatabase && !steps.stopped.includes(botId)) {
      const left = await stopDatabase(run);
      if (left !== null) console.error(`[FleetBackup] Could not stop the database the refused restore started for ${botId}: ${left}`);
    }
    const stay = run.aside ? othersDown().filter(id => !run.notDown?.includes(id)).map(nameOf) : [];
    return (unstarted.length > 0
      ? `; these instances were stopped and could not be restarted: ${unstarted.join(', ')} (start them by hand)`
      : stay.length === 0 ? ''
      : run.notDown === null ? `; the restore stopped these bots, which use the same database, and the manager can't confirm that they are still stopped: ${stay.join(', ')}; keep them stopped while the new database is empty, and start them by hand once a backup is restored`
      : `; these bots use the same database and were left stopped, because the new database is empty: ${stay.join(', ')}; start them by hand once a backup is restored`) + copiesLeft;
  };

  // An exit before the drop: the notice that stood before this lane comes back when no layer of the fence stays on.
  // Otherwise the layer left on is added, under a new time, to a notice that left the data in doubt, or is the notice
  // in place of one that did not, or when none stood.
  // A warning for the answer when the notice could not be put back.
  const settleNotice = (cleared: FenceLift | null): string => {
    if (!run.noticeOwed) return '';
    run.noticeOwed = false;
    const { priorNotice, priorUnsaved } = run;
    const stepBack = chainSave(run, 'backup');
    if (cleared !== null && cleared !== 'lifted') {
      const prior = priorUnsaved ?? priorNotice;
      if (prior && prior.doubt !== false) {
        const earlier = noticeText(botId, prior).replace(UNSAVED_MARK, '').replace(/\.$/, '');
        keepNotice(botId, prior.file, restoreLiftNotice(`${earlier}. Then a restore of ${file} was refused before the database was dropped`, cleared, layersHeld, fleetDb.volume, false, true, undefined, laneFile), true, { asWas: prior.asWas, beforeDrop: prior.beforeDrop, aside: prior.aside, pushUndone: prior.pushUndone }, undefined, stepBack);
      } else {
        const unchanged = cleared === 'gone' ? '' : ', so its data is unchanged';
        keepNotice(botId, file, restoreLiftNotice(`Restore of ${file} was refused before the database was dropped${unchanged}`, cleared, layersHeld, fleetDb.volume, false, false, undefined, laneFile), cleared === 'gone', cleared === 'gone' ? knownAsWas() : { beforeDrop: true }, undefined, stepBack);
      }
      return '';
    }
    try {
      containerManager.updateInstanceFleetRestoreError(botId, priorNotice, stepBack);
    } catch (err) {
      console.error(`[FleetBackup] Could not put back the restore notice for ${botId}: ${err}`);
      const prior = priorUnsaved ?? priorNotice;
      if (prior) {
        unsavedRestoreErrors.set(botId, prior.text.endsWith(UNSAVED_MARK) ? prior : { ...prior, text: `${prior.text}${UNSAVED_MARK}` });
        return `; the earlier restore notice is shown, but only this manager's memory holds it: after a manager restart, the notice that this restore of ${file} had not finished stands instead`;
      }
      return '; the notice that this restore had not finished could not be removed (dismiss it on the Database screen)';
    }
    if (priorUnsaved) unsavedRestoreErrors.set(botId, priorUnsaved);
    else unsavedRestoreErrors.delete(botId);
    return '';
  };

  // The database does not come up: the question that sets its volume aside, or why there is none. `began`: this lane
  // started its container; `late`: that start only ran out of time.
  const cannotStart = async (error: string, began: boolean, late = false): Promise<RestoreResult> => {
    const offer = isLane || run.aside ? null : await (await import('./setAside')).setAsideOffer(botId, file, { own: run.chain });
    if (!offer) {
      const restarts = late ? await dockerClient.containerRestarts(fleetDb.containerName) : null;
      if (!restarts || !('ok' in restarts) || restarts.restarting || restarts.count > 0) return { success: false, error, steps };
      return isLane ? { success: false, error: `${error}. Press Run the main here again in a few minutes`, steps, ...saysAgain }
        : { success: false, error: `${error}. Its container still runs, so it may still come up: restore again in a few minutes`, steps };
    }
    // Not stopped here: a start that only takes long, such as one after a power cut, would begin anew each time.
    const left = began && await dbLogin.sidecarState(fleetDb.containerName) !== 'stopped';
    if ('why' in offer) return { success: false, error: `${error}. ${left || run.orderedOff ? (await import('./fleetSwitch')).withoutNothing(offer.why) : offer.why}`, steps };
    const tail = left ? '. Its container, which the manager started for this, was not stopped' : unchangedText('. Nothing was changed');
    return { success: false, error: `${error}${tail}`, steps, confirm: { kind: 'set-aside', text: offer.question } };
  };

  // A refusal before the fence: nothing but stopped instances and a sidecar started alone to bring back.
  const refuseBeforeFence = async (refused: string, detail: string, refusedAs?: 'read' | 'shape' | 'dumpRead'): Promise<RestoreResult> => {
    run.why = shortWhy(refused, detail);
    const note = await undo();
    const cls = !isLane || !refusedAs ? {} : refusedAs === 'dumpRead' ? { failedAt: 'dumpRead' as const } : { refusedAs };
    return { success: false, error: `${refused}${note ? '' : unchangedText(', and nothing was changed')}: ${detail}${note}`, steps, ...cls };
  };

  // Past the drop the database may be missing or partial: the read-only layer stays on and the stopped instances stay
  // down. The pg_hba layer goes, so the database is not left refusing every connection for as long as nobody restores.
  const keepFenced = async (reason: string, guards = 'a database that may be missing or partial', runningNow: string[] = []) => {
    run.why = reason;
    run.fenced = false;
    const copiesLeft = await startCopies();
    release();
    const opened = await liftOwnedFence(fleetDb, owner, { readOnly: false, hba: true }, layersHeld);
    const access = opened === 'lifted' ? '; the database is READ-ONLY and no longer refuses connections'
      : opened === 'held' ? `; the database is READ-ONLY, and ${heldText(layersHeld, 'the restore')}`
      : opened === 'stripped' || opened === 'failed' ? '; the database is READ-ONLY, and its pg_hba lines are removed from pg_hba.conf, but the running database may still refuse the bot\'s connections until it restarts'
      : opened === 'locked' ? '; the database is READ-ONLY, and its pg_hba lines could not be removed, so it also refuses every connection but the manager\'s, through a restart too'
      : opened === 'gone' ? `; the database volume ${fleetDb.volume} is gone`
      : `; the database is READ-ONLY, and docker did not answer whether the database volume ${fleetDb.volume} exists, so this manager can't confirm whether it still refuses the bot's connections`;
    const stillStopped = steps.stopped.filter(id => id !== botId && !runningNow.includes(id));
    const runs = runningNow.length > 0 ? `${runningNow.map(nameOf).join(', ')} runs now. ` : '';
    const self = steps.botState === 'off' ? 'the bot stays off' : 'the bot stays in maintenance';
    const kept = stillStopped.length > 0
      ? `, ${self}, and the other stopped instances stay stopped (${stillStopped.map(nameOf).join(', ')})`
      : ` and ${self}`;
    const back = backText(steps.preRestoreDump
      ? `the pre-restore dump ${steps.preRestoreDump} holds the database as it was`
      : 'no pre-restore dump was taken, because the database was missing');
    const again = isLane ? againText : 'with the bot in Maintenance or Off, restore a dump again';
    setStuck(botId, fleetDb, `The database is READ-ONLY: a restore of ${file} failed (${reason}), so its write fence stays on${access}; ${again} (${back})`, 'left');
    return `${reason}. ${runs}The write fence stays on${kept}, so nothing writes to ${guards}${access}; ${again}: ${back}${copiesLeft}`;
  };

  // The restore record as it stood before this restore, for an exit that dropped nothing.
  const putRecordBack = async (): Promise<void> => {
    if (!run.recordToPutBack) return;
    const back = await clusterCall(fleetDb, restoreStateBackSql(run.recordToPutBack.before), true, undefined);
    if (!back.ok) console.error(`[FleetBackup] Could not put back the restore record of ${botId} after a refused restore of ${file} (${scrubbed(botId, lastLine(back.stderr))}); a retry may read it as a restore that did not finish`);
    run.recordToPutBack = null;
  };

  // A refusal past the fence lifts it and brings back what was stopped; only then has it changed nothing.
  const refuse = async (refused: string, detail: string) => {
    run.why = shortWhy(refused, detail);
    await putRecordBack();
    const cleared = await finalLift();
    const note = await undo();
    const noticeNote = settleNotice(cleared);
    const unchanged = unchangedText(run.resetRan ? RESET_ONLY : ', and nothing was changed');
    return { success: false, error: `${refused}${note || noticeNote ? '' : unchanged}: ${detail}${liftNote(cleared, fleetDb.volume, retryLift, layersHeld, 'the restore')}${note}${noticeNote}`, steps, ...liftSaysAgain(cleared) };
  };

  return {
    unchangedText, retryLift, laneFile, againText, saysAgain, liftSaysAgain, nameOf, stillReplaced, asWas, backText, startDatabase,
    release, finalLift, startCopies, othersDown, undo, settleNotice, cannotStart, refuseBeforeFence, keepFenced, putRecordBack, refuse,
  };
};

/** For the caller of the parts, before the first stop of another bot: refuses, with everything undone that the restore did so far. */
export const refuseRestore = (run: RestoreRun, refused: string, detail: string): Promise<RestoreResult> => endsOf(run).refuseBeforeFence(refused, detail);
/** What refuseRestore undoes, for an exception. */
export const undoRestore = (run: RestoreRun): Promise<string> => endsOf(run).undo();
export const refuseStopping = (run: RestoreRun): Promise<RestoreResult> => refuseRestore(run, STOPPING, AFTER_STOP);

/** Why the backup made before the drop has too little space; null when it has enough, or the free space does not read. */
export const spaceRefusal = (run: RestoreRun): string | null => diskRefusal(run.instance.id, 'main', backupDir(run.instance.id));

/** Records the step `backup` of the chain that this restore keeps, before anything of it begins; the refusal when that cannot be saved. */
export async function beginBackupStep(run: RestoreRun): Promise<RestoreResult | null> {
  if (run.chain === undefined) return null;
  try {
    containerManager.chainStep(run.instance.id, run.chain, 'backup', run.offAt ? { orderedAt: run.offAt } : {});
  } catch (err) {
    return refuseRestore(run, 'The restore could not be recorded before the database was fenced, so the restore was refused', err instanceof Error ? err.message : String(err));
  }
  run.onStep?.('backup');
  return null;
}

/** The question about the machine that replaced this database, and the refusals before it; null when the restore goes on, with what it found in the run. */
export async function replacedQuestion(run: RestoreRun): Promise<{ end: RestoreResult } | null> {
  const { file, steps, choices } = run;
  const botId = run.instance.id;
  const replacedBy = run.instance.fleetDb?.replacedBy;
  if (!replacedBy) return null;
  // Imported here: fleetSwitch imports this module.
  const met = await (await import('./fleetSwitch')).replacedRestore(botId, file);
  if (met && 'refuse' in met) return { end: { success: false, error: met.left ? `${met.refuse}. ${met.left}` : `${met.refuse} (nothing was changed)`, steps } };
  if (met && choices.replaced !== scrubbed(botId, met.ask)) {
    const why = `${replacedBy.machine} is recorded here as the main that replaced this database`;
    return { end: {
      success: false, error: met.left ? `The dump ${file} was not restored: ${why}. ${met.left}` : `The dump ${file} was not restored, and nothing was changed: ${why}`, steps,
      confirm: { kind: 'replaced', text: met.ask, ...(met.left ? { cancelled: `Cancelled: nothing was restored. ${met.left}` } : {}) },
    } };
  }
  if (met) run.above = met.above;
  if (met?.unlisted) run.readAgain = async () => (await import('./fleetSwitch')).replacedRestore(botId, file);
  takeRecord(run, containerManager.getBot(botId) ?? run.instance);
  return null;
}

/** The bot's database runs: one that is down is started alone. */
export async function databaseUp(run: RestoreRun): Promise<{ end: RestoreResult } | null> {
  const { startDatabase, release, cannotStart } = endsOf(run);
  // 0. A restore must work on a DOWN fleet - that is exactly when it is
  // needed, and starting the whole instance first would boot the bot
  // against the bad data. Bring the database up alone when it is not up;
  // the maintenance check below reads the bot's login in it.
  if (!await isContainerRunning(run.fleetDb.containerName)) {
    const started = await startDatabase();
    if (!started.success) {
      release();
      return { end: await cannotStart(`Could not start the database for the restore: ${started.error}`, true, started.error === containerManager.DB_START_LATE) };
    }
    run.sidecarStartedAlone = true;
  }
  return null;
}

type Proven = Extract<maintenance.MaintenanceProof, { ok: true }>;

/** After a call to the database that failed: the end of the restore when it ends at every start, else null. */
export async function databaseEnds(run: RestoreRun): Promise<{ end: RestoreResult } | null> {
  const { release, cannotStart } = endsOf(run);
  if (run.lane || !await (await import('./setAside')).endsAtEveryStart(run.fleetDb)) return null;
  release();
  return { end: await cannotStart('The database keeps restarting, so nothing was restored', run.sidecarStartedAlone) };
}

/** The bot is in maintenance, read under this lane's op lock, so no state change runs until the restore ends. */
async function proveMaintenance(run: RestoreRun): Promise<{ end: RestoreResult } | { proof: Proven }> {
  const { refuseBeforeFence } = endsOf(run);
  const proof = await maintenance.requireMaintenance(run.instance.id, 'database');
  if (!proof.ok) {
    const ends = await databaseEnds(run);
    if (ends) return ends;
    return { end: await refuseBeforeFence('A restore runs only in maintenance, so it was refused', proof.error) };
  }
  run.steps.botState = proof.state;
  return { proof };
}

/** The size and the time of a file, null when it can't be read. */
function fileStamp(file: string): string | null {
  try {
    const { size, mtimeMs } = fs.statSync(file);
    return `${size} ${mtimeMs}`;
  } catch {
    return null;
  }
}

/** Reads the backup in the database's container: a backup that the bot cannot run on is refused, and another store asked about, while nothing was stopped. */
export async function readBackup(run: RestoreRun): Promise<{ end: RestoreResult } | { prepared: PreparedRestore }> {
  const { instance, fleetDb, file, dumpPath, sharing, choices, lane: isLane } = run;
  const botId = instance.id;
  const { refuseBeforeFence } = endsOf(run);
  const refused = async (...why: Parameters<typeof refuseBeforeFence>) => ({ end: await refuseBeforeFence(...why) });
  const of = { botId, containerName: fleetDb.containerName, volume: fleetDb.volume, user: fleetDb.user, db: fleetDb.db, stamp: fileStamp(dumpPath) };
  let { meta } = run;
  // Read only now: before the check above, a database that still starts up could leave its list unread again.
  const met = await run.readAgain?.();
  if (met && 'refuse' in met) return await refused(`The dump ${file} was not restored`, met.refuse);
  if (met) run.above = Math.max(run.above, met.above);

  // 2. The dump is read before anything stops: one the bot cannot run on is refused while nothing has changed.
  const toc = await readDumpToc(fleetDb.containerName, dumpPath);
  const shape = toc.ok ? dumpClaimShape(toc.toc) : null;
  if (!toc.ok || shape === null) {
    return await refused(`The dump ${file} could not be read, so the restore was refused`, toc.ok ? 'it is not a pg_dump archive' : scrubbed(botId, toc.error), toc.ok ? 'read' : 'dumpRead');
  }
  if (shape === 'terms') {
    return await refused(`The dump ${file} was taken before the bot numbered its saves by claim, so the restore was refused`,
      'it has smdb_data.guild_ownership but no smdb_data.claim_seq, and the bot does not run on that schema', 'shape');
  }
  const shards = dumpShardTables(toc.toc);
  if (shards.shards && !shards.clock) {
    return await refused(`The dump ${file} has shard claims but no claim clock, so the restore was refused`,
      'it has smdb_data.shard_claims but no smdb_data.claim_clock, and the bot creates both together', 'shape');
  }
  // The restore list is made from the table of contents, so one cut at the read cap could leave out an entry.
  if (toc.toc.length >= TOC_MAX_CHARS) {
    return await refused(`The table of contents of the dump ${file} is longer than 8 MB, so the restore was refused`, 'the restore list made from it could miss an entry', 'shape');
  }
  const managerToc = await readDumpToc(fleetDb.containerName, dumpPath, 'smdb_manager');
  if (!managerToc.ok) return await refused(`The dump ${file} could not be read, so the restore was refused`, scrubbed(botId, managerToc.error), 'dumpRead');
  const lists = restoreLists(toc.toc, managerToc.toc);
  if (lists.refused !== null) return await refused(`The dump ${file} could not be read, so the restore was refused`, lists.refused, 'shape');
  // A moved- dump has no counts file, so its rows are counted from the file itself.
  if (meta === null) {
    const counted = await readArchiveCounts(fleetDb.containerName, dumpPath);
    if (counted.ok) meta = uploadedDumpMeta(file, Date.now(), counted.counts);
    else console.warn(`[FleetBackup] Restore of ${file} on ${fleetDb.containerName}: the rows in the moved- dump could not be counted (${scrubbed(botId, counted.error)}), so the restored tables will not be compared`);
  }
  if (meta) {
    const gaps = metaTocGaps(meta.counts, toc.toc);
    if (gaps.length > 0) {
      const more = gaps.length > 5 ? `, and ${gaps.length - 5} more` : '';
      return await refused(`The counts file of the dump ${file} records tables the dump does not hold, so the restore was refused`,
        `${gaps.length} table(s) do not fit its table of contents: ${gaps.slice(0, 5).join('; ')}${more}`, 'read');
    }
  }
  // X1, Y4: the dump's smdb_manager rows are read as text and never run; the manager writes them back itself.
  const metaRows = await readArchiveMeta(fleetDb.containerName, dumpPath);
  if (!metaRows.ok && 'error' in metaRows) {
    return await refused(`The dump ${file} could not be read, so the restore was refused`, scrubbed(botId, metaRows.error), 'dumpRead');
  }
  if (!metaRows.ok) {
    return await refused(`The dump ${file} holds smdb_manager rows the manager could not read, so the restore was refused`, scrubbed(botId, metaRows.problem), 'shape');
  }
  // A store of another id is refused by the bot until the id its data folder records is cleared, so it is asked first.
  const otherStores: Array<{ bot: InstanceConfig; store: RecordedStore }> = [];
  if (!isLane) {
    const dumpStores = new Map<RecordedStore['spec'], Extract<DumpStore, { ok: true }>>();
    let none = false;
    for (const bot of sharing) {
      const recorded = await recordedStore(bot);
      if (!recorded.ok) {
        return await refused(`The manager can't confirm that the dump is a backup of ${bot.id === botId ? 'this bot' : `${bot.displayName}, which shares this database`}, so the restore was refused`, recorded.error);
      }
      if (!recorded.store) continue;
      const { spec } = recorded.store;
      let dump = dumpStores.get(spec);
      if (!dump) {
        const read = await readArchiveScript(fleetDb.containerName, dumpPath, ['--data-only', '-n', spec.schema, '-t', spec.table], 'reading its store id took more than 10 minutes', new StoreIdReader(spec));
        if (!read.ok) return await refused(`The dump ${file} could not be read, so the restore was refused`, scrubbed(botId, read.error));
        dumpStores.set(spec, dump = read);
      }
      if (sameStore(recorded.store, dump)) continue;
      otherStores.push({ bot, store: recorded.store });
      if (dump.id === null) none = true;
    }
    if (otherStores.length > 0 && !choices.otherStore) {
      const own = otherStores.some(s => s.bot.id === botId);
      const names = otherStores.filter(s => s.bot.id !== botId).map(s => s.bot.displayName);
      const text = otherStoreText(file, none, own, names);
      const whose = own ? "this bot's data folder" : `the data folder of ${names.join(', ')}`;
      const aside = run.aside ? (await import('./setAside')).asideText(instance) : null;
      return { end: {
        ...await refuseBeforeFence(`The dump ${file} was not restored`, none ? 'it holds no store id' : `it holds another store than the one ${whose} records`),
        confirm: { kind: 'other-store', text: aside ? `${aside}. ${text}` : text, ...(aside ? { cancelled: `Cancelled: nothing was restored. ${aside}.` } : {}) },
      } };
    }
  }
  // P1: this machine's own address row is written with the certificate read now, before anything changes.
  let cert: string | null = null;
  if (instance.fleetDb?.replication) {
    cert = await readCopyCert(fleetDb.containerName);
    if (!cert) {
      return await refused("This database's certificate could not be read for its address row, so the restore was refused",
        'server.crt in the database container did not read as a certificate');
    }
  }
  return { prepared: { of, toc, shape, shards, lists, meta, metaRows, otherStores, cert } };
}

/** Before a bot of a chain's restore is stopped: its id goes on the chain's record, under `copies` when docker runs nothing of it but its live copy. Why it could not be saved, else null. */
function recordStop(run: RestoreRun, id: string, list: 'stopped' | 'copies'): string | null {
  if (run.chain === undefined) return null;
  try {
    return containerManager.saveChainIf(run.instance.id, run.chain, {}, (inst) => {
      const of = { file: run.file, ...inst.chain!.restore };
      inst.chain!.restore = { ...of, [list]: [...new Set([...(of[list] ?? []), id])] };
    });
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Stops every other bot of the database that docker runs, its live copy where only that runs, and the bot itself in Off; then the database runs alone. Null when all of it is down. */
async function stopOthers(run: RestoreRun): Promise<RestoreResult | null> {
  const { steps, fleetDb } = run;
  const botId = run.instance.id;
  const { unchangedText, startDatabase, undo } = endsOf(run);
  // 3. Courtesy stop of every sharing instance docker shows running: the
  // status record can be stale either way (a crashed bot, a hand-started one).
  // The bot itself stays up in Maintenance (it answers with its message and
  // cannot write); in Off it should not run, so it is stopped under this lock.
  for (const b of run.sharing) {
    const live = await containerManager.runningInstanceContainers(b.id);
    if (live === null) {
      run.why = `docker could not say whether ${b.displayName} is running`;
      const note = await undo();
      return { success: false, error: `Docker could not say whether instance ${b.displayName} is running, so the restore was refused${note ? '' : unchangedText(' and nothing was changed')}${note}`, steps };
    }
    if (live.length === 0) continue;
    const self = b.id === botId;
    if (self && steps.botState === 'maintenance') continue;
    const copy = self ? undefined : b.fleetDbReplica?.containerName;
    const unsaved = self ? null : recordStop(run, b.id, copy && live.every(name => name === copy) ? 'copies' : 'stopped');
    if (unsaved) {
      run.why = `the manager could not record that it stops ${b.displayName}: ${unsaved}`;
      // With a list of bots that does not read, the stop itself would be refused.
      const unread = containerManager.registryFault();
      const note = await undo();
      if (unread) return { success: false, error: `Could not stop instance ${b.displayName}: ${unread.replace(/\.$/, '')}${note}`, steps };
      return { success: false, error: `The manager could not record that it stops instance ${b.displayName}, so it did not stop it and the restore was refused${note ? '' : unchangedText(' and nothing was changed')}: ${unsaved}${note}`, steps };
    }
    const stop = await asResult(self ? containerManager.stopBotInOp(botId, run.op) : containerManager.stopBot(b.id, { step: true }));
    if (!stop.success && stop.error === 'Bot is not running') {
      // Stop's gate counted none of the containers docker named here (a standby, or ones gone between the reads): they are stopped by name.
      const left = await stopListedContainers(b.id, live);
      if (copy && live.every(name => name === copy)) run.copiesStopped.push({ id: b.id, container: copy });
      else steps.stopped.push(b.id);
      if (left !== null) {
        run.notDown = [b.id];
        run.why = `could not stop ${b.displayName}: ${left}`;
        const note = await undo();
        return { success: false, error: `Could not stop instance ${b.displayName}: its record says stopped while docker ran ${live.join(', ')}, and ${left}; the restore was refused${note}`, steps };
      }
      continue;
    }
    if (!stop.success) {
      run.why = `could not stop ${b.displayName}: ${stop.error || 'no reason given'}`;
      const note = await undo();
      return { success: false, error: `Could not stop instance ${b.displayName}: ${(stop.error || 'no reason given').replace(/\.$/, '')}${note}`, steps };
    }
    steps.stopped.push(b.id);
  }

  // 4. Stopping the host took its sidecar down with the compose project;
  // bring the database back alone.
  if (!await isContainerRunning(fleetDb.containerName)) {
    const started = await startDatabase();
    if (!started.success) {
      run.why = `could not start the database for the restore: ${started.error}`;
      const note = await undo();
      return { success: false, error: `Could not start the database for the restore: ${started.error}${note}`, steps };
    }
    run.sidecarStartedAlone = true;
  }
  return null;
}

/** Why what was read does not fit what is there now: the chain's record, the bot's database on record, the backup on the disk. Null when it does, with the bot's record as it is now in the run. */
function changedSince(run: RestoreRun, { of }: PreparedRestore): string | null {
  const now = containerManager.getBot(run.instance.id);
  const db = now?.fleetDb;
  if (!now || !db) return containerManager.faultReason('the bot or its database is no longer on record');
  if (run.chain !== undefined && !containerManager.isOpenChain(now, run.chain)) return 'its record was closed while the backup was read';
  if (of.botId !== now.id || of.containerName !== db.containerName || of.volume !== db.volume || of.user !== db.user || of.db !== db.db) {
    return "the bot's database on record is not the one that the backup was read for; restore again";
  }
  if (of.stamp === null || of.stamp !== fileStamp(run.dumpPath)) return `the dump ${run.file} is not the one that was read: it changed or is gone`;
  run.instance = now;
  run.fleetDb = db;
  return null;
}

/** Replaces the data with the backup that was read: stops what uses the database, and goes on to the end of the restore. `proven`: the caller's proof that the bot is in maintenance; without one it is asked here. */
export async function replaceData(run: RestoreRun, prepared: PreparedRestore, proven?: Proven): Promise<RestoreResult> {
  const { file, dumpPath, steps, owner, layersHeld, replaced, floorRead, lane: isLane } = run;
  const botId = run.instance.id;
  const {
    retryLift, laneFile, againText, saysAgain, liftSaysAgain, nameOf, stillReplaced, asWas, backText,
    release, finalLift, startCopies, othersDown, undo, settleNotice, refuseBeforeFence, keepFenced, putRecordBack, refuse,
  } = endsOf(run);
  const { toc, shape, shards, lists, meta, metaRows, otherStores, cert } = prepared;

  try {
    if (!isLane && containerManager.isShuttingDown()) return await refuseBeforeFence(STOPPING, AFTER_STOP);
    const unfit = changedSince(run, prepared) ?? listOthers(run);
    if (unfit) return await refuseBeforeFence(BEFORE_STOPS, unfit);
    holdAll(run);
    if (!proven) {
      const asked = await proveMaintenance(run);
      if ('end' in asked) return asked.end;
    }
    const unstopped = await stopOthers(run);
    if (unstopped) return unstopped;
    const { instance, fleetDb } = run;
    const others = run.sharing.filter(b => b.id !== botId);

    // Before the fence, so a manager restart at any later point leaves a notice that refuses Running.
    const pending = (back: string) => `Restore of ${file} has not finished: if it is no longer running (the manager restarted), the database may be missing or hold a partial restore, and its write fence may still be on; ${isLane ? `press Run the main here again before choosing Running, which restores ${file} again` : 'restore a dump again before choosing Running'}${back}`;
    const unfinished = unfinishedRestore(run.standing);
    const unrecorded = saveNotice(botId, file, pending(''), true, unfinished ? { asWas: unfinished.asWas, aside: unfinished.aside } : { beforeDrop: true });
    if (unrecorded) return await refuseBeforeFence('The restore could not be recorded before the database was fenced, so the restore was refused', unrecorded);
    run.noticeOwed = true;

    // 5. Write fence: writes off
    // cluster-wide and every other session terminated, so a consumer the
    // sweep could not see cannot write under the restore.
    // ON_ERROR_STOP so a failed ALTER SYSTEM under a succeeding terminate
    // cannot read as a successful fence. fenced is set BEFORE the attempt so
    // a throw mid-fence still reaches the finally lift.
    run.fenced = true;
    const fence = await applyWriteFence(fleetDb, owner, 'any');
    if (!fence.changed || !fence.ok) run.why = `could not fence the database for the restore: ${lastLine(fence.stderr)}`;
    if (!fence.changed) {
      run.fenced = false;
      const note = await undo();
      return { success: false, error: `Could not fence the database for the restore: ${lastLine(fence.stderr)}${note}${settleNotice(null)}`, steps };
    }
    if (!fence.ok) {
      // A half-applied fence must not survive the refusal. Only a LIVE lift
      // clears it; 'stripped' cleans the persisted copy alone, so the operator
      // must hear about the read-only risk.
      const cleared = await finalLift();
      const note = await undo();
      const fenceWarning = cleared === 'lifted' ? ''
        : cleared === 'gone' || cleared === 'unknown' || cleared === 'held' ? liftNote(cleared, fleetDb.volume, retryLift, layersHeld, 'the restore')
        : cleared === 'stripped' ? '; the database may be READ-ONLY, and may still refuse the bot\'s connections, until its container restarts'
        : cleared === 'locked' ? `; the database may refuse every connection but the manager's, so the bot cannot reach it (pg_hba lines that could not be removed survive a restart; ${retryLift})`
        : cleared === 'unreloaded' ? `; the database may stay READ-ONLY (a fence that could not be lifted or stripped survives a restart; ${retryLift}), and it may refuse the bot's connections until it reloads or restarts`
          : `; the database may stay READ-ONLY (a fence that could not be lifted or stripped survives a restart; ${retryLift})`;
      return { success: false, error: `Could not fence the database for the restore: ${lastLine(fence.stderr)}${fenceWarning}${note}${settleNotice(cleared)}`, steps, ...liftSaysAgain(cleared) };
    }

    // 6. Pre-restore safety dump UNDER the fence, so it holds every write the
    // drop below removes. A MISSING database (a prior recreate failure) has
    // no data to protect and dumping it would refuse every retry, so
    // existence is probed first; an unanswerable probe still refuses.
    const exists = await readDocker(dbLogin.clusterPsql(fleetDb.containerName, `SELECT count(*) FROM pg_database WHERE datname = '${fleetDb.db.replace(/'/g, "''")}'`).args);
    if (!exists.ok) {
      return await refuse('Could not check the database before the restore, so the restore was refused', lastLine(exists.stderr));
    }
    // The claim floor: the highest claim number the live database handed out,
    // kept on disk before the drop (a retry after a failed restore probes a
    // missing or partial database), and raised over in the restored copy, so
    // a process that took its claim before the restore cannot save over it.
    const pushBroken = containerManager.getBot(botId)?.fleetDb?.pushBroken;
    // D21: an unfinished push's own pre-receive- dump without claim numbers is this database before any claim was drawn.
    const receiveUndo = shape === 'none' && pushBroken?.safetyDump === file;
    let floor: number | null = receiveUndo ? null : floorRead.claim;
    // The row in the database is the pushing machine's: the generation from before the push is written back, and the restore record keeps the pushed one, so Run the main here again and a moved- dump go above both.
    // Under a recorded replacement this machine is to be the main again, so it goes above both and above that one.
    const beforePush = !isLane && !replaced && restoreKindOf(file) === 'ordinary' ? pushBroken?.generation ?? null : null;
    const rowBeforePush: GenRow | null = !isLane && pushBroken?.generation ? { generation: pushBroken.generation, machine: machineNameOf(instance), since: null } : null;
    let liveGen = rowBeforePush;
    let ownCopies: JoinAddress[] = [];
    if (exists.stdout.trim() !== '0') {
      // A3: settings the bot's role made on its database, and grants it revoked, would stop the dump and the restore.
      const reset = await clusterCall(fleetDb, databaseResetSql(fleetDb.db), true, undefined);
      if (!reset.ok) {
        return await refuse("Could not reset the database's own settings before the restore, so the restore was refused", scrubbed(botId, lastLine(reset.stderr)));
      }
      run.resetRan = true;
      const safety = await runFleetDump(instance, PRE_RESTORE_PREFIX);
      if (!safety.success) {
        const why = scrubbed(botId, safety.error || 'unknown reason');
        lastErrors.set(familyKey(botId, 'main'), `Pre-restore dump failed: ${why}`);
        return await refuse('Pre-restore dump failed, restore refused', safety.rowSecurity ? rowSecurityDumpText(safety.rowSecurity, fleetDb) : why);
      }
      steps.preRestoreDump = safety.file || null;

      if (!receiveUndo) {
        const live = await probeClaims(fleetDb);
        if (!live.ok) return await refuse('Could not read the claim numbers before the restore, so the restore was refused', scrubbed(botId, live.error));
        if (live.shape === 'old') {
          return await refuse("The bot's database numbers its saves by term, which this manager no longer reads, so the restore was refused", 'smdb_data.guild_ownership has no claim column');
        }
        // D16, D20: under an unfinished push the live schema is the pushing machine's, and a pre-restore dump is a restore's own undo.
        if (live.shape === 'shards' && shape === 'claims' && !shards.shards && !pushBroken && !file.startsWith(PRE_RESTORE_PREFIX)) {
          return await refuse(`The dump ${file} has no shard claims, but the database has them, so the restore was refused`,
            'the database has smdb_data.shard_claims and the dump does not, and a bot that keeps its shard claims in the database does not start on data without them; a pre-restore dump is never refused for this, so a restore can be undone with the one it took');
        }
        if (live.claim !== null && (floor === null || live.claim > floor)) floor = live.claim;
      }

      const gen = await metaCall(fleetDb, GEN_READ_SQL);
      const row = gen.ok ? parseGenRow(gen.stdout) : missingTable(gen.stderr) ? null : undefined;
      if (row === undefined) {
        return await refuse("Could not read the database's generation before the restore, so the restore was refused", scrubbed(botId, gen.ok ? `it answered '${gen.stdout.trim()}'` : lastLine(gen.stderr)));
      }
      liveGen = generationBefore(row, rowBeforePush);
      // D49: a moved- restore replaces the address rows; this machine's own copies are written back after it.
      if (restoreKindOf(file) === 'moved') {
        const copies = await metaCall(fleetDb, OWN_COPIES_READ_SQL);
        if (copies.ok) ownCopies = parseAddressRows(copies.stdout);
        else console.warn(`[Switch] ${instance.displayName}: this machine's copies could not be read before the restore (${scrubbed(botId, lastLine(copies.stderr))}); they register again within an hour`);
      }
    }
    if (shape === 'none' && floor !== null) {
      return await refuse(`The dump ${file} holds no claim numbers, so the restore was refused`,
        `the bot has used claim numbers up to ${floor}, and without smdb_data.claim_seq in the dump a process that ran before the restore could save over the restored data`);
    }
    // A floor held only in memory (an earlier attempt could not write it) is written now too: past the drop, the
    // probe of a missing or partial database cannot recover it after a manager restart.
    if (floor !== null && (floorRead.disk === null || floor > floorRead.disk)) {
      const kept = await writeClaimFloor(botId, floor);
      if (kept) {
        return await refuse(`The claim floor ${floor} could not be kept on disk, so the restore was refused`,
          `${kept}; free space under ${DATA_DIR} and retry (this manager holds the number in memory until it restarts)`);
      }
    }

    // The generation before the drop, kept in the cluster's postgres database (the drop leaves it): a retry after a
    // failed restore meets a missing or partial database whose row is lower.
    const kept = await clusterCall(fleetDb, restoreStateUpsertSql(file, liveGen), true, undefined);
    const keptFloor = kept.ok ? parseGenRow(kept.stdout) : undefined;
    if (keptFloor === undefined) {
      return await refuse("The database's generation could not be kept before the drop, so the restore was refused", scrubbed(botId, kept.ok ? `it answered '${kept.stdout.trim().split('\n').pop()}'` : lastLine(kept.stderr)));
    }
    const genHere = beforePush === null ? generationBefore(liveGen, keptFloor) : rowBeforePush;
    const genBefore = replaced ? generationBefore(genHere, { generation: Math.max(replaced.generation, run.above), machine: replaced.machine, since: replaced.since }) : genHere;
    const recordBefore = parseRestoreStateBefore(kept.stdout);
    run.recordToPutBack = { before: recordBefore };
    if (!run.standing && recordBefore?.pending && unclearedRecords.get(botId) !== recordBefore.file) run.earlierRestore = { file: recordBefore.file, asWas: undefined };

    const outside = await sharersRunning(others);
    run.notDown = outside && outside.ids;
    if (outside === null) {
      return await refuse('Docker could not say whether an instance sharing the database was started during the restore, so the restore was refused', 'retry in a moment');
    }
    if (outside.names.length > 0) {
      return await refuse('An instance sharing the database was started outside the manager during the restore, so the restore was refused',
        `${outside.names.join(', ')} runs now; stop it and keep it stopped (also from CasaOS) until the restore ends, then retry`);
    }

    // S2: the list leaves every smdb_manager entry out of the dbm_work restore; the schema is dbm_meta's, made first.
    const listed = await writeInContainer(fleetDb.containerName, RESTORE_LIST_PATH, lists.other);
    if (!listed.ok) {
      return await refuse('The restore list could not be written into the database container, so the restore was refused', scrubbed(botId, listed.error));
    }

    // The notice gains the safety dump's name before the drop; without it a retry could not tell which dump holds the
    // database as it was, so nothing is dropped.
    const back = backText(steps.preRestoreDump ? `the pre-restore dump is ${steps.preRestoreDump}` : 'no pre-restore dump was taken, because the database was missing');
    // Nothing is awaited from here to the drop.
    if (!isLane && containerManager.isShuttingDown()) return await refuse(STOPPING, AFTER_STOP);
    const unnamed = saveNotice(botId, file, pending(` (${back})`), true, { asWas: asWas() }, undefined, chainSave(run, 'restore', steps.preRestoreDump));
    if (unnamed) {
      return await refuse('The restore could not record the name of its safety dump before dropping the database, so the restore was refused', scrubbed(botId, unnamed));
    }
    // From here the pending record is this restore's, not the earlier one whose clear failed.
    unclearedRecords.delete(botId);
    run.noticeOwed = false;
    run.dropped = true;
    run.onStep?.('restore');

    // 7. Drop and recreate the database under the fence. pg_restore --clean
    // cannot restore this schema (the partition PK drops it emits are refused
    // as inherited constraints and the run exits 1 even when everything
    // applied), and a fresh database makes any restore error a real failure.
    // WITH (FORCE) also kills sessions the terminate sweep raced against.
    // Physical walsenders are not connected to any database, so a streaming
    // standby just replays the swap.
    const dbIdent = `"${fleetDb.db.replace(/"/g, '""')}"`;
    const recreate = await execDocker([...dbLogin.clusterPsql(fleetDb.containerName, copyGroupEnsureSql(), { exempt: true }).args,
      '-c', `DROP DATABASE IF EXISTS ${dbIdent} WITH (FORCE)`,
      '-c', `CREATE DATABASE ${dbIdent} OWNER "${fleetDb.user.replace(/"/g, '""')}"`,
      '-c', databaseGrantsSql(fleetDb.db)]);
    if (!recreate.ok) {
      const reason = scrubbed(botId, `could not recreate the database: ${lastLine(recreate.stderr)}`);
      setRestoreError(botId, file, reason, `The database may be missing or empty, or unchanged if the drop itself failed; its write fence stays on (${back})`, asWas(), isLane);
      return { success: false, error: `Restore failed: ${await keepFenced(reason)}`, steps, ...saysAgain };
    }

    // X1: smdb_manager, its tables and the dump's rows of them, in one dbm_meta transaction before any dump code runs.
    // BEGIN and COMMIT in the script: psql commits what it read when stdin ends early under --single-transaction.
    const metaWrite = await dbLogin.runCall(fleetDb.containerName, dbLogin.metaPsql(fleetDb.containerName, fleetDb.db, `BEGIN;\n${metaTransactionSql(metaRows.script)}COMMIT;\n`, { stdin: true, exempt: true }), DUMP_TIMEOUT_MS);
    if (!metaWrite.ok) {
      const reason = scrubbed(botId, `the manager's tables could not be written (${errorLine(metaWrite.stderr)})`);
      setRestoreError(botId, file, reason, `The database holds none of the bot's data from the dump; its write fence stays on (${back})`, asWas(), isLane);
      return { success: false, error: `Restore failed: ${await keepFenced(reason)}`, steps, ...saysAgain };
    }
    const { check: badAddresses, cap: overCap } = metaRows.skipped;
    if (badAddresses + overCap > 0) {
      console.warn(`[Restore] ${instance.displayName}: left out ${badAddresses + overCap} row(s) of smdb_manager.addresses from ${file} (${badAddresses} failed the address check or were over the size limit, ${overCap} past the 1000-row cap)`);
    }

    // 8. pg_restore with the dump streamed to stdin. PGOPTIONS exempts this
    // one session from the fence; everyone else stays read-only. The
    // IN-CONTAINER timeout is load-bearing: killing the docker exec CLIENT
    // leaves the server-side pg_restore alive and fence-exempt, still writing
    // into the database after the lift below - the timeout kills the actual
    // process, and the Node timer is only the backstop behind it.
    const inContainerTimeoutSec = Math.floor(DUMP_TIMEOUT_MS / 1000);
    // R3.6: as dbm_work with the bot's role, so code in the dump runs with the bot's rights and no more.
    const restoreArgs = dbLogin.workArgs(fleetDb.containerName, fleetDb.db, 'pg_restore',
      [`--role=${fleetDb.user}`, '--no-owner', '--no-privileges', '--exit-on-error', '-L', RESTORE_LIST_PATH], { stdin: true, exempt: true });
    const pgRestore = restoreArgs.splice(restoreArgs.indexOf('pg_restore'));
    restoreArgs.push(...wholeInput(['timeout', '-s', 'KILL', String(inContainerTimeoutSec), ...pgRestore]));
    const restore = await new Promise<{ success: boolean; error?: string }>(resolve => {
      const restoreStartedAt = Date.now();
      const started = startProcess('docker', restoreArgs);
      if (!started.child) return resolve({ success: false, error: `Failed to run docker exec: ${started.reason}` });
      const child = started.child;
      const input = fs.createReadStream(dumpPath);
      const err = keepStderr(child);
      let killed = false;
      let settled = false;

      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGKILL');
      }, DUMP_TIMEOUT_MS + 30_000);

      const finish = (result: { success: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.destroy();
        resolve(result);
      };

      if (child.stdin) input.pipe(child.stdin);
      input.on('error', err => {
        child.kill('SIGKILL');
        finish({ success: false, error: `Failed to read dump file: ${err.message}` });
      });
      child.stdin?.on('error', () => { /* EPIPE when the child dies first; close handles it */ });
      child.on('error', err => finish({ success: false, error: `Failed to run docker exec: ${err.message}` }));
      child.on('close', code => {
        // 137 = the in-container timeout's KILL; the elapsed guard keeps a
        // genuine externally-killed pg_restore distinguishable.
        if (killed || (code === 137 && Date.now() - restoreStartedAt >= DUMP_TIMEOUT_MS)) {
          return finish({ success: false, error: `Restore timed out after ${DUMP_TIMEOUT_MS / 60000} minutes` });
        }
        if (code !== 0) return finish({ success: false, error: `pg_restore exited with code ${code}: ${exitText(err.stderr)}` });
        finish({ success: true });
      });
    });
    // R3.4: code in the dump ran as dbm_work, so the roles are read again before the next join code trusts them.
    dbLogin.noteLoginFault(fleetDb.containerName);

    if (!restore.success) {
      // 9. Terminate any surviving session before returning: a timed-out
      // pg_restore's server-side process is fence-exempt, and left alive it
      // would keep writing into the database.
      await execDocker(dbLogin.clusterPsql(fleetDb.containerName, "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND backend_type = 'client backend'").args);
      const reason = scrubbed(botId, restore.error || 'unknown error');
      setRestoreError(botId, file, reason, `The database may hold a partial restore; its write fence stays on (${back})`, asWas(), isLane);
      return { success: false, error: `Restore failed: ${await keepFenced(reason)}`, steps, ...saysAgain, ...(isLane ? { failedAt: 'pg_restore' as const } : {}) };
    }
    steps.restored = true;

    // Before anything else writes, the restored tables are counted and compared with the dump's counts file.
    const count = await workCall(fleetDb, COUNTS_SQL, false, restoreCountTiming.ms);
    const parsedCount = count.ok ? parseCountLines(count.stdout) : null;
    const restoredCounts = parsedCount?.ok ? parsedCount.counts : null;
    const countError = !count.ok ? scrubbed(botId, errorLine(count.stderr)) : parsedCount && !parsedCount.ok ? parsedCount.error : null;
    let countsText = '';
    if (meta && restoredCounts) {
      const counted = countsToCompare(meta.counts, restoredCounts, badAddresses + overCap);
      const compared = compareCounts(counted.recorded, counted.restored, meta.readFromFile ? UPLOADED_COUNTS : RECORDED_COUNTS);
      const fromFile = meta.readFromFile ? { fromFile: true as const } : {};
      if (compared.ok) {
        const matched = totalsOf(counted.recorded);
        steps.counts = { result: 'matched', ...matched, text: null, ...fromFile };
        console.log(`[FleetBackup] Restore of ${file} on ${fleetDb.containerName}: ${matched.tables} tables and ${matched.rows} rows match ${meta.readFromFile ? UPLOADED_COUNTS : 'its counts file'}`);
      } else {
        steps.counts = { result: 'differ', ...totalsOf(restoredCounts), text: compared.text, ...fromFile };
        countsText = compared.text;
      }
    } else if (meta) {
      steps.counts = { result: 'unread', tables: null, rows: null, text: countError };
      countsText = `the restored tables could not be counted (${countError}), so the manager can't confirm that the database holds what the backup held`;
    } else if (restoredCounts) {
      const totals = totalsOf(unrecordedCounts(restoredCounts, toc.toc));
      steps.counts = { result: 'unrecorded', ...totals, text: null };
      console.log(`[FleetBackup] Restore of ${file} on ${fleetDb.containerName}: the moved- dump has no counts file and the rows in it could not be counted, so the restored ${totals.tables} tables and ${totals.rows} rows were not compared`);
    } else {
      steps.counts = { result: 'unrecorded', tables: null, rows: null, text: countError };
      console.warn(`[FleetBackup] Restore of ${file} on ${fleetDb.containerName}: the moved- dump has no counts file, the rows in it could not be counted, and the restored tables could not be counted (${countError})`);
    }
    for (const { bot, store } of otherStores) {
      const unclear = clearRecordedStore(store);
      const who = bot.id === botId ? 'the bot' : bot.displayName;
      if (unclear) countsText = `${countsText ? `${countsText}; ` : ''}the store id ${who} recorded could not be cleared (${scrubbed(botId, unclear)}), so ${who} refuses the restored database until a restore clears it`;
      else console.log(`[FleetBackup] Restore of ${file} on ${fleetDb.containerName}: the store id ${bot.displayName} recorded was cleared; it takes the restored store at its next start`);
    }
    const doubtful = countsText !== '';
    if (doubtful) console.error(`[FleetBackup] Restore of ${file} on ${fleetDb.containerName}: ${countsText}`);
    const countsSuffix = doubtful ? `; ${countsText}` : '';

    // 10. Every restored claim and the sequence go above the floor and every restored shard claim expires, in one
    // statement; with no floor the shard claims still expire.
    if (floor !== null) {
      const raised = await raiseClaims(fleetDb, floor);
      if (!raised.ok) {
        const reason = scrubbed(botId, `the restored claim numbers could not be raised above ${floor} (${raised.error})${countsSuffix}`);
        setRestoreError(botId, file, reason, `A process of the bot that ran before the restore could save over the restored rows, so the write fence stays on (${back})`, asWas(), isLane);
        return { success: false, error: `The dump was restored, but ${await keepFenced(reason)}`, steps, ...saysAgain };
      }
      steps.claimFloor = floor;
      steps.guildsRaised = raised.guilds;
      steps.claimRaisedTo = floor + 1;
      if (raised.shards) {
        const { raised: m, expired, clock } = raised.shards;
        steps.shardClaimsRaised = m;
        steps.shardClaimsExpired = expired;
        const renumbered = m === 0 ? `no shard claim at or below ${floor}` : `${m} shard claim(s) to ${floor + 1} to ${floor + m}`;
        console.log(`[FleetBackup] Raised the claim numbers on ${fleetDb.containerName} above ${floor}: ${raised.guilds.length} guild(s) to ${floor + 1}, ${renumbered}, ${expired} shard claim(s) expired at the restored claim clock ${clock}, claim_seq to ${raised.seq}`);
      } else {
        console.log(`[FleetBackup] Raised the claim numbers on ${fleetDb.containerName} above ${floor}: ${raised.guilds.length} guild(s) to ${floor + 1}, claim_seq to ${raised.seq}`);
      }
    } else {
      const capped = await capClaims(fleetDb);
      if (!capped.ok) {
        const reason = scrubbed(botId, capped.unread
          ? `whether the restored database holds shard claims could not be read (${capped.error})`
          : `the restored shard claims could not be expired (${capped.error})`) + countsSuffix;
        setRestoreError(botId, file, reason, capped.unread
          ? `The manager can't confirm that no restored shard claim is left live, so the write fence stays on (${back})`
          : `A process named in a restored shard claim could keep that shard, so the write fence stays on (${back})`, asWas(), isLane);
        return { success: false, error: `The dump was restored, but ${await keepFenced(reason)}`, steps, ...saysAgain };
      }
      if (capped.expired !== null) {
        steps.shardClaimsExpired = capped.expired;
        console.log(`[FleetBackup] Expired ${capped.expired} restored shard claim(s) on ${fleetDb.containerName} at the restored claim clock ${capped.clock}; no claim number was raised (none was used before)`);
      }
    }

    // The generation: raised above both the row before the drop and the restored row, or the one from before an unfinished push.
    const genWrite = await writeRestoredGeneration(instance, fleetDb, file, genBefore, beforePush, ownCopies, cert);
    if (!genWrite.ok) {
      const reason = scrubbed(botId, `the generation row could not be written back (${genWrite.error})${countsSuffix}`);
      setRestoreError(botId, file, reason, `Bots may take another database of this bot for the main while this one shows the dump's older generation, so the write fence stays on (${back})`, asWas(), isLane);
      return { success: false, error: `The dump was restored, but ${await keepFenced(reason)}`, steps, ...saysAgain };
    }
    steps.generation = genWrite.generation;

    // An instance started meanwhile (a CasaOS tile click) read the database while it was dropped and rebuilt.
    const startedMeanwhile = await sharersRunning(others);
    if (startedMeanwhile === null || startedMeanwhile.names.length > 0) {
      const reason = (startedMeanwhile === null
        ? "docker could not say whether an instance sharing the database was started during the restore, so the manager can't confirm that none read it while it was rebuilt"
        : `${startedMeanwhile.names.join(', ')} was started outside the manager during the restore and may act on what it read while the database was rebuilt; stop it`) + countsSuffix;
      setRestoreError(botId, file, reason, `The dump was restored, but the write fence stays on so nothing writes from what was read mid-restore (${back})`, asWas(), isLane);
      return { success: false, error: `The dump was restored, but ${await keepFenced(reason, 'the restored database from what was read mid-restore', startedMeanwhile?.ids)}`, steps, ...saysAgain };
    }

    // 11. Lift the fence BEFORE the notice clear and the starts: the notice
    // stands until the database is writable again, and the instances come
    // back to a writable database. 'stripped' cleans only the persisted copy:
    // the LIVE cluster stays read-only until its container restarts.
    run.rebuilt = true;
    const lift = await finalLift();
    if (lift !== 'lifted') {
      console.error(`[FleetBackup] Restore fence on ${fleetDb.containerName}: ${lift === 'stripped'
        ? 'live lift failed; auto.conf and pg_hba.conf stripped, the database stays fenced until its container restarts'
        : lift === 'gone' ? `live lift failed and the volume ${fleetDb.volume} is gone`
        : lift === 'unknown' ? `live lift failed and docker did not answer whether the volume ${fleetDb.volume} exists`
        : lift === 'locked' ? 'the pg_hba lines could not be removed live or from the volume'
        : lift === 'unreloaded' ? 'the read-only setting could not be lifted or stripped; the pg_hba lines are out of pg_hba.conf but the reload failed'
        : lift === 'held' ? 'a layer another lane owns was left on'
        : 'could not be lifted or stripped'}`);
    }
    const copiesLeft = await startCopies();
    release();

    lastErrors.delete(familyKey(botId, 'main'));
    // After a difference or an unread count the other instances stay stopped and the notice refuses Running.
    const stayStopped = steps.stopped.filter(id => id !== botId).map(nameOf);
    const doubtBack = backText(steps.preRestoreDump
      ? `the pre-restore dump ${steps.preRestoreDump} holds the database as it was`
      : 'no pre-restore dump was taken, because the database was missing');
    let noticeWarning = '';
    let pushWarning = '';
    // The lifts whose notice offers a dismissal that keeps the restored data.
    const pushUndone = pushBroken && !isLane && (lift === 'lifted' || lift === 'stripped' || lift === 'held') ? { pushUndone: genWrite.generation } : {};
    let pushCleared = true;
    const stillBroken = `The push is still recorded as not finished, so the next press of Run the main here again restores ${file} again (${doubtBack})`;
    if (doubtful && lift === 'lifted') {
      const stoppedClause = stayStopped.length > 0 ? `, and the other instances stopped for the restore stay stopped (${stayStopped.join(', ')})` : '';
      if (isLane) {
        const ends = {
          cleared: `Running and Run the main here again are refused while this notice stands: dismiss it to keep the restored data (${doubtBack}); the next press of Run the main here again then ends the hand-over without restoring again. To restore ${file} again or another dump instead, dismiss this notice and run the main here again first, then restore with the bot in Maintenance or Off`,
          still: `Running stays refused while the hand-over is recorded. ${stillBroken}`,
        };
        const saved = keepNotice(botId, file, `Restore of ${file} ran, but ${countsText}. The bot's login stays blocked, so the bot writes nothing${stoppedClause}`, true, { asWas: asWas(), ends });
        // A8, A12: the next press asks only once the notice that gates it is in the registry.
        pushCleared = saved && await clearPushBrokenMark(botId);
      } else {
        keepNotice(botId, file, `Restore of ${file} ran, but ${countsText}. The bot's login stays blocked, so the bot writes nothing${stoppedClause}. Running is refused until you restore a dump again (${doubtBack}) or dismiss this notice to keep the restored data${stillReplaced}`, true, { asWas: asWas(), ...pushUndone });
      }
    } else if (doubtful) {
      keepNotice(botId, file, `${restoreLiftNotice(`Restore of ${file} ran (${countsText})`, lift, layersHeld, fleetDb.volume, true, false, doubtBack, laneFile)}${stillReplaced}`, true, { asWas: asWas(), ...pushUndone });
    } else if (lift === 'lifted') {
      // Lowered before the save: a cut between the two leaves the notice and the push on record.
      const unlowered = beforePush === null ? null : await lowerPushFloor(botId, genWrite.generation);
      unsavedRestoreErrors.delete(botId);
      let cleared = true;
      let pushEnded = false;
      const toReturn = chainSave(run, 'return');
      try {
        containerManager.updateInstanceFleetRestoreError(botId, null, (inst) => {
          toReturn?.(inst);
          const db = inst.fleetDb;
          if (!db) return;
          if (replaced) delete db.replacedBy;
          if (unlowered !== null || !db.pushBroken) return;
          delete db.pushBroken;
          const handover = withoutRunAgainTarget(db.handover);
          if (handover) db.handover = handover;
          pushEnded = true;
        });
      } catch (err) {
        cleared = false;
        run.why = `the notice that this restore had not finished could not be cleared: ${err instanceof Error ? err.message : String(err)}`;
        console.error(`[FleetBackup] Could not clear the restore notice for ${botId}: ${err}`);
        noticeWarning = '; the notice that this restore had not finished could not be cleared (dismiss it on the Database screen)';
        if (pushUndone.pushUndone !== undefined) {
          const saved = keepNotice(botId, file, `Restore of ${file} finished, but its notice could not be cleared, so the push that did not finish is still recorded and Running is refused. Dismiss this notice to keep the restored data and end the record of that push`, false, pushUndone);
          noticeWarning = `; the notice of this restore could not be cleared, so the push that did not finish is still recorded and Running stays refused: dismiss the notice on the Database screen, which keeps the restored data and ends the record of that push${saved ? '' : `. The notice is not saved: once the manager restarts, a dismissal no longer ends that record, so restore ${file} again then`}`;
        }
      }
      if (cleared) {
        run.onStep?.('return');
        const done = await clusterCall(fleetDb, RESTORE_STATE_CLEAR);
        if (done.ok) unclearedRecords.delete(botId);
        else {
          unclearedRecords.set(botId, file);
          console.error(`[FleetBackup] Could not mark the restore of ${file} finished for ${botId}'s copies (${scrubbed(botId, lastLine(done.stderr))}); the switch check marks it within a minute`);
        }
        if (pushEnded) await clearReceiveMark(botId, fleetDb);
        if (unlowered !== null) pushWarning = `; the push that did not finish stays recorded (${unlowered}), so Running stays refused: restore ${file} again`;
        else if (replaced) steps.replacedEnded = replaced.machine;
      } else noticeWarning += stillReplaced;
    } else {
      keepNotice(botId, file, `${restoreLiftNotice(`Restore of ${file} ran`, lift, layersHeld, fleetDb.volume, true, false, undefined, laneFile)}${stillReplaced}`, lift === 'gone', lift === 'gone' ? { asWas: asWas() } : pushUndone);
    }

    const liftWhy = lift === 'lifted' ? '' : restoreLiftClause(lift, layersHeld, fleetDb.volume, true, retryLift);
    if (liftWhy || doubtful) run.why = [countsText, liftWhy].filter(Boolean).join(', and ');
    if (doubtful) {
      const handStart = `${stayStopped.length > 0 ? `. The other instances stopped for the restore stay stopped (${stayStopped.join(', ')}); start them by hand once the data is settled` : ''}${copiesLeft}`;
      if (lift === 'lifted') {
        const self = steps.botState === 'off' ? 'The bot stays off' : 'The bot stays in maintenance';
        if (isLane && !pushCleared) return { success: false, error: `The dump ${file} was restored, but ${countsText}. ${self}, and Running stays refused while the hand-over is recorded. ${stillBroken}${handStart}`, steps, saysAgain: true };
        if (isLane) return { success: false, error: `The dump ${file} was restored, but ${countsText}. ${self}, and Running and Run the main here again are refused while the notice on the Database screen stands: dismiss it to keep the restored data (${doubtBack}), then press Run the main here again, which ends the hand-over without restoring again. To restore ${file} again or another dump instead, do the same, then restore with the bot in Maintenance or Off${handStart}`, steps };
        return { success: false, error: `The dump ${file} was restored, but ${countsText}. ${self}, and Running is refused while the notice on the Database screen stands: restore a dump again (${doubtBack}), or dismiss the notice to keep the restored data${stillReplaced}${handStart}`, steps };
      }
      const keep = isLane ? `${againText} (${doubtBack})` : `restore a dump again (${doubtBack}), or dismiss the notice on the Database screen to keep the restored data`;
      const way = lift === 'stripped' && !isLane ? `${capitalized(keep)} and then start or restart the bot`
        : lift === 'held' ? `Once the fence is lifted, ${keep}`
        : lift === 'gone' ? (isLane ? `Press Run the main here again, which restores ${file} again` : 'With the bot in Maintenance or Off, restore a dump again')
        : isLane ? `Press Run the main here again, which restores ${file} again (${doubtBack})` : `Restore a dump again (${doubtBack})`;
      return { success: false, error: `${lift === 'gone' ? 'The restore ran' : 'Restored'}, but ${countsText}, and ${restoreLiftClause(lift, layersHeld, fleetDb.volume, true, retryLift)} (see manager logs). ${way}${stillReplaced}${handStart}`, steps, ...saysAgain };
    }

    // 12. Start the other instances stopped in step 3; the bot itself keeps its state.
    const unstarted: string[] = [];
    for (const id of steps.stopped) {
      if (id === botId) continue;
      const start = await asResult(containerManager.startBot(id, { step: true }));
      if (start.success) steps.restarted.push(id);
      else {
        unstarted.push(nameOf(id));
        console.error(`[FleetBackup] Failed to restart ${nameOf(id)} after restore: ${scrubbed(botId, start.error || 'unknown error')}`);
      }
    }
    const startWarning = `${unstarted.length > 0 ? `; these instances were stopped and could not be restarted: ${unstarted.join(', ')} (start them by hand)` : ''}${copiesLeft}`;

    if (lift !== 'lifted') return { success: false, error: `${lift === 'gone' ? 'The restore ran' : 'Restored'}, but ${restoreLiftClause(lift, layersHeld, fleetDb.volume, true, retryLift)} (see manager logs)${startWarning}${stillReplaced}`, steps, ...liftSaysAgain(lift) };
    const warning = `${run.earlierRestore ? `; ${doubtBack}` : ''}${noticeWarning}${pushWarning}${startWarning}`;
    return { success: true, ...(warning ? { warning: warning.slice(2) } : {}), steps };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    run.why = scrubbed(botId, message);
    const orLogged = (step: Promise<string>, what: string) => step.catch((again): null => {
      console.error(`[FleetBackup] ${what}: ${scrubbed(botId, String(again))}`);
      return null;
    });
    const stillDown = () => (othersDown().length > 0 ? `; the restore stopped these bots and did not start them again: ${othersDown().map(nameOf).join(', ')}` : '');
    let left: string;
    if (run.fenced && run.dropped && !run.rebuilt) {
      // Partial data stays read-only: a bot that runs on it would save into it.
      const reason = scrubbed(botId, message);
      const kept = await orLogged(keepFenced(reason), `The database of ${botId} stays READ-ONLY after a restore that broke off, and its pg_hba lines could not be removed`);
      left = kept === null ? stillDown() : kept.slice(reason.length);
    } else {
      if (!run.dropped) await orLogged(putRecordBack().then(() => ''), `The restore record of ${botId} could not be put back after a restore that broke off`);
      // The leftover-lift attempt must finish before the busy gate opens, or a
      // retry's fresh fence could be dissolved by this stale lift mid-restore.
      const lifted = await orLogged((async () => {
        const leftover = run.fenced ? await liftAndTrack(botId, run.fleetDb, owner, 'a restore', retryLift, BOTH_LAYERS, layersHeld) : run.lastLift;
        return `${leftover ? liftNote(leftover, run.fleetDb.volume, retryLift, layersHeld, 'the restore') : ''}${settleNotice(leftover)}`;
      })(), `The write fence of ${botId} may still be on after a restore that broke off`);
      const back = await orLogged(run.dropped ? startCopies() : undo(), `What a restore of ${botId} that broke off had stopped could not be started again`);
      left = `${lifted ?? '; the write fence may still be on'}${back ?? ''}${run.dropped || back === null ? stillDown() : ''}`;
    }
    const told = `${scrubbed(botId, message)}${scrubbed(botId, left)}`;
    throw told === message ? err : new Error(told, { cause: err });
  } finally {
    release();
  }
}

async function runFleetRestore(botId: string, file: string, lane: string | null = null, choices: RestoreChoices = {}): Promise<RestoreResult> {
  if (lane !== null) {
    const ofLane = admitRestore(botId, file, lane);
    return 'end' in ofLane ? ofLane.end : restoreLocked(restoreRun(ofLane, { op: lane, lane: true, choices: {} }));
  }
  const op = containerManager.isBotBusy(botId);
  // The chain of a restore that runs now is no reason of its own: the lock below names it.
  const admitted = admitRestore(botId, file, null, op === RESTORE_OP ? containerManager.getBot(botId)?.chain?.id : undefined);
  if ('end' in admitted) return admitted.end;
  // No await between this check and the lock, so no other op can take the bot in between.
  if (op) return { success: false, error: `Operation '${op}' is running on this bot; wait for it before restoring a dump (nothing was changed)`, steps: noSteps() };
  return restoreAsWork(admitted, choices, restoreInPlace);
}

/** The whole restore of the present route, under the lock of its chain: the bot gets no order. */
async function restoreInPlace(run: RestoreRun): Promise<RestoreResult> {
  const { steps, choices, file } = run;
  const botId = run.instance.id;
  const asked = await replacedQuestion(run);
  if (asked) return asked.end;
  // Imported here: setAside imports this module.
  const setAside = await import('./setAside');
  if (choices.setAside || run.aside) {
    if (containerManager.isShuttingDown()) {
      run.why = shortWhy(STOPPING, AFTER_STOP);
      return { success: false, error: `${STOPPING}, and nothing was changed: ${AFTER_STOP}${run.aside ? `. ${setAside.asideText(run.instance)}` : ''}`, steps };
    }
    if (busy.has(botId)) return { success: false, error: 'A backup operation is already in progress', steps };
    try {
      containerManager.chainStep(botId, run.chain!, 'aside');
    } catch (err) {
      const unread = containerManager.operationFault();
      if (unread) return { success: false, error: unread, steps };
      return { success: false, error: `The restore could not be recorded, so nothing was changed: ${err instanceof Error ? err.message : String(err)}${run.aside ? `. ${setAside.asideText(run.instance)}` : ''}`, steps };
    }
    run.onStep?.('aside');
    busy.add(botId);
    let stopped: string | null;
    try {
      stopped = await setAside.prepareNewDatabase(botId, file, choices.setAside === true, RESTORE_OP, run.chain);
    } finally {
      busy.delete(botId);
    }
    if (stopped) return { success: false, error: stopped, steps };
    const bots = containerManager.listedBots();
    if (!bots) return { success: false, error: `The list of bots stopped reading before the restore began, so nothing was restored: ${containerManager.faultReason('it reads again now')}. Restore a dump again to go on`, steps };
    const fresh = bots.find(b => b.id === botId);
    if (!fresh) return { success: false, error: 'The bot is no longer on record, so nothing was restored', steps };
    takeRecord(run, fresh);
    run.offAt = fresh.maintenance?.orderedAt;
  }
  const result = await restoreLocked(run);
  // The notice loses its aside mark just before the drop, so it still stands only when nothing was restored.
  const after = containerManager.getBot(botId);
  return after && !result.success && setAside.asideOpen(after) ? { ...result, error: `${result.error}. ${setAside.asideText(after)}` } : result;
}

/** The parts of a restore for a caller that gives the bot no order: the present route and the lane. */
async function restoreLocked(run: RestoreRun): Promise<RestoreResult> {
  const { steps } = run;
  const botId = run.instance.id;
  const { unchangedText, release } = endsOf(run);
  const refused = listOthers(run);
  if (refused) return { success: false, error: `${refused}${unchangedText(' (nothing was changed)')}`, steps };
  if (!run.lane) {
    if (busy.has(botId)) return { success: false, error: 'A backup operation is already in progress', steps };
    busy.add(botId);
  }
  holdAll(run);
  try {
    const down = await databaseUp(run);
    if (down) return down.end;
    const guard = await proveMaintenance(run);
    if ('end' in guard) return guard.end;
    const read = await readBackup(run);
    if ('end' in read) return read.end;
    const unrecorded = await beginBackupStep(run);
    if (unrecorded) return unrecorded;
    return await replaceData(run, read.prepared, guard.proof);
  } finally {
    release();
    if (!run.lane) busy.delete(botId);
  }
}

/**
 * O9's write after the restore, in the session exempt from the fence: a raise above both the generation the database
 * had before the drop and the restored row, with this machine's name. An ordinary backup owes no switch notice, which
 * is recorded before the raise, except where another database had replaced this one: the main moves back then. A backup
 * made for a move also cuts the address rows to this machine's own. With replication, every kind writes this machine's own address row with cert, read before the fence (Q2, P1).
 * `beforePush` is the generation this database had before a push that did not finish: a dump at or below it is written at that
 * generation and not one above, because the machine that kept the main can hold the very next one.
 */
async function writeRestoredGeneration(instance: InstanceConfig, fleetDb: RestoreFleetDb, file: string, before: GenRow | null, beforePush: number | null, ownCopies: JoinAddress[], cert: string | null): Promise<{ ok: true; generation: number } | { ok: false; error: string }> {
  const kind = restoreKindOf(file);
  const repl = instance.fleetDb?.replication;
  if (repl && !cert) return { ok: false, error: "this database's certificate could not be read for its address row" };
  const read = await metaCall(fleetDb, GEN_READ_SQL);
  const restored = read.ok ? parseGenRow(read.stdout) : missingTable(read.stderr) ? null : undefined;
  if (restored === undefined) return { ok: false, error: read.ok ? `the restored row read back as '${read.stdout.trim()}'` : lastLine(read.stderr) };
  const machine = machineNameOf(instance);
  const raised = generationAfterRestore(before, restored, machine, new Date().toISOString());
  const target = beforePush !== null && (restored?.generation ?? 0) <= beforePush ? { ...raised, generation: Math.max(beforePush, 1) } : raised;
  // Decision 7: the raise rewrites the save order with the record's id at the new generation, reason 'restore'.
  const orderId = maintenance.declaresSaveOrder(instance) ? (instance.maintenance?.fleet?.orderId ?? maintenance.newOrderId()) : null;
  const own = `${repl && cert ? addressTableSql(repl.publicHost, repl.hostPort, cert, machine) : ''}${orderId ? restoreOrderSql({ user: fleetDb.user, orderId, message: instance.maintenance?.message ?? '' }) : ''}`;
  let sql: string;
  if (kind === 'ordinary') {
    if (!instance.fleetDb?.replacedBy) {
      try {
        containerManager.updateInstanceFleetDbSwitch(instance.id, { switchNotice: { generation: target.generation, machine, since: null, state: 'not-owed' } });
      } catch (err) {
        console.error(`[Switch] ${instance.displayName}: the manager could not record that this restore owes no switch notice (${err instanceof Error ? err.message : String(err)}); the bot may post one for generation ${target.generation}`);
      }
    }
    sql = raiseSql(machine, target.generation, own);
  } else {
    sql = raiseSql(machine, target.generation, `${cutAddressesSql(repl ? { host: repl.publicHost, port: repl.hostPort } : null)}${own}${copiesInsertSql(ownCopies)}`);
  }
  const write = await metaCall(fleetDb, sql, true, undefined);
  if (!write.ok) return { ok: false, error: lastLine(write.stderr) };
  if (orderId) maintenance.noteRestoredOrder(instance.id, orderId);
  return { ok: true, generation: target.generation };
}

/**
 * Start the fleet backup scheduler.
 */
export function startFleetBackupScheduler(): void {
  if (intervalHandle) return;

  console.log(`[FleetBackup] Started (tick: ${TICK_INTERVAL_MS / 1000}s)`);
  schedulerStartedAt = Date.now();
  sweepUnfinished();
  try {
    backupCheck.recoverInterruptedTests();
  } catch (err) {
    console.error('[FleetBackup] The test restores a restart cut short could not be read:', err);
  }
  orphansRemoved = backupCheck.removeOrphanThrowaways().catch(err => {
    console.error('[FleetBackup] Test-restore leftover removal error:', err);
  });

  try {
    loadStuckFences();
  } catch (err) {
    console.error('[FleetBackup] The saved write fence warnings could not be read:', err);
  }
  seedStuckFences().catch(err => {
    console.error('[FleetBackup] Stuck-fence seed error:', err);
  });

  intervalHandle = setInterval(() => {
    if (!containerManager.registryFault()) {
      try { fleetReplica.retryHeldSeedRecords(); } catch (err) { console.error('[FleetBackup] Held seed record retry error:', err); }
    }
    if (tickRunning) return;
    tickRunning = true;
    runFleetBackupTick().catch(err => {
      console.error('[FleetBackup] Tick error:', err);
    }).finally(() => { tickRunning = false; });
  }, TICK_INTERVAL_MS);
}

/**
 * Stop the fleet backup scheduler.
 */
export function stopFleetBackupScheduler(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log('[FleetBackup] Stopped');
  }
}
