/**
 * Standby side of managed fleet database replication (PLAN_REPLICATION.md
 * Stage 2). Takes its source from the stored join code (the main's address,
 * certificate fingerprint and join login), seeds a volume with pg_basebackup as this machine's own login, hardens the
 * seeded PGDATA (own server cert for THIS machine's endpoint, verify-full primary_conninfo pointing at an in-volume copy
 * of the primary's cert), then injects and starts the standby service in the instance's compose project.
 *
 * The join login only mints this machine's own login. That login's password is kept encrypted in the instance record
 * (fleetLogin) and in the standby's postgresql.auto.conf; the replica record keeps endpoints, never credentials.
 */

import { startProcess, execFileGuarded } from '../docker/processStart';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../docker/containerManager';
import * as cutWork from './cutWork';
import * as dockerClient from '../docker/dockerClient';
import * as envManager from '../env/manager';
import * as fleetBackup from './fleetBackup';
import * as fleetBackupGuards from './fleetBackupGuards';
import * as dbLogin from './dbLogin';
import * as dbImage from './dbImage';
import * as dbPin from './dbImagePin';
import { stopBoth } from './stopTexts';
import { getBotDir, getDataPath } from '../git/repoManager';
import { getDeploymentMode } from '../casaos/detector';
import { generateCertPair, enableFleetReplication } from './fleetReplication';
import { keepFound, keptPair, newPair, PAIR_READ_SCRIPT, seedPair } from './serverCert';
import { COPY_LOGIN_RE, copyLogin, copySlot, GEN_READ_SQL, handoverNoAddress, JOIN_LOGIN, joinOwed, missingTable, parseGenRow, parsePushFacts, PUSH_FACTS_SQL, pushOpenOf, pushReceivedSql, RECEIVE_MARK_LINE_SQL, ucFirst } from './switchSql';
import { findAppCapabilities, CompanionDbSpec } from '../config/appCapabilities';
import { capabilityRefusal } from './appHookClient';
import { probeErrorTail, urlPassword, verifierAccepts } from '../config/secretText';
import { InstanceConfig, FleetBackupAlert, FleetDbHandover, FleetDbReplicaRecord, FleetJoinRecord, FleetReplicaSeedPhase, FleetReplicaSeedPurpose, FleetReplicaSeedRecord } from '../types';
import { decodeJoinCode, formatBackendUrlList, HOST_RE, JoinCode, lsnText, splitBackendUrls } from '../config/joinCode';
import { hasHostParam, readDatabaseUrl } from '../config/databaseUrl';
import { alertStep, dmOutcomeText, ownerMessageKey, stampOf, utcText } from './backupFiles';
import {
  AddressesOutcome, addressesText, clientReason, computeEnvList, copyLoginOf, deleteAddress, ensureClientImage, ensureCopyLogin, isLoginRefusal, rowFp, sameAddress, sendAddresses, inRecoveryText, machineNameOf,
  mainCertificate, mainProbe, MintAnswer, NO_OWN_LOGIN, ownProbeFailureText, PEER_RECOVERY_SQL, PrimaryLogin, probeFailureText, readCopyFacts, RECEIVING, registerOwnCopy, runPrimaryClient, seedDsnFor,
  storedJoin, currentMainCode, movedMain, writeEnvList, joinFleet,
} from './fleetJoin';
import { notifyOwner, withOutcome, type OwnerMessageOutcome } from './backupCheck';
import { feedStdin } from '../docker/childStdin';
import { keepOutput } from '../docker/childOutput';

/** A standby's slot is the one its machine's login owns on the main, named from the instance id. */
function slotNameFor(instance: InstanceConfig): string {
  return copySlot(instance.id);
}
const DEFAULT_HOST_PORT = 15432;
/** Past this the standby's clock runs behind the primary's so far that a time-based lag is not shown. */
const CLOCK_SKEW_BOUND_SECONDS = 5;
const PGDATA = '/var/lib/postgresql/data';
const DATA_ROOT = process.env.DATA_ROOT || '/DATA';
const SEED_TIMEOUT_MS = 30 * 60 * 1000;
/** Matches the slot reset below it: the same connection, so the same patience. */
const PROBE_TIMEOUT_MS = 60_000;
// Generous: volExec calls run under `docker run`, and slow disks are real.
const EXEC_TIMEOUT_MS = 120_000;
/** A docker read (inspect, ps): a hung CLI must not hold its caller; a timed-out read is unknown. */
const READ_TIMEOUT_MS = 30_000;

/**
 * The seed in flight lives on the instance record, never in memory: a manager
 * restart mid-seed must still show the operation (parked, see
 * parkInterruptedReplicaSeeds) instead of losing it while the seed container
 * keeps running.
 */
function seedRecord(botId: string): FleetReplicaSeedRecord | null {
  return containerManager.getBot(botId)?.fleetDbReplicaSeed ?? null;
}

/** `handover`: the main's hand-over record, saved in the same write. */
function saveSeed(botId: string, patch: Partial<FleetReplicaSeedRecord>, handover?: FleetDbHandover): void {
  const current = seedRecord(botId);
  if (!current) return;
  const held = heldSeeds.get(botId);
  const kept = held && held.startedAt === current.startedAt && !held.done ? held.patch : {};
  const seed = { ...current, ...kept, ...patch, updatedAt: Date.now() };
  if (handover) containerManager.updateInstanceFleetDbHandoverAndSeed(botId, handover, seed);
  else containerManager.updateInstanceFleetDbReplicaSeed(botId, seed);
  heldSeeds.delete(botId);
}

function clearSeed(botId: string): void {
  containerManager.updateInstanceFleetDbReplicaSeed(botId, null);
  heldSeeds.delete(botId);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A seed write the registry refused, by seed: a patch the record still lacks
 * (a commit mark, a park), or the clear of a finished seed. Read into every
 * view of the seed; the manager tries the write again every minute.
 */
type HeldSeed = { startedAt: number; patch: Partial<FleetReplicaSeedRecord>; done: boolean; writeError: string };
const heldSeeds = new Map<string, HeldSeed>();
/**
 * What a finished seed left for the operator to do, by seed: shown on the standby panel until dismissed or a new seed
 * starts. A finished automatic rebuild adds T-39, whose outcome is read from the stored T-38 case when there is one.
 */
const seedNotes = new Map<string, { startedAt: number; text: string; rebuilt?: { panel: string; outcome: string | null } }>();
/** The standby record a failed first provision built and could not clear, by seed: the manager tries the clear again every minute, and the seed's Dismiss clears it now. */
const heldReplicaClears = new Map<string, { startedAt: number; containerName: string; writeError: string }>();

function replicaClearHeld(botId: string, startedAt: number): boolean {
  return heldReplicaClears.get(botId)?.startedAt === startedAt;
}

/** Clears the held standby record while it is still the one that seed built; throws when the registry refuses. */
function clearHeldReplica(botId: string): void {
  const held = heldReplicaClears.get(botId);
  if (!held) return;
  const bot = containerManager.getBot(botId);
  const rec = bot?.fleetDbReplica;
  if (!bot || bot.fleetDbReplicaSeed?.startedAt !== held.startedAt || !seedBuiltRecord(rec, held) || rec?.containerName !== held.containerName) {
    heldReplicaClears.delete(botId);
    return;
  }
  try {
    containerManager.updateInstanceFleetDbReplica(botId, null);
  } catch (err) {
    held.writeError = errorText(err);
    throw err;
  }
  heldReplicaClears.delete(botId);
}

function holdSeed(botId: string, startedAt: number, patch: Partial<FleetReplicaSeedRecord>, err: unknown, done = false): void {
  const prior = heldSeeds.get(botId);
  const merged = prior && prior.startedAt === startedAt && !prior.done ? { ...prior.patch, ...patch } : patch;
  heldSeeds.set(botId, { startedAt, patch: merged, done, writeError: errorText(err) });
  console.warn(`[FleetReplica] ${botId}: the seed record could not be written (${errorText(err)}); ${done ? 'the seed finished, and the manager tries to clear its record again every minute' : 'the change is held in memory, and the manager tries the write again every minute'}`);
}

/** saveSeed for a mark that must not be lost: a refusal is held, never thrown. */
function saveSeedOrHold(botId: string, patch: Partial<FleetReplicaSeedRecord>): void {
  const current = seedRecord(botId);
  if (!current) return;
  try {
    saveSeed(botId, patch);
  } catch (err) {
    holdSeed(botId, current.startedAt, patch, err);
  }
}

/** A finished seed whose record clear the registry refused. */
export function seedDone(instance: InstanceConfig): boolean {
  const seed = instance.fleetDbReplicaSeed;
  const held = heldSeeds.get(instance.id);
  return !!seed && !!held && held.done && held.startedAt === seed.startedAt;
}

/** The seed as every lane must read it: a finished one whose clear was refused is no seed, and a refused park or mark is merged in. */
export function seedView(instance: InstanceConfig): FleetReplicaSeedRecord | null {
  const seed = instance.fleetDbReplicaSeed ?? null;
  if (!seed || seedDone(instance)) return null;
  const held = heldSeeds.get(instance.id);
  const clear = heldReplicaClears.get(instance.id);
  const cleared = !!clear && clear.startedAt === seed.startedAt;
  if ((!held || held.startedAt !== seed.startedAt) && !cleared) return seed;
  const view = held && held.startedAt === seed.startedAt ? { ...seed, ...held.patch } : { ...seed };
  if (held && held.startedAt === seed.startedAt && held.patch.parked) view.lastError = `${held.patch.lastError || 'the seed stopped'}; its record could not be written (${held.writeError})`;
  if (view.parked && clear && cleared) {
    view.lastError = `${view.lastError || 'the seed stopped'}; the standby record could not be cleared (${clear.writeError}), so the manager tries the clear again every minute, and Dismiss clears it now`;
  }
  return view;
}

/** Run every minute by the fleet backup scheduler: write again what a seed could not. */
export function retryHeldSeedRecords(): void {
  for (const [botId, held] of [...heldSeeds]) {
    const seed = seedRecord(botId);
    if (!seed || seed.startedAt !== held.startedAt) { heldSeeds.delete(botId); continue; }
    try {
      if (held.done) clearSeed(botId);
      else saveSeed(botId, {});
    } catch (err) {
      held.writeError = errorText(err);
    }
  }
  for (const botId of [...heldReplicaClears.keys()]) {
    try {
      clearHeldReplica(botId);
    } catch {
      // Still held, under the new error; the next tick tries again.
    }
  }
}

/** A seed a runner owns right now; a parked one blocks nothing. */
function seedRunning(botId: string): boolean {
  const bot = containerManager.getBot(botId);
  const seed = bot ? seedView(bot) : null;
  return seed !== null && seed.parked !== true;
}

/** The other bot of this manager whose copy is being made from this bot's main now; null when there is none. */
export function copyMadeFrom(instance: InstanceConfig): InstanceConfig | null {
  const main = instance.fleetDb?.replication;
  if (!main) return null;
  return containerManager.getAllBots().find(other => {
    const seed = other.id === instance.id ? null : seedView(other);
    return !!seed && !seed.parked && seed.primaryHost.toLowerCase() === main.publicHost.toLowerCase() && seed.primaryPort === main.hostPort;
  }) ?? null;
}

/** The standby record is the whole copy this seed built: refiled at 'starting', and nothing cleared it since. */
export function seedBuiltRecord(rec: FleetDbReplicaRecord | null | undefined, seed: Pick<FleetReplicaSeedRecord, 'startedAt'> | null | undefined): boolean {
  return !!rec && !!seed && rec.copyCleared !== true && typeof rec.seededBy === 'number' && rec.seededBy === seed.startedAt;
}

/** Why a Remove replica must not run now, from the live record; null when nothing is in flight. */
function removalHold(botId: string, containerName: string): string | null {
  const now = containerManager.getBot(botId);
  if (!now?.fleetDbReplica || now.fleetDbReplica.containerName !== containerName) {
    return 'The standby record changed while the removal was being checked; look again';
  }
  if (seedRunning(botId)) return 'A seed is running on this standby; wait for it to finish';
  const busyOp = containerManager.isBotBusy(botId);
  if (busyOp) return `Operation '${busyOp}' is running on this instance; wait for it to finish`;
  return null;
}

class SeedCancelled extends Error {}
/** The record the run was started for is gone or is a different standby now. */
class SeedSuperseded extends Error {}

function throwIfCancelled(botId: string): void {
  if (seedRecord(botId)?.cancelRequested === true) throw new SeedCancelled('cancelled by the operator');
}

function dockerRmForce(name: string): Promise<{ ok: boolean; stderr: string }> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['rm', '-f', name], { timeout: EXEC_TIMEOUT_MS }, (err, _stdout, stderr) => {
      resolve({ ok: !err, stderr: String(stderr || err || '') });
    });
  });
}

/** A removal docker refused only because the container is already gone (or going) counts as done. */
function rmSettled(result: { ok: boolean; stderr: string }): boolean {
  return result.ok || /no such container|already in progress/i.test(result.stderr);
}

/** true, false, or null when docker could not say; a destructive step must refuse on null. */
function containerRunning(name: string): Promise<boolean | null> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['inspect', '--format', '{{.State.Running}}', name], { timeout: EXEC_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout).trim() === 'true');
      resolve(/no such object|no such container/i.test(String(stderr || err)) ? false : null);
    });
  });
}

/** Why the standby is not up, for a park reason: docker's own "not running", or what stopped the read. */
export function standbyDownText(status: Pick<FleetReplicaStatus, 'live' | 'probeError'>): string {
  return status.live ? 'the standby container is not running' : `the standby could not be probed (${status.probeError || 'no output'})`;
}

function seedContainerName(instance: InstanceConfig): string {
  return `${instance.sanitizedName}-fleet-replica-seed`;
}

function slotResetContainerName(instance: InstanceConfig): string {
  return `${seedContainerName(instance)}-slot`;
}

function primaryProbeContainerName(instance: InstanceConfig): string {
  return `${seedContainerName(instance)}-probe`;
}

function seedHelperNames(instance: InstanceConfig): string[] {
  return [seedContainerName(instance), slotResetContainerName(instance), `${slotResetContainerName(instance)}-drop`, primaryProbeContainerName(instance)];
}

/** One spelling of each purpose for the manager's own text. */
export function seedPurposeLabel(purpose: FleetReplicaSeedPurpose, auto = false, cause?: FleetReplicaSeedRecord['rebuildCause']): string {
  if (purpose === 'reseed-standby' && auto) return `Rebuilding the copy${cause ? ` (${rebuildCauseText(cause)})` : ''}`;
  if (purpose === 'reseed-standby') return 'Re-seeding the standby';
  if (purpose === 'reseed-stale-primary') return 'Re-seeding this database as a standby';
  return 'Provisioning the standby';
}

/** Why an automatic rebuild started, as the panel and the log name it. */
export function rebuildCauseText(cause: NonNullable<FleetReplicaSeedRecord['rebuildCause']>): string {
  return cause === 'cleared' ? 'it had been emptied by a Re-seed or rebuild that stopped' : 'the main no longer kept its place';
}

/** Record that this standby's copy is gone (or back), for readers that outlive the seed record. */
function setCopyCleared(botId: string, cleared: boolean): void {
  const rec = containerManager.getBot(botId)?.fleetDbReplica;
  if (!rec || rec.copyCleared === cleared) return;
  const { copyCleared: _drop, ...rest } = rec;
  containerManager.updateInstanceFleetDbReplica(botId, cleared ? { ...rest, copyCleared: true } : rest);
}

/** Turns automatic rebuilding off for this copy until the operator's next Re-seed; throws when the registry refuses. */
function holdAutoRebuild(botId: string): void {
  const rec = containerManager.getBot(botId)?.fleetDbReplica;
  if (!rec || rec.autoRebuildHeldAt) return;
  containerManager.updateInstanceFleetDbReplica(botId, { ...rec, autoRebuildHeldAt: new Date().toISOString() });
}

function clearAutoRebuildHold(botId: string): void {
  const rec = containerManager.getBot(botId)?.fleetDbReplica;
  if (!rec?.autoRebuildHeldAt && !rec?.rebuildDumps) return;
  const { autoRebuildHeldAt: _gone, rebuildDumps: _dumps, ...rest } = rec;
  containerManager.updateInstanceFleetDbReplica(botId, rest);
}

/** The seed's safety dump; an automatic run's dump time goes on the standby record in the same write, for the three-in-24-hours hold. */
function saveSafetyDump(botId: string, file: string, auto: boolean): void {
  const current = seedRecord(botId);
  const rec = containerManager.getBot(botId)?.fleetDbReplica;
  if (!auto || !current || !rec) return saveSeedOrHold(botId, { safetyDump: file });
  const held = heldSeeds.get(botId);
  const kept = held && held.startedAt === current.startedAt && !held.done ? held.patch : {};
  try {
    containerManager.updateInstanceFleetDbReplicaAndSeed(botId, { ...rec, rebuildDumps: [...(rec.rebuildDumps ?? []), Date.now()].slice(-3) }, { ...current, ...kept, safetyDump: file, updatedAt: Date.now() });
    heldSeeds.delete(botId);
  } catch (err) {
    saveSeedOrHold(botId, { safetyDump: file });
    throw new Error(`the time of the safety dump could not be recorded (${errorText(err)}), so nothing was deleted; the dump is kept as ${file}`);
  }
}

/** Record a run that ended while a cancel stood, wherever it ended. */
function settleCancelledSeed(botId: string, purpose: FleetReplicaSeedPurpose, committed: boolean, auto = false): void {
  if (auto) holdAutoRebuild(botId);
  // Before the first irreversible step the cancel restores what was there,
  // so the record goes; after it the operator must be told what is gone.
  const stranded = committed && purpose !== 'provision';
  const what = !stranded
    ? 'cancelled by the operator'
    : purpose === 'reseed-standby'
      ? 'cancelled after the old copy was cleared, so this standby holds no usable copy until it is re-seeded or removed'
      : 'cancelled after the stale database was retired, so this instance has no copy of its database (its pre-reseed dump is in the backups list if it succeeded)';
  if (!stranded) {
    clearSeed(botId);
    return;
  }
  saveSeed(botId, { parked: true, cancelRequested: false, cancelled: true, lastError: what });
}

// 'absent' only when docker itself says "no such volume": any other failure
// (daemon down, spawn EAGAIN) is 'unknown', which the caller must refuse on -
// inferring absence from an arbitrary error skips a dump gate over real data.
export function dockerVolumeState(name: string): Promise<'exists' | 'absent' | 'unknown'> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['volume', 'inspect', name], { timeout: READ_TIMEOUT_MS }, (err, _stdout, stderr) => {
      if (!err) return resolve('exists');
      resolve(String(stderr || '').toLowerCase().includes('no such volume') ? 'absent' : 'unknown');
    });
  });
}

/**
 * Why an existing volume must not be dumped as this record's database: a
 * retire that began earlier may have removed the original, and a volume made
 * after that (a compose up minting it again) is not the database the earlier
 * attempt dumped. Null when the volume predates the retire, or none began.
 */
function remintedVolumeRefusal(fleetDb: NonNullable<InstanceConfig['fleetDb']>): Promise<string | null> {
  if (!fleetDb.retiringAt) return Promise.resolve(null);
  const began = Date.parse(fleetDb.retiringAt);
  return new Promise(resolve => {
    execFileGuarded('docker', ['volume', 'inspect', '--format', '{{.CreatedAt}}', fleetDb.volume], { timeout: READ_TIMEOUT_MS }, (err, stdout) => {
      const created = err ? NaN : Date.parse(String(stdout).trim());
      if (Number.isNaN(created) || Number.isNaN(began)) {
        return resolve(`a removal of this database began at ${fleetDb.retiringAt}, and docker did not say when the volume ${fleetDb.volume} was created, so it cannot be told apart from one made after the removal; try again`);
      }
      resolve(created > began
        ? `the volume ${fleetDb.volume} was created after a removal of this database began at ${fleetDb.retiringAt}, so it is not the database that removal was meant for. Check what the volume holds, and remove it by hand if it holds nothing to keep`
        : null);
    });
  });
}

async function volExec(volume: string, script: string, stdin?: string, extraMounts: string[] = []): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  // Named for the same reason the seed is: killing the CLI leaves the
  // container running daemon-side, still writing inside the volume the next
  // seed is about to copy into.
  const helper = `${volume}-helper`;
  await dockerRmForce(helper);
  const args = ['run', '--rm', '--name', helper, ...(stdin !== undefined ? ['-i'] : []),
    '-v', `${volume}:${PGDATA}`, ...extraMounts.flatMap(m => ['-v', m]),
    '--entrypoint', 'sh', 'postgres:16-alpine', '-c', script];
  return new Promise(resolve => {
    const started = startProcess('docker', args);
    if (!started.child) return resolve({ ok: false, stdout: '', stderr: 'docker run failed' });
    const child = started.child;
    const out = keepOutput(child);
    const timer = setTimeout(() => { void dockerRmForce(helper).then(() => child.kill('SIGKILL')); }, EXEC_TIMEOUT_MS);
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, stdout: out.stdout, stderr: out.stderr || 'docker run failed' }); });
    child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, ...out }); });
    if (stdin !== undefined) feedStdin(child.stdin, stdin);
  });
}

function replicaExec(containerName: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['exec', containerName, ...args], { timeout: EXEC_TIMEOUT_MS }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr || err || '') });
    });
  });
}

/** replicaExec of psql as dbm_admin on the postgres database. */
function managerReplicaExec(containerName: string, sql: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return replicaExec(containerName, dbLogin.clusterPsql(containerName, sql).args.slice(2));
}

