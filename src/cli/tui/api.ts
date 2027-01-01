import { Client, CliResponse } from '../client';
import { KeptVolume, readKeptVolume } from '../keptvolume';
import type { ModuleRepoEntry } from '../../config/moduleRepos';
import type { DevSiteView } from '../../instance/devSite';
import type { WorkLine } from '../../instance/work';
import type { ChainRecord, DatabaseUp, FailedWork, GoneWork, LastWork } from '../../types';
import { waitForEvent, WaitTimeoutError } from '../waiter';

export interface Bot {
  id: string;
  displayName?: string;
  status?: string;
  sourceType?: string;
  /** The address of its code; null for a bot from a finished image. */
  sourceUrl?: string | null;
  activeOp?: string | null;
  /** Served by the list (containerManager getReconcileRead): when the manager last read the bot's containers; null before the first check, and after an operation whose own check docker did not answer. */
  statusCheckedAt?: string | null;
  servicesUp?: string[] | null;
  /** Served by the list: whether docker runs the container of the bot's database or live copy; null without one and while statusCheckedAt is null. */
  databaseUp?: DatabaseUp;
  /** Served by the list: the ids of the other bots on this machine whose Database URL names this bot's database; null when the manager can't tell. */
  databaseUsers?: string[] | null;
  fleetDb?: FleetDbView | null;
  fleetDbReplica?: {
    containerName?: string; copyCleared?: boolean; takeover?: unknown; slot?: string; primaryHost?: string; primaryPort?: number; autoRebuildHeldAt?: string; rebuildDumps?: number[]; restartOwed?: string;
  } | null;
  /** Each volume that Remove replica left, and what it held then. */
  fleetDbReplicaKept?: Array<{ volume?: string; held?: string }>;
  /** Why a deployed compose still sets the database's old values. */
  fleetDbPinsWarning?: string;
  /** A new database list that the running bot was offered and did not confirm. */
  addressesPush?: { state?: string; error?: string; at?: string };
  /** When a move of the database stopped the running bot; gone once it runs. */
  laneStoppedAt?: string;
  projectVolumesUnverified?: boolean;
  /** The stored records that fleetBackup and fenceStuck are made from. */
  fleetRestoreError?: { text?: string };
  fleetFenceStuck?: Record<string, { text?: string }>;
  fleetBackupTests?: { main?: { last?: BackupTest }; copy?: { last?: BackupTest } };
  fleetBackupAlerts?: Record<string, BackupAlert>;
  /** A standby seed in flight, or one that stopped and waits for the operator: parked (src/types/index.ts FleetReplicaSeedRecord). */
  fleetDbReplicaSeed?: { phase?: string; parked?: boolean; lastError?: string; purpose?: string; auto?: boolean; rebuildCause?: string } | null;
  /** The owner's messages about this machine's copy that stand now. */
  fleetCopyAlerts?: { held?: BackupAlert; stopped?: BackupAlert; rebuilt?: BackupAlert } | null;
  dataPlace?: 'json' | 'outside' | null;
  fleetBackup?: FleetBackupStatus | null;
  fleetWorker?: boolean;
  hasDbBackups?: boolean;
  appHooks?: boolean;
  /** Served by the list: the app declares a console the manager runs Bot settings through. */
  botSettings?: boolean;
  /** Module repositories of the install form the bot does not have yet. */
  firstRepos?: WaitingRepo[];
  maintenance?: {
    state?: string; message?: string; settled?: boolean; orderedAt?: string; lastError?: string | null; held?: Held | null;
    hook?: string; login?: string; savedByBot?: string | null; hookError?: string; noStart?: string; noAdmin?: boolean;
    fleet?: { verdict?: { kind?: string; text?: string }; orderError?: { reason?: string } };
  } | null;
  maintenanceDrift?: string | null;
  fenceStuck?: string | null;
  /** Served by the list: the hand-over stopped this database for a copy with no address. */
  takeBack?: boolean;
  /** Served by the list: a hand-over, finished or not, to a copy with no address. */
  noAddress?: boolean;
  /** Served by the list: the ways on of a main that another database replaced (fleetSwitch.ts replacedWays). */
  replacedWays?: string | null;
  migrate?: MigrateRecordView | null;
  migrateLast?: MigrateLastView | null;
  updateAvailable?: boolean;
  updateCantConfirm?: string;
  behindBy?: number;
  hasBeenStarted?: boolean;
  lastStartAt?: number;
  publicUrl?: string;
  webAuth?: WebAuthMode;
  webOpenUrl?: string | null;
  /** Served by the list for an app that declares a dev site. */
  devSite?: DevSiteView;
  /** The operator's choice for the dev site: off, or none needed; null when there is none. */
  devSiteChoice?: 'off' | 'none' | null;
  hostPort?: number;
  webUiPath?: string;
  webUiReady?: boolean;
  /** Served by the list for a bot that has reported: what it last said about itself; state null when that is too old to confirm. */
  report?: BotReportView;
  /** How the bot's last Update ended (src/types/index.ts UpdateOutcome); absent before the first one. */
  lastUpdate?: { finishedAt?: string; text?: string; unsure?: true; result?: string };
  /** How the bot's last start, stop, restart, build, update or Back up now ended; null before the first one. */
  lastWork?: LastWorkView | null;
  /** The start, restart or update after which the manager waits until the bot says that it is online; null when it waits for none. */
  onlineWait?: { id: string } | null;
  /** The last of them that failed and had lines. */
  failedWork?: FailedWork | null;
  /** A Back up now that runs; it does not show in activeOp. */
  backupRunning?: { id: string; startedAt: string } | null;
  /** An open work of several steps; null when there is none. */
  chain?: ChainRecord | null;
  /** The commit whose Update did not end updated: the auto-update skips it. */
  skipCommit?: string;
  /** The last message that an Update's end owed the owner. */
  ownerMessage?: { sent?: boolean };
  pendingApply?: boolean;
  lane?: LaneView | null;
  cutOp?: CutOpView | null;
  lastBuiltCommit?: string;
  sourceHead?: string | null;
  imageRef?: string;
  source?: { id?: string; composeName?: string; url?: string } | null;
  sourceId?: string | null;
  autoUpdate?: boolean;
  autoUpdateInterval?: number;
  autoUpdateHour?: number;
  keptSets?: KeptSetView[];
  keptOp?: KeptOpView | null;
  keptLast?: KeptLastView | null;
  /** What Start on a new database would keep (bots.ts keptStartFields); null when the list could not tell. */
  keptStartVariant?: 'main' | 'copy' | 'folder' | null;
  keptNoAdminOff?: boolean;
  /** The main that this instance joined (src/types/index.ts FleetJoinRecord). */
  fleetJoin?: {
    host?: string; port?: number; machine?: string; addressesReadAt?: number; addressesError?: string; readFrom?: { host?: string; port?: number; machine?: string }; pending?: { since?: string; error?: string };
  } | null;
  /** Served by the list (containerManager getReconcileRead): the services docker runs for the bot; null while statusCheckedAt is null. */
  containersLive?: string[] | null;
}

/** `waits`: its containers run, and the manager still waits until the bot says that it is online; the outcome comes after that. */
export type LastWorkView = LastWork & { waits?: true };

/** A bot's last report (src/instance/botReport.ts current). */
export interface BotReportView {
  state: 'starting' | 'online' | 'waiting' | 'held' | null;
  detail?: string;
  at: number;
}

/** A module repository given at the install that waits for the bot (src/types/index.ts FirstRepo). */
export interface WaitingRepo {
  id: string;
  name: string;
  url: string;
  branch: string;
  hasToken?: boolean;
  sent?: { at?: number };
  refused?: string;
  error?: string;
}

/** A kept set (src/types/index.ts KeptDataSet), with the fields its line names. */
export interface KeptSetView {
  id: string;
  by?: string;
  folder?: string | null;
  db?: { volume?: string } | null;
  copy?: { volume?: string } | null;
}

/** An open Start on a new database, Put back or Delete (src/types/index.ts KeptOpRecord). */
export interface KeptOpView {
  op: 'new-start' | 'put-back' | 'delete';
  set: string;
  asideSet?: string;
  step?: string;
  parts?: string[];
  undo?: true;
  keptSsl?: boolean;
  folderMissing?: true;
  folderGone?: true;
  lastError?: string;
}

/** The last kept operation's outcome (src/types/index.ts KeptLast). */
export interface KeptLastView {
  op?: string;
  set?: string;
  outcome?: 'done' | 'failed';
  text?: string;
  at?: string;
}

/** A lane in flight, cut short, or ended with a start owed (InstanceLane in src/types/index.ts). */
export interface LaneView {
  ended?: boolean;
  op?: string;
  wasRunning?: boolean;
  keepData?: boolean;
  startedAt?: string;
  interrupted?: boolean;
}

/** An operation a manager restart cut (containerManager.ts CutOp). */
export type CutOpView = { op?: string; startedAt?: string; unknown?: undefined } | { unknown: true };

export type WebAuthMode = 'auto' | 'managed' | 'public';

/** The bot's last answer about the changes it holds (src/types/index.ts MaintenanceHeld). */
export interface Held {
  state?: string;
  guilds?: number;
  files?: number;
  note?: string;
}

/** An open migration record (src/types/index.ts MigrateRecord), as the list route and GET migrate carry it. */
export interface MigrateRecordView {
  to?: string;
  phase?: string;
  text?: string;
  openedAt?: string | number;
}

/** The last migration's outcome (src/types/index.ts MigrateLast). */
export interface MigrateLastView {
  to?: string;
  outcome?: string;
  text?: string;
  at?: string;
  /** A person saw how it ended. */
  seen?: boolean;
}

export interface BackupAlert {
  text?: string;
  since?: number;
  dm?: string;
  dmAt?: number;
  dmError?: string;
  dmPlace?: string;
  dmNote?: string;
  dmRepeat?: boolean;
}

export interface BackupTest {
  file?: string;
  startedAt?: number;
  finishedAt?: number;
  result?: string;
  text?: string;
  tables?: number;
  rows?: number;
}

/** One family of fleetBackupStatus. */
export interface BackupFamilyStatus {
  family?: 'main' | 'copy';
  enabled?: boolean;
  hour?: number;
  paused?: boolean;
  lastFile?: string | null;
  lastAt?: number | null;
  dataAt?: number | null;
  lastError?: string | null;
  failingSince?: number | null;
  listError?: string | null;
  skip?: 'scope' | 'seed' | 'kept' | 'aside' | 'notice' | null;
  test?: BackupTest | null;
  alerts?: { dumps?: BackupAlert | null; test?: BackupAlert | null; down?: BackupAlert | null };
  /** The database does not run while the bot does; error: why the manager could not start it. */
  down?: { since: number; error: string | null } | null;
}

/** fleetBackupStatus, carried by every bot of the list. */
export interface FleetBackupStatus {
  enabled?: boolean;
  hour?: number;
  scoped?: boolean | null;
  restoreError?: string | null;
  restoreErrorAt?: string | null;
  main?: BackupFamilyStatus | null;
  copy?: BackupFamilyStatus | null;
}

/** The switch records of a bot's fleetDb as the list route sends them (src/types/index.ts FleetDbRecord). */
export interface FleetDbView {
  containerName?: string;
  /** slotWalKeepMb: written by a finished Enable; disablingSince: a Disable began and did not finish. */
  replication?: { publicHost?: string; hostPort?: number; slotWalKeepMb?: number; disablingSince?: string; keptPlain?: string[] } | null;
  keptPlain?: string[];
  retiringAt?: string;
  handover?: {
    mode?: string; phase?: string; machine?: string; host?: string; hasCode?: boolean; at?: string; lastCheck?: string; rejoinCancelledAt?: string; file?: string;
    lastError?: string; rejoinOwed?: boolean; rejoinError?: string;
  } | null;
  receive?: { expiresAt?: string; safetyDump?: string } | null;
  replacedBy?: { machine?: string; generation?: number; blockError?: string; off?: { state?: string; held?: Held; at?: string; error?: string }; dm?: OwnerDmView } | null;
  mainConflict?: { machine?: string; blockError?: string; dm?: OwnerDmView } | null;
  pushBroken?: { at?: string; safetyDump?: string } | null;
  switchNotice?: { generation?: number; state?: string; triedAt?: number; note?: string; channel?: string; tie?: boolean; pinned?: boolean; waiting?: boolean; error?: string };
  formerMain?: { machine?: string; checkError?: { kind?: string; reason?: string } };
  restartOwed?: string;
  noStart?: boolean;
}

/** What became of a message to the owner about two mains (src/types/index.ts OwnerDm). */
export interface OwnerDmView {
  state?: string;
  error?: string;
}

/** 'apply' is the start route on a running bot that holds a pending change (containerManager.ts startBotImpl); 'stop-database' the stop route for the database of a bot that does not run. */
export type ActionKind = 'start' | 'stop' | 'stop-database' | 'restart' | 'build' | 'update' | 'apply';
/** The kinds that the stop route answers itself. */
export type StopKind = 'stop' | 'stop-database';

export interface ActionResult {
  ok: boolean | null;
  text: string;
}

export interface Frame {
  event: string;
  data: unknown;
}

export interface Container {
  name: string;
  state: string;
  status: string;
  service?: string;
  app?: boolean;
}

const BUILD_WAIT_MS = 30 * 60_000;

// The same routes and events as the dbm verbs in commands.ts. A start, restart or apply builds first when the image is missing, so it has a build's limit.
const LIFECYCLE: Record<Exclude<ActionKind, StopKind>, { route: string; success: string; fail: string; waitMs: number }> = {
  start: { route: 'start', success: 'bot:started', fail: 'bot:start-failed', waitMs: BUILD_WAIT_MS },
  restart: { route: 'restart', success: 'bot:restarted', fail: 'bot:restart-failed', waitMs: BUILD_WAIT_MS },
  build: { route: 'build', success: 'bot:built', fail: 'bot:build-failed', waitMs: BUILD_WAIT_MS },
  update: { route: 'update', success: 'bot:rebuilt', fail: 'bot:pull-failed', waitMs: BUILD_WAIT_MS },
  apply: { route: 'start', success: 'bot:started', fail: 'bot:start-failed', waitMs: BUILD_WAIT_MS },
};

export function botName(bot: Bot): string {
  return bot.displayName || bot.id;
}

/** What an action is told to act on: the bot, or the database of the bot. */
export function actionName(kind: ActionKind, bot: Bot): string {
  if (kind !== 'stop-database') return botName(bot);
  const what = !bot.fleetDbReplica ? 'database' : bot.fleetDb ? 'databases' : 'copy of the database';
  return `the ${what} of ${botName(bot)}`;
}

function errorText(res: CliResponse): string {
  const b = res.body as { error?: unknown; message?: unknown } | null;
  if (b && typeof b === 'object') {
    if (typeof b.error === 'string' && b.error) return b.error;
    if (typeof b.message === 'string' && b.message) return b.message;
  }
  if (typeof res.body === 'string' && res.body.trim()) return res.body.trim();
  return `HTTP ${res.status}`;
}

function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function listBots(client: Client): Promise<Bot[]> {
  return (await readBotList(client)).bots;
}

/** The manager's BOT_PORT_BIND now, as GET /api/bots reports it. */
export interface PortBind { bind: string; loopback: boolean }

const LIST_READ_MS = 30_000;

