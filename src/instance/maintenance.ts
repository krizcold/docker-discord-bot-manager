/**
 * The maintenance tool: one state per bot (Running, Maintenance or Off) and the owner's message. Maintenance calls
 * the bot's `maintenance` hook, then blocks the bot's database role and ends its sessions; Off does the same and
 * stops the bot; Running reverses it (login first, then the hook). Every order is recorded as an intent before it
 * acts and settles only once its effect reads back.
 */
import * as containerManager from '../docker/containerManager';
import * as envManager from '../env/manager';
import { findAppCapabilities } from '../config/appCapabilities';
import { readDatabaseUrl } from '../config/databaseUrl';
import { callAppHook, AppHookResult, CUT_REASON } from './appHookClient';
import * as dbLogin from './dbLogin';
import { postgresBackend } from './dataPlace';
import { READ_ONLY_REASON } from './dbImagePin';
import * as fleetBackup from './fleetBackup';
import { destroyLaneWayOut, fenceOwnerLane, fenceOwnerText, keepWayOut } from './fleetBackupGuards';
import { randomBytes } from 'crypto';
import {
  CLAIM_CLOCK_READ_SQL, hasSwitchMark, parseClaimClock, parseSaveOrderWritten, parseSaveRows, runningOpenSql, SAVE_READ_SQL, saveOrderSql, SaveOrderWritten,
  SaveRows, startsFromOff, switchStateRefusal, waysClause,
} from './switchSql';
import { BotRunState, InstanceConfig, MaintenanceHeld, MaintenanceRecord, MaintenanceSaveOrder, MigrateTo, SaveVerdictKind } from '../types';

export type MaintenanceKind = 'database' | 'copy' | 'external' | 'json' | 'none';
export type PlanStep = 'hook' | 'db-up' | 'order' | 'acks' | 'block' | 'end-sessions' | 'final' | 'stop' | 'db-up-alone' | 'open' | 'start' | 'hook-wait';
export type OrderResult = { settled: boolean; text: string };
/**
 * What the holder of the lock gets beside the result of its order. `why`: the reason of an order that did not settle.
 * `warning`: what the starts of this pass warned of. `ran`: the app ran when the order began, so the order started
 * nothing. `runs`: what docker said of the app when the order ended, null when it did not answer. `stays`: the bot took the
 * order, and it stays in maintenance or can't confirm that it left. `start`: the result of the start inside an order that was
 * given with `app`.
 */
export type OrderEnd = { why?: string; warning?: string; ran: boolean; runs: boolean | null; stays?: string; start?: containerManager.LaneResult };
/**
 * How the holder of the lock wants its order run. `app` 'start': the order starts a bot that is down, from Maintenance too;
 * 'leave': it starts none, from Off neither, and does not wait for the hook of one that is down. `commit`: what the builds
 * of the order build. `at`: the time the record gets as orderedAt.
 */
export interface OrderInOp { app?: 'start' | 'leave'; commit?: string; at?: string }
export type Admission = { accepted: true } | { accepted: false; status: number; error: string };
export type MaintenanceProof =
  | { ok: true; state: 'maintenance' | 'off'; enforcement: 'database' | 'hook' | 'stopped'; botConfirmed: boolean; held?: MaintenanceHeld }
  | { ok: false; error: string };

export const MESSAGE_MAX = 1500;
export const MAINTENANCE_TIMING = {
  hookMs: 30_000,
  hookWaitMs: 120_000,
  hookWaitTryMs: 10_000,
  hookWaitPauseMs: 2_000,
  sessionPauseMs: 1_000,
  reconcileMs: 30_000,
  ackPollMs: 1_000,
  ackWaitMs: 60_000,
};

const OP = 'maintenance';
const STATES: BotRunState[] = ['running', 'maintenance', 'off'];
export const NAME: Record<BotRunState, string> = { running: 'Running', maintenance: 'Maintenance', off: 'Off' };

const R1 = 'State must be running, maintenance or off';
const R2 = `The maintenance message is longer than ${MESSAGE_MAX} characters`;
const R7 = 'This app declares no lifecycle hooks, so the manager cannot put it into maintenance; Off stops it';
const R8 = "The env store for this instance cannot be read, so the manager can't tell which database the bot uses; nothing was changed";
const R9 = 'The bot is stopped, and it enters maintenance only through its own answer. Start it, then choose Maintenance; nothing was changed';
const R10 = 'The bot did not confirm it saved maintenance before it was turned off, so starting it would run its modules until it answers. Choose Running, then Maintenance; nothing was changed';
const R11 = 'Docker did not say whether the bot is running, so nothing was changed; retry in a moment';
const R12 = (err: string) => `The state change was not recorded, so nothing was changed: ${err}`;
const R12_BUILT = (err: string) => `The bot was built, but the restart that its database needs could not be recorded, so Running was refused: ${err}`;
const R13 = (file: string) => `A restore of ${file} has not finished cleanly (its notice is on the Database screen), so Running was refused and nothing was changed; restore a dump again, or dismiss the notice to choose Running anyway`;
const R13_FENCE = (f: FenceFound): string => {
  const w = fenceWords(f);
  const state = w.owned ? `The bot's database is READ-ONLY under ${w.state}, so` : `The bot's database is READ-ONLY, and ${w.state}.`;
  return `${state} Running was refused and nothing was changed${w.remedy ? `; ${w.remedy}` : ''}`;
};
const R13_RESTARTED = (left: string) => `The manager restarted the bot's database, and it ${left}, so Running was refused.`;

/** The read-only layer as a read found it; owner and persisted are unknown when the read failed or said off. */
export type FenceFound = { owner?: string | null; persisted?: boolean | null };

/** The layer as the operator reads it: whose it is, and the remedy its owner gives (null when no known step lifts it). */
export function fenceWords(f: FenceFound): { owned: boolean; state: string; remedy: string | null; retry: string | null } {
  const lane = fenceOwnerLane(f.owner ?? null);
  const remedy = f.persisted === false ? "its read-only setting is not saved in the database's configuration, so a Start or a Restart of the bot clears it"
    : lane === 'restore' ? 'with the bot in Maintenance or Off, run a restore again to lift the fence'
    : lane === 'reseed' || lane === 'decommission' ? destroyLaneWayOut(lane)
    : null;
  const keep = keepWayOut();
  const retry = f.persisted === false ? 'Start or restart the bot'
    : lane === 'restore' ? 'With the bot in Maintenance or Off, run a restore again to lift the fence'
    : lane === 'reseed' || lane === 'decommission' ? `${keep.charAt(0).toUpperCase()}${keep.slice(1)}`
    : null;
  if (!lane) return { owned: false, state: 'this manager cannot tell which step left it so', remedy, retry };
  return { owned: true, state: `a write fence of ${fenceOwnerText(f.owner ?? null)}`, remedy, retry };
}
const busyText = (op: string) => `Operation '${op}' already in progress`;
export const unexpectedText = (err: string) => `The order stopped on an unexpected error: ${err}`;

const D_LOGIN = "The bot's database login is blocked, but its state is Running, so every process of this bot answers with the maintenance message. Choose Running in State to restore the login.";
const D_OFF = 'The state is Off, but the bot runs (it was started outside the manager). Choose Off in State to stop it, or Running.';

const COPY_TAIL = " Its database login is not blocked from here: this machine holds a live copy, and only the main's manager can block it.";
const EXTERNAL_TAIL = ' Its database login is not blocked: the database is not run by this manager.';
const RECOVERY_BLOCK = "the database is a live copy in recovery, so its login cannot be blocked on this machine; block it from the main's manager";
const RECOVERY_OPEN = 'the database is a live copy in recovery';
const FENCED = 'the database is READ-ONLY under a write fence';
const NOT_RECORDED = (err: string) => containerManager.registryFault()
  ? ` The manager could not record this: ${err} Once the file reads again, the manager goes by the order it holds; a retry never starts the bot or its database.`
  : ` The manager could not record this (${err}); the record still holds the order as not confirmed, so the manager runs it again within 30 seconds, except that a retry never starts the bot or its database.`;
/** The reason runCore's ensureRole stores when the manager's database role cannot be confirmed. */
export const adminFailText = (err: string): string => `the manager's database role ${dbLogin.MANAGER_DB_ROLE} could not be confirmed (${err})`;
export const NO_ADMIN_OFF_REASON = adminFailText(dbLogin.NO_ADMIN_ERROR);

/** An Off left unsettled only because the database has no dbm_admin (the newest pass stored that reason alone). */
export function noAdminOff(rec: MaintenanceRecord): boolean {
  return rec.state === 'off' && rec.settled === false && rec.login === 'unconfirmed' && rec.lastError === NO_ADMIN_OFF_REASON;
}

const RETRY_DB_DOWN = 'the database is not running, and a retry does not start it';
const RETRY_DB_UNKNOWN = 'docker did not say whether the database runs, and a retry does not start it';
/** How setAside's noStartCause ends for a start under way, and what replaces it once the container does not run. */
export const underWayNext = (state: BotRunState): string => `If the database does not come up, choose ${NAME[state]} again`;
const underWayDown = (state: BotRunState): string => `The database is not running now, and a retry does not start it. Choose ${NAME[state]} again to start it`;
const RETRY_NO_START = 'the bot is stopped, and a retry does not start it';

const H_TRUE = ' It restarts itself once it has saved what it holds (a change the database refuses for its content is dropped at that restart), then loads its data again.';
const H_FALSE = ' It answered that it does not restart (it was not in maintenance by its own record, or no bot process runs). If a restore ran while it was in maintenance, restart the bot so it loads the restored data.';
const H_NULL = " Whether it restarts is not confirmed (it answered that it can't confirm, or did not say). If a restore ran while it was in maintenance, restart the bot so it loads the restored data.";

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function maintenanceOf(inst: InstanceConfig): MaintenanceRecord {
  return inst.maintenance ?? { state: 'running', message: '', orderedAt: inst.createdAt, settled: true, hook: 'none', login: 'not-managed', savedByBot: null };
}

function hasHooks(inst: InstanceConfig): boolean {
  return !!findAppCapabilities(inst.sourceUrl)?.hooks;
}

/** ensureFleetDataBackend's managed test, without its side effects. */
function managedMain(inst: InstanceConfig, url: string): boolean {
  const db = inst.fleetDb;
  if (!db || db.retiringAt) return false;
  if (url.trim() === '') return true;
  const a = readDatabaseUrl(url.trim()).addresses[0];
  if (!a) return false;
  const publicHost = db.replication?.publicHost;
  return a.host === db.containerName.toLowerCase() || (!!publicHost && a.host === publicHost.replace(/^\[|\]$/g, '').toLowerCase());
}

export function maintenanceKind(inst: InstanceConfig, env: Record<string, string>): MaintenanceKind {
  const caps = findAppCapabilities(inst.sourceUrl);
  const postgres = postgresBackend(inst, env);
  if (postgres && caps?.companionDb && managedMain(inst, env[caps.companionDb.env.url] || '')) return 'database';
  if (!caps?.hooks) return 'none';
  if (!postgres) return 'json';
  return inst.fleetDbReplica ? 'copy' : 'external';
}

/** The kind from the merged env (record under the store), or R8 when the store or its URL key cannot be read. */
export function readKind(inst: InstanceConfig): { kind: MaintenanceKind } | { error: string } {
  const urlKey = findAppCapabilities(inst.sourceUrl)?.companionDb?.env.url;
  let status: ReturnType<typeof envManager.getEnvVarsWithStatus>;
  try { status = envManager.getEnvVarsWithStatus(inst.id); } catch { return { error: R8 }; }
  if (status.corrupt || (urlKey && status.undecryptable.includes(urlKey))) return { error: R8 };
  const env: Record<string, string> = { ...(inst.envVars || {}), ...status.vars };
  for (const key of status.undecryptable) env[key] = '';
  return { kind: maintenanceKind(inst, env) };
}