/**
 * Keeps the server certificate pair a database here serves before a lane clears or removes that database: from its
 * running container, else from its volume when no usable pair is kept. A pair that cannot be read stops nothing. `host`
 * is the address it serves at; a copy without one has no pair to keep.
 */
async function keepServedPair(botId: string, host: string | undefined, from: { container?: string; volume?: string }, mainFp?: string): Promise<void> {
  if (!host) return;
  if (from.container) {
    const read = await replicaExec(from.container, ['sh', '-c', PAIR_READ_SCRIPT]);
    if (read.ok && keepFound(botId, read.stdout, host, mainFp)) return;
  }
  if (!from.volume || keptPair(botId, host).pair) return;
  if (await dockerVolumeState(from.volume) !== 'exists') return;
  const read = await volExec(from.volume, PAIR_READ_SCRIPT);
  if (read.ok) keepFound(botId, read.stdout, host, mainFp);
}

type ParsedDsn = PrimaryLogin;

function certFilePath(botId: string): string {
  return path.join(getBotDir(botId), 'fleet-replica', 'primary-ca.crt');
}

/** The same file as certFilePath, spelled for the daemon that mounts it. */
function hostCertPathFor(botId: string): string {
  return `${containerManager.hostBotDirFor(botId)}/fleet-replica/primary-ca.crt`;
}

export interface FleetReplicaStatus {
  present: boolean;
  provisioning?: { startedAt: number; phase: FleetReplicaSeedPhase; purpose: FleetReplicaSeedPurpose; auto: boolean; cause?: FleetReplicaSeedRecord['rebuildCause']; forSeconds: number; cancelable: boolean; cancelRequested: boolean; committed: boolean; safetyDump?: string };
  /** A seed no runner owns any more (it failed, or a manager restart interrupted it): Retry or Dismiss. */
  parkedSeed?: { startedAt: number; purpose: FleetReplicaSeedPurpose; auto: boolean; cause?: FleetReplicaSeedRecord['rebuildCause']; phase: FleetReplicaSeedPhase; lastError: string; at: number; committed: boolean; cancelled: boolean; copyWhole: boolean; safetyDump?: string; pinsUnretired?: string[] };
  /** A retire of the database env pins left them in a compose it could not edit, and a compose still sets one the store does not hold. */
  pinsWarning?: string;
  /** What a finished seed left undone (its record clear, or the Apply mark), and the seed it belongs to, for Dismiss. */
  seedNote?: string;
  seedNoteStartedAt?: number;
  /** The seed note carries the outcome of the stored rebuild message, so the window does not show it twice. */
  rebuiltShown?: boolean;
  lastError?: string;
  /** The standby could not be read (live stays absent): the last line docker or psql gave. */
  probeError?: string;
  record?: Pick<FleetDbReplicaRecord, 'containerName' | 'publicHost' | 'hostPort' | 'primaryHost' | 'primaryPort'>;
  live?: {
    running: boolean;
    inRecovery: boolean | null;
    receiverStatus: string | null;
    /** Everything received has been replayed. On an idle primary the
     * time-based lag below inflates; this is the honest signal. */
    caughtUp: boolean | null;
    /** now() minus the primary's last commit time: two clocks, so never negative, and null when they disagree past the bound. */
    replayLagSeconds: number | null;
    /** How far the standby's clock runs behind the primary's, when that is past the bound. */
    clockSkewSeconds?: number;
  };
}

export async function getFleetReplicaStatus(instance: InstanceConfig): Promise<FleetReplicaStatus> {
  const seed = seedView(instance);
  const status: FleetReplicaStatus = {
    present: !!instance.fleetDbReplica || (!!seed && !seed.parked),
    lastError: seed?.parked ? seed.lastError : undefined,
  };
  const held = heldSeeds.get(instance.id);
  const note = seedNotes.get(instance.id);
  if (seedDone(instance) && held) {
    status.seedNote = `The standby was provisioned; its seed record could not be cleared (${held.writeError}). The manager tries the clear again every minute, and Dismiss clears it now`;
    status.seedNoteStartedAt = held.startedAt;
  } else if (note && !seed) {
    const stored = instance.fleetCopyAlerts?.rebuilt;
    const carries = !!note.rebuilt && !!stored && stored.since === note.startedAt;
    const outcome = note.rebuilt && (carries && stored ? dmOutcomeText(stored) : note.rebuilt.outcome);
    const rebuilt = note.rebuilt ? `${note.rebuilt.panel}${outcome ? ` ${outcome}` : ''}` : '';
    status.seedNote = [rebuilt, note.text].filter(Boolean).join(' ');
    status.seedNoteStartedAt = note.startedAt;
    if (carries) status.rebuiltShown = true;
  }
  if (seed && !seed.parked) {
    status.provisioning = {
      startedAt: seed.startedAt,
      phase: seed.phase,
      purpose: seed.purpose,
      auto: seed.auto === true,
      ...(seed.rebuildCause ? { cause: seed.rebuildCause } : {}),
      forSeconds: Math.round((Date.now() - seed.startedAt) / 1000),
      cancelable: seed.phase === 'preparing' || seed.phase === 'seeding',
      cancelRequested: seed.cancelRequested === true,
      committed: seed.committed === true,
      ...(seed.safetyDump ? { safetyDump: seed.safetyDump } : {}),
    };
  } else if (seed) {
    status.parkedSeed = {
      startedAt: seed.startedAt,
      purpose: seed.purpose,
      auto: seed.auto === true,
      ...(seed.rebuildCause ? { cause: seed.rebuildCause } : {}),
      phase: seed.phase,
      lastError: seed.lastError || 'stopped',
      at: seed.updatedAt,
      committed: seed.committed === true,
      cancelled: seed.cancelled === true,
      // A seed that stopped after its refile left the copy whole; at most its service is down.
      copyWhole: seedBuiltRecord(instance.fleetDbReplica, seed),
      ...(seed.safetyDump ? { safetyDump: seed.safetyDump } : {}),
      ...(seed.pinsUnretired?.length ? { pinsUnretired: seed.pinsUnretired } : {}),
    };
  }
  const pinsWarning = livePinsWarning(instance);
  if (pinsWarning) status.pinsWarning = pinsWarning;
  const rec = instance.fleetDbReplica;
  if (!rec) return status;
  status.record = {
    containerName: rec.containerName,
    publicHost: rec.publicHost,
    hostPort: rec.hostPort,
    primaryHost: rec.primaryHost,
    primaryPort: rec.primaryPort,
  };
  // Identity from the STAMP, like every sibling; a record stamped before the
  // identity fields cannot be probed and says so instead of guessing a role.
  // status.live stays ABSENT (unknown), never a fabricated running:false -
  // consumers would read that as "container down", which is a different claim.
  if (!rec.user || !rec.db) {
    status.lastError = status.lastError || 'standby record predates identity stamping; retire and re-provision the standby';
    return status;
  }
  const probe = await managerReplicaExec(rec.containerName,
    `SELECT pg_is_in_recovery(),
            (SELECT status FROM pg_stat_wal_receiver LIMIT 1),
            (pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn()),
            COALESCE(EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp())::text, '');`);
  if (probe.ok) {
    const [inRec, recv, caught, lag] = probe.stdout.trim().split('|');
    const rawLag = lag ? Number(lag) : null;
    const skewed = rawLag !== null && rawLag < -CLOCK_SKEW_BOUND_SECONDS;
    status.live = {
      running: true,
      inRecovery: inRec === 't',
      receiverStatus: recv || null,
      caughtUp: caught === '' ? null : caught === 't',
      replayLagSeconds: rawLag === null || !Number.isFinite(rawLag) || skewed ? null : Math.max(0, rawLag),
      ...(skewed ? { clockSkewSeconds: Math.round(-rawLag) } : {}),
    };
  } else {
    const running = await containerRunning(rec.containerName);
    if (running === false) {
      status.live = { running: false, inRecovery: null, receiverStatus: null, caughtUp: null, replayLagSeconds: null };
    } else {
      status.probeError = probeErrorTail(probe.stderr);
    }
  }
  return status;
}

interface ValidatedIntake {
  join: JoinCode;
  host?: string;
  port?: number;
  /** This machine's own login, set by the caller that ran ensureCopyLogin, with what its mint answered. */
  login?: PrimaryLogin;
  minted?: MintAnswer;
}

/** A port collision cannot be ruled out while the registry, the only list of ports in use here, cannot be read. */
function portUnconfirmed(port: number): string | null {
  const fault = containerManager.registryFault();
  return fault ? `Host port ${port} cannot be confirmed free, so nothing was changed: ${fault}` : null;
}

/** Shape checks shared by every intake path: the join code's main, and this machine's optional address. */
function validateIntake(
  join: JoinCode,
  publicHost: string | undefined,
  hostPort: number | undefined,
): { ok: true; intake: ValidatedIntake } | { ok: false; error: string } {
  const host = (publicHost ?? '').trim();
  if (!host) return { ok: true, intake: { join } };
  if (!HOST_RE.test(host)) {
    return { ok: false, error: 'Public host must be a bare hostname or IPv4 address' };
  }
  const port = hostPort ?? DEFAULT_HOST_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'Invalid port' };
  return { ok: true, intake: { join, host, port } };
}

/** The stored join, decoded, or the refusal for its absence. */
function joinedSource(instance: InstanceConfig): { ok: true; join: JoinCode } | { ok: false; error: string } {
  if (!instance.fleetJoin || (instance.fleetJoin.pending && !instance.fleetJoin.code)) return { ok: false, error: 'This instance has not joined a main yet: paste the main\'s join code first.' };
  const join = storedJoin(instance);
  if (!join) return { ok: false, error: 'The stored join code no longer decrypts (the manager encryption key changed or was lost); paste the join code again.' };
  const moved = movedMain(instance.fleetJoin);
  if (moved) return { ok: false, error: `The main was last read at ${moved.machine} (${moved.host}:${moved.port}), not at ${join.host}:${join.port}, which the join code here names, so nothing was changed. Join with the current main's join code first; when ${join.host}:${join.port} is the main again, Join with its join code records that.` };
  return { ok: true, join };
}

function replicaRecordFor(instance: InstanceConfig, intake: ValidatedIntake): FleetDbReplicaRecord {
  // Identity stamped from the capability record at provisioning time (the
  // standby is a byte copy of that app's database); the seed's user is this
  // machine's own login, not the app identity.
  const spec = findAppCapabilities(instance.sourceUrl)?.companionDb;
  const containerName = `${instance.sanitizedName}-fleet-postgres-replica`;
  const plain = `${instance.sanitizedName}-fleet-postgres-replica-data`;
  // The volume the last Remove replica left is reused while it exists and is not kept data; the provision asks before clearing it.
  const leftVolumes = containerManager.replicaVolumesLeft(instance);
  const last = leftVolumes[leftVolumes.length - 1]?.volume;
  // A main that was a taken-over copy holds its database in the copy's volume, which the retire removes.
  const own = instance.fleetDb?.volume;
  const reuse = last && last !== own && dockerClient.volumeState(last) === 'exists' && !containerManager.keptVolumeReason(last) ? last : null;
  return {
    containerName,
    volume: reuse ?? (plain === own || containerManager.keptVolumeReason(plain) ? `${plain}-${stampOf(Date.now())}` : plain),
    slot: slotNameFor(instance),
    primaryHost: intake.join.host,
    primaryPort: intake.join.port,
    ...(intake.host && intake.port ? { publicHost: intake.host, hostPort: intake.port } : {}),
    certHost: intake.host || containerName,
    ...(spec ? { user: spec.user, db: spec.database } : {}),
  };
}

/** What one seed run carries between its steps: the service it took out, the notes it leaves. */
interface SeedRunContext {
  serviceOut: boolean;
  notes: string[];
  safetyDump?: string;
  /** A stale-primary re-seed: the join code the rebuilt copy joins once it runs, and the restore notice its retire removed. */
  joinText?: string;
  noticeFile?: string;
  /** This machine's login to the source, once the source answered it. */
  login?: PrimaryLogin;
}

interface StartOptions {
  preflight?: (ctx: SeedRunContext) => Promise<void>;
  onSettled?: () => void;
  confirmVolume?: string;
  auto?: boolean;
  cause?: FleetReplicaSeedRecord['rebuildCause'];
  joinText?: string;
}

/**
 * Hand the seed to the op lock and return; callers poll status. `preflight`
 * runs inside the lock before the seed, which is what lets a re-seed retire
 * the stale primary without racing a start or a rebuild.
 */
function startProvisioning(
  instance: InstanceConfig,
  record: FleetDbReplicaRecord,
  intake: ValidatedIntake,
  purpose: FleetReplicaSeedPurpose,
  opts: StartOptions = {},
): { success: boolean; error?: string } {
  const { preflight, onSettled, confirmVolume } = opts;
  const auto = opts.auto === true;
  // The busy check, the record write and the lock claim share one synchronous
  // segment: a second entrant that wrote the record and only then lost the
  // lock would park the record the winner is running under.
  const busyOp = containerManager.isBotBusy(instance.id);
  if (busyOp) return { success: false, error: `Operation '${busyOp}' is running on this instance; wait for it to finish` };
  const now = Date.now();
  // committed describes the VOLUME, not this run: a re-seed starting over a
  // stopped one whose wipe already ran inherits it, so the cancel warning does
  // not lapse while the copy is still gone. A stopped run that refiled the
  // standby whole leaves nothing gone, so it passes nothing on.
  const prior = seedRecord(instance.id);
  const priorRecord = containerManager.getBot(instance.id)?.fleetDbReplica;
  const inherited = priorRecord?.copyCleared === true
    || (prior?.committed === true && !seedBuiltRecord(priorRecord, prior));
  try {
    containerManager.updateInstanceFleetDbReplicaSeed(instance.id, {
      purpose,
      phase: 'preparing',
      startedAt: now,
      updatedAt: now,
      ...(inherited ? { committed: true } : {}),
      ...(auto ? { auto: true, ...(opts.cause ? { rebuildCause: opts.cause } : {}) } : {}),
      ...(record.publicHost && record.hostPort ? { publicHost: record.publicHost, hostPort: record.hostPort } : {}),
      primaryHost: record.primaryHost,
      primaryPort: record.primaryPort,
      ...(purpose === 'reseed-stale-primary' ? { primaryFp: intake.join.fp } : {}),
      slot: record.slot,
    });
  } catch (err) {
    return { success: false, error: `The seed did not start: its record could not be saved (${errorText(err)}); nothing was cleared or stopped` };
  }
  cutWork.begun(CUT_SEEDS, instance.id);
  heldSeeds.delete(instance.id);
  heldReplicaClears.delete(instance.id);
  seedNotes.delete(instance.id);
  const ownsRecord = (): boolean => seedRecord(instance.id)?.startedAt === now;
  const ctx: SeedRunContext = { serviceOut: false, notes: [], ...(opts.joinText ? { joinText: opts.joinText } : {}) };
  void containerManager.withExternalBotOp(instance.id, 'replica-seed', async () => {
    try {
      throwIfCancelled(instance.id);
      // Ahead of the preflight, which is where every lane destroys: a refusal
      // here has changed nothing and stays retryable.
      const { certPem, login } = await assertSeedableSource(instance, intake, auto);
      ctx.login = login;
      // The probe can take a minute, and the preflight past it destroys; a cancel
      // filed while it ran is honoured here, with everything still in place.
      throwIfCancelled(instance.id);
      assertVolumeOwnedHere(instance.id, record.volume);
      if (preflight) await preflight(ctx);
      try {
        await runProvisioning(instance, record, login, certPem, purpose, confirmVolume, ctx, intake.join.fp);
      } catch (err) {
        // A record still naming this slot means the standby's own copy survived
        // and may yet stream on it; anything else leaves it retaining WAL for a
        // copy that does not exist.
        if (containerManager.getBot(instance.id)?.fleetDbReplica?.slot !== record.slot || replicaClearHeld(instance.id, now)) {
          await dropInactiveSlot(instance, login, hostCertPathFor(instance.id), record.slot);
        }
        throw err;
      }
    } catch (err) {
      // A re-seed that took the copy's service out and stopped before the wipe left the copy whole: it runs again.
      if (ctx.serviceOut && seedRecord(instance.id)?.committed !== true && containerManager.getBot(instance.id)?.fleetDbReplica) {
        const back = await containerManager.applyFleetDbReplicaService(instance.id)
          .catch((e: unknown) => ({ success: false, error: errorText(e) }));
        if (!back.success && err instanceof Error && !(err instanceof SeedCancelled)) {
          err.message += `; starting the copy again also failed (${back.error}), so press ${joinOwed(containerManager.getBot(instance.id) ?? instance) ? "Join with the current main's join code on the Database screen, which starts it" : 'Build on the bot screen, then Apply (or Start if the instance is stopped)'}`;
        }
      }
      throw err;
    }
  }).then(async () => {
    if (!ownsRecord()) return;
    const { texts, stored } = endBuiltSeed(instance.id, now, () => {
      try {
        clearSeed(instance.id);
      } catch (err) {
        holdSeed(instance.id, now, {}, err, true);
      }
    }, { safetyDump: ctx.safetyDump, sendsNow: true });
    let rebuilt: { panel: string; outcome: string | null } | undefined;
    if (texts) {
      const result = stored
        ? await sendRebuiltAlert(instance.id, Date.now())
        : withOutcome({ kind: 'rebuilt', text: texts.message, since: now, dm: 'pending' }, await deliverRebuilt(instance.id, texts.message, now), Date.now());
      rebuilt = { panel: texts.panel, outcome: result ? dmOutcomeText(result) : null };
    }
    if (ctx.notes.length > 0 || rebuilt) seedNotes.set(instance.id, { startedAt: now, text: ctx.notes.join(' '), ...(rebuilt ? { rebuilt } : {}) });
  }, err => {
    if (!ownsRecord()) return;
    const message = String(err instanceof Error ? err.message : err);
    try {
      // Nothing of this instance's is left to retry or dismiss.
      if (err instanceof SeedSuperseded) {
        clearSeed(instance.id);
        return;
      }
      const viewed = containerManager.getBot(instance.id);
      const seed = viewed ? seedView(viewed) : null;
      if (err instanceof SeedCancelled || seed?.cancelRequested === true) {
        settleCancelledSeed(instance.id, purpose, seed?.committed === true, auto);
        return;
      }
      saveSeed(instance.id, { parked: true, lastError: message });
    } catch (writeErr) {
      holdSeed(instance.id, now, { parked: true, lastError: err instanceof SeedSuperseded ? `${message}; nothing is left to retry, so Dismiss this` : message }, writeErr);
    }
    if (purpose === 'reseed-stale-primary') recordRejoinStopped(instance.id, { ...record, primaryFp: intake.join.fp }, message, !(err instanceof RejoinRefused) || err.again);
  }).finally(() => {
    onSettled?.();
    containerManager.broadcastBotUpdated(instance.id);
  });
  return { success: true };
}

/** T-38 (the owner's message through notify-owner) and T-39 (the panel line) of a finished automatic rebuild. */
function rebuiltTexts(botId: string, safetyDump: string | undefined, cause: FleetReplicaSeedRecord['rebuildCause']): { message: string; panel: string } {
  const bot = containerManager.getBot(botId);
  const at = utcText(bot?.fleetDbReplica?.seededAt ?? Date.now());
  const kept = safetyDump ? ` A backup of the old copy is kept on that machine as ${safetyDump}.` : '';
  const why = cause === 'cleared' ? ': the copy had been emptied by a Re-seed or rebuild that stopped' : cause === 'slot' ? ': the main had stopped keeping the changes it was missing' : '';
  return {
    message: `The live database copy on ${bot ? machineNameOf(bot) : 'this machine'} was rebuilt from the main on ${at}${why}.${kept}`,
    panel: `The copy was rebuilt from the main on ${at}${cause ? `: ${rebuildCauseText(cause)}` : ''}.${safetyDump ? ` A dump of the old copy is kept with the backups (${safetyDump}).` : ''}`,
  };
}

/** T-38 as a stored case keyed by the run that rebuilt the copy; a newer run replaces it, the same run leaves it. False when the registry refused it. */
function storeRebuiltCase(botId: string, startedAt: number, text: string, sendsNow: boolean): boolean {
  if (containerManager.getBot(botId)?.fleetCopyAlerts?.rebuilt?.since === startedAt) return true;
  try {
    containerManager.updateInstanceFleetCopyAlert(botId, 'rebuilt', { kind: 'rebuilt', text, since: startedAt, dm: 'pending' });
    return true;
  } catch (err) {
    console.error(`[FleetCopy] ${botId}: the message about the rebuild could not be recorded, so it is ${sendsNow ? 'sent once now and not tried again' : 'not sent'} (${errorText(err)})`);
    return false;
  }
}

/**
 * The run's settle and the boot settle end a seed here once its built copy's service started: an automatic run's T-38
 * case is stored before `clear` removes the seed record, so a restart between the two still sends it. `clear` may throw.
 */
function endBuiltSeed(botId: string, startedAt: number, clear: () => void, opts: { safetyDump?: string; sendsNow?: boolean } = {}): { texts: { message: string; panel: string } | null; stored: boolean } {
  const bot = containerManager.getBot(botId);
  const seed = bot ? seedView(bot) : null;
  const texts = seed && seed.startedAt === startedAt && seed.auto === true
    ? rebuiltTexts(botId, opts.safetyDump ?? seed.safetyDump, seed.rebuildCause)
    : null;
  const stored = texts ? storeRebuiltCase(botId, startedAt, texts.message, opts.sendsNow === true) : false;
  clear();
  return { texts, stored };
}