/** GET /api/bots: the bots, how the works of removed bots ended, the deployment mode when the manager could decide it, and BOT_PORT_BIND. */
export async function readBotList(client: Client, limitMs = LIST_READ_MS): Promise<{ bots: Bot[]; goneWork: GoneWork[]; deploymentMode: string | null; portBind: PortBind | null; timeZone: string | null }> {
  let res: CliResponse;
  try {
    res = await withinLimit(client.request('GET', '/api/bots'), limitMs);
  } catch (err) {
    throw new Error(why(err));
  }
  const body = res.body as { success?: boolean; bots?: unknown; goneWork?: unknown; deploymentMode?: unknown; portBind?: { bind?: unknown; loopback?: unknown }; timeZone?: unknown } | null;
  if (!res.ok || !body || typeof body !== 'object' || body.success === false) throw new Error(errorText(res));
  if (!Array.isArray(body.bots)) throw new Error('the answer held no bot list');
  const mode = typeof body.deploymentMode === 'string' && body.deploymentMode ? body.deploymentMode : null;
  const pb = body.portBind;
  const portBind = pb && typeof pb === 'object' && typeof pb.bind === 'string' && pb.bind && typeof pb.loopback === 'boolean'
    ? { bind: pb.bind, loopback: pb.loopback } : null;
  const timeZone = typeof body.timeZone === 'string' && body.timeZone ? body.timeZone : null;
  return { bots: body.bots as Bot[], goneWork: Array.isArray(body.goneWork) ? body.goneWork as GoneWork[] : [], deploymentMode: mode, portBind, timeZone };
}

const VERB: Record<ActionKind, string> = { start: 'start', stop: 'stop', 'stop-database': 'stop', restart: 'restart', build: 'build', update: 'update', apply: 'apply the pending change to' };

function doneText(kind: ActionKind, name: string, warning?: unknown): string {
  const base = {
    start: `Started ${name}.`,
    stop: `Stopped ${name}.`,
    'stop-database': `Stopped ${name}.`,
    restart: `Restarted ${name}.`,
    build: `Built ${name}.`,
    update: `Updated ${name} from its source.`,
    apply: `Applied the pending change to ${name}.`,
  }[kind];
  return typeof warning === 'string' && warning ? `${base} Warning: ${warning}` : base;
}

function failText(kind: ActionKind, name: string, error: unknown): string {
  return `Could not ${VERB[kind]} ${name}: ${typeof error === 'string' && error ? error : 'the manager gave no reason'}`;
}

function unknownText(kind: ActionKind, name: string): string {
  return {
    start: `whether ${name} started`,
    stop: `whether ${name} stopped`,
    'stop-database': `whether ${name} stopped`,
    restart: `whether ${name} restarted`,
    build: `whether the build of ${name} finished`,
    update: `whether the update of ${name} finished`,
    apply: `whether the pending change was applied to ${name}`,
  }[kind];
}

/** That the database runs on after a Stop, from the outcome that the answer's bot carries. */
function databaseRunsOn(bot: Bot | undefined): string {
  const work = bot?.lastWork;
  return (work?.kind === 'stop' && / was stopped\. (Its (?:copy of the )?database keeps running\.)/.exec(work.text)?.[1]) || '';
}

/** `withDatabase`: its database or live copy stops too. 'stop-database': only that is stopped, and nothing when the bot runs. */
export async function stopBot(client: Client, bot: Bot, withDatabase = false, kind: StopKind = 'stop'): Promise<ActionResult> {
  const name = actionName(kind, bot);
  const alone = kind === 'stop-database';
  let res: CliResponse;
  try {
    res = await client.request('POST', `/api/bots/${bot.id}/stop`, alone ? { body: { database: true, botStopped: true } } : withDatabase ? { body: { database: true } } : undefined);
  } catch (err) {
    return { ok: null, text: `can't confirm ${unknownText(kind, name)}: the manager did not answer (${why(err)}).` };
  }
  const b = res.body as { success?: boolean; warning?: unknown; bot?: Bot } | null;
  // The manager's sentence can say that it can't confirm the stop, or that nothing ran, so no failure is said in front of it.
  if (!res.ok || !b || b.success === false) return { ok: false, text: alone ? `${botName(bot)}: ${errorText(res)}` : failText(kind, name, errorText(res)) };
  const runsOn = databaseRunsOn(b.bot);
  return { ok: true, text: doneText(kind, runsOn ? `${name}. ${runsOn.slice(0, -1)}` : name, b.warning) };
}

/**
 * Start, restart, build or update, judged as `dbm bots <verb> --wait` judges it: the route's answer names an
 * operation id, and the outcome is that operation's success or failure event on /ws. onAccepted runs once the
 * manager has accepted the request.
 */
export async function lifecycleAction(
  client: Client,
  bot: Bot,
  kind: Exclude<ActionKind, StopKind>,
  onAccepted?: (opId: string) => void,
): Promise<ActionResult> {
  const name = botName(bot);
  const spec = LIFECYCLE[kind];
  let phase: 'connecting' | 'sent' | 'refused' | 'accepted' = 'connecting';
  try {
    const outcome = await waitForEvent(client, { successTypes: [spec.success], failTypes: [spec.fail], timeoutMs: spec.waitMs }, async () => {
      phase = 'sent';
      const res = await client.request('POST', `/api/bots/${bot.id}/${spec.route}`, kind === 'apply' ? { body: { apply: true } } : undefined);
      const b = res.body as { success?: boolean; opId?: unknown } | null;
      if (!res.ok || !b || b.success === false) {
        phase = 'refused';
        throw new Error(errorText(res));
      }
      phase = 'accepted';
      if (typeof b.opId !== 'string') throw new Error('the manager accepted the request but named no operation to follow');
      onAccepted?.(b.opId);
      return b.opId;
    });
    const d = outcome.event.data as { error?: unknown; warning?: unknown } | null;
    if (outcome.ok) return { ok: true, text: doneText(kind, name, d?.warning) };
    return { ok: false, text: failText(kind, name, d?.error) };
  } catch (err) {
    const reason = why(err);
    if (phase === 'connecting') return { ok: false, text: `Could not reach the manager (${reason}), so ${kind === 'apply' ? `the pending change was not applied to ${name}` : `${name} was not asked to ${VERB[kind]}`}.` };
    if (phase === 'refused') return { ok: false, text: `Could not ${VERB[kind]} ${name}: ${reason}` };
    if (phase === 'sent') return { ok: null, text: `can't confirm ${unknownText(kind, name)}: the manager did not answer (${reason}).` };
    const tail = err instanceof WaitTimeoutError ? '; it may still be running' : '';
    return { ok: null, text: `can't confirm ${unknownText(kind, name)}: ${reason}${tail}.` };
  }
}

export async function listContainers(client: Client, bot: Bot): Promise<Container[]> {
  let res: CliResponse;
  try {
    res = await client.request('GET', `/api/bots/${bot.id}/containers`);
  } catch (err) {
    throw new Error(why(err));
  }
  const b = res.body as { success?: boolean; containers?: unknown } | null;
  if (!res.ok || !b || b.success === false || !Array.isArray(b.containers)) throw new Error(errorText(res));
  return b.containers as Container[];
}

export function buildLogPath(bot: Bot): string {
  return `/api/bots/${bot.id}/build-logs`;
}

export function containerLogPath(bot: Bot, container: string, lines = 200): string {
  return `/api/bots/${bot.id}/containers/${container}/logs/stream?lines=${lines}`;
}

export interface StreamEnd {
  text: string;
  ok: boolean | null;
}

/** One line per build-log frame; the terminal frames say how the operation ended, as `dbm bots build-logs` judges them. */
export function buildFrameLine(frame: Frame): { line?: string; key?: string; end?: StreamEnd } {
  const d = frame.data as Record<string, unknown> | null;
  if (!d || typeof d !== 'object') return {};
  const type = d.type;
  if (type === 'status') return {};
  if (type === 'idle') {
    if (d.cutOp) return { end: { ok: null, text: "A manager restart cut the bot's last operation, so its outcome can't be confirmed." } };
    return { end: { ok: true, text: `No operation is running. Bot status: ${String(d.status ?? 'unknown')}.` } };
  }
  if (type === 'done') return { end: { ok: true, text: `The ${String(d.op ?? 'operation')} finished. Bot status: ${String(d.currentStatus ?? 'unknown')}.` } };
  if (type === 'failed') return { end: { ok: false, text: `The ${String(d.op ?? 'operation')} failed: ${String(d.error ?? 'unknown error')}` } };
  if (typeof d.message !== 'string') return {};
  const prefix = type === 'error' ? 'Error: ' : type === 'warning' ? 'Warning: ' : '';
  return { line: prefix + d.message, ...(typeof d.key === 'string' ? { key: d.key } : {}) };
}

/** The result a build log's done or failed frame gives an action; null for any other frame, or the end of another operation than `opId`. */
export function endResult(kind: Exclude<ActionKind, StopKind>, name: string, opId: string, frame: Frame): ActionResult | null {
  const d = frame.data as Record<string, unknown> | null;
  if (!d || (d.type !== 'done' && d.type !== 'failed') || d.opId !== opId) return null;
  return d.type === 'done' ? { ok: true, text: doneText(kind, name, d.warning) } : { ok: false, text: failText(kind, name, d.error) };
}

/** buildFrameLine for an Apply: the manager runs it as its start, so the end line names the apply. */
export function applyFrameLine(frame: Frame): ReturnType<typeof buildFrameLine> {
  const d = frame.data as Record<string, unknown> | null;
  return buildFrameLine(d?.op === 'start' ? { ...frame, data: { ...d, op: 'apply' } } : frame);
}

/** One line per container-log frame; an `end` frame ends the stream with docker logs' exit. */
export function containerFrameLine(frame: Frame): { line?: string; end?: StreamEnd } {
  const d = frame.data as Record<string, unknown> | null;
  if (frame.event === 'log') return { line: typeof d?.log === 'string' ? d.log : '' };
  if (frame.event === 'damaged') return typeof d?.notice === 'string' ? { line: d.notice } : {};
  if (frame.event === 'end') {
    if (d?.code === 0) return { end: { ok: true, text: 'docker logs exited; the stream ended.' } };
    const reason = typeof d?.error === 'string' ? d.error : `exit code ${d?.code ?? 'unknown'}`;
    return { end: { ok: false, text: `docker logs ended: ${reason}` } };
  }
  return {};
}

export interface StreamLines {
  lines: string[];
  end: StreamEnd | null;
}

const MAX_LINES = 2000;

/** Applies one parsed frame to the lines: a keyed line replaces its earlier copy, so a progress line updates in place. */
export function applyLine(state: StreamLines, keys: Map<string, number>, parsed: { line?: string; key?: string; end?: StreamEnd }): void {
  if (parsed.end) state.end = parsed.end;
  if (parsed.line === undefined) return;
  if (parsed.key !== undefined && keys.has(parsed.key)) {
    state.lines[keys.get(parsed.key)!] = parsed.line;
    return;
  }
  if (parsed.key !== undefined) keys.set(parsed.key, state.lines.length);
  state.lines.push(parsed.line);
  if (state.lines.length > MAX_LINES) {
    const cut = state.lines.length - MAX_LINES;
    state.lines.splice(0, cut);
    for (const [k, i] of [...keys]) {
      if (i < cut) keys.delete(k);
      else keys.set(k, i - cut);
    }
  }
}

/** Follows an SSE route until its end, an error or the signal; `end` is null when the stream stopped without a closing frame. */
export async function followStream(
  client: Client,
  path: string,
  parse: (frame: Frame) => { line?: string; key?: string; end?: StreamEnd },
  state: StreamLines,
  onChange: () => void,
  signal?: AbortSignal,
): Promise<void> {
  const keys = new Map<string, number>();
  try {
    await client.sse(
      path,
      (frame) => {
        applyLine(state, keys, parse(frame));
        onChange();
      },
      { signal },
    );
    if (!state.end && !signal?.aborted) state.end = { ok: null, text: 'The manager closed the stream before it ended.' };
  } catch (err) {
    if (!signal?.aborted) state.end = { ok: false, text: `The stream failed: ${why(err)}` };
  }
  onChange();
}

export interface Source {
  id: string;
  url?: string;
  branch?: string;
  composeName?: string | null;
  sourceType?: string;
  imageRef?: string;
  isCloned?: boolean;
  cloneError?: string | null;
  autoUpdate?: boolean;
  lastChecked?: string | null;
  lastCommitHash?: string | null;
}

/** The last path part of a git URL, without .git or credentials. */
export function repoName(url: string | undefined): string | null {
  if (!url) return null;
  const match = url.replace(/\/\/([^@]+)@/, '//').match(/\/([^/]+?)(?:\.git)?$/);
  return match ? match[1] : url;
}

export function sourceName(source: Source): string {
  return source.composeName || repoName(source.url) || source.imageRef || source.url || source.id;
}

export function defaultBotName(source: Source | undefined): string {
  return source ? source.composeName || repoName(source.url) || 'My Bot' : 'My Bot';
}

export function isImageSource(source: Source | undefined): boolean {
  return !!source && source.sourceType === 'docker-image';
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; text: string } | { ok: null; text: string };

type Body = Record<string, unknown>;

async function call(client: Client, method: string, path: string, body?: unknown, limitMs?: number): Promise<Outcome<Body>> {
  return (await send(client, method, path, body, limitMs)).outcome;
}

async function send(client: Client, method: string, path: string, body?: unknown, limitMs?: number): Promise<{ status: number | null; outcome: Outcome<Body> }> {
  let res: CliResponse;
  try {
    const sent = client.request(method, path, body === undefined ? {} : { body });
    res = limitMs === undefined ? await sent : await withinLimit(sent, limitMs);
  } catch (err) {
    return { status: null, outcome: { ok: null, text: why(err) } };
  }
  const b = res.body as Body | null;
  // A reply that cannot be parsed counts as no answer: what the manager did is unknown.
  if (!b || typeof b !== 'object') return { status: res.status, outcome: { ok: null, text: `the reply was not JSON, HTTP ${res.status}` } };
  return { status: res.status, outcome: { ok: true, value: b } };
}