export function orderPlan(p: { kind: MaintenanceKind; to: BotRunState; fromOff: boolean; app: boolean; savedByBot: 'running' | 'maintenance' | null; hooks: boolean; saveOrder?: boolean; laneStopped?: boolean }):
  { steps: PlanStep[] } | { refusal: 'R7' | 'R9' | 'R10' } {
  const { kind, to, app } = p;
  const fromOff = (p.fromOff || to === 'running' && p.laneStopped === true) && !app;
  if (kind === 'database') {
    let steps: PlanStep[];
    if (p.saveOrder && to !== 'running') {
      const own: PlanStep[] = app ? ['hook'] : [];
      steps = ['db-up', 'order', 'acks', ...own, 'block', 'end-sessions', 'final'];
      if (to === 'maintenance' && fromOff) steps.push('start', 'hook-wait');
      if (to === 'off') steps.push(...(app ? ['stop' as const] : []), 'db-up-alone');
    } else if (to === 'maintenance') {
      steps = app ? ['hook', 'db-up', 'block', 'end-sessions']
        : fromOff ? ['db-up', 'block', 'end-sessions', 'start', 'hook-wait'] : ['db-up', 'block', 'end-sessions'];
    } else if (to === 'off') {
      steps = [...(app ? ['hook' as const] : []), 'db-up', 'block', 'end-sessions', ...(app ? ['stop' as const] : []), 'db-up-alone'];
    } else {
      steps = ['db-up', 'open', ...(app ? ['hook'] as PlanStep[] : fromOff ? ['start', 'hook-wait'] as PlanStep[] : [])];
    }
    return { steps: p.hooks ? steps : steps.filter(s => s !== 'hook' && s !== 'hook-wait') };
  }
  if (kind === 'none') {
    if (to === 'maintenance') return { refusal: 'R7' };
    if (to === 'off') return { steps: app ? ['stop'] : [] };
    return { steps: fromOff ? ['start'] : [] };
  }
  if (to === 'maintenance') {
    if (app) return { steps: ['hook'] };
    if (fromOff) return p.savedByBot === 'maintenance' ? { steps: ['start', 'hook-wait'] } : { refusal: 'R10' };
    return { refusal: 'R9' };
  }
  if (to === 'off') return { steps: app ? ['hook', 'stop'] : [] };
  return { steps: app ? ['hook'] : fromOff ? ['start', 'hook-wait'] : [] };
}

/** Whether every step the order needs is confirmed. An app docker could not answer for is never the safe value. */
export function settledVerdict(p: { kind: MaintenanceKind; to: BotRunState; hook: MaintenanceRecord['hook']; login: MaintenanceRecord['login']; app: boolean | null; startOwed: boolean; hooks: boolean }): boolean {
  const runs = p.app === true;
  const stopped = p.app === false;
  const hookOk = !p.hooks || p.hook === 'confirmed' || p.hook === 'missing';
  if (p.kind === 'none') {
    if (p.to === 'maintenance') return false;
    if (p.to === 'off') return stopped;
    return !p.startOwed || runs;
  }
  if (p.to === 'off') return (p.kind !== 'database' || p.login === 'blocked') && stopped;
  if (p.to === 'maintenance') {
    if (p.kind !== 'database') return p.hook === 'confirmed';
    return p.login === 'blocked' && (!p.startOwed || runs);
  }
  if (p.kind === 'database' && p.login !== 'open' && p.login !== 'not-managed') return false;
  return p.startOwed ? runs && hookOk : stopped || hookOk;
}

type Stays = 'order' | 'login' | 'file';
type HookOutcome =
  | { hook: 'confirmed'; restarting?: boolean | null; held?: MaintenanceHeld; stays?: Stays; unread?: string; starting?: true }
  | { hook: 'missing' }
  | { hook: 'unconfirmed'; why: 'unknown' | 'unreachable' | 'refused'; reason: string; detail: string; cut?: true };

const countOf = (v: unknown): number => (Array.isArray(v) ? v.length : typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** Contract 1's `saved`: true, false (with what was left), or anything else as unknown. */
export function heldOf(body: unknown): MaintenanceHeld {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const note = typeof b.note === 'string' && b.note ? { note: b.note } : {};
  if (b.saved === true) return { state: 'yes', ...note };
  if (b.saved === false) return { state: 'no', guilds: countOf(b.unsavedGuilds), files: countOf(b.unsavedFiles), ...note };
  return { state: 'unknown', ...note };
}

/**
 * The bot's answer to 'running' says whether it restarts its process, and its answer to 'maintenance' whether it saved
 * what it held (contract 1); anything but a boolean reads as null or unknown.
 */
function hookOutcome(r: AppHookResult, state?: 'running' | 'maintenance'): HookOutcome {
  if (r.ok) {
    if (state === 'maintenance') return { hook: 'confirmed', held: heldOf(r.body) };
    if (state !== 'running') return { hook: 'confirmed' };
    const restarting = r.body?.restarting;
    const stays = r.body?.stays;
    const unread = r.body?.unread;
    return {
      hook: 'confirmed', restarting: typeof restarting === 'boolean' ? restarting : null,
      ...(stays === 'order' || stays === 'login' || stays === 'file' ? { stays: stays as Stays } : {}),
      ...(typeof unread === 'string' ? { unread: unread.slice(0, 200) } : {}),
      ...(r.body?.starting === true ? { starting: true as const } : {}),
    };
  }
  if (r.status === 404) return { hook: 'missing' };
  const detail = r.error || 'no reason given';
  if (r.unknown) return { hook: 'unconfirmed', why: 'unknown', reason: 'no answer within 30 seconds', detail };
  if (r.cut) return { hook: 'unconfirmed', why: 'unknown', reason: CUT_REASON, detail, cut: true };
  if (r.status !== undefined) return { hook: 'unconfirmed', why: 'refused', reason: `the bot answered: ${detail}`, detail };
  return { hook: 'unconfirmed', why: 'unreachable', reason: `the bot could not be reached: ${detail}`, detail };
}

function sendHook(inst: InstanceConfig, state: 'running' | 'maintenance', message: string, timeoutMs = MAINTENANCE_TIMING.hookMs): Promise<AppHookResult> {
  return callAppHook(inst, 'maintenance', 'POST', { state, message }, timeoutMs);
}

const hookState = (to: BotRunState): 'running' | 'maintenance' => (to === 'running' ? 'running' : 'maintenance');
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitForHook(inst: InstanceConfig, to: BotRunState, message: string): Promise<HookOutcome> {
  const deadline = Date.now() + MAINTENANCE_TIMING.hookWaitMs;
  for (;;) {
    const outcome = hookOutcome(await sendHook(inst, hookState(to), message, MAINTENANCE_TIMING.hookWaitTryMs), hookState(to));
    if (outcome.hook !== 'unconfirmed') return outcome;
    if (Date.now() >= deadline) {
      const seconds = Math.round(MAINTENANCE_TIMING.hookWaitMs / 1000);
      return outcome.why === 'unknown' && !outcome.cut ? { ...outcome, reason: `no answer within ${seconds} seconds of the start` } : outcome;
    }
    await pause(MAINTENANCE_TIMING.hookWaitPauseMs);
  }
}

// ─── Contract 11: the save order's texts and verdict ───

/** How long ago, as the operator reads it: seconds below two minutes, else whole minutes. */
export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s} ${s === 1 ? 'second' : 'seconds'}`;
  return `${Math.floor(s / 60)} minutes`;
}

/** againText's ending, or on a replaced main the ways on (waysClause). */
type Again = string | { replaced: string };
const isReplaced = (again: Again): again is { replaced: string } => typeof again !== 'string';
const replacedWay = (again: { replaced: string }) => `Another database replaced this one as the main, so Running is refused here; ${again.replaced}.`;
const LOGIN_READ_PREFIX = "it could not read the bot's database login: ";

/** The way out after a refusal or a verdict: `Choose Running, then Maintenance again`, or with a move recorded, its Cancel first. */
export function againText(cancel: 'hand-over' | 'push' | null): string {
  return cancel ? `Cancel the ${cancel}, then choose Running, then Maintenance again` : 'Choose Running, then Maintenance again';
}

/** The error of an `orderError` whose login read failed, without the reason's own prefix. */
export function loginErrorOf(reason: string): string {
  return reason.startsWith(LOGIN_READ_PREFIX) ? reason.slice(LOGIN_READ_PREFIX.length) : reason;
}

/** G8-5: a NULL count says so, never 0. */
const UNCOUNTED = 'the bot could not count them';

/** The counts of a false answer, or UNCOUNTED when either is NULL. */
export function unsavedCountText(g: number | null, f: number | null): string {
  return g === null || f === null ? UNCOUNTED : `${g} guild(s), ${f} file(s)`;
}

/** Decision 5's texts; `again` is what follows them (G7-5). */
export const SAVE_TEXTS = {
  covered: (n: number, names: string) => `Every bot process the manager waited for saved what it held (${n} on ${names}).`,
  empty: (to: string) => `No bot process held a live shard claim on this database when ${to} began, so the manager waited for none.`,
  uncovered: (name: string, ago: string, again: Again) => `The bot on ${name} did not confirm that it saved what it holds before its login was blocked (it last renewed its shards ${ago} ago). The manager can't confirm whether that bot still holds those changes: a bot that crashed lost them, and a bot that is only cut off keeps them until its login returns. Hand over, Push and Move by file are refused until every bot confirms${isReplaced(again) ? `. ${replacedWay(again)}` : `: ${again.charAt(0).toLowerCase()}${again.slice(1)} once the bot on ${name} reaches this database.`}`,
  update: 'If the bots run a build older than this manager, they do not answer; update them.',
  unsaved: (name: string, g: number | null, f: number | null) => `The bot on ${name} reports changes it could not save (${unsavedCountText(g, f)}); its log names them.`,
  unconfirmed: (name: string, u: number | null) => `The bot on ${name} can't confirm that every change it holds is saved (${u === null ? UNCOUNTED : `${u} save(s) the database did not answer, which may have landed`}).`,
  notSeen: (name: string, to: string, ago: string) => `The bot on ${name} was not waited for: its shards' claims had already expired on this database's claim clock when ${to} began (it last renewed them ${ago} ago), so other machines could already take its shards.`,
  askedBlocked: (again: Again) => `The login was already blocked when this order asked the bots to save, so no bot could answer. ${isReplaced(again) ? replacedWay(again) : `${again}, before a Hand over, Push or Move by file.`}`,
  cant: (reason: string, once: boolean, again: Again) => `The manager can't confirm which bot processes use this database (${reason}), so Hand over, Push and Move by file are refused. ${isReplaced(again) ? replacedWay(again) : `${again}${once ? ' once the bot has served from this database' : ''}.`}`,
  noTables: 'this database has no shard claim tables',
  notWritten: (e: string) => `the save order could not be written (${e})`,
  restored: "A whole-bot restore ran on this database during this maintenance, so changes a bot process held from before it can no longer be saved here; that loss is the restore's. Hand over, Push and Move by file do not need the bots' answers to this order.",
  notAsked: (again: Again) => `This order did not ask the bots to save: the database's save order is not the one this maintenance wrote (a switch, a restore, another order, or the database's first generation record replaced it). ${isReplaced(again) ? replacedWay(again) : `${again}, before a Hand over, Push or Move by file.`}`,
  notAskedErr: (e: string, again: Again) => `This order did not ask the bots to save: the manager could not write the save order (${e}). ${isReplaced(again) ? replacedWay(again) : `${again}, before a Hand over, Push or Move by file.`}`,
  unread: (e: string, again: Again) => `The manager can't confirm that this order asked the bots to save: it could not read the bot's database login before writing the order (${e}). ${isReplaced(again) ? replacedWay(again) : `${again}, before a Hand over, Push or Move by file.`}`,
  msgWrite: (e: string) => `The manager could not write the new message to the database (${e}), so the bots that read it from there show the earlier one.`,
  msgRead: (e: string) => `The manager did not write the new message to the database, because it could not read the bot's database login (${e}), so the bots that read it from there show the earlier one.`,
};

