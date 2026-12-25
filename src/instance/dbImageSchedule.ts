/**
 * The daily run that moves each database the manager wrote to the newest build of its own tag on this machine, inside
 * the hour the operator set (05:00 of the manager's clock by default). It uses the image step of the Database screen
 * (dbImage.ts) for every move, a standby before the generated databases and the mains, one database at a time.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../docker/containerManager';
import { preserveCorruptCopy, corruptCopyNote, storeFileState, writeFileAtomic } from '../config/storeFile';
import { dailyBoundary } from './backupFiles';
import { isFleetBackupBusy } from './fleetBackupGuards';
import * as dbPin from './dbImagePin';
import { DbWhich, IMAGE_SLOT_REFUSAL, imageStepRefusal, previewDatabaseImage, pullDatabaseTag, repairImageNames, tagPullRefusalText, updateDatabaseImage } from './dbImage';

const TICK_MS = 60_000;
const HOUR_MS = 3_600_000;

export const DB_IMAGE_DEFAULTS = { enabled: true, hour: 5 };
export const DB_IMAGE_SCHEDULE_TIMING = { slotWaitMs: 900_000, slotPollMs: 5000 };

export type RunOutcome = 'updated' | 'current' | 'skipped' | 'failed' | 'unknown';
export interface RunResult {
  botId: string; botName: string; which: DbWhich; container: string; outcome: RunOutcome;
  from?: string; to?: string; text: string;
}
export interface LastRun {
  day: string; startedAt: string; endedAt?: string; state: 'running' | 'done' | 'stopped'; stopReason?: string; results: RunResult[];
}
export interface DbImageSetting {
  enabled: boolean; hour: number;
  lastRun?: LastRun;
  seen?: Record<string, { digest: string; at: string }>;
  failed?: Record<string, { image: string; day: string }>;
}

export function settingFile(): string {
  return path.join(process.env.DATA_DIR || '/data/data', 'db-image-updates.json');
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The setting as the file holds it; the defaults when there is no file; an error, with a copy kept, when it is broken. */
export function readDbImageSetting(): { ok: true; value: DbImageSetting } | { ok: false; error: string } {
  const file = settingFile();
  const state = storeFileState(file);
  if (state.kind === 'absent') return { ok: true, value: { ...DB_IMAGE_DEFAULTS } };
  if (state.kind === 'broken') return { ok: false, error: `The database image setting cannot be read: ${state.error}` };
  let parsed: unknown;
  let why: string | null = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    why = err instanceof Error ? err.message : String(err);
  }
  if (why === null) {
    if (!isObject(parsed)) why = 'it holds no object';
    else if (typeof parsed.enabled !== 'boolean') why = 'enabled is not true or false';
    else if (!Number.isInteger(parsed.hour) || (parsed.hour as number) < 0 || (parsed.hour as number) > 23) why = 'hour is not a whole hour from 0 to 23';
    else if (parsed.lastRun !== undefined && !(isObject(parsed.lastRun) && typeof parsed.lastRun.day === 'string' && Array.isArray(parsed.lastRun.results))) why = 'lastRun is not a run record';
    else if (parsed.seen !== undefined && !isObject(parsed.seen)) why = 'seen is not an object';
    else if (parsed.failed !== undefined && !isObject(parsed.failed)) why = 'failed is not an object';
  }
  if (why !== null) {
    preserveCorruptCopy(file);
    return { ok: false, error: `The database image setting cannot be read (${path.basename(file)}: ${why}; ${corruptCopyNote(file)}); no automatic run starts until the setting is saved again` };
  }
  return { ok: true, value: parsed as unknown as DbImageSetting };
}