// Client.request sets no time limit; a reply that comes later than the limit is dropped.
function withinLimit<T>(sent: Promise<T>, limitMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the manager did not answer within ${limitMs % 1000 === 0 ? `${limitMs / 1000} s` : `${limitMs} ms`}`)), limitMs);
    timer.unref?.();
    sent.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const bare = (text: string): string => text.replace(/[.\s]+$/, '');
const failed = (b: Body): boolean => b.success !== true;
const bodyError = (b: Body, fallback: string): string => (typeof b.error === 'string' && b.error ? b.error : fallback);

// The same route as `dbm bots containers`.
export async function readContainers(client: Client, botId: string, limitMs: number): Promise<Outcome<Container[]>> {
  const r = await call(client, 'GET', `/api/bots/${botId}/containers`, undefined, limitMs);
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, 'Could not read the containers from docker') };
  if (!Array.isArray(r.value.containers)) return { ok: null, text: 'the answer held no container list' };
  return { ok: true, value: r.value.containers as Container[] };
}

export interface FsEntry {
  name: string;
  isDir: boolean;
}

export interface FsListing {
  path: string;
  entries: FsEntry[];
}

export interface FsFile {
  path: string;
  body: string;
  eol: 'lf' | 'crlf';
}

/**
 * A files route's answer. `unsure` is a write the route could not confirm: `unconfirmed`, or a
 * container operation stopped at its bound (fsDelete, fsRename), which carries no flag of its own.
 */
export type FsAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; text: string; exists?: boolean }
  | { ok: 'unsure'; text: string }
  | { ok: null; text: string };

const STOPPED_AT_BOUND = /^The (delete of .+|rename) was stopped after \d+ s[;,]/;

const fsQuery = (target: string, path: string): string => `target=${encodeURIComponent(target)}&path=${encodeURIComponent(path)}`;

function fsAnswer(r: Outcome<Body>, fallback: string): FsAnswer<Body> {
  if (r.ok !== true) return r;
  const b = r.value;
  if (b.success === true) return { ok: true, value: b };
  const text = bodyError(b, '');
  if (b.unconfirmed === true || STOPPED_AT_BOUND.test(text)) return { ok: 'unsure', text: text || fallback };
  return { ok: false, text: text || fallback, ...(b.exists === true ? { exists: true } : {}) };
}

/** GET /api/bots/:id/fs/list. */
export async function fsList(client: Client, botId: string, target: string, path: string, limitMs: number): Promise<FsAnswer<FsListing>> {
  const r = fsAnswer(await call(client, 'GET', `/api/bots/${botId}/fs/list?${fsQuery(target, path)}`, undefined, limitMs), 'Failed to list');
  if (r.ok !== true) return r;
  const { path: at, entries } = r.value;
  if (typeof at !== 'string' || !Array.isArray(entries)) return { ok: null, text: 'the answer held no listing' };
  const rows = (entries as Array<Partial<FsEntry> | null>)
    .filter((e): e is Partial<FsEntry> & { name: string } => !!e && typeof e.name === 'string' && e.name !== '')
    .map((e) => ({ name: e.name, isDir: e.isDir === true }));
  return { ok: true, value: { path: at, entries: rows } };
}

/** GET /api/bots/:id/fs/read. */
export async function fsRead(client: Client, botId: string, target: string, path: string, limitMs: number): Promise<FsAnswer<FsFile>> {
  const r = fsAnswer(await call(client, 'GET', `/api/bots/${botId}/fs/read?${fsQuery(target, path)}`, undefined, limitMs), 'Cannot open file');
  if (r.ok !== true) return r;
  const { path: at, body, eol } = r.value;
  if (typeof body !== 'string') return { ok: null, text: 'the answer held no file body' };
  return { ok: true, value: { path: typeof at === 'string' ? at : path, body, eol: eol === 'crlf' ? 'crlf' : 'lf' } };
}

/** PUT /api/bots/:id/fs/write. Writes have no time limit. */
export async function fsWrite(client: Client, botId: string, body: { target: string; path: string; body: string; eol: 'lf' | 'crlf' }): Promise<FsAnswer<Body>> {
  return fsAnswer(await call(client, 'PUT', `/api/bots/${botId}/fs/write`, body), 'Not saved');
}

/** POST /api/bots/:id/fs/create. */
export async function fsCreate(client: Client, botId: string, target: string, path: string): Promise<FsAnswer<Body>> {
  return fsAnswer(await call(client, 'POST', `/api/bots/${botId}/fs/create`, { target, path }), 'Failed to create file');
}

/** POST /api/bots/:id/fs/mkdir. */
export async function fsMkdir(client: Client, botId: string, target: string, path: string): Promise<FsAnswer<Body>> {
  return fsAnswer(await call(client, 'POST', `/api/bots/${botId}/fs/mkdir`, { target, path }), 'Failed to create folder');
}

/** POST /api/bots/:id/fs/delete: `removed` says whether anything was there. */
export async function fsDelete(client: Client, botId: string, target: string, path: string): Promise<FsAnswer<{ removed: boolean }>> {
  const r = fsAnswer(await call(client, 'POST', `/api/bots/${botId}/fs/delete`, { target, path }), 'Failed to delete');
  if (r.ok !== true) return r;
  return { ok: true, value: { removed: r.value.removed === true } };
}

/** POST /api/bots/:id/fs/rename: `overwrite` is sent only after the operator's own Y. */
export async function fsRename(client: Client, botId: string, body: { target: string; from: string; to: string; overwrite?: true }): Promise<FsAnswer<Body>> {
  return fsAnswer(await call(client, 'POST', `/api/bots/${botId}/fs/rename`, body), 'Failed to rename');
}

export type DeleteFlag = 'confirmPromoted' | 'confirmFleetData';

/** The success body of DELETE /api/bots/:id. */
export interface DeleteDone {
  vaulted: boolean;
  envDeleted: boolean;
  keptDataDir?: string;
  dbDumpsKept?: { count: number; folder: string };
  dbVolumeKept?: KeptVolume;
  /** What the delete left for another machine's operator (deleteBot's notes, R24). */
  warning?: string;
}

export type DeleteAnswer =
  | { ok: true; value: DeleteDone }
  | { ok: 'question'; text: string; flag: DeleteFlag }
  | { ok: false; text: string }
  | { ok: null; text: string };

/**
 * DELETE /api/bots/:id, as `dbm bots delete` sends it;
 * no time limit. A question (instanceRemovalRefusal) names the one flag that answers it.
 */
export async function deleteBot(client: Client, botId: string, keepData: boolean, keepEnv: boolean, flags: DeleteFlag[]): Promise<DeleteAnswer> {
  const query = `keepData=${keepData}&keepEnv=${keepEnv}${flags.map((f) => `&${f}=true`).join('')}`;
  const r = await call(client, 'DELETE', `/api/bots/${encodeURIComponent(botId)}?${query}`);
  if (r.ok !== true) return r;
  const b = r.value;
  if (b.success !== true) {
    const text = bodyError(b, 'Failed to remove bot');
    if (b.needsConfirm === true && (b.confirmFlag === 'confirmPromoted' || b.confirmFlag === 'confirmFleetData')) return { ok: 'question', text, flag: b.confirmFlag };
    return { ok: false, text };
  }
  const dumps = b.dbDumpsKept as { count?: unknown; folder?: unknown } | undefined;
  const dbVolumeKept = readKeptVolume(b.dbVolumeKept);
  return {
    ok: true,
    value: {
      vaulted: b.vaulted === true,
      envDeleted: b.envDeleted === true,
      ...(typeof b.keptDataDir === 'string' && b.keptDataDir ? { keptDataDir: b.keptDataDir } : {}),
      ...(dumps && typeof dumps.count === 'number' && typeof dumps.folder === 'string' ? { dbDumpsKept: { count: dumps.count, folder: dumps.folder } } : {}),
      ...(dbVolumeKept ? { dbVolumeKept } : {}),
      ...(typeof b.warning === 'string' && b.warning ? { warning: b.warning } : {}),
    },
  };
}

/** PUT /api/bots/:id/web-auth; no time limit. */
export async function setWebAuth(client: Client, botId: string, mode: WebAuthMode): Promise<Outcome<Body>> {
  const r = await call(client, 'PUT', `/api/bots/${encodeURIComponent(botId)}/web-auth`, { mode });
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, 'Failed to set web auth mode') };
  return r;
}

/** The record of the last manager update (LastUpdate). */
export interface ManagerLastUpdate {
  opId?: string;
  state?: string;
  target?: string;
  message?: string;
  at?: string;
}

/** GET /api/manager/version: ManagerVersion with `success`. */
export interface ManagerVersion {
  supported?: boolean;
  bootId?: string;
  reason?: string;
  currentCommit?: string;
  stamped?: boolean;
  repoCommit?: string;
  checked?: boolean;
  fetchError?: string;
  updateAvailable?: boolean;
  behindBy?: number;
  buildStale?: boolean;
  stackPending?: boolean;
  updateInProgress?: boolean;
  lastUpdate?: ManagerLastUpdate | null;
  /** What the manager's restart may have cut and takes up only once its list of bots reads. */
  waiting?: string;
}

/** The route runs git fetch for up to 30 s; the read waits longer than that. */
export const VERSION_READ_MS = 45_000;

export function readManagerVersion(client: Client, limitMs: number): Read<ManagerVersion> {
  return read<ManagerVersion>(client, '/api/manager/version', limitMs);
}

/** One database of the daily image run (dbImageSchedule.ts RunResult). */
export interface DbImageRunResult { botId?: string; botName?: string; container?: string; outcome?: string; text?: string }
/** GET /api/manager/db-images (manager.ts): the daily database image update and its last run. */
export interface DbImageSetting {
  enabled: boolean;
  hour: number;
  timeZone?: string;
  nextRunAt?: string | null;
  running?: boolean;
  lastRun?: { day?: string; startedAt?: string; endedAt?: string; state?: string; stopReason?: string; results?: DbImageRunResult[] } | null;
}

export function readDbImages(client: Client, limitMs: number): Read<DbImageSetting> {
  return read<DbImageSetting>(client, '/api/manager/db-images', limitMs);
}

/** PUT /api/manager/db-images: saved with the stored setting and `running`, refused with the route's error, or unsure. */
export async function saveDbImages(client: Client, change: { enabled?: boolean; hour?: number }, limitMs: number): Promise<
  { kind: 'saved'; enabled: boolean; hour: number; running: boolean } | { kind: 'refused'; text: string } | { kind: 'unsure'; text: string }
> {
  const { status, outcome } = await send(client, 'PUT', '/api/manager/db-images', change, limitMs);
  if (outcome.ok !== true) return { kind: 'unsure', text: outcome.text };
  const b = outcome.value;
  if (b.success === true && typeof b.enabled === 'boolean' && typeof b.hour === 'number') return { kind: 'saved', enabled: b.enabled, hour: b.hour, running: b.running === true };
  const error = typeof b.error === 'string' ? b.error : '';
  if ((status === 400 && error) || (status === 500 && error.startsWith('The setting was not saved'))) return { kind: 'refused', text: error };
  return { kind: 'unsure', text: error || `HTTP ${status}` };
}

/** GET /api/manager/terminal-options: the values, the manager's table of what each can be, and what is wrong with its file. */
export interface TerminalOptions {
  values: Record<string, string>;
  options: Array<{ name: string; values: string[]; default: string }>;
  problems: string[];
}

export async function readTerminalOptions(client: Client, limitMs: number): Read<TerminalOptions> {
  const r = await read<Partial<TerminalOptions>>(client, '/api/manager/terminal-options', limitMs);
  if (r.ok !== true) return r;
  const { values, options, problems } = r.value;
  if (!values || typeof values !== 'object' || !Array.isArray(options)) return { ok: null, text: 'the answer held no options' };
  return { ok: true, value: { values, options, problems: Array.isArray(problems) ? problems : [] } };
}

/** PUT /api/manager/terminal-options: the stored values, a refusal with the route's error, or unsure. */
export async function saveTerminalOptions(client: Client, change: Record<string, string>, limitMs: number): Promise<Outcome<Record<string, string>>> {
  const { status, outcome } = await send(client, 'PUT', '/api/manager/terminal-options', change, limitMs);
  if (outcome.ok !== true) return { ok: null, text: outcome.text };
  const b = outcome.value;
  if (b.success === true && b.values && typeof b.values === 'object') return { ok: true, value: b.values as Record<string, string> };
  if (status !== null && status >= 400 && typeof b.error === 'string' && b.error) return { ok: false, text: b.error };
  return { ok: null, text: `HTTP ${status}` };
}

/** POST /api/manager/update: `{success, opId, message}`, or a refusal, `inProgress` on a running update. No time limit. */
export function postManagerUpdate(client: Client): Promise<Outcome<Body>> {
  return call(client, 'POST', '/api/manager/update');
}

/** /ws for the manager's update frames; `opened` settles with null once it is open, or the reason it did not open. */
export function openManagerStream(
  client: Client, onFrame: (type: string, data: Record<string, unknown>) => void, onLost: (reason: string) => void,
): { opened: Promise<string | null>; close: () => void } {
  let conn: { close: () => void } | null = null;
  let opened = false;
  let settle: (v: string | null) => void = () => undefined;
  const result = new Promise<string | null>((resolve) => {
    settle = resolve;
  });
  try {
    conn = client.openWs(
      (msg) => {
        const d = msg.data;
        if (!msg.type.startsWith('manager:') || !d || typeof d !== 'object' || Array.isArray(d)) return;
        onFrame(msg.type, d as Record<string, unknown>);
      },
      () => {
        if (opened) return;
        opened = true;
        settle(null);
      },
      (reason) => {
        if (!opened) {
          opened = true;
          settle(reason);
          return;
        }
        onLost(reason);
      },
    );
  } catch (err) {
    opened = true;
    settle(why(err));
  }
  return {
    opened: result,
    close: () => {
      try {
        conn?.close();
      } catch {
        // A channel that failed to open has nothing to close.
      }
    },
  };
}

/** GET /api/system/deployment: getDeploymentInfo. */
export interface DeploymentInfo {
  mode?: string;
  casaosAvailable?: boolean;
  autoDetected?: boolean;
  forcedByEnv?: boolean;
}

export function readDeployment(client: Client, limitMs: number): Read<DeploymentInfo> {
  return read<DeploymentInfo>(client, '/api/system/deployment', limitMs);
}

export type DeploymentAnswer =
  | { kind: 'set'; info: DeploymentInfo }
  | { kind: 'saved'; mode: string; text: string }
  | { kind: 'refused'; text: string }
  | { kind: 'unsure'; text: string };

const NOT_SAVED = 'The deployment mode could not be saved';

/**
 * PUT /api/system/deployment; no time limit. Only the 409 of a forced mode (DeploymentModeForcedError) and the 500
 * that names an unsaved mode say nothing changed; every other refusal leaves the mode unknown. A saved
 * mode whose details could not be read answers success with a `warning` and no details.
 */
export async function setDeployment(client: Client, mode: 'casaos' | 'docker'): Promise<DeploymentAnswer> {
  const { status, outcome } = await send(client, 'PUT', '/api/system/deployment', { mode });
  if (outcome.ok !== true) return { kind: 'unsure', text: outcome.text };
  const b = outcome.value;
  if (b.success === true) {
    if (typeof b.warning === 'string') return { kind: 'saved', mode: typeof b.mode === 'string' ? b.mode : mode, text: b.warning };
    return { kind: 'set', info: b as DeploymentInfo };
  }
  const error = typeof b.error === 'string' ? b.error : '';
  if (status === 409 && error) return { kind: 'refused', text: error };
  if (status === 500 && error.startsWith(NOT_SAVED)) return { kind: 'refused', text: error };
  return { kind: 'unsure', text: error || `HTTP ${status}` };
}

// The same route and body as `dbm sources list`.
export async function listSources(client: Client): Promise<Source[]> {
  const r = await call(client, 'GET', '/api/sources');
  if (r.ok !== true) throw new Error(r.text);
  if (failed(r.value)) throw new Error(bodyError(r.value, 'the manager gave no reason'));
  if (!Array.isArray(r.value.sources)) throw new Error('the answer held no source list');
  return r.value.sources as Source[];
}

// The same route and body as `dbm sources add`; a branch left blank is sent as main.
export async function addSource(client: Client, url: string, branch: string): Promise<Outcome<Source>> {
  const r = await call(client, 'POST', '/api/sources', { url, branch: branch || 'main' });
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, 'Failed to add source') };
  return { ok: true, value: r.value.source as Source };
}

export interface FetchAnswer {
  hasUpdates?: boolean;
  copyError?: string;
}

// The same route as `dbm sources fetch`; for a source that is not cloned yet the fetch clones it.
export async function fetchSource(client: Client, id: string): Promise<Outcome<FetchAnswer>> {
  const r = await call(client, 'POST', `/api/sources/${id}/fetch`);
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, 'Fetch failed') };
  return { ok: true, value: r.value as FetchAnswer };
}

/** PUT /api/sources/:id: url and branch, or autoUpdate. */
export async function updateSource(client: Client, id: string, body: { url?: string; branch?: string; autoUpdate?: boolean }, fallback: string): Promise<Outcome<Source>> {
  const r = await call(client, 'PUT', `/api/sources/${id}`, body);
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, fallback) };
  return { ok: true, value: r.value.source as Source };
}

/** DELETE /api/sources/:id. */
export async function removeSource(client: Client, id: string): Promise<Outcome<true>> {
  const r = await call(client, 'DELETE', `/api/sources/${id}`);
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, 'Failed to remove source') };
  return { ok: true, value: true };
}

/** PUT /api/bots/:id/source. */
export async function setBotSource(client: Client, botId: string, sourceId: string): Promise<Outcome<true>> {
  const r = await call(client, 'PUT', `/api/bots/${botId}/source`, { sourceId });
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, 'Failed to change source') };
  return { ok: true, value: true };
}

export interface AutoUpdateAnswer {
  autoUpdate?: boolean;
  autoUpdateInterval?: number;
  autoUpdateHour?: number;
  rebuildInProgress?: boolean;
  message?: string;
}

/** PUT /api/bots/:id/auto-update: enabled always, with the interval or the hour when one changes. */
export async function setAutoUpdate(client: Client, botId: string, body: { enabled: boolean; interval?: number; hour?: number }, fallback: string): Promise<Outcome<AutoUpdateAnswer>> {
  const r = await call(client, 'PUT', `/api/bots/${botId}/auto-update`, body);
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, fallback) };
  return { ok: true, value: r.value as AutoUpdateAnswer };
}

export interface EnvHint {
  key: string;
  displayLabel?: string;
  label?: string;
  description?: string;
  defaultValue?: string;
  required?: boolean;
  sensitive?: boolean;
  autoWired?: boolean;
  inactive?: string;
  options?: Array<{ value: string; label?: string }>;
  generate?: boolean;
  showWhen?: { key: string; equals: string | string[] };
  requiredWhen?: { key: string; equals: string | string[] };
  advanced?: boolean;
  group?: string;
  groupHelp?: string;
  placeholder?: string;
  unsetValue?: string;
  inputType?: 'number';
  min?: number;
  max?: number;
  step?: number;
  list?: boolean;
}

export interface ConfigHint {
  inContainerPath: string;
  rawBody?: string;
  defaultHash?: string;
  manifest?: unknown;
  format?: string;
  parsed?: unknown;
  repoReadOnly?: boolean;
}

export interface SourceEnvs {
  success?: boolean;
  error?: string;
  vars?: EnvHint[];
  configFiles?: ConfigHint[];
  interactiveSetup?: { reason?: string; advice?: string } | null;
  sourceScan?: { scanned: number; total: number } | null;
  imageReady?: boolean;
  pullError?: string;
  inspectError?: string;
  /** The app takes module repositories at its first start. */
  moduleRepos?: boolean;
}

/** GET /api/sources/:id/envs; scan runs the source-code scan, inspect pulls and inspects an image. */
export async function readSourceEnvs(client: Client, id: string, mode?: 'scan' | 'inspect'): Promise<Outcome<SourceEnvs>> {
  const query = mode === 'scan' ? '?scan=true' : mode === 'inspect' ? '?inspect=true' : '';
  const r = await call(client, 'GET', `/api/sources/${id}/envs${query}`);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as SourceEnvs };
}

export interface NameCheck {
  valid?: boolean;
  errors?: string[];
  success?: boolean;
  error?: string;
  sanitizedName?: string;
  displayName?: string;
  adjusted?: boolean;
  conflicts?: string[];
  reuseAvailable?: boolean;
  keptSource?: string | null;
  envsAvailable?: boolean | 'unknown';
}

function nameQuery(name: string, sourceId: string | undefined): string {
  return `name=${encodeURIComponent(name)}${sourceId ? `&sourceId=${encodeURIComponent(sourceId)}` : ''}`;
}

/** GET /api/validate-name, the install form's name check. */
export async function validateName(client: Client, name: string, sourceId: string | undefined): Promise<Outcome<NameCheck>> {
  const r = await call(client, 'GET', `/api/validate-name?${nameQuery(name, sourceId)}`);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as NameCheck };
}

export interface RecoveredEnvs {
  success?: boolean;
  error?: string;
  envs?: Array<{ key: string; value: string; sensitive?: boolean; source?: string }>;
  vaultBroken?: boolean;
}

/** GET /api/recover-envs, the install form's Load envs (Ctrl+L). */
export async function recoverEnvs(client: Client, name: string, sourceId: string | undefined): Promise<Outcome<RecoveredEnvs>> {
  const r = await call(client, 'GET', `/api/recover-envs?${nameQuery(name, sourceId)}`);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as RecoveredEnvs };
}

export interface ConfigFileBody {
  path: string;
  body: string;
  readOnly?: boolean;
  enabled: boolean;
  /** The hash of the repo text the manager offered for this path, sent back as it came. */
  defaultHash?: string;
}

export interface InstallPlan {
  sourceId: string;
  name: string;
  vars: Record<string, string>;
  configFiles: ConfigFileBody[];
  /** Set only for an app that takes module repositories at its first start. */
  repos?: ModuleRepoEntry[];
}

export type InstallStep = 'create' | 'env' | 'config' | 'repos';

export interface InstallResult {
  ok: boolean | null;
  text: string;
  /** The bot this install created, kept so a retry never creates a second one. */
  botId: string | null;
}

/** What the tries of one install did so far; installBot keeps it up to date. */
export interface InstallProgress {
  botId: string | null;
  /** The name the manager gave the bot at the create; no later try renames it. */
  name: string;
  /** The env values the manager stored itself when it created the bot. */
  managerVars: Record<string, string>;
  /** The env keys the bot may hold from this install: an unanswered save counts, a refused one only when it stored values. */
  envKeys: Set<string>;
  /** The paths of the config files the bot may hold from this install: an unanswered save counts, a refused one does not. */
  configPaths: Set<string>;
}

export const newInstall = (): InstallProgress => ({ botId: null, name: '', managerVars: {}, envKeys: new Set(), configPaths: new Set() });

/**
 * doInstall's calls in its order: POST /api/bots (as `dbm bots create --source`), PUT env (as `dbm env set`) when a
 * value is set, PUT config (as `dbm config set`) when there are files, PUT first-repos when there are module
 * repositories. A retry goes on with the bot an earlier try created and takes away what the earlier tries sent and the
 * plan no longer has: the env route merges, so it gets the keys to remove (a key the manager set itself gets that value
 * back); the config route replaces, so a retry reads the stored files first and sends back those this install did not
 * store; the repository route replaces too and gets the list even when it is empty.
 */
export async function installBot(
  client: Client,
  plan: InstallPlan,
  progress: InstallProgress,
  onStep: (step: InstallStep, state: 'running' | 'done' | 'skipped') => void,
): Promise<InstallResult> {
  let botId = progress.botId;
  const retry = botId !== null;
  if (!botId) {
    onStep('create', 'running');
    const r = await call(client, 'POST', '/api/bots', { sourceId: plan.sourceId, displayName: plan.name });
    if (r.ok === null) return { ok: null, botId: null, text: `can't confirm the bot was created: the manager did not answer (${r.text}). Check the bot list before trying again.` };
    if (r.ok === false) return { ok: false, botId: null, text: `Could not create the bot: ${bare(r.text)}. Nothing was created.` };
    if (failed(r.value)) return { ok: false, botId: null, text: `Could not create the bot: ${bare(bodyError(r.value, 'Failed to create instance'))}. Nothing was created.` };
    const made = r.value.bot as { id?: unknown; displayName?: string; envVars?: Record<string, string> } | undefined;
    if (!made || typeof made.id !== 'string') return { ok: null, botId: null, text: "can't confirm the bot was created: the answer named no bot. Check the bot list before trying again." };
    botId = made.id;
    progress.botId = botId;
    progress.name = made.displayName || plan.name;
    progress.managerVars = { ...made.envVars };
    onStep('create', 'done');
  } else {
    onStep('create', 'skipped');
  }
  const label = `${progress.name} (${botId})`;
  const warnings: string[] = [];
  // maybeStored runs when the save did not end well and the bot may hold what it sent.
  const save = async (
    step: 'env' | 'config' | 'repos', what: string, path: string, body: unknown, done: 'saved' | 'removed' = 'saved', maybeStored: () => void = () => {},
  ): Promise<InstallResult | null> => {
    onStep(step, 'running');
    const r = await call(client, 'PUT', path, body);
    if (r.ok === null) {
      maybeStored();
      return { ok: null, botId, text: `The bot ${label} was created, but can't confirm its ${what} were ${done}: the manager did not answer (${r.text}).` };
    }
    const error = r.ok === false ? r.text : failed(r.value) ? bodyError(r.value, 'unknown error') : null;
    if (error !== null) {
      // The env route answers stillStored when it saved the values and a removal failed.
      const partly = r.ok && Array.isArray(r.value.stillStored);
      if (partly || error.includes('The env save is incomplete')) maybeStored();
      const state = partly ? 'are not all as the form shows' : `were not ${done}`;
      return { ok: false, botId, text: `The bot ${label} was created; its ${what} ${state}: ${bare(error)}.` };
    }
    if (r.ok && typeof r.value.warning === 'string' && r.value.warning) warnings.push(r.value.warning);
    onStep(step, 'done');
    return null;
  };
  const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const wanted = Object.values(plan.vars).some((v) => v) ? plan.vars : {};
  const gone = [...progress.envKeys].filter((k) => !has(wanted, k));
  const removed = gone.filter((k) => !has(progress.managerVars, k));
  const vars = { ...wanted };
  for (const k of gone) if (has(progress.managerVars, k)) vars[k] = progress.managerVars[k];
  const setsVars = Object.keys(vars).length > 0;
  if (setsVars || removed.length > 0) {
    const body = { vars, ...(removed.length > 0 ? { removed } : {}) };
    const stop = await save('env', 'environment variables', `/api/bots/${botId}/env`, body, setsVars ? 'saved' : 'removed', () => {
      for (const k of Object.keys(wanted)) progress.envKeys.add(k);
    });
    if (stop) return stop;
    progress.envKeys = new Set(Object.keys(wanted));
  } else {
    onStep('env', 'skipped');
  }
  const hasFiles = plan.configFiles.length > 0;
  const paths = new Set(plan.configFiles.map((f) => f.path));
  let files = plan.configFiles;
  let sendsFiles = hasFiles;
  if (retry && (hasFiles || progress.configPaths.size > 0)) {
    onStep('config', 'running');
    const held = await readBotConfig(client, botId);
    const problem = held.ok === null ? `the manager did not answer (${held.text})`
      : held.ok === false ? held.text
        : held.value.success !== true || !Array.isArray(held.value.files) ? held.value.error || 'the answer held no file list'
          : held.value.storeBroken ? 'configFiles.json cannot be read' : null;
    if (held.ok !== true || problem !== null) {
      return { ok: false, botId, text: `The bot ${label} was created; its config files were not ${hasFiles ? 'saved' : 'removed'}: can't read the files it holds: ${bare(problem ?? '')}.` };
    }
    const stored = held.value.files!.filter((f) => !f.fromTemplate);
    const others = stored.filter((f) => !paths.has(f.path) && !progress.configPaths.has(f.path));
    files = [...plan.configFiles, ...others.map((f) => ({
      path: f.path, body: f.body ?? '', ...(typeof f.readOnly === 'boolean' ? { readOnly: f.readOnly } : {}), enabled: f.enabled !== false,
      ...(f.defaultHash ? { defaultHash: f.defaultHash } : {}),
    }))];
    sendsFiles = hasFiles || stored.length > others.length;
  }
  if (sendsFiles) {
    const stop = await save('config', 'config files', `/api/bots/${botId}/config`, { files }, hasFiles ? 'saved' : 'removed', () => {
      for (const p of paths) progress.configPaths.add(p);
    });
    if (stop) return stop;
  } else {
    onStep('config', 'skipped');
  }
  progress.configPaths = paths;
  if (plan.repos && (plan.repos.length > 0 || retry)) {
    const stop = await save('repos', 'module repositories', `/api/bots/${botId}/first-repos`, { repositories: plan.repos });
    if (stop) return stop;
  } else if (plan.repos) {
    onStep('repos', 'skipped');
  }
  const warning = warnings.length ? ` Warning: ${warnings.join(' ')}` : '';
  return { ok: true, botId, text: `Bot instance ${label} created. Open it in the bot list and press S to install and run it.${warning}` };
}