/** Whether the row is the one this record's order wrote: current, at 'maintenance', carrying the recorded id. */
export function rowIsOrders(rows: SaveRows, f: MaintenanceSaveOrder): boolean {
  const row = rows.order;
  return !!f.orderId && !!row && row.current && row.state === 'maintenance' && row.id === f.orderId;
}

/** The expected processes without a true answer to this order, in the read's order, with the answer each gave. */
export function uncoveredOf(rows: SaveRows, orderId: string): Array<{ process: string; name: string; agoMs: number; ack: SaveRows['acks'][number] | null }> {
  const ackOf = (p: string) => rows.acks.find(a => a.process === p && a.order === orderId) ?? null;
  return rows.expected.filter(e => ackOf(e.process)?.saved !== true).map(e => ({ ...e, ack: ackOf(e.process) }));
}

const uniqueNames = (xs: Array<{ name: string }>) => [...new Set(xs.map(x => x.name))].join(', ');

/**
 * `final`'s one rule (decision 4): the verdict this order records, and the sentence its settled text appends. The
 * message sentence comes only when the row read holds another message than `message`, the one this order writes.
 * `replaced`: the ways on of a replaced main, null on any other.
 */
export function finalVerdict(rows: SaveRows, f: MaintenanceSaveOrder, to: 'maintenance' | 'off', replaced: string | null, message: string): { kind: SaveVerdictKind; text: string } {
  const T = SAVE_TEXTS;
  const name = NAME[to];
  const again: Again = replaced === null ? againText(null) : { replaced };
  const e = f.orderError;
  if (!rowIsOrders(rows, f)) {
    if (e?.login === 'open') return { kind: 'cantConfirm', text: T.cant(T.notWritten(e.reason), false, again) };
    if (e?.login === 'blocked') return { kind: 'notAsked', text: T.notAskedErr(e.reason, again) };
    if (e?.login === 'unread') return { kind: 'unread', text: T.unread(loginErrorOf(e.reason), again) };
    return { kind: 'notAsked', text: T.notAsked(again) };
  }
  const row = rows.order!;
  const stale = !e || row.message === message ? '' : e.login === 'unread' ? ` ${T.msgRead(loginErrorOf(e.reason))}` : ` ${T.msgWrite(e.reason)}`;
  let v: { kind: SaveVerdictKind; text: string };
  if (row.reason === 'restore') v = { kind: 'restored', text: T.restored };
  else if (f.askedBlocked) v = { kind: 'askedBlocked', text: T.askedBlocked(again) };
  else if (!rows.claims || row.upMs === null) v = { kind: 'cantConfirm', text: T.cant(T.noTables, true, again) };
  else {
    const left = uncoveredOf(rows, f.orderId!);
    const parts: string[] = [];
    if (!left.length) parts.push(rows.expected.length ? T.covered(rows.expected.length, uniqueNames(rows.expected)) : T.empty(name));
    for (const u of left) {
      if (u.ack?.saved === false) parts.push(T.unsaved(u.name, u.ack.unsavedGuilds, u.ack.unsavedFiles));
      else if (u.ack && u.ack.saved === null) {
        const c = [u.ack.unansweredGuilds, u.ack.unconfirmedFiles, u.ack.unansweredFiles];
        parts.push(T.unconfirmed(u.name, c.some(x => x === null) ? null : (c as number[]).reduce((a, b) => a + b, 0)));
      }
      else parts.push(T.uncovered(u.name, agoText(u.agoMs), again));
    }
    if (left.length && !rows.acks.some(a => a.order === f.orderId)) parts.push(T.update);
    for (const n of rows.notSeen) parts.push(T.notSeen(n.name, name, agoText(n.agoMs)));
    v = { kind: left.length ? 'uncovered' : 'confirmed', text: parts.join(' ') };
  }
  return { kind: v.kind, text: v.text + stale };
}

/** The ways on of a bot whose main was replaced, as its record stands now; an order to Off leaves it stopped. */
function waysOfReplaced(botId: string, to: BotRunState): string | null {
  const now = containerManager.getBot(botId);
  return now?.fleetDb?.replacedBy ? waysClause(now, { stopped: to === 'off' }) : null;
}

/** The State screen's line while `acks` waits, per bot. */
const waitingLines = new Map<string, string>();

/** One read of the save order, its expected set and its answers, as dbm_work in the bot's database. */
export async function readSaveRows(t: dbLogin.DbTarget, db: string, opts: { exempt?: boolean } = {}): Promise<{ ok: true; rows: SaveRows } | { ok: false; error: string }> {
  const r = await dbLogin.runCall(t.container, dbLogin.workPsql(t.container, db, SAVE_READ_SQL, { stdin: true, exempt: opts.exempt }));
  if (!r.ok) return { ok: false, error: r.error };
  const rows = parseSaveRows(r.stdout);
  return rows ? { ok: true, rows } : { ok: false, error: `the read answered '${r.stdout.trim().split('\n').pop()?.slice(0, 200) ?? ''}'` };
}

/** Removes the record's `fleet.blockedAt`, read fresh: the login was found or made open while the state is not Running. */
export function clearBlockedAt(botId: string): void {
  const inst = containerManager.getBot(botId);
  const rec = inst?.maintenance;
  if (!rec?.fleet?.blockedAt) return;
  const fleet = { ...rec.fleet };
  delete fleet.blockedAt;
  try {
    containerManager.updateInstanceMaintenance(botId, { ...rec, fleet });
  } catch (err) {
    console.error(`[Maintenance] ${inst!.displayName}: the record could not drop its block mark after the login was found open: ${errText(err)}`);
  }
}

/**
 * Decision 7: a whole-bot restore rewrote the save order with `orderId`; the record keeps that id, with the block mark
 * the restore's proof holds, and the 'restored' verdict, whose text replaces the warning of the verdict it replaces.
 */
export function noteRestoredOrder(botId: string, orderId: string): void {
  const inst = containerManager.getBot(botId);
  const rec = inst?.maintenance;
  if (!rec) return;
  const verdict = { kind: 'restored' as const, text: SAVE_TEXTS.restored };
  const fleet: MaintenanceSaveOrder = { ...(rec.fleet ?? {}), orderId, verdict };
  if (!fleet.blockedAt) fleet.blockedAt = new Date().toISOString();
  const baseReason = rec.lastError !== undefined && rec.lastError !== rec.fleet?.verdict?.text ? rec.lastError : undefined;
  try {
    containerManager.updateInstanceMaintenance(botId, { ...rec, fleet, lastError: baseReason ?? verdict.text });
  } catch (err) {
    console.error(`[Maintenance] ${inst!.displayName}: the record could not keep the save order a restore wrote: ${errText(err)}`);
  }
}

export function newOrderId(): string {
  return randomBytes(12).toString('hex');
}

/** Whether the app declares contract 11's save order. */
export function declaresSaveOrder(inst: InstanceConfig): boolean {
  return !!findAppCapabilities(inst.sourceUrl)?.companionDb?.saveOrder;
}

interface Outcome {
  kind: MaintenanceKind;
  to: BotRunState;
  hooks: boolean;
  saveOrder?: boolean;
  /** The order step failed once while the login may be open: the pass ended after it. */
  orderStop?: string;
  /** `final`'s read failed: no verdict, and the order stays unsettled. */
  finalFail?: string;
  verdict?: { kind: SaveVerdictKind; text: string };
  /** settledVerdict's own answer, before the save order's need of a verdict. */
  baseSettled?: boolean;
  hook?: HookOutcome;
  started: boolean;
  blockLanded: boolean;
  startOwed?: boolean;
  /** This order's plan starts the bot (it was stopped at admission). */
  startPlanned?: boolean;
  planRefused?: 'R7' | 'R9' | 'R10';
  dbDownAfterStop?: boolean;
  dbFail?: string;
  /** dbFail is that the database did not come up, so its login was not reached. */
  dbNotUp?: boolean;
  /** Why the database does not answer and what to do (setAside's noStartCause). */
  noStart?: string;
  /** The database had no dbm_admin when the manager last asked it, so the manager cannot block its login. */
  noAdmin?: boolean;
  /** An order to Running met a database without dbm_admin, in which no block of the manager can stand. */
  loginNotManaged?: boolean;
  fence?: FenceFound;
  startFail?: string;
  /** The result of this pass's bot start. */
  start?: containerManager.LaneResult;
  stopFail?: string;
  dbUpAloneFail?: string;
  /** The warnings of this pass's bot start other than its write fence read, as a Start shows them. */
  startWarnings?: string[];
  /** The newest write fence read after a start in this pass: its warning, or null when it found none. */
  fenceRead?: string | null;
  app: boolean | null;
  settled: boolean;
  savedByBot: MaintenanceRecord['savedByBot'];
}

function addStartWarning(o: Outcome, warning: string | null | undefined): void {
  if (!warning) return;
  const list = o.startWarnings ?? (o.startWarnings = []);
  if (!list.includes(warning)) list.push(warning);
}

/** A bot start's warning goes in as two parts: its write fence read replaces any earlier one of this pass. */
function addBotStartWarning(o: Outcome, r: containerManager.LaneResult): void {
  if (r.fenceRead === undefined) { addStartWarning(o, r.warning); return; }
  o.fenceRead = r.fenceRead;
  const w = r.warning ?? '';
  const read = r.fenceRead ?? '';
  addStartWarning(o, read && w === read ? null : read && w.endsWith(`; ${read}`) ? w.slice(0, -read.length - 2) : w);
}

async function readFenceAfterStart(o: Outcome, botId: string): Promise<void> {
  const read = await fleetBackup.fenceStartWarning(botId).catch(() => undefined);
  if (read !== undefined) o.fenceRead = read;
}

function startWarningsOf(o: Outcome): string {
  return [...(o.startWarnings ?? []), ...(o.fenceRead ? [o.fenceRead] : [])].join('; ');
}

function withStartWarnings(text: string, o: Outcome): string {
  const joined = startWarningsOf(o);
  if (!joined) return text;
  return `${text} ${joined.charAt(0).toUpperCase()}${joined.slice(1)}${/[.!?]$/.test(joined) ? '' : '.'}`;
}

const NOT_TAKEN = 'the bot did not take the message';
const CANT_TELL_TAKEN = "the manager can't confirm that the bot took the message";
const capital = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** What an unconfirmed message is told as: one that got no answer can have arrived. */
function notTaken(h: Extract<HookOutcome, { hook: 'unconfirmed' }>): string {
  return `${h.why === 'unknown' ? CANT_TELL_TAKEN : NOT_TAKEN} (${h.reason})`;
}

function hookClause(h: HookOutcome | undefined): string {
  if (!h) return '';
  if (h.hook === 'confirmed') return 'The bot took the message. ';
  if (h.hook === 'missing') return 'The bot did not take the message (its build has no maintenance hook). ';
  return `${capital(notTaken(h))}. `;
}

const STAYS: Record<Stays, string> = {
  order: "the main database holds a maintenance order; it leaves when the main's state is Running.",
  login: 'the main database refuses its login; it leaves once the login is accepted and no maintenance order holds it.',
  file: 'its saved maintenance state still says maintenance.',
};
const STARTING = "The state is Running, and the bot started, but it was still starting when it took the order, so the manager can't confirm it runs normally: it stays in maintenance while the main database refuses its login or holds a maintenance order.";
const unreadStays = (unread: string) => `the manager can't confirm the bot left maintenance: it could not read the main database (${unread}). It leaves once a read shows nothing holds it.`;

/** What the bot's answer to Running says against its leaving maintenance, as a warning of its start. */
function staysText(h: HookOutcome | undefined, managedMain: boolean): string | undefined {
  if (h?.hook !== 'confirmed') return undefined;
  if (h.stays) return `it stays in maintenance: ${STAYS[h.stays]}`;
  if (h.unread !== undefined) return unreadStays(h.unread);
  if (h.starting && !managedMain) return "it was still starting when it took the order to leave maintenance, so the manager can't confirm that it leaves: it stays in maintenance while the main database refuses its login or holds a maintenance order";
  return undefined;
}