/** One send of T-38 for the rebuild that started at `since`; a bot that is not running is not called. */
async function deliverRebuilt(botId: string, text: string, since: number): Promise<OwnerMessageOutcome> {
  const bot = containerManager.getBot(botId);
  const result: OwnerMessageOutcome = !bot || bot.status !== 'running'
    ? { dm: 'failed', dmError: 'the bot on this machine is not running' }
    : await notifyOwner(bot, text, ownerMessageKey(botId, 'copy-rebuilt', since));
  console.log(`[FleetCopy] Message to the owner of ${bot?.displayName ?? botId} about the rebuild: ${result.dm}${result.dmError ? ` (${result.dmError})` : ''}`);
  return result;
}

const sendingRebuilt = new Set<string>();

/**
 * Sends the stored T-38 when it is due: not sent yet (also after a restart), or an hour after a failed send. The run
 * that rebuilt the copy calls it at once and the watcher at every check. Answers the case as it stands after the step.
 */
export async function sendRebuiltAlert(botId: string, now = Date.now()): Promise<FleetBackupAlert | null> {
  const prev = containerManager.getBot(botId)?.fleetCopyAlerts?.rebuilt;
  if (!prev || sendingRebuilt.has(botId)) return prev ?? null;
  const { send } = alertStep(prev, true, 'rebuilt', prev.text, now);
  if (!send) return prev;
  sendingRebuilt.add(botId);
  try {
    const done = withOutcome(prev, await deliverRebuilt(botId, prev.text, prev.since), now);
    const live = containerManager.getBot(botId);
    if (!live || live.fleetDb || live.fleetCopyAlerts?.rebuilt?.since !== prev.since) return done;
    try {
      containerManager.updateInstanceFleetCopyAlert(botId, 'rebuilt', done);
    } catch (err) {
      console.error(`[FleetCopy] ${botId}: the outcome of the message about the rebuild could not be saved, so a manager restart may send it again (${errorText(err)})`);
    }
    return done;
  } finally {
    sendingRebuilt.delete(botId);
  }
}

/**
 * Kick off provisioning (async; poll status). Refuses when a record already
 * exists (remove first) or when the host port collides with any other managed
 * database on this manager, and asks before clearing a replica volume that
 * already exists.
 */
export function provisionFleetReplica(
  instance: InstanceConfig,
  publicHost: string | undefined,
  hostPort?: number,
  confirm?: boolean,
  opts: { confirmVolume?: string } = {},
): { success: boolean; error?: string; started?: boolean; needsConfirm?: boolean; confirmVolume?: string } {
  if (instance.fleetDbReplica) return { success: false, error: 'A replica already exists on this instance - remove it first' };
  if (seedRunning(instance.id)) return { success: false, error: 'Provisioning is already running' };
  const busyOp = containerManager.isBotBusy(instance.id);
  if (busyOp) return { success: false, error: `Operation '${busyOp}' is running on this instance; wait for it to finish` };
  const kept = containerManager.keptOpRefusal(instance.id, 'db');
  if (kept) return kept;
  // Null record routes through refusal, never a silent degrade: the standby
  // record's identity is stamped from the capability record, so without one
  // the minted record could never be probed or adopted.
  if (!findAppCapabilities(instance.sourceUrl)?.companionDb) {
    return { success: false, error: 'This app declares no managed database companion' };
  }
  // An instance with its own managed database is the primary side; a standby
  // lives beside a node that uses another node's database.
  if (instance.fleetDb) return { success: false, error: 'This instance hosts the fleet database itself, so its replication is managed from its Database screen' };
  if (!containerManager.deployedComposeExists(instance.id)) {
    return { success: false, error: 'Install/build the instance first - the standby joins its compose project' };
  }
  const source = joinedSource(instance);
  if (!source.ok) return { success: false, error: source.error };

  const validated = validateIntake(source.join, publicHost, hostPort);
  if (!validated.ok) return { success: false, error: validated.error };
  const { join: main, port } = validated.intake;
  if (port !== undefined) {
    const registryUnread = portUnconfirmed(port);
    if (registryUnread) return { success: false, error: registryUnread };
    const collision = containerManager.getAllBots().find(other =>
      other.fleetDb?.replication?.hostPort === port
      || (other.id !== instance.id && other.fleetDbReplica?.hostPort === port));
    if (collision) {
      return { success: false, error: `Host port ${port} is already used by "${collision.displayName}" - pick another` };
    }
  }
  // R2, downgraded to a warning by 20.19 F7: the main being a database THIS
  // manager provisioned means the primary lives here, which is a weaker
  // standby but a shape 20.9 lists, so the operator owns the trade.
  const samehost = containerManager.getAllBots().find(other => {
    const repl = other.fleetDb?.replication;
    return repl && repl.publicHost.toLowerCase() === main.host.toLowerCase() && repl.hostPort === main.port;
  });
  if (samehost && !confirm) {
    return { success: false, needsConfirm: true, error: `That primary ("${samehost.displayName}") lives on THIS machine, so a standby here survives that database's container dying but not this machine dying. That shape is allowed. Check the standby reports streaming once it finishes: a container that shares a docker network with the primary's sidecar cannot always reach its published port, and the copy can seed over a path the running standby does not have` };
  }

  const record = replicaRecordFor(instance, validated.intake);
  const confirmVolume = opts.confirmVolume;
  const volumeRefusal = provisionVolumeRefusal(instance, record.volume, confirmVolume);
  if (volumeRefusal) return { success: false, ...volumeRefusal };

  // The op lock keeps start/rebuild/delete away from the minutes-long seed
  // (and vice versa: the busy check above refuses while one of those runs).
  const started = startProvisioning(instance, record, validated.intake, 'provision', { confirmVolume, preflight: ctx => assertNoOpenPush(instance, ctx) });
  if (!started.success) return started;
  return { success: true, started: true };
}

const keptLines = (text: string) => text.trim().split('\n').map(l => l.trim()).filter(l => l && !/(^|: )(WARNING|NOTICE): /.test(l));

/**
 * pg_basebackup ends a failed run with its cleanup notice ("removing contents
 * of data directory"), so the cause is its error line, never its last line.
 */
function seedFailureLine(stderr: string, password: string): string {
  const lines = keptLines(stderr);
  const line = lines.find(l => /error/i.test(l)) || lines[0] || 'no output (killed or timed out)';
  return line.split(password).join('***');
}

/**
 * Prove the source can be seeded from BEFORE any lane destroys anything. Every
 * preflight is destructive (the stale-primary one retires the sidecar and its
 * volume, the standby one strips the standby service out of the compose), and
 * both run ahead of the seed, so a re-seed aimed at a database that is gone
 * would otherwise consume the surviving copy and discover that second. Runs
 * the connection the seed itself uses, so a source this rejects could not have
 * been seeded from anyway.
 *
 * The cert write and the image pull belong here for the same reason: the probe
 * needs both, and doing the pull first keeps the later short-timeout runs from
 * absorbing a multi-minute pull.
 */
async function assertSeedableSource(instance: InstanceConfig, intake: ValidatedIntake, auto: boolean): Promise<{ certPem: string; login: PrimaryLogin }> {
  const main = intake.join;
  // The automatic rebuild never mints: with no stored password it stops here, before anything is deleted.
  const stored = auto ? copyLoginOf(containerManager.getBot(instance.id) ?? instance, main) : null;
  if (auto && !stored) throw new Error("this machine's own login to the main is not stored; press Re-seed");
  // committed describes the VOLUME, so a retry over an attempt that already
  // wiped inherits it: the reassurance below would be a lie on exactly the
  // record that most needs the truth.
  const intact = seedRecord(instance.id)?.committed !== true ? ', so nothing has been changed' : '';
  // The main's certificate, proven by the join code's fingerprint in this run.
  const shown = await mainCertificate(main);
  if (!shown.ok) throw new Error(`could not verify the primary at ${main.host}:${main.port}${intact}: ${shown.text}`);
  const certPem = shown.pem;
  // The primary's pinned cert: kept on disk for re-provisioning and mounted
  // into the seeding container; the standby's runtime copy lives in PGDATA.
  const certPath = certFilePath(instance.id);
  fs.mkdirSync(path.dirname(certPath), { recursive: true });
  fs.writeFileSync(certPath, certPem.endsWith('\n') ? certPem : certPem + '\n');
  const hostCertPath = hostCertPathFor(instance.id);

  const pulled = await dbImage.pullDatabaseTag(dbPin.PG_TAG);
  if (pulled) throw new Error(dbImage.tagPullClause(dbPin.PG_TAG, pulled));
  throwIfCancelled(instance.id);

  let own: { login: PrimaryLogin; minted?: MintAnswer };
  if (stored) {
    own = { login: stored };
  } else if (intake.login) {
    own = { login: intake.login, minted: intake.minted };
  } else {
    const ensured = await ensureCopyLogin(containerManager.getBot(instance.id) ?? instance, main, certPem);
    if (!ensured.ok) throw new Error(ensured.error);
    own = ensured;
    throwIfCancelled(instance.id);
  }
  const dsn = own.login;

  const probeName = primaryProbeContainerName(instance);
  await dockerRmForce(probeName);
  const probe = await runPrimaryClient(probeName, dsn, [`${hostCertPath}:/primary-ca.crt:ro`], 'psql',
    ['-X', seedDsnFor(dsn), '-v', 'ON_ERROR_STOP=1', '-Atc', 'SELECT pg_is_in_recovery()'], PROBE_TIMEOUT_MS);

  if (!probe.ok) {
    // FIRST line, not last: a refused or timed-out connection puts the reason
    // there ("... failed: Connection refused") and a generic hint after it,
    // and this lane exists for exactly that failure.
    const lines = keptLines(probe.stderr);
    const reason = (lines.find(l => l.startsWith('ERROR')) || lines[0] || 'psql failed').split(dsn.password).join('***');
    if (own.minted && !probe.timedOut && isLoginRefusal(probe.stderr)) {
      throw new Error(ownProbeFailureText(main, { login: dsn, minted: own.minted }, { ok: false, kind: 'login', reason }));
    }
    throw new Error(`could not verify the primary at ${dsn.host}:${dsn.port}${intact}: ${reason}`);
  }
  // A source in recovery is a standby: seeding from it would copy a follower,
  // and the slot this seed needs cannot be minted there.
  if (probe.stdout.trim() !== 'f') {
    throw new Error(`the source at ${dsn.host}:${dsn.port} is itself following a primary${intact}; seed from the machine that now serves the fleet`);
  }
  return { certPem, login: dsn };
}

/** What the first provision would clear, worded for its confirm; names what Remove replica recorded about the volume. */
function keptVolumeQuestion(instance: InstanceConfig, volume: string): string {
  const kept = containerManager.replicaVolumesLeft(instance).find(e => e.volume === volume) ?? null;
  const held = !kept ? 'Nothing on record says what it holds; a volume left by Remove replica can be a promoted copy with writes no other database has'
    : kept.held === 'promoted' ? `Remove replica left it on ${kept.removedAt.slice(0, 10)}, and the copy in it had been promoted, so it may hold writes no other database has`
      : kept.held === 'standby' ? `Remove replica left it on ${kept.removedAt.slice(0, 10)}, when it held a standby copy that was still following its primary`
        : kept.held === 'cleared' ? `A provision cleared it on ${(kept.clearedAt ?? kept.removedAt).slice(0, 10)}, and that provision's seed did not finish`
          : `Remove replica left it on ${kept.removedAt.slice(0, 10)}, while its container was not running, so what it held then is unknown`;
  return `The replica volume ${volume} already exists, and provisioning clears everything in it for good. ${held}`;
}

/** The record of a left volume this seed just cleared stops saying what Remove replica saw in it; the wipe already ran, so a refused write only warns. */
function markLeftVolumeCleared(botId: string, volume: string): void {
  try {
    containerManager.markInstanceFleetDbReplicaKeptCleared(botId, volume, new Date().toISOString());
  } catch (err) {
    console.warn(`[FleetReplica] ${botId}: the replica volume ${volume} was cleared, and its record as left by Remove replica could not be updated to say so (${errorText(err)})`);
  }
}

/** The volume a first provision may clear: used by no other instance, and proven absent or the one the operator's confirm named. */
function provisionVolumeRefusal(instance: InstanceConfig, volume: string, confirmVolume: string | undefined): { error: string; needsConfirm?: true; confirmVolume?: string } | null {
  const shared = containerManager.sharedVolumeReason(volume, instance.id);
  if (shared) return { error: `Provisioning would clear the replica volume ${volume}, and ${shared}; nothing was started` };
  const state = dockerClient.volumeState(volume);
  if (state === 'absent') return null;
  if (state === 'unknown') return { error: `Docker did not say whether the replica volume ${volume} exists, so the manager can't confirm provisioning would clear nothing; nothing was started, try again` };
  if (confirmVolume === volume) return null;
  return { error: keptVolumeQuestion(instance, volume), needsConfirm: true, confirmVolume: volume };
}

/** The seed clears the volume whole, so a volume another instance uses or declares is refused, and so is one that cannot be checked. */
function assertVolumeOwnedHere(botId: string, volume: string): void {
  const shared = containerManager.sharedVolumeReason(volume, botId);
  if (shared) throw new Error(`the seed stopped before clearing the replica volume ${volume}: ${shared}`);
}

async function runProvisioning(instance: InstanceConfig, record: FleetDbReplicaRecord, dsn: ParsedDsn, certPem: string, purpose: FleetReplicaSeedPurpose, confirmVolume: string | undefined, ctx: SeedRunContext, intakeFp: string): Promise<void> {
  const hostCertPath = hostCertPathFor(instance.id);
  const seedName = seedContainerName(instance);

  // A ghost seeder from a previous timeout or a manager restart mid-seed still
  // holds the volume: kill it before touching anything.
  await dockerRmForce(seedName);

  const seedDsn = seedDsnFor(dsn);
  const certMount = `${hostCertPath}:/primary-ca.crt:ro`;

  // Whatever the volume holds is superseded here: manager debris on a first
  // provision, and on a re-seed the verified-stale copy 20.14 rules wipeable.
  // Past this point cancelling cannot put it back.
  throwIfCancelled(instance.id);
  assertVolumeOwnedHere(instance.id, record.volume);
  if (purpose !== 'reseed-standby') {
    // Asked again here: the request's check was minutes ago, and a volume made
    // since then was never part of what the operator confirmed.
    const stopped = purpose === 'provision' ? 'the seed stopped before clearing anything'
      : 'the seed stopped before clearing the replica volume (this machine\'s stale database was already retired)';
    const state = await dockerVolumeState(record.volume);
    if (state === 'unknown') throw new Error(`${stopped}: docker did not say whether the replica volume ${record.volume} exists`);
    if (state === 'exists' && confirmVolume !== record.volume) {
      const remedy = purpose === 'provision' ? 'Provision again and confirm to clear it' : 'Provisioning the standby asks again before it clears the volume';
      throw new Error(`${stopped}: ${keptVolumeQuestion(containerManager.getBot(instance.id) ?? instance, record.volume)}. ${remedy}`);
    }
  }
  // The slot is this standby's own (20.19 F1) and is minted here when missing,
  // as this machine's login; enable mints none. A slot the
  // WAL bound invalidated stays invalidated for good (a seed on it streams but
  // retains nothing and loses it again at the first blip), so an inactive lost
  // or unreserved one is re-created. A live one is left alone: pg_basebackup
  // then fails on the active slot, which is the truth about it. A primary whose
  // replication was disabled refuses earlier, at the login disable revoked.
  const resetName = slotResetContainerName(instance);
  await dockerRmForce(resetName);
  const slotReset = await runPrimaryClient(resetName, dsn, [certMount], 'psql', ['-X', seedDsn, '-v', 'ON_ERROR_STOP=1', '-Atc', `
      DO $$ DECLARE s record; BEGIN
        SELECT active, wal_status INTO s FROM pg_catalog.pg_replication_slots WHERE slot_name = '${record.slot}';
        IF NOT FOUND THEN
          PERFORM pg_catalog.pg_create_physical_replication_slot('${record.slot}');
        ELSIF NOT s.active AND s.wal_status IN ('lost', 'unreserved') THEN
          PERFORM pg_catalog.pg_drop_replication_slot('${record.slot}');
          PERFORM pg_catalog.pg_create_physical_replication_slot('${record.slot}');
        END IF;
      END $$;`], 60_000);
  if (!slotReset.ok) {
    // psql prints ERROR, DETAIL and CONTEXT lines; the ERROR line is the one
    // to show, never with the DSN's password should it ever be echoed.
    const reason = clientReason(slotReset, 60_000, dsn).split(dsn.password).join('***');
    throw new Error(`could not prepare the replication slot on the primary: ${reason}`);
  }

  // A cleared copy's volume can hold the main's pair, which a seed that stopped half way copied with its data.
  if (containerManager.getBot(instance.id)?.fleetDbReplica?.copyCleared !== true) {
    await keepServedPair(instance.id, record.publicHost, { volume: record.volume }, intakeFp);
  }

  // The slot is ready before anything is deleted, so a main that refuses it refuses with the copy still whole.
  throwIfCancelled(instance.id);
  saveSeed(instance.id, { committed: true });
  setCopyCleared(instance.id, true);
  const wipe = await volExec(record.volume, `find ${PGDATA} -mindepth 1 -maxdepth 1 -exec rm -rf {} +`);
  if (!wipe.ok) throw new Error(`could not clear the replica volume: ${wipe.stderr.trim()}`);
  markLeftVolumeCleared(instance.id, record.volume);
  throwIfCancelled(instance.id);

  saveSeed(instance.id, { phase: 'seeding' });
  // A timeout removes the container by name, which also frees the volume and
  // the primary's walsender it holds.
  const seed = await runPrimaryClient(seedName, dsn, [`${record.volume}:${PGDATA}`, certMount], 'pg_basebackup',
    ['-d', seedDsn, '-D', PGDATA, '-X', 'stream', '-R', '-S', record.slot, '--checkpoint=fast'], SEED_TIMEOUT_MS);
  if (!seed.ok) {
    // The slot minted above would retain WAL on the primary for a copy that
    // does not exist; dropped while inactive, and the next attempt mints again.
    await dropInactiveSlot(instance, dsn, hostCertPath, record.slot);
    throw new Error(`pg_basebackup failed: ${seedFailureLine(seed.stderr, dsn.password)}`);
  }

  throwIfCancelled(instance.id);
  saveSeed(instance.id, { phase: 'configuring' });

  // Runtime trust: the primary's cert moves INTO the volume and a keyword-form
  // primary_conninfo (last one wins in auto.conf) repoints verify-full at it -
  // the seed-time /primary-ca.crt mount does not exist once the service runs.
  const put = await volExec(record.volume, `cat > ${PGDATA}/primary-ca.crt && chown postgres:postgres ${PGDATA}/primary-ca.crt`, certPem);
  if (!put.ok) throw new Error(`cert install failed: ${put.stderr.trim()}`);
  // Two settings are inherited from the primary's auto.conf and are actively
  // wrong on a copy (B6 map F18, E3): an armed synchronous_standby_names names
  // standbys this cluster does not have, so its first write after any promotion
  // hangs with the database reporting healthy; and a promote fence leaves the
  // copy read-only at its own next promotion; a primary fenced during the copy
  // passes on the pg_hba lines that refuse every outside connection. Stripped,
  // never reset, because the copy is not running yet.
  const strip = await volExec(record.volume, `sed -i '/^synchronous_standby_names/d;/^default_transaction_read_only/d' ${PGDATA}/postgresql.auto.conf && ${fleetBackup.stripCopiedFenceScript(PGDATA)}`);
  if (!strip.ok) throw new Error(`could not strip the primary's own settings from the copy: ${strip.stderr.trim()}`);
  // application_name is the slot name, so the primary's own status ties a
  // streaming link to its slot without reading process ids.
  const conninfo = `user=${dsn.user} password=${dsn.password} host=${dsn.host} port=${dsn.port} sslmode=verify-full sslrootcert=${PGDATA}/primary-ca.crt require_auth=scram-sha-256 application_name=${record.slot}`;
  const conf = await volExec(record.volume, `cat >> ${PGDATA}/postgresql.auto.conf`, `primary_conninfo = '${conninfo}'\n`);
  if (!conf.ok) throw new Error(`primary_conninfo write failed: ${conf.stderr.trim()}`);

  // The byte-copied PGDATA carries the PRIMARY's server cert (naming the
  // primary's host); replace it with the one naming THIS machine's endpoint,
  // which stays the same across rebuilds so the other machines keep trusting it.
  // Without an address no other machine connects here, and the kept pair is the address's.
  const own = record.publicHost ? await seedPair(instance.id, record.certHost, generateCertPair) : await newPair(record.certHost, generateCertPair);
  if (!own.ok) throw new Error(`standby cert generation failed: ${own.error}`);
  for (const [file, content] of [['server.key', own.pair.key], ['server.crt', own.pair.cert]]) {
    const res = await volExec(record.volume, `cat > ${PGDATA}/${file} && chown postgres:postgres ${PGDATA}/${file} && chmod 600 ${PGDATA}/${file}`, content);
    if (!res.ok) throw new Error(`standby cert install failed (${file}): ${res.stderr.trim()}`);
  }

  saveSeed(instance.id, { phase: 'starting' });
  // The record can be removed at any point during the minutes this takes, and
  // writing the snapshot back here would silently undo that removal.
  const current = containerManager.getBot(instance.id)?.fleetDbReplica;
  if (purpose === 'reseed-standby' && (!current || current.containerName !== record.containerName || current.volume !== record.volume)) {
    throw new SeedSuperseded('the standby record was removed while the re-seed ran');
  }
  // The copy is byte-complete here, so it goes back whole. Stripped explicitly:
  // a retry was handed the record an earlier attempt had already marked. The
  // hold and the dump times are the live record's: the run may have added one.
  const { copyCleared: _whole, autoRebuildHeldAt: _held, rebuildDumps: _dumps, ...restored } = record;
  const kept = purpose === 'reseed-standby' && current
    ? { ...(current.autoRebuildHeldAt ? { autoRebuildHeldAt: current.autoRebuildHeldAt } : {}), ...(current.rebuildDumps ? { rebuildDumps: current.rebuildDumps } : {}) }
    : {};
  // The seed that built it, by identity: the run that asked reads it back.
  const builtBy = seedRecord(instance.id)?.startedAt;
  const rebuilt = { ...restored, ...kept, seededAt: Date.now(), ...(typeof builtBy === 'number' ? { seededBy: builtBy } : {}) };
  containerManager.updateInstanceFleetDbReplica(instance.id, rebuilt);  const apply =await containerManager.applyFleetDbReplicaService(instance.id);
  if (!apply.success) {
    // A first provision leaves no half record behind; either re-seed keeps the
    // standby's record, because the copy is complete and only its service is
    // down, and the record is what makes a rebuild re-inject that service.
    if (purpose === 'provision') {
      try {
        containerManager.updateInstanceFleetDbReplica(instance.id, null);
      } catch (err) {
        if (typeof builtBy !== 'number') throw new Error(`standby service start failed: ${apply.error}; the standby record could not be cleared (${errorText(err)}), so Remove replica clears it`);
        heldReplicaClears.set(instance.id, { startedAt: builtBy, containerName: record.containerName, writeError: errorText(err) });
        console.warn(`[FleetReplica] ${instance.id}: the standby record could not be cleared after its service failed to start (${errorText(err)}); the manager tries the clear again every minute`);
      }
    }
    throw new Error(`standby service start failed: ${apply.error}`);
  }
  // Only a copy whose service started holds the volume; a failed first provision leaves it recorded as left.
  try {
    containerManager.dropInstanceFleetDbReplicaKept(instance.id, record.volume);
  } catch (err) {
    console.warn(`[FleetReplica] ${instance.id}: the standby runs on the replica volume ${record.volume}, and the record of that volume as left by Remove replica could not be cleared (${errorText(err)})`);
  }
  // The copy runs. Other machines learn its address from the main's list, and this machine's bot gets it first in
  // its database list, which a recreate applies; the running project is marked so Start applies it.
  if (purpose === 'reseed-stale-primary' && ctx.joinText) {
    const decoded = decodeJoinCode(ctx.joinText);
    const target = decoded.ok ? decoded.code.machine : 'the main';
    const kept = ctx.safetyDump ? ` A dump of the old database is kept with the backups (${ctx.safetyDump}).` : '';
    let note = `This machine's database was rebuilt as a copy of ${target}.${kept}`;
    if (ctx.noticeFile) note += ` The restore notice of ${ctx.noticeFile} was about the old database and went with it; that dump holds the old database as it was.`;
    const joined = await joinFleet(containerManager.getBot(instance.id) ?? instance, ctx.joinText, { inLock: true });
    if (!joined.success) {
      ctx.notes.push(`${note} The copy runs, but joining ${target} did not finish (${joined.error.replace(/\.$/, '')}), so the bot's database list is not written and the bot does not start. The manager tries again every 5 minutes; Join with the current main's join code on the Database screen tries now.`);
      return;
    }
    ctx.notes.push(`${note} ${joined.message}`);
  }
  markListDue(instance.id);
  const fresh = containerManager.getBot(instance.id) ?? instance;
  if (!storedJoin(fresh)) {
    // No hourly retry runs without a readable join code, so nothing here promises one.
    const why = fresh.fleetJoin ? 'the stored join code cannot be read' : 'this machine keeps no join code';
    if (record.publicHost) ctx.notes.push(`The copy runs, but its address was not added to the main's list: ${why}. Paste the main's join code into Join on the Database screen to add it.`);
    console.warn(`[FleetReplica] ${instance.id}: the Database URL was not written: ${why}`);
    return;
  }
  if (record.publicHost) {
    const registered = await registerOwnCopy(fresh, certPem);
    if (registered) ctx.notes.push(`The copy runs, but its address could not be added to the main's list (${registered}).${ADDRESS_TAKEN_RE.test(registered) ? '' : ' The manager tries again within 5 minutes.'}`);
  }
  try {
    const written = await writeEnvList(instance.id);
    const offered = addressesText(written.addresses).trim();
    if (offered) ctx.notes.push(offered);
    if (written.markError) {
      ctx.notes.push(`The standby was provisioned and runs, but the manager could not record that the running bot must be recreated to learn it (${written.markError}). Restart the instance so the bot picks up its standby`);
      console.warn(`[FleetReplica] ${instance.id}: the standby runs, but the Apply mark could not be saved: ${written.markError}`);
    }
  } catch (err) {
    ctx.notes.push(`The join code is saved, but the Database URL could not be written (${errorText(err)}). The manager writes it again within 5 minutes; press Join again to try now.`);
  }
}

