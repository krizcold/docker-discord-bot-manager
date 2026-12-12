/**
 * The per-instance backup slot and the write fence's pg_hba mark. They live apart from fleetBackup so that
 * fleetReplication reads them without importing fleetBackup.
 */

import * as containerManager from '../docker/containerManager';

// Instances with a dump or restore in flight
export const busy: Set<string> = new Set();
/** The slots another module took through claimFleetBackupBusy; fleetBackup's own dumps and restores are not in it. */
export const externalClaims = new Set<string>();

/**
 * Cross-module claim of the per-instance backup-op slot, so a destructive
 * lane (decommission) and fleetBackup's own dump/restore can never
 * interleave: restore and the scheduled dump refuse while it is claimed,
 * and the claimer refuses while a dump or restore is in flight.
 */
export function claimFleetBackupBusy(botId: string): boolean {
  if (busy.has(botId) || containerManager.isShuttingDown()) return false;
  busy.add(botId);
  externalClaims.add(botId);
  return true;
}

export function releaseFleetBackupBusy(botId: string): void {
  busy.delete(botId);
  externalClaims.delete(botId);
}

export function isFleetBackupBusy(botId: string): boolean {
  return busy.has(botId);
}

/** Every pg_hba line the write fence writes ends with this; a lift removes each line that does. */
export const WRITE_FENCE_MARK = '# smdb-write-fence';

/** The count of pg_hba lines the write fence wrote, as the server reads its own pg_hba file. */
export const FENCE_HBA_COUNT_SQL = `SELECT count(*) FROM regexp_split_to_table(pg_read_file(current_setting('hba_file')), E'\\n') AS line WHERE line LIKE '%${WRITE_FENCE_MARK}'`;

/** Each fence line names its lane before the mark: `... reject # smdb-fence-owner=<lane>:<ms> # smdb-write-fence`. */
export const FENCE_OWNER_TAG = '# smdb-fence-owner=';

/** The owners the fence's pg_hba lines name, distinct and comma-joined; '-' stands for a line that names none. */
export const FENCE_HBA_OWNER_SQL = `SELECT coalesce(string_agg(DISTINCT coalesce(substring(line from 'smdb-fence-owner=([a-z]+:[0-9]+) '), '-'), ','), '') FROM regexp_split_to_table(pg_read_file(current_setting('hba_file')), E'\\n') AS line WHERE line LIKE '%${WRITE_FENCE_MARK}'`;

/** The read-only layer's owner lives in this file in PGDATA, written as root before the layer is set. */
export const FENCE_OWNER_FILE = 'smdb-fence-owner';

/** The owner file's content, '' when it is missing (the sidecar's superuser may read it). */
export const FENCE_OWNER_FILE_SQL = `coalesce(btrim(pg_read_file('${FENCE_OWNER_FILE}', true), E' \\n'), '')`;

/** The lanes that name themselves on a fence layer, as lane:<epoch ms>. */
export type FenceLane = 'restore' | 'reseed' | 'decommission' | 'migrate';
const OWNER_RE = /^(restore|reseed|decommission|migrate):(\d+)$/;

/** An owner read back from a layer; null when the text names no lane (a promote's layer, a hand fence, or several owners). */
export function parseFenceOwner(text: string | null | undefined): string | null {
  const t = String(text ?? '').trim();
  return OWNER_RE.test(t) ? t : null;
}

export function fenceOwnerLane(owner: string | null): FenceLane | null {
  const m = owner ? OWNER_RE.exec(owner) : null;
  return m ? m[1] as FenceLane : null;
}

const LANE_WORDS: Record<FenceLane, string> = {
  restore: 'a restore', reseed: 'a re-seed', decommission: 'a decommission', migrate: 'a migration',
};

/** The clause that ends every remedy whose commands run in the database container. */
export const NEEDS_RUNNING = 'these commands need the database container running, so start the database first when it is stopped';

/** How an operator lifts a write fence by hand, as a clause, true of either layer alone: from inside the container, over its socket. */
export const HAND_LIFT = `lift it by hand from inside the database container (the fence's pg_hba lines, while they stand, refuse every TCP login except a copy's replication; its read-only layer refuses writes until a session sets READ WRITE): open psql as dbm_admin over the local socket (docker exec -it <database container> psql -U dbm_admin -d postgres) and run SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE, ALTER SYSTEM RESET default_transaction_read_only and SELECT pg_reload_conf(); then, as root in the container (docker exec -u root <database container> sh), remove the lines ending in ${WRITE_FENCE_MARK} from /var/lib/postgresql/data/pg_hba.conf and the file /var/lib/postgresql/data/${FENCE_OWNER_FILE}, and run SELECT pg_reload_conf() in psql again; ${NEEDS_RUNNING}`;

/** The ways out of a fence a re-seed or a decommission left on: neither lane lifts it when it finishes, it deletes the database. */
export function destroyLaneWayOut(lane: 'reseed' | 'decommission'): string {
  const again = lane === 'reseed' ? 'rejoining as a copy again' : 'running the decommission again';
  return `${again} takes it over and deletes this database once its dump is taken; ${keepWayOut()}`;
}

/** The ways out that keep the database: the hand lift keeps its data; a restore also lifts the fence but replaces the data. */
export function keepWayOut(): string {
  return `to keep its data as it is, ${HAND_LIFT}; a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends, but replaces the data with the dump's`;
}

/** The owner as the operator reads it: the lane and when its run started; null names no lane of this manager. */
export function fenceOwnerText(owner: string | null): string {
  const m = owner ? OWNER_RE.exec(owner) : null;
  if (!m) return 'no lane of this manager (a promote by the bot, or a fence set by hand)';
  return `${LANE_WORDS[m[1] as FenceLane]} (started ${new Date(Number(m[2])).toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
}