/** The operator text of a finished order, and the reason it stores as lastError (undefined = none). */
function orderText(o: Outcome): { text: string; reason?: string } {
  if (o.to !== 'running' && o.orderStop !== undefined) {
    const reason = `the manager could not ask the bots to save (${o.orderStop})`;
    const cause = o.noStart ? `. ${o.noStart.charAt(0).toUpperCase()}${o.noStart.slice(1)}` : '';
    return { text: `${NAME[o.to]} is not confirmed: ${reason}; it tries again in 30 seconds${cause}.`, reason: reason + cause };
  }
  if (o.to !== 'running' && o.finalFail !== undefined && o.baseSettled) {
    const reason = `the manager could not read whether every bot process saved what it held (${o.finalFail})`;
    return { text: `${NAME[o.to]} is not confirmed: the bot's database login is blocked with no session open, but ${reason}. It reads again every 30 seconds; Hand over, Push and Move by file are refused while this order is not confirmed.`, reason };
  }
  const base = baseOrderText(o);
  if (o.to === 'running' || !o.settled || !o.verdict) return base;
  return { text: `${base.text} ${o.verdict.text}`, reason: base.reason ?? (o.verdict.kind === 'confirmed' ? undefined : o.verdict.text) };
}

const blockLater = (o: Outcome): string => (o.noAdmin ? '' : ', and tries to block it once the database runs');
const noStartReason = (o: Outcome): string => `${o.noStart}. The manager can't confirm that the bot's login in it is blocked${blockLater(o)}`;

function baseOrderText(o: Outcome): { text: string; reason?: string } {
  const db = o.kind === 'database' && !o.loginNotManaged;
  const h = o.hook;
  const hookReason = h?.hook === 'unconfirmed' ? h.reason : h?.hook === 'missing' ? "its build has no maintenance hook" : undefined;
  if (o.to === 'maintenance') {
    if (db) {
      if (o.noStart) return { text: `Maintenance is not confirmed: ${noStartReason(o)}. ${hookClause(h)}`.trimEnd(), reason: noStartReason(o) };
      if (o.dbFail) return { text: `Maintenance is not confirmed: ${o.dbFail}. ${hookClause(h)}Choose Maintenance again to retry.`, reason: o.dbFail };
      if (o.startOwed) {
        return { text: `Maintenance is not confirmed: ${RETRY_NO_START}.${o.blockLanded ? ' Its database login is blocked, so it cannot write.' : ''} Choose Maintenance again to start it.`, reason: RETRY_NO_START };
      }
      if (o.startFail || !o.settled) {
        const e = o.startFail ?? 'it was not running after the start';
        return { text: `Maintenance is not confirmed: the bot did not start (${e}). Its database login is blocked, so it cannot write. Choose Maintenance again to retry.`, reason: `the bot did not start (${e})` };
      }
      if (!o.hooks) return { text: "Maintenance is on: the bot's database login is blocked with no session open." };
      if (!h) {
        return { text: o.app === true ? "Maintenance is on: the bot's database login is blocked with no session open." : "Maintenance is on: the bot's database login is blocked. The bot is stopped; it takes the message when it next runs." };
      }
      if (h.hook === 'confirmed') {
        return { text: o.started ? 'Maintenance is on: the bot started and took the message, and its database login is blocked with no session open.' : 'Maintenance is on: the bot took the message, and its database login is blocked with no session open.' };
      }
      if (h.hook === 'missing') return { text: "Maintenance is on: the bot's database login is blocked with no session open. This bot's build has no maintenance hook (it answered 404), so it cannot show the message; update the bot to a build that has one.", reason: `the bot did not take the message (${hookReason})` };
      return { text: `Maintenance is on: the bot's database login is blocked with no session open. ${capital(notTaken(h))}, so it ${h.why === 'unknown' ? 'may answer' : 'answers'} with the last message it saved or its default text; the manager sends the message again every 30 seconds while the bot runs.`, reason: notTaken(h) };
    }
    if (h?.hook === 'missing') {
      const noBlock = o.kind === 'json' ? 'the bot keeps its data in files' : 'its database login cannot be blocked from this manager';
      return { text: `Maintenance is not on: this bot's build has no maintenance hook (it answered 404), and ${noBlock}, so nothing can hold it in maintenance, and the manager does not send the order again. Choose Running or Off.`, reason: 'its build has no maintenance hook' };
    }
    if (o.startOwed) return { text: `Maintenance is not confirmed: ${RETRY_NO_START}. Choose Maintenance again to start it.`, reason: RETRY_NO_START };
    if (o.planRefused === 'R7') {
      return { text: "Maintenance is not on: the bot's setup changed, and it now has no maintenance hook and no database login this manager can block, so nothing can hold it in maintenance. Choose Off to stop it, or Running.", reason: 'the bot\'s setup no longer allows maintenance' };
    }
    if (o.planRefused) return { text: 'Maintenance is not on: the bot is stopped, so it did not get the order. Start it, then choose Maintenance again.', reason: 'the bot is stopped, so it did not get the order' };
    if (o.startFail) return { text: `Maintenance is not confirmed: the bot did not start (${o.startFail}). Choose Maintenance again to retry.`, reason: `the bot did not start (${o.startFail})` };
    const tail = o.kind === 'copy' ? COPY_TAIL : o.kind === 'external' ? EXTERNAL_TAIL : '';
    if (h?.hook === 'confirmed' || !h && o.settled) return { text: `${o.started ? 'Maintenance is on: the bot started and took the message.' : 'Maintenance is on: the bot took the message.'}${tail}` };
    if (h?.hook === 'unconfirmed' && h.why === 'unknown') {
      const came = h.cut ? `the order was sent, but ${h.reason}` : "the order reached the bot's address, but no answer came within 30 seconds";
      return { text: `Maintenance can't be confirmed: ${came}, so the bot may or may not be in maintenance. The manager sends it again every 30 seconds.`, reason: h.reason };
    }
    if (h?.hook === 'unconfirmed' && h.why === 'refused') {
      return { text: `Maintenance is not on yet: the bot refused the order (${h.detail}). The manager sends the order again every 30 seconds while the bot runs.`, reason: `the bot refused the order (${h.detail})` };
    }
    const detail = h?.hook === 'unconfirmed' ? h.detail : 'it did not answer';
    return { text: `Maintenance is not on yet: the bot could not be reached (${detail}). The manager sends the order again every 30 seconds while the bot runs.`, reason: `the bot could not be reached (${detail})` };
  }
  if (o.to === 'off') {
    if (o.stopFail || !o.settled && !o.dbFail) {
      const e = o.stopFail ?? 'the bot still runs after the stop';
      const blocked = db && o.blockLanded ? " The bot's database login is blocked, so it cannot write." : '';
      return { text: `Off is not confirmed: the stop failed (${e}).${blocked} Choose Off again to retry.`, reason: `the stop failed (${e})` };
    }
    if (db) {
      if (o.noStart) return { text: `The bot is stopped, but Off is not confirmed: ${noStartReason(o)}.`, reason: noStartReason(o) };
      if (o.dbFail && o.dbNotUp) {
        return { text: `The bot is stopped, but Off is not confirmed: ${o.dbFail}, so the manager can't confirm that the bot's login in it is blocked${blockLater(o)}. Choose Off again to ${o.dbFail === RETRY_DB_DOWN ? 'start it' : 'retry'}.`, reason: o.dbFail };
      }
      if (o.dbFail) return { text: `The bot is stopped, but Off is not confirmed: ${o.dbFail}, so any other process of this bot can still log in to the database. Choose Off again to retry.`, reason: o.dbFail };
      if (o.dbDownAfterStop) {
        return { text: 'The bot is off: it is stopped, and its database login is blocked. Its database is not running, so backups and copies wait until it runs; choose Off again to start it.', reason: 'the database is not running after the stop' };
      }
      if (o.dbUpAloneFail) {
        return { text: `The bot is off: it is stopped, and its database login is blocked. The database did not start again after the stop (${o.dbUpAloneFail}), so backups and copies wait until it runs; choose Off again to retry.`, reason: `the database did not start again after the stop (${o.dbUpAloneFail})` };
      }
      return { text: "The bot is off: it is stopped, and its database keeps running for backups and copies with the bot's login blocked." };
    }
    if (h && h.hook !== 'confirmed' && o.savedByBot !== 'maintenance') {
      return { text: `The bot is off: it is stopped. It did not confirm it saved maintenance before it stopped (${hookReason}), so Maintenance from Off is refused for it until it runs again.`, reason: `the bot did not confirm it saved maintenance (${hookReason})` };
    }
    return { text: 'The bot is off: it is stopped.' };
  }
  if (db && o.dbFail === FENCED) {
    const w = fenceWords(o.fence ?? {});
    const state = w.owned ? `the bot's database is READ-ONLY under ${w.state}, so its login could not be restored` : `the bot's login could not be restored, because its database is READ-ONLY and ${w.state}`;
    const next = w.retry ? `${w.retry}, then choose Running.` : 'Choose Running again once the database is writable.';
    return { text: `Running is not confirmed: ${state}. ${next}`, reason: FENCED };
  }
  if (db && o.dbFail) {
    const bot = o.startPlanned && !o.started ? 'The bot is stopped.' : 'The bot answers with the maintenance message until it is.';
    return { text: `Running is not confirmed: the bot's database login could not be restored (${o.dbFail}). ${bot} Choose Running again to retry.`, reason: `the bot's database login could not be restored (${o.dbFail})` };
  }
  if (o.startOwed) return { text: `Running is not confirmed: ${RETRY_NO_START}.${db ? ' Its database login is restored.' : ''} Choose Running again to start it.`, reason: RETRY_NO_START };
  if (o.startFail || !o.settled && o.app !== true) {
    const e = o.startFail ?? 'it was not running after the start';
    return { text: `Running is not confirmed: the bot did not start (${e}).${db ? ' Its database login is restored.' : ''} Start it, or choose Running again.`, reason: `the bot did not start (${e})` };
  }
  if (!o.settled) {
    const reason = hookReason ?? 'it did not answer';
    const still = h?.hook === 'unconfirmed' && h.why === 'unknown' ? ', so it may still answer with the maintenance message' : '; it keeps answering with the maintenance message until it does';
    return { text: `Running is not confirmed:${db ? ' its database login is restored, but' : ''} the bot did not confirm it left maintenance (${reason})${still}. The manager sends the order again every 30 seconds while the bot runs.`, reason: `the bot did not confirm it left maintenance (${reason})` };
  }
  if (o.app !== true && !o.started) {
    if (!o.hooks) return { text: `The state is Running${db ? ", and the bot's database login is restored" : ''}. The bot is stopped.` };
    return { text: `The state is Running${db ? ", and the bot's database login is restored" : ''}. The bot is stopped, so it takes the order when it next runs.` };
  }
  if (h?.hook === 'confirmed' && h.stays) {
    return { text: `The state is Running${db ? ", and the bot's database login is restored" : ''}, and the bot took the order, but it stays in maintenance: ${STAYS[h.stays]}` };
  }
  if (h?.hook === 'confirmed' && h.unread !== undefined) {
    return { text: `The state is Running${db ? ", and the bot's database login is restored" : ''}, but ${unreadStays(h.unread)}` };
  }
  if (h?.hook === 'confirmed' && h.starting && !db) return { text: STARTING };
  if (h?.hook === 'missing') return { text: `The bot is running normally${db ? ': its database login is restored' : ''}. Its build has no maintenance hook, so it was never in maintenance.` };
  if (h?.hook === 'confirmed') {
    const restart = h.restarting === true ? H_TRUE : h.restarting === false ? H_FALSE : H_NULL;
    if (o.started) return { text: `The bot is running normally: it started${db ? ', its database login is restored,' : ''} and it took the order to leave maintenance.${restart}` };
    return { text: `${db ? 'The bot is running normally: its database login is restored, and it took the order to leave maintenance.' : 'The bot is running normally: it took the order to leave maintenance.'}${restart}` };
  }
  if (o.started) return { text: db ? 'The bot is running normally: it started, and its database login is restored.' : 'The bot is running normally: it started.' };
  return { text: db ? 'The bot is running normally: its database login is restored.' : 'The bot is running normally.' };
}