/** The watcher's next check reads the main's address list, whatever the time of the last read. */
function markListDue(botId: string): void {
  const join = containerManager.getBot(botId)?.fleetJoin;
  if (!join?.addressesReadAt) return;
  const { addressesReadAt: _read, ...due } = join;
  try {
    containerManager.updateInstanceFleetJoin(botId, due);
  } catch (err) {
    console.warn(`[FleetReplica] ${botId}: the address list could not be marked for a new read (${errorText(err)}); the hourly read still runs`);
  }
}

/** ADDR-TAKEN and ADDR-TAKEN-MAIN as registerOwnCopy words them: the address is another row's, which no hourly retry changes. */
const ADDRESS_TAKEN_RE = /^its address \S+ is listed on the main (for the machine login |as the main's own address)/;

/** Best effort: an inactive slot of this name on the primary is dropped; a failure is logged, never thrown. */
async function dropInactiveSlot(instance: InstanceConfig, dsn: ParsedDsn, hostCertPath: string, slot: string): Promise<void> {
  const name = `${slotResetContainerName(instance)}-drop`;
  await dockerRmForce(name);
  const result = await runPrimaryClient(name, dsn, [`${hostCertPath}:/primary-ca.crt:ro`], 'psql', ['-X', seedDsnFor(dsn), '-v', 'ON_ERROR_STOP=1', '-Atc',
    `SELECT pg_catalog.pg_drop_replication_slot(slot_name) FROM pg_catalog.pg_replication_slots WHERE slot_name = '${slot}' AND NOT active;`], 60_000);
  if (!result.ok) console.warn(`[FleetReplica] Could not drop slot ${slot} on the primary after the failed seed: ${keptLines(result.stderr).pop() ?? ''}`);
}

/**
 * What the copy holds now, read from its running database: a standby still in
 * recovery, a promoted copy, or unknown when its container is not running.
 * A running copy that cannot be read is 'unanswered' after a failed probe and
 * 'no-identity' when its record names no user and database to probe with.
 */
async function copyHeld(rec: FleetDbReplicaRecord): Promise<'standby' | 'promoted' | 'unknown' | 'unanswered' | 'no-identity'> {
  if (rec.user && rec.db) {
    const probe = await managerReplicaExec(rec.containerName, 'SELECT pg_is_in_recovery();');
    const answer = probe.ok ? probe.stdout.trim().split('|')[0] : '';
    if (answer === 't') return 'standby';
    if (answer === 'f') return 'promoted';
  }
  if ((await containerRunning(rec.containerName)) === false) return 'unknown';
  return rec.user && rec.db ? 'unanswered' : 'no-identity';
}

/** Why a running copy that cannot be read refuses, and the stop that ends it. */
function unreadCopyRefusal(state: 'unanswered' | 'no-identity', subject: string, after: string): string {
  const why = state === 'no-identity'
    ? `${subject} is running, but its record has no database identity to read it with`
    : `${subject} is running but its database did not answer`;
  const lead = `${state === 'no-identity' ? 'To remove it' : 'If it keeps not answering'}, ${stopBoth('')}`;
  return `${why}, so the manager can't confirm whether it was promoted and now holds the fleet's writes; nothing was removed. ${lead}, then ${after}`;
}

/**
 * Remove the standby service + record. The volume and the stored primary cert
 * stay (data retention / re-provision), and what the volume held is recorded
 * for the next Provision to name. The PRIMARY's replication slot is now
 * orphaned and retains WAL: the caller must surface that loudly.
 */
export async function removeFleetReplica(instance: InstanceConfig, opts: { confirmPromoted?: boolean } = {}): Promise<{ success: boolean; error?: string; needsConfirm?: boolean; warning?: string }> {
  const rec = instance.fleetDbReplica;
  if (!rec) return { success: false, error: 'No replica on this instance' };
  const kept = containerManager.keptOpRefusal(instance.id, 'db');
  if (kept) return kept;
  if (seedRunning(instance.id)) return { success: false, error: 'Provisioning is running; wait for it to finish' };
  const hold = removalHold(instance.id, rec.containerName);
  if (hold) return { success: false, error: hold };
  // A running copy that does not answer refuses: the exit then is stopping its
  // container, after which this removal keeps the volume and records what it
  // held as unknown. A promoted copy may be serving the fleet until it is adopted.
  const copyState = await copyHeld(rec);
  if (copyState === 'unanswered' || copyState === 'no-identity') {
    const after = `Remove replica keeps the volume and records what it held as unknown${copyState === 'no-identity' ? '; a Provision after that stamps the identity' : ''}`;
    return { success: false, error: unreadCopyRefusal(copyState, "The copy's container", after) };
  }
  if (copyState === 'promoted' && !opts.confirmPromoted) {
    return { success: false, needsConfirm: true, error: "This copy no longer follows a primary: it was promoted, so the fleet may be serving from it now, and it may hold writes no other database has. Adopt it below to keep it as this machine's database. Removing it takes its container down at once; the volume is kept, and a later Provision here asks before clearing it" };
  }
  // The copy read can take seconds; a seed or a build that started
  // meanwhile would write back or wipe what this removal leaves.
  const holdAfterRead = removalHold(instance.id, rec.containerName);
  if (holdAfterRead) return { success: false, error: holdAfterRead };
  // Claimed in the same synchronous segment as the check above: a seed, build
  // or adopt entering during the docker rm then refuses on isBotBusy.
  return containerManager.withExternalBotOp(instance.id, 'replica-remove', async (): Promise<{ success: boolean; error?: string; needsConfirm?: boolean; warning?: string }> => {
    if (rec.copyCleared !== true) await keepServedPair(instance.id, rec.publicHost, { container: rec.containerName, volume: rec.volume }, storedJoin(instance)?.fp);
    const removed = await containerManager.removeFleetDbReplicaService(instance.id, rec.containerName);
    if (!removed.success) return { success: false, error: `${removed.error}; the standby record was kept, so Remove can be retried` };
    let recordCleared = false;
    try {
      if (joinOwed(containerManager.getBot(instance.id) ?? instance) === 'none') markOwedWithoutCode(instance.id, rec);
      containerManager.updateInstanceFleetDbReplicaKept(instance.id, { volume: rec.volume, removedAt: new Date().toISOString(), held: copyState });
      containerManager.updateInstanceFleetDbReplica(instance.id, null);
      recordCleared = true;
      if (containerManager.getBot(instance.id)?.fleetDbReplicaSeed) clearSeed(instance.id);
    } catch (err) {
      const why = errorText(err);
      return { success: false, error: recordCleared
        ? `The standby service, container and record were removed, but the seed record could not be cleared (${why}); dismiss it from the Database screen's actions`
        : `The standby service and container were removed, but its record could not be cleared (${why}); the record is kept, so Remove replica again clears it` };
    }
    const notes: string[] = [];
    const after = containerManager.getBot(instance.id) ?? instance;
    const join = currentMainCode(after);
    if (rec.publicHost && rec.hostPort && join) {
      const shown = await mainCertificate(join);
      const reason = shown.ok ? await deleteAddress(after, join, shown.pem) : shown.reason;
      if (reason) notes.push(`Its address could not be taken off the main's list (${reason}), and the main stops listing it once the slot is dropped there.`);
    }
    if (after.fleetJoin?.pending) {
      try {
        markOwedWithoutCode(instance.id, rec);
        notes.push("The bot does not start until this machine joins a main: paste the current main's join code into Join on the Database screen.");
      } catch (err) {
        notes.push(`The kept join code could not be removed (${errorText(err)}), so the manager still tries to join with it every 5 minutes.`);
      }
    }
    try {
      const written = await writeEnvList(instance.id);
      const offered = addressesText(written.addresses).trim();
      if (offered) notes.push(offered);
    } catch (err) {
      notes.push(`The join code is saved, but the Database URL could not be written (${errorText(err)}). The manager writes it again within 5 minutes; press Join again to try now.`);
    }
    return notes.length ? { success: true, warning: notes.join(' ') } : { success: true };
  });
}

/**
 * Remove replica ends the automatic retry of an owed join: the kept code goes, and a copy that never had one gets the
 * mark, so the bot still does not start on files until a Join. Throws when the registry refuses.
 */
function markOwedWithoutCode(botId: string, rec: FleetDbReplicaRecord): void {
  const join = containerManager.getBot(botId)?.fleetJoin;
  const at = new Date().toISOString();
  containerManager.updateInstanceFleetJoin(botId, {
    ...(join ?? { host: rec.primaryHost, port: rec.primaryPort, db: rec.db ?? '', fp: '', machine: rec.primaryHost, joinedAt: at }),
    code: '', pending: { since: join?.pending?.since ?? at },
  });
}

/**
 * Why Remove must not run on this instance now; null when it may. A delete
 * that also deletes data reaches the fleet database only through decommission
 * (its safety dump is the ruled permit), a standby copy only through Remove
 * replica, and a fleet node's data folder only on the operator's confirm.
 */
export async function instanceRemovalRefusal(
  instance: InstanceConfig,
  keepData: boolean,
  confirmFleetData: boolean,
  confirmPromoted = false,
): Promise<{ error: string; needsConfirm?: true; confirmFlag?: 'confirmFleetData' | 'confirmPromoted' } | null> {
  const kept = containerManager.keptDeleteRefusal(instance.id);
  if (kept) return { error: kept };
  if (instance.fleetDbReplica) {
    // Remove takes the copy's container down whether or not it keeps the data.
    const copyState = await copyHeld(instance.fleetDbReplica);
    if (copyState === 'unanswered' || copyState === 'no-identity') {
      return { error: unreadCopyRefusal(copyState, "The container of this instance's database copy", 'Remove') };
    }
    if (copyState === 'promoted' && !confirmPromoted) {
      return { needsConfirm: true, confirmFlag: 'confirmPromoted', error: "This instance's database copy no longer follows a primary: it was promoted, so the fleet may be serving from it now, and it may hold writes no other database has. Removing the instance takes that copy's container down at once" };
    }
  }
  if (keepData) return null;
  if (instance.fleetDb) {
    const state = await dockerVolumeState(instance.fleetDb.volume);
    if (state === 'unknown') return { error: `Docker did not say whether the fleet database volume ${instance.fleetDb.volume} exists, so the manager can't confirm deleting the data would not destroy it; nothing was removed, try again` };
    if (state === 'exists') return { error: `This instance hosts the fleet database in volume ${instance.fleetDb.volume}. Decommission it on the Database screen first, which takes a safety dump before destroying it, or remove the instance and keep its data. Nothing was removed` };
  }
  if (instance.fleetDbReplica) {
    const state = await dockerVolumeState(instance.fleetDbReplica.volume);
    if (state === 'unknown') return { error: `Docker did not say whether the replica volume ${instance.fleetDbReplica.volume} exists, so the manager can't confirm deleting the data would not destroy it; nothing was removed, try again` };
    if (state === 'exists') return { error: `This instance holds a copy of the fleet database in volume ${instance.fleetDbReplica.volume}, and a copy can be promoted and hold writes no other database has. Remove the replica on the Database screen first (a later data-deleting Remove deletes the volume it leaves, and asks first when the copy had been promoted), or remove the instance and keep its data. Nothing was removed` };
  }
  // A data-deleting Remove deletes each volume Remove replica left; one that held a promoted or unknown copy asks first.
  if (!confirmPromoted) {
    const asks: string[] = [];
    for (const left of containerManager.replicaVolumesLeft(instance)) {
      if (left.held === 'standby' || left.held === 'cleared' || left.volume === instance.fleetDbReplica?.volume || left.volume === instance.fleetDb?.volume) continue;
      const state = await dockerVolumeState(left.volume);
      if (state === 'absent') continue;
      if (state === 'unknown') return { error: `Docker did not say whether the replica volume ${left.volume} exists, so the manager can't confirm deleting the data would not destroy it; nothing was removed, try again` };
      const shared = containerManager.sharedVolumeReason(left.volume, instance.id);
      if (shared?.startsWith("the manager can't confirm")) return { error: `The replica volume ${left.volume} that Remove replica left may hold writes no other database has, and ${shared}; nothing was removed, try again` };
      if (shared) continue;
      const held = left.held === 'promoted' ? 'held a promoted copy' : 'held a copy that nothing on record says was or was not promoted';
      asks.push(`${left.volume} (left on ${left.removedAt.slice(0, 10)}, ${held})`);
    }
    if (asks.length === 1) {
      return { needsConfirm: true, confirmFlag: 'confirmPromoted', error: `Remove replica left volume ${asks[0]}, so it may hold writes no other database has. Removing the instance without keeping its data deletes that volume` };
    }
    if (asks.length > 1) {
      return { needsConfirm: true, confirmFlag: 'confirmPromoted', error: `Remove replica left volumes ${asks.slice(0, -1).join(', ')} and ${asks[asks.length - 1]}, so they may hold writes no other database has. Removing the instance without keeping its data deletes those volumes` };
    }
  }
  if (findAppCapabilities(instance.sourceUrl)?.companionDb && !confirmFleetData) {
    const dir = await instanceDataDir(instance);
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { error: `The data folder ${dir} could not be read (${err instanceof Error ? err.message : String(err)}), so the manager can't confirm what deleting it would lose; nothing was removed` };
      }
    }
    if (entries.length > 0) {
      return { needsConfirm: true, confirmFlag: 'confirmFleetData', error: `This instance runs an app that can be a fleet node, and its data folder ${dir} holds ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}. On a fleet node they can include guilds no other node holds, the fleet's control records, or the backup copy of a master's data, and deleting them cannot be undone` };
    }
  }
  return null;
}

/**
 * Stop pinning the fleet database on a node that no longer hosts it. The bot
 * keeps its own database URL in its own env file. Leaving the old values in
 * the manager env would pin them into the container, where they outrank the
 * app's own store, and this node could never pair-promote later (its own promote refuses on exactly that
 * pin). A decommission takes the mode key too, otherwise the next rebuild reads
 * it with no URL beside it and mints a fresh sidecar for a node that just
 * stopped having one. A rejoin keeps it: the join record saved with the retire
 * is what keeps a rebuild from minting one, and the bot stays on the database.
 */
function retireFleetDbEnvPins(botId: string, rejoin = false, recorded: string[] = []): { unedited: string[]; uneditedKeys: string[]; unknown: string[]; unretired: { key: string; error: string }[]; removed: string[]; allGone: boolean } {
  const unknown: string[] = [];
  const unedited = new Set<string>();
  const uneditedKeys = new Set<string>();
  const unretired: { key: string; error: string }[] = [];
  const keys = rejoin ? rejoinEnvKeys(botId, recorded) : companionEnvKeys(botId);
  const onRecord = containerManager.getBot(botId)?.envVars ?? {};
  let inStore: envManager.StoredKeys | null = null;
  try { inStore = envManager.snapshotStoredKeys(botId, keys); } catch { inStore = null; }
  const storedBefore = keys.filter(key => Object.prototype.hasOwnProperty.call(onRecord, key)
    || (inStore !== null && (Object.prototype.hasOwnProperty.call(inStore.vars, key) || Object.prototype.hasOwnProperty.call(inStore.encrypted, key))));
  // Every key is tried: one refused write must not leave the others pinned.
  for (const key of keys) {
    try {
      const pin = rejoin ? storedPin(botId, key) : 'old';
      if (pin === 'unknown' && recorded.length > 0) {
        unknown.push(key);
        continue;
      }
      if (pin !== 'joined') {
        envManager.deleteEnvVar(botId, key);
        containerManager.removeBotEnvVars(botId, [key]);
      }
      for (const file of containerManager.removeEnvKeyFromDeployedCompose(botId, key)) {
        unedited.add(file);
        uneditedKeys.add(key);
      }
    } catch (err) {
      unretired.push({ key, error: errorText(err) });
    }
  }
  const left = new Set([...unretired.map(p => p.key), ...uneditedKeys, ...unknown]);
  // On the instance, not on a seed record: a Dismiss must not clear it while
  // the pins remain. When no file was refused here, a key left before its compose was read keeps the saved one.
  try {
    if (unedited.size > 0) containerManager.updateInstanceFleetDbPinsWarning(botId, uneditedPinsWarning([...unedited]));
    else if (left.size === 0) containerManager.updateInstanceFleetDbPinsWarning(botId, null);
  } catch (err) {
    console.warn(`[FleetReplica] ${botId}: the env pins warning could not be saved: ${errorText(err)}`);
  }
  return { unedited: [...unedited], uneditedKeys: [...uneditedKeys], unknown, unretired, removed: storedBefore.filter(key => !left.has(key)), allGone: left.size === 0 };
}