export interface ConfigOp {
  path: string;
  value?: unknown;
  remove?: boolean;
  insert?: boolean;
}

/** POST /api/config/parse, the guided form's raw body to values. */
export async function parseConfigBody(client: Client, format: string, body: string): Promise<Outcome<{ success?: boolean; ok?: boolean; data?: unknown; error?: string }>> {
  return call(client, 'POST', '/api/config/parse', { format, body });
}

/** POST /api/config/serialize, the guided form's changes written into the raw body. */
export async function serializeConfigBody(client: Client, format: string, body: string, ops: ConfigOp[]): Promise<Outcome<{ success?: boolean; body?: unknown; skipped?: unknown; error?: string }>> {
  return call(client, 'POST', '/api/config/serialize', { format, body, ops });
}

export interface DiscordCheck {
  success?: boolean;
  status?: string;
  name?: string;
  resolvedKind?: string;
  reason?: string;
  error?: string;
}

/** POST /api/discord/validate, the guided form's id check; the token goes only into the request body. */
export async function validateDiscordId(
  client: Client, check: { token: string; kind: string; id: string; guildId?: unknown },
): Promise<Outcome<DiscordCheck>> {
  return call(client, 'POST', '/api/discord/validate', check);
}

/** One row of GET /api/bots/:id/env (buildBotEnvList): a stored secret comes back blank. */
export interface EditorVar extends EnvHint {
  value?: string;
  isSet?: boolean;
  undecryptable?: boolean;
  semantic?: string;
}

export interface BotEnv {
  success?: boolean;
  error?: string;
  vars?: EditorVar[];
  tokenVarName?: string;
  valid?: boolean;
  missing?: string[];
  undecryptable?: string[];
  storeBroken?: boolean;
  corruptCopies?: string[];
  secretKeyProblem?: string | null;
}

// The same route as `dbm env get`.
export async function readBotEnv(client: Client, botId: string, limitMs?: number): Promise<Outcome<BotEnv>> {
  const r = await call(client, 'GET', `/api/bots/${botId}/env`, undefined, limitMs);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as BotEnv };
}

export interface EnvSave {
  vars: Record<string, string>;
  removed?: string[];
  renamed?: Record<string, string>;
}

export interface EnvSaveAnswer {
  success?: boolean;
  error?: string;
  removed?: string[];
  stillStored?: string[];
  notApplied?: boolean;
  warning?: string;
}

