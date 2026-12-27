/**
 * The backup a bot asks its manager for before it changes its database to another schema version: the answers of the
 * schema-backup hook, and when such a backup ended, which the check of an Update reads. Kept in memory only; after a
 * restart of the manager a complete dump is found by its file.
 */

import * as containerManager from '../docker/containerManager';
import * as dbLogin from './dbLogin';
import * as fleetBackup from './fleetBackup';

/** `server`: the start time of the bot's database server in microseconds. `ask`: the id of one request, repeated until it ends. */
export interface SchemaBackupRequest { from: number; to: number; server: string; ask: string }
export type SchemaBackupAnswer =
  | { state: 'running' } | { state: 'done'; file: string; endedAgoMs: number } | { state: 'failed'; error: string }
  | { state: 'refused'; reason: string } | { state: 'other-database' };

/** `<start time of the server in microseconds>|<oid of the database>`: a restart changes the first, a restore the second. */
const DATABASE_SQL = "SELECT (extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint::text || '|' || (SELECT oid::text FROM pg_database WHERE datname = current_database())";

/** How long after its last ask a bot still counts as waiting for the backup slot; it asks every 5 s. */
const SLOT_ASK_MS = 30_000;
/** Longer than an hourly dump may take (15 minutes). */
const SLOT_WAIT_MS = 20 * 60_000;

/** The dump under way of each bot. */
const running = new Map<string, { change: string; end: Promise<void> }>();
/** When each bot's dumps ended, in their order. */
const ends = new Map<string, number[]>();
/** The bots that asked while an hourly or daily dump held the slot, each until its last such ask is SLOT_ASK_MS old. */
const slotAsks = new Map<string, NodeJS.Timeout>();
/** The error of each failed dump, by the request it was made for. */
const failures = new Map<string, string>();

const changeKey = (r: SchemaBackupRequest): string => `${r.from} ${r.to} ${r.server}`;
const requestKey = (botId: string, r: SchemaBackupRequest): string => `${botId} ${changeKey(r)} ${r.ask}`;

/** The answer to one request, at once: a dump it starts goes on by itself. */
export async function schemaBackup(botId: string, request: SchemaBackupRequest): Promise<SchemaBackupAnswer> {
  const known = (): SchemaBackupAnswer | null => {
    const error = failures.get(requestKey(botId, request));
    if (error !== undefined) return { state: 'failed', error };
    return running.get(botId)?.change === changeKey(request) ? { state: 'running' } : null;
  };
  const before = known();
  if (before) return before;

  const db = containerManager.getBot(botId)?.fleetDb;
  if (!db) return { state: 'other-database' };
  const read = await dbLogin.runCall(db.containerName, dbLogin.workPsql(db.containerName, db.db, DATABASE_SQL));
  const database = read.stdout.trim();
  if (!read.ok || !/^\d+\|\d+$/.test(database)) {
    const why = read.ok ? `it answered '${database.slice(0, 100)}'` : read.error;
    return { state: 'refused', reason: `the start time of the database server could not be read (${containerManager.scrubbedRecordText(botId, why)})` };
  }
  if (database.split('|')[0] !== request.server) return { state: 'other-database' };

  // Another request can have started the dump while this one read.
  const meanwhile = known();
  if (meanwhile) return meanwhile;
  let recent: ReturnType<typeof fleetBackup.recentDumpOfChange>;
  try {
    recent = fleetBackup.recentDumpOfChange(botId, request.from, request.to, database);
  } catch (err) {
    return { state: 'refused', reason: err instanceof Error ? err.message : String(err) };
  }
  if (recent) return { state: 'done', file: recent.file, endedAgoMs: Date.now() - recent.endedAt };

  const dump = fleetBackup.schemaDump(botId, request.from, request.to, database);
  if ('refused' in dump) return { state: 'refused', reason: dump.refused };
  if ('waits' in dump) {
    clearTimeout(slotAsks.get(botId));
    slotAsks.set(botId, setTimeout(() => slotAsks.delete(botId), SLOT_ASK_MS).unref());
    return { state: 'running' };
  }
  const end = dump.ended.then(result => {
    running.delete(botId);
    ends.set(botId, [...(ends.get(botId) ?? []), Date.now()]);
    if ('error' in result) failures.set(requestKey(botId, request), result.error);
  });
  running.set(botId, { change: changeKey(request), end });
  return { state: 'running' };
}

/** When the bot's last schema backup ended, failed or not (ms); null when none ended since the manager started. */
export function lastEnd(botId: string): number | null {
  return ends.get(botId)?.at(-1) ?? null;
}

/** Ends with the bot's schema backup that runs now; at once when none does. */
export function waitEnd(botId: string): Promise<void> {
  return running.get(botId)?.end ?? Promise.resolve();
}

/**
 * The end of the first schema backup of the bot that ended after `since`; null when there is none. Waited for when one
 * runs, and when the bot asks for one while an hourly or daily dump holds the slot.
 */
export async function firstEndAfter(botId: string, since: number): Promise<number | null> {
  const first = (): number | null => ends.get(botId)?.find(at => at > since) ?? null;
  const until = performance.now() + SLOT_WAIT_MS;
  while (first() === null && !running.has(botId) && slotAsks.has(botId) && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 1000));
  if (first() === null) await waitEnd(botId);
  return first();
}