/** What a decommission's removed env keys change for the operator; undefined when none was stored. */
function removedEnvNote(botId: string, removed: string[], allGone: boolean): string | undefined {
  if (removed.length === 0) return undefined;
  const one = removed.length === 1;
  const names = one ? removed[0] : `${removed.slice(0, -1).join(', ')} and ${removed[removed.length - 1]}`;
  const modeKey = findAppCapabilities(containerManager.getBot(botId)?.sourceUrl)?.companionDb?.env.mode?.key;
  const files = !!modeKey && removed.includes(modeKey);
  const effect = files && allGone ? ', so the manager now reads it as a files bot and passes it no database'
    : files ? ', so the manager now reads it as a files bot'
    : allGone ? ', so the manager passes it no database' : '';
  return `${names} ${one ? 'was' : 'were'} removed from this instance's env vars${effect}. What the bot runs on at its next start depends on its own settings in its data folder, which the manager can't confirm.`;
}

function unretiredPinsText(unretired: { key: string; error: string }[]): string {
  return `the stale database was retired, but the env pins ${unretired.map(p => p.key).join(', ')} could not be removed (${unretired[0].error}), so this node stays pinned to the retired database and the standby was not seeded; Finish retire removes the pins, then Dismiss this and provision the standby from the join code`;
}

/** Finish retire: remove the env pins a stale-primary re-seed could not, and say what the node is now. */
export async function finishPinsRetire(instance: InstanceConfig): Promise<{ success: boolean; error?: string; warning?: string }> {
  const bot = containerManager.getBot(instance.id);
  const seed = bot ? seedView(bot) : null;
  if (!seed?.parked || !seed.pinsUnretired?.length) return { success: false, error: 'No re-seed on this instance is waiting for its env pins to be removed (nothing was changed)' };
  const busyOp = containerManager.isBotBusy(instance.id);
  if (busyOp) return { success: false, error: `Operation '${busyOp}' is running on this instance; wait for it to finish (nothing was changed)` };
  const recorded = seed.pinsUnretired;
  const pins = retireFleetDbEnvPins(instance.id, true, recorded);
  const warning = pins.unedited.length > 0 ? uneditedPinsWarning(pins.unedited) : undefined;
  const inCompose = pins.uneditedKeys.filter(key => recorded.includes(key))
    .map(key => ({ key, error: `${pins.unedited.join(', ')} could not be edited` }));
  const left = [...pins.unretired, ...inCompose];
  const unknown = pins.unknown.length > 0 ? unknownPinsText(pins.unknown) : '';
  if (left.length > 0) {
    saveSeedOrHold(instance.id, { pinsUnretired: [...left.map(p => p.key), ...pins.unknown], lastError: `${unretiredPinsText(left)}${unknown ? `. Also, ${unknown}` : ''}` });
    const again = [...(pins.unretired.length > 0 ? ['the store can be written'] : []), ...(warning ? ['those files can be edited'] : [])].join(' and ');
    return { success: false, error: `${left.map(p => p.key).join(', ')} could still not be removed (${left[0].error})${warning ? `. ${warning}` : unknown ? '' : '; the others are removed'}. Finish retire again once ${again}${unknown ? `. Also, ${unknown}` : ''}` };
  }
  if (unknown) {
    saveSeedOrHold(instance.id, { pinsUnretired: pins.unknown, lastError: `the stale database was retired, but ${unknown}` });
    return { success: false, error: `${unknown[0].toUpperCase()}${unknown.slice(1)}${warning ? `. ${warning}` : ''}` };
  }
  const done = 'the stale database was retired and its env pins are removed now; the seed did not run, so this instance has no copy of its database: Dismiss this, then provision the standby from the join code';
  try {
    containerManager.updateInstanceFleetDbReplicaSeed(instance.id, { ...seed, pinsUnretired: undefined, lastError: done, updatedAt: Date.now() });
    heldSeeds.delete(instance.id);
  } catch (err) {
    return { success: true, warning: `The env pins are removed, but the re-seed record still names them: it could not be written (${errorText(err)})${warning ? `. ${warning}` : ''}` };
  }
  return warning ? { success: true, warning } : { success: true };
}

/**
 * The recorded pins warning while it still holds: a compose that could not be
 * read keeps it, and once every value a deployed compose sets for a pin is the
 * value the store holds (the file was fixed or rewritten), it is no longer shown.
 */
function livePinsWarning(instance: InstanceConfig): string | null {
  if (!instance.fleetDbPinsWarning) return null;
  const set = containerManager.deployedComposeEnvValues(instance.id, companionEnvKeys(instance.id));
  if (set === undefined) return instance.fleetDbPinsWarning;
  const stored = envManager.getEnvVars(instance.id);
  const stale = (set ?? []).some(({ key, value }) => !Object.prototype.hasOwnProperty.call(stored, key) || stored[key] !== value);
  return stale ? instance.fleetDbPinsWarning : null;
}

function uneditedPinsWarning(files: string[]): string {
  return `The database env pins could not be removed from ${files.join(', ')}, which still set them: every start passes them to the bot, pointing it at the retired database, until those files are edited or rewritten`;
}

/**
 * Every key the manager must stop pinning for this app's companion database.
 * Driven entirely by the app's capability record: an app that declares none
 * has no keys the manager could have pinned, so nothing is deleted from its
 * stores (the manager never invents another app's spelling).
 */
function companionEnvKeys(botId: string): string[] {
  const db = findAppCapabilities(containerManager.getBot(botId)?.sourceUrl)?.companionDb;
  if (!db) return [];
  const keys = [db.env.url, db.env.mode?.key];
  return Array.from(new Set(keys.filter((k): k is string => !!k)));
}

/** The keys a re-seed recorded and the app's URL key, each once; never the mode key, which a rejoin keeps. */
function rejoinEnvKeys(botId: string, recorded: string[]): string[] {
  const env = findAppCapabilities(containerManager.getBot(botId)?.sourceUrl)?.companionDb?.env;
  return Array.from(new Set([...recorded, env?.url].filter((k): k is string => !!k && k !== env?.mode?.key)));
}

/**
 * What the stored value is: the joined main's list, which no retire of the old database's pins may delete, or the old
 * database's own URL. A list stored earlier can differ from the one computed now (a copy came or went, the app has no
 * capability record any more), so it is also known by the main and the login it names.
 */
function storedPin(botId: string, key: string): 'joined' | 'old' | 'unknown' {
  const bot = containerManager.getBot(botId);
  const value = (envManager.getEnvVars(botId)[key] || '').trim();
  const join = bot?.fleetJoin;
  if (!bot || !value || !join) return 'old';
  const list = computeEnvList(bot);
  if (list?.length && value === formatBackendUrlList(list)) return 'joined';
  const copy = bot.fleetDbReplica?.containerName.toLowerCase();
  const retired = `${bot.sanitizedName}-fleet-postgres`.toLowerCase();
  const { addresses } = readDatabaseUrl(value);
  // A main that was a taken-over copy ran in the container the new copy is named after.
  if (addresses.length > 0 && addresses.every(a => [copy, retired, `${retired}-replica`].includes(a.host))) return 'old';
  const code = storedJoin(bot);
  const mains = [join, ...(code ? [code] : []), ...(join.addresses ?? [])];
  const local = new Set(containerManager.getAllBots().filter(b => b.id !== botId)
    .flatMap(b => [b.fleetDb?.containerName, b.fleetDbReplica?.containerName]).flatMap(name => (name ? [name.toLowerCase()] : [])));
  if (!addresses.some(a => local.has(a.host) || mains.some(m => sameAddress(m, a)))) return join.pending ? 'old' : 'unknown';
  const login = code ? `postgresql://${encodeURIComponent(code.app.user)}:${encodeURIComponent(code.app.password)}@` : null;
  const ours = !!login && splitBackendUrls(value).every(url => url.startsWith(login)) && addresses.every(a => a.db === code?.db);
  return ours && !addresses.some(a => a.host === retired && a.host !== copy) ? 'joined' : 'unknown';
}

function unknownPinsText(keys: string[]): string {
  return `the manager can't confirm whether the stored ${keys.join(', ')} names the retired database or the ones this bot joined, so nothing was removed there. Read the value in this instance's environment variables: when it names the retired database, remove it there and Finish retire again; otherwise Dismiss this`;
}

/** How a text asks an action's own check whether to name it: `stopped`, as if the bot were stopped; `laneOver`, as if the seed or the migration that writes the text had ended; `ready`, as if copyNeeds found nothing. */
export interface WayAsk { stopped?: boolean; laneOver?: boolean; ready?: boolean }

/** What this machine lacks for a live copy of any main: the refusal, and the press that ends it. The env store comes first, since a Build reads it. */
export function copyNeeds(instance: InstanceConfig): Array<{ kind: 'store' | 'compose'; error: string; first: string }> {
  return [
    ...(envManager.getEnvVarsWithStatus(instance.id).corrupt ? [{
      kind: 'store' as const, first: 'restore the env store of this instance, which cannot be read,',
      error: 'The env store for this instance cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it before re-seeding',
    }] : []),
    ...(containerManager.deployedComposeExists(instance.id) ? [] : [{
      kind: 'compose' as const, first: 'press Build, since this instance has no deployed compose file,',
      error: 'Install/build the instance first - the standby joins its compose project',
    }]),
  ];
}

/** What this manager's records refuse of a rejoin as a copy, null when they admit it. Without `ask` it is the press itself, which a running operation refuses too. */
export function reseedRefusal(instance: InstanceConfig, ask?: WayAsk): { success: false; error: string } | null {
  if (!instance.fleetDb) {
    return { success: false, error: 'This instance hosts no managed fleet database, so there is no stale primary to heal - use Provision instead' };
  }
  if (instance.fleetDbReplica) return { success: false, error: 'A replica already exists on this instance - remove it first' };
  if (!ask?.laneOver && seedRunning(instance.id)) return { success: false, error: 'Provisioning is already running' };
  const busyOp = ask ? null : containerManager.isBotBusy(instance.id);
  if (busyOp) return { success: false, error: `Operation '${busyOp}' is running on this instance; wait for it to finish` };
  const open = openOperationRefusal(instance.id, ask?.laneOver);
  if (open) return open;
  // Same null-record refusal as provisionFleetReplica: the re-seeded standby's
  // record is stamped from the capability record.
  if (!findAppCapabilities(instance.sourceUrl)?.companionDb) {
    return { success: false, error: 'This app declares no managed database companion' };
  }
  if (instance.status === 'running' && !ask?.stopped) {
    return { success: false, error: 'Stop the instance first: re-seeding deletes the database it is currently running on' };
  }
  // BEFORE anything destructive: a corrupt store would make the pins retire
  // throw AFTER the stale database is destroyed, leaving the node pinned to a
  // database that no longer exists and the lane not re-runnable.
  const need = ask?.ready ? undefined : copyNeeds(instance).at(-1);
  return need ? { success: false, error: need.error } : null;
}

/** What this manager's records refuse of a decommission, null when they admit it. */
export function decommissionRefusal(instance: InstanceConfig, ask?: WayAsk): { success: false; error: string } | null {
  const held = containerManager.keptOpRefusal(instance.id, 'db') ?? containerManager.migrationHoldRefusal(instance.id);
  if (held) return held;
  const refusal = capabilityRefusal(instance);
  if (refusal) return { success: false, error: refusal };
  if (instance.fleetDbReplica) return { success: false, error: 'This instance also holds a standby copy - remove or adopt it before decommissioning the primary database' };
  if (!ask?.laneOver && seedRunning(instance.id)) return { success: false, error: 'Provisioning is already running on this instance' };
  if (instance.status === 'running' && !ask?.stopped) {
    return { success: false, error: 'Stop the instance first: decommission destroys the database it is running on' };
  }
  return null;
}

/**
 * Heal a stale primary (PLAN_REPLICATION.md Stage 5): the machine that used to
 * serve the fleet database comes back after the pair failed over to the other
 * one, and its copy is a fork nobody may ever read again. This turns it into an
 * ordinary standby of the new primary, so the whole fleet is back to one
 * database with one copy.
 *
 * Re-seed rather than pg_rewind: enable turns wal_log_hints on, so a rewind
 * is possible on any cluster that has run enable, but no code calls pg_rewind
 * and a re-seed needs no such precondition. Both paths discard the diverged tail anyway
 * (R6 calls the whole re-seed a convenience over the bot-side fence).
 *
 * The instance must be STOPPED: this deletes the database it is running on.
 * `held` is the switch check's own reason not to start, asked again right before the run starts.
 */
export async function reseedStalePrimary(
  instance: InstanceConfig,
  joinCode: string,
  publicHost: string | undefined,
  hostPort?: number,
  confirm?: boolean,
  opts: { dumpDone?: boolean; confirmVolume?: string; safetyDump?: string; held?: () => string | null } = {},
): Promise<{ success: boolean; error?: string; started?: boolean; needsConfirm?: boolean; confirmVolume?: string }> {
  const refused = reseedRefusal(instance);
  if (refused) return refused;

  const decoded = decodeJoinCode(joinCode);
  if (!decoded.ok) return { success: false, error: `This is not a join code: ${decoded.why}` };
  const validated = validateIntake(decoded.code, publicHost, hostPort);
  if (!validated.ok) return { success: false, error: validated.error };
  const { join: main, port } = validated.intake;
  if (port !== undefined) {
    const registryUnread = portUnconfirmed(port);
    if (registryUnread) return { success: false, error: registryUnread };
    // This instance's own primary record is exempt: its port frees up the moment
    // the retire below runs, and reusing it is the normal outcome.
    const collision = containerManager.getAllBots().find(other =>
      (other.id !== instance.id
        && (other.fleetDb?.replication?.hostPort === port || other.fleetDbReplica?.hostPort === port)));
    if (collision) {
      return { success: false, error: `Host port ${port} is already used by "${collision.displayName}" - pick another` };
    }
  }
  // Includes this instance deliberately: pasting its OWN join code would seed a
  // standby from the very database that is about to be deleted.
  const samehost = containerManager.getAllBots().find(other => {
    const repl = other.fleetDb?.replication;
    return repl && repl.publicHost.toLowerCase() === main.host.toLowerCase() && repl.hostPort === main.port;
  });
  if (samehost?.id === instance.id) {
    return { success: false, error: 'That join code is this instance\'s own database, which is the stale one. Paste the join code from the machine that now serves the fleet' };
  }
  if (samehost && !confirm) {
    return { success: false, needsConfirm: true, error: `That primary ("${samehost.displayName}") lives on THIS machine, so a standby here survives that database's container dying but not this machine dying. That shape is allowed. Check the standby reports streaming once it finishes: a container that shares a docker network with the primary's sidecar cannot always reach its published port, and the copy can seed over a path the running standby does not have` };
  }

  const record = replicaRecordFor(instance, validated.intake);
  const at = new Date().toISOString();
  const rejoin: FleetJoinRecord = {
    code: joinCode.replace(/\s+/g, ''), host: main.host, port: main.port, db: main.db, fp: main.fp, machine: main.machine, joinedAt: at, pending: { since: at },
  };
  const confirmVolume = opts.confirmVolume;
  const volumeRefusal = provisionVolumeRefusal(instance, record.volume, confirmVolume);
  if (volumeRefusal) return { success: false, ...volumeRefusal };

  if (containerManager.isShuttingDown()) return { success: false, error: containerManager.SHUTDOWN_REFUSAL };
  // This machine's own login, minted now: a refusal here holds no backup claim and has destroyed nothing. A code
  // composed from this machine's records names its login already, which only the stored password opens.
  if (COPY_LOGIN_RE.test(main.repl.user) && !copyLoginOf(instance, main)) {
    return { success: false, error: probeFailureText(main, { ok: false, kind: 'nologin', reason: NO_OWN_LOGIN }) };
  }
  const shown = await mainCertificate(main);
  if (!shown.ok) return { success: false, error: shown.text };
  const pulled = await ensureClientImage();
  if (pulled) return { success: false, error: pulled };
  const own = await ensureCopyLogin(instance, main, shown.pem);
  if (!own.ok) return { success: false, error: own.error };
  const intake: ValidatedIntake = { ...validated.intake, login: own.login, minted: own.minted };

  const preflight = async (ctx: SeedRunContext) => {
    throwIfCancelled(instance.id);
    const fleetDb = instance.fleetDb!;
    if (opts.dumpDone && opts.safetyDump) {
      ctx.safetyDump = opts.safetyDump;
      saveSeedOrHold(instance.id, { safetyDump: opts.safetyDump });
    }
    // The status record can say stopped while docker runs the bot on this database.
    const live = await containerManager.runningNonSidecarContainers(instance.id);
    if (live === null) throw new Error("docker did not say which containers of this instance run, so the manager can't confirm the bot is stopped; nothing was destroyed, retry");
    if (live.length > 0) throw new Error(`containers of this instance still run (${live.join(', ')}); stop them, then re-seed again; nothing was destroyed`);
    // Asked again ahead of the dump and the retire: a volume made since the
    // request was never part of what the operator confirmed.
    const replicaState = await dockerVolumeState(record.volume);
    if (replicaState === 'unknown') throw new Error(`docker did not say whether the replica volume ${record.volume} exists, so nothing was destroyed; retry`);
    if (replicaState === 'exists' && confirmVolume !== record.volume) {
      throw new Error(`nothing was destroyed: ${keptVolumeQuestion(containerManager.getBot(instance.id) ?? instance, record.volume)}. Re-seed again and confirm to clear it`);
    }
    // The dump is the permit, as for decommission: the database is destroyed
    // only after a dump taken under the write fence succeeded. A database
    // that was stopped with the bot comes back up alone to be dumped, and one
    // that runs is dumped as it is. A volume PROVEN absent has nothing to
    // protect, and starting the sidecar would mint an empty database whose
    // dump would pose as the safety copy.
    let fenced = false;
    const fenceOwner = fleetBackup.newFenceOwner('reseed');
    try {
      if (!opts.dumpDone) {
        const volState = await dockerVolumeState(fleetDb.volume);
        if (volState === 'unknown') throw new Error('could not verify the database volume (docker did not answer), so nothing was destroyed; retry');
        if (volState === 'exists') {
          const reminted = await remintedVolumeRefusal(fleetDb);
          if (reminted) throw new Error(`nothing was destroyed: ${reminted}`);
          const started = await containerManager.startFleetDbSidecar(instance.id, { retireRetry: true, handedOver: true, fence: fenceOwner });
          if (!started.success) {
            const note = started.fence === 'volume' ? fleetBackup.keptLaneFence(instance.id, fleetDb, 'a re-seed', RESEED_LIFT_REMEDY, true)
              : started.fence === 'files' ? await liftFenceLeftStanding(instance.id, fleetDb, fenceOwner, 'a re-seed', RESEED_LIFT_REMEDY) : '';
            throw new Error(`${started.mount ? 'no safety dump was taken' : 'the database did not come up for the safety dump'}, so nothing was destroyed: ${started.error}${note}`);
          }
          const dump = await fleetBackup.fencedSafetyDump(instance, 'pre-reseed-', 'a re-seed', RESEED_LIFT_REMEDY, fenceOwner, started.fence);
          if (!dump.success) throw new Error(`the safety dump failed, so nothing was destroyed: ${dump.error}`);
          fenced = true;
          ctx.safetyDump = dump.file;
          saveSeedOrHold(instance.id, { safetyDump: dump.file });
        }
      }
      if (!opts.dumpDone && fenced) {
        const foreign = await reseedIdentityRefusal(instance, fleetDb, own.login, main.app.user, main.fp);
        if (foreign) throw new RejoinRefused(`${foreign.why}; nothing was destroyed${foreign.ways ? `. ${foreign.ways}` : ''}`, foreign.again !== false);
      }
      // Re-check just before the destructive step: the dump above can take
      // minutes, and a store that corrupted meanwhile would make the pins
      // retire below throw AFTER the database was destroyed.
      if (envManager.getEnvVarsWithStatus(instance.id).corrupt) {
        throw new Error('the env store corrupted while the safety dump ran (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); nothing was destroyed - restore it and retry');
      }
      // At the old main's own address: a rejoin without an address keeps that pair for a later one with it.
      await keepServedPair(instance.id, fleetDb.replication?.certHost ?? record.publicHost, { container: fleetDb.containerName, volume: fleetDb.volume }, main.fp);
      // The dump above takes minutes, so a cancel filed during it is honoured
      // here, with the sidecar running and the record intact.
      throwIfCancelled(instance.id);
      const noticeFile = fleetBackup.shownRestoreNoticeFile(instance.id);
      const retired = await containerManager.retireFleetDbSidecar(instance.id, rejoin);
      if (retired.success) {
        fleetBackup.forgetRestoreNotice(instance.id);
        if (noticeFile) ctx.noticeFile = noticeFile;
      }
      if (!retired.success) {
        if (retired.volumeRemoved) {
          fenced = false;
          saveSeedOrHold(instance.id, { committed: true });
        }
        throw new Error(`could not retire the stale database: ${retired.error}`);
      }
    } catch (err) {
      if (fenced) {
        const note = await liftFenceLeftStanding(instance.id, fleetDb, fenceOwner, 'a re-seed', RESEED_LIFT_REMEDY);
        if (note && err instanceof Error && !(err instanceof SeedCancelled)) err.message += note;
      }
      throw err;
    }
    // Committed once the retire reports the volume gone: a retire that refuses
    // before it touches the volume leaves everything in place, and a cancel
    // filed there must not claim the database is gone.
    saveSeedOrHold(instance.id, { committed: true });
    // BEFORE the seed: if the seed then fails, the instance has no database
    // until the operator acts, which beats staying pinned to a database that
    // was just deleted.
    const pins = retireFleetDbEnvPins(instance.id, true);
    if (pins.unedited.length > 0) console.error(`[FleetReplica] ${instance.id}: ${uneditedPinsWarning(pins.unedited)}`);
    if (pins.unretired.length > 0) {
      saveSeedOrHold(instance.id, { pinsUnretired: pins.unretired.map(p => p.key) });
      throw new Error(unretiredPinsText(pins.unretired));
    }
  };
  // The reads above can take minutes, and a migration or a removal can begin meanwhile.
  const late = openOperationRefusal(instance.id);
  if (late) return late;
  const heldBack = opts.held?.();
  if (heldBack) return { success: false, error: heldBack };
  // Held across the whole run, the way decommission holds it: the dump, the
  // retire and the seed take minutes, and a restore or the scheduled dump
  // interleaving with the wipe is what the slot exists to prevent. The lane's
  // own pre-reseed dump does not claim it. The slot is released whenever the
  // start does not hand the run to the op lock.
  if (!fleetBackupGuards.claimFleetBackupBusy(instance.id)) {
    return { success: false, error: containerManager.isShuttingDown() ? containerManager.SHUTDOWN_REFUSAL : 'A backup or restore operation is in progress on this database - wait for it to finish' };
  }
  let started: { success: boolean; error?: string };
  try {
    started = startProvisioning(instance, record, intake, 'reseed-stale-primary', { preflight, onSettled: () => fleetBackupGuards.releaseFleetBackupBusy(instance.id), confirmVolume, joinText: joinCode });
  } catch (err) {
    fleetBackupGuards.releaseFleetBackupBusy(instance.id);
    throw err;
  }
  if (!started.success) {
    fleetBackupGuards.releaseFleetBackupBusy(instance.id);
    return started;
  }
  recordRejoinStarted(instance.id, { ...record, primaryFp: main.fp });
  return { success: true, started: true };
}