// The route `dbm env set` calls, with the env editor's body (the keys it removes and renames too).
export async function saveBotEnv(client: Client, botId: string, body: EnvSave): Promise<Outcome<EnvSaveAnswer>> {
  const r = await call(client, 'PUT', `/api/bots/${botId}/env`, body);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as EnvSaveAnswer };
}

export interface DbCheck {
  success?: boolean;
  ok?: boolean;
  error?: string;
  hint?: string;
  notTested?: boolean;
}

/** POST /api/bots/:id/validate-db, the env editor's test of a new database URL. */
export async function validateDb(client: Client, botId: string, url: string): Promise<Outcome<DbCheck>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/validate-db`, { url });
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as DbCheck };
}

export interface VaultValue {
  key: string;
  value: string;
  source: string;
}

// The same route as `dbm vault values`.
export async function vaultValues(client: Client): Promise<Outcome<{ values: VaultValue[]; botsError: string | null }>> {
  const r = await call(client, 'GET', '/api/vault/all-values');
  if (r.ok !== true) return r;
  if (r.value.success !== true) return { ok: false, text: bodyError(r.value, 'the manager gave no reason') };
  if (!Array.isArray(r.value.values)) return { ok: false, text: 'the answer held no vault values' };
  return { ok: true, value: { values: r.value.values as VaultValue[], botsError: typeof r.value.botsError === 'string' ? r.value.botsError : null } };
}

/** One file of GET /api/bots/:id/config (buildBotConfigList, with the guided manifest and parse). */
export interface BotConfigFile {
  path: string;
  body?: string;
  readOnly?: boolean;
  repoReadOnly?: boolean;
  enabled?: boolean;
  bodyUndecryptable?: boolean;
  inactive?: string;
  fromTemplate?: boolean;
  defaultHash?: string;
  manifest?: unknown;
  format?: string;
  parsed?: unknown;
  /** The hash of the stored text, null for a file that is not stored. */
  storedHash?: string | null;
}

export interface BotConfig {
  success?: boolean;
  error?: string;
  files?: BotConfigFile[];
  storeBroken?: boolean;
  corruptCopies?: string[];
  secretKeyProblem?: string | null;
}

// The same route as `dbm config get`.
export async function readBotConfig(client: Client, botId: string, limitMs?: number): Promise<Outcome<BotConfig>> {
  const r = await call(client, 'GET', `/api/bots/${botId}/config`, undefined, limitMs);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as BotConfig };
}

export interface ConfigSaveAnswer {
  success?: boolean;
  error?: string;
  needsUpdate?: boolean;
  mountsUnknown?: boolean;
  notApplied?: boolean;
  warning?: string;
}

// The same route and body as `dbm config set`.
export async function saveBotConfig(client: Client, botId: string, files: ConfigFileBody[]): Promise<Outcome<ConfigSaveAnswer>> {
  const r = await call(client, 'PUT', `/api/bots/${botId}/config`, { files });
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as ConfigSaveAnswer };
}

/** The changes one request carries; `was` is the storedHash that the file was read with. */
export interface BotChanges {
  settings?: Record<string, string>;
  removed?: string[];
  /** The names of settings that are kept as secrets from now on, whatever they are called. */
  secrets?: string[];
  files?: Array<{ path: string; body?: string; readOnly?: boolean; enabled?: boolean; was: string | null }>;
  removedFiles?: Array<{ path: string; was: string | null }>;
  webAuth?: 'auto' | 'managed' | 'public';
  devSite?: 'on' | 'off' | 'none';
  source?: string;
  /** The kinds of the questions that the person said yes to. */
  accept?: Array<'version' | 'unsaved'>;
  /** 8 to 64 letters, digits or hyphens: the mark by which a window finds the work of its save on `chain` and `lastWork`. */
  request?: string;
}

/** Changes by their names alone. */
export interface NamedChanges {
  settings: string[];
  removed: string[];
  files: string[];
  /** Only the names that were no secrets before; absent when there is none. */
  secrets?: string[];
  webAuth?: 'auto' | 'managed' | 'public';
  devSite?: 'on' | 'off' | 'none';
  source?: string;
}

/** A refusal names each value that is wrong, or asks; one of a store that refused names what was saved all the same. */
export interface ChangesRefusal {
  ok: false;
  status: number;
  text: string;
  problems: Array<{ key: string; text: string }>;
  /** The questions that need a yes in `accept`. */
  asks: ChangesCheck['asks'];
  /** Both lists come when only a part could be stored. */
  saved?: NamedChanges;
  notSaved?: NamedChanges;
  /** The manager itself can't confirm which of the changes are saved. */
  unsure?: true;
}
export type ChangesAnswer<T> = { ok: true; value: T } | ChangesRefusal | { ok: null; text: string };

async function postChanges<T>(client: Client, botId: string, route: string, body: BotChanges, limitMs: number): Promise<ChangesAnswer<T>> {
  const { status, outcome } = await send(client, 'POST', `/api/bots/${botId}/${route}`, body, limitMs);
  if (outcome.ok !== true) return { ok: null, text: outcome.text };
  const b = outcome.value;
  if (!failed(b)) return { ok: true, value: b as T };
  const listed = <E>(v: unknown) => (Array.isArray(v) ? v as E[] : []);
  const text = bodyError(b, 'the manager gave no reason');
  return {
    ok: false, status: status ?? 0, text, problems: listed(b.problems), asks: listed(b.asks),
    ...(b.saved ? { saved: b.saved as NamedChanges } : {}), ...(b.notSaved ? { notSaved: b.notSaved as NamedChanges } : {}),
    // The answer has no field for it: only its first words tell it from "Nothing was saved".
    ...((status ?? 0) >= 500 && !b.saved && text.startsWith("Can't confirm") ? { unsure: true as const } : {}),
  };
}

/** What a save needs: `starts` when the bot is up afterwards, `waits` when something of an earlier change comes into use too. */
export interface ChangesCheck {
  need: 'none' | 'start' | 'restart' | 'build';
  starts: boolean;
  because: string[];
  version: 'kept' | 'newest';
  commit?: string;
  asks: Array<{ kind: 'version' | 'unsaved'; text: string }>;
  waits: boolean;
  /** The sentence beside Save. */
  text: string;
}

/** POST /api/bots/:id/changes/check: what this save would need; it stores nothing. */
export function checkChanges(client: Client, botId: string, body: BotChanges, limitMs: number): Promise<ChangesAnswer<ChangesCheck>> {
  return postChanges(client, botId, 'changes/check', body, limitMs);
}

/** Without `opId` there is no work: what was sent is stored already and nothing waits. */
export interface ChangesDone {
  opId?: string;
  need: ChangesCheck['need'];
  /** Absent without `opId`, as is `missing`. */
  starts?: boolean;
  saved: NamedChanges;
  /** The token of the bot when it has none. */
  missing?: string[];
}

/** POST /api/bots/:id/changes: stores every change at once, answers, and then puts them into use. An empty body uses what waits. */
export function saveChanges(client: Client, botId: string, body: BotChanges, limitMs: number): Promise<ChangesAnswer<ChangesDone>> {
  return postChanges(client, botId, 'changes', body, limitMs);
}

export interface DevSiteTry {
  /** `login`: the address answers and asks for the server's login. What the bot shows behind it is never known here. */
  state: 'login' | 'unsure';
  text: string;
}

/** GET /api/bots/:id/dev-site/try: one try of the site's address through the server's web entrance, which takes up to 15 s; refused for a site that is off. */
export async function tryDevSite(client: Client, botId: string, limitMs: number): Promise<Outcome<DevSiteTry>> {
  const r = await call(client, 'GET', `/api/bots/${botId}/dev-site/try`, undefined, limitMs);
  if (r.ok !== true) return r;
  if (!failed(r.value)) return { ok: true, value: r.value as unknown as DevSiteTry };
  const missing = Array.isArray(r.value.missing) && r.value.missing.length ? ` It needs ${r.value.missing.join(', ')}.` : '';
  return { ok: false, text: `${bodyError(r.value, 'the manager gave no reason')}${missing}` };
}

export interface VaultGroupEntry {
  key: string;
  value: string;
  masked: string;
  hidden?: boolean;
}

export interface VaultGroup {
  id: string;
  name: string;
  type: 'instance' | 'standalone' | 'deleted';
  deletedAt?: number;
  entries: VaultGroupEntry[];
}

export interface VaultList {
  success?: boolean;
  error?: string;
  groups?: VaultGroup[];
  vaultBroken?: boolean;
  vaultError?: string;
  /** Why the bots' own values are missing from the groups. */
  botsError?: string;
  corruptCopies?: string[];
  secretKeyProblem?: string | null;
}

export interface Answer {
  success?: boolean;
  error?: string;
  warning?: string;
  notApplied?: boolean;
}

// The same route as `dbm vault list`.
export async function readVault(client: Client): Promise<Outcome<VaultList>> {
  const r = await call(client, 'GET', '/api/vault');
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as VaultList };
}

// The route `dbm vault set` calls, with the hidden flag.
export async function addVaultEntry(client: Client, key: string, value: string, hidden: boolean): Promise<Outcome<Answer>> {
  return call(client, 'POST', '/api/vault/standalone', { key, value, hidden });
}

// The route `dbm vault update` calls; the vault screen adds newKey for a rename and leaves out an empty value.
export async function updateVaultEntry(client: Client, key: string, body: { newKey?: string; value?: string }): Promise<Outcome<Answer>> {
  return call(client, 'PUT', `/api/vault/standalone/${encodeURIComponent(key)}`, body);
}

// The same route as `dbm vault rm`.
export async function removeVaultEntry(client: Client, key: string): Promise<Outcome<Answer>> {
  return call(client, 'DELETE', `/api/vault/standalone/${encodeURIComponent(key)}`);
}

/** PUT /api/vault/deleted/:key?groupId=, an entry kept from a removed bot. */
export async function updateDeletedEntry(client: Client, groupId: string, key: string, body: { newKey?: string; value?: string }): Promise<Outcome<Answer>> {
  return call(client, 'PUT', `/api/vault/deleted/${encodeURIComponent(key)}?groupId=${encodeURIComponent(groupId)}`, body);
}

/** DELETE /api/vault/deleted/:key?groupId=. */
export async function removeDeletedEntry(client: Client, groupId: string, key: string): Promise<Outcome<Answer>> {
  return call(client, 'DELETE', `/api/vault/deleted/${encodeURIComponent(key)}?groupId=${encodeURIComponent(groupId)}`);
}

/** DELETE /api/vault/deleted-group/:id, a removed bot's whole group. */
export async function removeDeletedGroup(client: Client, groupId: string): Promise<Outcome<Answer>> {
  return call(client, 'DELETE', `/api/vault/deleted-group/${encodeURIComponent(groupId)}`);
}

type Read<T> = Promise<Outcome<T>>;

// A refusal's text is the route's error, or '' when it named none (the caller words that case).
async function read<T>(client: Client, path: string, limitMs: number): Read<T> {
  const r = await call(client, 'GET', path, undefined, limitMs);
  if (r.ok !== true) return r;
  if (r.value.success !== true) return { ok: false, text: bodyError(r.value, '') };
  return { ok: true, value: r.value as T };
}

export interface BackupEntry {
  file: string;
  size: number;
  mtime: number;
  kind?: string;
  family?: string;
  takenAt?: number;
  tables?: number | null;
  rows?: number | null;
}

/** GET /api/bots/:id/fleet-backups: the dumps newest first; removed is set for a removed bot's folder. */
export function readFleetBackups(client: Client, botId: string, limitMs: number): Read<{ backups?: BackupEntry[]; removed?: boolean }> {
  return read(client, `/api/bots/${botId}/fleet-backups`, limitMs);
}

/** GET /api/bots/fleet/orphan-backups: dump folders whose bot was removed. */
export function readOrphanBackups(client: Client, limitMs: number): Read<{ folders?: Array<{ id: string; dumps: number | null; folder: string }> }> {
  return read(client, '/api/bots/fleet/orphan-backups', limitMs);
}

export interface MaintenanceInfo {
  state?: string;
  message?: string;
  settled?: boolean;
  kind?: string | null;
  orderedAt?: string;
  lastError?: string | null;
  summary?: string;
  held?: Held | null;
}

/** GET /api/bots/:id/maintenance. */
export function readMaintenance(client: Client, botId: string, limitMs: number): Read<MaintenanceInfo> {
  return read(client, `/api/bots/${botId}/maintenance`, limitMs);
}

export interface MemoryAnswer {
  memory?: { running?: boolean | null; room?: boolean | null; useMb?: number | null; freeMb?: number | null; error?: string };
  sent?: { kind?: string; unknown?: boolean; error?: string };
}

/** GET /api/bots/:id/memory. */
export function readMemory(client: Client, botId: string, limitMs: number): Read<MemoryAnswer> {
  return read(client, `/api/bots/${botId}/memory`, limitMs);
}

export interface ConnectionsAnswer {
  connections?: { state?: string; error?: string; machines?: number; count?: number; overlap?: boolean; max?: number; reserved?: number; allowed?: number };
}

/** GET /api/bots/:id/fleet-connections. */
export function readConnections(client: Client, botId: string, limitMs: number): Read<ConnectionsAnswer> {
  return read(client, `/api/bots/${botId}/fleet-connections`, limitMs);
}

export interface ReplicationSlot {
  slot: string;
  fleet?: boolean;
  walStatus?: string;
  active?: boolean;
  retainedBytes?: number | null;
  clientAddr?: string | null;
  state?: string | null;
  replayLagSeconds?: number | null;
  behindBytes?: number | null;
  machine?: string | null;
}

/** One line of the main's Machine logins list (LOGINS_READ_SQL, fleetReplication.ts getFleetReplicationStatus). */
export interface MachineLogin {
  login: string;
  own?: boolean;
  member?: boolean;
  canLogin?: boolean;
  slot?: string | null;
  slotState?: 'active' | 'kept' | 'lost' | 'absent';
  machine?: string | null;
  address?: string | null;
  client?: string | null;
  read?: { machine: string; bot: string; at: string; agoSeconds: number } | null;
}

/** When each machine last read the database list, as the main records it. */
export type ListReadsState = { state: 'recorded'; since: string } | { state: 'none' } | { state: 'unread'; reason?: string };

export interface ReplicationStatus {
  enabled?: boolean;
  disablingSince?: string;
  enableUnfinished?: boolean;
  publicHost?: string;
  hostPort?: number;
  live?: { sslOn?: boolean; slots?: ReplicationSlot[]; slotWalKeep?: string; logins?: MachineLogin[]; reads?: ListReadsState };
  reachability?: { ok?: boolean; unchecked?: boolean; error?: string; ageSeconds?: number };
  probeError?: string;
}

/** GET /api/bots/:id/fleet-replication. */
export function readReplication(client: Client, botId: string, limitMs: number): Read<{ replication?: ReplicationStatus }> {
  return read(client, `/api/bots/${botId}/fleet-replication`, limitMs);
}

export interface SeedView {
  startedAt?: number;
  phase?: string;
  purpose?: string;
  auto?: boolean;
  cause?: string;
  forSeconds?: number;
  cancelable?: boolean;
  cancelRequested?: boolean;
  lastError?: string;
  safetyDump?: string;
  pinsUnretired?: string[];
}

export interface ReplicaStatus {
  present?: boolean;
  provisioning?: SeedView;
  parkedSeed?: SeedView;
  pinsWarning?: string;
  seedNote?: string;
  seedNoteStartedAt?: number;
  rebuiltShown?: boolean;
  lastError?: string;
  probeError?: string;
  record?: { publicHost?: string; hostPort?: number; primaryHost?: string; primaryPort?: number };
  live?: { running?: boolean; inRecovery?: boolean | null; receiverStatus?: string | null; caughtUp?: boolean | null; replayLagSeconds?: number | null; clockSkewSeconds?: number };
}

export interface ReplicaAnswer {
  replica?: ReplicaStatus | null;
  copyBackup?: BackupFamilyStatus | null;
  join?: { host?: string; port?: number; machine?: string; codeUnreadable?: boolean; addressesError?: string | null; listSource?: string; owed?: string } | null;
  rebuild?: { kind?: string | null; text?: string | null; alerts?: Record<string, { outcome?: string | null }>; rebuilt?: string | null } | null;
  /** On a copy: the bot's required variables without a value, and why some could not be checked. */
  requiredEnv?: { missing: string[]; unread?: string };
}

/** GET /api/bots/:id/fleet-replica. */
export function readReplica(client: Client, botId: string, limitMs: number): Read<ReplicaAnswer> {
  return read(client, `/api/bots/${botId}/fleet-replica`, limitMs);
}

export interface SwitchAnswer {
  lines?: string[];
  takeover?: unknown;
  /** True under a hand-over that stopped this database for a copy with no address: Receive is offered. */
  takeBack?: boolean;
  /** True for a hand-over, finished or not, to a copy with no address: Cancel decides by the copy's replay. */
  noAddress?: boolean;
  /** True while Run the main here again's checks of stored facts admit it: the button is offered. */
  runAgain?: boolean;
  /** Present while the peer check could not read its copies list or reach a peer (fleetSwitch.ts peerCheckView). */
  peerCheck?: { state?: 'unread' | 'failed'; text?: string };
  generation?: { machine?: string; generation?: number; since?: string | null; error?: string } | null;
  /** streamingCopies: this main's copies and whether each streams now. */
  copies?: Array<{ slot?: string; machine?: string; streaming?: boolean }>;
}

/** GET /api/bots/:id/fleet-switch. */
export function readSwitch(client: Client, botId: string, limitMs: number): Read<SwitchAnswer> {
  return read(client, `/api/bots/${botId}/fleet-switch`, limitMs);
}

/** How a lane route ended for the screen (laneRoute, startLane). */
export type LaneResult =
  | { kind: 'no-stream'; text: string }
  | { kind: 'lost'; text: string }
  | { kind: 'refused'; text: string }
  | { kind: 'question'; text: string; confirmFlag?: string; confirmDump?: string; confirmRead?: string }
  | { kind: 'done'; text: string; moveCode?: string; file?: string }
  | { kind: 'ended'; ok: boolean; text: string; file?: string }
  | { kind: 'unconfirmed'; text: string };

const limitText = (ms: number) => (ms % 60_000 === 0 ? `${ms / 60_000} min` : ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The lane's name in a sentence: 'run-again' reads as running the main here again. */
export const laneName = (op: string): string => (op === 'run-again' ? 'running the main here again' : `the ${op}`);

export const lanePath = (botId: string, route: string): string => `/api/bots/${botId}/${route}`;

/**
 * One lane route: /ws opens first, the request goes out, and an accepted lane is judged by the bot:switch frame that
 * carries the answer's opId. Frames that come before the answer are kept until it names the
 * opId. The request has no time limit; the wait for the frame has `limitMs`.
 */
export async function laneCall(
  client: Client, botId: string, method: string, path: string, body: unknown,
  opts: { op: string; limitMs: number; onAccepted?: () => void },
): Promise<LaneResult> {
  const kept: Array<Record<string, unknown>> = [];
  let onFrame: ((d: Record<string, unknown>) => void) | null = null;
  let onLost: ((reason: string) => void) | null = null;
  let lostWhy: string | null = null;
  const ws: { conn: { close: () => void } | null } = { conn: null };
  const failed = await new Promise<string | null>((resolve) => {
    let opened = false;
    try {
      ws.conn = client.openWs(
        (msg) => {
          const d = msg.data;
          if (msg.type !== 'bot:switch' || !d || typeof d !== 'object' || Array.isArray(d)) return;
          const frame = d as Record<string, unknown>;
          if (frame.id !== botId) return;
          if (onFrame) onFrame(frame);
          else kept.push(frame);
        },
        () => {
          if (opened) return;
          opened = true;
          resolve(null);
        },
        (reason) => {
          if (!opened) {
            opened = true;
            resolve(reason);
            return;
          }
          lostWhy = reason;
          onLost?.(reason);
        },
      );
    } catch (err) {
      resolve(why(err));
    }
  });
  const closeWs = () => {
    try {
      ws.conn?.close();
    } catch {
      // A channel that failed to open has nothing to close.
    }
  };
  if (failed !== null) {
    closeWs();
    return { kind: 'no-stream', text: `The manager's event stream did not open (${failed}), so nothing was sent.` };
  }
  try {
    const r = await call(client, method, path, body);
    if (r.ok !== true) return { kind: 'lost', text: r.text };
    const b = r.value;
    if (b.success !== true) {
      if (b.needsConfirm === true) {
        return {
          kind: 'question', text: str(b.error), ...(str(b.confirmFlag) ? { confirmFlag: str(b.confirmFlag) } : {}),
          ...(typeof b.confirmDump === 'string' ? { confirmDump: b.confirmDump } : {}), ...(str(b.confirmRead) ? { confirmRead: str(b.confirmRead) } : {}),
        };
      }
      return { kind: 'refused', text: str(b.error) };
    }
    const opId = str(b.opId);
    if (!opId) return { kind: 'done', text: str(b.text), ...(str(b.moveCode) ? { moveCode: str(b.moveCode) } : {}), ...(str(b.file) ? { file: str(b.file) } : {}) };
    opts.onAccepted?.();
    const unconfirmed = (reason: string): LaneResult => ({
      kind: 'unconfirmed', text: `Can't confirm ${laneName(opts.op)}: ${reason}; it may still be running. The Move lines show what stands.`,
    });
    return await new Promise<LaneResult>((resolve) => {
      const judge = (d: Record<string, unknown>) => resolve({ kind: 'ended', ok: d.success === true, text: str(d.text), ...(str(d.file) ? { file: str(d.file) } : {}) });
      const early = kept.find((d) => d.opId === opId);
      if (early) {
        judge(early);
        return;
      }
      if (lostWhy !== null) {
        resolve(unconfirmed(`the event stream closed (${lostWhy})`));
        return;
      }
      const timer = setTimeout(() => resolve(unconfirmed(`no result came within ${limitText(opts.limitMs)}`)), opts.limitMs);
      timer.unref?.();
      onFrame = (d) => {
        if (d.opId !== opId) return;
        clearTimeout(timer);
        judge(d);
      };
      onLost = (reason) => {
        clearTimeout(timer);
        resolve(unconfirmed(`the event stream closed (${reason})`));
      };
    });
  } finally {
    closeWs();
  }
}