/** Reads the file, replaces only the given fields and writes it back, in one synchronous stretch; throws when it could not. */
function patchSetting(patch: Partial<DbImageSetting>, overBroken = false): DbImageSetting {
  const cur = readDbImageSetting();
  if (!cur.ok && !overBroken) throw new Error(cur.error);
  const next: DbImageSetting = { ...(cur.ok ? cur.value : DB_IMAGE_DEFAULTS), ...patch };
  for (const k of Object.keys(next) as Array<keyof DbImageSetting>) if (next[k] === undefined) delete next[k];
  writeFileAtomic(settingFile(), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** The operator's save: only enabled and hour change; a broken file is replaced. Throws when the write failed. */
export function saveDbImageSetting(change: { enabled?: boolean; hour?: number }): DbImageSetting {
  return patchSetting({ ...(change.enabled !== undefined ? { enabled: change.enabled } : {}), ...(change.hour !== undefined ? { hour: change.hour } : {}) }, true);
}

export function managerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function nextDayBoundary(boundary: number, hour: number): number {
  const d = new Date(boundary);
  d.setDate(d.getDate() + 1);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
}

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let ticking = false;
/** The day of the run this process is running; null when none runs here. */
let runningDay: string | null = null;
/** Days whose start record could not be written; the tick does not try them again. */
const unstartedDays = new Set<string>();
/** The end of a run whose end could not be written: the file still says running. */
let unsavedEnd: { day: string; endedAt: string; stopReason: string } | null = null;
let lastReadError: string | null = null;

export function isDbImageRunRunning(): boolean {
  return runningDay !== null;
}

/** When the next window that has not run starts; null when the setting is off. */
export function nextRunAt(s: DbImageSetting, now = Date.now()): number | null {
  if (!s.enabled) return null;
  const b = dailyBoundary(now, s.hour);
  const day = localDay(b);
  if (now >= b + HOUR_MS || s.lastRun?.day === day || unstartedDays.has(day)) return nextDayBoundary(b, s.hour);
  return b;
}

/** The setting as GET /api/manager/db-images answers it. */
export function dbImageStatus(now = Date.now()): { ok: true; value: DbImageSetting & { timeZone: string; nextRunAt: string | null; running: boolean } } | { ok: false; error: string } {
  const r = readDbImageSetting();
  if (!r.ok) return r;
  const s = r.value;
  let lastRun = s.lastRun;
  if (lastRun && unsavedEnd && lastRun.day === unsavedEnd.day && lastRun.state === 'running' && runningDay !== lastRun.day) {
    lastRun = { ...lastRun, state: 'stopped', endedAt: unsavedEnd.endedAt, stopReason: unsavedEnd.stopReason };
  }
  const next = nextRunAt(s, now);
  return {
    ok: true,
    value: { enabled: s.enabled, hour: s.hour, timeZone: managerTimeZone(), nextRunAt: next === null ? null : new Date(next).toISOString(), lastRun, running: runningDay !== null },
  };
}

type Item = { botId: string; botName: string; which: DbWhich; container: string; repository: string; tag: string };

function itemsOnThisMachine(): Item[] {
  const bots = containerManager.getAllBots();
  const out: Item[] = [];
  for (const b of bots) {
    if (b.fleetDbReplica) out.push({ botId: b.id, botName: b.displayName, which: 'standby', container: b.fleetDbReplica.containerName, repository: 'postgres', tag: dbPin.PG_TAG });
  }
  for (const b of bots) {
    for (const c of containerManager.deployedCompanions(b.id)) {
      const repository = dbPin.imageRepository(c.image);
      const tag = dbPin.DB_TAGS[repository];
      if (c.owner === null && tag) out.push({ botId: b.id, botName: b.displayName, which: { service: c.key }, container: c.containerName, repository, tag });
    }
  }
  for (const b of bots) {
    if (b.fleetDb) out.push({ botId: b.id, botName: b.displayName, which: 'main', container: b.fleetDb.containerName, repository: 'postgres', tag: dbPin.PG_TAG });
  }
  return out;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const clause = (text: string) => {
  // The run pulled the tag before the step answered, so no form of "nothing was changed" is passed on.
  const t = text.replace(/(;|, so|,? and) nothing was changed(?=$|[:;.])| Nothing was changed\.$/g, '').replace(/\.$/, '');
  return t.charAt(0).toLowerCase() + t.slice(1);
};
const STATE_WORDS: Record<string, string> = { stopped: 'stopped', missing: 'missing' };
const HOLD_DONE = "; it waited one day for the copies on other machines, and this manager can't confirm which version they run";

type Off = { reason: string; readable: boolean };
type Visit = { result: RunResult; stop?: string } | { shutdown: true } | { off: Off };

function settingOff(): Off | null {
  const setting = readDbImageSetting();
  if (!setting.ok) return { reason: `the setting could not be read: ${setting.error}`, readable: false };
  return setting.value.enabled ? null : { reason: 'the setting was turned off during the run', readable: true };
}

interface RunCtx {
  day: string; boundary: number; startedAt: string;
  pulls: Map<string, string | null>;
  badBuild: Map<string, string>;
  seen: NonNullable<DbImageSetting['seen']>;
  failed: NonNullable<DbImageSetting['failed']>;
  clock: () => number;
  /** The digests the run's start named by a pull by digest; they are not pulled again before the tag pull. */
  named: Set<string>;
}

async function visit(item: Item, ctx: RunCtx): Promise<Visit> {
  const engine = dbPin.engineName(item.repository);
  const head = `${item.botName}: ${item.container}`;
  const base = { botId: item.botId, botName: item.botName, which: item.which, container: item.container };
  const skip = (reason: string, extra: Partial<RunResult> = {}): Visit => ({ result: { ...base, ...extra, outcome: 'skipped', text: `${head} skipped: ${reason}; it is tried at the next run` } });
  const key = `${item.botId} ${item.container}`;

  if (!ctx.pulls.has(item.tag)) {
    const refused = await pullDatabaseTag(item.tag, { named: ctx.named });
    const pulled = refused ? clause(tagPullRefusalText(item.tag, refused)) : null;
    ctx.pulls.set(item.tag, pulled);
    if (!pulled) {
      const read = await dbPin.tagDigest(item.tag);
      if ('digest' in read && read.digest && ctx.seen[item.tag]?.digest !== read.digest) ctx.seen[item.tag] = { digest: read.digest, at: ctx.startedAt };
    }
  }
  const pullError = ctx.pulls.get(item.tag);
  if (pullError) return skip(pullError);
  const bad = ctx.badBuild.get(item.tag);
  if (bad) return skip(`the same build did not answer on ${bad} in this run`);

  const deadline = Date.now() + DB_IMAGE_SCHEDULE_TIMING.slotWaitMs;
  let waited = false;
  const waitSlot = async (): Promise<'again' | 'over' | 'shutdown' | Off> => {
    if (Date.now() >= deadline) return 'over';
    if (!waited) console.log(`[DatabaseImages] Waiting for the backup of ${item.botName} to finish before ${item.container} (up to ${Math.round(DB_IMAGE_SCHEDULE_TIMING.slotWaitMs / 60_000)} minutes)`);
    waited = true;
    await sleep(Math.min(DB_IMAGE_SCHEDULE_TIMING.slotPollMs, Math.max(1, deadline - Date.now())));
    if (containerManager.isShuttingDown()) return 'shutdown';
    return settingOff() ?? 'again';
  };

  for (;;) {
    if (containerManager.isShuttingDown()) return { shutdown: true };
    if (isFleetBackupBusy(item.botId)) {
      const w = await waitSlot();
      if (w === 'shutdown') return { shutdown: true };
      if (typeof w === 'object') return { off: w };
      if (w === 'over') return skip(clause(IMAGE_SLOT_REFUSAL));
      continue;
    }
    const refused = imageStepRefusal(item.botId, item.which);
    if (refused === IMAGE_SLOT_REFUSAL) continue;
    if (refused) return skip(clause(refused));
    const state = await dbPin.containerState(item.container);
    if (state !== 'running') return skip(`its database container is ${state ? STATE_WORDS[state] : 'in a state docker did not report'}`);
    const preview = await previewDatabaseImage(item.botId, item.which, { pull: false });
    if (!preview.success) {
      if (preview.error === IMAGE_SLOT_REFUSAL) continue;
      return skip(clause(preview.error));
    }
    const { from, to } = preview;
    const versions = { from: from.image, to: to.image };
    const recorded = ctx.failed[key];
    if (recorded && recorded.image !== to.image) delete ctx.failed[key];
    if (preview.same) {
      delete ctx.failed[key];
      return { result: { ...base, ...versions, outcome: 'current', text: `${head} already runs the newest ${item.tag} (${to.version ? `${engine} ${to.version}` : `an unread ${engine} version`})` } };
    }
    if (dbPin.imageRepository(from.image) !== item.repository) return skip(`it runs ${dbPin.shortDigest(from.image)}, an image of another repository than ${item.tag}, so it was not moved`, versions);
    if (!from.version) return skip(`can't confirm the version of ${dbPin.shortDigest(from.image)}, so it was not moved`, versions);
    if (!to.version) return skip(`can't confirm the version of ${dbPin.shortDigest(to.image)}, so it was not moved`, versions);
    const major = dbPin.tagMajor(item.tag);
    const fromSeries = dbPin.releaseSeries(item.repository, from.version);
    const toSeries = dbPin.releaseSeries(item.repository, to.version);
    if (fromSeries !== toSeries || from.version.split('.')[0] !== major) {
      return skip(`${item.tag} names ${engine} ${to.version} and the database runs ${engine} ${from.version}, another release series; a move between release series is made only with U on the bot's Database screen`, versions);
    }
    if (dbPin.compareVersions(to.version, from.version) < 0) return skip(`the tag names ${engine} ${to.version}, older than the ${engine} ${from.version} it runs, so it was not moved`, versions);
    const inst = containerManager.getBot(item.botId);
    const held = item.which === 'main' && !!inst?.fleetDb?.replication;
    if (held) {
      const seen = ctx.seen[item.tag];
      if (!(seen && seen.digest === to.image && Date.parse(seen.at) < ctx.boundary)) {
        return { result: { ...base, ...versions, outcome: 'skipped', text: `${head} waits one day, so the copies on other machines can take ${engine} ${to.version} first; this manager cannot see whether they do` } };
      }
    }
    if (ctx.failed[key]?.image === to.image) {
      return skip(`${engine} ${to.version} did not answer on this database at the run of ${ctx.failed[key].day}; the automatic run does not try that build here again; U on the bot's Database screen tries it`, versions);
    }
    let answer;
    try {
      answer = await updateDatabaseImage(item.botId, item.which, { only: to.image });
    } catch (err) {
      const text = `${head} can't confirm the outcome: ${err instanceof Error ? err.message : String(err)}`;
      return { result: { ...base, ...versions, outcome: 'unknown', text }, stop: text };
    }
    if (answer.success === true && answer.restarted === true) {
      delete ctx.failed[key];
      return { result: { ...base, ...versions, outcome: 'updated', text: `${head} moved from ${engine} ${from.version} (${dbPin.shortDigest(from.image)}) to ${engine} ${to.version} (${dbPin.shortDigest(to.image)})${held ? HOLD_DONE : ''}` } };
    }
    if (answer.success === true) {
      delete ctx.failed[key];
      return { result: { ...base, ...versions, outcome: 'current', text: `${head} already runs the newest ${item.tag} (${engine} ${to.version})` } };
    }
    if (answer.restarted === true) {
      ctx.failed[key] = { image: to.image, day: ctx.day };
      ctx.badBuild.set(item.tag, item.container);
      const text = `${item.botName}: ${answer.error || `${item.container} did not answer on ${engine} ${to.version}`}`;
      return { result: { ...base, ...versions, outcome: 'failed', text }, ...(answer.back === false ? { stop: text } : {}) };
    }
    if (answer.error === IMAGE_SLOT_REFUSAL) {
      const w = await waitSlot();
      if (w === 'shutdown') return { shutdown: true };
      if (typeof w === 'object') return { off: w };
      if (w === 'over') return skip(clause(IMAGE_SLOT_REFUSAL), versions);
      continue;
    }
    if (typeof answer.error === 'string' && answer.error) return skip(clause(answer.error), versions);
    const text = `${head} can't confirm the outcome: the image step answered neither an outcome nor an error`;
    return { result: { ...base, ...versions, outcome: 'unknown', text }, stop: text };
  }
}

function countsText(results: RunResult[]): string {
  const n = (o: RunOutcome) => results.filter(r => r.outcome === o).length;
  const unknown = n('unknown');
  return `${n('updated')} updated, ${n('current')} already current, ${n('skipped')} skipped, ${n('failed')} failed${unknown ? `, ${unknown} can't confirm` : ''}`;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function runDay(day: string, boundary: number, s: DbImageSetting, now: number): Promise<void> {
  const t0 = Date.now();
  const clock = () => now + (Date.now() - t0);
  const run: LastRun = { day, startedAt: new Date(now).toISOString(), state: 'running', results: [] };
  const ctx: RunCtx = {
    day, boundary, startedAt: run.startedAt, pulls: new Map(), badBuild: new Map(),
    seen: { ...(s.seen ?? {}) }, failed: { ...(s.failed ?? {}) }, clock, named: new Set(),
  };
  const write = () => patchSetting({ lastRun: run, seen: ctx.seen, failed: ctx.failed });
  try {
    write();
  } catch (err) {
    unstartedDays.add(day);
    console.error(`[DatabaseImages] The run of ${day} did not start: its record could not be saved (${errorText(err)}); nothing was changed`);
    return;
  }
  runningDay = day;
  unsavedEnd = null;
  const end = (state: 'done' | 'stopped', stopReason?: string): boolean => {
    run.state = state;
    run.endedAt = new Date(clock()).toISOString();
    if (stopReason) run.stopReason = stopReason;
    try {
      write();
      return true;
    } catch (err) {
      unsavedEnd = { day, endedAt: run.endedAt, stopReason: `its record could not be saved (${errorText(err)})` };
      console.error(`[DatabaseImages] The end of the run could not be saved (${errorText(err)}); the databases not reached are tried at the next run`);
      return false;
    }
  };
  try {
    // The run lists and compares the databases of every bot, so it goes no further than a list it can read.
    const unreadable = (where: string): boolean => {
      const fault = containerManager.registryFault();
      if (!fault) return false;
      console.error(`[DatabaseImages] The run stopped before ${where}: ${fault}`);
      end('stopped', clause(fault));
      return true;
    };
    ctx.named = await repairImageNames();
    if (unreadable('its first database')) return;
    const items = itemsOnThisMachine();
    console.log(`[DatabaseImages] The daily run started (${String(s.hour).padStart(2, '0')}:00 ${managerTimeZone()}): ${items.length} ${items.length === 1 ? 'database' : 'databases'} on this machine`);
    for (const item of items) {
      if (containerManager.isShuttingDown()) {
        console.log(`[DatabaseImages] The run stopped before ${item.container}: the manager is shutting down; the databases not reached are tried at the next run`);
        return;
      }
      const stopOff = (off: Off) => {
        console.log(`[DatabaseImages] The run stopped before ${item.container}: ${off.reason}; the databases not reached were left as they are`);
        if (off.readable) end('stopped', off.reason);
        else unsavedEnd = { day, endedAt: new Date(clock()).toISOString(), stopReason: off.reason };
      };
      const off = settingOff();
      if (off) {
        stopOff(off);
        return;
      }
      if (unreadable(item.container)) return;
      const v = await visit(item, ctx);
      if ('off' in v) {
        stopOff(v.off);
        return;
      }
      if ('shutdown' in v) {
        console.log(`[DatabaseImages] The run stopped before ${item.container}: the manager is shutting down; the databases not reached are tried at the next run`);
        return;
      }
      run.results.push(v.result);
      console.log(`[DatabaseImages] ${v.result.text}`);
      try {
        write();
      } catch (err) {
        const reason = `its record could not be saved (${errorText(err)})`;
        unsavedEnd = { day, endedAt: new Date(clock()).toISOString(), stopReason: reason };
        console.error(`[DatabaseImages] The run stopped: ${reason}; the databases not reached are tried at the next run`);
        return;
      }
      if (v.stop) {
        console.log(`[DatabaseImages] The run stopped after ${item.container}: ${v.stop}; the rest are tried at the next run`);
        end('stopped', v.stop);
        return;
      }
    }
    console.log(`[DatabaseImages] The run finished: ${countsText(run.results)}`);
    end('done');
  } catch (err) {
    const reason = `can't confirm the state of the database it was on: ${errorText(err)}`;
    console.error(`[DatabaseImages] The run stopped: ${reason}; the rest are tried at the next run`);
    end('stopped', reason);
  } finally {
    runningDay = null;
  }
}

/** One tick: starts the day's run when the setting is on, the set hour's window is open and that day has no run yet. */
export async function dbImageScheduleTick(now = Date.now()): Promise<void> {
  if (runningDay !== null) return;
  const fault = containerManager.registryFault();
  if (fault) {
    console.warn(`[DatabaseImages] Tick skipped: ${fault}`);
    return;
  }
  const r = readDbImageSetting();
  if (!r.ok) {
    if (r.error !== lastReadError) console.error(`[DatabaseImages] No automatic run starts: ${r.error}`);
    lastReadError = r.error;
    return;
  }
  lastReadError = null;
  const s = r.value;
  if (!s.enabled) return;
  const boundary = dailyBoundary(now, s.hour);
  if (now >= boundary + HOUR_MS) return;
  const day = localDay(boundary);
  if (s.lastRun?.day === day || unstartedDays.has(day)) return;
  if (containerManager.isShuttingDown()) return;
  await runDay(day, boundary, s, now);
}

/** Starts the tick, and gives every pinned database image a name of its own by a pull by digest, without waiting for it. */
export function startDbImageSchedule(): Promise<void> {
  if (intervalHandle) return Promise.resolve();
  console.log(`[DatabaseImages] Started (tick: ${TICK_MS / 1000}s)`);
  const repaired = repairImageNames().then(() => undefined, err => console.warn(`[Database] The check of the database image names did not complete: ${errorText(err)}`));
  intervalHandle = setInterval(() => {
    if (ticking) return;
    ticking = true;
    dbImageScheduleTick().catch(err => {
      console.error('[DatabaseImages] Tick error:', err);
    }).finally(() => { ticking = false; });
  }, TICK_MS);
  return repaired;
}

export function stopDbImageSchedule(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log('[DatabaseImages] Stopped');
  }
}