/** What an open migration (this bot's, or another's on its database) or an unfinished Start on a new database or Put back refuses of a re-seed. */
export const openOperationRefusal = (botId: string, laneOver = false): { success: false; error: string } | null =>
  (laneOver ? null : containerManager.migrateRefusal(botId, 'db')) ?? containerManager.keptOpRefusal(botId, 'db') ?? containerManager.migrationHoldRefusal(botId);

/**
 * A rebuild that runs ends the mark that one is owed, a Cancel of an earlier one, and the recorded reason why one did not
 * run; after a planned move it keeps its start, from which the switch check counts, and a rebuild onto another main than
 * the move's target changes nothing. It goes on when that cannot be saved.
 */
function recordRejoinStarted(botId: string, target: RejoinTarget): void {
  const bot = containerManager.getBot(botId);
  const handover = bot?.fleetDb?.handover;
  if (!handover) return;
  const { rejoinError, rejoinOwed, rejoinCancelledAt, ...kept } = handover;
  const planned = handover.mode === 'stream';
  if (planned && !plannedRejoin(botId, target)) return;
  if (!planned && !rejoinError && !rejoinOwed) return;
  try {
    containerManager.updateInstanceFleetDbSwitch(botId, { handover: planned ? { ...kept, rejoinTriedAt: Date.now() } : kept });
  } catch (err) {
    console.warn(rejoinError || rejoinOwed || rejoinCancelledAt
      ? `[Switch] ${bot!.displayName}: the rebuild as a copy started, but the record that it had not started could not be removed (${errorText(err)})`
      : `[Switch] ${bot!.displayName}: the rebuild as a copy started, but the time of its start could not be recorded (${errorText(err)})`);
  }
}

type RejoinTarget = Pick<FleetReplicaSeedRecord, 'primaryHost' | 'primaryPort' | 'primaryFp'>;

/** The hand-over whose rebuild the switch check starts by itself; null when a rebuild onto `target` is not that one. */
function plannedRejoin(botId: string, target: RejoinTarget): FleetDbHandover | null {
  const h = containerManager.getBot(botId)?.fleetDb?.handover;
  if (!h || h.mode !== 'stream' || h.phase !== 'stopped' || handoverNoAddress(h) || !h.host || !h.port) return null;
  return handedTo(h, target) ? h : null;
}

/** Whether a hand-over went to this main, known by its address or its certificate. */
function handedTo(h: FleetDbHandover, target: RejoinTarget): boolean {
  return (!!h.host && !!h.port && sameAddress({ host: h.host, port: h.port }, { host: target.primaryHost, port: target.primaryPort }))
    || (!!h.cert && !!target.primaryFp && rowFp({ cert: h.cert }) === target.primaryFp);
}

/** A planned move's rebuild that broke off with the old database still on record: the reason, and the time from which the switch check counts to its next try. */
function recordRejoinStopped(botId: string, target: RejoinTarget, reason: string, again = true): void {
  const h = plannedRejoin(botId, target);
  const bot = containerManager.getBot(botId);
  if (!h || h.rejoinCancelledAt || bot?.fleetDb?.retiringAt) return;
  const name = bot!.displayName;
  const rejoinError = `Rebuilding this machine as a copy of ${h.machine || h.host} stopped: ${/[.?!]$/.test(reason) ? reason : `${reason}.`} The manager tries again in 30 minutes${again ? ', or press Rejoin as a copy' : ''}.`;
  console.warn(`[Switch] ${name}: ${rejoinError}`);
  try {
    containerManager.updateInstanceFleetDbSwitch(botId, { handover: { ...h, rejoinTriedAt: Date.now(), rejoinError } });
  } catch (err) {
    console.warn(`[Switch] ${name}: that the rebuild as a copy stopped could not be recorded (${errorText(err)})`);
  }
}

/** The hand-over record with the operator's Cancel of its rebuild; undefined when this seed is not such a rebuild. */
function cancelledRejoin(botId: string, seed: FleetReplicaSeedRecord): FleetDbHandover | undefined {
  const h = seed.purpose === 'reseed-stale-primary' ? plannedRejoin(botId, seed) : null;
  if (!h) return undefined;
  const { rejoinError: _ended, ...kept } = h;
  return { ...kept, rejoinCancelledAt: new Date().toISOString() };
}

/** A rebuild that the comparison of the two databases refused; `again`: whether a further press can pass while both stay as they are. */
class RejoinRefused extends Error {
  constructor(message: string, readonly again: boolean) {
    super(message);
  }
}
type Foreign = { why: string; ways?: string; again?: false };
const because = (why: string | null): Foreign | null => (why === null ? null : { why });

/**
 * Why the pasted primary must not replace this stale copy: a primary that took over from this machine is a physical
 * copy of it (the same system id) on a later timeline. A different cluster or a lower timeline is refused, and so is
 * an identity that could not be read on either side. Null when the two match. The receiver of this machine's push is
 * another cluster: its code must name this bot's database and role, and it must answer as a main at or above the push's
 * generation that holds the push's received row. Either is refused while a push runs or broke off in it.
 */
async function reseedIdentityRefusal(instance: InstanceConfig, fleetDb: NonNullable<InstanceConfig['fleetDb']>, dsn: ParsedDsn, appUser: string, fp?: string): Promise<Foreign | null> {
  const compared: RejoinTarget = { primaryHost: dsn.host, primaryPort: dsn.port, primaryFp: fp };
  const push = fleetDb.handover;
  if (push?.mode === 'push' && push.host?.toLowerCase() === dsn.host.toLowerCase() && push.port === dsn.port) {
    if (dsn.db !== fleetDb.db || appUser !== fleetDb.user) return because(`the join code names the database ${dsn.db} and the role ${appUser}, and this bot's are ${fleetDb.db} and ${fleetDb.user}`);
    if (push.generation === undefined || !push.pushId) return because("the record of the push holds no generation or no push id, so the manager can't confirm that it finished there");
    return because(await pushReceiverRefusal(instance, dsn, push.generation, push.pushId) ?? await openPushRefusal(instance, dsn));
  }
  const local = await new Promise<{ ok: boolean; out: string }>(resolve => {
    execFileGuarded('docker', dbLogin.clusterPsql(fleetDb.containerName, 'SELECT (SELECT system_identifier FROM pg_control_system()), (SELECT timeline_id FROM pg_control_checkpoint())').args,
      { timeout: PROBE_TIMEOUT_MS }, (err, stdout, stderr) => resolve({ ok: !err, out: err ? String(stderr || err.message) : String(stdout) }));
  });
  const [localId, localTl] = local.ok ? local.out.trim().split('|') : ['', ''];
  if (!/^\d+$/.test(localId) || !/^\d+$/.test(localTl)) {
    return because(`this database's identity could not be read (${local.out.trim().split('\n').pop() || 'no answer'}), so it cannot be compared with the pasted primary's`);
  }
  const probeName = primaryProbeContainerName(instance);
  await dockerRmForce(probeName);
  const ident = await runPrimaryClient(probeName, dsn, [`${hostCertPathFor(instance.id)}:/primary-ca.crt:ro`], 'psql',
    ['-X', `${seedDsnFor(dsn)}&replication=true`, '-Atc', 'IDENTIFY_SYSTEM'], PROBE_TIMEOUT_MS);
  const [primaryId, primaryTl] = ident.ok ? ident.stdout.trim().split('|') : ['', ''];
  if (!/^\d+$/.test(primaryId) || !/^\d+$/.test(primaryTl)) {
    const reason = (keptLines(ident.stderr)[0] || 'no answer').split(dsn.password).join('***');
    return because(`the pasted primary's identity could not be read (${reason}), so it cannot be compared with this database's`);
  }
  if (primaryId !== localId) {
    const { follow } = await comparedWays(instance, compared);
    return { why: `the pasted primary's database (system id ${primaryId}) is not a copy of this one (system id ${localId}), so it did not take over from this machine`, ways: `Paste the join code of the machine that took over${follow ? `, or, to follow the pasted primary, ${follow.text}` : ''}`, again: false };
  }
  if (Number(primaryTl) < Number(localTl)) {
    const { follow, stay, closed } = await comparedWays(instance, compared);
    const ways = [...(follow ? [`to follow that main, ${follow.text}`] : []), ...(stay ? [`to keep this database, ${stay.text}`] : [])].join('; ');
    return { why: `the pasted primary is on timeline ${primaryTl}, below this database's timeline ${localTl}: this copy was promoted after the two parted and may hold the newer writes`, ways: ucFirst(ways || closed), again: false };
  }
  return because(await openPushRefusal(instance, dsn));
}

/** The ways on once the comparison refused the rejoin: a Cancel of a hand-over to the compared main is left out, since that machine was found to be the main. */
async function comparedWays(instance: InstanceConfig, compared: RejoinTarget): Promise<import('./fleetSwitch').Ways> {
  const now = containerManager.getBot(instance.id) ?? instance;
  const h = now.fleetDb?.handover;
  // Imported here: fleetSwitch imports this module.
  return (await import('./fleetSwitch')).waysOn(now, { noRejoin: true, noCancel: !!h && handedTo(h, compared), laneOver: true });
}

async function pushReceiverRefusal(instance: InstanceConfig, dsn: ParsedDsn, target: number, pushId: string): Promise<string | null> {
  const probeName = primaryProbeContainerName(instance);
  await dockerRmForce(probeName);
  const r = await runPrimaryClient(probeName, dsn, [`${hostCertPathFor(instance.id)}:/primary-ca.crt:ro`], 'psql',
    ['-X', seedDsnFor(dsn), '-v', 'ON_ERROR_STOP=1', '-At', '-c', PEER_RECOVERY_SQL, '-c', GEN_READ_SQL, '-c', pushReceivedSql(pushId)], PROBE_TIMEOUT_MS);
  const [recovery, line, count] = r.ok ? r.stdout.trim().split('\n').map(l => l.trim()) : [];
  const gen = parseGenRow(line ?? '');
  if ((recovery !== 'true' && recovery !== 'false') || gen === undefined || !/^\d+$/.test(count ?? '')) {
    const reason = (keptLines(r.stderr)[0] || 'no answer').split(dsn.password).join('***');
    return `the generation and the record of the push could not be read in the database this machine pushed to (${reason}), so the manager can't confirm that it took over as the main`;
  }
  if (recovery === 'true') return 'the database this machine pushed to follows another database now, so it is not the main';
  const generation = gen?.generation ?? 0;
  if (generation < target) return `the database this machine pushed to holds generation ${generation}, below the ${target} the push writes, so it did not take over as the main`;
  return Number(count) > 0 ? null : `the database this machine pushed to holds generation ${generation}, but no record that the push finished there, so the manager can't confirm that it holds this machine's data`;
}

/**
 * Why a database must not be copied over this machine's: a push runs or broke off in it (pushOpenOf), or that could not
 * be read. Null otherwise. The mark is read on `postgres` first, the bot's database only beside a mark.
 */
async function openPushRefusal(instance: InstanceConfig, dsn: ParsedDsn): Promise<string | null> {
  const ask = async (db: string, sql: string) => {
    const probeName = primaryProbeContainerName(instance);
    await dockerRmForce(probeName);
    return runPrimaryClient(probeName, dsn, [`${hostCertPathFor(instance.id)}:/primary-ca.crt:ro`], 'psql',
      ['-X', seedDsnFor({ ...dsn, db }), '-v', 'ON_ERROR_STOP=1', '-Atc', sql], PROBE_TIMEOUT_MS);
  };
  const mark = await ask('postgres', RECEIVE_MARK_LINE_SQL);
  // No table, or a schema no Receive opened to other logins: no Receive ever wrote a mark there.
  if (!mark.ok && !mark.timedOut && (missingTable(mark.stderr) || /permission denied for schema smdb_manager/.test(mark.stderr))) return null;
  const none = mark.ok && pushOpenOf(mark.stdout, undefined) === false;
  const last = !mark.ok || none ? mark : await ask(dsn.db, PUSH_FACTS_SQL);
  const open = none ? false : mark.ok && last.ok ? pushOpenOf(mark.stdout, parsePushFacts(last.stdout)) : null;
  if (open === null) {
    const reason = (last.timedOut ? 'no answer' : keptLines(last.stderr)[0] || (last.ok ? 'its answer is not one the manager reads' : 'no answer')).split(dsn.password).join('***');
    return `whether the database at ${dsn.host}:${dsn.port} holds a push that did not finish could not be read (${reason}), so the manager can't confirm that it holds the bot's whole data`;
  }
  return open ? `the database at ${dsn.host}:${dsn.port} ${RECEIVING}, so it may not hold the bot's whole data. It can be copied once a push finishes there or a dump is restored there` : null;
}

/** Before a first live copy or a re-seed of one deletes or copies anything: no push runs or broke off in the source. */
async function assertNoOpenPush(instance: InstanceConfig, ctx: SeedRunContext): Promise<void> {
  const refused = await openPushRefusal(instance, ctx.login!);
  if (refused) throw new Error(`${refused}; this run copied and deleted nothing`);
}

// A re-seed or a decommission run again takes a fence over and deletes the database; it never lifts the fence.
const RESEED_LIFT_REMEDY = fleetBackupGuards.destroyLaneWayOut('reseed');
const RESEED_BUSY_REFUSAL = "A dump, restore or replication change is running on this instance's database, so the re-seed was refused and nothing was changed; wait for it to finish, then re-seed again";

/**
 * Lift a lane's write fence after its destroy was refused. The volume is asked
 * first: the lift's fallback mounts the volume, which would mint one that the
 * refused destroy had already removed.
 */
async function liftFenceLeftStanding(botId: string, fleetDb: NonNullable<InstanceConfig['fleetDb']>, owner: string, lane: string, remedy: string): Promise<string> {
  const volState = await dockerVolumeState(fleetDb.volume);
  if (volState === 'absent') return '';
  if (volState === 'unknown') return FENCE_UNCONFIRMED;
  return fleetBackup.liftLaneFence(botId, fleetDb, owner, lane, remedy);
}

const FENCE_UNCONFIRMED = "; whether the database is still fenced (read-only or refusing the bot's connections) could not be confirmed (docker did not answer)";

/**
 * A database a recorded move had stopped, started by a decommission that could not read its fence back: stopped again,
 * then the fence is removed from its volume. When the stop is not confirmed, or the volume held a fence before this run
 * or may have (keepFence), the fence stays.
 */
async function stopMovedAgain(botId: string, fleetDb: NonNullable<InstanceConfig['fleetDb']>, owner: string, remedy: string, keepFence: boolean): Promise<string> {
  const name = fleetDb.containerName;
  const stop = await containerManager.stopContainerOutcome(name, 60);
  const kept = () => fleetBackup.keptLaneFence(botId, fleetDb, 'a decommission', remedy, 'move');
  if (!stop.ok) return `; stopping the container ${name}, which this start brought up, failed (${stop.error}), so it ${stop.stillRuns ? 'still runs' : 'may still run'}, and the manager can't confirm that the write fence is in force on it${kept()}`;
  const stopped = `; the container ${name}, which this start brought up, was stopped again`;
  if (keepFence) return `${stopped}${kept()}`;
  const strip = await fleetBackup.stripStartFenceFromVolume(fleetDb, owner);
  return `${stopped}; ${strip.text}${strip.removed ? '' : kept()}`;
}

/** After a teardown that failed under a recorded move: the fence is left on, and the clause says what the volume's state lets it say. */
async function keptAfterTeardown(botId: string, fleetDb: NonNullable<InstanceConfig['fleetDb']>, remedy: string): Promise<string> {
  const volState = await dockerVolumeState(fleetDb.volume);
  return volState === 'exists' ? fleetBackup.keptLaneFence(botId, fleetDb, 'a decommission', remedy, 'move') : volState === 'absent' ? '' : FENCE_UNCONFIRMED;
}

/**
 * Destroy this instance's managed fleet database (PLAN_REPLICATION 20.13
 * [Decommission]; design ruled 2026-09-01: DUMP-GATED DESTROY). "Is it still
 * in use?" proved unanswerable by enumerating consumers five review rounds
 * running (the B4m-2a record), so no app fact gates anything here. The ONLY
 * permit is a fresh pre-decommission dump, taken under the write fence, that
 * SUCCEEDS: a wrong click then costs downtime, not data, because the dump
 * restores through the restore lane into a re-provisioned sidecar. Only a server that answers under that fence that it
 * holds no database at all (`noDatabase`) needs none. The refusals below are the manager's OWN records exclusively.
 */