const answerText = (stdout: string) => stdout.trim().split('\n').pop()?.slice(0, 200) ?? '';

/**
 * The order step's write: the claim clock read by dbm_work (dbm_meta cannot read smdb_data), then the row's
 * transaction by dbm_meta under the block's fence exemption. The clock is read before the transaction, so a claim
 * renewed in between counts as live: the expected set can only grow.
 */
async function writeSaveOrder(t: dbLogin.DbTarget, db: string, p: { keepId: string | null; keepRestore: boolean; message: string; user: string }): Promise<{ ok: true; row: SaveOrderWritten } | { ok: false; error: string }> {
  const clock = await dbLogin.runCall(t.container, dbLogin.workPsql(t.container, db, CLAIM_CLOCK_READ_SQL, { stdin: true }));
  if (!clock.ok) return { ok: false, error: clock.error };
  const upMs = parseClaimClock(clock.stdout);
  if (upMs === undefined) return { ok: false, error: `the claim clock read answered '${answerText(clock.stdout)}'` };
  const sql = saveOrderSql({ keepId: p.keepId, keepRestore: p.keepRestore, newId: newOrderId(), message: p.message, user: p.user, upMs });
  const w = await dbLogin.runCall(t.container, dbLogin.metaPsql(t.container, db, sql, { stdin: true, exempt: true }));
  if (!w.ok) return { ok: false, error: w.error };
  const row = parseSaveOrderWritten(w.stdout);
  return row ? { ok: true, row } : { ok: false, error: `the order write answered '${answerText(w.stdout)}'` };
}

/**
 * Running's `open` for a save-order app: the login read first (a copy in recovery fails before any write), then the
 * row set to 'running' with no answers by dbm_meta, then the login opened by the cluster login. dbm_meta cannot alter
 * a role and the cluster login reaches only the postgres database, so the row commits first: no bot sees the login
 * back while the row says maintenance.
 */
async function openWithSaveOrder(t: dbLogin.DbTarget, db: string): Promise<dbLogin.DbResult> {
  const read = await dbLogin.readBotLogin(t);
  if (!read.ok) return read;
  if (read.login.inRecovery) return { ok: false, cls: 'recovery', error: 'the database is in recovery' };
  const row = await dbLogin.runCall(t.container, dbLogin.metaPsql(t.container, db, runningOpenSql({ user: t.user, newId: newOrderId() }), { stdin: true }));
  if (!row.ok) {
    const cls = dbLogin.psqlFailureClass(row.stderr);
    return { ok: false, cls: cls === 'recovery' ? 'write-fence' : cls, error: row.error };
  }
  return dbLogin.openBotLogin(t);
}

type CoreResult = { refused: true; status: number; error: string } | { refused: false; result: OrderResult; notify: boolean; end?: OrderEnd };
type Mode = 'order' | 'resumed' | 'retry';

const refuse = (status: number, error: string): CoreResult => ({ refused: true, status, error });

/** Whether `inOp` is a Start or a Restart: its order starts a bot that is down, from maintenance too, and restarts a database that is READ-ONLY only until it restarts. */
const startsTheBot = (inOp: string | undefined): boolean => inOp === 'start' || inOp === 'restart';

/** Makes the database's container again, which ends a read-only setting that is not saved. What refuses the order, or null. */
async function restartReadOnly(botId: string, target: dbLogin.DbTarget, inOp: string, readOnly: boolean, commit?: string): Promise<string | null> {
  const built = await containerManager.buildForStartInOp(botId, inOp, { commit });
  if (built && !built.success) return `${readOnly ? "The bot's database is READ-ONLY until its container restarts" : "A restart of the bot's database is owed"}, and the manager could not write the compose file that restart needs (${built.error}), so Running was refused.`;
  try {
    containerManager.markRestartOwed(botId, 'fleetDb', READ_ONLY_REASON);
  } catch (err) {
    return built ? R12_BUILT(errText(err)) : R12(errText(err));
  }
  const up = await containerManager.startFleetDbSidecar(botId);
  if (!up.success) return R13_RESTARTED(`did not start (${up.error})`);
  const fence = await dbLogin.readWriteFence(target);
  return fence.ok && fence.on ? R13_RESTARTED('is still READ-ONLY') : null;
}

/**
 * One order under the op lock. 'order' records the intent first; 'resumed' (the reconciler's first look at a bot) runs
 * a cut order again in full; 'retry' (later passes) runs its remaining steps but never a start of the bot or its database.
 * Both take the order from the record read under the lock, and do nothing once it is settled.
 */