/** POST /api/bots/:id/fleet-reseed: `{replaced: true}` answers rejoinComposed; a code goes to reseedStalePrimary. No time limit. */
export function rejoinCopy(client: Client, botId: string, body: RejoinBody): Promise<Outcome<Body>> {
  return call(client, 'POST', `/api/bots/${botId}/fleet-reseed`, body);
}

export type RejoinBody = { replaced: true; confirm?: boolean; confirmVolume?: string } | ProvisionBody;

/** POST /api/bots/:id/fleet-replication: enable or update with a host, or disable; no time limit. */
export function setReplication(
  client: Client, botId: string, body: { enabled: true; publicHost: string; hostPort?: number; slotWalKeepMb?: number } | { enabled: false },
): Promise<Outcome<Body>> {
  return call(client, 'POST', `/api/bots/${botId}/fleet-replication`, body);
}

/** DELETE /api/bots/:id/fleet-replication/slots/:slot, dropFleetSlot. */
export function dropReplicationSlot(client: Client, botId: string, slot: string): Promise<Outcome<Body>> {
  return call(client, 'DELETE', `/api/bots/${botId}/fleet-replication/slots/${encodeURIComponent(slot)}`);
}

/** DELETE /api/bots/:id/fleet-replication/logins/:login, removeCopyLogin: confirm is sent true only after the server's question. */
export function removeMachineLogin(client: Client, botId: string, login: string, confirm: boolean): Promise<Outcome<Body>> {
  return call(client, 'DELETE', `/api/bots/${botId}/fleet-replication/logins/${encodeURIComponent(login)}`, { confirm });
}

/** POST /api/bots/:id/fleet-replication/join-code/renew, renewJoinCode; no time limit. */
export function renewJoinCode(client: Client, botId: string): Promise<Outcome<Body>> {
  return call(client, 'POST', `/api/bots/${botId}/fleet-replication/join-code/renew`, {});
}

/** DELETE /api/bots/:id/fleet-replica/seed, cancelReplicaSeed. */
export function cancelSeed(
  client: Client, botId: string, body: { startedAt: number; parked: boolean; committed?: boolean; confirm?: boolean },
): Promise<Outcome<Body>> {
  return call(client, 'DELETE', `/api/bots/${botId}/fleet-replica/seed`, body);
}

/** POST /api/bots/:id/fleet-join, joinFleet; no time limit. */
export function joinFleet(client: Client, botId: string, joinCode: string): Promise<Outcome<Body>> {
  return call(client, 'POST', `/api/bots/${botId}/fleet-join`, { joinCode });
}

export type ProvisionBody = { joinCode?: string; publicHost?: string; hostPort?: number; confirm?: boolean; confirmVolume?: string };

/** POST /api/bots/:id/fleet-replica, provisionFleetReplica; no time limit. */
export function provisionReplica(client: Client, botId: string, body: ProvisionBody): Promise<Outcome<Body>> {
  return call(client, 'POST', `/api/bots/${botId}/fleet-replica`, body);
}

/** DELETE /api/bots/:id/fleet-replica, removeFleetReplica; no time limit. */
export function removeReplica(client: Client, botId: string, body?: { confirmPromoted: true }): Promise<Outcome<Body>> {
  return call(client, 'DELETE', `/api/bots/${botId}/fleet-replica`, body);
}

/** POST /api/bots/:id/fleet-replica/reseed, reseedStandby; no time limit. */
export function reseedCopy(client: Client, botId: string, body: { confirm?: true }): Promise<Outcome<Body>> {
  return call(client, 'POST', `/api/bots/${botId}/fleet-replica/reseed`, body);
}

/** POST /api/bots/:id/fleet-replica/finish-retire, finishPinsRetire; no time limit. */
export function finishRetire(client: Client, botId: string): Promise<Outcome<Body>> {
  return call(client, 'POST', `/api/bots/${botId}/fleet-replica/finish-retire`);
}

/** GET /api/bots/:id/fleet-replication/join-code, getJoinCode. */
export function readJoinCode(client: Client, botId: string, limitMs: number): Read<{ joinCode?: string; note?: string }> {
  return read(client, `/api/bots/${botId}/fleet-replication/join-code`, limitMs);
}

export interface MigrateView {
  hidden?: boolean;
  to?: string | null;
  refusal?: string | null;
  destination?: string | null;
  companion?: boolean;
  sharers?: string[];
  unlisted?: string;
  record?: MigrateRecordView | null;
  last?: MigrateLastView | null;
  fenced?: boolean;
}

/** GET /api/bots/:id/migrate. */
export function readMigrate(client: Client, botId: string, limitMs: number): Read<MigrateView> {
  return read(client, `/api/bots/${botId}/migrate`, limitMs);
}

/** POST /api/bots/:id/migrate {to}: accepted with an opId no event carries; progress comes as bot:migrate. */
export async function startMigration(client: Client, botId: string, to: string): Promise<Outcome<Body>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/migrate`, { to });
  if (r.ok !== true) return r;
  if (r.value.success !== true) return { ok: false, text: bodyError(r.value, '') };
  return r;
}

export const STATE_WAIT_MS = 5 * 60_000;

/**
 * PUT /api/bots/:id/maintenance {state, message}, judged by the bot:maintenance event that carries the
 * request's opId: settled is done, not settled is a failure. onAccepted runs once the route accepted.
 */
export async function orderState(
  client: Client,
  bot: Bot,
  state: string,
  message: string,
  waitMs: number,
  onAccepted?: () => void,
): Promise<ActionResult> {
  const name = botName(bot);
  let phase: 'connecting' | 'sent' | 'refused' | 'accepted' = 'connecting';
  let ended = false;
  try {
    const outcome = await waitForEvent(client, { successTypes: ['bot:maintenance'], failTypes: [], timeoutMs: waitMs }, async () => {
      phase = 'sent';
      const r = await call(client, 'PUT', `/api/bots/${bot.id}/maintenance`, { state, message });
      if (r.ok !== true) throw new Error(r.text);
      const b = r.value as { success?: boolean; opId?: unknown; error?: unknown };
      if (ended) throw new Error('the wait had already ended');
      if (b.success !== true) {
        phase = 'refused';
        throw new Error(typeof b.error === 'string' && b.error ? b.error : 'the manager gave no reason');
      }
      phase = 'accepted';
      if (typeof b.opId !== 'string') throw new Error('the manager accepted the change but named no operation to follow');
      onAccepted?.();
      return b.opId;
    }).finally(() => {
      ended = true;
    });
    const d = outcome.event.data as { settled?: unknown; text?: unknown } | null;
    const text = typeof d?.text === 'string' && d.text ? d.text : d?.settled === true ? `The state of ${name} changed.` : `The state change of ${name} did not finish; the manager gave no reason.`;
    return { ok: d?.settled === true, text };
  } catch (err) {
    const reason = why(err);
    if (phase === 'connecting') return { ok: false, text: `Could not reach the manager (${reason}), so the state of ${name} was not changed.` };
    if (phase === 'refused') return { ok: false, text: reason };
    if (phase === 'sent') return { ok: null, text: 'No answer from the manager; the state change may still be running. Check its state before trying again.' };
    const tail = err instanceof WaitTimeoutError ? '; it may still be running' : '';
    return { ok: null, text: `can't confirm the state change of ${name}: ${reason}${tail}.` };
  }
}

export interface BackupConfigAnswer {
  success?: boolean;
  error?: string;
  fleetBackup?: { enabled?: unknown; hour?: unknown } | null;
}

/** PUT /api/bots/:id/fleet-backup-config {enabled?, hour?, expected}: 409 carries the stored settings. */
export async function saveBackupConfig(client: Client, botId: string, body: Record<string, unknown>): Promise<Outcome<BackupConfigAnswer>> {
  const r = await call(client, 'PUT', `/api/bots/${botId}/fleet-backup-config`, body);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as BackupConfigAnswer };
}

export interface RestorePreview {
  success?: boolean;
  error?: string;
  instances?: Array<{ id: string; displayName: string; running: boolean | null; copyRunning?: true }>;
}

/** GET /api/bots/:id/fleet-backups/restore-preview, previewFleetRestore. */
export async function readRestorePreview(client: Client, botId: string, limitMs: number): Promise<Outcome<RestorePreview>> {
  const r = await call(client, 'GET', `/api/bots/${botId}/fleet-backups/restore-preview`, undefined, limitMs);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as RestorePreview };
}