export async function decommissionFleetDb(
  botId: string
): Promise<{ success: boolean; error?: string; dumpFile?: string; noDatabase?: true; warning?: string; envNote?: string }> {
  try {
    // The bot op lock is held for the whole lane so a concurrent Start cannot
    // boot the instance onto the database mid-destroy; the guards re-read a
    // fresh snapshot INSIDE the lock, since callers hold a stale one.
    return await containerManager.withExternalBotOp(botId, 'decommission', async () => {
      const instance = containerManager.getBot(botId);
      if (!instance?.fleetDb) return { success: false, error: (!instance && containerManager.operationFault()) || 'This instance hosts no managed fleet database' };
      const refused = decommissionRefusal(instance);
      if (refused) return refused;
      // The status record can lie after a compose down that failed but still
      // reported success, so ask docker itself. The probe excludes the
      // sidecar by exact record name, so a retry with the database running
      // alone still passes.
      const liveContainers = await containerManager.runningNonSidecarContainers(instance.id);
      if (liveContainers === null) {
        return { success: false, error: 'Could not verify that this instance is fully stopped (docker did not answer) - try again' };
      }
      if (liveContainers.length > 0) {
        return { success: false, error: `Docker still runs ${liveContainers.join(', ')} of this instance, which can use this database: stop the instance, then decommission again. Nothing was destroyed` };
      }
      if (!fleetBackupGuards.claimFleetBackupBusy(instance.id)) {
        return { success: false, error: containerManager.isShuttingDown() ? containerManager.SHUTDOWN_REFUSAL : 'A backup or restore operation is in progress on this database - wait for it to finish' };
      }
      try {
        const h = instance.fleetDb.handover;
        if (h?.mode === 'push' && h.phase !== 'done') {
          // Imported here: fleetSwitch imports this module.
          const steps = await (await import('./fleetSwitch')).stopPushSteps(instance);
          if (steps) return { success: false, error: `The manager can't confirm that the push to ${h.machine || 'another machine'} stopped (${steps}), so the database was not decommissioned and nothing was destroyed; press Decommission again` };
        }
        // A volume PROVEN absent has nothing to protect, and starting the
        // sidecar would MINT a fresh empty database whose dump would then
        // pose as the safety copy (a partial earlier attempt destroys the
        // volume before the compose strip). Only then is the dump skipped;
        // that earlier attempt's real dump is already in the backups list.
        // An unanswerable probe refuses: skipping the gate on a guess is the
        // destroy-without-dump hole this whole design exists to close.
        let dumpFile: string | undefined;
        let noDatabase = false;
        let keepFence = false;
        const dbName = instance.fleetDb.db;
        const moved = !!instance.fleetDb.handover;
        const inVolume = moved ? 'move' : true;
        const remedy = fleetBackup.decommissionRemedy(instance);
        const fenceOwner = fleetBackup.newFenceOwner('decommission');
        const volState = await dockerVolumeState(instance.fleetDb.volume);
        if (volState === 'unknown') {
          return { success: false, error: 'Refused, nothing was destroyed: could not verify the database volume (docker did not answer) - try again' };
        }
        if (volState === 'exists') {
          const reminted = await remintedVolumeRefusal(instance.fleetDb);
          if (reminted) return { success: false, error: `Refused, nothing was destroyed: ${reminted}` };
          // The permit. A database that was stopped with the bot comes back
          // up alone to be dumped; one that runs is dumped as it is.
          // Under the write fence from its first connection, so a writer this manager cannot see (another machine's
          // worker) cannot land a row the dump misses.
          // Under a recorded move the fence is lifted only from a database that ran open before this run wrote anything.
          const before = moved ? await fleetBackup.fenceBefore(instance.fleetDb) : 'open';
          keepFence = before !== 'open';
          const started = await containerManager.startFleetDbSidecar(instance.id, { retireRetry: true, handedOver: true, fence: fenceOwner, keepFence: before === 'closed' });
          if (!started.success) {
            const stopAgain = moved && started.fence === 'files' && started.ran === false;
            const note = started.fence === 'volume' ? fleetBackup.keptLaneFence(instance.id, instance.fleetDb, 'a decommission', remedy, inVolume)
              : stopAgain ? await stopMovedAgain(instance.id, instance.fleetDb, fenceOwner, remedy, before === 'closed')
              : started.fence !== 'files' ? ''
              : keepFence ? fleetBackup.keptUnprovenFence(instance.id, instance.fleetDb, 'a decommission', remedy, 'was written into its volume but not read back in force')
              : await liftFenceLeftStanding(instance.id, instance.fleetDb, fenceOwner, 'a decommission', remedy);
            return { success: false, error: `Refused, nothing was destroyed: ${started.mount ? 'no dump was taken' : 'the database did not come up for the pre-decommission dump'}: ${started.error}${note}${started.containerTold || stopAgain ? '' : '. If its container started, it was left running alone for inspection'}` };
          }
          const dump = await fleetBackup.fencedSafetyDump(instance, 'pre-decommission-', 'a decommission', remedy, fenceOwner, started.fence, { missingOk: true, keepFence });
          if (!dump.success) {
            return { success: false, error: `Refused, nothing was destroyed: ${dump.noDump ? '' : 'the pre-decommission dump failed: '}${dump.error}. The database was left running alone for inspection` };
          }
          if ('missing' in dump) noDatabase = true;
          else dumpFile = dump.file;
        }

        const retired = await containerManager.retireFleetDbSidecar(instance.id);
        if (!retired.success) {
          const note = !(dumpFile || noDatabase) || retired.volumeRemoved ? ''
            : keepFence ? await keptAfterTeardown(instance.id, instance.fleetDb, remedy)
            : await liftFenceLeftStanding(instance.id, instance.fleetDb, fenceOwner, 'a decommission', remedy);
          const lead = dumpFile ? `The safety dump succeeded (${dumpFile}) but the teardown failed`
            : noDatabase ? 'The server holds no database of that name, so there was nothing to dump, but the teardown failed' : 'The teardown failed';
          return { success: false, error: `${lead}: ${retired.error}${note}`, dumpFile };
        }
        let warning: string | undefined;
        let envNote: string | undefined;
        try {
          const pins = retireFleetDbEnvPins(instance.id);
          envNote = removedEnvNote(instance.id, pins.removed, pins.allGone);
          const parts = [
            ...(pins.unedited.length > 0 ? [uneditedPinsWarning(pins.unedited)] : []),
            ...(pins.unretired.length > 0 ? [`The database env pins ${pins.unretired.map(p => p.key).join(', ')} could not be removed (${pins.unretired[0].error}); delete them in the Env editor`] : []),
          ];
          if (parts.length > 0) warning = parts.join('. ');
        } catch (err) {
          // The database is already destroyed and the dump kept: a pins
          // failure must not read as a refusal. Leftover pins only mean a
          // later rebuild re-mints a recorded empty sidecar.
          console.error(`[FleetReplica] Decommissioned ${instance.id} but failed to retire its env pins:`, err);
          warning = `The database env pins could not be removed: ${String((err as Error)?.message || err)}`;
        }
        if (warning) console.error(`[FleetReplica] ${instance.id}: ${warning}`);
        fleetBackup.clearClaimFloor(instance.id);
        fleetBackup.forgetRestoreNotice(instance.id);
        if (noDatabase) console.log(`[FleetReplica] ${instance.id}: decommissioned with no dump, since the server held no database named ${dbName}`);
        return { success: true, dumpFile, ...(noDatabase ? { noDatabase: true as const } : {}), ...(warning ? { warning } : {}), ...(envNote ? { envNote } : {}) };
      } finally {
        fleetBackupGuards.releaseFleetBackupBusy(instance.id);
      }
    });
  } catch (err) {
    return { success: false, error: String((err as Error)?.message || err) };
  }
}

/**
 * Bind sources of every container this instance owns, as the HOST daemon sees
 * them, forward-slashed. The bot-id label is stamped on every service the
 * manager authors, so this still finds them after a rename that the container
 * names have not caught up with.
 */
function instanceBindSources(botId: string): Promise<string[]> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['ps', '-a', '--filter', `label=bot-id=${botId}`, '--format', '{{.Names}}'], { timeout: EXEC_TIMEOUT_MS }, (listErr, listOut) => {
      const names = listErr ? [] : String(listOut).split('\n').map(line => line.trim()).filter(Boolean);
      if (!names.length) return resolve([]);
      const format = '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}{{println}}{{end}}{{end}}';
      // The error is deliberately ignored: a name that vanished between the two
      // calls exits non-zero while docker still prints every container it did
      // resolve, and a container that is gone mounts nothing, so that output is
      // complete. A daemon that cannot answer at all prints nothing and the
      // caller falls back on an empty list either way.
      execFileGuarded('docker', ['inspect', '--format', format, ...names], { timeout: EXEC_TIMEOUT_MS }, (_inspectErr, inspectOut) => {
        resolve(String(inspectOut)
          .split('\n')
          .map(line => line.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
          .filter(Boolean));
      });
    });
  });
}

/**
 * This instance's data directory, in the path space THIS process reads from.
 * The deployed containers are the only witness that survives a rename or a
 * deployment-mode flip, so their binds decide; the per-mode convention answers
 * only when no container exists to ask. Docker reports HOST paths, which reach
 * the manager at its own mount points, so a source that cannot be translated
 * back is discarded rather than guessed at, and so is an ambiguous one.
 */
export async function instanceDataDir(instance: InstanceConfig): Promise<string> {
  const ownDataBind = `${containerManager.hostBotDirFor(instance.id)}/data`;
  const appData = `${DATA_ROOT}/AppData/`;
  const resolved = new Set<string>();
  for (const source of await instanceBindSources(instance.id)) {
    // The app's data dir is the one bind whose source ends in `data`: the
    // container side cannot tell them apart, since a shipped gateway mounts
    // its own config at /data too.
    if (path.posix.basename(source) !== 'data') continue;
    if (source === ownDataBind) resolved.add(getDataPath(instance.id));
    else if (source.startsWith(appData)) resolved.add(source);
  }
  if (resolved.size === 1) return resolved.values().next().value as string;
  return (await getDeploymentMode()) === 'casaos'
    ? path.posix.join(appData, instance.sanitizedName, 'data')
    : getDataPath(instance.id);
}

/**
 * The fleet database URL, for an instance whose manager env store has
 * none. The manager does not hold the URL here: the bot persists it in its
 * OWN env file (declared as
 * companionDb.appEnvFile, ruling F1: the file read serves exactly the flows
 * where the app is stopped and no hook can answer), so that file is the only
 * place this machine's copy of the fleet credentials exists. An unparseable
 * value refuses (returns null) rather than guessing.
 */