async function runCore(botId: string, ordered: BotRunState, orderedMessage: string, mode: Mode, onAdmit: () => void = () => {}, inOp?: string, { app: withApp, commit, at }: OrderInOp = {}): Promise<CoreResult> {
  const starts = startsTheBot(inOp) || withApp === 'start';
  const inst = containerManager.getBot(botId);
  if (!inst) return { refused: true, ...containerManager.noBot(inOp !== undefined) };
  const before = inst.maintenance ?? null;
  const current = maintenanceOf(inst);
  if (mode !== 'order' && current.settled) {
    return { refused: false, result: { settled: true, text: `${NAME[current.state]} is already confirmed; nothing ran again.` }, notify: false };
  }
  const to = mode === 'order' ? ordered : current.state;
  const message = mode === 'order' ? orderedMessage : current.message;
  // The order back of an open chain goes on while the manager stops; without it the bot would stay down.
  if (containerManager.isShuttingDown() && !(inOp !== undefined && inst.chain?.kind === inOp && to !== 'off')) return refuse(503, containerManager.SHUTDOWN_REFUSAL);
  const hold = containerManager.databaseHoldRefusal(botId, 'the state change');
  if (hold) return refuse(409, hold.error);
  const deleting = containerManager.deleteLaneRefusal(botId, 'a state change');
  if (deleting) return refuse(409, deleting.error);
  const switched = switchStateRefusal(inst, to);
  if (switched) return refuse(409, switched);
  const migrating = inOp === 'migrate' && containerManager.isBotBusy(botId) === 'migrate' ? null : containerManager.migrateRefusal(botId, 'order'); // R16
  if (migrating) return refuse(409, migrating.error);
  const kept = inOp === 'put-back' && containerManager.isBotBusy(botId) === 'put-back' ? null : containerManager.keptOpRefusal(botId, 'order');
  if (kept) return refuse(409, kept.error);
  const heldOrder = containerManager.heldOrderRefusal(botId) ?? containerManager.keptSharerRefusal(botId, 'a state change');
  if (heldOrder) return refuse(409, heldOrder.error);
  if (mode === 'order' && to === 'running' && inst.fleetDb && inst.fleetRestoreError) return refuse(409, R13(fleetBackup.shownRestoreNoticeFile(botId) ?? inst.fleetRestoreError.file));
  const kindRead = readKind(inst);
  if ('error' in kindRead) return refuse(409, kindRead.error);
  const kind = kindRead.kind;
  const hooks = hasHooks(inst);
  const saveOrder = kind === 'database' && declaresSaveOrder(inst);
  let target: dbLogin.DbTarget | null = null;
  if (kind === 'database') {
    const roleRefusal = dbLogin.botRoleRefusal(inst.fleetDb!.user);
    if (roleRefusal) return refuse(409, roleRefusal);
    target = { container: inst.fleetDb!.containerName, user: inst.fleetDb!.user };
  }
  const app = await containerManager.appContainerRunning(botId);
  if (app === null) return refuse(409, R11);
  let databaseRestarted = false;
  if (target && mode === 'order' && to === 'running') {
    const fence = await dbLogin.readWriteFence(target);
    // A restart owed for it stands for the pg_hba lines too, which this read does not show.
    const owed = fence.ok && !fence.on && !!inst.fleetDb!.restartOwed?.split(' and ').includes(READ_ONLY_REASON);
    if (starts && (owed || (fence.ok && fence.on && fence.persisted === false))) {
      const left = await restartReadOnly(botId, target, inOp!, fence.ok && fence.on, commit);
      if (left) return refuse(409, left);
      databaseRestarted = true;
    } else if (fence.ok && fence.on) return refuse(409, R13_FENCE(fence));
  }

  const leave = withApp === 'leave';
  const fromOff = !leave && startsFromOff(current);
  const laneStopped = !leave && (inOp ? starts : inst.laneStoppedAt !== undefined);
  const planned = orderPlan({ kind, to, fromOff, app, savedByBot: current.savedByBot, hooks, saveOrder, laneStopped });
  if ('refusal' in planned && mode === 'order') return refuse(409, planned.refusal === 'R7' ? R7 : planned.refusal === 'R9' ? R9 : R10);
  const fullPlan = 'steps' in planned ? planned.steps : [];
  const startOwed = fullPlan.includes('start');
  let steps = fullPlan;
  let retryDbFail: string | undefined;
  if (mode === 'retry') {
    const sidecar = target ? await dbLogin.sidecarRunning(target.container) : null;
    const dbSteps = (s: PlanStep) => s === 'order' || s === 'acks' || s === 'block' || s === 'end-sessions' || s === 'final' || s === 'open';
    if (target && sidecar !== true && fullPlan.some(dbSteps)) retryDbFail = sidecar === false ? RETRY_DB_DOWN : RETRY_DB_UNKNOWN;
    steps = fullPlan.filter(s => (s === 'hook' ? current.hook === 'unconfirmed' : s === 'stop' || dbSteps(s) && sidecar === true));
  } else if (mode === 'resumed' && current.hook === 'missing') {
    steps = fullPlan.filter(s => s !== 'hook' && s !== 'hook-wait');
  }

  let rec: MaintenanceRecord;
  if (mode === 'order') {
    const prior = before ? (current.settled ? { state: current.state, message: current.message } : current.prior) : undefined;
    rec = {
      state: to, message, orderedAt: at ?? new Date().toISOString(), settled: false,
      hook: hooks ? 'unconfirmed' : 'none', login: kind === 'database' ? 'unconfirmed' : 'not-managed',
      savedByBot: current.savedByBot, ...(prior ? { prior } : {}), ...(current.noAdmin ? { noAdmin: true } : {}),
    };
    if (saveOrder) {
      // P1: a new order keeps of the record before it only what the keep rule judges a standing row by.
      const was = current.fleet ?? {};
      const keys: Array<keyof MaintenanceSaveOrder> = to === 'running' ? ['orderId'] : ['orderId', 'blockedAt', 'askedBlocked'];
      const fleet: MaintenanceSaveOrder = {};
      for (const key of keys) if (was[key] !== undefined) (fleet as Record<string, unknown>)[key] = was[key];
      if (to !== 'running' || fleet.orderId) rec.fleet = fleet;
    }
    try {
      containerManager.updateInstanceMaintenance(botId, rec);
    } catch (err) {
      return refuse(500, databaseRestarted ? R13_RESTARTED(`runs, but the state change was not recorded (${errText(err)})`) : R12(errText(err)));
    }
    if (!inOp) containerManager.endOnlineWait(botId, 'change of its state');
  } else {
    rec = { ...current, settled: false, ...(current.fleet ? { fleet: { ...current.fleet } } : {}) };
    if (kind === 'database' && mode === 'resumed') rec.login = 'unconfirmed';
  }
  onAdmit();

  let notRecorded: string | undefined;
  const save = (r: MaintenanceRecord | null, botRuns = false): boolean => {
    try {
      containerManager.updateInstanceMaintenance(botId, r, botRuns);
      return true;
    } catch (err) {
      notRecorded = errText(err);
      return false;
    }
  };

  const o: Outcome = { kind, to, hooks, saveOrder, started: false, blockLanded: false, app, settled: false, savedByBot: rec.savedByBot, dbFail: retryDbFail, dbNotUp: retryDbFail === RETRY_DB_DOWN, startPlanned: startOwed };
  if (mode === 'retry') {
    o.startOwed = startOwed;
    if ('refusal' in planned) o.planRefused = planned.refusal;
  }
  if (mode !== 'order' && current.hook === 'missing') o.hook = { hook: 'missing' };
  if (databaseRestarted) await readFenceAfterStart(o, botId);
  let roleReady = false;
  const ensureRole = async (): Promise<boolean> => {
    if (roleReady) return true;
    if (o.loginNotManaged) return false;
    const role = await dbLogin.ensureManagerDbRole(target!);
    if (!role.ok) {
      const noAdmin = role.error === dbLogin.NO_ADMIN_ERROR;
      if (noAdmin) rec.noAdmin = true;
      // The manager blocks a login as that role alone, so in a database without it Running has nothing to open.
      if (noAdmin && to === 'running') o.loginNotManaged = true;
      else o.dbFail = adminFailText(role.error);
      return false;
    }
    roleReady = true;
    delete rec.noAdmin;
    return true;
  };
  // The stop removes the database's container with its log, so an Off reads the cause before it too, and later retries keep it.
  const readNoStart = async (): Promise<void> => {
    if (to === 'running' || !target) return;
    // Imported here: setAside imports this module.
    const reached = !o.dbFail && o.orderStop === undefined || o.dbFail === NO_ADMIN_OFF_REASON;
    const found = reached ? 'runs' : await (await import('./setAside')).noStartCause(inst.fleetDb!, to);
    if (found === 'runs') delete rec.noStart;
    else if (found) rec.noStart = found;
    o.noStart = o.dbFail === RETRY_DB_UNKNOWN ? undefined : rec.noStart;
  };
  const recordHook = (h: HookOutcome) => {
    o.hook = h;
    rec.hook = h.hook;
    if (h.hook === 'confirmed') rec.savedByBot = hookState(to);
    o.savedByBot = rec.savedByBot;
    if (h.hook === 'unconfirmed') rec.hookError = h.reason;
    else delete rec.hookError;
    if (to === 'running') return;
    if (h.hook === 'confirmed' && h.held) rec.held = h.held;
    else delete rec.held;
  };
  if (mode === 'order' && to !== 'running' && app === false && !steps.includes('hook') && !steps.includes('hook-wait')) rec.held = { state: 'not-running' };
  let dbTouched = false;
  let opened = false;
  let stopped = false;
  let orderLanded = false;
  let orderLogin: 'open' | 'blocked' | 'unread' | null = null;
  const fleetOf = (): MaintenanceSaveOrder => rec.fleet ?? (rec.fleet = {});

  for (const step of steps) {
    if (step === 'hook') {
      if (to === 'running' && kind === 'database' && !opened && !o.loginNotManaged) continue;
      recordHook(hookOutcome(await sendHook(inst, hookState(to), message), hookState(to)));
      if (!save(rec)) break;
    } else if (step === 'hook-wait') {
      if (o.dbFail || !o.started) continue;
      recordHook(await waitForHook(inst, to, message));
      if (!save(rec)) break;
    } else if (step === 'db-up') {
      dbTouched = true;
      if (await dbLogin.sidecarRunning(target!.container) !== true) {
        const built = starts ? await containerManager.buildForStartInOp(botId, inOp!, { commit }) : null;
        const up = built && !built.success ? built : await containerManager.startFleetDbSidecar(botId);
        if (!up.success) { o.dbFail = `the database did not start (${up.error})`; o.dbNotUp = true; continue; }
        await readFenceAfterStart(o, botId);
      }
      await ensureRole();
    } else if (step === 'order') {
      dbTouched = true;
      if (o.dbFail || !await ensureRole()) continue;
      const f = fleetOf();
      const read = await dbLogin.readBotLogin(target!);
      const login = !read.ok || read.login.canLogin === null ? 'unread' : read.login.canLogin ? 'open' : 'blocked';
      if (mode === 'retry' && f.orderFor === rec.orderedAt && login !== 'open') continue;
      orderLogin = login;
      delete f.verdict;
      const keepId = f.orderId && (login === 'open' || f.blockedAt) ? f.orderId : null;
      if (!keepId) {
        // L4: no earlier order's id or block mark may outlive a write that must make a new id.
        delete f.orderId;
        delete f.blockedAt;
        delete f.askedBlocked;
        if (!save(rec)) break;
      }
      const written = login === 'unread'
        ? { ok: false as const, error: `${LOGIN_READ_PREFIX}${read.ok ? `the role ${target!.user} does not exist` : read.error}` }
        : await writeSaveOrder(target!, inst.fleetDb!.db, { keepId, keepRestore: login !== 'open', message, user: target!.user });
      if (written.ok) {
        const w = written.row;
        Object.assign(f, { orderId: w.orderId, generation: w.generation, upMs: w.upMs, orderFor: rec.orderedAt });
        if (!w.kept) {
          delete f.blockedAt;
          f.askedBlocked = login === 'blocked';
        } else if (login === 'open') f.askedBlocked = false;
        delete f.orderFails;
        delete f.orderError;
        orderLanded = true;
        if (!save(rec)) break;
      } else {
        f.orderFails = (f.orderFails ?? 0) + 1;
        f.orderError = { reason: written.error, login };
        if (!save(rec)) break;
        if (login !== 'blocked' && f.orderFails < 2) {
          o.orderStop = written.error;
          break;
        }
      }
    } else if (step === 'acks') {
      if (o.dbFail || !orderLanded || orderLogin !== 'open') continue;
      const f = fleetOf();
      const started = Date.now();
      const deadline = started + MAINTENANCE_TIMING.ackWaitMs;
      const total = Math.round(MAINTENANCE_TIMING.ackWaitMs / 1000);
      try {
        for (;;) {
          const r = await readSaveRows(target!, inst.fleetDb!.db);
          if (r.ok) {
            if (!rowIsOrders(r.rows, f) || !r.rows.claims || r.rows.order!.upMs === null) break;
            const left = uncoveredOf(r.rows, f.orderId!);
            if (!left.length) break;
            waitingLines.set(botId, `${NAME[to]}: waiting for the bot on ${uniqueNames(left)} to save what it holds (${Math.floor((Date.now() - started) / 1000)} of ${total} seconds); this database still accepts its login.`);
          }
          if (Date.now() >= deadline) break;
          await pause(MAINTENANCE_TIMING.ackPollMs);
        }
      } finally {
        waitingLines.delete(botId);
      }
    } else if (step === 'final') {
      dbTouched = true;
      if (o.dbFail || !await ensureRole()) continue;
      const f = fleetOf();
      if (f.verdict) continue;
      const r = await readSaveRows(target!, inst.fleetDb!.db, { exempt: true });
      if (!r.ok) {
        o.finalFail = r.error;
        continue;
      }
      f.verdict = finalVerdict(r.rows, f, to === 'off' ? 'off' : 'maintenance', waysOfReplaced(botId, to), message);
      if (!save(rec)) break;
    } else if (step === 'block' || step === 'end-sessions' || step === 'open') {
      dbTouched = true;
      if (o.dbFail || !await ensureRole()) continue;
      if (step === 'block') {
        const r = await dbLogin.blockBotLogin(target!);
        if (r.ok) o.blockLanded = true;
        else o.dbFail = r.cls === 'recovery' ? RECOVERY_BLOCK : r.cls === 'write-fence' ? FENCED : `the database login could not be blocked (${r.error})`;
        if (r.ok && saveOrder) {
          fleetOf().blockedAt = new Date().toISOString();
          if (!save(rec)) break;
        }
      } else if (step === 'end-sessions') {
        const r = await dbLogin.endBotSessions(target!, MAINTENANCE_TIMING.sessionPauseMs);
        if (!r.ok) o.dbFail = 'left' in r && r.left !== undefined
          ? `${r.left} session(s) of the bot's database role were still open after three attempts to end them`
          : `the manager can't confirm the login is blocked: ${r.error}`;
      } else {
        const r = saveOrder ? await openWithSaveOrder(target!, inst.fleetDb!.db) : await dbLogin.openBotLogin(target!);
        if (r.ok) opened = true;
        else o.dbFail = r.cls === 'recovery' ? RECOVERY_OPEN : r.cls === 'write-fence' ? FENCED : r.error;
        if (!r.ok && r.cls === 'write-fence') {
          const fence = await dbLogin.readWriteFence(target!);
          o.fence = fence.ok && fence.on ? fence : {};
        }
      }
    } else if (step === 'stop') {
      stopped = true;
      await readNoStart();
      const r = await containerManager.stopBotInOp(botId, inOp ?? OP);
      if (!r.success && r.error !== 'Bot is not running') o.stopFail = r.error || 'no reason given';
      else if (rec.held?.state !== 'yes' && rec.held?.state !== 'stopped') {
        // J2, L3: the stop keeps the answer it replaced, and whether the login read blocked with no session then.
        const was = rec.held;
        const before = was?.state === 'no' ? { state: 'no' as const, guilds: was.guilds, files: was.files } : was?.state === 'unknown' ? { state: 'unknown' as const } : null;
        const shut = kind === 'database' && !o.dbFail && (o.blockLanded || !!rec.fleet?.blockedAt);
        rec.held = { state: 'stopped', ...(before ? { before } : {}), shut };
      }
    } else if (step === 'db-up-alone') {
      if (await dbLogin.sidecarRunning(target!.container) === true) continue;
      const r = await containerManager.startFleetDbSidecar(botId);
      if (!r.success) o.dbUpAloneFail = r.error || 'no reason given';
      else await readFenceAfterStart(o, botId);
    } else if (step === 'start') {
      if (o.dbFail) continue;
      const r = await containerManager.startBotInOp(botId, inOp ?? OP, { commit });
      o.start = r;
      if (r.success || r.error === 'Bot is already running') o.started = true;
      else o.startFail = r.error || 'no reason given';
      if (r.success) addBotStartWarning(o, r);
    }
  }
  if (mode === 'retry' && stopped && fullPlan.includes('db-up-alone') && await dbLogin.sidecarRunning(target!.container) !== true) o.dbDownAfterStop = true;

  const endOf = (why?: string): OrderEnd => ({ why, warning: startWarningsOf(o) || undefined, ran: app, runs: o.app, stays: staysText(o.hook, kind === 'database' && !o.loginNotManaged), ...(withApp && o.start ? { start: o.start } : {}) });
  const notify = (r: MaintenanceRecord) => mode !== 'retry' || r.settled || (r.lastError ?? null) !== (current.lastError ?? null);
  const unsaved = (text: string): CoreResult => {
    const changed = mode !== 'retry' || unsavedText.get(botId) !== text;
    unsavedText.set(botId, text);
    return { refused: false, result: { settled: false, text }, notify: changed, end: endOf(`the manager could not record how it ended (${notRecorded})`) };
  };
  if (!notRecorded) {
    if (kind === 'database' && (dbTouched || retryDbFail)) {
      if (o.dbFail || o.orderStop !== undefined) rec.login = 'unconfirmed';
      else if (o.loginNotManaged) rec.login = 'not-managed';
      else {
        // This pass reached the database, so an older cause ends before the read can fail.
        await readNoStart();
        const read = await dbLogin.readBotLogin(target!);
        if (!read.ok) {
          o.dbFail = to === 'running' ? `the manager can't confirm the login is open: ${read.error}` : `the manager can't confirm the login is blocked: ${read.error}`;
          rec.login = 'unconfirmed';
        } else if (to === 'running') {
          if (read.login.canLogin === true) rec.login = 'open';
          else { o.dbFail = 'the login read back as blocked after it was restored'; rec.login = 'unconfirmed'; }
        } else if (read.login.canLogin === false && !read.login.inRecovery) rec.login = 'blocked';
        else {
          o.dbFail = 'the login read back as open after it was blocked';
          rec.login = 'unconfirmed';
          if (read.login.canLogin === true) delete rec.fleet?.blockedAt;
        }
      }
    }
    await readNoStart();
    if (o.noStart?.endsWith(underWayNext(to)) && await dbLogin.sidecarRunning(target!.container) === false) o.noStart = o.noStart.replace(underWayNext(to), underWayDown(to));
    o.noAdmin = rec.noAdmin;
    o.app = await containerManager.appContainerRunning(botId, inst.sanitizedName);
    o.baseSettled = settledVerdict({ kind, to, hook: rec.hook, login: rec.login, app: o.app, startOwed, hooks });
    const needsVerdict = saveOrder && to !== 'running' && fullPlan.includes('final');
    if (needsVerdict) {
      o.verdict = rec.fleet?.verdict;
      if (!o.verdict && o.finalFail === undefined) o.finalFail = 'the read did not run in this pass';
    }
    o.settled = o.baseSettled && (!needsVerdict || !!o.verdict);
    const { text: orderLine, reason } = orderText(o);
    const text = withStartWarnings(orderLine, o);
    rec.settled = o.settled;
    if (reason) rec.lastError = reason;
    else delete rec.lastError;
    if (save(rec, o.settled && o.app === true)) {
      drift.delete(botId);
      unsavedText.delete(botId);
      return { refused: false, result: { settled: o.settled, text }, notify: notify(rec), end: endOf(reason) };
    }
    return unsaved(text + NOT_RECORDED(notRecorded!));
  }
  if (o.started) o.app = await containerManager.appContainerRunning(botId, inst.sanitizedName);
  const runs = o.started && o.app === true;
  return unsaved(`${NAME[to]} is not confirmed.${runs ? ' The bot was started and runs.' : ''}${NOT_RECORDED(notRecorded)}`);
}