export interface RestoreSteps {
  restored?: boolean;
  preRestoreDump?: string | null;
  guildsRaised?: unknown[];
  claimRaisedTo?: number;
  claimFloor?: number;
  shardClaimsRaised?: number;
  shardClaimsExpired?: number;
  counts?: { result?: string; tables?: number; rows?: number; text?: string; fromFile?: true } | null;
  botState?: string;
  stopped?: unknown[];
  restarted?: unknown[];
  generation?: number;
  replacedEnded?: string;
}

export interface RestoreAnswer {
  success?: boolean;
  error?: string;
  steps?: RestoreSteps;
  warning?: string;
  note?: string;
  /** The question the restore stopped at before it replaced any data; the same call with its choice goes on. cancelled: what a no leaves, when it is more than nothing. */
  confirm?: { kind?: string; text?: string; cancelled?: string };
}

/** `replaced` is the text of the question it answers. */
export interface RestoreChoices { setAside?: true; otherStore?: true; replaced?: string }

/** POST /api/bots/:id/fleet-backups/restore {file, setAside?, otherStore?, replaced?}: held until the restore ends, so no time limit. */
export async function restoreBackup(client: Client, botId: string, file: string, choices: RestoreChoices = {}): Promise<Outcome<RestoreAnswer>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/fleet-backups/restore`, { file, ...choices });
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as RestoreAnswer };
}

/** POST /api/bots/:id/fleet-backups/now: held until the backup ends, so no time limit. */
export async function backUpNow(client: Client, botId: string): Promise<Outcome<{ success?: boolean; file?: string; error?: string }>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/fleet-backups/now`);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as { success?: boolean; file?: string; error?: string } };
}

/** `lines` is null when they were not kept or do not read, and `why` says so. */
export interface WorkLog {
  work?: { id?: string } | null;
  lines?: WorkLine[] | null;
  why?: string;
}

/** GET /api/bots/:id/work-log: the lines of the bot's last work, or of the last one that failed. */
export async function readWorkLog(client: Client, botId: string, which: 'last' | 'failed', limitMs: number): Promise<Outcome<WorkLog>> {
  const r = await call(client, 'GET', `/api/bots/${botId}/work-log?which=${which}`, undefined, limitMs);
  if (r.ok !== true) return r;
  return failed(r.value) ? { ok: false, text: bodyError(r.value, '') } : { ok: true, value: r.value as WorkLog };
}

/** PUT /api/bots/:id/last-work/seen, with the id of a work or the time at which a move of the data ended: false when another one ended since. */
export async function markWorkSeen(client: Client, botId: string, workId: string, limitMs: number): Promise<Outcome<boolean>> {
  const r = await call(client, 'PUT', `/api/bots/${botId}/last-work/seen`, { id: workId }, limitMs);
  if (r.ok !== true) return r;
  return failed(r.value) ? { ok: false, text: bodyError(r.value, '') } : { ok: true, value: r.value.seen === true };
}

/** DELETE /api/bots/:id/fleet-backups/restore-error?at=, dismissRestoreNotice. */
export async function dismissRestoreNotice(client: Client, botId: string, at: string): Promise<Outcome<{ success?: boolean; error?: string; dismissed?: boolean }>> {
  const r = await call(client, 'DELETE', `/api/bots/${botId}/fleet-backups/restore-error?at=${encodeURIComponent(at)}`);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as { success?: boolean; error?: string; dismissed?: boolean } };
}

export type CutDismissAnswer = { success?: boolean; error?: string; dismissed?: boolean; warning?: string };

/** DELETE /api/bots/:id/cut-op, dismissCutOp. */
export async function dismissCutOp(client: Client, botId: string): Promise<Outcome<CutDismissAnswer>> {
  const r = await call(client, 'DELETE', `/api/bots/${botId}/cut-op`);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as CutDismissAnswer };
}

/** sendKept: 200 with text and maybe warning, or the status with error (open while the record stays open). */
export type KeptAnswer = { success?: boolean; text?: string; warning?: string; error?: string; open?: boolean };

// The kept routes answer when the operation ends (a Delete copies, dumps and checks first), so no time limit.
async function keptCall(client: Client, path: string, body: Record<string, unknown>): Promise<Outcome<KeptAnswer>> {
  const r = await call(client, 'POST', path, body);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as KeptAnswer };
}

/** POST /api/bots/:id/fleet-db/new-start, startOnNewDatabase; with a record open it goes on with it. */
export function keptNewStart(client: Client, botId: string): Promise<Outcome<KeptAnswer>> {
  return keptCall(client, `/api/bots/${botId}/fleet-db/new-start`, {});
}

/** POST /api/bots/:id/fleet-db/kept/:set/put-back; `reverse` reverses the open record of that set. */
export function keptPutBack(client: Client, botId: string, setId: string, reverse: boolean): Promise<Outcome<KeptAnswer>> {
  return keptCall(client, `/api/bots/${botId}/fleet-db/kept/${encodeURIComponent(setId)}/put-back`, { reverse });
}

/** POST /api/bots/:id/fleet-db/kept/:set/delete; `again` runs an open Delete again. */
export function keptDelete(client: Client, botId: string, setId: string, again: boolean): Promise<Outcome<KeptAnswer>> {
  return keptCall(client, `/api/bots/${botId}/fleet-db/kept/${encodeURIComponent(setId)}/delete`, { again });
}

/** POST /api/bots/:id/fleet-db/kept/abandon, Keep it on an open Delete. */
export function keptKeep(client: Client, botId: string): Promise<Outcome<KeptAnswer>> {
  return keptCall(client, `/api/bots/${botId}/fleet-db/kept/abandon`, {});
}

/** POST /api/bots/:id/fleet-db/decommission, decommissionFleetDb. */
export async function decommissionDb(client: Client, botId: string): Promise<Outcome<{ success?: boolean; error?: string; dumpFile?: string; noDatabase?: boolean; warning?: string; envNote?: string }>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/fleet-db/decommission`, {});
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as { success?: boolean; error?: string; dumpFile?: string; noDatabase?: boolean; warning?: string; envNote?: string } };
}

export type DbImagePreview = { success?: boolean; error?: string; container?: string; from?: { image: string; version: string | null }; to?: { image: string; version: string | null }; same?: boolean; bots?: string[]; unlisted?: string; copiesFirst?: boolean };
export type DbImageAnswer = { success?: boolean; error?: string; message?: string; restarted?: boolean };

/** POST /api/bots/:id/database/image without confirm (dbImage.ts previewDatabaseImage): pulls the tag, restarts nothing. */
export async function previewDbImage(client: Client, botId: string, which: 'main' | 'standby'): Promise<Outcome<DbImagePreview>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/database/image`, { which }, 660_000);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as DbImagePreview };
}