function fleetUrlFromBotEnv(dataDir: string, db: CompanionDbSpec): string | null {
  if (!db.appEnvFile) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dataDir, db.appEnvFile), 'utf-8');
  } catch {
    return null;
  }
  const keyLine = new RegExp(`^\\s*${db.env.url}\\s*=\\s*(.*)$`);
  for (const line of raw.split('\n')) {
    const match = keyLine.exec(line);
    if (!match) continue;
    const value = match[1].trim().replace(/^["']|["']$/g, '');
    try {
      if (decodeURIComponent(new URL(value).password)) return value;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Adopt a promoted standby as this machine's fleet database
 * (PLAN_REPLICATION.md Stage 5). This is the other half of the stale-primary
 * re-seed: after a pair promotion the bot serves its local copy, but the
 * manager still files it as somebody else's standby, so the machine that just
 * became the primary offers no replication surface and cannot hand out the
 * copy block the old machine needs. Without this, the re-seed has no source.
 *
 * Enabling replication straight away is not an extra: it mints the slot a
 * pg_basebackup needs, files this machine's endpoint as the public form
 * (the bot already repointed itself through /data/.env, so the manager's copy
 * was the stale one), and is what keeps a rebuild recognising the sidecar as
 * managed rather than external.
 */
export async function adoptPromotedReplica(
  instance: InstanceConfig,
  opts: { op?: string; alone?: boolean; restoreNotice?: InstanceConfig['fleetRestoreError']; formerMain?: { machine: string; generation: number; code?: string } } = {},
): Promise<{ success: boolean; error?: string; restartRequired?: boolean; alone?: boolean; flipped?: boolean; addresses?: AddressesOutcome }> {
  const rec = instance.fleetDbReplica;
  if (!rec) return { success: false, error: 'This instance has no standby to adopt' };
  if (instance.fleetDb) return { success: false, error: 'This instance already hosts a fleet database' };
  if (seedRunning(instance.id)) return { success: false, error: 'Provisioning is running; wait for it to finish' };
  const busyOp = containerManager.isBotBusy(instance.id);
  if (busyOp && busyOp !== opts.op) return { success: false, error: `Operation '${busyOp}' is running on this instance; wait for it to finish` };

  // The pre-field gate first, with the real remedy: the status probe cannot
  // even run for such a record, and "start the instance" would be a lie.
  if (!rec.user || !rec.db) {
    return { success: false, error: 'This standby record predates identity stamping; retire and re-provision the standby before adopting' };
  }
  const alone = !rec.publicHost || !rec.hostPort;
  if (alone && !opts.alone) {
    return { success: false, error: 'This copy was set up without an address for other machines, so it cannot become their main. A machine that cannot open a port can be the main only when it runs alone.' };
  }
  const publicHost = rec.publicHost ?? '';
  const hostPort = rec.hostPort ?? 0;
  const status = await getFleetReplicaStatus(instance);
  if (!status.live) {
    return { success: false, error: `Could not read the standby container (${status.probeError || 'no output'}), so it cannot be verified for adoption; try again` };
  }
  if (!status.live.running) {
    return { success: false, error: 'The standby container is not running, so it cannot be adopted; start the instance first' };
  }
  // Adopting a copy that still follows somebody would file a standby as a
  // primary and invite a second Enable to fork the pair.
  if (status.live.inRecovery !== false) {
    return { success: false, error: 'This copy still follows a primary, so it is not this machine\'s database; only a copy that no longer follows a primary can be adopted' };
  }

  const db = findAppCapabilities(instance.sourceUrl)?.companionDb;
  if (!db) return { success: false, error: 'This app declares no managed database companion' };

  // BEFORE the record flip: a corrupt store would make the env write below
  // throw after the standby record is already consumed, leaving a half-done
  // adopt no lane can finish. Refusing here keeps the adopt retryable.
  if (envManager.getEnvVarsWithStatus(instance.id).corrupt) {
    return { success: false, error: 'The env store for this instance cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it before adopting' };
  }

  // A worker's manager env store carries no database URL, so the managed-lane
  // checks (and the password enableFleetReplication needs) have nothing to read
  // until this instance is filed like any other database host.
  const dataDir = await instanceDataDir(instance);
  // Naming the file keeps a wrong data dir apart from a genuinely absent
  // credential: the two read identically from the outside.
  const appEnvFile = db.appEnvFile ? path.posix.join(dataDir, db.appEnvFile) : 'no app env file is declared';
  const candidates = adoptPasswordCandidates(instance, rec, db, dataDir);
  if (candidates.length === 0) {
    return { success: false, error: `Could not recover the fleet database credentials from this instance (no join code is kept, and neither the manager env nor ${appEnvFile} carries a database URL with a password), so the database cannot be adopted` };
  }

  // A copy can carry the write fence's pg_hba lines (copied before the copy
  // sites stripped them, or a fence stood on the source); enable refuses on
  // them and they shut out every outside client. The reload before the enable
  // applies the stripped file.
  const fence = await new Promise<{ ok: boolean; stderr: string }>(resolve => {
    execFileGuarded('docker', ['exec', '-u', 'root', rec.containerName, 'sh', '-c', fleetBackup.stripCopiedFenceScript(PGDATA)], { timeout: EXEC_TIMEOUT_MS }, (err, _stdout, stderr) => {
      resolve({ ok: !err, stderr: String(stderr || err || '') });
    });
  });
  if (!fence.ok) {
    return { success: false, error: `The write fence's lines could not be removed from this copy's pg_hba.conf (${probeErrorTail(fence.stderr)}), so the standby was not adopted; nothing was changed` };
  }

  // The copy streamed as this machine's own login, whose password its primary_conninfo holds. The posture keeps the
  // certificate the seed minted for this endpoint (B6 map F30), so a handover does not invalidate the fleet's trust,
  // and gives the join login a password this machine knows.
  const credential = await readCopyCredential(rec);
  const replication = !alone
    ? { role: JOIN_LOGIN, password: crypto.randomBytes(24).toString('base64url'), hostPort, publicHost, certHost: rec.certHost }
    : undefined;
  // The container-name form, written before the record flip so a refused env
  // write leaves nothing changed: with the record flipped it is what marks the
  // sidecar MANAGED, so a rebuild landing before the enable below still keeps
  // the database in the compose. The enable keeps it and adds the public form
  // beside it (F1: same-host consumers cannot dial the public form).
  // Identity from the STAMP (rec.user/rec.db): adoption files an EXISTING
  // byte-copied cluster, whose role and database are whatever provisioning
  // stamped, not whatever the mutable per-source record says today.
  // Only a password the copy's own bot role accepts is written into the URL and the record.
  const verifier = await dbLogin.readRoleVerifier({ container: rec.containerName, user: rec.user });
  if (!verifier.ok) {
    return { success: false, error: `Could not recover the fleet database credentials from this instance: the database's password for ${rec.user} could not be read (${verifier.why}), so the database cannot be adopted; try again` };
  }
  let password: string | undefined;
  for (const c of candidates) {
    const verdict = await verifierAccepts(verifier.verifier, c, rec.user);
    if (typeof verdict === 'object') {
      return { success: false, error: `Could not recover the fleet database credentials from this instance: the database's password for ${rec.user} could not be checked (${verdict.why}), so the database cannot be adopted` };
    }
    if (verdict) { password = c; break; }
  }
  if (password === undefined) {
    return { success: false, error: `Could not recover the fleet database credentials from this instance: the database does not accept any password kept in its join code, the manager env or ${appEnvFile} for ${rec.user}, so the database cannot be adopted. Put a Database URL with this database's password into the bot's env in the Env editor, then try again` };
  }
  const envKeys = [db.env.url, ...(db.env.mode ? [db.env.mode.key] : [])];
  let envBefore: envManager.StoredKeys;
  try {
    envBefore = envManager.snapshotStoredKeys(instance.id, envKeys);
    envManager.setEnvVars(instance.id, {
      ...(db.env.mode ? { [db.env.mode.key]: db.env.mode.value } : {}),
      [db.env.url]: `postgresql://${rec.user}:${encodeURIComponent(password)}@${rec.containerName}:5432/${rec.db}?sslmode=no-verify`,
    });
  } catch (err) {
    return { success: false, error: `The database URL could not be written to the env store (${errorText(err)}), so the standby was not adopted; nothing was changed` };
  }
  // The record flip did not happen: the env store gets its keys back; null, or what was left behind.
  const putEnvBack = (): string | null => {
    try {
      envManager.restoreStoredKeys(instance.id, envBefore);
      return null;
    } catch (err) {
      return `${envKeys.join(' and ')} written for the adopt could not be put back in the env store (${errorText(err)}): set ${envKeys.length === 1 ? 'it' : 'them'} back in the Env editor before the instance next starts`;
    }
  };
  let adopted: { success: boolean; error?: string };
  try {
    adopted = containerManager.adoptFleetDbReplicaAsPrimary(instance.id, replication, opts.restoreNotice, opts.formerMain, password);
  } catch (err) {
    const left = putEnvBack();
    return { success: false, error: `The instance record could not be written (${errorText(err)}), so the standby was not adopted; ${left ?? 'nothing was changed'}` };
  }
  if (!adopted.success) {
    const left = putEnvBack();
    return left ? { success: false, error: `${adopted.error}; ${left}` } : adopted;
  }
  if (credential && credential.user === copyLogin(instance.id) && !containerManager.getBot(instance.id)?.fleetLogin?.password) {
    try {
      containerManager.updateInstanceFleetLogin(instance.id, { password: credential.password });
    } catch (err) {
      console.warn(`[FleetReplica] ${instance.id}: the password of this machine's own login, read from the copy, could not be saved (${errorText(err)}); join codes to this bot's other databases cannot be composed until a Join or Re-seed saves one`);
    }
  }
  const live = containerManager.getBot(instance.id);
  if (!live) return { success: false, flipped: true, error: `The database was adopted, but the steps after that did not run (enable replication from the Replication section): ${containerManager.faultReason('Bot not found')}` };

  // BEFORE the enable, deliberately (B6 map F18/B13): the promoted copy still
  // carries what its seed and its old primary wrote. primary_conninfo and
  // primary_slot_name are merely inert here, but an inherited armed
  // synchronous_standby_names names standbys that do not exist on THIS cluster,
  // and enable's first catalog write would hang forever behind it with docker
  // still reporting the database healthy. A read-only fence inherited the same
  // way would refuse that write outright. ALTER SYSTEM itself writes no WAL, so
  // it can always run, and the reload is what actually lifts a live wedge.
  for (const setting of ['primary_conninfo', 'primary_slot_name', 'synchronous_standby_names', 'default_transaction_read_only']) {
    const reset = await managerReplicaExec(rec.containerName, `ALTER SYSTEM RESET ${setting};`);
    if (!reset.ok) console.warn(`[FleetReplica] Could not reset ${setting} on the adopted primary: ${keptLines(reset.stderr).pop() ?? ''}`);
  }
  const reload = await managerReplicaExec(rec.containerName, 'SELECT pg_reload_conf();');
  if (!reload.ok) console.warn(`[FleetReplica] Could not reload the adopted primary's config: ${keptLines(reload.stderr).pop() ?? ''}`);
  if (alone) return { success: true, restartRequired: true, alone: true, flipped: true, addresses: await sendAddresses(instance.id) };

  const enabled = await enableFleetReplication(live, publicHost, hostPort, undefined, { dbPassword: password, offerAddresses: false, step: true });
  // One offer after the flip covers Enable's own write of the URL key too.
  const addresses = await sendAddresses(instance.id);
  if (!enabled.success) {
    // Leave the adopted record in place: the database IS this machine's now,
    // and the operator can retry Enable from the replication section. Rolling
    // the record back would hide a live primary behind a standby surface again.
    return { success: false, flipped: true, addresses, error: `The database was adopted, but enabling replication on it failed (retry from the Replication section): ${enabled.error}` };
  }
  return { success: true, restartRequired: true, flipped: true, addresses };
}

/**
 * The adopt's password candidates in the order they are tried: the kept join code's bot login, then the URLs (the
 * manager env's, then the bot's env file's) that name this machine's database, then the other URLs.
 */
function adoptPasswordCandidates(instance: InstanceConfig, rec: FleetDbReplicaRecord, db: CompanionDbSpec, dataDir: string): string[] {
  const joined = instance.fleetJoin?.code ? decodeJoinCode(instance.fleetJoin.code) : null;
  const fromCode = joined?.ok ? joined.code.app.password : '';
  const sources = [splitBackendUrls(envManager.getEnvVars(instance.id)[db.env.url])[0] ?? '', fleetUrlFromBotEnv(dataDir, db) ?? ''].filter(Boolean);
  const local = new Set([rec.containerName.toLowerCase(), `${instance.sanitizedName}-fleet-postgres`.toLowerCase()]);
  const namesThis = (url: string): boolean => {
    const first = readDatabaseUrl(url).addresses[0];
    return !!first && local.has(first.host) && first.port === 5432 && first.db === rec.db && !hasHostParam(url);
  };
  const ordered = [...sources.filter(namesThis), ...sources.filter(u => !namesThis(u))].map(u => urlPassword(u));
  return [...new Set([fromCode, ...ordered].filter((p): p is string => !!p))];
}

/** The fleet database password for an instance whose manager env holds no database URL: the bot's own env file carries it. */
export async function fleetDbPasswordFallback(instance: InstanceConfig): Promise<string | undefined> {
  const db = findAppCapabilities(instance.sourceUrl)?.companionDb;
  if (!db || (envManager.getEnvVars(instance.id)[db.env.url] || '').trim() !== '') return undefined;
  const url = fleetUrlFromBotEnv(await instanceDataDir(instance), db);
  return (url && urlPassword(url)) || undefined;
}

/** The login the seed wrote into this copy's own primary_conninfo, with its password; null when unreadable. */
async function readCopyCredential(rec: FleetDbReplicaRecord): Promise<{ user: string; password: string } | null> {
  const conf = await replicaExec(rec.containerName, ['sh', '-c', `grep '^primary_conninfo' ${PGDATA}/postgresql.auto.conf | tail -n 1`]);
  const line = conf.ok ? conf.stdout.trim() : '';
  // The value is quoted, so the first keyword follows a quote, not a space.
  const user = /(?:^|[\s'])user=([^\s']+)/.exec(line)?.[1];
  const password = /(?:^|[\s'])password=([^\s']+)/.exec(line)?.[1];
  return user && password ? { user, password } : null;
}

/**
 * Cancel the seed a runner owns (preparing or seeding: the seed container is
 * removed by name, which ends pg_basebackup and releases the op lock, and the
 * runner clears the record at its next boundary check), or dismiss a parked
 * one. Past the copy (configuring, starting) the standby is seconds from
 * serving, so the answer is "remove it afterwards", never a half-built one.
 *
 * The caller names the run it showed (startedAt, parked) and, once asked,
 * confirms the committed state the question was worded from; any difference
 * is refused or asked again, because a view can be minutes old.
 */
export interface SeedCancelRequest {
  startedAt?: number;
  parked?: boolean;
  committed?: boolean;
  confirm?: boolean;
}

export interface SeedCancelResult {
  success: boolean;
  error?: string;
  dismissed?: boolean;
  needsConfirm?: boolean;
  seed?: { startedAt: number; purpose: FleetReplicaSeedPurpose; parked: boolean; committed: boolean };
}

export async function cancelReplicaSeed(instance: InstanceConfig, request: SeedCancelRequest = {}): Promise<SeedCancelResult> {
  const bot = containerManager.getBot(instance.id);
  // A finished seed's leftovers: its record whose clear was refused, or a note. Dismiss clears them and nothing else.
  const note = seedNotes.get(instance.id);
  if (bot && request.startedAt !== undefined && seedDone(bot) && bot.fleetDbReplicaSeed?.startedAt === request.startedAt) {
    try {
      clearSeed(instance.id);
    } catch (err) {
      return { success: false, error: `The standby was provisioned, but its seed record still could not be cleared (${errorText(err)}); the manager tries the clear again every minute` };
    }
    // A note the same seed left (the Restart note) shows next, with its own Dismiss.
    return { success: true, dismissed: true };
  }
  if (bot && !bot.fleetDbReplicaSeed && note && note.startedAt === request.startedAt) {
    seedNotes.delete(instance.id);
    return { success: true, dismissed: true };
  }
  const seed = bot ? seedView(bot) : null;
  if (!seed) {
    return { success: false, error: request.startedAt === undefined ? 'No seed is running on this instance' : 'The seed this view showed is no longer on record (it finished, or was dismissed elsewhere); look again' };
  }
  const parked = seed.parked === true;
  const committed = seed.committed === true;
  const shown = { startedAt: seed.startedAt, purpose: seed.purpose, parked, committed };
  if (request.startedAt !== undefined && request.startedAt !== seed.startedAt) {
    return { success: false, error: 'A different seed run is on this instance since this view loaded; look again before cancelling or dismissing it', seed: shown };
  }
  if (request.parked !== undefined && request.parked !== parked) {
    return { success: false, error: parked ? 'The seed this view showed as running has stopped since; look again' : 'The stopped seed this view showed is running again; look again', seed: shown };
  }
  if (!parked && (seed.phase === 'configuring' || seed.phase === 'starting')) {
    return { success: false, error: 'Too late to cancel: the copy is complete and the standby is starting; remove the replica afterwards instead' };
  }
  const asks = !parked || committed;
  if (request.startedAt === undefined || (asks && (request.confirm !== true || request.committed !== committed))) {
    return { success: false, needsConfirm: true, error: await seedCancelQuestion(instance.id, seed), seed: shown };
  }
  const sweep = async (): Promise<string | null> => {
    let refused: string | null = null;
    for (const name of seedHelperNames(instance)) {
      const result = await dockerRmForce(name);
      if (!rmSettled(result)) refused = result.stderr.trim().split('\n').pop() || 'docker rm failed';
    }
    return refused;
  };
  if (parked) {
    // Best effort, unlike the live branch below: a seed container that outlived
    // its runner can only be writing into a volume the wipe already emptied and
    // no service is on, so a wedged daemon must not block clearing the record.
    // A run started during the sweep owns the record and these names.
    const stillThisRun = (): boolean => {
      const now = containerManager.getBot(instance.id);
      const viewed = now ? seedView(now) : null;
      return !!viewed && viewed.startedAt === seed.startedAt && viewed.parked === true;
    };
    for (const name of seedHelperNames(instance)) {
      if (!stillThisRun()) break;
      await dockerRmForce(name);
    }
    if (!stillThisRun()) {
      return { success: false, error: 'A new seed run started on this instance while the stopped one was being dismissed, so the new run was left as it is; look again' };
    }
    if (seed.auto === true && !seed.cancelled) {
      try {
        holdAutoRebuild(instance.id);
      } catch (err) {
        return { success: false, error: `The stopped seed was not dismissed: automatic rebuilding could not be turned off (${errorText(err)})` };
      }
    }
    if (replicaClearHeld(instance.id, seed.startedAt)) {
      try {
        clearHeldReplica(instance.id);
      } catch (err) {
        return { success: false, error: `The standby record this seed built still could not be cleared (${errorText(err)}), so the stopped seed was not dismissed; the manager tries the clear again every minute` };
      }
    }
    try {
      clearSeed(instance.id);
    } catch (err) {
      return { success: false, error: `The stopped seed record could not be cleared (${errorText(err)}), so it was not dismissed` };
    }
    return { success: true, dismissed: true };
  }
  try {
    if (seed.auto === true) holdAutoRebuild(instance.id);
    saveSeed(instance.id, { cancelRequested: true }, cancelledRejoin(instance.id, seed));
  } catch (err) {
    return { success: false, error: `The cancel could not be recorded (${errorText(err)}), so the seed runs on; nothing was changed` };
  }
  const refused = await sweep();
  // The runner may create the seed container between its boundary check and
  // the spawn; sweep once more for that window, but only while THIS run is
  // still the one on the instance: a re-seed started meanwhile owns the name.
  const cancelledRun = seed.startedAt;
  setTimeout(() => {
    const current = seedRecord(instance.id);
    if (!current || current.startedAt === cancelledRun) void sweep();
  }, 15_000).unref();
  if (refused) return { success: false, error: `Cancel is recorded and the run stops at its next step, but the seed container could not be removed: ${refused}` };
  return { success: true };
}

/** The question a Cancel or Dismiss asks, worded from the record and, for a whole copy, from its container's state now. */
async function seedCancelQuestion(botId: string, seed: FleetReplicaSeedRecord): Promise<string> {
  const instance = containerManager.getBot(botId);
  const rec = instance?.fleetDbReplica;
  const parked = seed.parked === true;
  const clearHeld = parked && replicaClearHeld(botId, seed.startedAt);
  const whole = parked && seedBuiltRecord(rec, seed) && !clearHeld;
  let tail = '';
  if (whole && rec) {
    const next = instance && joinOwed(instance) ? "pressing Join with the current main's join code on the Database screen starts its container" : 'pressing Build on its bot screen, then Apply (or Start if the instance is stopped), starts its container';
    const running = await containerRunning(rec.containerName);
    tail = running === true
      ? 'Its standby container is running. Dismissing this note keeps the copy.'
      : running === false
        ? `Its standby container is not running. Dismissing this note keeps the copy, and ${next}.`
        : `The manager can't confirm whether its standby container is running (docker did not answer). Dismissing this note keeps the copy; if the container is not running, ${next}.`;
  }
  const gone = clearHeld
    ? `The standby service did not start. Dismissing this note clears the standby record that start left; the replica volume stays.`
    : seed.purpose === 'reseed-stale-primary'
      ? (whole
        ? `This instance's own database has already been retired. The copy from the node now holding the fleet is complete. ${tail}`
        : 'This instance\'s own database has already been retired, so this instance has no copy of its database until it is re-seeded.')
      : seed.purpose === 'reseed-standby'
        ? (whole
          ? `The copy is complete. ${tail}`
          : 'The old copy has already been cleared, so this standby holds nothing usable until it is re-seeded or removed.')
        : whole
          ? `The copy is complete and kept on record. ${tail}`
          : 'The partial copy stays in the replica volume, unused; nothing else on this instance is affected.';
  const committed = seed.committed === true;
  if (parked) return `Dismiss this stopped seed?${committed ? `\n\n${gone}` : ''}`;
  return `Cancel this seed?\n\nThe copy stops at its next step.\n\n${committed ? gone : 'Nothing has been deleted by this run yet.'}`;
}

/**
 * Boot: a seed the previous manager process owned has no runner any more and
 * its pg_basebackup cannot be re-attached, so it is parked (kept for display,
 * Retry or Dismiss) and its helper containers are removed by name; a seed
 * nobody will finish only holds the volume and the primary's walsender. While
 * the list of bots cannot be read, also when it stops reading during this
 * pass, cutWork does what is left once it reads.
 */
export async function parkInterruptedReplicaSeeds(): Promise<void> {
  const bots = containerManager.listedBots();
  if (!bots) { cutWork.waitForList(CUT_SEEDS); return; }
  let passed = false;
  try {
    for (const instance of bots) await parkCutSeed(instance);
    passed = true;
  } finally {
    const now = containerManager.listedBots();
    // No request is served yet, so a seed still unparked is one the list hid from this pass, even if it reads again.
    if (!now || (passed && now.some(b => cutSeedOf(b)))) cutWork.waitForList(CUT_SEEDS);
  }
}

const cutSeedOf = (instance: InstanceConfig | null): FleetReplicaSeedRecord | null => {
  const seed = instance?.fleetDbReplicaSeed;
  return seed && !seed.parked ? seed : null;
};

const CUT_SEEDS: cutWork.CutWork = {
  mark: instance => cutSeedOf(instance)?.startedAt ?? null,
  // Requests are served by then, so the bot is held as a seed's own run holds it.
  takeUp: instance => containerManager.withExternalBotOp(instance.id, 'replica-seed', async () => {
    const now = containerManager.getBot(instance.id);
    if (now && cutSeedOf(now)?.startedAt === instance.fleetDbReplicaSeed?.startedAt) await parkCutSeed(now);
  }).finally(() => containerManager.broadcastBotUpdated(instance.id)),
};

async function parkCutSeed(instance: InstanceConfig): Promise<void> {
  const cut = cutSeedOf(instance);
  if (!cut) return;
  for (const name of seedHelperNames(instance)) {
    const result = await dockerRmForce(name);
    // Best effort by design: the record must be parked even with the daemon
    // wedged, and every later path re-runs this removal by name.
    if (!rmSettled(result)) console.warn(`[FleetReplica] Could not remove ${name}: ${result.stderr.trim().split('\n').pop()}`);
  }
  // Read after the removals: a cancel or a dismiss may have been filed meanwhile.
  const seed = cutSeedOf(containerManager.getBot(instance.id));
  if (seed?.startedAt !== cut.startedAt) return;
  const withdrawn = seed.cancelRequested === true;
  // Caught after the refile: the copy is whole and on record, and only the
  // service start the run was awaiting is left, so that is what runs now.
  const rebuilt = !withdrawn && seed.phase === 'starting' && seedBuiltRecord(instance.fleetDbReplica, seed);
  console.log(`[FleetReplica] ${instance.displayName} was seeding (${seed.phase}) when the manager stopped - ${withdrawn ? 'settling the cancel the operator had filed' : rebuilt ? 'its copy is complete and on record, so its standby is started again' : 'parking it'}`);
  // The runner that would have answered the operator's cancel is gone, and
  // an unanswered instruction is still theirs: this is the other end of a
  // run, so it settles the same way rather than reading as an interruption
  // that anything may resume.
  if (withdrawn) {
    settleCancelledSeed(instance.id, seed.purpose, seed.committed === true, seed.auto === true);
    return;
  }
  if (rebuilt) {
    const apply = await containerManager.applyFleetDbReplicaService(instance.id)
      .catch((err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) }));
    if (apply.success) {
      if (seed.purpose === 'provision') await containerManager.markPendingApplyIfRunning(instance.id);
      if (seedRecord(instance.id)?.startedAt === seed.startedAt) endBuiltSeed(instance.id, seed.startedAt, () => clearSeed(instance.id));
      return;
    }
    const failed = `the manager restarted while the standby was starting, and starting it again failed: ${apply.error}`;
    saveSeed(instance.id, { parked: true, lastError: failed });
    return;
  }
  const message = `the manager restarted during the seed (phase ${seed.phase})`;
  saveSeed(instance.id, { parked: true, lastError: message });
  if (seed.purpose === 'reseed-stale-primary') recordRejoinStopped(instance.id, seed, message);
}

/**
 * The preflight every re-seed of a whole copy runs inside the op lock, before anything is deleted: the record is
 * still the one the run started for, a dump of the copy is on disk (unless the record says the copy is already
 * cleared), and the copy's service is out of the compose with its container proven gone.
 */
function reseedPreflight(instance: InstanceConfig, rec: FleetDbReplicaRecord, recheck?: () => Promise<boolean>): (ctx: SeedRunContext) => Promise<void> {
  return async ctx => {
    // The permits were read before the lock: a Remove replica that landed
    // meanwhile must not be undone by this run writing its record back.
    const fresh = containerManager.getBot(instance.id)?.fleetDbReplica;
    if (!fresh || fresh.containerName !== rec.containerName || fresh.volume !== rec.volume) {
      throw new SeedSuperseded('the standby record changed while the re-seed was starting');
    }
    if (recheck && !(await recheck())) {
      console.log(`[FleetCopy] ${instance.displayName}: the copy no longer needs a rebuild`);
      throw new SeedSuperseded('the copy no longer needs a rebuild');
    }
    await assertNoOpenPush(instance, ctx);
    if (fresh.copyCleared !== true) {
      const dump = await fleetBackup.dumpCopyForRebuild(containerManager.getBot(instance.id) ?? instance, 'pre-rebuild-');
      if (!dump.success) throw new Error(`the safety dump of the copy failed, so nothing was deleted: ${dump.error}`);
      ctx.safetyDump = dump.file;
      saveSafetyDump(instance.id, dump.file, !!recheck);
      await keepServedPair(instance.id, rec.publicHost, { container: rec.containerName }, storedJoin(instance)?.fp);
      // The dump can take minutes, and a push into the source can begin meanwhile.
      await assertNoOpenPush(instance, ctx);
    }
    throwIfCancelled(instance.id);
    ctx.serviceOut = true;
    const removed = await containerManager.removeFleetDbReplicaService(instance.id, rec.containerName);
    if (!removed.success) throw new Error(`could not stop the copy: ${removed.error}`);
    // The wipe below runs inside the same volume, so the standby postgres
    // must be PROVEN gone, unknown included.
    if (await containerRunning(rec.containerName) !== false) {
      throw new Error('could not stop the copy: its database container is still present after the stop, so its copy cannot be cleared safely');
    }
  };
}

function sameJoinTarget(rec: FleetDbReplicaRecord, join: JoinCode): FleetDbReplicaRecord {
  return { ...rec, primaryHost: join.host, primaryPort: join.port };
}

/**
 * Re-seed an existing standby at the operator's request, from the main in the stored join code. It keys on the
 * manager's OWN standby record: an unpromoted copy, no other operation, and a main proven by its certificate
 * fingerprint whose system id is this copy's. A main on another timeline, or behind this copy, asks first. The copy
 * is dumped before it is deleted.
 */
export async function reseedStandby(instance: InstanceConfig, opts: { confirm?: boolean } = {}): Promise<{ success: boolean; error?: string; started?: boolean; needsConfirm?: boolean }> {
  const rec = instance.fleetDbReplica;
  if (!rec) return { success: false, error: 'This instance has no standby to re-seed' };
  if (seedRunning(instance.id)) return { success: false, error: 'A seed is already running on this instance' };
  const busyOp = containerManager.isBotBusy(instance.id);
  if (busyOp) return { success: false, error: `Operation '${busyOp}' is running on this instance; wait for it to finish` };
  const kept = containerManager.keptOpRefusal(instance.id, 'db');
  if (kept) return kept;
  if (!rec.user || !rec.db) return { success: false, error: 'This standby record predates identity stamping; retire and re-provision the standby' };
  const capability = capabilityRefusal(instance);
  if (capability) return { success: false, error: capability };
  const refuse = (error: string): { success: false; error: string } => ({ success: false, error });
  const source = joinedSource(instance);
  if (!source.ok) return refuse(source.error);
  const join = source.join;
  const status = await getFleetReplicaStatus(instance);

  // Never re-seeded over, whoever asks and whatever a stopped run left behind:
  // a promoted copy is the database its fleet now serves.
  if (status.live?.running && status.live.inRecovery !== true) {
    return refuse('This copy has been promoted and no longer follows a primary; adopt it or remove it instead of re-seeding');
  }
  // The copy must be up to be proven unpromoted and dumped, unless the manager
  // itself already cleared it: there is then nothing left to protect.
  if (rec.copyCleared !== true && !status.live?.running) {
    if (!status.live) return refuse(`Could not read the standby container (${status.probeError || 'no output'}), so it cannot be verified as an unpromoted copy; try again`);
    if (joinOwed(instance)) return refuse("The standby container is not running, so it cannot be verified as an unpromoted copy; press Join with the current main's join code on the Database screen, which starts it");
    return refuse('The standby container is not running, so it cannot be verified as an unpromoted copy; start the instance if it is stopped, and press Build on its bot screen, then Apply (or Start if the instance is stopped), if a stopped re-seed took the standby service out of its compose');
  }
  const shown = await mainCertificate(join);
  if (!shown.ok) return refuse(shown.text);
  const pulled = await ensureClientImage();
  if (pulled) return refuse(pulled);
  const own = await ensureCopyLogin(instance, join, shown.pem);
  if (!own.ok) return refuse(own.error);
  const main = await mainProbe({ ...instance, fleetLogin: { password: own.login.password } }, join, shown.pem);
  if (!main.ok) return refuse(ownProbeFailureText(join, own, main));
  if (main.facts.inRecovery) return refuse(inRecoveryText(join.host, join.port));
  if (rec.copyCleared !== true) {
    const copy = await readCopyFacts(rec);
    if (!copy.ok) return refuse(`The copy on this machine did not answer, so the manager can't confirm it belongs to the database in this join code; nothing was changed. ${joinOwed(instance) ? "Join with the current main's join code starts a copy that is stopped." : 'Start the instance and try again.'}`);
    if (copy.facts.systemId !== main.facts.systemId) {
      return refuse(`The main in the join code (system id ${main.facts.systemId}) is not the database this copy was made from (system id ${copy.facts.systemId}), so nothing was changed. To follow that database, remove this copy and add a new one.`);
    }
    const why = copy.facts.timeline !== main.facts.timeline
      ? `is on timeline ${main.facts.timeline} and this copy on timeline ${copy.facts.timeline}`
      : main.facts.lsn < copy.facts.lsn ? `is at position ${lsnText(main.facts.lsn)}, behind this copy's ${lsnText(copy.facts.lsn)}` : null;
    if (why && opts.confirm !== true) {
      return { success: false, needsConfirm: true, error: `The main in the join code ${why}, so this copy may hold changes the main lacks. Re-seed takes a dump of the copy first (kept with the backups), then replaces the copy with a fresh copy of the main.` };
    }
  }
  const validated = validateIntake(join, rec.publicHost, rec.hostPort);
  if (!validated.ok) return refuse(validated.error);
  // The wipe must not run under a dump of this copy, nor a dump start under the wipe: the backup slot is held from
  // here to the run's end, claimed in the same synchronous segment as the start.
  if (!fleetBackupGuards.claimFleetBackupBusy(instance.id)) {
    return refuse(containerManager.isShuttingDown() ? containerManager.SHUTDOWN_REFUSAL : RESEED_BUSY_REFUSAL);
  }
  const release = () => fleetBackupGuards.releaseFleetBackupBusy(instance.id);
  let started: { success: boolean; error?: string };
  try {
    clearAutoRebuildHold(instance.id);
    started = startProvisioning(instance, sameJoinTarget(rec, join), { ...validated.intake, login: own.login, minted: own.minted }, 'reseed-standby', { preflight: reseedPreflight(instance, rec), onSettled: release });
  } catch (err) {
    release();
    throw err;
  }
  if (!started.success) {
    release();
    return refuse(started.error || 'the seed could not be started');
  }
  return { success: true, started: true };
}

/**
 * The watcher's automatic rebuild of a copy whose slot the main dropped or invalidated, or that a stopped run left
 * cleared; the seed record keeps which. `recheck` reads the facts
 * again inside the op lock; the run goes on only while the verdict is still a rebuild. Answers why it did not start.
 */
export function startAutoRebuild(instance: InstanceConfig, slotState: 'absent' | 'lost' | 'kept', recheck: () => Promise<boolean>): { started: boolean; reason?: string } {
  const rec = instance.fleetDbReplica;
  if (!rec) return { started: false, reason: 'no copy on record' };
  const join = storedJoin(instance);
  if (!join) return { started: false, reason: 'the stored join code cannot be read' };
  if (seedRunning(instance.id)) return { started: false, reason: 'a seed is running' };
  const busyOp = containerManager.isBotBusy(instance.id);
  if (busyOp) return { started: false, reason: `operation '${busyOp}' is running` };
  const kept = containerManager.keptOpRefusal(instance.id, 'db');
  if (kept) return { started: false, reason: kept.error };
  const validated = validateIntake(join, rec.publicHost, rec.hostPort);
  if (!validated.ok) return { started: false, reason: validated.error };
  if (!fleetBackupGuards.claimFleetBackupBusy(instance.id)) return { started: false, reason: 'a backup or restore is running on this database' };
  const release = () => fleetBackupGuards.releaseFleetBackupBusy(instance.id);
  const cause = rec.copyCleared === true ? 'cleared' : 'slot';
  let started: { success: boolean; error?: string };
  try {
    started = startProvisioning(instance, sameJoinTarget(rec, join), validated.intake, 'reseed-standby', { preflight: reseedPreflight(instance, rec, recheck), onSettled: release, auto: true, cause });
  } catch (err) {
    release();
    return { started: false, reason: errorText(err) };
  }
  if (!started.success) {
    release();
    return { started: false, reason: started.error };
  }
  console.log(`[FleetCopy] ${instance.displayName}: rebuilding the copy: ${rebuildCauseText(cause)} (slot ${rec.slot} ${slotState})`);
  return { started: true };
}