async function runLockedCore(botId: string, to: BotRunState, message: string, mode: Mode, onAdmit?: () => void, inOp?: string, opts?: OrderInOp): Promise<CoreResult> {
  try {
    return await runCore(botId, to, message, mode, onAdmit, inOp, opts);
  } catch (err) {
    const text = unexpectedText(errText(err));
    try {
      const inst = containerManager.getBot(botId);
      if (inst?.maintenance) containerManager.updateInstanceMaintenance(botId, { ...inst.maintenance, settled: false, lastError: text });
    } catch (writeErr) {
      console.error(`[Maintenance] ${botId}: the unexpected error could not be recorded: ${errText(writeErr)}`);
    }
    throw err;
  }
}

/** Runs an order of a switch or of its check under the bot's op lock and answers its result; a refusal answers its text, unsettled. */
export async function runMaintenanceOrder(botId: string, to: BotRunState, message: string, opts: { resumed?: boolean; retry?: boolean } = {}): Promise<OrderResult> {
  const busy = containerManager.isBotBusy(botId);
  if (busy) return { settled: false, text: busyText(busy) };
  if (!containerManager.getBot(botId)) return { settled: false, text: containerManager.noBot(true).error };
  const mode: Mode = opts.retry ? 'retry' : opts.resumed ? 'resumed' : 'order';
  const core = await containerManager.withExternalBotOp(botId, OP, () => runLockedCore(botId, to, message, mode));
  return core.refused ? { settled: false, text: core.error } : core.result;
}

/** An order run by the holder of the bot's op lock under `op`: a lane (Migrate's Running after done), a Start, a Restart or a chain. */
export async function runOrderInOp(botId: string, to: BotRunState, message: string, op: string, opts?: OrderInOp): Promise<(OrderResult & Partial<OrderEnd>) | { refused: true; error: string }> {
  if (containerManager.isBotBusy(botId) !== op) return { refused: true, error: `the order must run under the '${op}' operation, which is not held` };
  const core = await runLockedCore(botId, to, message, 'order', undefined, op, opts);
  return core.refused ? { refused: true, error: core.error } : { ...core.result, ...core.end };
}

/** M4 of a migration: the bot's answer about the changes it holds, written beside the order it answers. */
export function recordHeld(botId: string, held: MaintenanceHeld): void {
  const inst = containerManager.getBot(botId);
  if (!inst?.maintenance) return;
  try {
    containerManager.updateInstanceMaintenance(botId, { ...inst.maintenance, held });
  } catch (err) {
    console.error(`[Maintenance] ${inst.displayName}: the bot's save answer could not be recorded: ${errText(err)}`);
  }
}

/** The route entry: answers once the order is refused or recorded; onDone gets the result of an accepted order. */
export async function orderMaintenance(botId: string, to: BotRunState, message: string, onDone: (result: OrderResult) => void): Promise<Admission> {
  if (!STATES.includes(to)) return { accepted: false, status: 400, error: R1 };
  if (message.length > MESSAGE_MAX) return { accepted: false, status: 400, error: R2 };
  if (!containerManager.getBot(botId)) return { accepted: false, ...containerManager.noBot() };
  const busy = containerManager.isBotBusy(botId);
  if (busy) return { accepted: false, status: 409, error: busyText(busy) };
  let admit!: (a: Admission) => void;
  const admitted = new Promise<Admission>(resolve => { admit = resolve; });
  let accepted = false;
  containerManager.withExternalBotOp(botId, OP, () => runLockedCore(botId, to, message, 'order', () => { accepted = true; admit({ accepted: true }); }))
    .then(core => {
      if (core.refused) admit({ accepted: false, status: core.status, error: core.error });
      else onDone(core.result);
    })
    .catch(err => {
      if (!accepted) {
        const op = containerManager.isBotBusy(botId);
        admit(op && op !== OP ? { accepted: false, status: 409, error: busyText(op) } : { accepted: false, status: 500, error: unexpectedText(errText(err)) });
      } else {
        onDone({ settled: false, text: unexpectedText(errText(err)) });
      }
    });
  return admitted;
}

/**
 * The durable answer to "is this bot in maintenance" for a lane that holds the bot's op lock under its own op name
 * from this call to its last step.
 */
export async function requireMaintenance(botId: string, need: 'database' | 'any'): Promise<MaintenanceProof> {
  const op = containerManager.isBotBusy(botId);
  if (!op || op === OP) return { ok: false, error: 'The maintenance check ran outside an operation on this bot, so its answer could not hold; nothing was changed' };
  const inst = containerManager.getBot(botId);
  if (!inst) return { ok: false, error: containerManager.noBotText() };
  const migrating = containerManager.migrateRefusal(botId, 'guard') ?? containerManager.keptOpRefusal(botId, 'guard');
  if (migrating) return { ok: false, error: migrating.error };
  const rec = maintenanceOf(inst);
  if (rec.state === 'running') return { ok: false, error: 'This bot is not in maintenance; put it into Maintenance or Off first' };
  if (!rec.settled) return { ok: false, error: `The bot's change to ${NAME[rec.state]} is not confirmed yet (${rec.lastError || 'the order has not finished'}), so it does not count as maintenance` };
  const kindRead = readKind(inst);
  if ('error' in kindRead) return { ok: false, error: kindRead.error };
  const kind = kindRead.kind;
  const state = rec.state;
  if (kind === 'database') {
    const target = { container: inst.fleetDb!.containerName, user: inst.fleetDb!.user };
    const read = await dbLogin.readBotLogin(target);
    if (!read.ok) return { ok: false, error: `The manager can't confirm the bot's database login is blocked: ${read.error}` };
    if (read.login.inRecovery) return { ok: false, error: "The database is a live copy in recovery, so it is not this bot's main database" };
    if (read.login.canLogin === null) return { ok: false, error: `The manager can't confirm the bot's database login is blocked: the role ${target.user} does not exist` };
    if (read.login.canLogin) return { ok: false, error: `The bot's database login is open although the state is ${NAME[state]}; the manager blocks it again within 30 seconds, then retry` };
    if (read.login.sessions > 0) return { ok: false, error: `${read.login.sessions} session(s) of the bot's database role are open although its login is blocked; retry in a moment` };
    return { ok: true, state, enforcement: 'database', botConfirmed: rec.hook === 'confirmed', ...(rec.held ? { held: rec.held } : {}) };
  }
  if (need === 'database') {
    if (kind === 'copy') return { ok: false, error: "This machine holds a live copy, so this manager cannot confirm the bot's database login is blocked" };
    if (kind === 'external' || kind === 'none' && postgresBackendOf(inst)) return { ok: false, error: "The bot's database is not run by this manager, so this manager cannot confirm its login is blocked" };
    return { ok: false, error: 'This bot keeps its data in files, so the manager cannot hold its database in maintenance' };
  }
  if (kind === 'none') return { ok: false, error: 'This bot has no database this manager blocks, so maintenance is not enforced on its data and the operation cannot run; nothing was changed' };
  if (kind !== 'json') return { ok: false, error: "This manager does not block this bot's database login, so its database does not enforce maintenance and the operation cannot run; nothing was changed" };
  if (state === 'off') {
    const app = await containerManager.appContainerRunning(botId);
    if (app === null) return { ok: false, error: "Docker did not say whether the bot runs, so the manager can't confirm it is off" };
    if (app) return { ok: false, error: 'The state is Off, but the bot runs; choose Off again' };
    return { ok: true, state, enforcement: 'stopped', botConfirmed: rec.hook === 'confirmed', ...(rec.held ? { held: rec.held } : {}) };
  }
  const h = hookOutcome(await sendHook(inst, 'maintenance', rec.message), 'maintenance');
  if (h.hook !== 'confirmed') return { ok: false, error: `The bot did not confirm it is in maintenance (${h.hook === 'missing' ? 'its build has no maintenance hook' : h.reason})` };
  return { ok: true, state, enforcement: 'hook', botConfirmed: true, ...(h.held ? { held: h.held } : {}) };
}

function postgresBackendOf(inst: InstanceConfig): boolean {
  try {
    const { vars } = envManager.getEnvVarsWithStatus(inst.id);
    return postgresBackend(inst, { ...(inst.envVars || {}), ...vars });
  } catch {
    return false;
  }
}

// ─── The Database screen's state line ───

type LiveLogin = { down: true } | { ok: false; error: string } | { ok: true; login: dbLogin.BotLogin };

const NOT_SENT_LINE = 'State: Running. The bot was stopped when this was set, so nothing was sent to it; its data folder says maintenance, so it boots in maintenance and leaves it when you choose Running again while it runs.';

export function maintenanceView(rec: MaintenanceRecord, kind: MaintenanceKind | null, driftText: string | null, live?: LiveLogin, migrating?: MigrateTo): string {
  const name = NAME[rec.state];
  if (migrating) {
    const x = migrating === 'postgres' ? 'Postgres' : 'JSON files';
    return kind === 'database'
      ? `State: Maintenance. A data migration to ${x} is open, so the bot's database login is open for it until the migration ends.`
      : `State: Maintenance. A data migration to ${x} is open.`;
  }
  if (driftText) return driftText;
  if (!rec.settled) return `State: ${name}, not confirmed: ${rec.lastError || 'the order has not finished'}`;
  if (rec.state === 'running' && rec.hook === 'not-sent') return NOT_SENT_LINE;
  if (rec.state === 'running') return 'State: Running.';
  if (kind === 'database') {
    if (!live || 'down' in live) return `State: ${name}. The database is not running, so its login cannot be read now; the block is stored in the database and holds when it starts.`;
    if (!live.ok) return `State: ${name}. The manager can't confirm the database login is blocked: ${live.error}.`;
    if (live.login.inRecovery) return `State: ${name}. The manager can't confirm the database login is blocked: the database is a live copy in recovery.`;
    if (live.login.canLogin === true) return `State: ${name}, but the bot's database login is open; the manager blocks it again within 30 seconds.`;
    if (live.login.canLogin === null) return `State: ${name}. The manager can't confirm the database login is blocked: the bot's database role does not exist.`;
    if (live.login.sessions > 0) return `State: ${name}. The manager can't confirm the database login is blocked: ${live.login.sessions} session(s) of the bot's role are still open.`;
    return rec.state === 'off'
      ? "State: Off. The bot is stopped, and its database login is blocked with none of its sessions open."
      : "State: Maintenance. The bot's database login is blocked and none of its sessions is open.";
  }
  if (rec.state === 'off') return 'State: Off. The bot is stopped.';
  return `State: Maintenance, through the bot's own answer.${kind === 'copy' ? COPY_TAIL : kind === 'external' ? EXTERNAL_TAIL : ''}`;
}