/** POST /api/bots/:id/database/image with confirm (dbImage.ts updateDatabaseImage); `only` is the digest the question answered. */
export async function updateDbImage(client: Client, botId: string, which: 'main' | 'standby', only?: string): Promise<Outcome<DbImageAnswer>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/database/image`, { which, confirm: true, ...(only ? { only } : {}) }, 900_000);
  if (r.ok !== true) return r;
  return { ok: true, value: r.value as DbImageAnswer };
}

/** The limits of the Bot settings routes (routes/botSettings.ts): reads, writes, and a repository add or refresh. */
export const SETTINGS_TIMES = { readMs: 30_000, writeMs: 60_000, repoGitMs: 150_000, restoreMs: 100_000 };
// The route answers once its own limit passes; the terminal waits that long plus the exec's start and the reply.
const SETTINGS_MARGIN_MS = 10_000;

/**
 * A Bot settings route's answer: done, refused with nothing changed (not running, an older bot, the bot's own
 * refusal), `unsure` when the manager could not confirm what the bot did, null when the manager did not answer.
 * `botStatus` is the HTTP status of the bot's own refusal.
 */
export type SettingsAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; text: string; botStatus?: number }
  | { ok: 'unsure'; text: string }
  | { ok: null; text: string };

/** A Bot settings route's whole body when it answers success; `isUnsure` sorts the other answers. */
async function settingsRaw(client: Client, method: string, botId: string, path: string, limitMs: number, body: unknown, isUnsure: (b: Body, status: number | null) => boolean): Promise<SettingsAnswer<Body>> {
  const r = await send(client, method, `/api/bots/${encodeURIComponent(botId)}/settings/${path}`, body, limitMs + SETTINGS_MARGIN_MS);
  if (r.outcome.ok !== true) return r.outcome;
  const b = r.outcome.value;
  if (b.success === true) return { ok: true, value: b };
  const error = bodyError(b, `the manager answered HTTP ${r.status}`);
  return isUnsure(b, r.status) ? { ok: 'unsure', text: error } : { ok: false, text: error };
}

const consoleUnsure = (b: Body, status: number | null): boolean => b.cantConfirm === true || status === null || status >= 500;

async function settingsCall(client: Client, method: string, botId: string, path: string, limitMs: number, body?: unknown): Promise<SettingsAnswer<Body>> {
  const r = await send(client, method, `/api/bots/${encodeURIComponent(botId)}/settings/${path}`, body, limitMs + SETTINGS_MARGIN_MS);
  if (r.outcome.ok !== true) return r.outcome;
  const b = r.outcome.value;
  if (b.success === true) {
    const answer = b.answer;
    return { ok: true, value: answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Body) : {} };
  }
  const error = bodyError(b, `the manager answered HTTP ${r.status}`);
  if (b.cantConfirm === true || r.status === null || r.status >= 500) return { ok: 'unsure', text: error };
  return { ok: false, text: error, ...(b.refused === true ? { botStatus: r.status } : {}) };
}

/** A module repository as the bot's GET /api/appstore/repos lists it; `githubToken` is '***' when one is set. */
export interface ModuleRepo {
  id: string;
  name: string;
  url: string;
  branch: string;
  enabled: boolean;
  githubToken: string | null;
  lastRefreshed: string | null;
}

/** One key of a module in the bot's credentials listing; `set` is null when the module's file cannot be read. */
export interface CredentialKey {
  key: string;
  set: boolean | null;
  inManifest: boolean;
  type?: string;
  required?: boolean;
  description?: string;
}

/** One module of the bot's GET /api/appstore/credentials; it never holds a value. */
export interface CredentialModule {
  module: string;
  displayName: string | null;
  installed: boolean;
  file: { state: 'none' | 'read' | 'unreadable'; error?: string };
  keys: CredentialKey[];
  missingRequired: string[] | null;
}

const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function repoOf(v: unknown): ModuleRepo | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  return {
    id: r.id,
    name: strOf(r.name) || r.id,
    url: strOf(r.url) ?? '',
    branch: strOf(r.branch) ?? '',
    enabled: r.enabled !== false,
    githubToken: typeof r.githubToken === 'string' && r.githubToken ? r.githubToken : null,
    lastRefreshed: strOf(r.lastRefreshed) ?? null,
  };
}

// Only the listing's named fields are kept, so a value the bot would wrongly send never reaches a view.
function credentialModuleOf(v: unknown): CredentialModule | null {
  if (!v || typeof v !== 'object') return null;
  const m = v as Record<string, unknown>;
  if (typeof m.module !== 'string' || !m.module) return null;
  const file = (m.file && typeof m.file === 'object' ? m.file : {}) as Record<string, unknown>;
  const state = file.state === 'read' || file.state === 'unreadable' ? file.state : 'none';
  const keys = (Array.isArray(m.keys) ? m.keys : [])
    .filter((k): k is Record<string, unknown> => !!k && typeof k === 'object' && typeof (k as Record<string, unknown>).key === 'string')
    .map((k): CredentialKey => ({
      key: k.key as string,
      set: k.set === true ? true : k.set === false ? false : null,
      inManifest: k.inManifest !== false,
      ...(strOf(k.type) ? { type: strOf(k.type) } : {}),
      ...(k.required === true ? { required: true } : {}),
      ...(strOf(k.description) ? { description: strOf(k.description) } : {}),
    }));
  return {
    module: m.module,
    displayName: strOf(m.displayName) || null,
    installed: m.installed === true,
    file: state === 'unreadable' ? { state, error: strOf(file.error) ?? 'the file cannot be read' } : { state },
    keys,
    missingRequired: Array.isArray(m.missingRequired) ? m.missingRequired.filter((k): k is string => typeof k === 'string') : null,
  };
}

/** GET /api/bots/:id/settings/repos: the bot's module repositories. */
export async function readModuleRepos(client: Client, botId: string): Promise<SettingsAnswer<ModuleRepo[]>> {
  const r = await settingsCall(client, 'GET', botId, 'repos', SETTINGS_TIMES.readMs);
  if (r.ok !== true) return r;
  if (!Array.isArray(r.value.repositories)) return { ok: 'unsure', text: 'the answer held no repository list' };
  return { ok: true, value: r.value.repositories.map(repoOf).filter((x): x is ModuleRepo => x !== null) };
}

const moduleCount = (b: Body): number | null => (Array.isArray(b.modules) ? b.modules.length : null);

/** POST /api/bots/:id/settings/repos: the bot tests the address, adds it, then clones it and reads its modules. */
export async function addModuleRepo(client: Client, botId: string, body: { name: string; url: string; branch?: string; githubToken?: string }): Promise<SettingsAnswer<{ modules: number | null }>> {
  const r = await settingsCall(client, 'POST', botId, 'repos', SETTINGS_TIMES.repoGitMs, body);
  return r.ok === true ? { ok: true, value: { modules: moduleCount(r.value) } } : r;
}

/** PATCH /api/bots/:id/settings/repos/:repoId with only the fields that change; a null token clears it. */
export function setModuleRepo(client: Client, botId: string, repoId: string, body: { name?: string; branch?: string; enabled?: boolean; githubToken?: string | null }): Promise<SettingsAnswer<Body>> {
  return settingsCall(client, 'PATCH', botId, `repos/${encodeURIComponent(repoId)}`, SETTINGS_TIMES.writeMs, body);
}

/** DELETE /api/bots/:id/settings/repos/:repoId: the entry and its clone; modules installed from it stay. */
export function removeModuleRepo(client: Client, botId: string, repoId: string): Promise<SettingsAnswer<Body>> {
  return settingsCall(client, 'DELETE', botId, `repos/${encodeURIComponent(repoId)}`, SETTINGS_TIMES.writeMs);
}

/** POST /api/bots/:id/first-repos/:entry/retry: a waiting repository is tried again without a restart of the bot. */
export async function retryWaitingRepo(client: Client, botId: string, entryId: string): Promise<SettingsAnswer<Body>> {
  const r = await call(client, 'POST', `/api/bots/${botId}/first-repos/${encodeURIComponent(entryId)}/retry`, {}, SETTINGS_TIMES.readMs);
  if (r.ok === true && failed(r.value)) return { ok: false, text: bodyError(r.value, 'the manager gave no reason') };
  return r;
}

/** DELETE /api/bots/:id/first-repos/:entry: the manager forgets it; `maybeSent` when an earlier try got no settled answer. */
export async function dropWaitingRepo(client: Client, botId: string, entryId: string): Promise<SettingsAnswer<{ maybeSent: boolean }>> {
  const r = await call(client, 'DELETE', `/api/bots/${botId}/first-repos/${encodeURIComponent(entryId)}`, undefined, SETTINGS_TIMES.readMs);
  if (r.ok !== true) return r;
  if (failed(r.value)) return { ok: false, text: bodyError(r.value, 'the manager gave no reason') };
  return { ok: true, value: { maybeSent: r.value.maybeSent === true } };
}

/** An installed module as the bot's GET /api/appstore/installed lists it, with the repository id it came from. */
export interface InstalledModule {
  name: string;
  installedFrom: string | null;
}

/** GET /api/bots/:id/settings/installed: the bot's installed modules. */
export async function readInstalledModules(client: Client, botId: string): Promise<SettingsAnswer<InstalledModule[]>> {
  const r = await settingsCall(client, 'GET', botId, 'installed', SETTINGS_TIMES.readMs);
  if (r.ok !== true) return r;
  if (!Array.isArray(r.value.modules)) return { ok: 'unsure', text: 'the answer held no module list' };
  return {
    ok: true,
    value: r.value.modules
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && typeof (m as Record<string, unknown>).name === 'string')
      .map((m) => ({ name: m.name as string, installedFrom: strOf(m.installedFrom) ?? null })),
  };
}

/** POST /api/bots/:id/settings/repos/:repoId/refresh: the bot pulls the repository and reads its modules again. */
export async function refreshModuleRepo(client: Client, botId: string, repoId: string): Promise<SettingsAnswer<{ modules: number | null }>> {
  const r = await settingsCall(client, 'POST', botId, `repos/${encodeURIComponent(repoId)}/refresh`, SETTINGS_TIMES.repoGitMs);
  return r.ok === true ? { ok: true, value: { modules: moduleCount(r.value) } } : r;
}

/** GET /api/bots/:id/settings/credentials: every module that declares or stores keys, each key set or not set. */
export async function readModuleCredentials(client: Client, botId: string): Promise<SettingsAnswer<CredentialModule[]>> {
  const r = await settingsCall(client, 'GET', botId, 'credentials', SETTINGS_TIMES.readMs);
  if (r.ok !== true) return r;
  if (!Array.isArray(r.value.modules)) return { ok: 'unsure', text: 'the answer held no module list' };
  return { ok: true, value: r.value.modules.map(credentialModuleOf).filter((x): x is CredentialModule => x !== null) };
}

/** PATCH /api/bots/:id/settings/credentials/:module, a JSON Merge Patch: a text value sets a key, null removes it. */
export function patchModuleCredentials(client: Client, botId: string, module: string, credentials: Record<string, string | null>): Promise<SettingsAnswer<Body>> {
  return settingsCall(client, 'PATCH', botId, `credentials/${encodeURIComponent(module)}`, SETTINGS_TIMES.writeMs, { credentials });
}

/** DELETE /api/bots/:id/settings/credentials/:module: every key of the module. */
export function clearModuleCredentials(client: Client, botId: string, module: string): Promise<SettingsAnswer<Body>> {
  return settingsCall(client, 'DELETE', botId, `credentials/${encodeURIComponent(module)}`, SETTINGS_TIMES.writeMs);
}

/** One file of the bot's GET /api/keyfiles: its state, never its text. */
export interface KeyFileRow {
  path: string;
  kind: 'repos' | 'credentials';
  module: string | null;
  state: 'none' | 'read' | 'unreadable';
  /** Why it cannot be read, for `unreadable`. */
  error: string | null;
  /** Why a save of the same text would be refused, for a file the bot reads. */
  problem: string | null;
}

function keyFileRowOf(v: unknown): KeyFileRow | null {
  if (!v || typeof v !== 'object') return null;
  const f = v as Record<string, unknown>;
  if (typeof f.path !== 'string' || !f.path) return null;
  return {
    path: f.path,
    kind: f.kind === 'repos' ? 'repos' : 'credentials',
    module: strOf(f.module) ?? null,
    state: f.state === 'read' || f.state === 'unreadable' ? f.state : 'none',
    error: strOf(f.error) ?? null,
    problem: strOf(f.problem) ?? null,
  };
}

/** GET /api/bots/:id/settings/keyfiles: the files the bot keeps keys in. */
export async function readKeyFiles(client: Client, botId: string): Promise<SettingsAnswer<KeyFileRow[]>> {
  const r = await settingsCall(client, 'GET', botId, 'keyfiles', SETTINGS_TIMES.readMs);
  if (r.ok !== true) return r;
  if (!Array.isArray(r.value.files)) return { ok: 'unsure', text: 'the answer held no file list' };
  return { ok: true, value: r.value.files.map(keyFileRowOf).filter((x): x is KeyFileRow => x !== null) };
}

/** GET /api/bots/:id/settings/keyfiles/file?path=: the text (empty for a file not made yet) and the sha a save sends back. */
export async function readKeyFile(client: Client, botId: string, path: string): Promise<SettingsAnswer<{ exists: boolean; text: string; sha: string }>> {
  const r = await settingsCall(client, 'GET', botId, `keyfiles/file?path=${encodeURIComponent(path)}`, SETTINGS_TIMES.readMs);
  if (r.ok !== true) return r;
  const sha = strOf(r.value.sha);
  const text = r.value.text;
  if (!sha || (text !== null && typeof text !== 'string')) return { ok: 'unsure', text: 'the answer held no text and sha' };
  return { ok: true, value: { exists: typeof text === 'string', text: typeof text === 'string' ? text : '', sha } };
}

/** PUT /api/bots/:id/settings/keyfiles/file: the bot stores the text when it fits its kind and the file is still at sha. */
export function saveKeyFile(client: Client, botId: string, body: { path: string; text: string; sha: string }): Promise<SettingsAnswer<Body>> {
  return settingsCall(client, 'PUT', botId, 'keyfiles/file', SETTINGS_TIMES.writeMs, body);
}

/** One of the bot's own backups as its GET /api/backups lists it (routes/backups.ts shownSnapshot). */
export interface BotSnapshot {
  name: string;
  kind: string | null;
  takenAt: number | null;
  files: number | null;
  bytes: number | null;
  test: 'passed' | 'failed' | null;
  state: 'complete' | 'damaged';
  cause: string | null;
}

/** An archive in the manager's backups folder of the bot (botBackupFiles.ts listArchives). */
export interface FolderArchive {
  file: string;
  bytes: number;
  modifiedAt: string;
  sha256: string | null;
}

/** The bot's download or restore-from-file job in the manager (botBackupFiles.ts FileJob). */
export interface BackupFileJob {
  kind: 'download' | 'restore-file';
  name: string;
  file: string;
  state: 'running' | 'done' | 'failed' | 'unconfirmed';
  bytes: number;
  total: number | null;
  text: string;
}

export interface BotBackups {
  /** Whether the bot keeps its data in files; its own backups exist only then. */
  json: boolean;
  snapshots: BotSnapshot[];
  /** The bot's restore: whether one runs, and its own line for what it is doing or how it ended. */
  restore: { running: boolean; name: string | null; line: string | null } | null;
  notes: string[];
  /** The folder in the manager's data folder, `backups/<botId>/bot-backups`. */
  folder: string;
  archives: FolderArchive[];
  archivesError: string | null;
  job: BackupFileJob | null;
}

const numOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function snapshotOf(v: unknown): BotSnapshot | null {
  if (!v || typeof v !== 'object') return null;
  const s = v as Record<string, unknown>;
  if (typeof s.name !== 'string' || !s.name) return null;
  return {
    name: s.name,
    kind: strOf(s.kind) ?? null,
    takenAt: numOf(s.takenAt),
    files: numOf(s.files),
    bytes: numOf(s.bytes),
    test: s.test === 'passed' || s.test === 'failed' ? s.test : null,
    state: s.state === 'complete' ? 'complete' : 'damaged',
    cause: strOf(s.cause) ?? null,
  };
}

function archiveOf(v: unknown): FolderArchive | null {
  if (!v || typeof v !== 'object') return null;
  const a = v as Record<string, unknown>;
  if (typeof a.file !== 'string' || !a.file || typeof a.bytes !== 'number') return null;
  return { file: a.file, bytes: a.bytes, modifiedAt: strOf(a.modifiedAt) ?? '', sha256: strOf(a.sha256) ?? null };
}

export function fileJobOf(v: unknown): BackupFileJob | null {
  if (!v || typeof v !== 'object') return null;
  const j = v as Record<string, unknown>;
  if (j.kind !== 'download' && j.kind !== 'restore-file') return null;
  const state = j.state === 'running' || j.state === 'done' || j.state === 'failed' ? j.state : 'unconfirmed';
  return { kind: j.kind, name: strOf(j.name) ?? '', file: strOf(j.file) ?? '', state, bytes: numOf(j.bytes) ?? 0, total: numOf(j.total), text: strOf(j.text) ?? '' };
}

/** GET /api/bots/:id/settings/backups: the bot's own backups, and beside them the archives in its backups folder. */
export async function readBotBackups(client: Client, botId: string): Promise<SettingsAnswer<BotBackups>> {
  const r = await settingsRaw(client, 'GET', botId, 'backups', SETTINGS_TIMES.readMs, undefined, consoleUnsure);
  if (r.ok !== true) return r;
  const b = r.value;
  const answer = (b.answer && typeof b.answer === 'object' ? b.answer : {}) as Body;
  if (typeof answer.json !== 'boolean') return { ok: 'unsure', text: 'the answer did not say where the bot keeps its data' };
  const restore = answer.restore && typeof answer.restore === 'object' ? (answer.restore as Body) : null;
  return {
    ok: true,
    value: {
      json: answer.json,
      snapshots: (Array.isArray(answer.snapshots) ? answer.snapshots : []).map(snapshotOf).filter((x): x is BotSnapshot => x !== null),
      restore: restore ? { running: restore.running === true, name: strOf(restore.name) ?? null, line: strOf(restore.line) ?? null } : null,
      notes: Array.isArray(answer.notes) ? answer.notes.filter((n): n is string => typeof n === 'string') : [],
      folder: strOf(b.folder) ?? `backups/${botId}/bot-backups`,
      archives: (Array.isArray(b.archives) ? b.archives : []).map(archiveOf).filter((x): x is FolderArchive => x !== null),
      archivesError: strOf(b.archivesError) ?? null,
      job: fileJobOf(b.job),
    },
  };
}

/** POST /api/bots/:id/settings/backups/restore: the bot's own answer, a restore started or already running. */
export async function restoreBotBackup(client: Client, botId: string, name: string): Promise<SettingsAnswer<{ state: string | null; name: string | null; note: string | null }>> {
  const r = await settingsCall(client, 'POST', botId, 'backups/restore', SETTINGS_TIMES.restoreMs, { name });
  if (r.ok !== true) return r;
  return { ok: true, value: { state: strOf(r.value.state) ?? null, name: strOf(r.value.name) ?? null, note: strOf(r.value.note) ?? null } };
}

// A start the manager refused copied or sent nothing; only its own can't-confirm answer and no answer are unsure.
const fileJobUnsure = (b: Body, status: number | null): boolean => b.cantConfirm === true || status === null;

async function fileJobCall(client: Client, method: string, botId: string, path: string, body?: unknown): Promise<SettingsAnswer<BackupFileJob | null>> {
  const r = await settingsRaw(client, method, botId, path, SETTINGS_TIMES.readMs, body, fileJobUnsure);
  return r.ok === true ? { ok: true, value: fileJobOf(r.value.job) } : r;
}

/** POST /api/bots/:id/settings/backups/download: the manager starts copying the backup into its folder. */
export function startBackupDownload(client: Client, botId: string, name: string): Promise<SettingsAnswer<BackupFileJob | null>> {
  return fileJobCall(client, 'POST', botId, 'backups/download', { name });
}

/** GET /api/bots/:id/settings/backups/download: the bot's download or restore-from-file job, read in the manager alone. */
export function readBackupFileJob(client: Client, botId: string): Promise<SettingsAnswer<BackupFileJob | null>> {
  return fileJobCall(client, 'GET', botId, 'backups/download');
}

/** POST /api/bots/:id/settings/backups/restore-file: the manager starts sending the archive to the bot. */
export function startRestoreFromFile(client: Client, botId: string, file: string): Promise<SettingsAnswer<BackupFileJob | null>> {
  return fileJobCall(client, 'POST', botId, 'backups/restore-file', { file });
}

/** PUT /api/bots/:id/dev-site-choice: only stores the choice; the next start or build uses it. */
export async function setDevSiteChoice(client: Client, botId: string, choice: 'off' | 'none' | null, limitMs: number): Promise<Outcome<true>> {
  const r = await call(client, 'PUT', `/api/bots/${botId}/dev-site-choice`, { choice }, limitMs);
  if (r.ok !== true) return r;
  return failed(r.value) ? { ok: false, text: bodyError(r.value, 'the manager gave no reason') } : { ok: true, value: true };
}

// The calls that add a bot in one request.

export interface Bot {
  /** The id of the form that added it. */
  addForm?: string;
  /** Stands until a start brought everything into use that the form stored: the names it stored, the id of the source that it named, and whether the bot may hold settings of two forms. */
  adding?: { vars: string[]; files: string[]; source?: string; mixed?: boolean } | null;
}

export interface AddForm {
  /** Made when the form is opened, and sent with every try: one form makes one bot. */
  form: string;
  sourceId: string;
  name: string;
  vars: Record<string, string>;
  /** The names in `vars` that are kept as secrets, whatever they are called. */
  secrets?: string[];
  files?: ConfigFileBody[];
  /** `keepToken`: the stored token of the collection with the same address and branch stays. Absent in a form sent again: the collections that wait stay. */
  repositories?: Array<ModuleRepoEntry & { keepToken?: true }>;
  /** In a form sent again: the names of stored values that stay as they are. */
  keep?: string[];
  /** A mark that the window makes up for its request, 8 to 64 letters, digits or hyphens; the chain and the outcome of the work have it. */
  request?: string;
}

export interface Added {
  id: string;
  name: string;
  opId: string;
  /** The bot was there already. */
  again: boolean;
}

export interface AddRefusal {
  ok: false;
  status: number;
  text: string;
  problems: Array<{ key: string; text: string }>;
  /** The bot that the form belongs to. */
  id?: string;
}
export type AddAnswer = { ok: true; value: Added } | AddRefusal | { ok: null; text: string };

const ADD_MS = 60_000;

async function postAdd(client: Client, path: string, body?: AddForm | { request: string }): Promise<AddAnswer> {
  const { status, outcome } = await send(client, 'POST', path, body, ADD_MS);
  if (outcome.ok !== true) return { ok: null, text: outcome.text };
  const b = outcome.value;
  if (!failed(b)) return typeof b.id === 'string' ? { ok: true, value: b as unknown as Added } : { ok: null, text: 'the answer named no bot' };
  return { ok: false, status: status ?? 0, text: bodyError(b, 'the manager gave no reason'), problems: Array.isArray(b.problems) ? b.problems : [], ...(typeof b.id === 'string' ? { id: b.id } : {}) };
}

/** POST /api/bots/add: stores the whole form, answers, and then builds and starts the bot. The same form again makes no second bot: while the add is not done it takes the place of the one before. */
export function addBot(client: Client, form: AddForm): Promise<AddAnswer> {
  return postAdd(client, '/api/bots/add', form);
}

/** POST /api/bots/:id/add/again: goes on with an add that did not end well. `request`: as in AddForm. */
export function addAgain(client: Client, botId: string, request?: string): Promise<AddAnswer> {
  return postAdd(client, `/api/bots/${botId}/add/again`, request === undefined ? undefined : { request });
}