/** The GET answer: the record, the kind and the state line, with a live login read for a database bot. */
export async function maintenanceStatus(inst: InstanceConfig, driftText: string | null): Promise<{ state: BotRunState; message: string; settled: boolean; kind: MaintenanceKind | null; orderedAt: string; lastError: string | null; summary: string; held: MaintenanceHeld | null }> {
  const rec = maintenanceOf(inst);
  const kindRead = readKind(inst);
  const kind = 'kind' in kindRead ? kindRead.kind : null;
  let live: LiveLogin | undefined;
  if (kind === 'database' && rec.settled && rec.state !== 'running' && !driftText && !inst.migrate) {
    const target = { container: inst.fleetDb!.containerName, user: inst.fleetDb!.user };
    const up = await dbLogin.sidecarRunning(target.container);
    if (up === true) {
      live = await dbLogin.readBotLogin(target);
      // One read without the wait an order takes, so the screens get their answer in time.
      const cause = live.ok ? 'runs' : await (await import('./setAside')).noStartCause(inst.fleetDb!, rec.state, false);
      if (cause && cause !== 'runs') live = { ok: false, error: cause };
    }
    else if (up === false) live = { down: true };
    else live = { ok: false, error: 'docker did not say whether the database runs' };
  }
  const waiting = !rec.settled ? waitingLines.get(inst.id) : undefined;
  return {
    state: rec.state, message: rec.message, settled: rec.settled, kind, orderedAt: rec.orderedAt,
    lastError: rec.lastError ?? null, summary: waiting ?? maintenanceView(rec, kind, driftText, live, inst.migrate?.to),
    held: rec.state !== 'running' && rec.held ? rec.held : null,
  };
}

// ─── The reconciler ───

const drift = new Map<string, string>();
const unsavedText = new Map<string, string>();
const loggedDrift = new Map<string, string>();
/** The provisioning error last logged per container, so each distinct one is logged once. */
const provisionLogged = new Map<string, string>();
let reconcilerTimer: NodeJS.Timeout | null = null;
let passRunning = false;
/** The unsettled orders the first pass found, by bot, until each is admitted to run again; null before the first pass. */
let cutOrders: Map<string, string> | null = null;
let listener: ((botId: string, result: OrderResult, notify: boolean) => void) | null = null;

export function getMaintenanceDrift(botId: string): string | null {
  return drift.get(botId) ?? null;
}

/**
 * Receives the result of each order the reconciler runs again; `notify` is false for a retry that did not settle and
 * whose error text did not change, so the routes update the bot without a new message.
 */
export function setMaintenanceListener(fn: ((botId: string, result: OrderResult, notify: boolean) => void) | null): void {
  listener = fn;
}

export function resetMaintenanceState(): void {
  drift.clear();
  unsavedText.clear();
  loggedDrift.clear();
  provisionLogged.clear();
  waitingLines.clear();
  passRunning = false;
  cutOrders = null;
  dbLogin.resetManagerRoleCache();
}

function setDrift(inst: InstanceConfig, text: string, log?: string): void {
  drift.set(inst.id, text);
  if (log && loggedDrift.get(inst.id) !== text) {
    loggedDrift.set(inst.id, text);
    console.warn(log);
  }
}

function clearDrift(botId: string): void {
  drift.delete(botId);
  loggedDrift.delete(botId);
}

function rerun(inst: InstanceConfig, rec: MaintenanceRecord, mode: 'resumed' | 'retry', onAdmit?: () => void): Promise<void> {
  return containerManager.withExternalBotOp(inst.id, OP, () => runLockedCore(inst.id, rec.state, rec.message, mode, onAdmit))
    .then(core => { if (!core.refused) listener?.(inst.id, core.result, core.notify); })
    .catch(err => console.error(`[Maintenance] ${inst.displayName}: running the order ${NAME[rec.state]} again failed: ${errText(err)}`));
}

/**
 * Each pass: a container whose roles this process confirmed gets the drift read; any other, or one the drift read
 * drops, is provisioned. A failure is logged once per distinct error. A database waiting for a push, or one a push
 * left unfinished, is skipped (as ensureMainGeneration skips it): the push makes smdb_manager itself.
 */
async function provisionPass(inst: InstanceConfig, target: dbLogin.DbTarget): Promise<void> {
  if (inst.fleetDb!.receive || inst.fleetDb!.pushBroken) return;
  const role = await dbLogin.ensureManagerDbRole(target);
  if (!role.ok) return;
  const db = inst.fleetDb!.db;
  if (dbLogin.isRolesConfirmed(target.container) && await dbLogin.checkRolesDrift({ container: target.container, db })) return;
  // Imported here, so this module adds no import edge to fleetReplication.
  const r = await (await import('./fleetReplication')).provisionManagedRoles(inst)
    .catch(err => ({ ok: false as const, cls: 'other' as const, error: errText(err) }));
  if (r.ok || r.cls === 'in-recovery') {
    provisionLogged.delete(target.container);
    return;
  }
  if (provisionLogged.get(target.container) === r.error) return;
  provisionLogged.set(target.container, r.error);
  console.warn(`[Maintenance] ${inst.displayName}: the database's roles could not be set up: ${r.error}`);
}

async function reconcileBot(listed: InstanceConfig): Promise<void> {
  const inst = containerManager.getBot(listed.id);
  if (!inst) return;
  if (containerManager.isBotBusy(inst.id) || containerManager.databaseHoldRefusal(inst.id, 'the maintenance check')) return;
  if (inst.migrate || inst.chain || containerManager.keptOpOpen(inst)) return;
  if (inst.laneStoppedAt !== undefined && maintenanceOf(inst).settled && await containerManager.appContainerRunning(inst.id) === true) {
    await containerManager.withExternalBotOp(inst.id, OP, async () => {
      const now = containerManager.getBot(inst.id);
      if (now && maintenanceOf(now).settled && await containerManager.appContainerRunning(inst.id) === true) containerManager.clearLaneStop(inst.id);
    }).catch(err => console.error(`[Maintenance] ${inst.displayName}: the mark that a lane stopped the bot could not be removed while the bot runs: ${errText(err)}`));
  }
  const kindRead = readKind(inst);
  if ('error' in kindRead) return;
  const kind = kindRead.kind;
  const rec = maintenanceOf(inst);
  if (rec.state !== 'off' && drift.get(inst.id) === D_OFF) clearDrift(inst.id);
  let target: dbLogin.DbTarget | null = null;
  if (kind === 'database' && !dbLogin.botRoleRefusal(inst.fleetDb!.user)) target = { container: inst.fleetDb!.containerName, user: inst.fleetDb!.user };
  const sidecar = target ? await dbLogin.sidecarRunning(target.container) : null;
  if (target && sidecar === true) await provisionPass(inst, target);

  if (!rec.settled) {
    if (cutOrders?.get(inst.id) === rec.orderedAt) {
      void rerun(inst, rec, 'resumed', () => {
        cutOrders?.delete(inst.id);
        console.log(`[Maintenance] ${inst.displayName}: the manager restarted before the order ${NAME[rec.state]} of ${rec.orderedAt} was confirmed; running it again`);
      });
    } else {
      await rerun(inst, rec, 'retry');
    }
    return;
  }

  const app = await containerManager.appContainerRunning(inst.id);
  if (rec.state === 'off') {
    if (app === true) {
      const now = containerManager.getBot(inst.id);
      const stored = now ? maintenanceOf(now) : null;
      if (stored?.state === 'off' && stored.settled) setDrift(inst, D_OFF);
    } else if (app === false) clearDrift(inst.id);
  }
  if (rec.hook === 'unconfirmed' && app === true && rec.state !== 'off' && hasHooks(inst)) {
    await containerManager.withExternalBotOp(inst.id, OP, async () => {
      const now = containerManager.getBot(inst.id);
      const stored = now ? maintenanceOf(now) : null;
      if (!stored || !stored.settled || stored.state !== rec.state || stored.hook !== 'unconfirmed') return;
      const h = hookOutcome(await sendHook(inst, hookState(stored.state), stored.message), hookState(stored.state));
      if (h.hook === 'unconfirmed') return;
      const next: MaintenanceRecord = { ...stored, hook: h.hook, ...(h.hook === 'confirmed' ? { savedByBot: hookState(stored.state) } : {}) };
      if (stored.state !== 'running') {
        if (h.hook === 'confirmed' && h.held) next.held = h.held;
        else delete next.held;
      }
      if (h.hook === 'confirmed' && (next.lastError?.startsWith(NOT_TAKEN) || next.lastError?.startsWith(CANT_TELL_TAKEN))) delete next.lastError;
      containerManager.updateInstanceMaintenance(inst.id, next);
      if (h.hook === 'confirmed') console.log(`[Maintenance] ${inst.displayName}: the bot took the ${NAME[stored.state]} order on a retry`);
    }).catch(err => console.error(`[Maintenance] ${inst.displayName}: the hook retry failed: ${errText(err)}`));
  }
  if (!target || sidecar !== true) return;
  const read = await dbLogin.readBotLogin(target);
  if (!read.ok || read.login.inRecovery) return;
  const latest = containerManager.getBot(inst.id);
  const current = latest ? maintenanceOf(latest) : null;
  if (!current?.settled) return;
  if (current.state === 'running') {
    if (read.login.canLogin === false && hasSwitchMark(latest!)) return;
    if (read.login.canLogin === false) setDrift(inst, D_LOGIN, `[Maintenance] ${inst.displayName}: the bot's database login is blocked while its state is Running`);
    else if (read.login.canLogin === true) clearDrift(inst.id);
    return;
  }
  if (read.login.canLogin !== true) return;
  await containerManager.withExternalBotOp(inst.id, OP, async () => {
    const t = target!;
    const now = containerManager.getBot(inst.id);
    const stored = now ? maintenanceOf(now) : null;
    if (!stored || !stored.settled || stored.state === 'running') return;
    clearBlockedAt(inst.id);
    const role = await dbLogin.ensureManagerDbRole(t);
    if (!role.ok) return;
    const blocked = await dbLogin.blockBotLogin(t);
    if (!blocked.ok) return;
    await dbLogin.endBotSessions(t, MAINTENANCE_TIMING.sessionPauseMs);
    console.warn(`[Maintenance] ${inst.displayName}: the database login was open while the state is ${NAME[stored.state]}; blocked it again`);
  }).catch(err => console.error(`[Maintenance] ${inst.displayName}: blocking the login again failed: ${errText(err)}`));
}

/** One pass over every bot; a pass that finds the previous one still running does nothing. */
export async function reconcileMaintenance(): Promise<void> {
  if (passRunning) return;
  passRunning = true;
  try {
    if (containerManager.registryFault() || containerManager.isShuttingDown()) return;
    const bots = containerManager.getAllBots();
    cutOrders ??= new Map(bots.filter(b => !maintenanceOf(b).settled).map(b => [b.id, maintenanceOf(b).orderedAt]));
    for (const inst of bots) {
      if (containerManager.isShuttingDown()) return;
      try {
        await reconcileBot(inst);
      } catch (err) {
        console.error(`[Maintenance] ${inst.displayName}: the state check failed: ${errText(err)}`);
      }
    }
  } finally {
    passRunning = false;
  }
}

export function startMaintenanceReconciler(): void {
  if (reconcilerTimer) return;
  void reconcileMaintenance();
  reconcilerTimer = setInterval(() => { void reconcileMaintenance(); }, MAINTENANCE_TIMING.reconcileMs);
  reconcilerTimer.unref?.();
}

export function stopMaintenanceReconciler(): void {
  if (reconcilerTimer) clearInterval(reconcilerTimer);
  reconcilerTimer = null;
}
