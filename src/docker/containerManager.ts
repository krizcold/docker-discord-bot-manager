/**
 * Container Manager
 * High-level management of bot instances (Phase 5: Source/Instance Architecture)
 *
 * - Instances are individual deployments derived from sources
 * - Source repos are shared across instances (managed by sourceManager)
 * - Each instance has its own compose file, env, and name
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { exec } from 'child_process';
import { promisify } from 'util';
import { v4 as uuidv4 } from 'uuid';

const execAsync = promisify(exec);
import {
  InstanceConfig, FirstRepo, InstanceRegistry, BotStatus, BotSourceType, DeploymentMode,
  CreateInstanceRequest, CreateDockerImageInstanceRequest, UpdateInstanceRequest,
  DetectionResult, FleetDbHandover, FleetDbRecord, FleetDbReplication, FleetDbReplicaRecord, FleetDbReplicaKeptEntry, FleetReplicaSeedRecord,
  ContainerInfo, FleetBackupConfig, InstanceLane, MaintenanceRecord, BackupFamily, FleetBackupTests, FleetBackupAlert,
  FleetJoinRecord, MigrateLast, MigrateRecord, KeptOpKind, KeptOpRecord, KeptDataSet, KeptLast, KeptStep, FleetRestoreNotice, FleetFenceStuckEntry, UpdateOutcome,
  WorkStepState, AddingRecord, BackupRunning, ChainBefore, ChainRecord, DatabaseUp, FailedWork, FilesInUse, GoneWork, LastWork, OnlineWait, WorkBy, WorkQuestion,
} from '../types';
import { decodeJoinCode, isBackendUrlList, isJoinCode, splitBackendUrls } from '../config/joinCode';
import { copyLogin, joinOwed, joinOwedText, switchDbStartRefusal, switchStartRefusal } from '../instance/switchSql';
import { stampOf } from '../instance/backupFiles';
import * as botReport from '../instance/botReport';
import { AppAnswer, BackLane, InPlace, StartedAgain, clearUpdatePhase, endUpdate, confirmedToRun, isRestarting, newOneEnded, runText, setUpdatePhase, tellOwner, UPDATE_TEXT } from '../instance/updateOutcome';
import { LEFT_MAINTENANCE_MS, UPDATE_CHECK, waitOnline } from '../instance/onlineWait';
import type { AppMemory } from '../instance/memoryRoom';
import * as workEnds from '../instance/work';
import type { OrderInOp } from '../instance/maintenance';
import { notReplacedEnd, orderSettledEnd, orderUnsettledEnd } from '../instance/startTexts';
import { databaseEnd, DatabaseRead, databaseStopEnd } from '../instance/stopTexts';
import { chainOpenText, chainRules, ChainRule, chainWaits, chainWord } from '../instance/chain';
import { BuildFacts, BuildReason, buildReasons, BuiltFacts, NeedFacts, NotCompared, siteGoes, VersionInPlace } from '../instance/changeNeeds';
import * as dockerClient from './dockerClient';
import { DockerLogFn } from './outputStream';
import { execFileGuarded } from './processStart';
import { allocateHostPort } from './portAllocator';
import { getBotDir, getDataPath, getEnvPath } from '../git/repoManager';
import { findImageDataPath } from '../source/imageHints';
import { detectBotType } from '../detection';
import { generateDockerfile } from '../templates/dockerfiles';
import {
  generateCompose,
  writeComposeFile,
  stageComposeFile,
  hasExistingCompose,
  generateImageCompose,
  getComposeBuildInfo,
  extractBuildTarget,
  replaceServiceImageWithBuild,
  extractComposeBuildArgs,
  findBuildServices,
  replaceBuildsWithImages,
  generatedBackingSecrets,
  BackingSecret,
  ComposeResult
} from '../templates/compose';
import { applyVariableSubstitution, buildSubstitutionVariables, substitutedNames, substituteVariablesInNames } from '../templates/variableSubstitution';
import {
  processComposeForCasaOS,
  getMainServiceWebPort,
  getWebUiIndexPath,
  publishHostPort,
  gatewayOnDefaultPassword,
  botPortBind,
  attachBotToProxy,
  domainRouteForwardAuth,
  addFleetPostgresService,
  addFleetPostgresReplicaService,
  removeFleetPostgresReplicaService,
  addAppDependsOn,
  prepareDockerBotFiles,
  redeliverDockerConfigFiles,
  composeEnvValue,
  composeEnvLiteral,
  formatDotenvValue,
  newDeliveryReport,
  DeliveryReport,
  setDeclaredBindModes,
  casaosBotDir,
  outsideConfigBinds,
  restoresRepoText,
  repoTexts,
  boundRepoFiles,
  leftDeliveredTexts,
  otherConfigReaders,
  fixDockerBotOwnership,
  getAppServiceName,
  extractAppName,
  createVolumeDirectories,
  casaosComposePath,
  saveToCasaOSMetadata,
  writeStatusPage,
  writeComposeEnvFile,
  addConfigFileBinds,
  writeConfigFiles,
  applyUserConfigOverrides,
  redeliverConfigFiles,
  fixPostDeployOwnership,
  executeInstallCommand,
  removeFleetPostgresService,
  takeServiceOut,
  putServiceBack,
  platformNetworkNames,
  splitDockerVolume,
  frontingGateway,
  deleteComposeEnv,
  devSiteHost,
  writeDevSite
} from '../templates/pcsProcessing';
import { generateStatusPageHtml } from '../templates/statusPage';
import * as configFileManager from '../config/configFileManager';
import * as envManager from '../env/manager';
import { repoConfigDefaults } from '../env/envList';
import { DevSiteSpec, findAppCapabilities, managerEnvKeys } from '../config/appCapabilities';
import { devGateProof, devSiteHostName, devSiteMissing, devSitePlace, devSiteRoute, DevSiteView } from '../instance/devSite';
import type { ModuleRepoEntry } from '../config/moduleRepos';
import { databaseHostIn, namesDatabaseOf, readDatabaseUrl, URL_FORM, DatabaseUrlForm } from '../config/databaseUrl';
import { writePrivateFile } from '../config/fileModes';
import { redactSecrets, urlPassword } from '../config/secretText';
import { getDeploymentMode, isModeExplicit } from '../casaos/detector';
import * as casaosApi from '../casaos/api';
import { logCollectors, LogCollector, BuildLogEntry, stepLabel } from '../build/logCollector';
import * as sourceManager from '../source/sourceManager';
import { sanitizeName, titleizeName, resolveNames, makeUniqueName, validateName, sameSource, describeSource } from '../naming';
import { substituteComposeNames } from '../compose/nameSubstitution';
import YAML from 'yaml';
import { capServiceLogs } from '../templates/logCaps';
import * as dbPin from '../instance/dbImagePin';
import { botStores, storeFileState, preserveCorruptCopy, corruptCopyNote, listCorruptCopies, makeFolder, writeFileAtomic, writeFileKeepingOwner } from '../config/storeFile';

const DATA_DIR = process.env.DATA_DIR || '/data/data';
const REGISTRY_FILE = path.join(DATA_DIR, 'instances.json');

/**
 * The bot's data dir as the HOST daemon sees it (for docker-mode bind sources).
 * Must be an absolute, forward-slash path: when HOST_DATA_DIR is set (containerized
 * manager) it is used verbatim; otherwise DATA_DIR is resolved to an absolute host
 * path (native run / same-path bind). A relative path would make the daemon resolve
 * the bind against the bot's compose dir instead of the shared data root.
 */
export function hostBotDirFor(botId: string): string {
  const root = (process.env.HOST_DATA_DIR || path.resolve(DATA_DIR)).replace(/\\/g, '/').replace(/\/+$/, '');
  return `${root}/bots/${botId}`;
}

type BroadcastFn = (type: string, data: any) => void;
let broadcastFn: BroadcastFn | null = null;

export function setContainerBroadcast(fn: BroadcastFn): void {
  broadcastFn = fn;
}

// Registries handed out by a load that could not read instances.json: they
// look empty, so a save built on one would erase every bot.
const brokenRegistryLoads = new WeakSet<InstanceRegistry>();
/** The loads that found no file. */
const absentRegistryLoads = new WeakSet<InstanceRegistry>();
let warnedBrokenRegistry = false;
/** What `adding` is once its mark `partly` is settled, by the id of that mark. Each save puts it in the place of the mark, so a record that was loaded before does not bring the mark back. */
const settledForms = new Map<string, AddingRecord>();
/** The bots that had such a mark when the list of bots last read; null while it has not read since the manager's start. */
let unsettledBots: Set<string> | null = null;

function putSettledForms(registry: InstanceRegistry): void {
  for (const inst of Object.values(registry.instances || {})) {
    const settled = inst.adding?.partly && settledForms.get(inst.adding.partly.id);
    if (settled) inst.adding = structuredClone(settled);
  }
}

/**
 * Load instance registry from disk. Only a definitely missing file is an
 * empty registry; a file that cannot be checked, read or parsed loads empty
 * for the readers but every save refuses until it reads again.
 */
function loadRegistry(): InstanceRegistry {
  const state = storeFileState(REGISTRY_FILE);
  if (state.kind === 'absent') {
    const none: InstanceRegistry = { instances: {} };
    absentRegistryLoads.add(none);
    return none;
  }
  try {
    if (state.kind === 'broken') throw new Error(state.error);
    const content = fs.readFileSync(REGISTRY_FILE, 'utf-8');
    const registry: InstanceRegistry = JSON.parse(content);
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) throw new Error('instances.json is not a registry');
    for (const inst of Object.values(registry.instances || {})) decryptRecordSecrets(inst);
    unsettledBots = new Set(Object.values(registry.instances || {}).filter(inst => inst.adding?.partly).map(inst => inst.id));
    warnedBrokenRegistry = false;
    return registry;
  } catch (error) {
    if (!warnedBrokenRegistry) {
      warnedBrokenRegistry = true;
      console.error('[ContainerManager] Failed to load registry; saves are refused until instances.json reads again:', error);
    }
    preserveCorruptCopy(REGISTRY_FILE);
    const empty: InstanceRegistry = { instances: {} };
    brokenRegistryLoads.add(empty);
    return empty;
  }
}

/**
 * The registry never persists sensitive env values: they live only in the
 * encrypted env store, and container env assembly derives them from there at
 * read time (the PLAN_REPLICATION two-store ruling). Enforced at the
 * persistence boundary so every mutation path is covered and a record that
 * still carries old plaintext self-scrubs on its next save. `chosen`: the
 * settings that a person chose as secrets.
 */
function withoutSensitiveKeys(envVars: Record<string, string> | undefined, chosen: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(envVars || {})) {
    // Same scalar coercion as the store's write side, so one dual write can
    // never author two different values (a raw JSON null in the record would
    // bake a literal "null" into the compose while the store reads '').
    const given = raw as unknown;
    const value = given === null || given === undefined ? '' : String(given);
    if (envManager.isSensitive(key, value, chosen)) continue;
    out[key] = value;
  }
  return out;
}

// The registry-held structured secrets (updateToken and the replication
// password) persist encrypted, the
// sibling of the env two-store strip for values that are not env vars and so
// have no env-store home. In-memory records always carry plaintext; these
// helpers run only at the load/save boundary. A pre-encryption plaintext value
// passes through load untouched and self-scrubs to ciphertext on the next
// save. On key loss the in-memory value reads '' (loud, warn-once) so
// consumers refuse, while the original ciphertext is stashed and written back
// verbatim by every save: the registry never loses it, and a restored key
// heals everything in place on the next load.
const warnedRecordSecrets = new Set<string>();
const lostRecordBlobs = new Map<string, string>();

function decryptRecordSecret(instId: string, field: string, value: string | undefined, tail = 'restore the key, or re-provision the value'): string | undefined {
  if (!value || !value.startsWith('v2:')) return value;
  const key = `${instId}:${field}`;
  // The derived key is fixed for the process lifetime, so a blob that failed
  // once cannot heal without a restart: skip re-decrypting it (the decrypt
  // helper logs per failure, and loads run on every registry accessor).
  if (lostRecordBlobs.get(key) === value) return '';
  const plain = envManager.decryptOrNull(value);
  if (plain !== null) {
    lostRecordBlobs.delete(key);
    warnedRecordSecrets.delete(key);
    return plain;
  }
  lostRecordBlobs.set(key, value);
  if (!warnedRecordSecrets.has(key)) {
    warnedRecordSecrets.add(key);
    console.error(`[ContainerManager] ${field} for instance ${instId} no longer decrypts (encryption key changed or lost); its ciphertext stays preserved in the registry - ${tail}`);
  }
  return '';
}

function decryptRecordSecrets(inst: InstanceConfig): void {
  inst.updateToken = decryptRecordSecret(inst.id, 'updateToken', inst.updateToken);
  if (inst.fleetDb?.replication) {
    inst.fleetDb.replication.password = decryptRecordSecret(inst.id, 'fleetDb.replication.password', inst.fleetDb.replication.password) ?? '';
  }
  if (inst.fleetDb && inst.fleetDb.password !== undefined) {
    inst.fleetDb.password = decryptRecordSecret(inst.id, 'fleetDb.password', inst.fleetDb.password, 'restore the key') ?? '';
  }
  if (inst.fleetJoin) {
    inst.fleetJoin.code = decryptRecordSecret(inst.id, 'fleetJoin.code', inst.fleetJoin.code) ?? '';
  }
  if (inst.fleetDb?.formerMain) {
    inst.fleetDb.formerMain.code = decryptRecordSecret(inst.id, 'fleetDb.formerMain.code', inst.fleetDb.formerMain.code) ?? '';
  }
  if (inst.fleetDb?.handover?.code !== undefined) {
    inst.fleetDb.handover.code = decryptRecordSecret(inst.id, 'fleetDb.handover.code', inst.fleetDb.handover.code) ?? '';
  }
  for (const r of inst.firstRepos || []) {
    if (r.token !== undefined) r.token = decryptRecordSecret(inst.id, `firstRepos.${r.id}.token`, r.token, 'restore the key, or drop the repository and add it in Bot settings') ?? '';
  }
  for (const set of inst.keptSets || []) {
    const at = `keptSets.${set.id}`;
    if (set.db && set.db.password !== undefined) set.db.password = decryptRecordSecret(inst.id, `${at}.db.password`, set.db.password, 'restore the key') ?? '';
    if (set.db?.replication) set.db.replication.password = decryptRecordSecret(inst.id, `${at}.db.replication.password`, set.db.replication.password) ?? '';
    if (set.db?.formerMain) set.db.formerMain.code = decryptRecordSecret(inst.id, `${at}.db.formerMain.code`, set.db.formerMain.code) ?? '';
    if (set.join) set.join.code = decryptRecordSecret(inst.id, `${at}.join.code`, set.join.code) ?? '';
  }
  if (inst.fleetLogin) {
    inst.fleetLogin.password = decryptRecordSecret(inst.id, 'fleetLogin.password', inst.fleetLogin.password, 'restore the key; a Join or Re-seed instead makes a new password, which the main accepts only after its operator removes this machine\'s login there') ?? '';
  }
  if (inst.fleetServerCert) {
    inst.fleetServerCert.key = decryptRecordSecret(inst.id, 'fleetServerCert.key', inst.fleetServerCert.key, 'restore the key; the next Enable, or a rebuild of a copy with an address, keeps the pair the database serves, and makes a new one only when it cannot read it') ?? '';
  }
}

function encryptedOrStashed(instId: string, field: string, plain: string | undefined): string | undefined {
  if (plain) return envManager.encrypt(plain);
  // Only the '' scrub marker consults the stash: an ABSENT field means the
  // operator re-provisioned the structure away, and resurrecting the stale blob into it would mint a phantom
  // key-loss forever.
  if (plain === undefined) return undefined;
  // '' with a stashed blob is a key-loss read: write the original ciphertext
  // back so no save can destroy it.
  return lostRecordBlobs.get(`${instId}:${field}`) ?? plain;
}

const DB_SECRET_FIELDS = ['password', 'replication.password', 'formerMain.code', 'handover.code'];
const JOIN_SECRET_FIELDS = ['code'];

/** Each secret-holding record of an instance, with every field path its stash keys start with (a record can sit at two). */
function secretHomes(inst: InstanceConfig): Map<object, { ats: string[]; fields: string[] }> {
  const homes = new Map<object, { ats: string[]; fields: string[] }>();
  const add = (record: object | undefined, at: string, fields: string[]) => {
    if (!record) return;
    const home = homes.get(record);
    if (home) home.ats.push(at);
    else homes.set(record, { ats: [at], fields });
  };
  add(inst.fleetDb, 'fleetDb', DB_SECRET_FIELDS);
  add(inst.fleetJoin, 'fleetJoin', JOIN_SECRET_FIELDS);
  for (const set of inst.keptSets || []) {
    add(set.db, `keptSets.${set.id}.db`, DB_SECRET_FIELDS);
    add(set.join, `keptSets.${set.id}.join`, JOIN_SECRET_FIELDS);
  }
  return homes;
}

/**
 * Applies `change` to a loaded instance and saves the registry. A stashed ciphertext (a secret whose key was lost)
 * follows its record to every path the change gives it and leaves the paths the record left, so the save writes it
 * where the record now is and a restored key heals it there. The stash is put back when the save throws.
 */
function saveMovingStash(registry: InstanceRegistry, instance: InstanceConfig, change: () => void): void {
  const before = secretHomes(instance);
  change();
  const after = secretHomes(instance);
  const key = (field: string) => `${instance.id}:${field}`;
  const drop: string[] = [];
  const put: Array<[string, string]> = [];
  for (const [record, home] of before) {
    const now = after.get(record)?.ats ?? [];
    for (const field of home.fields) {
      const blob = home.ats.map(at => lostRecordBlobs.get(key(`${at}.${field}`))).find(b => b !== undefined);
      if (blob === undefined) continue;
      for (const at of home.ats) if (!now.includes(at)) drop.push(`${at}.${field}`);
      for (const at of now) put.push([`${at}.${field}`, blob]);
    }
  }
  const prior = new Map<string, string | undefined>();
  for (const f of [...drop, ...put.map(([f]) => f)]) if (!prior.has(f)) prior.set(f, lostRecordBlobs.get(key(f)));
  for (const f of drop) lostRecordBlobs.delete(key(f));
  for (const [f, blob] of put) lostRecordBlobs.set(key(f), blob);
  try {
    saveRegistry(registry);
  } catch (err) {
    for (const [f, blob] of prior) {
      if (blob === undefined) lostRecordBlobs.delete(key(f));
      else lostRecordBlobs.set(key(f), blob);
    }
    throw err;
  }
}

/** The record's own credentials and the env store's sensitive values (passwords inside URLs included). */
export function recordSecrets(inst: InstanceConfig): string[] {
  const secrets = [inst.updateToken, inst.fleetDb?.replication?.password, inst.fleetDb?.password, inst.fleetJoin?.code, inst.fleetDb?.formerMain?.code, inst.fleetDb?.handover?.code, inst.fleetLogin?.password, inst.fleetServerCert?.key];
  secrets.push(...(inst.firstRepos ?? []).map(r => r.token));
  if (inst.updateToken) secrets.push(devGateProof(inst.updateToken));
  // A message can quote a key's lines without the rest of it.
  secrets.push(...(inst.fleetServerCert?.key ?? '').split('\n').map(l => l.trim()).filter(l => l.length >= 16 && !l.startsWith('-----')));
  const codes = [inst.fleetJoin?.code, inst.fleetDb?.formerMain?.code, inst.fleetDb?.handover?.code];
  for (const set of inst.keptSets || []) {
    secrets.push(set.db?.password, set.db?.replication?.password, set.db?.formerMain?.code, set.join?.code);
    codes.push(set.db?.formerMain?.code, set.join?.code);
  }
  for (const text of codes) {
    const joined = text ? decodeJoinCode(text) : null;
    if (joined?.ok) secrets.push(joined.code.repl.password, joined.code.app.password);
  }
  try {
    const { vars, chosen } = envManager.getEnvVarsWithStatus(inst.id);
    for (const [key, value] of Object.entries(vars)) {
      if (!value) continue;
      if (envManager.isSensitive(key, value, chosen)) secrets.push(value);
      const pw = urlPassword(value);
      if (pw) secrets.push(pw);
    }
  } catch {
    // An unreadable env store leaves its values unknown here; the record's own still go.
  }
  return secrets.filter((s): s is string => !!s);
}

/** Its texts are not cut: a yes is compared with them. */
const cleanedQuestion = (asks: WorkQuestion, clean: (text: string) => string): WorkQuestion =>
  ({ ...asks, text: clean(asks.text), given: { ...asks.given, ...(asks.given?.replaced === undefined ? {} : { replaced: clean(asks.given.replaced) }) } });

/**
 * A stored error can quote a command or a statement that carried a
 * credential, so every lastError and the restore notice are written with
 * the record's secrets replaced by ***.
 */
function withStoredErrorsScrubbed(inst: InstanceConfig): InstanceConfig {
  const has = typeof inst.fleetDbReplicaSeed?.lastError === 'string' && inst.fleetDbReplicaSeed.lastError !== '';
  if (!has && !inst.fleetRestoreError && !inst.fleetBackupTests && !inst.fleetBackupAlerts && !inst.fleetCopyAlerts && !inst.fleetJoin?.addressesError && !inst.fleetJoin?.pending?.error && !inst.migrate?.text && !inst.migrateLast?.text && typeof inst.keptOp?.lastError !== 'string' && !inst.keptLast?.text && !inst.lastWork?.text && !inst.lastWork?.asks && !inst.firstRepos?.some(r => r.error)) return inst;
  const secrets = recordSecrets(inst);
  const scrub = <T extends { lastError?: string }>(r: T | undefined): T | undefined =>
    r && typeof r.lastError === 'string' ? { ...r, lastError: redactSecrets(r.lastError, secrets) } : r;
  const out: InstanceConfig = { ...inst };
  if (out.fleetDbReplicaSeed) out.fleetDbReplicaSeed = scrub(out.fleetDbReplicaSeed);
  if (out.fleetRestoreError) {
    const n = out.fleetRestoreError;
    out.fleetRestoreError = { ...n, text: redactSecrets(n.text, secrets), ...(n.ends ? { ends: { cleared: redactSecrets(n.ends.cleared, secrets), still: redactSecrets(n.ends.still, secrets) } } : {}) };
  }
  if (out.fleetBackupTests) {
    const tests: InstanceConfig['fleetBackupTests'] = {};
    for (const [family, t] of Object.entries(out.fleetBackupTests) as Array<[BackupFamily, FleetBackupTests]>) {
      tests[family] = t.last && typeof t.last.text === 'string' ? { ...t, last: { ...t.last, text: redactSecrets(t.last.text, secrets) } } : t;
    }
    out.fleetBackupTests = tests;
  }
  if (out.fleetBackupAlerts) {
    const alerts: Record<string, FleetBackupAlert> = {};
    for (const [key, a] of Object.entries(out.fleetBackupAlerts)) {
      alerts[key] = { ...a, text: redactSecrets(a.text, secrets), ...(typeof a.dmError === 'string' ? { dmError: redactSecrets(a.dmError, secrets) } : {}), ...(typeof a.dmNote === 'string' ? { dmNote: redactSecrets(a.dmNote, secrets) } : {}) };
    }
    out.fleetBackupAlerts = alerts;
  }
  if (out.fleetCopyAlerts) {
    const alerts: Record<string, FleetBackupAlert> = {};
    for (const [key, a] of Object.entries(out.fleetCopyAlerts)) {
      alerts[key] = { ...a, text: redactSecrets(a.text, secrets), ...(typeof a.dmError === 'string' ? { dmError: redactSecrets(a.dmError, secrets) } : {}), ...(typeof a.dmNote === 'string' ? { dmNote: redactSecrets(a.dmNote, secrets) } : {}) };
    }
    out.fleetCopyAlerts = alerts;
  }
  if (out.fleetJoin?.addressesError) out.fleetJoin = { ...out.fleetJoin, addressesError: redactSecrets(out.fleetJoin.addressesError, secrets) };
  if (out.fleetJoin?.pending?.error) out.fleetJoin = { ...out.fleetJoin, pending: { ...out.fleetJoin.pending, error: redactSecrets(out.fleetJoin.pending.error, secrets) } };
  if (out.migrate?.text) out.migrate = { ...out.migrate, text: redactSecrets(out.migrate.text, secrets) };
  if (out.migrateLast?.text) out.migrateLast = { ...out.migrateLast, text: redactSecrets(out.migrateLast.text, secrets) };
  if (out.keptOp) out.keptOp = scrub(out.keptOp);
  if (out.keptLast?.text) out.keptLast = { ...out.keptLast, text: redactSecrets(out.keptLast.text, secrets) };
  if (out.lastWork?.text) out.lastWork = { ...out.lastWork, text: redactSecrets(out.lastWork.text, secrets) };
  if (out.lastWork?.asks) out.lastWork = { ...out.lastWork, asks: cleanedQuestion(out.lastWork.asks, text => redactSecrets(text, secrets)) };
  if (out.firstRepos) out.firstRepos = out.firstRepos.map(r => (r.error ? { ...r, error: redactSecrets(r.error, secrets) } : r));
  return out;
}

function withRecordSecretsEncrypted(inst: InstanceConfig): InstanceConfig {
  // By the name and the value alone: the env store of every bot would be read at each save. Whoever writes a chosen setting keeps it off the record.
  const out: InstanceConfig = inst.envVars ? { ...inst, envVars: withoutSensitiveKeys(inst.envVars, []) } : { ...inst };
  out.updateToken = encryptedOrStashed(inst.id, 'updateToken', out.updateToken);
  if (out.fleetDb?.replication) {
    out.fleetDb = { ...out.fleetDb, replication: { ...out.fleetDb.replication, password: encryptedOrStashed(inst.id, 'fleetDb.replication.password', out.fleetDb.replication.password) ?? '' } };
  }
  if (out.fleetDb && out.fleetDb.password !== undefined) {
    out.fleetDb = { ...out.fleetDb, password: encryptedOrStashed(inst.id, 'fleetDb.password', out.fleetDb.password) ?? '' };
  }
  if (out.fleetDb?.formerMain) {
    out.fleetDb = { ...out.fleetDb, formerMain: { ...out.fleetDb.formerMain, code: encryptedOrStashed(inst.id, 'fleetDb.formerMain.code', out.fleetDb.formerMain.code) ?? '' } };
  }
  if (out.fleetDb?.handover?.code !== undefined) {
    out.fleetDb = { ...out.fleetDb, handover: { ...out.fleetDb.handover, code: encryptedOrStashed(inst.id, 'fleetDb.handover.code', out.fleetDb.handover.code) ?? '' } };
  }
  if (out.fleetJoin) {
    out.fleetJoin = { ...out.fleetJoin, code: encryptedOrStashed(inst.id, 'fleetJoin.code', out.fleetJoin.code) ?? '' };
  }
  if (out.fleetServerCert) {
    out.fleetServerCert = { ...out.fleetServerCert, key: encryptedOrStashed(inst.id, 'fleetServerCert.key', out.fleetServerCert.key) ?? '' };
  }
  if (out.fleetLogin) {
    out.fleetLogin = { ...out.fleetLogin, password: encryptedOrStashed(inst.id, 'fleetLogin.password', out.fleetLogin.password) ?? '' };
  }
  if (out.firstRepos) {
    out.firstRepos = out.firstRepos.map(r => (r.token === undefined ? r : { ...r, token: encryptedOrStashed(inst.id, `firstRepos.${r.id}.token`, r.token) ?? '' }));
  }
  if (out.keptSets) {
    out.keptSets = out.keptSets.map((set) => {
      const at = `keptSets.${set.id}`;
      const kept = { ...set };
      if (kept.db) {
        const db = { ...kept.db };
        if (db.password !== undefined) db.password = encryptedOrStashed(inst.id, `${at}.db.password`, db.password) ?? '';
        if (db.replication) db.replication = { ...db.replication, password: encryptedOrStashed(inst.id, `${at}.db.replication.password`, db.replication.password) ?? '' };
        if (db.formerMain) db.formerMain = { ...db.formerMain, code: encryptedOrStashed(inst.id, `${at}.db.formerMain.code`, db.formerMain.code) ?? '' };
        kept.db = db;
      }
      if (kept.join) kept.join = { ...kept.join, code: encryptedOrStashed(inst.id, `${at}.join.code`, kept.join.code) ?? '' };
      return kept;
    });
  }
  return out;
}

/** A record as it is sent. `onlineWait`: the wait of this process, with the times it began and ends at the latest. */
type ServedRecord = Omit<InstanceConfig, 'onlineWait' | 'adding'> & { adding: FormNames | null; cutOp: CutOp | null; onlineWait: { id: string; since: string; until: string } | null };

/**
 * Response-boundary copy of a record with the registry-held secrets
 * removed: the browser has no use for them.
 */
export function withoutRecordSecrets(inst: InstanceConfig | null): ServedRecord | null {
  if (!inst) return inst;
  const out: ServedRecord = { ...inst, adding: formNames(inst), cutOp: cutOpOf(inst.id), onlineWait: servedWait(inst.id) };
  delete out.updateToken;
  delete out.fleetServerCert;
  // Explicit either way: the browser merges pushed records over what it holds,
  // and an absent key cannot clear a flag it already shows.
  out.pendingApply = isMarked(inst);
  out.lane = inst.lane ?? null;
  out.maintenance = inst.maintenance ?? null;
  out.migrate = inst.migrate ?? null;
  out.migrateLast = inst.migrateLast ?? null;
  out.keptOp = inst.keptOp ?? null;
  out.keptLast = inst.keptLast ?? null;
  out.lastWork = servedWork(inst);
  out.failedWork = inst.failedWork ?? null;
  const backup = runningBackup(inst.id);
  out.backupRunning = backup ? { id: backup.id, startedAt: backup.startedAt } : null;
  delete out.ranBeside;
  out.chain = inst.chain && chainOpen(inst) ? inst.chain : null;
  out.devSiteChoice = inst.devSiteChoice ?? null;
  delete out.filesInUse;
  if (out.fleetDb?.replication) {
    out.fleetDb = { ...out.fleetDb, replication: { ...out.fleetDb.replication, password: '' } };
  }
  if (out.fleetDb && out.fleetDb.password !== undefined) {
    out.fleetDb = { ...out.fleetDb, password: '' };
  }
  if (out.fleetDb?.formerMain) {
    out.fleetDb = { ...out.fleetDb, formerMain: { ...out.fleetDb.formerMain, code: '' } };
  }
  if (out.fleetDb?.handover?.code !== undefined) {
    const { code, ...handover } = out.fleetDb.handover;
    out.fleetDb = { ...out.fleetDb, handover: { ...handover, hasCode: decodeJoinCode(code).ok } };
  }
  if (out.fleetJoin) {
    out.fleetJoin = { ...out.fleetJoin, code: '' };
  }
  if (out.fleetLogin) {
    out.fleetLogin = { password: '' };
  }
  if (inst.firstRepos) {
    out.firstRepos = inst.firstRepos.map(({ token, ...r }) => ({ ...r, hasToken: token !== undefined }));
  }
  out.keptSets = (inst.keptSets || []).map((set) => {
    const kept = { ...set };
    if (kept.db) {
      const db = { ...kept.db };
      if (db.password !== undefined) db.password = '';
      if (db.replication) db.replication = { ...db.replication, password: '' };
      if (db.formerMain) db.formerMain = { ...db.formerMain, code: '' };
      kept.db = db;
    }
    if (kept.join) kept.join = { ...kept.join, code: '' };
    return kept;
  });
  return out;
}

const REGISTRY_UNREAD = 'The instance registry (instances.json) cannot be read';

/** Why instances.json cannot be read right now, or null when it reads (or is absent). */
export function registryFault(): string | null {
  if (!brokenRegistryLoads.has(loadRegistry())) return null;
  return `${REGISTRY_UNREAD}, so the bot list is unknown and every change is refused. Repair or replace instances.json (${corruptCopyNote(REGISTRY_FILE)}).`;
}

/**
 * What an operation that may not begin answers while instances.json cannot be read, or null when it reads. With
 * `step` it is part of another operation, which may have changed something already, so only the sentence stands.
 */
export function operationFault(step = false): string | null {
  const fault = registryFault();
  return fault && (step ? fault : `${fault} Nothing was changed.`);
}

/** Why a lookup found no bot. */
export function noBotText(): string {
  return registryFault() ?? 'Bot not found';
}

/** Why a lookup came back empty, as a reason inside another sentence: `otherwise` only when the registry reads. */
export function faultReason(otherwise: string): string {
  return registryFault()?.replace(/\.$/, '') ?? otherwise;
}

const noBotReason = () => faultReason('Bot not found');

/** Why a check that reads every bot's record can't answer, as a reason inside another sentence. */
export function unlistedReason(): string {
  return faultReason('the list of bots could not be read');
}

/** It tells nothing of what an operation changed before: a start inside a restart reads it after the stop. */
const unlistedRefusal = (): { success: false; error: string } => ({ success: false, error: unlistedReason() });

/** The refusal of an operation whose bot was not found: 503 while instances.json cannot be read. */
export function noBot(step = false): { status: number; error: string } {
  const fault = operationFault(step);
  return fault ? { status: 503, error: fault } : { status: 404, error: 'Bot not found' };
}

function refuseBrokenRegistry(registry: InstanceRegistry): void {
  if (brokenRegistryLoads.has(registry)) throw new Error(registryFault() || `${REGISTRY_UNREAD}, so nothing was saved. Repair or replace instances.json (${corruptCopyNote(REGISTRY_FILE)}).`);
}

function brokenRegistryError(): Error {
  return new Error(`${REGISTRY_UNREAD}, so nothing was saved: a save would erase every bot it lists. Repair or replace instances.json (${corruptCopyNote(REGISTRY_FILE)}).`);
}

/** The record a set or clear changes (undefined: a clear has nothing to remove); throws on a broken registry or a set with no record. */
function recordToUpdate(registry: InstanceRegistry, botId: string, isSet: boolean): InstanceConfig | undefined {
  if (brokenRegistryLoads.has(registry)) throw brokenRegistryError();
  const instance = registry.instances[botId];
  if (!instance && isSet) throw new Error(`the bot ${botId} is not in the instance registry, so nothing was saved`);
  return instance;
}

/** `quiet`: the caller logs a refused write itself. */
function saveRegistrySync(registry: InstanceRegistry, { quiet = false }: { quiet?: boolean } = {}): void {
  const state = storeFileState(REGISTRY_FILE);
  if (brokenRegistryLoads.has(registry) || state.kind === 'broken') throw brokenRegistryError();
  putSettledForms(registry);
  try {
    const instances: InstanceRegistry['instances'] = {};
    for (const [id, inst] of Object.entries(registry.instances)) {
      instances[id] = withRecordSecretsEncrypted(withStoredErrorsScrubbed(inst));
    }
    // Atomic write: a truncated/interrupted write (e.g. the container killed mid-save
    // during a rebuild) would otherwise corrupt the file, and the next load would
    // silently fall back to an empty registry and then persist it - losing every bot.
    writeFileAtomic(REGISTRY_FILE, JSON.stringify({ ...registry, instances }, null, 2));
  } catch (error) {
    if (!quiet) console.error('[ContainerManager] Failed to save registry:', error);
    throw error;
  }
}

// Synchronous so that each mutator's load -> modify -> save is atomic on the single
// JS thread. A deferred (queued) write let a concurrent mutator load a stale snapshot
// and then revert another's field (e.g. the reconciler clobbering lastBuiltCommit).
function saveRegistry(registry: InstanceRegistry): void {
  saveRegistrySync(registry);
}

/** Point the orphaned instances whose source URL matches at a newly added source. */
export function reassociateWithSource(sourceId: string, matchesUrl: (instanceSourceUrl: string) => boolean): void {
  const registry = loadRegistry();
  if (brokenRegistryLoads.has(registry)) {
    console.warn(`[ContainerManager] No bot was re-associated with source ${sourceId}: ${registryFault() || 'the instance registry (instances.json) cannot be read'}`);
    return;
  }
  const matched = Object.values(registry.instances).filter(inst => inst.sourceId === null && !!inst.sourceUrl && matchesUrl(inst.sourceUrl));
  if (matched.length === 0) return;
  const now = new Date().toISOString();
  for (const inst of matched) {
    inst.sourceId = sourceId;
    inst.updatedAt = now;
  }
  saveRegistry(registry);
  for (const inst of matched) console.log(`[ContainerManager] Re-associated instance ${inst.id} (${inst.displayName}) with source ${sourceId}`);
}

// ─── Registry Accessors ───

// Open button gating: a bot that implements the readiness ping (POST
// /webui-ready) flips webUiReady precisely at boot; any other bot is treated
// reachable once this grace period since its last start elapses, so the gate
// never sticks on bots that do not ping.
const WEBUI_READY_GRACE_MS = 90000;

export function isBotWebUiReady(inst: InstanceConfig): boolean {
  if (inst.webUiReady) return true;
  if (typeof inst.lastStartAt === 'number') return Date.now() - inst.lastStartAt > WEBUI_READY_GRACE_MS;
  return true; // never (re)started under readiness tracking: do not gate
}

/**
 * fenceRead: a start's write fence read, as the end of warning, or null when it found none; absent when no read ran.
 * `applied`, `unsure`, `text`, `refused`, `online`, `stays`, `asks` and `left` tell the outcome of a work and never leave this file
 * (withoutInnerFields): a start applied a waiting change, docker gave no answer that confirms the end, the text the work made
 * of its end, why a stop had nothing to do, so that the outcome before it stands, that an update or a chain started the
 * bot and its report is to be waited for, the warning without the bot's reason why it stays in maintenance, the question at
 * which the work stopped, and the bot before it when the work left it in another state. So do
 * `stopped`, the stop inside a restart failed and nothing was started, `filesUnseen`, docker did not show an app
 * that has the settings files the start had to deliver: what it said of the app, 'another' when a file was not delivered,
 * `listed`, the sentences of `warning` that `notApplied` lists the changes of, and `unconfirmed`, what the start cannot confirm, a sentence for each: something that tells what only a build brings in does not
 * read now, or docker did not show the app, so a change that waited may not be in use; and `order`, why the order Running
 * before the start was refused, or was given and is not settled.
 */
export type LaneResult = { success: boolean; error?: string; warning?: string; notApplied?: string[]; fenceRead?: string | null; applied?: true; unsure?: true; text?: string; refused?: 'stopped' | 'running'; online?: true; stays?: { besides?: string }; stopped?: false; filesUnseen?: AppSeen; listed?: string[]; unconfirmed?: string[]; order?: { refused: string } | { open: string }; asks?: WorkQuestion; left?: ChainBefore };

function withoutInnerFields<T extends LaneResult>(result: T): T {
  if (!('applied' in result || 'unsure' in result || 'text' in result || 'refused' in result || 'online' in result || 'stays' in result || 'stopped' in result || 'filesUnseen' in result || 'listed' in result || 'unconfirmed' in result || 'order' in result || 'asks' in result || 'left' in result)) return result;
  const { applied, unsure, text, refused, online, stays, stopped, filesUnseen, listed, unconfirmed, order, asks, left, ...answer } = result;
  return answer as T;
}
/** `commit` is the source commit the build pinned, also on a build that failed after it; `unfetched`: a required fetch failed; `composeChanged`: it failed, and the deployed compose could not be put back; `pulled`: it failed after the pull of the image of a bot from an image; `buildRan`: it failed after a docker build had run or files of the bot may have been written. */
export type BuildResult = LaneResult & { commit?: string; unfetched?: true; composeChanged?: true; pulled?: true; buildRan?: true };
/**
 * `requireFetch`: a source that cannot be fetched fails the build; without it the build takes the newest commit fetched before.
 * `commit`: builds this commit of the clone and fetches nothing; the clone is back on its branch when the build returns.
 * `forStart`: the same operation starts the bot next, so the build leaves it to that start to end the mark "Not applied".
 * `keepImage`: a bot from a ready image keeps the one that is on this machine, and nothing is pulled.
 */
export interface BuildOptions { requireFetch?: boolean; commit?: string; forStart?: boolean; keepImage?: true }

// A transient status with no live op was left by an op whose closing write was
// refused, or one that died with the manager while the boot reset could not
// write: served as error so the card's controls stay live. A chain whose end is
// held in memory is left out.
function servedStatus(inst: InstanceConfig): InstanceConfig {
  const transient = inst.status === 'building' || inst.status === 'starting' || inst.status === 'stopping';
  const served = transient && !activeOps.has(inst.id) ? { ...inst, status: 'error' as const } : inst;
  if (!served.chain || chainOpen(served)) return served;
  const { chain, ...rest } = served;
  return rest;
}

/** The status as stored, before a transient with no live op is served as error. */
export function storedStatus(inst: InstanceConfig): InstanceConfig['status'] {
  return loadRegistry().instances[inst.id]?.status ?? inst.status;
}

export function getAllBots(): InstanceConfig[] {
  const registry = loadRegistry();
  return Object.values(registry.instances).map(servedStatus);
}

/** Every bot, or null while instances.json cannot be read: the same read gives both, so unreadable never looks like none. */
export function listedBots(): InstanceConfig[] | null {
  const registry = loadRegistry();
  return brokenRegistryLoads.has(registry) ? null : Object.values(registry.instances).map(servedStatus);
}

export function getBot(botId: string): InstanceConfig | null {
  const registry = loadRegistry();
  const inst = registry.instances[botId];
  return inst ? servedStatus(inst) : null;
}

// Aliases
export const getAllInstances = getAllBots;
export const getInstance = getBot;

/**
 * Read env vars from a docker-compose.yml. Picks the build-target service (or first).
 * Handles both array ("KEY=value") and object ({ KEY: value }) environment formats.
 * The keys only the manager writes for the app of `sourceUrl` are left out.
 * Returns null if the file is missing or unparseable.
 */
export function readEnvsFromComposeFile(composePath: string, sourceUrl: string | null | undefined): Record<string, string> | null {
  const managerKeys = managerEnvKeys(sourceUrl);
  try {
    if (!fs.existsSync(composePath)) return null;
    const raw = fs.readFileSync(composePath, 'utf-8');
    const compose = YAML.parseDocument(raw).toJSON();
    const services = compose?.services;
    if (!services || typeof services !== 'object') return null;

    const xcBuild = (compose['x-casaos'] as Record<string, unknown> | undefined)?.build;
    const serviceNames = Object.keys(services);
    const targetName = (typeof xcBuild === 'string' && services[xcBuild]) ? xcBuild : serviceNames[0];
    if (!targetName) return null;

    const env = services[targetName]?.environment;
    const out: Record<string, string> = {};

    if (Array.isArray(env)) {
      for (const entry of env) {
        if (typeof entry !== 'string') continue;
        const eq = entry.indexOf('=');
        if (eq < 0) continue;
        const key = entry.slice(0, eq);
        const value = composeEnvLiteral(entry.slice(eq + 1));
        if (key && !managerKeys.has(key)) out[key] = value;
      }
    } else if (env && typeof env === 'object') {
      for (const [key, value] of Object.entries(env)) {
        if (!managerKeys.has(key)) out[key] = composeEnvLiteral(String(value ?? ''));
      }
    }

    return Object.keys(out).length > 0 ? out : null;
  } catch (err) {
    console.warn(`[ContainerManager] Failed to parse compose for env restore (${composePath}):`, err);
    return null;
  }
}

// ─── Instance Creation ───

/** What an add stores with the new bot. `source`: the id of the source that its form names. */
export interface NewBotAdd {
  form: string;
  source: string;
  files: configFileManager.BotConfigFile[];
  repos: ModuleRepoEntry[];
  chain: ChainRecord;
  /** Called in the turn of the save. */
  begin(bot: InstanceConfig): void;
  /** Called before the throw when a store refused, so that there is no bot. */
  refused(left: LeftOfAdd): void;
}

/** What a refused add left on the disk: nothing; what the next start of the manager removes; what stays for good, since there is no list of bots; what stays until that list reads again; or why it can't be told. */
export type LeftOfAdd = 'nothing' | 'until the next start' | 'for good' | 'until the list reads' | { unchecked: string };

/** The names of the chosen secrets that a compose file holds; null when its list does not read. */
export function readSecretNamesFromComposeFile(composePath: string): string[] | null {
  try {
    const names = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON()?.[SECRETS_KEY] ?? [];
    return Array.isArray(names) && names.every(name => typeof name === 'string') ? names : null;
  } catch {
    return null;
  }
}

/** Thrown when a bot has the form's id already. */
export class AddedAlready extends Error {
  constructor(readonly botId: string) { super('This form has added a bot already'); }
}

/** In the folder of a new bot until its record is saved. */
const addMarkOf = (botId: string): string => path.join(getBotDir(botId), '.adding');

function refuseUsedForm(registry: InstanceRegistry, add: NewBotAdd | undefined): void {
  const bot = add && Object.values(registry.instances).find(b => b.addForm === add.form);
  if (bot) throw new AddedAlready(bot.id);
}

/**
 * Stores a new bot without a pause: the mark, the settings files, the values, then the record. When one is refused, the
 * bot's folder is removed and the error is thrown on. `folder`: made also for a bot without values. `secrets`: the values
 * that are kept as secrets.
 */
function storeNewBot(registry: InstanceRegistry, instance: InstanceConfig, folder: string, vars: Record<string, string>, secrets: string[], add?: NewBotAdd & { vars: string[] }): void {
  const { id } = instance;
  if (absentRegistryLoads.has(registry)) unmarkBeforeFirstSave();
  try {
    makeFolder(getBotDir(id));
    writeFileAtomic(addMarkOf(id), '');
    makeFolder(folder);
    if (add && add.files.length > 0) configFileManager.setConfigFiles(id, add.files);
    if (Object.keys(vars).length > 0) envManager.setEnvVars(id, vars, secrets);
    if (add) {
      if (add.repos.length > 0) instance.firstRepos = firstRepoEntries(add.repos);
      instance.addForm = add.form;
      instance.adding = { vars: add.vars, files: configFileManager.getConfigFilesStrict(id).map(f => f.path), source: add.source };
      instance.chain = add.chain;
    }
    registry.instances[id] = instance;
    saveRegistry(registry);
  } catch (err) {
    const kept = removeNewFolder(id);
    if (kept) console.error(`[Error] ${id}: it was not added, and the folder made for it could not be removed: ${kept}`);
    add?.refused(leftOfAdd(id));
    throw err;
  }
  removeAddMark(id);
  add?.begin(instance);
}

/** Removes the folder of a bot that has no record, the mark after the stores, so that the next start of the manager removes what stays. Answers why it could not be removed. */
function removeNewFolder(botId: string): string | null {
  try {
    for (const dir of [getEnvPath(botId), getDataPath(botId), getBotDir(botId)]) fs.rmSync(dir, { recursive: true, force: true });
    return null;
  } catch (err) {
    return errorText(err);
  }
}

function leftOfAdd(botId: string): LeftOfAdd {
  const mark = storeFileState(addMarkOf(botId));
  if (mark.kind === 'broken') return { unchecked: mark.error };
  if (mark.kind === 'absent') return 'nothing';
  const registry = loadRegistry();
  if (brokenRegistryLoads.has(registry)) return 'until the list reads';
  return absentRegistryLoads.has(registry) ? 'for good' : 'until the next start';
}

/** Answers why the mark could not be removed. */
function takeAddMark(botId: string): string | null {
  try {
    fs.rmSync(addMarkOf(botId), { force: true });
    return null;
  } catch (err) {
    return errorText(err);
  }
}

function removeAddMark(botId: string): void {
  const kept = takeAddMark(botId);
  if (kept) console.error(`[Error] ${botId}: the mark of its add could not be removed from its folder; the next start of the manager tries again: ${kept}`);
}

const ADD_STORES = ['storage.json', 'configFiles.json'].flatMap(name => [name, `${name}.tmp`]);

/** A hash of the bot's values and one of its settings files, as they are stored; `absent` for a store that is not there, null for one that is there and does not read. */
function storedStamps(botId: string): { env: string | null; files: string | null } {
  const stampOf = (name: string, corrupt: boolean): string | null => {
    if (corrupt) return null;
    const file = path.join(getEnvPath(botId), name);
    try {
      return storeFileState(file).kind === 'absent' ? 'absent' : crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
      return null;
    }
  };
  return { env: stampOf('storage.json', envManager.getEnvVarsWithStatus(botId).corrupt), files: stampOf('configFiles.json', configFileManager.getConfigFilesWithStatus(botId).corrupt) };
}

/** The names that the form of a bot stored. `mixed`: a form sent again began to replace the stores, so they can hold settings of two forms, and the names of a store that it changed are those of both. */
export interface FormNames { vars: string[]; files: string[]; source: string; mixed: boolean }

/** Null for a bot without an add that waits for its good end. */
export function formNames({ id, adding }: InstanceConfig): FormNames | null {
  if (!adding) return null;
  const { partly, vars, files, source, mixed = false } = adding;
  if (!partly) return { vars, files, source, mixed };
  // In a store that is as it was nothing was replaced, and a name of the later form alone can be a setting of another screen.
  const now = storedStamps(id);
  const [sameEnv, sameFiles] = [now.env === partly.env, now.files === partly.files];
  return {
    vars: sameEnv ? partly.names.vars : now.env === null ? vars : vars.filter(key => storedKeys(id).includes(key)),
    files: sameFiles ? partly.names.files : now.files === null ? files : files.filter(p => configFileManager.getConfigFiles(id).some(f => f.path === p)),
    source, mixed: mixed || !sameEnv || !sameFiles,
  };
}

/** A name that no store has is none of the form's: whoever stores it later owns it. */
function storedKeys(botId: string): string[] {
  const { vars, undecryptable } = envManager.getEnvVarsWithStatus(botId);
  return [...Object.keys(vars), ...undecryptable];
}

/**
 * Ends `partly` of a form that did not replace the stores whole, before another screen or a work writes one of them: the
 * stamps tell what the form did only until then. Answers null when nothing is left to settle on the disk, the store that
 * does not read, so that this can't be told, or `unsaved` when the list of bots refused the save.
 */
function settleForm(registry: InstanceRegistry, botId: string, clean?: (text: string) => string): { unread: string } | 'unsaved' | null {
  const bot = registry.instances[botId];
  const partly = bot?.adding?.partly;
  if (!partly) return null;
  const now = storedStamps(botId);
  if (now.env === null) return { unread: 'storage.json' };
  if (now.files === null) return { unread: 'configFiles.json' };
  const { vars, files, source, mixed } = formNames(bot)!;
  settledForms.set(partly.id, { vars, files, source, ...(mixed ? { mixed } : {}) });
  try {
    saveRegistry(registry);
  } catch (err) {
    console.error(`[Error] ${botId}: how far a form sent again replaced its stores could not be saved; the manager keeps it in memory, and its next save of the list of bots stores it: ${errorText(err, clean)}`);
    return 'unsaved';
  }
  return null;
}

/** The bot whose stores a form sent again replaces in this turn. */
let replacing: string | null = null;

// A settling that is in memory alone is lost by a restart, and this write would then count as one of the cut form.
botStores.beforeWrite = (botId) => {
  if (botId === replacing) return;
  const registry = loadRegistry();
  if (!unsettledBots || unsettledBots.has(botId)) refuseBrokenRegistry(registry);
  const unsettled = settleForm(registry, botId);
  if (!unsettled) return;
  const [why, until] = unsettled === 'unsaved'
    ? ['the list of bots could not be saved', 'instances.json can be saved again. Check the free space and the permissions of the manager\'s data folder first.']
    : [`${unsettled.unread} cannot be read`, `it reads again. Repair or replace ${unsettled.unread} first.`];
  throw new Error(`A changed form of bot ${botId} was cut off while it was being saved, and can't confirm how far it got, because ${why}; refusing to change the bot's stored settings or settings files until ${until}`);
};

const formMixed = (inst: InstanceConfig): boolean => formNames(inst)?.mixed === true;

/** Whether a folder holds nothing but what an add writes before it saves the bot, or why that could not be read. */
function holdsOnlyAnAdd(botId: string): boolean | { unread: string } {
  try {
    return fs.readdirSync(getBotDir(botId), { withFileTypes: true }).every((entry) => {
      if (entry.name === path.basename(addMarkOf(botId))) return entry.isFile();
      if (!entry.isDirectory()) return false;
      if (entry.name === 'data') return fs.readdirSync(getDataPath(botId)).length === 0;
      return entry.name === 'env' && fs.readdirSync(getEnvPath(botId), { withFileTypes: true }).every(file => file.isFile() && ADD_STORES.includes(file.name));
    });
  } catch (err) {
    return { unread: errorText(err) };
  }
}

/** Without a registry file every bot looks like a cut add: the marks go, so that no later start removes such a folder. */
function unmarkFolders(root: string, folders: string[]): void {
  if (folders.length === 0) return;
  const unmarked: string[] = [];
  for (const id of folders) {
    if (pathState(addMarkOf(id)) === 'absent') continue;
    const kept = takeAddMark(id);
    if (kept) console.error(`[Error] ${id}: there is no instances.json, and the mark .adding could not be removed from the folder ${getBotDir(id)}, so a start of the manager after a bot was added can take it for a cut add and remove it: ${kept}`);
    else unmarked.push(id);
  }
  console.warn(`[Init] There is no instances.json, but ${root} holds folders, so the manager can't tell a bot's folder from one that a cut add left, and it removed none${unmarked.length > 0 ? `. It took the mark .adding off these, so no later start removes them: ${unmarked.join(', ')}` : ''}`);
}

/** The save that makes the registry file would turn a marked folder of a lost bot into a cut add, so the marks go first. */
function unmarkBeforeFirstSave(): void {
  const root = path.dirname(getBotDir('any'));
  if (fs.existsSync(root)) unmarkFolders(root, fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name));
}

/** What the log says of a folder whose removal failed. */
function afterFailedRemoval(botId: string): string {
  const mark = storeFileState(addMarkOf(botId));
  if (mark.kind === 'present') return 'the next start of the manager tries again';
  if (mark.kind === 'broken') return `can't confirm whether the next start of the manager tries again: ${mark.error}`;
  return 'its mark is gone, so an empty or partly removed folder stayed that no later start removes';
}

/** Boot pass, before anything can write a store: removes the folders of adds whose bot was never saved and the mark in the folder of a bot, and settles the forms that a cut left half stored. */
export function removeCutAdds(): void {
  const registry = loadRegistry();
  const root = path.dirname(getBotDir('any'));
  for (const inst of Object.values(registry.instances)) settleForm(registry, inst.id);
  if (brokenRegistryLoads.has(registry) || !fs.existsSync(root)) return;
  const folders = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  if (absentRegistryLoads.has(registry)) {
    unmarkFolders(root, folders);
    return;
  }
  for (const id of folders) {
    if (pathState(addMarkOf(id)) !== 'exists') continue;
    if (registry.instances[id]) {
      removeAddMark(id);
      continue;
    }
    const only = holdsOnlyAnAdd(id);
    if (only !== true) {
      console.warn(`[Init] The folder ${getBotDir(id)} has the mark of an add that did not end and no bot in the list, but it ${only ? `could not be read (${only.unread})` : 'holds more than an add writes'}, so it was left as it is`);
      continue;
    }
    const kept = removeNewFolder(id);
    if (kept) console.error(`[Error] ${id}: the folder of an add that did not end could not be removed (${kept}); ${afterFailedRemoval(id)}`);
    else console.log(`[Init] ${id}: removed the folder of an add whose bot was never saved`);
  }
}

/**
 * Create a new bot instance from a source. `add`: what the form of an add brings beside the values.
 */
export async function createInstance(request: CreateInstanceRequest, add?: NewBotAdd): Promise<InstanceConfig> {
  refuseBrokenRegistry(loadRegistry());
  const sourceFault = sourceManager.sourceRegistryFault();
  if (sourceFault) throw new Error(sourceFault);

  const source = sourceManager.getSource(request.sourceId);
  if (!source) {
    throw new Error(`Source ${request.sourceId} not found`);
  }

  // Prebuilt-image source: create a docker-image instance instead of cloning.
  if (source.sourceType === 'docker-image' && source.imageRef) {
    return createDockerImageInstance({
      displayName: request.displayName || source.composeName || source.imageRef.split('/').pop()!.split(':')[0],
      imageRef: source.imageRef,
      envVars: request.envVars,
      secrets: request.secrets,
    }, add);
  }

  // Derive names. A reserved or already-used name is auto-uniquified
  // ("Bot" -> "Bot 2") rather than rejected. The docker listing runs before the
  // load, so nothing awaits between the load and the save.
  const defaultName = source.composeName || extractRepoName(source.url);
  const foreignProjects = await foreignDockerProjects(Object.keys(loadRegistry().instances));
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  refuseUsedForm(registry, add);
  const existing = Object.values(registry.instances);
  const displayName = makeUniqueName(request.displayName || defaultName, existing, undefined, {
    foreignProjects,
    source: { sourceUrl: source.url, sourceType: 'git' },
  });
  const names = resolveNames(displayName);

  const instanceId = uuidv4();
  const now = new Date().toISOString();
  const updateToken = uuidv4();

  // Detect bot type from source repo
  const repoPath = sourceManager.getSourceRepoPath(request.sourceId);
  let detection = null;
  if (fs.existsSync(repoPath)) {
    detection = detectBotType(repoPath);
    console.log(`[ContainerManager] Instance ${instanceId} detected: type=${detection.type}, hasCompose=${detection.hasCompose}`);
  }

  const mode = findAppCapabilities(source.url)?.companionDb?.env.mode;
  const envVars = { ...(mode ? { [mode.key]: mode.value } : {}), ...request.envVars };
  const secrets = request.secrets ?? [];

  const instance: InstanceConfig = {
    id: instanceId,
    sourceId: request.sourceId,
    sourceUrl: source.url,
    sourceType: 'git',
    displayName: names.displayName,
    sanitizedName: names.sanitizedName,
    titleName: names.titleName,
    status: 'stopped',
    containerIds: [],
    updateToken,
    envVars: withoutSensitiveKeys(envVars, secrets),
    botType: detection?.type,
    hasDatabase: detection?.hasDatabase,
    databases: detection?.databases,
    needsLavalink: detection?.needsLavalink,
    hasWebDashboard: detection?.hasWebDashboard,
    tokenVarName: detection?.tokenVarDetected ? detection.tokenVarName : undefined,
    lastBuiltCommit: null,
    createdAt: now,
    updatedAt: now,
  };

  // Create-time env goes through the store so sensitive values land encrypted;
  // the record keeps only the non-sensitive keys.
  storeNewBot(registry, instance, getEnvPath(instanceId), envVars, secrets, add && { ...add, vars: Object.keys(request.envVars ?? {}) });

  console.log(`[ContainerManager] Instance ${instanceId} created ("${displayName}" -> ${names.sanitizedName})`);
  return instance;
}

/**
 * Create a new bot instance from a Docker image (no source needed).
 */
export async function createDockerImageInstance(request: CreateDockerImageInstanceRequest, add?: NewBotAdd): Promise<InstanceConfig> {
  refuseBrokenRegistry(loadRegistry());
  const foreignProjects = await foreignDockerProjects(Object.keys(loadRegistry().instances));
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  refuseUsedForm(registry, add);

  // Auto-uniquify a reserved or already-used name ("Bot" -> "Bot 2").
  const existing = Object.values(registry.instances);
  const names = resolveNames(makeUniqueName(request.displayName, existing, undefined, {
    foreignProjects,
    source: { sourceUrl: null, sourceType: 'docker-image', imageRef: request.imageRef },
  }));

  const instanceId = uuidv4();
  const now = new Date().toISOString();
  const updateToken = uuidv4();

  const instance: InstanceConfig = {
    id: instanceId,
    sourceId: null,
    sourceUrl: null,
    sourceType: 'docker-image',
    imageRef: request.imageRef,
    displayName: names.displayName,
    sanitizedName: names.sanitizedName,
    titleName: names.titleName,
    status: 'stopped',
    containerIds: [],
    updateToken,
    envVars: withoutSensitiveKeys(request.envVars, request.secrets ?? []),
    lastBuiltCommit: null,
    createdAt: now,
    updatedAt: now,
  };

  // Same create-time routing as the git lane: store first, filtered record.
  const envVars = request.envVars ?? {};
  storeNewBot(registry, instance, getDataPath(instanceId), envVars, request.secrets ?? [], add && { ...add, vars: Object.keys(envVars) });

  console.log(`[ContainerManager] Docker-image instance ${instanceId} created (${request.imageRef})`);
  return instance;
}

/**
 * Update instance auto-update settings.
 */
export function updateInstanceAutoUpdate(botId: string, autoUpdate: boolean, autoUpdateInterval?: number, autoUpdateHour?: number): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;

  instance.autoUpdate = autoUpdate;
  if (autoUpdateInterval !== undefined) {
    instance.autoUpdateInterval = autoUpdateInterval;
  }
  if (autoUpdateHour !== undefined) {
    instance.autoUpdateHour = Math.max(0, Math.min(23, autoUpdateHour));
  }
  instance.updatedAt = new Date().toISOString();
  registry.instances[botId] = instance;
  saveRegistry(registry);
  return instance;
}

export const firstRepoEntries = (repos: ModuleRepoEntry[]): FirstRepo[] =>
  repos.map(r => ({ id: uuidv4(), name: r.name, url: r.url, branch: r.branch, ...(r.githubToken ? { token: r.githubToken } : {}) }));

/** Keeps the module repositories of the install form on the record until the bot has them; a second call replaces the first one's. */
export function setFirstRepos(botId: string, repos: ModuleRepoEntry[]): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;
  instance.firstRepos = firstRepoEntries(repos);
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return instance;
}

/** One registry save of an entry's state (null removes a field); false when the entry is gone. */
export function patchFirstRepo(botId: string, entryId: string, patch: { sent?: FirstRepo['sent'] | null; refused?: string | null; error?: string | null }): boolean {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  const at = instance?.firstRepos?.findIndex(r => r.id === entryId) ?? -1;
  if (!instance || at < 0) return false;
  const was = instance.firstRepos![at];
  const next = Object.fromEntries(Object.entries({ ...was, ...patch }).filter(([, v]) => v !== null && v !== undefined)) as unknown as FirstRepo;
  if (JSON.stringify(next) === JSON.stringify(was)) return true;
  instance.firstRepos![at] = next;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return true;
}

/** Takes an entry off the record and returns it, or null when it is gone already. */
export function dropFirstRepo(botId: string, entryId: string): FirstRepo | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  const entry = instance?.firstRepos?.find(r => r.id === entryId);
  if (!instance || !entry) return null;
  instance.firstRepos = instance.firstRepos!.filter(r => r !== entry);
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return entry;
}

/**
 * Update the backup schedule (enabled / hour).
 */
export function updateInstanceFleetBackup(
  botId: string,
  changes: Partial<FleetBackupConfig>,
  expected?: Partial<FleetBackupConfig>
): { instance: InstanceConfig | null; conflict?: FleetBackupConfig } {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return { instance: null };

  const current = { enabled: instance.fleetBackup?.enabled ?? true, hour: instance.fleetBackup?.hour ?? 4 };
  if (expected) {
    for (const k of Object.keys(expected) as Array<keyof FleetBackupConfig>) {
      if (expected[k] !== undefined && expected[k] !== current[k]) return { instance, conflict: { ...current } };
    }
  }
  instance.fleetBackup = {
    enabled: changes.enabled !== undefined ? changes.enabled : current.enabled,
    hour: changes.hour !== undefined ? changes.hour : current.hour,
  };
  instance.updatedAt = new Date().toISOString();
  registry.instances[botId] = instance;
  saveRegistry(registry);
  return { instance };
}

/**
 * Persist (or clear) the sidecar's replication posture (the rewritten database
 * URL lives only in the encrypted env store). Applies to the compose on the
 * next start. With replication null, keptPlain names the non-TLS lines still
 * in pg_hba.conf for the next start to narrow; a posture carries its own.
 */
export function updateInstanceFleetDbReplication(
  botId: string,
  replication: FleetDbReplication | null,
  keptPlain: string[] = [],
): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance || !instance.fleetDb) return null;
  const { replication: _drop, keptPlain: _kept, ...rest } = instance.fleetDb;
  if (replication) {
    instance.fleetDb = { ...rest, replication };
  } else {
    instance.fleetDb = keptPlain.length > 0 ? { ...rest, keptPlain } : rest;
  }
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return instance;
}

type CompanionRecordPatch = { image?: string; previousImage?: string; restartOwed?: string | null; definitionVersion?: number };

/** One registry save of the image, owed restart or definition version on the database record or the copy's record; false when the record is gone. */
export function updateCompanionRecord(botId: string, owner: 'fleetDb' | 'fleetDbReplica', patch: CompanionRecordPatch): boolean {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  const rec = instance?.[owner];
  if (!instance || !rec) return false;
  const next: Record<string, unknown> = { ...rec };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete next[k];
    else next[k] = v;
  }
  (instance as any)[owner] = next;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return true;
}

/** Records why the next start recreates the database container; a reason already owed is kept beside the new one. */
export function markRestartOwed(botId: string, owner: 'fleetDb' | 'fleetDbReplica', reason: string): void {
  const before = getBot(botId)?.[owner]?.restartOwed;
  const reasons = before ? before.split(' and ') : [];
  if (reasons.includes(reason)) return;
  updateCompanionRecord(botId, owner, { restartOwed: [...reasons, reason].join(' and ') });
}

/** Drops one reason why the next start recreates the database container; the others stay owed. */
export function dropRestartOwed(botId: string, owner: 'fleetDb' | 'fleetDbReplica', reason: string): void {
  const owed = getBot(botId)?.[owner]?.restartOwed?.split(' and ') ?? [];
  if (!owed.includes(reason)) return;
  updateCompanionRecord(botId, owner, { restartOwed: owed.filter(r => r !== reason).join(' and ') || null });
}

/** Clears the reasons a recreate applied, keeping any added since, and records the definition version the container now has. */
export function clearOwedRestart(botId: string, owner: 'fleetDb' | 'fleetDbReplica', applied: string | undefined): void {
  const rec = getBot(botId)?.[owner];
  const now = rec?.restartOwed;
  const done = new Set(applied ? applied.split(' and ') : []);
  const left = now ? now.split(' and ').filter(r => !done.has(r)) : [];
  try {
    // A record with no version takes it at the next start of the bot (upProjectKeepingDatabase).
    updateCompanionRecord(botId, owner, { restartOwed: left.length > 0 ? left.join(' and ') : null, ...(rec?.definitionVersion !== undefined ? { definitionVersion: dbPin.DB_DEFINITION_VERSION } : {}) });
  } catch (err) {
    console.warn(`[Database] ${botId}: the database container was recreated, but that could not be recorded, so the next start recreates it again: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Record the bot role's password for the managed database; null when the instance or its record is gone. */
export function updateInstanceFleetDbPassword(botId: string, password: string): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance || !instance.fleetDb) return null;
  instance.fleetDb = { ...instance.fleetDb, password };
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return instance;
}

/** Persist (or clear) the standby record (PLAN_REPLICATION.md Stage 2). */
export function updateInstanceFleetDbReplica(botId: string, replica: FleetDbReplicaRecord | null): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;
  if (replica) instance.fleetDbReplica = replica;
  else delete instance.fleetDbReplica;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return instance;
}

/** The standby record and its seed record in one registry write. Throws when the registry cannot be saved. */
export function updateInstanceFleetDbReplicaAndSeed(botId: string, replica: FleetDbReplicaRecord, seed: FleetReplicaSeedRecord): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  instance.fleetDbReplica = replica;
  instance.fleetDbReplicaSeed = seed;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** The main's hand-over record and the seed record in one registry write. Throws when the registry cannot be saved. */
export function updateInstanceFleetDbHandoverAndSeed(botId: string, handover: FleetDbHandover, seed: FleetReplicaSeedRecord): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance?.fleetDb) throw new Error('the bot holds no main database record any more');
  instance.fleetDb.handover = handover;
  instance.fleetDbReplicaSeed = seed;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** The volumes Remove replica left on this instance, oldest first. */
export function replicaVolumesLeft(instance: InstanceConfig): FleetDbReplicaKeptEntry[] {
  return Array.isArray(instance.fleetDbReplicaKept) ? instance.fleetDbReplicaKept : [];
}

/** Records a volume Remove replica left, as the newest entry; an earlier entry for the same volume is replaced. */
export function updateInstanceFleetDbReplicaKept(botId: string, entry: FleetDbReplicaKeptEntry): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) return;
  instance.fleetDbReplicaKept = [...replicaVolumesLeft(instance).filter(e => e.volume !== entry.volume), entry];
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Records that a provision cleared one left volume, in its place in the list; a volume with no entry stays unrecorded. */
export function markInstanceFleetDbReplicaKeptCleared(botId: string, volume: string, clearedAt: string): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance || !replicaVolumesLeft(instance).some(e => e.volume === volume)) return;
  instance.fleetDbReplicaKept = replicaVolumesLeft(instance).map(e => (e.volume === volume ? { volume, removedAt: e.removedAt, held: 'cleared' as const, clearedAt } : e));
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Drops the record of one left volume; the others stay. */
export function dropInstanceFleetDbReplicaKept(botId: string, volume: string): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance || !replicaVolumesLeft(instance).some(e => e.volume === volume)) return;
  const rest = replicaVolumesLeft(instance).filter(e => e.volume !== volume);
  if (rest.length) instance.fleetDbReplicaKept = rest;
  else delete instance.fleetDbReplicaKept;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/**
 * Throws when the registry cannot be written; null removes the record (Running, settled). Off, and a settled
 * order whose bot docker shows running (botRuns), end the mark of a lane's stop in the same save.
 */
export function updateInstanceMaintenance(botId: string, record: MaintenanceRecord | null, botRuns = false): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  const openBefore = runningIsOpen(instance.maintenance);
  if (record) instance.maintenance = record;
  else delete instance.maintenance;
  if (record?.settled && (record.login === 'blocked' || record.login === 'open')) delete instance.fleetDb?.noStart;
  if (botRuns || record?.state === 'off') delete instance.laneStoppedAt;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  if (openBefore && !runningIsOpen(record)) runningSettled(botId, record);
}

/** Whether an order Running still has something to do that the state check finishes: until then the bot can wait in maintenance. */
const runningIsOpen = (record: MaintenanceRecord | null | undefined): boolean =>
  record?.state === 'running' && (!record.settled || record.hook === 'unconfirmed');

/** Tells the wait for "online", or the work that ordered Running, from when a waiting report of the bot stands. */
function runningSettled(botId: string, record: MaintenanceRecord | null): void {
  const work = worksOf(botId).find(w => w.kind !== 'backup');
  const waited = onlineWaits.get(botId);
  // An order out of a state that never settled does not name it as its prior.
  const leaves = [record?.prior?.state, work?.stateBefore, waited?.before.state].some(state => state && state !== 'running');
  const from = Date.now() + (leaves ? LEFT_MAINTENANCE_MS : UPDATE_CHECK.waitingMs);
  if (work) work.waitingFrom = from;
  const rule = waited?.rule;
  if (!rule) return;
  rule.from = from;
  rule.moved?.();
}

/** Throws when the registry cannot be written; null closes the record, and `last` (when given) lands in the same save. */
export function updateInstanceMigrate(botId: string, record: MigrateRecord | null, last?: MigrateLast): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (record) instance.migrate = record;
  else delete instance.migrate;
  if (last) instance.migrateLast = last;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

const KEPT_OP_NAMES: Record<KeptOpKind, string> = { 'new-start': 'Start on a new database', 'put-back': 'Put back', delete: 'Delete' };

export function keptOpName(op: KeptOpKind): string {
  return KEPT_OP_NAMES[op];
}

/** A5: the refusal of a kept operation while another record is open. */
export function keptOpOpenText(open: KeptOpRecord): string {
  return `${keptOpName(open.op)} did not finish on this bot; finish it on the Database screen first; nothing was changed`;
}

export const KEPT_RECORD_CLOSED = 'the record was closed while this ran';

/**
 * Writes keptOp only while none is open, in one load and save; answers A5's text when one is. With `drop`, the same
 * save drops that kept set's volume part (X0, docker says the volume is gone), and answers KEPT_SET_GONE (nothing
 * written) when the set is no longer recorded. Throws when the registry cannot be written.
 */
export function createKeptOpIf(botId: string, record: KeptOpRecord, drop?: { set: string; part: 'db' | 'copy' }): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (instance.keptOp) return keptOpOpenText(instance.keptOp);
  const sets = drop ? keptSetsWithout(instance, drop.set, drop.part) : null;
  if (sets === KEPT_SET_GONE) return KEPT_SET_GONE;
  saveMovingStash(registry, instance, () => {
    if (sets) {
      if (sets.length) instance.keptSets = sets;
      else delete instance.keptSets;
    }
    instance.keptOp = record;
    instance.updatedAt = new Date().toISOString();
  });
  return null;
}

/**
 * Applies patch to keptOp only while its op, set and stamp equal key (an undefined value removes that field);
 * answers KEPT_RECORD_CLOSED otherwise. Throws when the registry cannot be written.
 */
export function saveKeptOpIf(botId: string, key: Pick<KeptOpRecord, 'op' | 'set' | 'stamp'>, patch: Partial<KeptOpRecord>): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  const open = instance.keptOp;
  if (!open || open.op !== key.op || open.set !== key.set || open.stamp !== key.stamp) return KEPT_RECORD_CLOSED;
  const next: Record<string, unknown> = { ...open };
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) delete next[field];
    else next[field] = value;
  }
  instance.keptOp = next as unknown as KeptOpRecord;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return null;
}

/**
 * Writes chain only while none is open; answers chainOpenText when one is. In the place of a chain whose end could not be
 * saved, the same save stores the outcome held for it. `also` changes the bot's record in that save. Throws when the registry cannot be written.
 */
export function openChainIf(botId: string, record: ChainRecord, also?: (inst: InstanceConfig) => void): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (instance.chain && chainOpen(instance)) return chainOpenText(instance.chain);
  const held = instance.chain && heldWorks.get(botId);
  if (held) {
    saveLastWork(botId, held.work, held.failed, record, also);
    return null;
  }
  instance.chain = record;
  also?.(instance);
  saveRegistry(registry);
  return null;
}

/** Whether the chain on this record is the one with this id and has not ended. */
export const isOpenChain = (inst: InstanceConfig, id: string): boolean => inst.chain?.id === id && chainOpen(inst);

/** Applies patch to the open chain with this id, and `also` to the bot's record in the same save; answers KEPT_RECORD_CLOSED when there is none. Throws when the registry cannot be written. */
export function saveChainIf(botId: string, id: string, patch: ChainPatch, also?: (inst: InstanceConfig) => void): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (!isOpenChain(instance, id)) return KEPT_RECORD_CLOSED;
  instance.chain = { ...instance.chain!, ...patch };
  also?.(instance);
  saveRegistry(registry);
  return null;
}

type ChainPatch = Partial<Omit<ChainRecord, 'id' | 'kind'>>;

/** Records the next step of a chain, before that step begins. Throws when it could not be saved or the record is closed; nothing is changed then. */
export function chainStep(botId: string, id: string, step: string, patch: ChainPatch = {}, also?: (inst: InstanceConfig) => void): void {
  const closed = saveChainIf(botId, id, { ...patch, step }, also);
  if (closed) throw new Error(closed);
}

/** chainStep, with the mark "Not applied" in the same save: the step ends in a start, which clears it. */
export function chainStepMarked(botId: string, id: string, step: string, patch: ChainPatch): void {
  chainStep(botId, id, step, patch, (inst) => {
    inst.pendingApply = true;
    inst.updatedAt = new Date().toISOString();
  });
  unmarked.delete(botId);
}

/** Records in one save that the chains of these bots are handed to their rules. Throws when the registry cannot be written. */
export function markChainsResumed(botIds: string[]): void {
  const registry = loadRegistry();
  for (const botId of botIds) {
    const instance = recordToUpdate(registry, botId, true);
    if (instance?.chain) instance.chain = { ...instance.chain, resumed: true };
  }
  saveRegistrySync(registry, { quiet: true });
}

/** The volumes an instance's open new-start or put-back record brings in or sets aside, besides its kept sets. */
function keptOpVolumes(inst: InstanceConfig): string[] {
  const rec = inst.keptOp;
  if (!rec || rec.op === 'delete') return [];
  const out: string[] = [];
  if (rec.op === 'new-start') {
    if (rec.newVolume) out.push(rec.newVolume);
    if (rec.parts.includes('db') && inst.fleetDb) out.push(inst.fleetDb.volume);
    if (rec.parts.includes('copy') && inst.fleetDbReplica) out.push(inst.fleetDbReplica.volume);
    return out;
  }
  const set = (inst.keptSets || []).find(s => s.id === rec.set);
  if (set?.db && inst.fleetDb) out.push(inst.fleetDb.volume);
  if (set?.copy && inst.fleetDbReplica) out.push(inst.fleetDbReplica.volume);
  return out;
}

/**
 * Why a volume is kept data: named by any instance's kept set or by an open record's new volume, or the current
 * volume of an instance whose open record sets it aside. `exceptSet` leaves out that set of the instance `botId`.
 */
export function keptVolumeReason(volume: string, opts: { botId?: string; exceptSet?: string } = {}): string | null {
  const registry = loadRegistry();
  if (brokenRegistryLoads.has(registry)) return `the manager can't confirm it is not kept data (the instance registry cannot be read)`;
  for (const [id, inst] of Object.entries(registry.instances)) {
    const own = id === opts.botId || inst.id === opts.botId;
    const sets = (inst.keptSets || []).filter(s => !(own && opts.exceptSet !== undefined && s.id === opts.exceptSet));
    if (sets.some(s => s.db?.volume === volume || s.copy?.volume === volume) || keptOpVolumes(inst).includes(volume)) {
      return `it is kept by ${inst.displayName || id}'s Kept data`;
    }
  }
  return null;
}

/** The instance's open new-start or put-back record, which gates its lanes; a delete record gates none of them. */
export function keptOpOpen(inst: InstanceConfig | null | undefined): KeptOpRecord | null {
  const rec = inst?.keptOp;
  return rec && rec.op !== 'delete' ? rec : null;
}

/** A new-start whose new database is recorded as in use and has not passed its start checks. */
export function newDatabaseUnchecked(inst: InstanceConfig | null | undefined): boolean {
  const rec = inst?.keptOp;
  return !!rec && rec.op === 'new-start' && rec.parts.includes('db') && inst?.fleetDb?.volume === rec.newVolume
    && rec.step !== 'db-up' && rec.step !== 'login';
}

const KEPT_GATE_WHAT: Record<MigrateGateKey, string> = {
  start: 'Start',
  build: 'Update and Build',
  order: 'a state change',
  setup: 'a change of its source or name',
  db: 'a change of its database setup',
  files: 'a change of its files',
  guard: 'this',
};

/** T-G-<key> without its "; nothing was changed" ending. */
export function keptGateText(rec: KeptOpRecord, key: MigrateGateKey): string {
  return `${keptOpName(rec.op)} did not finish on this bot, so ${KEPT_GATE_WHAT[key]} is refused until it does; open the Database screen to run it again`;
}

/** T-G-<key>: the refusal an open new-start or put-back record gives, or an unreadable list of bots; null with no record or a delete record. */
export function keptOpRefusal(botId: string, key: MigrateGateKey): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  const rec = keptOpOpen(bots.find(b => b.id === botId));
  return rec ? { success: false, error: `${keptGateText(rec, key)}; nothing was changed` } : null;
}

/** T-G-SHARER without its "; nothing was changed" ending: another instance's open new-start or put-back record holds this bot, or the list of bots (null) cannot be read. */
export function keptSharerText(botId: string, action: string, bots: InstanceConfig[] | null = listedBots()): string | null {
  if (!bots) return unlistedReason();
  for (const other of bots) {
    const rec = keptOpOpen(other);
    if (!rec || other.id === botId || !rec.sharers.includes(botId)) continue;
    return `${other.displayName}'s ${keptOpName(rec.op)} did not finish, and this bot uses the same database, so ${action} is refused until it does`;
  }
  return null;
}

/** T-G-SHARER: this bot uses the database another instance's open new-start or put-back record set aside. */
export function keptSharerRefusal(botId: string, action: string): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  const text = keptSharerText(botId, action, bots);
  return text ? { success: false, error: `${text}; nothing was changed` } : null;
}

/** T-G-DELETE, or A5's text while a record is open and nothing is kept yet; null when the instance keeps nothing. */
export function keptDeleteRefusal(botId: string): string | null {
  const inst = getBot(botId);
  const sets = inst?.keptSets?.length ?? 0;
  const stuck = (inst?.keptSets ?? []).flatMap(s => (s.by === 'restore' && s.db ? [s.db.volume] : []));
  if (stuck.length) {
    const many = stuck.length > 1;
    return `This bot keeps earlier data (${sets} under Kept data on its Database screen); nothing was changed. The ${many ? 'volumes' : 'volume'} ${listText(stuck)} cannot be dumped because ${many ? 'their databases do' : 'its database does'} not start, so Delete leaves ${many ? 'them' : 'it'} on the disk. `
      + `If nothing in ${many ? 'them' : 'it'} is needed any more, remove ${many ? 'them' : 'it'} in a shell with docker volume rm ${stuck.join(' ')}, which deletes ${many ? 'their' : 'its'} data for good, then use Delete under Kept data, which takes ${many ? 'them' : 'it'} off the list; if a Delete of ${many ? 'one' : 'it'} is open, choose Keep it first`
      + (sets > stuck.length ? '. Put back or delete the rest first' : '');
  }
  if (sets > 0) return `This bot keeps earlier data (${sets} under Kept data on its Database screen); put back or delete each first; nothing was changed`;
  return inst?.keptOp ? keptOpOpenText(inst.keptOp) : null;
}

const listText = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/** What one kept-data swap writes besides the record's step: undefined leaves a field as it is, null deletes it. */
export type KeptSwap = {
  add: KeptDataSet;
  remove?: string;
  fleetDb?: FleetDbRecord | null;
  fleetRestoreError?: FleetRestoreNotice | null;
  fleetDbReplica?: FleetDbReplicaRecord | null;
  fleetJoin?: FleetJoinRecord | null;
};

/**
 * One load and save that lists the database volume in use under Kept data, puts a new database record in its place and
 * writes the restore notice that refuses Running. The database's service leaves the deployed compose just before, so no
 * start can run the kept volume under the new record. Throws, with the compose written back, when either file cannot be
 * written, a kept-data record is open or the bot no longer uses `volume`.
 */
export function setFleetDbAside(botId: string, volume: string, build: (stored: InstanceConfig) => { set: KeptDataSet; fleetDb: FleetDbRecord; notice: FleetRestoreNotice }): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (instance.keptOp) throw new Error(keptOpOpenText(instance.keptOp));
  if (instance.fleetDb?.volume !== volume) throw new Error(`the bot no longer uses the volume ${volume}`);
  const next = build(instance);
  const composePath = resolveComposePath(botId, resolveAppName(botId));
  const compose = fs.existsSync(composePath) ? fs.readFileSync(composePath, 'utf-8') : null;
  const out = takeFleetDbServicesOut(botId);
  if (!out.success) throw new Error(`the deployed compose could not be changed: ${out.error}`);
  try {
    saveMovingStash(registry, instance, () => {
      instance.keptSets = [...(instance.keptSets || []), next.set];
      instance.fleetDb = next.fleetDb;
      instance.fleetRestoreError = next.notice;
      instance.updatedAt = new Date().toISOString();
    });
  } catch (err) {
    try {
      if (compose !== null) rewriteComposeFile(composePath, compose);
    } catch (backErr) {
      throw new Error(`${errorText(err)}; the database's service could not be written back into the deployed compose either (${errorText(backErr)}), and an Update of the bot writes it again`);
    }
    throw err;
  }
}

const sameKeptOp = (open: KeptOpRecord | null | undefined, key: Pick<KeptOpRecord, 'op' | 'set' | 'stamp'>): open is KeptOpRecord =>
  !!open && open.op === key.op && open.set === key.set && open.stamp === key.stamp;

/**
 * Swaps the data in use with a kept set in one load and save, built from the instance as stored, and saves keptOp.step
 * with it, dropping the last stop's lastError and folderGone; answers KEPT_RECORD_CLOSED (nothing written) when keptOp no
 * longer matches key. Throws on a save error.
 */
export function swapKeptData(botId: string, key: Pick<KeptOpRecord, 'op' | 'set' | 'stamp'>, build: (inst: InstanceConfig) => KeptSwap, step: KeptStep): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  const open = instance.keptOp;
  if (!sameKeptOp(open, key)) return KEPT_RECORD_CLOSED;
  const swap = build(instance);
  saveMovingStash(registry, instance, () => {
    instance.keptSets = [...(instance.keptSets || []).filter(s => s.id !== swap.add.id && s.id !== swap.remove), swap.add];
    for (const field of ['fleetDb', 'fleetRestoreError', 'fleetDbReplica', 'fleetJoin'] as const) {
      const value = swap[field];
      if (value === null) delete instance[field];
      else if (value !== undefined) (instance as unknown as Record<string, unknown>)[field] = value;
    }
    const { lastError: _e, folderGone: _g, ...left } = open;
    instance.keptOp = { ...left, step };
    instance.updatedAt = new Date().toISOString();
  });
  return null;
}

/**
 * Closes keptOp in one load and save with its outcome in keptLast, the maintenance record when given and the kept
 * sets as `sets` leaves them; answers KEPT_RECORD_CLOSED (nothing written) when keptOp no longer matches key.
 */
export function closeKeptOp(botId: string, key: Pick<KeptOpRecord, 'op' | 'set' | 'stamp'>, close: { last: Omit<KeptLast, 'at'>; maintenance?: MaintenanceRecord; sets?: (sets: KeptDataSet[]) => KeptDataSet[] }): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (!sameKeptOp(instance.keptOp, key)) return KEPT_RECORD_CLOSED;
  const sets = close.sets ? close.sets(instance.keptSets || []) : null;
  saveMovingStash(registry, instance, () => {
    delete instance.keptOp;
    instance.keptLast = { ...close.last, at: new Date(Date.now()).toISOString() };
    if (close.maintenance) instance.maintenance = close.maintenance;
    if (sets) {
      if (sets.length) instance.keptSets = sets;
      else delete instance.keptSets;
    }
    instance.updatedAt = new Date().toISOString();
  });
  return null;
}

export const KEPT_SET_GONE = 'the kept data is no longer recorded';

/**
 * X0: drops a kept set's volume part (docker says the volume is gone) in one load and save, while no record is open;
 * a set left naming no volume and no folder is removed. Answers A5's text or KEPT_SET_GONE (nothing written).
 */
export function dropKeptPart(botId: string, setId: string, part: 'db' | 'copy'): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (instance.keptOp) return keptOpOpenText(instance.keptOp);
  const left = keptSetsWithout(instance, setId, part);
  if (left === KEPT_SET_GONE) return KEPT_SET_GONE;
  saveMovingStash(registry, instance, () => {
    if (left.length) instance.keptSets = left;
    else delete instance.keptSets;
    instance.updatedAt = new Date().toISOString();
  });
  return null;
}

/** The kept sets with `part` dropped from the set `setId`, a set left naming no volume and no folder removed; KEPT_SET_GONE when the set is not recorded. */
function keptSetsWithout(instance: InstanceConfig, setId: string, part: 'db' | 'copy'): KeptDataSet[] | typeof KEPT_SET_GONE {
  const sets = instance.keptSets || [];
  const set = sets.find(s => s.id === setId);
  if (!set) return KEPT_SET_GONE;
  const next: KeptDataSet = { ...set };
  delete next[part];
  if (part === 'db') delete next.restoreNotice;
  return sets.flatMap(s => (s.id !== setId ? [s] : next.db || next.copy || next.folder ? [next] : []));
}

/**
 * X11: closes an open Delete record in one load and save while it matches key and its step is before 'removing',
 * with keptLast. Answers KEPT_RECORD_CLOSED or 'removing' (nothing written).
 */
export function closeKeptDeleteIf(botId: string, key: Pick<KeptOpRecord, 'op' | 'set' | 'stamp'>, last: Omit<KeptLast, 'at'>): string | null {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (!sameKeptOp(instance.keptOp, key)) return KEPT_RECORD_CLOSED;
  if (instance.keptOp.step === 'removing') return 'removing';
  delete instance.keptOp;
  instance.keptLast = { ...last, at: new Date(Date.now()).toISOString() };
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return null;
}

/** `docker inspect` of one container by its exact name: null when docker did not say; "no such container" is stopped. */
export function containerRunningExact(name: string): Promise<boolean | null> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['inspect', '-f', '{{.State.Running}}', name], { timeout: 10_000 }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout).trim() === 'true');
      resolve(/no such object|no such container/i.test(String(stderr || err.message)) ? false : null);
    });
  });
}

/**
 * `docker stop` of one container by its exact name, then the inspect read; a missing container counts as stopped.
 * unconfirmed: the stop or the read after it got no answer, so whether the container runs is not known.
 * stillRuns: the stop exited 0 and the read after it showed the container running.
 */
export async function stopContainerOutcome(name: string, graceSec: number): Promise<{ ok: true } | { ok: false; error: string; unconfirmed: boolean; stillRuns: boolean }> {
  const failed = await new Promise<{ error: string; unconfirmed: boolean } | null>(resolve => {
    execFileGuarded('docker', ['stop', '--time', String(graceSec), name], { timeout: (graceSec + 30) * 1000 }, (err, _stdout, stderr) => {
      if (!err) return resolve(null);
      const text = errorText({ stderr, message: err.killed ? `docker did not answer within ${graceSec + 30} s` : err.message });
      resolve(/no such container/i.test(text) ? null : { error: text, unconfirmed: err.killed === true });
    });
  });
  if (failed) return { ok: false, ...failed, stillRuns: false };
  const running = await containerRunningExact(name);
  if (running === null) return { ok: false, error: `docker did not say whether ${name} stopped`, unconfirmed: true, stillRuns: false };
  return running ? { ok: false, error: `${name} still runs`, unconfirmed: false, stillRuns: true } : { ok: true };
}

/** `docker stop` of one container by its exact name, then the inspect read; a missing container counts as stopped. */
export async function stopContainerExact(name: string, graceSec: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await stopContainerOutcome(name, graceSec);
  return r.ok ? r : { ok: false, error: r.error };
}

/** Takes the managed database services out of the deployed compose; a compose without them is not written. */
export function takeFleetDbServicesOut(botId: string): LaneResult {
  const composePath = resolveComposePath(botId, resolveAppName(botId));
  const stripped = strippedDeployedCompose(composePath, removeFleetDbServices);
  if (stripped.error) return { success: false, error: stripped.error };
  if (stripped.content === null) return { success: true };
  try {
    if (stripped.content !== fs.readFileSync(composePath, 'utf-8')) rewriteComposeFile(composePath, stripped.content);
    return { success: true };
  } catch (err) {
    return { success: false, error: errorText(err) };
  }
}

/**
 * Writes the database service of `db` into the deployed compose in one rewrite: both database services out, the
 * service in, and its published port set from `db.replication` as syncComposeEnvVars sets it. Equal content is not written.
 * `service`: the service's name when the file no longer holds it.
 */
export async function writeFleetDbService(botId: string, db: FleetDbRecord, service?: string): Promise<LaneResult> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotReason() };
  const composePath = resolveComposePath(botId, resolveAppName(botId));
  try {
    const raw = fs.readFileSync(composePath, 'utf-8');
    const mode = await getDeploymentMode();
    const deployedServices = (YAML.parseDocument(raw).toJSON()?.services || {}) as Record<string, any>;
    const deployedKey = Object.keys(deployedServices).find(k => deployedServices[k]?.container_name === db.containerName);
    const deployedImage = deployedKey ? deployedServices[deployedKey]?.image : undefined;
    const image = db.image || (typeof deployedImage === 'string' ? deployedImage : undefined);
    const spec = { containerName: db.containerName, volume: db.volume, password: db.password ?? '', user: db.user, db: db.db, ...(image ? { image } : {}) };
    const added = addFleetPostgresService(removeFleetDbServices(raw), { ...instance, envVars: mergedEnvVars(instance) } as any, spec, { mode });
    const compose = YAML.parseDocument(added).toJSON();
    const svc = Object.values((compose?.services || {}) as Record<string, any>).find(s => s?.container_name === db.containerName);
    if (!svc) throw new Error('the compose has no services section');
    const ports = Array.isArray(svc.ports) ? svc.ports.filter((p: unknown) => !(typeof p === 'string' && p.endsWith(':5432'))) : [];
    if (db.replication) ports.push(`${db.replication.hostPort}:5432`);
    if (ports.length > 0) svc.ports = ports;
    else delete svc.ports;
    const key = deployedKey ?? service;
    if (key && key !== 'fleet-postgres') dbPin.renameService(compose, 'fleet-postgres', key);
    const next = YAML.stringify(compose, { lineWidth: 0 });
    const changed = JSON.stringify(svc) !== JSON.stringify(deployedKey ? deployedServices[deployedKey] : null);
    // A container that is gone is created from the file by the next up; one that exists keeps its old definition until a recreate.
    if (changed && instance.fleetDb?.containerName === db.containerName && ['running', 'stopped'].includes(String(await dbPin.containerState(db.containerName)))) {
      markRestartOwed(botId, 'fleetDb', dbPin.WRITTEN_REASON);
    }
    if (next !== raw) rewriteComposeFile(composePath, next);
    return { success: true };
  } catch (err) {
    return { success: false, error: errorText(err) };
  }
}

export const migrateTo = (rec: MigrateRecord) => (rec.to === 'postgres' ? 'Postgres' : 'JSON files');

export const MIGRATE_GATE = {
  order: (x: string) => `A data migration to ${x} is open on this bot, so its state cannot change until the migration ends; nothing was changed`,
  start: (x: string) => `A data migration to ${x} is open on this bot; it starts only through Migrate, so press Migrate to go on`,
  build: (x: string) => `A data migration to ${x} is open on this bot; Update waits until it ends, and Build until the migration waits for you; nothing was changed`,
  envKey: (x: string, modeKey: string, urlKey: string) => `A data migration to ${x} is open on this bot, so ${modeKey} and ${urlKey} cannot change until it ends; nothing was changed`,
  envPort: (x: string) => `A data migration to ${x} is open on this bot, so PGPORT, which the bot's Postgres driver reads for an address with no port, cannot change until it ends; nothing was changed`,
  files: (x: string) => `A data migration to ${x} is open on this bot, so its files cannot change until it ends; nothing was changed`,
  db: (x: string) => `A data migration to ${x} is open on this bot, so its database setup cannot change until it ends; nothing was changed`,
  guard: (x: string) => `A data migration to ${x} is open on this bot, and its database login is open for it, so this waits until the migration ends; nothing was changed`,
  setup: (x: string) => `A data migration to ${x} is open on this bot, so its source and its project name cannot change until it ends; nothing was changed`,
  heldDb: (other: string, x: string) => `${other}'s data migration to ${x} is open on the database this bot uses, so this bot's database setup cannot change until that migration ends; nothing was changed`,
  heldOrder: (other: string, x: string) => `${other}'s data migration to ${x} is open on the database this bot uses, so this bot's state cannot change until that migration ends; nothing was changed`,
  destUrl: (owner: string) => `A data migration to Postgres is open on this bot and waits for the Database URL of the database the copy went to; the URL given names a database in ${owner}'s managed database container, and Migrate does not move a bot onto another bot's managed database; nothing was changed`,
  needsBuild: "the bot's image or compose is missing, and a build in the middle of a migration would rewrite the compose, so the manager did not build it",
};

type MigrateGateKey = Exclude<keyof typeof MIGRATE_GATE, 'needsBuild' | 'envKey' | 'envPort' | 'heldDb' | 'heldOrder' | 'destUrl'>;

/** The refusal an open migration record gives, in every phase, or an unreadable list of bots; null only when no record is open. */
export function migrateRefusal(botId: string, text: MigrateGateKey): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  const rec = bots.find(b => b.id === botId)?.migrate;
  if (!rec) return null;
  return { success: false, error: MIGRATE_GATE[text](migrateTo(rec)) };
}

/** MG-SHARER-HELD: another instance's open record holds this one (stopped by its M5, or found at its adoption and left as it runs); only that record's close (at closing, under its op) may start it. An unreadable list of bots refuses too. */
export function sharerRefusal(botId: string, opts: { closingStart?: boolean } = {}): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  for (const other of bots) {
    const rec = other.migrate;
    if (!rec || other.id === botId || !rec.sharers?.includes(botId)) continue;
    if (opts.closingStart && rec.phase === 'closing' && activeOps.get(other.id) === 'migrate') continue;
    const self = bots.find(b => b.id === botId);
    return { success: false, error: `${self?.displayName ?? botId} is held by ${other.displayName}'s open data migration to ${migrateTo(rec)}, since it uses the same database; try again once that migration ends; nothing was changed` };
  }
  return null;
}

export type MigrationHold = { other: InstanceConfig; rec: MigrateRecord };

/** Every other instance's open record that lists this bot in `sharers`, in registry order; null when the list of bots cannot be read. */
export function migrationHolds(botId: string, bots: InstanceConfig[] | null = listedBots()): MigrationHold[] | null {
  if (!bots) return null;
  const out: MigrationHold[] = [];
  for (const other of bots) {
    const rec = other.migrate;
    if (!rec || other.id === botId) continue;
    if (rec.sharers?.includes(botId)) out.push({ other, rec });
  }
  return out;
}

/** D63: the instance of `bots` whose managed database container a URL or `host:port/db` names, by container name or by replication address and port. */
export function databaseHostOf(address: string, bots: InstanceConfig[]): InstanceConfig | null {
  return databaseHostIn(address, bots);
}

/** MG-HELD-DB: this bot's database setup waits while another open record reads its database. */
export function migrationHoldRefusal(botId: string): { success: false; error: string } | null {
  const holds = migrationHolds(botId);
  if (!holds) return unlistedRefusal();
  const held = holds[0];
  return held ? { success: false, error: MIGRATE_GATE.heldDb(held.other.displayName, migrateTo(held.rec)) } : null;
}

/** MG-HELD-ORDER: no state order runs on a bot another open record names in its sharers. */
export function heldOrderRefusal(botId: string): { success: false; error: string } | null {
  const holds = migrationHolds(botId);
  if (!holds) return unlistedRefusal();
  const held = holds[0];
  return held ? { success: false, error: MIGRATE_GATE.heldOrder(held.other.displayName, migrateTo(held.rec)) } : null;
}

/** The env keys an open record holds: the app's mode and url keys, the contract's DATA_BACKEND and DATA_BACKEND_URL, and PGPORT (O38). */
export function migrateKeys(inst: InstanceConfig): { modeKey: string; modeValue: string; urlKey: string; all: string[] } {
  const env = findAppCapabilities(inst.sourceUrl)?.companionDb?.env;
  const modeKey = env?.mode?.key ?? 'DATA_BACKEND';
  const modeValue = env?.mode?.value ?? 'postgres';
  const urlKey = env?.url ?? 'DATA_BACKEND_URL';
  return { modeKey, modeValue, urlKey, all: Array.from(new Set([modeKey, urlKey, 'DATA_BACKEND', 'DATA_BACKEND_URL', 'PGPORT'])) };
}

const urlFormText = (form: DatabaseUrlForm) => `The Database URL ${URL_FORM[form].what}, so the manager can't tell which database the bot's Postgres driver connects to; ${URL_FORM[form].instead}; nothing was saved`;

/**
 * MG-ENVKEY: while a record is open, a held key may not change. A given value that differs from the stored one changes
 * it (a blank included; an absent key reads as blank), as does a removal or a rename. A mode key with no stored value
 * reads as the bot reads it, as file: a given value changes it only when it reads as Postgres. The url key alone may
 * change while the record awaits a destination, to a value that names no other bot's managed database (O34) and is in
 * no form of D88 (O37). PGPORT alone (or with the url keys at that park) answers MG-ENVKEY-PORT (O38). While the list
 * of bots cannot be read, every change is refused.
 */
export function migrateEnvRefusal(botId: string, change: { vars?: Record<string, unknown>; removed?: unknown; renamed?: unknown }): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  const inst = bots.find(b => b.id === botId);
  const rec = inst?.migrate;
  const kept = keptOpOpen(inst);
  if (!inst || (!rec && !kept)) return null;
  const keys = migrateKeys(inst);
  let stored: Record<string, string> | null = null;
  try { stored = envManager.getEnvVars(botId); } catch { /* unreadable: every given key counts as a change */ }
  const vars = change.vars && typeof change.vars === 'object' ? change.vars : {};
  const removed = Array.isArray(change.removed) ? change.removed : [];
  const renamed = change.renamed && typeof change.renamed === 'object' ? change.renamed as Record<string, unknown> : {};
  const given = (k: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, k)) return false;
    if (stored === null) return true;
    return heldKeyChanged(keys, stored, k, String(vars[k] ?? ''));
  };
  const touched = keys.all.filter(k => given(k) || removed.includes(k) || Object.keys(renamed).includes(k) || Object.values(renamed).includes(k));
  if (touched.length === 0) return null;
  if (kept) return { success: false, error: `${keptOpName(kept.op)} did not finish on this bot, so ${listText(touched)} cannot change until it does; nothing was changed` };
  if (!rec) return null;
  if (rec.awaiting === 'destination' && touched.every(k => k === keys.urlKey || k === 'DATA_BACKEND_URL')) {
    for (const k of touched) {
      if (!Object.prototype.hasOwnProperty.call(vars, k)) continue;
      for (const a of readDatabaseUrl(String(vars[k] ?? '')).addresses) {
        const host = bots.find(b => b.fleetDb && namesDatabaseOf(a, b.fleetDb));
        if (host && host.id !== botId) return { success: false, error: MIGRATE_GATE.destUrl(host.displayName) };
      }
    }
    for (const k of touched) {
      if (!Object.prototype.hasOwnProperty.call(vars, k)) continue;
      const form = readDatabaseUrl(String(vars[k] ?? ''), { PGPORT: stored?.PGPORT }).form;
      if (form) return { success: false, error: urlFormText(form) };
    }
    return null;
  }
  const portOnly = touched.includes('PGPORT') && touched.every(k => k === 'PGPORT' || (rec.awaiting === 'destination' && (k === keys.urlKey || k === 'DATA_BACKEND_URL')));
  if (portOnly) return { success: false, error: MIGRATE_GATE.envPort(migrateTo(rec)) };
  return { success: false, error: MIGRATE_GATE.envKey(migrateTo(rec), keys.modeKey, keys.urlKey) };
}

/**
 * Whether a given value changes a held key (D75). A mode key with a stored value changes when the two differ after trim
 * and lower case; with none stored, only a value that reads as Postgres changes it. The url keys compare literally.
 */
function heldKeyChanged(keys: ReturnType<typeof migrateKeys>, stored: Record<string, string>, k: string, value: string): boolean {
  const pg = k === keys.modeKey ? keys.modeValue : k === 'DATA_BACKEND' ? 'postgres' : null;
  const was = stored[k] ?? '';
  if (pg === null) return value !== was;
  const norm = (v: string) => v.trim().toLowerCase();
  if (was.trim() === '') return norm(value) === norm(pg);
  return norm(value) !== norm(was);
}

/** The held keys in vars that read as stored while a record is open; updateBotCore leaves them out of the write. */
export function migrateEnvUnchanged(botId: string, vars: Record<string, unknown>): string[] {
  const inst = getBot(botId);
  if (!inst?.migrate) return [];
  let stored: Record<string, string>;
  try { stored = envManager.getEnvVars(botId); } catch { return []; }
  const keys = migrateKeys(inst);
  return keys.all.filter(k => Object.prototype.hasOwnProperty.call(vars, k) && !heldKeyChanged(keys, stored, k, String(vars[k] ?? '')));
}

/** A record text as the registry stores it and the `bot:migrate` broadcast sends it: the record's secrets replaced by ***. */
export function scrubbedRecordText(botId: string, text: string): string {
  const inst = getBot(botId);
  return redactSecrets(text, inst ? recordSecrets(inst) : []);
}

/** The credentials a build's args carry: sensitive values, passwords inside URLs and the platform's default password. */
function buildArgSecrets(args: Record<string, string>, chosen: readonly string[]): string[] {
  const platform = process.env.APP_DEFAULT_PASSWORD;
  return Object.entries(args).flatMap(([key, value]) => [
    envManager.isSensitive(key, value, chosen) ? value : null,
    urlPassword(value),
    platform && value.includes(platform) ? platform : null,
  ]).filter((s): s is string => !!s);
}

export function updateInstanceFleetDbReplicaSeed(botId: string, seed: FleetReplicaSeedRecord | null): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;
  if (seed) instance.fleetDbReplicaSeed = seed;
  else delete instance.fleetDbReplicaSeed;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return instance;
}

export function updateInstanceFleetDbPinsWarning(botId: string, warning: string | null): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return;
  if (warning) instance.fleetDbPinsWarning = warning;
  else delete instance.fleetDbPinsWarning;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/**
 * Every value a deployed compose copy's app service sets for the given keys
 * (one entry per copy that sets it): null when no copy exists, undefined when
 * a copy could not be read. With activeOnly, only the copy a start deploys
 * from is read.
 */
export function deployedComposeEnvValues(botId: string, keys: string[], activeOnly = false): Array<{ key: string; value: string }> | null | undefined {
  const instance = getBot(botId);
  if (!instance) return null;
  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const found: Array<{ key: string; value: string }> = [];
  const paths = activeOnly ? [resolveComposePath(botId, instance.sanitizedName)] : [
    path.join(getBotDir(botId), 'docker-compose.yml'),
    path.join(dataRoot, 'AppData', 'casaos', 'apps', instance.sanitizedName, 'docker-compose.yml'),
  ];
  let copies = 0;
  for (const composePath of paths) {
    if (!fs.existsSync(composePath)) continue;
    copies++;
    try {
      const compose = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON();
      const appName = compose?.services && typeof compose.services === 'object' ? getAppServiceName(compose) : null;
      const env = appName ? compose.services[appName]?.environment : undefined;
      for (const key of keys) {
        if (Array.isArray(env)) {
          for (const e of env) {
            if (typeof e !== 'string') continue;
            const eq = e.indexOf('=');
            if ((eq < 0 ? e : e.slice(0, eq)) === key) found.push({ key, value: eq < 0 ? '' : composeEnvLiteral(e.slice(eq + 1)) });
          }
        } else if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, key)) {
          found.push({ key, value: env[key] == null ? '' : composeEnvLiteral(String(env[key])) });
        }
      }
    } catch {
      return undefined;
    }
  }
  return copies > 0 ? found : null;
}

/** Set or clear a failed restore's notice, and `also` changes the bot's record in the same save, which is then made without a notice too. Throws when the registry cannot be saved. */
export function updateInstanceFleetRestoreError(botId: string, notice: InstanceConfig['fleetRestoreError'] | null, also?: (inst: InstanceConfig) => void): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, !!notice || !!also);
  if (!instance) return;
  if (!notice && !also && !instance.fleetRestoreError) return;
  also?.(instance);
  if (notice) instance.fleetRestoreError = notice;
  else delete instance.fleetRestoreError;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Set or clear one database's stuck write fence warning, by its container name. Throws when the registry cannot be saved. */
export function updateInstanceFleetFenceStuck(botId: string, containerName: string, entry: FleetFenceStuckEntry | null): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, !!entry);
  if (!instance) return;
  if (!entry && !instance.fleetFenceStuck?.[containerName]) return;
  const all = { ...(instance.fleetFenceStuck ?? {}) };
  if (entry) all[containerName] = entry;
  else delete all[containerName];
  if (Object.keys(all).length > 0) instance.fleetFenceStuck = all;
  else delete instance.fleetFenceStuck;
  saveRegistry(registry);
}

/** Set or clear one family's test restore record. Throws when the registry cannot be saved. */
export function updateInstanceFleetBackupTest(botId: string, family: BackupFamily, tests: FleetBackupTests | null): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return;
  if (!tests && !instance.fleetBackupTests?.[family]) return;
  const all = { ...(instance.fleetBackupTests ?? {}) };
  if (tests) all[family] = tests;
  else delete all[family];
  if (Object.keys(all).length > 0) instance.fleetBackupTests = all;
  else delete instance.fleetBackupTests;
  saveRegistry(registry);
}

/** Set or clear when the scheduler first found a family to back up. Throws when the registry cannot be saved. */
export function updateInstanceFleetBackupStart(botId: string, family: BackupFamily, at: number | null): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return;
  if ((instance.fleetBackupStarts?.[family] ?? null) === at) return;
  const all = { ...(instance.fleetBackupStarts ?? {}) };
  if (at !== null) all[family] = at;
  else delete all[family];
  if (Object.keys(all).length > 0) instance.fleetBackupStarts = all;
  else delete instance.fleetBackupStarts;
  saveRegistry(registry);
}

type SwitchFields = Pick<FleetDbRecord, 'handover' | 'receive' | 'replacedBy' | 'mainConflict' | 'switchNotice' | 'pushBroken' | 'formerMain'> & Pick<InstanceConfig, 'laneStoppedAt'>;

/** Set (a value) or clear (null) the switch fields of the main's record, and the instance's lane-stop mark with them. Throws when the registry cannot be saved. */
export function updateInstanceFleetDbSwitch(botId: string, patch: { [K in keyof SwitchFields]?: SwitchFields[K] | null }): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance?.fleetDb) throw new Error('the bot holds no main database record any more');
  const db: Record<string, unknown> = instance.fleetDb as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    const home = key === 'laneStoppedAt' ? instance as unknown as Record<string, unknown> : db;
    if (value === null || value === undefined) delete home[key];
    else home[key] = value;
  }
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Ends the mark of a lane's stop, on a main and on a copy alike. Throws when the registry cannot be saved. */
export function clearLaneStop(botId: string): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (instance?.laneStoppedAt === undefined) return;
  delete instance.laneStoppedAt;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Set or clear the database list offer owed to the running bot. Throws when the registry cannot be saved. */
export function updateInstanceAddressesPush(botId: string, push: InstanceConfig['addressesPush'] | null): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is not in the registry any more');
  if (push) instance.addressesPush = push;
  else delete instance.addressesPush;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Set or clear the take-over intent on the copy's record. Throws when the registry cannot be saved. */
export function updateInstanceFleetDbReplicaTakeover(botId: string, takeover: FleetDbReplicaRecord['takeover'] | null): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance?.fleetDbReplica) throw new Error('the bot holds no live copy record any more');
  if (takeover) instance.fleetDbReplica.takeover = takeover;
  else delete instance.fleetDbReplica.takeover;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Set or clear the joined main's record. Throws when the registry cannot be saved. */
export function updateInstanceFleetJoin(botId: string, join: FleetJoinRecord | null): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (join) instance.fleetJoin = join;
  else delete instance.fleetJoin;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Set or clear the password of this machine's own login to the main. Throws when the registry cannot be saved. */
export function updateInstanceFleetLogin(botId: string, login: { password: string } | null): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  if (login) instance.fleetLogin = { password: login.password };
  else delete instance.fleetLogin;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Set the kept server certificate of this machine's database. Throws when the registry cannot be saved. */
export function updateInstanceFleetServerCert(botId: string, pair: { cert: string; key: string }): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) throw new Error('the bot is no longer in the registry');
  instance.fleetServerCert = { cert: pair.cert, key: pair.key };
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Set or clear one of the owner's messages about this machine's copy, keyed held|stopped. Throws when the registry cannot be saved. */
export function updateInstanceFleetCopyAlert(botId: string, key: string, alert: FleetBackupAlert | null): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const instance = registry.instances[botId];
  if (!instance) return;
  if (!alert && !instance.fleetCopyAlerts?.[key]) return;
  const all = { ...(instance.fleetCopyAlerts ?? {}) };
  if (alert) all[key] = alert;
  else delete all[key];
  if (Object.keys(all).length > 0) instance.fleetCopyAlerts = all;
  else delete instance.fleetCopyAlerts;
  saveRegistry(registry);
}

/** Set or clear one backup alert, keyed <family>:<dumps|test>. Throws when the registry cannot be saved. */
export function updateInstanceFleetBackupAlert(botId: string, key: string, alert: FleetBackupAlert | null): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return;
  if (!alert && !instance.fleetBackupAlerts?.[key]) return;
  const all = { ...(instance.fleetBackupAlerts ?? {}) };
  if (alert) all[key] = alert;
  else delete all[key];
  if (Object.keys(all).length > 0) instance.fleetBackupAlerts = all;
  else delete instance.fleetBackupAlerts;
  saveRegistry(registry);
}

/** Records that the bot took the owner's message with this key; a later message is left as it is. */
export function markOwnerMessageSent(botId: string, key: string): void {
  const registry = loadRegistry();
  const message = recordToUpdate(registry, botId, false)?.ownerMessage;
  if (message?.key !== key || message.sent) return;
  message.sent = true;
  saveRegistry(registry);
}

/** For modules that change an instance outside a route (the routes broadcast themselves). */
export function broadcastBotUpdated(botId: string): void {
  if (broadcastFn) broadcastFn('bot:updated', withoutRecordSecrets(getBot(botId)));
}

/**
 * Write the standby service into the DEPLOYED compose and start it (targeted
 * up; the running app service is untouched). Used by the provisioning flow;
 * rebuilds re-inject via buildGitInstance.
 */
export async function applyFleetDbReplicaService(botId: string): Promise<LaneResult> {
  const instance = getBot(botId);
  if (!instance?.fleetDbReplica) return { success: false, error: faultReason('No standby record') };
  if (instance.fleetDb?.retiringAt) return { success: false, error: unfinishedRetireRefusal(instance.fleetDb.retiringAt) };
  const appName = resolveAppName(botId);
  const composePath = resolveComposePath(botId, appName);
  if (!fs.existsSync(composePath)) return { success: false, error: 'Deployed compose not found (install the instance first)' };
  const mode = await getDeploymentMode();
  let content: string;
  try {
    content = fs.readFileSync(composePath, 'utf-8');
    const replica = instance.fleetDbReplica;
    if (!replica.image) {
      const pin = await dbPin.resolveCompanionImage({ containerName: replica.containerName, tag: dbPin.PG_TAG });
      if (pin.pinned) {
        updateCompanionRecord(botId, 'fleetDbReplica', { image: pin.image, definitionVersion: dbPin.DB_DEFINITION_VERSION });
        replica.image = pin.image;
      } else console.warn(dbPin.unpinnedLine(replica.containerName, dbPin.PG_TAG, pin.error));
    }
    rewriteComposeFile(composePath, addFleetPostgresReplicaService(content, instance as any, replica, { mode }));
  } catch (err) {
    return { success: false, error: `The standby service could not be written into the deployed compose, so nothing was started: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    await execAsync(`docker compose -f "${composePath}" -p "${appName}" up -d fleet-postgres-replica`);
    return { success: true };
  } catch (err) {
    // A ghost service in the deployed compose would break every later start
    // (up runs --remove-orphans and fails on the same cause): revert the file
    // so a failed apply leaves no trace.
    try {
      rewriteComposeFile(composePath, content);
    } catch (revertErr) {
      return { success: false, error: `${String(err)}; the deployed compose still names the standby service, because restoring it failed: ${revertErr instanceof Error ? revertErr.message : String(revertErr)}` };
    }
    return { success: false, error: String(err) };
  }
}

/**
 * Write the managed Postgres service into the DEPLOYED compose of a bot whose
 * Data Backend is not Postgres yet (a migration onto its companion), and start
 * it; the file is reverted when up fails. A compose that already names the
 * database container is left as it is.
 */
export async function attachFleetDbService(botId: string): Promise<LaneResult> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotReason() };
  let spec: ReturnType<typeof ensureFleetDataBackend>;
  try {
    spec = ensureFleetDataBackend(instance, { forMigrate: true });
  } catch (err) {
    return { success: false, error: errorText(err) };
  }
  if (!spec) return { success: false, error: 'no managed database applies to this bot' };
  const appName = resolveAppName(botId);
  const composePath = resolveComposePath(botId, appName);
  if (!fs.existsSync(composePath)) return { success: false, error: 'Deployed compose not found (install the instance first)' };
  let content: string;
  try {
    content = fs.readFileSync(composePath, 'utf-8');
    const services = (YAML.parseDocument(content).toJSON()?.services || {}) as Record<string, any>;
    if (Object.values(services).some(svc => svc?.container_name === spec!.containerName)) return { success: true };
    const mode = await getDeploymentMode();
    const fleetDb = getBot(botId)?.fleetDb;
    let image = fleetDb?.image;
    if (!image) {
      const pin = await dbPin.resolveCompanionImage({ containerName: spec.containerName, tag: dbPin.PG_TAG });
      image = pin.image;
      if (pin.pinned) updateCompanionRecord(botId, 'fleetDb', { image: pin.image, definitionVersion: dbPin.DB_DEFINITION_VERSION });
      else console.warn(dbPin.unpinnedLine(spec.containerName, dbPin.PG_TAG, pin.error));
    }
    rewriteComposeFile(composePath, addFleetPostgresService(content, { ...instance, envVars: mergedEnvVars(instance) } as any, { ...spec, image }, { mode }));
  } catch (err) {
    return { success: false, error: `The database service could not be written into the deployed compose, so nothing was started: ${errorText(err)}` };
  }
  try {
    await execAsync(`docker compose -f "${composePath}" -p "${appName}" up -d fleet-postgres`);
    return { success: true };
  } catch (err) {
    try {
      rewriteComposeFile(composePath, content);
    } catch (revertErr) {
      return { success: false, error: `${String(err)}; the deployed compose still names the database service, because restoring it failed: ${errorText(revertErr)}` };
    }
    return { success: false, error: String(err) };
  }
}

/**
 * The standby record as it stands now, not as the build's snapshot had it: a
 * Remove replica that landed during the build must not be written back. The
 * snapshot is kept only when the instance cannot be read at all.
 */
function standbyRecordNow(botId: string, snapshot: InstanceConfig): FleetDbReplicaRecord | undefined {
  const fresh = getBot(botId);
  return fresh ? fresh.fleetDbReplica : snapshot.fleetDbReplica;
}

/**
 * Replace a deployed compose whole (tmp plus rename), so a manager killed
 * mid-write never leaves a torn file; the old file's mode and owner carry over.
 */
function rewriteComposeFile(composePath: string, content: string): void {
  writeFileKeepingOwner(composePath, content);
}

/** Writes `image` into the deployed compose's service whose container is containerName; its key, file and project, or why not. Throws when the bot's record cannot be read. */
export function setDeployedServiceImage(botId: string, containerName: string, image: string): { composePath: string; appName: string; service: string } | { error: string } {
  const appName = recordToUpdate(loadRegistry(), botId, true)!.sanitizedName;
  const composePath = resolveComposePath(botId, appName);
  const written = setServiceImageIn(composePath, containerName, image);
  return 'error' in written ? written : { composePath, appName, service: written.service };
}

/** Writes `image` into the service of this compose file whose container is containerName; reads no registry. */
export function setServiceImageIn(composePath: string, containerName: string, image: string): { service: string } | { error: string } {
  try {
    const raw = fs.readFileSync(composePath, 'utf-8');
    const compose = YAML.parseDocument(raw).toJSON();
    const service = Object.keys(compose?.services ?? {}).find(k => compose.services[k]?.container_name === containerName);
    if (!service || !/^[A-Za-z0-9._-]+$/.test(service)) return { error: `the deployed compose has no service for ${containerName}` };
    compose.services[service].image = image;
    const next = YAML.stringify(compose, { lineWidth: 0 });
    if (next !== raw) rewriteComposeFile(composePath, next);
    return { service };
  } catch (err) {
    return { error: errorText(err) };
  }
}

/** The deployed compose's database services the manager wrote, each with the volume its data lives on; [] when there is no file. */
export function deployedCompanions(botId: string): Array<dbPin.Companion & { volume: string | null }> {
  const instance = getBot(botId);
  if (!instance) return [];
  try {
    const compose = YAML.parseDocument(fs.readFileSync(resolveComposePath(botId, resolveAppName(botId)), 'utf-8')).toJSON();
    return dbPin.companionServices(compose, instance).map(c => {
      const mounts = compose.services[c.key]?.volumes;
      const first = Array.isArray(mounts) ? mounts[0] : undefined;
      const volume = typeof first === 'string' ? first.split(':')[0] : typeof first?.source === 'string' ? first.source : null;
      return { ...c, volume };
    });
  } catch {
    return [];
  }
}

/** withLoggedBotOp for a lane another module owns: the op lock and the bot's log session. */
export function withLoggedExternalBotOp<T extends LaneResult>(botId: string, op: string, fn: () => Promise<T>): Promise<T> {
  return withLoggedBotOp(botId, op, fn, { external: true }) as Promise<T>;
}

/** True when the instance has a deployed compose to attach services to. */
export function deployedComposeExists(botId: string): boolean {
  try {
    return fs.existsSync(resolveComposePath(botId, resolveAppName(botId)));
  } catch {
    return false;
  }
}

/**
 * Record a promoted standby as THIS machine's fleet database
 * (PLAN_REPLICATION.md Stage 5). After a pair promotion the bot serves its
 * local copy, but the manager still files it as somebody else's standby, so
 * the replication surface (and the copy block the old machine needs to be
 * re-seeded from) is unreachable. Record only: the container and volume are
 * the ones already running.
 */
export function adoptFleetDbReplicaAsPrimary(
  botId: string, replication?: FleetDbReplication, restoreNotice?: InstanceConfig['fleetRestoreError'], formerMain?: { machine: string; generation: number; code?: string }, password?: string,
): { success: boolean; error?: string } {
  const registry = loadRegistry();
  const stored = recordToUpdate(registry, botId, false);
  if (!stored) return { success: false, error: 'Bot not found' };
  const replica = stored.fleetDbReplica;
  if (!replica) return { success: false, error: 'This instance has no standby to adopt' };
  if (stored.fleetDb) return { success: false, error: 'This instance already hosts a fleet database' };
  // Identity from the STAMP: adoption files an EXISTING byte-copied cluster,
  // whose role and database are whatever provisioning stamped, not whatever
  // the mutable per-source record says today.
  if (!replica.user || !replica.db) {
    return { success: false, error: 'This standby record predates identity stamping; retire and re-provision the standby before adopting' };
  }
  // The replication posture, when the caller recovered the credential the copy
  // already carries (B6 map F30): enable then keeps it instead of minting.
  stored.fleetDb = {
    containerName: replica.containerName, user: replica.user, db: replica.db, volume: replica.volume, ...(password ? { password } : {}), ...(replication ? { replication } : {}),
    ...(replica.image ? { image: replica.image } : {}), ...(replica.definitionVersion !== undefined ? { definitionVersion: replica.definitionVersion } : {}),
    restartOwed: [...new Set([...(replica.restartOwed ? replica.restartOwed.split(' and ') : []), dbPin.REPLICATION_REASON])].join(' and '),
  };
  delete stored.fleetDbReplica;
  // A take-over from a main whose restore had not finished: the notice lands in the same save as the flip.
  if (restoreNotice) stored.fleetRestoreError = restoreNotice;
  // The seed record is about the standby this adopt just consumed.
  delete stored.fleetDbReplicaSeed;
  // The take-over keeps the code of the old main (D45): this main checks it and reaches it when it runs again.
  const oldText = formerMain?.code ?? stored.fleetJoin?.code;
  const oldCode = formerMain && oldText ? decodeJoinCode(oldText) : null;
  if (formerMain && oldText && oldCode?.ok) {
    stored.fleetDb.formerMain = {
      code: oldText, slot: replica.slot, machine: formerMain.machine, host: oldCode.code.host, port: oldCode.code.port,
      generation: formerMain.generation, at: new Date().toISOString(),
    };
  }
  // This machine is the main now: a join code would make the watcher write the old main's list over its URL.
  delete stored.fleetJoin;
  delete stored.fleetCopyAlerts;
  stored.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  const live = getBot(botId);
  if (live) {
    live.fleetDb = { ...stored.fleetDb };
    delete live.fleetDbReplica;
    delete live.fleetDbReplicaSeed;
    delete live.fleetJoin;
    delete live.fleetCopyAlerts;
    if (restoreNotice) live.fleetRestoreError = { ...restoreNotice };
  }
  // A standby deployed before the app depended on it: order compose down now,
  // so the restart this adopt asks for stops the app before its database.
  try {
    const composePath = resolveComposePath(botId, resolveAppName(botId));
    if (fs.existsSync(composePath)) {
      const content = fs.readFileSync(composePath, 'utf-8');
      const compose = YAML.parseDocument(content).toJSON();
      const key = Object.entries((compose?.services || {}) as Record<string, any>)
        .find(([, svc]) => svc?.container_name === replica.containerName)?.[0];
      if (key) {
        const updated = addAppDependsOn(content, key);
        if (updated !== content) rewriteComposeFile(composePath, updated);
      }
    }
  } catch (err) {
    console.error(`[ContainerManager] Adopt could not order the deployed compose for ${botId}: ${err}`);
  }
  return { success: true };
}

export function unfinishedRetireRefusal(retiringAt: string): string {
  return `The fleet database of this instance was being removed (since ${retiringAt}) and the removal did not finish, so its volume may already be gone and a start would create an empty database in its place. Run the decommission or the re-seed again to finish it`;
}

/** What docker showed in place of the one data mount a start expects: the lines it printed, or why it printed none. */
export type DataMountStop = { mounts: string[] } | dockerClient.DockerReadFailure;

/** Null when a read of a container's data mount shows exactly the named volume; else what docker showed. */
export function dataMountStop(read: ReturnType<typeof dockerClient.containerMounts>, volume: string): DataMountStop | null {
  if (!('ok' in read)) return read;
  return read.mounts.length === 1 && read.mounts[0] === `volume ${volume}` ? null : { mounts: read.mounts };
}

const DB_DATA_MOUNT = '/var/lib/postgresql/data';

/**
 * Bring ONLY the managed database sidecar up and wait for it to accept
 * connections. A stop of the bot can have stopped its database too, and then
 * the stale-primary re-seed (PLAN_REPLICATION.md Stage 5) has no database to
 * dump until this runs; the app service is deliberately left down.
 * retireRetry: the caller proved the volume predates the retiring mark.
 * dataVolume: the container is created first and started only when docker shows its data folder on this volume, and
 * nothing is written into it unless docker shows the same after the start. A stop at the read after the start answers
 * `ran`, whether the container ran before the start (null: docker did not say), and `started` true only when it did not.
 * fence: the owner of the write fence a lane that dumps before it destroys starts the database under. The fence is
 * written into the volume first, so a server that starts (or restarts) reads it before its first connection; a running
 * container gets it only when it holds no fence layer or only this lane's (startFenceMayWrite), else nothing is written
 * and no `fence` is answered, and it is not recreated (--no-recreate); a restarting container counts as stopped. Once
 * the database answers, fenceLayers must show both layers naming this owner, and on one that was not stopped no TCP
 * login may get in. A started database whose read-back fails and that runs from another volume has the fence stripped
 * from the recorded volume (no `fence` when that worked, else 'volume'), its container is stopped again unless it was
 * running before, and the reply says what became of it (`containerTold`). `fence` answers what stands: 'held',
 * both layers in force; 'volume', a stopped container's start failed after the write, so the layers stand in its volume
 * unread; 'files', the layers are in the volume of a database that did not load them (a running one, or one that
 * answered without them), so the lane lifts them; `ran` false says that this start brought that database up. The start's
 * role provisioning and generation write are skipped: they write, and the lane only dumps. A running container that
 * docker does not show on the recorded volume is refused with `mount` before anything is written: its dump would hold
 * another volume's data. keepFence: the volume held a fence before this start, or may have, so nothing strips it.
 */
export async function startFleetDbSidecar(
  botId: string, opts: { retireRetry?: boolean; handedOver?: boolean; dataVolume?: string; fence?: string; keepFence?: boolean } = {},
): Promise<LaneResult & { mount?: DataMountStop; started?: boolean; ran?: boolean | null; fence?: 'held' | 'files' | 'volume'; containerTold?: boolean }> {
  const instance = getBot(botId);
  const fleetDb = instance?.fleetDb;
  if (!instance || !fleetDb) return { success: false, error: faultReason('This instance hosts no managed fleet database') };
  if (fleetDb.retiringAt && !opts.retireRetry) return { success: false, error: unfinishedRetireRefusal(fleetDb.retiringAt) };
  const handedOver = opts.handedOver ? null : switchDbStartRefusal(instance);
  if (handedOver) return { success: false, error: handedOver };
  const appName = resolveAppName(botId);
  const composePath = resolveComposePath(botId, appName);
  if (!fs.existsSync(composePath)) return { success: false, error: 'Deployed compose not found' };
  // Resolve the service key by container_name: an adopted standby keeps the
  // replica service name until its next rebuild, so 'fleet-postgres' is not
  // a given (same reason syncComposeEnvVars keys on container_name).
  let service = 'fleet-postgres';
  let deployedImage = '';
  try {
    const compose = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON();
    for (const [key, svc] of Object.entries((compose?.services || {}) as Record<string, any>)) {
      // The key rides a shell line below; a repo-authored key never gets there.
      if (svc?.container_name === fleetDb.containerName && /^[A-Za-z0-9._-]+$/.test(key)) {
        service = key;
        deployedImage = typeof svc.image === 'string' ? svc.image : '';
        break;
      }
    }
  } catch { /* default stands */ }
  // Any up but --no-recreate on a running container may create or recreate it on the file's image, so a service still on the tag is pinned first.
  const pinBeforeUp = async (kept: boolean) => {
    if (kept || !deployedImage || dbPin.isDigestRef(deployedImage)) return;
    const image = await pinDeployedCompanion(botId, { key: service, containerName: fleetDb.containerName, owner: 'fleetDb', image: deployedImage }, (msg, type) => {
      console.warn(msg);
      logCollectors.get(botId).addLog(msg, type);
    });
    if (image && !('error' in setDeployedServiceImage(botId, fleetDb.containerName, image))) deployedImage = image;
  };
  const expected = opts.dataVolume;
  const mountStop = (volume: string) => {
    const mount = dataMountStop(dockerClient.containerMounts(fleetDb.containerName, DB_DATA_MOUNT), volume);
    return mount && { success: false, error: `docker did not show the database container on the volume ${volume}`, mount };
  };
  let ran: boolean | null = null;
  let keepRunning = false;
  let fenceWritten = false;
  let owed: string | undefined;
  let applies = false;
  let stateBefore: 'running' | 'restarting' | 'stopped' | null = null;
  // A stopped container that fails to come up holds the fence in its volume unread; a running one never loaded it.
  const fenced = () => (fenceWritten ? { fence: keepRunning ? 'files' as const : 'volume' as const } : {});
  /** After a start with a fence: the answer when docker shows the container on another volume, where no lift reaches the recorded volume's files; else null. */
  const offVolume = async (what: string): Promise<Awaited<ReturnType<typeof startFleetDbSidecar>> | null> => {
    const mount = dataMountStop(dockerClient.containerMounts(fleetDb.containerName, DB_DATA_MOUNT), fleetDb.volume);
    if (!mount || 'error' in mount) return null;
    const gone = 'gone' in mount;
    const where = gone ? 'its container is gone' : `docker shows its data folder on ${mount.mounts.join(', ') || 'no mount'}, not the volume ${fleetDb.volume}`;
    const name = fleetDb.containerName;
    let left = '';
    // A restarting container that compose recreated on another volume was brought up by this start too.
    if (!gone && stateBefore !== 'running') {
      const stop = await stopContainerOutcome(name, 60);
      left = stop.ok ? `; the container ${name}, which this start brought up, was stopped again`
        : `; stopping the container ${name}, which this start brought up, failed (${stop.error}), so it ${stop.stillRuns ? 'still runs' : 'may still run'} without the write fence`;
    } else if (!gone) {
      left = `; the container ${name} was running before this start and still runs, without the write fence`;
    }
    const told = `${what}, and ${where}, so it was not dumped${left}`;
    if (opts.keepFence || opts.fence === undefined) return { success: false, error: told, containerTold: true, fence: 'volume' };
    const strip = await (await import('../instance/fleetBackup')).stripStartFenceFromVolume(fleetDb, opts.fence);
    return { success: false, error: `${told}; ${strip.text}`, containerTold: true, ...(strip.removed ? {} : { fence: 'volume' as const }) };
  };
  if (opts.fence !== undefined) {
    // Imported here: dbLogin reaches this module through fleetReplication.
    const state = await (await import('../instance/dbLogin')).sidecarState(fleetDb.containerName);
    if (state === null) return { success: false, error: 'docker did not say whether the database container runs, so the write fence was not written and nothing was started' };
    // A restarting container answers no psql, and its server reads the files when it comes up, as a stopped one does.
    const running = state === 'running';
    keepRunning = running;
    stateBefore = state;
    const volume = dockerClient.volumeState(fleetDb.volume);
    if (volume !== 'exists') {
      return { success: false, error: volume === 'absent' ? `the volume ${fleetDb.volume} does not exist, so nothing was started` : `docker did not say whether the volume ${fleetDb.volume} exists, so the write fence was not written and nothing was started` };
    }
    const mount = running ? dataMountStop(dockerClient.containerMounts(fleetDb.containerName, DB_DATA_MOUNT), fleetDb.volume) : null;
    if (mount) {
      const name = fleetDb.containerName;
      const error = 'mounts' in mount
        ? `docker shows the data folder of the running container ${name} on ${mount.mounts.join(', ') || 'no mount'}, not on the recorded volume ${fleetDb.volume}, so a dump of it would not hold what that volume holds, and nothing was written. Check which one holds the bot's data. When it is ${fleetDb.volume}, remove the container (docker rm -f ${name}, which keeps its volumes) and try again: the database is then started from the deployed compose file`
        : `docker did not show which volume the running container ${name} has its data folder on, so the manager can't confirm that a dump of it would hold what the volume ${fleetDb.volume} holds, and nothing was written; try again`;
      return { success: false, error, mount, containerTold: true };
    }
    // Imported here: fleetBackup imports this module.
    const fleetBackup = await import('../instance/fleetBackup');
    if (!running || fleetBackup.startFenceMayWrite(await fleetBackup.fenceLayers(fleetDb), opts.fence)) {
      const written = await fleetBackup.writeStartFence(botId, fleetDb, opts.fence);
      if (written) return { success: false, error: written };
      fenceWritten = true;
    }
  }
  try {
    if (opts.fence !== undefined || expected !== undefined) await pinBeforeUp(keepRunning && expected === undefined);
    if (expected !== undefined) {
      await execAsync(`docker compose -f "${composePath}" -p "${appName}" up --no-start ${service}`);
      const stop = mountStop(expected);
      if (stop) return { ...stop, started: false };
      ran = await containerRunningExact(fleetDb.containerName);
    }
    let mode = keepRunning ? ' --no-recreate' : '';
    owed = fleetDb.restartOwed;
    // A database server that starts here loads its settings and, through the plain up, the file's definition, so an
    // owed restart is met; only a running container kept as it is still owes it.
    applies = expected !== undefined ? ran === false : opts.fence !== undefined ? !keepRunning : true;
    if (opts.fence === undefined && expected === undefined) {
      // A container that is gone gets the plain up, which creates it; one docker did not answer for starts nothing.
      const state = await dbPin.containerState(fleetDb.containerName);
      if (state === null) return { success: false, error: 'docker did not say whether the database container runs, so nothing was started', ...fenced() };
      if (owed && (state === 'running' || state === 'stopped')) {
        mode = ' --force-recreate';
        const line = dbPin.restartLine(fleetDb.containerName, owed);
        console.log(line);
        logCollectors.get(botId).addLog(line, 'warning');
      } else if (!owed && state === 'running') {
        mode = ' --no-recreate';
        applies = false;
      }
      await pinBeforeUp(mode === ' --no-recreate');
    }
    await execAsync(`docker compose -f "${composePath}" -p "${appName}" up -d${mode} ${service}`);
  } catch (err) {
    return { success: false, error: String(err), ...fenced() };
  }
  if (expected !== undefined) {
    const stop = mountStop(expected);
    if (stop) return { ...stop, started: ran === false, ran };
  }
  const deadline = Date.now() + START_DB_READY.deadlineMs;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      // Over TCP: the image's first-start server listens on the socket only, before POSTGRES_DB exists.
      await execAsync(`docker exec "${fleetDb.containerName}" pg_isready -h 127.0.0.1 -U "${fleetDb.user}" -d "${fleetDb.db}"`);
    } catch {
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    if (owed && applies) clearOwedRestart(botId, 'fleetDb', owed);
    // Imported here: dbLogin reaches this module through fleetReplication.
    const role = await (await import('../instance/dbLogin')).ensureManagerDbRole({ container: fleetDb.containerName, user: fleetDb.user });
    if (!role.ok) console.warn(`[ContainerManager] ${botId}: the manager's database role dbm_admin could not be confirmed: ${role.error}`);
    else if (opts.fence === undefined && await provisionAtStart(botId, deadline)) await (await import('../instance/fleetSwitch')).ensureMainGeneration(botId);
    if (opts.fence === undefined || !fenceWritten) return { success: true };
    const fleetBackup = await import('../instance/fleetBackup');
    const layers = await fleetBackup.fenceLayers(fleetDb);
    const own = !!layers && layers.readOnly && layers.hba && layers.ownerFile === opts.fence && layers.hbaOwner === opts.fence;
    // A server that ran before the start may have read pg_hba before its lines were written, and fenceLayers reads the file: a TCP login tells.
    if (own && (stateBefore === 'stopped' || !await fleetBackup.tcpOpen(fleetDb))) return { success: true, fence: 'held' };
    if (keepRunning) return { success: true, fence: 'files' };
    const read = !layers ? 'its fence settings could not be read'
      : `read-only ${layers.readOnly ? 'on' : 'off'}, owner file '${layers.ownerFile}', ${layers.hba ? `pg_hba fence lines of ${layers.hbaOwner ?? 'no single lane'}` : 'no pg_hba fence lines'}${own ? ', but a TCP login was not refused by them' : ''}`;
    const unread = `the database started, but the write fence written into the volume ${fleetDb.volume} did not read back in force (${read})`;
    const off = await offVolume(unread);
    if (off) return off;
    return { success: false, error: `${unread}, so it was not dumped`, fence: 'files', ran: false };
  }
  return (fenceWritten ? await offVolume(DB_START_LATE) : null) ?? { success: false, error: DB_START_LATE, ...fenced() };
}

/** Stop only the managed database sidecar, by its compose service; the app service is left as it is. */
export async function stopFleetDbSidecar(botId: string): Promise<LaneResult> {
  const instance = getBot(botId);
  const fleetDb = instance?.fleetDb;
  if (!instance || !fleetDb) return { success: false, error: faultReason('This instance hosts no managed fleet database') };
  const appName = resolveAppName(botId);
  const composePath = resolveComposePath(botId, appName);
  if (!fs.existsSync(composePath)) return { success: false, error: 'Deployed compose not found' };
  let service = 'fleet-postgres';
  try {
    const compose = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON();
    for (const [key, svc] of Object.entries((compose?.services || {}) as Record<string, any>)) {
      if (svc?.container_name === fleetDb.containerName && /^[A-Za-z0-9._-]+$/.test(key)) { service = key; break; }
    }
  } catch { /* default stands */ }
  try {
    await execAsync(`docker compose -f "${composePath}" -p "${appName}" stop ${service}`, { timeout: 90_000 });
  } catch (err) {
    return { success: false, error: String(err) };
  }
  return { success: true };
}

export const DB_START_LATE = 'database did not become ready within 30 seconds';
export const START_DB_READY = { deadlineMs: 30_000, tryMs: 5_000, pauseMs: 1000 };

/** A provisioning failure a later try within the start may clear: a step that failed, a missing database, a confirm. */
function provisionMayPass(error: string, fleetDb: { user: string; db: string }): boolean {
  const { user, db } = fleetDb;
  const steps = ['reading the roles', `setting up dbm_meta, dbm_work and the settings of ${db}`, 'creating the schema smdb_manager as dbm_meta',
    "reading dbm_admin's password verifier", `creating the role ${user}`, `removing superuser rights from ${user}`,
    `setting the role memberships and giving ${db} to ${user}`, "removing dbm_admin's password"];
  return error === `the database ${db} does not exist in this container`
    || error.startsWith('the roles did not read back as set (')
    || steps.some(step => error.startsWith(`${step} failed (`));
}

/**
 * provisionRoles at a start, tried again after 1 s until `deadline` for a failure a later try may clear; any other
 * failure, or the last, is logged. True when the roles are set up or the database is a live copy.
 */
async function provisionAtStart(botId: string, deadline: number): Promise<boolean> {
  // Imported here: fleetReplication imports this module.
  const fleetReplication = await import('../instance/fleetReplication');
  for (;;) {
    const instance = getBot(botId);
    if (!instance?.fleetDb) return false;
    const r = await fleetReplication.provisionManagedRoles(instance)
      .catch(err => ({ ok: false as const, cls: 'other' as const, error: err instanceof Error ? err.message : String(err) }));
    if (r.ok || r.cls === 'in-recovery') return true;
    if ('rolesSet' in r && r.rolesSet) {
      console.warn(`[ContainerManager] ${botId}: the database's roles could not be set up: ${r.error}`);
      return true;
    }
    if (!provisionMayPass(r.error, instance.fleetDb) || deadline - Date.now() <= START_DB_READY.pauseMs) {
      console.warn(`[ContainerManager] ${botId}: the database's roles could not be set up: ${r.error}`);
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, START_DB_READY.pauseMs));
  }
}

/** Whether the database answers pg_isready before START_DB_READY's deadline; each try is cut at tryMs. */
export async function databaseReady(fleetDb: { containerName: string; user: string; db: string }): Promise<boolean> {
  const deadline = Date.now() + START_DB_READY.deadlineMs;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    try {
      await execAsync(`docker exec "${fleetDb.containerName}" pg_isready -h 127.0.0.1 -U "${fleetDb.user}" -d "${fleetDb.db}"`, { timeout: Math.min(START_DB_READY.tryMs, left) });
      return true;
    } catch {
      if (deadline - Date.now() <= START_DB_READY.pauseMs) return false;
      await new Promise(resolve => setTimeout(resolve, START_DB_READY.pauseMs));
    }
  }
}

/**
 * Retire the managed PRIMARY sidecar (PLAN_REPLICATION.md Stage 5): the stale
 * half of a failed-over pair stops hosting the fleet database and follows the
 * new primary instead. Service, container, volume and record all go, because
 * a kept volume with no record naming it is debris no UI could ever clear.
 * The caller has already dumped whatever it wanted to keep. volumeRemoved is
 * set once the volume is gone, also on a failure after that point. rejoin: the
 * join record of the main this machine is rebuilt from; it lands in the save
 * that drops the database record, so no state between the two reads as a bot
 * with no database. Without it (a decommission) the lane-stop mark and the kept
 * server certificate go too.
 */
export async function retireFleetDbSidecar(botId: string, rejoin?: FleetJoinRecord): Promise<LaneResult & { volumeRemoved?: boolean }> {
  const instance = getBot(botId);
  const fleetDb = instance?.fleetDb;
  if (!instance || !fleetDb) return { success: false, error: faultReason('This instance hosts no managed fleet database') };
  const shared = sharedVolumeReason(fleetDb.volume, botId);
  if (shared) return { success: false, error: `database volume ${fleetDb.volume} kept: ${shared}; nothing was removed` };
  const composePath = resolveComposePath(botId, resolveAppName(botId));
  // Read before anything is removed, so a compose that cannot be stripped
  // refuses with the database whole.
  const unread = strippedDeployedCompose(composePath, removeFleetDbServices).error;
  if (unread) return { success: false, error: `the deployed compose could not be read (${unread}); nothing was removed` };
  // The mark goes on the record BEFORE the container and the volume: a
  // failure after the volume removal leaves a record that Start and the next
  // decommission read as a database being destroyed.
  const markedHere = !fleetDb.retiringAt;
  const retiringAt = fleetDb.retiringAt ?? new Date().toISOString();
  try {
    setFleetDbRetiringAt(botId, retiringAt);
  } catch (err) {
    return { success: false, error: `the retire could not be recorded (${errorText(err)}); nothing was removed` };
  }
  instance.fleetDb = { ...fleetDb, retiringAt };
  // A failure before the volume removal leaves the database whole, so the
  // mark this call set comes off again.
  const keptWhole = (reason: string): LaneResult => {
    if (!markedHere) return { success: false, error: reason };
    try {
      setFleetDbRetiringAt(botId, null);
      instance.fleetDb = fleetDb;
      return { success: false, error: reason };
    } catch (err) {
      return { success: false, error: `${reason}; the record still marks the database as being removed (${errorText(err)}), so Start refuses until a retry finishes` };
    }
  };
  // Container and volume go FIRST: if either fails, the compose service is
  // still declared and the record kept, so a retry can start the sidecar and
  // dump again. Both strippers run because an adopted standby's database
  // rides the 'fleet-postgres-replica' service key until its next rebuild;
  // callers guard that no real standby record exists, so any replica-keyed
  // service here IS this database (or recordless debris).
  try {
    await execAsync(`docker rm -f "${fleetDb.containerName}"`);
  } catch (err) {
    if (!/no such container/i.test(errorText(err))) {
      return keptWhole(`could not remove the database container ${fleetDb.containerName} (${errorText(err)}); its volume and record were kept`);
    }
  }
  if (!dockerClient.removeVolume(fleetDb.volume)) {
    if (dockerClient.volumeState(fleetDb.volume) === 'exists') {
      return keptWhole(`could not remove the old database volume ${fleetDb.volume}; the container may still be running`);
    }
    return { success: false, error: `can't confirm whether the old database volume ${fleetDb.volume} was removed (docker did not answer); the record keeps it marked as being removed` };
  }
  try {
    const stripped = strippedDeployedCompose(composePath, removeFleetDbServices);
    if (stripped.error) throw new Error(`the deployed compose could not be read: ${stripped.error}`);
    if (stripped.content !== null) rewriteComposeFile(composePath, stripped.content);
    const registry = loadRegistry();
    const stored = recordToUpdate(registry, botId, false);
    if (stored) {
      delete stored.fleetDb;
      delete stored.fleetRestoreError;
      if (rejoin) stored.fleetJoin = rejoin;
      else {
        delete stored.laneStoppedAt;
        delete stored.fleetServerCert;
      }
      stored.updatedAt = new Date().toISOString();
      saveRegistry(registry);
    }
  } catch (err) {
    return { success: false, volumeRemoved: true, error: `the database volume ${fleetDb.volume} was removed, but its compose or record could not be updated: ${errorText(err)}` };
  }
  delete instance.fleetDb;
  delete instance.fleetRestoreError;
  return { success: true, volumeRemoved: true };
}

function removeFleetDbServices(content: string): string {
  return removeFleetPostgresReplicaService(removeFleetPostgresService(content));
}

/** `clean`: takes the secrets out before the text is cut to its last line. */
export function errorText(err: unknown, clean: (text: string) => string = text => text): string {
  const e = err as { stderr?: unknown; message?: unknown } | null;
  const text = clean(String(e?.stderr || e?.message || err)).trim();
  return text.split('\n').pop() || text;
}

/** The deployed compose passed through strip; content null when none is deployed, error on any other read failure. */
function strippedDeployedCompose(composePath: string, strip: (content: string) => string): { content: string | null; error?: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(composePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { content: null };
    return { content: null, error: errorText(err) };
  }
  try {
    return { content: strip(raw) };
  } catch (err) {
    return { content: null, error: errorText(err) };
  }
}

function setFleetDbRetiringAt(botId: string, at: string | null): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  const stored = instance?.fleetDb;
  if (!stored) throw new Error('the instance record no longer names this database');
  if (at) stored.retiringAt = at;
  else delete stored.retiringAt;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** Remove the standby service from the deployed compose and its container; the volume stays. */
export async function removeFleetDbReplicaService(botId: string, containerName: string): Promise<LaneResult> {
  const composePath = resolveComposePath(botId, resolveAppName(botId));
  const stripped = strippedDeployedCompose(composePath, removeFleetPostgresReplicaService);
  if (stripped.error) return { success: false, error: `the deployed compose could not be read (${stripped.error}); the standby was left as it is` };
  try {
    if (stripped.content !== null) rewriteComposeFile(composePath, stripped.content);
  } catch (err) {
    return { success: false, error: `the standby service could not be removed from the deployed compose (${errorText(err)}); the standby was left as it is` };
  }
  try {
    await execAsync(`docker rm -f "${containerName}"`);
  } catch (err) {
    if (!/no such container/i.test(errorText(err))) {
      return { success: false, error: `the standby service was removed from the deployed compose, but its container ${containerName} could not be removed: ${errorText(err)}` };
    }
  }
  return { success: true };
}

function laneHeldComposePath(botId: string): string {
  return path.join(getBotDir(botId), 'docker-compose.lane-held.json');
}

export function fleetDbHeldForLane(botId: string): boolean {
  return fs.existsSync(laneHeldComposePath(botId));
}

/**
 * Take the fleet database service out of the deployed compose (on CasaOS, the app file a tile click or a CasaOS
 * restart starts from) while a lane rewrites its volume. The compose as it was is kept beside the bot first, so
 * releaseFleetDbFromLane can put the service back. A repeated hold finds no service and keeps the first kept copy;
 * a kept copy left by an earlier lane is replaced by the compose as it is now.
 */
export function holdFleetDbForLane(botId: string): LaneResult {
  const fleetDb = getBot(botId)?.fleetDb;
  if (!fleetDb) return { success: false, error: 'This instance hosts no managed fleet database' };
  const heldPath = laneHeldComposePath(botId);
  try {
    const held = fs.existsSync(heldPath) ? JSON.parse(fs.readFileSync(heldPath, 'utf-8')) as { path: string } : null;
    const composePath = held?.path ?? resolveComposePath(botId, resolveAppName(botId));
    if (!fs.existsSync(composePath)) return { success: true };
    const content = fs.readFileSync(composePath, 'utf-8');
    const out = takeServiceOut(content, fleetDb.containerName);
    if (!out.key) return { success: true };
    writePrivateFile(heldPath, JSON.stringify({ path: composePath, key: out.key, content }));
    rewriteComposeFile(composePath, out.content);
    return { success: true };
  } catch (err) {
    return { success: false, error: `the database service could not be taken out of the deployed compose: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Put back the database service holdFleetDbForLane took out; success with nothing to do when no hold is kept. */
export function releaseFleetDbFromLane(botId: string): LaneResult {
  const heldPath = laneHeldComposePath(botId);
  try {
    if (!fs.existsSync(heldPath)) return { success: true };
    const held = JSON.parse(fs.readFileSync(heldPath, 'utf-8')) as { path: string; key: string; content: string };
    if (typeof held?.path !== 'string' || typeof held.key !== 'string' || typeof held.content !== 'string') {
      throw new Error(`${heldPath} does not hold a kept compose`);
    }
    if (!fs.existsSync(held.path)) throw new Error(`the deployed compose ${held.path} is missing`);
    const current = fs.readFileSync(held.path, 'utf-8');
    const restored = putServiceBack(current, held.content, held.key);
    if (restored !== current) rewriteComposeFile(held.path, restored);
    fs.unlinkSync(heldPath);
    return { success: true };
  } catch (err) {
    return { success: false, error: `the database service could not be put back into the deployed compose (the compose as it was is kept at ${heldPath}): ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Update the instance's public URL auth mode (applies on the next Update or Build).
 */
export function updateInstanceWebAuth(botId: string, mode: 'auto' | 'managed' | 'public'): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;

  instance.webAuth = mode;
  instance.updatedAt = new Date().toISOString();
  registry.instances[botId] = instance;
  saveRegistry(registry);
  return instance;
}

/** Keeps the operator's choice for the bot's dev site on the record; null removes it. The next start or build uses it. */
export function updateInstanceDevSiteChoice(botId: string, choice: 'off' | 'none' | null): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;
  if (choice === null) delete instance.devSiteChoice;
  else instance.devSiteChoice = choice;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  return instance;
}

// ─── Instance Update ───

/**
 * What a deployed instance left under its compose name: a compose file, CasaOS
 * metadata, a data folder or recorded volumes. A path that cannot be checked
 * counts as present; an empty metadata folder, which a failed first build
 * leaves, does not.
 */
function deployedTraces(instance: InstanceConfig): string[] {
  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const traces: string[] = [];
  const metadataDir = path.join(dataRoot, 'AppData', 'casaos', 'apps', instance.sanitizedName);
  const candidates = [
    path.join(getBotDir(instance.id), 'docker-compose.yml'),
    metadataDir,
    path.join(dataRoot, 'AppData', instance.sanitizedName),
  ];
  for (const p of candidates) {
    try {
      fs.statSync(p);
      if (p === metadataDir && fs.readdirSync(p).length === 0) continue;
      traces.push(`${p} exists`);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') traces.push(`${p} cannot be checked (${err?.code || err?.message || err})`);
    }
  }
  if (instance.projectVolumes?.length) traces.push(`volumes ${instance.projectVolumes.join(', ')}`);
  return traces;
}

/** `secrets`: the names in `update.envVars` that are kept as secrets from now on. An argument of its own, since a route hands its whole body over as `update`. */
export async function updateBot(botId: string, update: UpdateInstanceRequest, secrets: string[] = []): Promise<InstanceConfig | null> {
  return updateBotCore(botId, update, false, secrets);
}

/** updateBot for a lane that already holds this instance's op lock under op; only the migrate lane may change the held env keys. */
export async function updateBotInOp(botId: string, update: UpdateInstanceRequest, op: string): Promise<InstanceConfig | null> {
  if (activeOps.get(botId) !== op) throw new Error(`the update must run under the '${op}' operation, which is not held`);
  return updateBotCore(botId, update, op === 'migrate');
}

async function updateBotCore(botId: string, update: UpdateInstanceRequest, migrateLane: boolean, secrets: string[] = []): Promise<InstanceConfig | null> {
  const before = loadRegistry();
  const known = recordToUpdate(before, botId, false);
  if (!known) return null;
  const foreignProjects = update.displayName && resolveNames(update.displayName).sanitizedName !== known.sanitizedName
    ? await foreignDockerProjects(Object.keys(before.instances))
    : null;
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;
  let envVars = update.envVars;
  if (envVars && !migrateLane) {
    const held = migrateEnvRefusal(botId, { vars: envVars });
    if (held) throw new Error(held.error);
    const keep = migrateEnvUnchanged(botId, envVars);
    if (keep.length > 0) envVars = Object.fromEntries(Object.entries(envVars).filter(([k]) => !keep.includes(k)));
  }

  if (update.displayName) {
    const names = resolveNames(update.displayName);
    // Same constraints as create: without this, renaming B to A's name gives
    // two instances one sanitizedName, colliding the compose project, the
    // AppData folder and the primary vhost. Excluding this instance keeps
    // cosmetic self-renames allowed.
    const renamesProject = names.sanitizedName !== instance.sanitizedName;
    const migrating = renamesProject ? migrateRefusal(botId, 'setup') ?? keptOpRefusal(botId, 'setup') : null;
    if (migrating) throw new Error(migrating.error);
    if (renamesProject) {
      const deployed = deployedTraces(instance);
      if (deployed.length > 0) {
        throw new Error(`Cannot rename: the new name changes the compose name from ${instance.sanitizedName} to ${names.sanitizedName}, and the old name still has a deployment or data on this host (${deployed.join('; ')}). Only a display name with the same compose name can be set`);
      }
    }
    if (renamesProject && !foreignProjects) {
      throw new Error('Cannot rename: the bot changed while the name was being checked; try again');
    }
    const check = validateName(update.displayName, Object.values(registry.instances), botId, renamesProject && foreignProjects
      ? { foreignProjects }
      : {});
    if (!check.valid) {
      throw new Error(`Cannot rename: ${check.errors.join('; ')}`);
    }
    // sanitizedName is the compose project of the deployed containers; changing
    // it while they may exist orphans the live project (stop, start and the
    // state reconciler all key off the new name). Cosmetic display changes
    // that resolve to the same sanitizedName stay allowed.
    if (
      names.sanitizedName !== instance.sanitizedName &&
      instance.status !== 'stopped' && instance.status !== 'error'
    ) {
      throw new Error('Cannot rename a bot that is not stopped; stop it first');
    }
    instance.displayName = names.displayName;
    instance.sanitizedName = names.sanitizedName;
    instance.titleName = names.titleName;
  }
  let storeBefore: envManager.StoredKeys | null = null;
  if (envVars) {
    // The single env dual-write funnel, AFTER the rename validation so a
    // refused update persists nothing anywhere: the store takes everything
    // (sensitive values encrypted; throws on a corrupt store before any state
    // changes), the record keeps only the non-sensitive keys.
    storeBefore = envManager.snapshotStoredKeys(botId, Object.keys(envVars));
    const chosen = envManager.setEnvVars(botId, envVars, secrets);
    instance.envVars = withoutSensitiveKeys({ ...instance.envVars, ...envVars }, chosen);
  }
  instance.updatedAt = new Date().toISOString();

  registry.instances[botId] = instance;
  try {
    saveRegistry(registry);
  } catch (err) {
    if (!storeBefore) throw err;
    const why = err instanceof Error ? err.message : String(err);
    try {
      envManager.restoreStoredKeys(botId, storeBefore);
    } catch (restoreErr) {
      throw new Error(`The env save is incomplete: the env store took the new values, but the instance record could not be written (${why}), and putting the store back failed too (${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}). The next start may use the new values; save again once the disk can be written`);
    }
    throw new Error(`The instance record could not be written (${why}), so nothing was saved; the env store was put back as it was`);
  }

  return instance;
}

/** The app's mode key while the env store alone holds it, with the value that an adopted copy gets, on a bot whose database this manager runs or that joined another main after that. It stays out of the record. Any other value there is a change that has not reached the record. */
export function storeOnlyKey({ instance, vars }: Pick<BotStores, 'instance' | 'vars'>): string | null {
  const mode = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.mode;
  return mode && (instance.fleetDb || instance.fleetJoin) && instance.envVars?.[mode.key] === undefined && vars[mode.key] === mode.value ? mode.key : null;
}

/** The settings whose copy on the record differs from the env store's, which is the newer one, and the chosen secrets that still have a copy there: a save that was cut or refused between the two left them. The container gets the record's copy of a plain one. */
export function settingsApart(botId: string): string[] {
  const stores = storesOf(botId);
  return stores ? apartIn(stores).apart : [];
}

/** `unread`: why some copies cannot be compared, null when all can. */
function apartIn({ instance, vars, envRead, lost, chosen }: BotStores): { apart: string[]; unread: string | null } {
  if (!envRead) return { apart: [], unread: ENV_UNREAD };
  const record = instance.envVars ?? {};
  const storeOnly = storeOnlyKey({ instance, vars });
  const plain = Object.keys(vars).filter(key => !envManager.isSensitive(key, vars[key], chosen));
  const keys = [...new Set([...Object.keys(record), ...plain])].filter(key => key !== storeOnly);
  const unread = keys.filter(key => lost.includes(key));
  return { apart: keys.filter(key => !lost.includes(key) && (record[key] !== vars[key] || chosen.includes(key))), unread: unread.length > 0 ? lostText(unread) : null };
}

/**
 * Remove env keys from an instance. updateBot only merges, so key removal
 * needs its own path.
 */
export function removeBotEnvVars(botId: string, keys: string[]): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;
  if (instance.envVars) for (const key of keys) delete instance.envVars[key];
  instance.updatedAt = new Date().toISOString();
  registry.instances[botId] = instance;
  saveRegistry(registry);
  return instance;
}

/**
 * Strip deleted env keys from the DEPLOYED compose copies, each in one write. syncComposeEnvVars
 * deliberately keeps keys it does not manage, so without this the baked
 * literal keeps flowing to the container until the next full rebuild.
 * Returns the compose files that could not be edited; no text quotes why, since a parser's error quotes the file.
 */
export function removeEnvKeyFromDeployedCompose(botId: string, keys: string[]): string[] {
  const instance = keys.length > 0 ? getBot(botId) : null;
  if (!instance) return [];
  const failed: string[] = [];
  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const candidates = [
    path.join(getBotDir(botId), 'docker-compose.yml'),
    path.join(dataRoot, 'AppData', 'casaos', 'apps', instance.sanitizedName, 'docker-compose.yml'),
  ];
  for (const composePath of candidates) {
    if (!fs.existsSync(composePath)) continue;
    try {
      const doc = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8'));
      // toJSON answers the part it understood of a damaged file, which must not be written over it.
      if (doc.errors.length > 0) throw new Error('it does not parse');
      const compose = doc.toJSON();
      const services = compose?.services;
      if (!services || typeof services !== 'object') continue;
      const appName = getAppServiceName(compose);
      const svc = appName ? services[appName] : undefined;
      if (!svc?.environment) continue;
      if (keys.filter(key => deleteComposeEnv(svc.environment, key)).length === 0) continue;
      rewriteComposeFile(composePath, YAML.stringify(compose, { lineWidth: 0 }));
    } catch {
      console.warn(`[ContainerManager] ${composePath} could not be changed, so ${keys.join(', ')} was not taken out of it`);
      failed.push(composePath);
    }
  }
  return failed;
}

/**
 * Remove one key from the deployed compose copies first, then from the env
 * store and the record. A compose that could not be edited leaves the key
 * stored, so a retry repeats the whole removal. Returns the unedited files.
 */
export function removeEnvKeyEverywhere(botId: string, key: string): string[] {
  const unedited = removeEnvKeyFromDeployedCompose(botId, [key]);
  if (unedited.length > 0) return unedited;
  const storeBefore = envManager.snapshotStoredKeys(botId, [key]);
  envManager.deleteEnvVar(botId, key);
  try {
    removeBotEnvVars(botId, [key]);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    try {
      envManager.restoreStoredKeys(botId, storeBefore);
    } catch (restoreErr) {
      throw new Error(`${key} is half removed: it is gone from the env store, but the instance record could not be written (${why}) and still lists it, and putting the store back failed too (${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}); retry the removal`);
    }
    throw new Error(`The instance record could not be written (${why}), so ${key} was not removed; retry the removal`);
  }
  if (Object.prototype.hasOwnProperty.call(envManager.getEnvVars(botId), key)) {
    throw new Error(`The env store still holds ${key} after the removal`);
  }
  return [];
}

/**
 * removeEnvKeyEverywhere for each given key that is actually stored (the env
 * store or the record). Answers the keys removed, the keys still stored
 * because a compose could not be edited, and those files. Throws while the
 * registry cannot be read: a key only the record holds would go unseen.
 */
export function removeStoredEnvKeys(botId: string, keys: string[]): { removed: string[]; stillStored: string[]; composeFailures: string[] } {
  if (keys.length === 0) return { removed: [], stillStored: [], composeFailures: [] };
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const stored = envManager.getEnvVars(botId);
  const record = registry.instances[botId]?.envVars || {};
  const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const removed: string[] = [];
  const stillStored: string[] = [];
  const composeFailures = new Set<string>();
  for (const key of new Set(keys)) {
    if (!has(stored, key) && !has(record, key)) continue;
    const unedited = removeEnvKeyEverywhere(botId, key);
    if (unedited.length === 0) removed.push(key);
    else { stillStored.push(key); for (const file of unedited) composeFailures.add(file); }
  }
  return { removed, stillStored, composeFailures: [...composeFailures] };
}

export class ReadyImageSourceError extends Error {
  constructor() {
    super('This bot runs a ready image and builds nothing from a source, so it cannot be given one; nothing was changed');
  }
}

/**
 * Reassign an instance to a different source.
 */
export function reassignSource(botId: string, newSourceId: string): InstanceConfig | null {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return null;
  const migrating = migrateRefusal(botId, 'setup') ?? keptOpRefusal(botId, 'setup');
  if (migrating) throw new Error(migrating.error);

  const source = sourceManager.getSource(newSourceId);
  if (!source) return null;
  if (instance.sourceType === 'docker-image') throw new ReadyImageSourceError();

  instance.sourceId = newSourceId;
  instance.sourceUrl = source.url;
  instance.lastBuiltCommit = null; // needs rebuild
  instance.updatedAt = new Date().toISOString();

  registry.instances[botId] = instance;
  saveRegistry(registry);

  console.log(`[ContainerManager] Instance ${botId} reassigned to source ${newSourceId}`);
  return instance;
}

// ─── A save of several changes ───

/** What a save writes. `composeKeys`: the settings that go out of the deployed compose files. `files`, `env`: absent when nothing changes there. `whole`: as in mergeConfigFiles. `secrets`: the names in `set` that become chosen secrets. `mark`: the bot has to be started again for it. */
export interface ChangesToStore {
  composeKeys: string[];
  files?: { changed: configFileManager.ConfigFileChange[]; removed: string[]; whole?: boolean };
  env?: { set: Record<string, string>; removed: string[]; secrets: string[] };
  record: (inst: InstanceConfig) => void;
  mark: boolean;
}

/** Which text each store has after storeChanges: the one of the save, or the one from before. */
export interface StoreEnd { files: 'new' | 'before'; env: 'new' | 'before'; record: 'new' | 'before'; why?: string }

/** The bots whose mark "Not applied" the disk refused. An entry ends once the mark is saved, or by the decision that clears a saved one; a restart of the manager drops them all. */
const unmarked = new Set<string>();

/** Whether the bot has the mark "Not applied": saved on its record, or kept in memory. Whatever decides by the mark asks here. */
export function isMarked(instance: InstanceConfig | null | undefined): boolean {
  return !!instance && (instance.pendingApply === true || unmarked.has(instance.id));
}

/** Keeps in memory that the bot has to be started again, for a mark that could not be saved. */
export function rememberMark(botId: string): void {
  unmarked.add(botId);
}

/** The mark "Not applied" after a start that docker did not confirm; in memory when it cannot be saved. */
export function markUnconfirmed(botId: string): void {
  try {
    setPendingApply(botId, true);
  } catch {
    rememberMark(botId);
  }
}

/**
 * Writes what a save changes, without a pause: the deployed compose files, the settings files, the settings, then the
 * record with the next step of the chain and `patch`. When one is refused, the stores before it are put back in reverse order, and
 * `why` says what refused, cleaned. A key that is out of a compose file and still stored is written there by the next start.
 */
export function storeChanges(botId: string, chainId: string, step: string, parts: ChangesToStore, patch: ChainPatch = {}): StoreEnd {
  return storeParts(botId, parts, change => chainStep(botId, chainId, step, patch, change), text => cleanNow(botId, text));
}

/** What storeChanges does, with `save` for the last write: it changes the bot's record in one save. `clean`: takes the secrets out of an error. */
function storeParts(botId: string, parts: ChangesToStore, save: (change: (inst: InstanceConfig) => void) => void, clean: (text: string) => string): StoreEnd {
  const end: StoreEnd = { files: 'before', env: 'before', record: 'before' };
  const unedited = removeEnvKeyFromDeployedCompose(botId, parts.composeKeys);
  if (unedited.length > 0) return { ...end, why: `${unedited.join(' and ')} could not be changed` };
  const putBack: Array<{ store: 'files' | 'env'; undo: () => void }> = [];
  const wrote = (store: 'files' | 'env', undo: () => void) => {
    putBack.unshift({ store, undo });
    end[store] = 'new';
  };
  try {
    if (parts.files) {
      const undo = configFileManager.snapshotConfigFiles(botId);
      configFileManager.mergeConfigFiles(botId, parts.files.changed, parts.files.removed, { whole: parts.files.whole });
      wrote('files', undo);
    }
    if (parts.env) wrote('env', envManager.changeEnvVars(botId, parts.env.set, parts.env.removed, parts.env.secrets));
    save((inst) => {
      parts.record(inst);
      if (parts.mark) inst.pendingApply = true;
      inst.updatedAt = new Date().toISOString();
    });
    end.record = 'new';
    if (parts.mark) unmarked.delete(botId);
    return end;
  } catch (err) {
    for (const { store, undo } of putBack) {
      try {
        undo();
        end[store] = 'before';
      } catch (undoErr) {
        console.error(`[Error] ${botId}: ${store === 'files' ? 'the store of its settings files' : 'its env store'} could not be put back after a refused save: ${errorText(undoErr, clean)}`);
      }
    }
    if (parts.mark && (end.files === 'new' || end.env === 'new')) rememberMark(botId);
    const why = errorText(err, clean);
    const back = putBack.filter(({ store }) => end[store] === 'before').map(({ store }) => (store === 'files' ? 'the store of its settings files' : 'its env store'));
    console.error(`[Error] ${botId}: a save was refused: ${why}${back.length > 0 ? `; put back as before: ${back.join(' and ')}` : ''}`);
    return { ...end, why };
  }
}

/** Replaces the record of the form in a save of its own. */
function saveAdding(botId: string, adding: InstanceConfig['adding']): void {
  const registry = loadRegistry();
  refuseBrokenRegistry(registry);
  const inst = registry.instances[botId];
  if (!inst) throw new Error('the bot is no longer in the registry');
  inst.adding = adding;
  saveRegistry(registry);
}

/**
 * Puts a form that is sent again in the place of the one before, without a pause. The first save records the names of both
 * forms and the stamps of the stores, by which a stop of the manager before the last one shows; the last one opens the
 * chain `rec` with the record of this form alone, `adding`. When a store refuses, those before it are put back.
 */
export function storeFormAgain(botId: string, rec: ChainRecord, parts: ChangesToStore, adding: AddingRecord, clean: (text: string) => string): StoreEnd {
  const refused = (why: string): StoreEnd => ({ files: 'before', env: 'before', record: 'before', why });
  const bot = getBot(botId);
  const names = bot && formNames(bot);
  const { env, files } = storedStamps(botId);
  if (!names || env === null || files === null) return refused('its stores cannot be read');
  const replaces = !!parts.files || !!parts.env;
  if (replaces) {
    const both = (one: string[], other: string[]) => [...new Set([...one, ...other])];
    try {
      saveAdding(botId, {
        vars: both(names.vars, adding.vars), files: both(names.files, adding.files), source: names.source,
        partly: { id: uuidv4(), env, files, names: { vars: names.vars, files: names.files } }, ...(names.mixed ? { mixed: true } : {}),
      });
    } catch (err) {
      return refused(errorText(err, clean));
    }
  }
  let end: StoreEnd;
  replacing = botId;
  try {
    end = storeParts(botId, parts, (change) => {
      const open = openChainIf(botId, rec, (inst) => {
        change(inst);
        inst.adding = adding;
      });
      if (open) throw new Error(open);
    }, clean);
  } finally {
    replacing = null;
  }
  if (replaces && end.why !== undefined) settleForm(loadRegistry(), botId, clean);
  return end;
}

/** The settings that an open data migration, Start on a new database or Put back holds; no save touches them. */
export function heldEnvKeys(instance: InstanceConfig): string[] {
  return instance.migrate || keptOpOpen(instance) ? migrateKeys(instance).all : [];
}

// ─── Name Resolution ───

/**
 * Resolve appName for an instance. Equivalent to `getBot(botId)?.sanitizedName`.
 * Throws if the instance doesn't exist, since callers always follow up with
 * operations that require a real app name.
 */
function resolveAppName(botId: string): string {
  const instance = getBot(botId);
  if (!instance) throw new Error(registryFault() ?? `Instance ${botId} not found`);
  return instance.sanitizedName;
}

/**
 * Resolve compose file path for deployment.
 * Prefers CasaOS metadata path when it exists.
 */
function resolveComposePath(botId: string, appName: string): string {
  const pcsDataRoot = process.env.DATA_ROOT || '/DATA';
  const metadataPath = path.join(pcsDataRoot, 'AppData', 'casaos', 'apps', appName, 'docker-compose.yml');
  if (fs.existsSync(metadataPath)) return metadataPath;

  return path.join(getBotDir(botId), 'docker-compose.yml');
}

/** The compose file that a start in this mode deploys; on CasaOS the bot's own copy while the platform's file is gone. */
function startedComposePath(botId: string, appName: string, mode: DeploymentMode): string {
  return mode === 'casaos' ? resolveComposePath(botId, appName) : path.join(getBotDir(botId), 'docker-compose.yml');
}

/**
 * The deployed compose body for a bot, or null when it has never been deployed.
 * `appName`: the name the caller read already, so the answer needs no registry.
 */
export function readDeployedCompose(botId: string, appName?: string): string | null {
  try {
    const composePath = resolveComposePath(botId, appName ?? resolveAppName(botId));
    if (!fs.existsSync(composePath)) return null;
    return fs.readFileSync(composePath, 'utf-8');
  } catch {
    return null;
  }
}

/** The labels every image the manager builds carries: the bot it was built for and the source commit it holds. */
export const IMAGE_BOT_LABEL = 'dbm.bot';
export const IMAGE_COMMIT_LABEL = 'dbm.commit';

/** The name of an image a build makes: the main one, or a compose service's; every build has a stamp of its own. */
function builtImageName(instance: InstanceConfig, stamp: string, service?: string): string {
  return `${instance.sanitizedName}-${instance.id}${service ? `-${service}` : ''}:${stamp}`;
}

function isBuiltImage(instance: InstanceConfig, image: unknown): image is string {
  const prefix = `${instance.sanitizedName}-${instance.id}`;
  return typeof image === 'string' && (image.startsWith(`${prefix}:`) || image.startsWith(`${prefix}-`));
}

/** The names of the images the manager built for this bot; null when docker did not answer. */
async function builtImageNames(instance: InstanceConfig): Promise<string[] | null> {
  const labelled = await dockerClient.imagesByLabel(IMAGE_BOT_LABEL, instance.id);
  if (!labelled) return null;
  // An image built FROM one of these, and a second name given with docker tag, have the label too.
  const names = labelled.filter(name => {
    const repository = /^([^/:]+):\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.exec(name)?.[1];
    return repository !== undefined && `${repository}-`.includes(`-${instance.id}-`);
  });
  // The one name a build without a stamp gave its main image, which has no label.
  const unstamped = builtImageName(instance, 'latest');
  const state = await dockerClient.imageState(unstamped);
  if (state === 'unknown') return null;
  return state === 'exists' ? [...names, unstamped] : names;
}

/** Removes the bot's built images that neither the bot folder's compose nor the deployed one names; never throws. */
async function removeUnnamedImages(botId: string): Promise<void> {
  const say = (msg: string, type: 'info' | 'warning') => {
    console.log(`[ContainerManager] ${botId}: ${msg}`);
    logCollectors.get(botId).addLog(`[Images] ${msg}`, type);
  };
  try {
    const instance = getBot(botId);
    if (!instance) return;
    const composes = [path.join(getBotDir(botId), 'docker-compose.yml'), resolveComposePath(botId, instance.sanitizedName)].filter(p => fs.existsSync(p));
    if (composes.length === 0) return;
    const named = new Set<unknown>();
    for (const p of new Set(composes)) {
      const services = YAML.parse(fs.readFileSync(p, 'utf-8'))?.services;
      if (!services || typeof services !== 'object') throw new Error(`${p} names no services`);
      for (const svc of Object.values<any>(services)) named.add(svc?.image);
    }
    const images = await builtImageNames(instance);
    if (!images) throw new Error('docker did not list them');
    for (const image of images) {
      if (named.has(image)) continue;
      let refused = '';
      if (await dockerClient.removeImage(image, reason => { refused = reason; })) say(`Removed the image ${image} of an earlier build`, 'info');
      else say(`Docker did not remove the image ${image} of an earlier build (${refused || 'no reason given'}); the next start tries again`, 'warning');
    }
  } catch (err) {
    say(`The images of earlier builds were not checked (${err instanceof Error ? err.message : String(err)}); the next start tries again`, 'warning');
  }
}

/** Whether a service of this compose carries the bot's label, as those of every compose a build writes do. */
function composeNamesBot(compose: any, botId: string): boolean {
  return Object.values(compose?.services ?? {}).some(svc => dbPin.labelsOf(svc)['bot-id'] === botId);
}

/**
 * Why a start on CasaOS builds first; null when the compose file it deploys is there whole. A file in the platform's folder
 * alone counts only when it names the bot: a deleted bot of the same name can have left it.
 */
function casaosBuildReason(botId: string, composePath: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(composePath, 'utf-8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return 'No compose file found';
    throw new Error(`${composePath} cannot be read (${errorText(err)}), so nothing was started`);
  }
  let compose: any = null;
  try {
    compose = YAML.parse(text);
  } catch { /* answered as not whole below */ }
  const services = compose?.services;
  if (!services || typeof services !== 'object' || Object.keys(services).length === 0) return `${composePath} is not a whole compose file`;
  if (!fs.existsSync(path.join(getBotDir(botId), 'docker-compose.yml')) && !composeNamesBot(compose, botId)) return `${composePath} is not of this bot`;
  return null;
}

/** Why a start builds before it can deploy: there is no compose file to deploy, or on CasaOS none of this bot; null when there is one. */
function startBuildReason(botId: string, appName: string, mode: Awaited<ReturnType<typeof getDeploymentMode>>): string | null {
  if (mode === 'casaos') return casaosBuildReason(botId, resolveComposePath(botId, appName));
  return fs.existsSync(path.join(getBotDir(botId), 'docker-compose.yml')) ? null : 'No compose file found';
}

/** Whether a start on CasaOS has a version of this bot to deploy; a compose file that cannot be read counts as one. */
function platformHoldsVersion(botId: string, appName: string): boolean {
  try {
    return casaosBuildReason(botId, resolveComposePath(botId, appName)) === null;
  } catch {
    return true;
  }
}

/** True when an image the manager built for this compose is gone; pulled images and an unreadable compose answer false. */
async function builtImageMissing(instance: InstanceConfig, composePath: string): Promise<boolean> {
  let services: Record<string, any> = {};
  try {
    services = YAML.parse(fs.readFileSync(composePath, 'utf-8'))?.services ?? {};
  } catch {
    return false;
  }
  for (const svc of Object.values(services)) {
    const image = svc?.image;
    if (!isBuiltImage(instance, image)) continue;
    if ((await dockerClient.imageState(image)) === 'absent') return true;
  }
  return false;
}

// ─── Per-Bot Operation Lock ───

// Server-side guard: the UI's busy tracking is client-only, so two tabs or a
// user racing a scheduler could run conflicting lifecycle ops on the same bot.
// The lock is held for the whole top-level operation; composite ops (restart,
// update, start's build safety net) call the unguarded *Impl functions
// internally so an op chain never blocks itself.
const activeOps = new Map<string, string>();

export function isBotBusy(botId: string): string | null {
  return activeOps.get(botId) || null;
}

// Set by SIGTERM: the lanes still running get the bounded wait, and no new one is admitted.
let shuttingDown = false;
export const SHUTDOWN_REFUSAL = 'The manager is shutting down, so this was refused and nothing was changed; retry once it is back up';

export function beginShutdown(): void {
  shuttingDown = true;
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

/** Every op lock held now, as [botId, op]. */
export function activeBotOps(): Array<[string, string]> {
  return Array.from(activeOps.entries());
}

// Instances a database lane (a fleet restore) holds stopped: Start, Restart, Update and Build refuse on them.
const databaseHolds = new Map<string, string>();

export function holdForDatabaseLane(botIds: string[], lane: string): void {
  for (const id of botIds) databaseHolds.set(id, lane);
}

export function releaseDatabaseLane(botIds: string[]): void {
  for (const id of botIds) databaseHolds.delete(id);
}

export function databaseHoldRefusal(botId: string, action: string): { success: false; error: string } | null {
  const lane = databaseHolds.get(botId);
  return lane ? { success: false, error: `${lane} is running on this instance's database; ${action} is refused until it ends` } : null;
}

// Status pushes sent inside an op carry its activeOp; once the lock is gone
// every tab is told, whatever path the op ended on.
function broadcastOpReleased(botId: string): void {
  if (!broadcastFn) return;
  const registry = loadRegistry();
  if (brokenRegistryLoads.has(registry)) {
    broadcastFn('bot:status', { id: botId, activeOp: null, cutOp: cutOpOf(botId) });
    return;
  }
  const inst = registry.instances[botId];
  if (inst) broadcastFn('bot:status', { id: botId, status: servedStatus(inst).status, activeOp: null, cutOp: cutOpOf(botId) });
}

// ─── Operation records ───

// Each held op lock is mirrored in OP_RECORD_FILE, so a record left there at
// boot names an op a manager restart cut short. The note stays until a new op
// starts on that bot or the operator dismisses it.
const OP_RECORD_FILE = path.join(DATA_DIR, 'active-ops.json');

/** Of a work also its id, who began it, the id of the lastWork that stood then, that of the cut backup or wait without a stored outcome that stood then, and the lane it runs again after a cut. */
interface OpRecord { op: string; startedAt: string; work?: string; by?: WorkBy; after?: string; before?: string; lane?: string }
export type CutOp = { op: string; startedAt: string } | { unknown: true };

const runningOpRecords = new Map<string, OpRecord>();
const cutOps = new Map<string, OpRecord | { unknown: true }>();
/**
 * The notes of cut works whose outcome is not stored yet and that cutOp serves no more, since another operation began or
 * a person dismissed them. In the file each is the `owed` of its bot's entry.
 */
const owedWorks = new Map<string, OpRecord>();
// Entries that could not be read are written back as they were, so their note outlives the next restart too.
const unreadableOpRecords = new Map<string, unknown>();
// Set when the file at boot could not be read: it is never written over, and
// every bot's cut op is unknown until the operator clears it on that bot.
let opRecordFault: string | null = null;
const faultClearedBots = new Set<string>();
let opRecordsLoaded = false;

function ensureOpRecordsLoaded(): void {
  if (!opRecordsLoaded) loadOpRecords();
}

function isOpRecord(v: any): v is OpRecord {
  return !!v && typeof v === 'object' && typeof v.op === 'string' && v.op !== '' && typeof v.startedAt === 'string' && v.startedAt !== '';
}

const opRecordOf = ({ op, startedAt, work, by, after, before, lane }: OpRecord): OpRecord =>
  ({ op, startedAt, ...(work ? { work } : {}), ...(by ? { by } : {}), ...(after ? { after } : {}), ...(before ? { before } : {}), ...(lane ? { lane } : {}) });

/** Boot pass: every record left in the file is an op the restart cut. */
export function loadOpRecords(): void {
  runningOpRecords.clear();
  cutOps.clear();
  owedWorks.clear();
  unreadableOpRecords.clear();
  faultClearedBots.clear();
  opRecordFault = null;
  opRecordsLoaded = true;
  const state = storeFileState(OP_RECORD_FILE);
  if (state.kind === 'absent') return;
  let parsed: any;
  try {
    if (state.kind === 'broken') throw new Error(state.error);
    parsed = JSON.parse(fs.readFileSync(OP_RECORD_FILE, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('it does not hold a JSON object');
  } catch (err) {
    opRecordFault = err instanceof Error ? err.message : String(err);
    console.error(`[Error] ${path.basename(OP_RECORD_FILE)} could not be read, so whether a restart cut an operation can't be confirmed for any bot: ${opRecordFault}`);
    return;
  }
  for (const [botId, rec] of Object.entries<any>(parsed)) {
    const owed = isOpRecord(rec?.owed) ? opRecordOf(rec.owed) : null;
    if (owed) owedWorks.set(botId, owed);
    if (isOpRecord(rec)) {
      cutOps.set(botId, opRecordOf(rec));
      // How a work ended is told by the outcome that settleCutWork or its second run stores.
      console.warn(`[Init] ${botId}: its ${rec.op} (started ${rec.startedAt}) was running when the manager stopped${rec.work ? '' : "; its outcome can't be confirmed"}`);
    } else if (!owed) {
      cutOps.set(botId, { unknown: true });
      unreadableOpRecords.set(botId, rec);
      console.error(`[Error] ${botId}: its operation record could not be read, so whether a restart cut an operation can't be confirmed`);
    }
  }
}

/** The op a manager restart cut on this bot, unknown when its record could not be read, null when none. */
export function cutOpOf(botId: string): CutOp | null {
  ensureOpRecordsLoaded();
  const cut = cutOps.get(botId);
  if (cut) return 'op' in cut ? { op: cut.op, startedAt: cut.startedAt } : cut;
  if (opRecordFault && !faultClearedBots.has(botId)) return { unknown: true };
  return null;
}

/** Throws when the file cannot be written. */
function writeOpRecords(): void {
  if (opRecordFault) throw new Error(`${path.basename(OP_RECORD_FILE)} could not be read at boot, so it is not written over (${opRecordFault})`);
  const out: Record<string, unknown> = Object.fromEntries(unreadableOpRecords);
  for (const [botId, cut] of cutOps) {
    if ('op' in cut) out[botId] = cut;
  }
  for (const [botId, rec] of runningOpRecords) out[botId] = rec;
  for (const [botId, owed] of owedWorks) out[botId] = { ...(out[botId] as OpRecord | undefined), owed };
  writeFileAtomic(OP_RECORD_FILE, JSON.stringify(out, null, 2));
}

function recordOpBegin(botId: string, op: string, work: RunningWork | null = null): void {
  ensureOpRecordsLoaded();
  const cut = cutOps.get(botId);
  // The second run of a cut lane, and the rule of a cut chain, end in the outcome that the first run owes.
  if (work?.lane || (work && owedWorks.get(botId)?.work === work.id)) owedWorks.delete(botId);
  if (cut && 'op' in cut && cut.work && !work?.lane && cut.work !== work?.id) owedWorks.set(botId, cut);
  // The note says no more of the work then: how that ended is the rule's to tell.
  if (cut && 'op' in cut && work && cut.work === work.id && chainRules.get(op)?.keepsNote) cutOps.set(botId, { op: cut.op, startedAt: cut.startedAt });
  else cutOps.delete(botId);
  unreadableOpRecords.delete(botId);
  if (opRecordFault) faultClearedBots.add(botId);
  // A note that a stop with nothing to stop leaves must name no work: see recordOpWork.
  runningOpRecords.set(botId, work && op !== 'stop' ? workRecord(work) : { op, startedAt: work?.startedAt ?? new Date().toISOString() });
  writeRunningOp(botId, op);
}

const workRecord = ({ id, kind, by, startedAt, after, before, lane }: RunningWork): OpRecord => opRecordOf({ op: kind, startedAt, work: id, by, after, before, lane });

/** Names the work in the note of its operation: for a stop once there is something to stop, or once it has an outcome. */
function recordOpWork(work: RunningWork): void {
  if (runningOpRecords.get(work.botId)?.work === work.id) return;
  runningOpRecords.set(work.botId, workRecord(work));
  writeRunningOp(work.botId, work.kind);
}

function writeRunningOp(botId: string, op: string): void {
  try {
    writeOpRecords();
  } catch (err) {
    console.error(`[Error] ${botId}: the ${op} was not recorded, so a manager restart during it will not be reported: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function recordOpEnd(botId: string, op: string): void {
  runningOpRecords.delete(botId);
  try {
    writeOpRecords();
  } catch (err) {
    console.error(`[Error] ${botId}: the record of the finished ${op} could not be removed, so the next manager start may report it as cut short: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Clears the cut-op note on a bot; fails, keeping the note, when its removal cannot be written. */
export function dismissCutOp(botId: string): { success: true; dismissed: boolean; warning?: string } | { success: false; error: string } {
  if (!cutOpOf(botId)) return { success: true, dismissed: false };
  const cut = cutOps.get(botId);
  if (!cut) {
    faultClearedBots.add(botId);
    return { success: true, dismissed: true, warning: `${path.basename(OP_RECORD_FILE)} could not be read at boot, so this note comes back after the next manager restart` };
  }
  const unreadable = unreadableOpRecords.get(botId);
  const owed = owedWorks.get(botId);
  if ('op' in cut && cut.work) owedWorks.set(botId, cut);
  cutOps.delete(botId);
  unreadableOpRecords.delete(botId);
  try {
    writeOpRecords();
  } catch (err) {
    cutOps.set(botId, cut);
    if (owed) owedWorks.set(botId, owed);
    else owedWorks.delete(botId);
    if (unreadable !== undefined) unreadableOpRecords.set(botId, unreadable);
    return { success: false, error: `The note was not cleared: its record could not be removed (${err instanceof Error ? err.message : String(err)})` };
  }
  return { success: true, dismissed: true };
}

// ─── Works ───

/**
 * A start, stop, restart, build, update or Back up now that somebody asked for, while it runs. `name`: the bot's at the begin.
 * `before`: the cut work without a stored outcome whose mark stands beside this one's. `chainText`: of a chain, the sentences
 * of its outcomes.
 */
export interface RunningWork {
  id: string; botId: string; name: string; kind: string; by: WorkBy; startedAt: string;
  after?: string; before?: string; lane?: string; chainText?: ChainRule['text'];
  /** The mark of the request that began the chain. */
  request?: string;
  /** From when a waiting report may end the wait after it (ms), once it settled an order Running. */
  waitingFrom?: number;
  /** The bot's state when the work began. */
  stateBefore?: MaintenanceRecord['state'];
  hidden: workEnds.HiddenValues;
}

const runningWorks = new Map<string, RunningWork>();

/** What a work reads before it begins. `appName`: the name of the project, which is not read again while the registry may have stopped reading. `reports`: its bot reports by itself. `container`: the app's, null for none, absent when it was not read. */
interface BeforeWork { appName: string; state: MaintenanceRecord['state']; reports: boolean; container?: workEnds.AppLook | null }
/** An ended work whose bot is waited for. `told`: its outcome as it waits; `base`: its own sentence, cleaned and not cut; `onlineBase`: the same for an end with "online"; `unsure`: it ended so before the wait; `stop` ends the wait. */
interface WaitedWork {
  work: RunningWork; told: LastWork; base: string; onlineBase: string; unsure: boolean; entries: BuildLogEntry[]; before: BeforeWork; record?: MaintenanceRecord | null;
  since: number; until: number; rule: botReport.WaitingRule; stop: AbortController;
}
/** The waits for "online" of this process, by bot. They hold no lock. */
const onlineWaits = new Map<string, WaitedWork>();
/** The outcomes whose save was refused, by bot: dropped by the next one of the bot that is saved. `failed`: the failedWork that its save sets too. `added`: it, or one held before it, ended the add of the bot, by the record of that moment. */
const heldWorks = new Map<string, { work: LastWork; failed?: FailedWork; added: boolean }>();
/** The ids of the chains whose work ended and whose record still stands on the disk, by bot. Each has its end, or that of a later work, in heldWorks. */
const endedChains = new Map<string, string>();
/** The ids of the chains whose outcome gave way at the manager's start and is in its log, while their record still stands. */
const toldChains = new Set<string>();
const chainOpen = (inst: InstanceConfig): boolean => !!inst.chain && endedChains.get(inst.id) !== inst.chain.id;
const heldGoneWorks = new Map<string, GoneWork>();
const GONE_WORKS_KEPT = 20;

const worksOf = (botId: string): RunningWork[] => [...runningWorks.values()].filter(w => w.botId === botId);
const runningBackup = (botId: string): RunningWork | undefined => worksOf(botId).find(w => w.kind === 'backup');

/** What is secret in the lines of the operation that holds the bot's lock. */
const opHidden = new Map<string, workEnds.HiddenValues>();

/** The user and password of a source's address, as typed, as its URL holds them, and both decoded. A percent sign that begins no valid escape stays, as git leaves it. */
function urlLogin(address: string | null | undefined): string[] {
  const decoded = (part: string) => part.replace(/(?:%[0-9a-f]{2})+/gi, run => {
    try { return decodeURIComponent(run); } catch { return run; }
  });
  const [, user = '', pass = ''] = /:\/\/([^:/?#]*):?([^/?#]*)@/.exec(address ?? '') ?? [];
  const parts = [user, pass];
  try {
    const { username, password } = new URL(address ?? '');
    parts.push(username, password);
  } catch {
    // An address that is no URL has the typed parts alone.
  }
  return [...parts, ...parts.map(decoded)];
}

/** Adds what is secret on this bot now to what was before. */
function readHidden(botId: string, hidden: workEnds.HiddenValues): workEnds.HiddenValues {
  hidden.add([process.env.APP_DEFAULT_PASSWORD]);
  const inst = getBot(botId);
  if (!inst) return hidden;
  hidden.add([...recordSecrets(inst), ...urlLogin(inst.sourceUrl)]);
  try {
    if (inst.sourceId) hidden.add(urlLogin(sourceManager.getSource(inst.sourceId)?.url));
  } catch {
    // An unreadable source list leaves the login of its address unknown here.
  }
  return hidden;
}

function hiddenNow(botId: string): workEnds.HiddenValues {
  const known = opHidden.get(botId);
  if (known) return known;
  const hidden = readHidden(botId, new workEnds.HiddenValues());
  if (activeOps.has(botId)) opHidden.set(botId, hidden);
  return hidden;
}

/** An error goes through this before it is reworded or cut: a secret that lost one character of its own matches nothing after that. `typed`: the secrets of a request that no store holds yet. */
export function cleanNow(botId: string, text: string, typed: string[] = []): string {
  const hidden = readHidden(botId, hiddenNow(botId));
  hidden.add(typed);
  return hidden.clean(text);
}

/** Adds the typed secrets of a request to what is taken out of the lines and the outcome of the operation that holds the bot's lock. */
export function hideInOp(botId: string, values: string[]): void {
  opHidden.get(botId)?.addTyped(values);
}

/** A line or an error of an operation for the manager's own console. Under the lock of a chain it is cleaned: that began with values typed a moment before. */
function forConsole(botId: string, said: unknown): unknown {
  if (!chainRules.has(activeOps.get(botId) ?? '')) return said;
  return hiddenNow(botId).clean(said instanceof Error ? said.stack ?? String(said) : String(said));
}

/** The errorText of an error that its caller is answered with as it came; cleaned when its last line holds a part of a secret. */
function answeredErrorText(botId: string, err: unknown): string {
  const clean = (text: string) => cleanNow(botId, text);
  const text = errorText(err);
  const cleaned = errorText(err, clean);
  return clean(text) === cleaned ? text : cleaned;
}

logCollectors.cleaner = {
  clean: (botId, text) => hiddenNow(botId).clean(text),
  step: (botId) => {
    const hidden = opHidden.get(botId);
    if (hidden) readHidden(botId, hidden);
  },
};

/** What the work of a chain takes from its record and its rule. */
type ChainRun = Required<Pick<RunningWork, 'id' | 'startedAt' | 'chainText'>> & Pick<RunningWork, 'request'>;

/** The chain of each bot whose mark `passed` the disk refused; saveLastWork writes it. A restart of the manager drops them. */
const unsavedPassed = new Map<string, string>();

/** Marks the chain that waits on this bot as passed by another work. `own`: the chain that this work runs. */
function markPassed({ id: botId, chain }: InstanceConfig, kind: string, own?: string): void {
  if (!chain || chain.id === own || chain.passed || kind === 'backup') return;
  try {
    saveChainIf(botId, chain.id, { passed: true });
  } catch (err) {
    unsavedPassed.set(botId, chain.id);
    console.error(`[Error] ${botId}: it could not be recorded that its ${kind} came before the end of its ${chainWord(chain.kind)}, so a restart of the manager can forget it: ${errorText(err)}`);
  }
}

/** Stores the end that the disk refused of a chain whose record still stands, before another work begins: after a stop of the manager in that work the chain would be taken up again. */
function saveEndedChain(botId: string, kind: string): void {
  const chain = loadRegistry().instances[botId]?.chain;
  const held = heldWorks.get(botId);
  if (!chain || !held || endedChains.get(botId) !== chain.id || kind === 'backup') return;
  try {
    saveLastWork(botId, held.work, held.failed);
  } catch (err) {
    console.error(`[Error] ${botId}: how its ${chainWord(chain.kind)} ended could still not be saved, so a restart of the manager during its ${kind} can take that up again: ${errorText(err)}`);
  }
}

/** Whether another work than a backup began on the bot while this chain waited. */
export function chainPassed(botId: string, id: string): boolean {
  const chain = loadRegistry().instances[botId]?.chain;
  return unsavedPassed.get(botId) === id || (chain?.id === id && chain.passed === true);
}

/** Null for a bot that is not in the registry: there is nothing to work on, and no record to store an outcome in. */
function beginWork(botId: string, kind: string, by: WorkBy = 'person', lane?: string, chain?: ChainRun): RunningWork | null {
  saveEndedChain(botId, kind);
  const inst = getBot(botId);
  if (!inst) return null;
  markPassed(inst, kind, chain?.id);
  const backup = inst.backupRunning?.id;
  // A wait that nothing here waits for was cut by an earlier stop of the manager.
  const cutWait = onlineWaits.has(botId) ? undefined : inst.onlineWait?.id;
  const before = kind === 'backup' ? noteToSettle(botId)?.work ?? cutWait : backup && !runningWorks.has(backup) ? backup : cutWait;
  const work: RunningWork = {
    id: uuidv4(), botId, name: inst.displayName || botId, kind, by, startedAt: new Date().toISOString(), ...chain,
    ...(inst.lastWork ? { after: inst.lastWork.id } : {}), ...(before ? { before } : {}), ...(lane ? { lane } : {}), hidden: readHidden(botId, new workEnds.HiddenValues()),
  };
  runningWorks.set(work.id, work);
  return work;
}

/** The backup that runs in this process stands on the record, and one that ended does not. */
function setBackupRunning(inst: InstanceConfig): void {
  const backup = runningBackup(inst.id);
  if (!backup) delete inst.backupRunning;
  else inst.backupRunning = { id: backup.id, startedAt: backup.startedAt, ...(backup.after ? { after: backup.after } : {}), ...(backup.before ? { before: backup.before } : {}) } satisfies BackupRunning;
}

/** The work whose bot is waited for stands on the record, and one whose wait ended does not. */
function setOnlineWait(inst: InstanceConfig): void {
  const waited = onlineWaits.get(inst.id)?.work;
  if (!waited) delete inst.onlineWait;
  else inst.onlineWait = { id: waited.id, kind: waited.kind, by: waited.by, startedAt: waited.startedAt } satisfies OnlineWait;
}

/** `owed`: works whose outcome is not stored yet, and may stand in their file. */
function removeUnnamedWorkLogs(inst: InstanceConfig, owed: Array<string | undefined> = []): void {
  workEnds.removeOtherWorkLogs(inst.id, [inst.lastWork?.id, inst.failedWork?.id, inst.onlineWait?.id, ...owed]);
}

const tellAlone = (botId: string, text: string): void => console.warn(`[Init] ${botId}: one outcome is kept for each bot, so this one is told here alone: ${text}`);

/** Tells how a chain ended whose record the save of another work took away. Reads its log file, so it runs before that file goes. */
function tellRemovedChain(inst: InstanceConfig, chain: ChainRecord, held: LastWork | undefined): void {
  if (toldChains.delete(chain.id)) return;
  const text = held?.id === chain.id
    ? cleanNow(inst.id, held.text)
    : cutEndOf(inst, { id: chain.id, kind: chain.kind, by: 'person', startedAt: chain.startedAt, before: [], chain: true })?.work.text;
  if (text) tellAlone(inst.id, text);
}

/** Whether this outcome ends the add of the bot: it was started with everything that is stored, which is one form, whatever kind of work did it. */
const endsAdd = (inst: InstanceConfig, { outcome, waits, steps }: LastWork): boolean =>
  outcome === 'good' && !waits && steps.some(s => (s.id === 'start' || s.id === 'ready') && s.state === 'done') && !isMarked(inst) && !formMixed(inst);

function holdWork(botId: string, work: LastWork, failed?: FailedWork): void {
  const inst = getBot(botId);
  heldWorks.set(botId, { work, failed, added: heldWorks.get(botId)?.added === true || (!!inst && endsAdd(inst, work)) });
}

/** Whether the add of the bot is not done: no good end of it is stored, nor held in memory because the disk refused it. */
export function addIsOpen(inst: InstanceConfig): boolean {
  return !!inst.adding && heldWorks.get(inst.id)?.added !== true;
}

/** `next`: a chain that opens in the place of one that ended. `also` changes the bot's record in the same save. Throws when the registry cannot be written; the outcome that stood before then still stands, with its files. */
function saveLastWork(botId: string, work: LastWork, failed?: FailedWork, next?: ChainRecord, also?: (inst: InstanceConfig) => void): void {
  const registry = loadRegistry();
  const inst = recordToUpdate(registry, botId, true);
  if (!inst) return;
  inst.lastWork = work;
  const held = heldWorks.get(botId)?.work;
  // A held outcome was judged when it ended; its bot can have another form or a mark since. The end of a wait has the id of the work that waited.
  const judged = held?.id === work.id && held.waits === work.waits;
  if (inst.adding && (!addIsOpen(inst) || (!judged && endsAdd(inst, work)))) delete inst.adding;
  const beside = [...worksOf(botId).map(w => w.id), onlineWaits.get(botId)?.work.id].filter((id): id is string => !!id && id !== work.id);
  if (beside.length > 0) inst.ranBeside = beside;
  else delete inst.ranBeside;
  if (failed) inst.failedWork = failed;
  setBackupRunning(inst);
  setOnlineWait(inst);
  // A chain that neither runs here nor waits for its rule was cut or ended in an earlier process, so this work ended after it.
  const removed = inst.chain && (!chainOpen(inst) || (!runningWorks.has(inst.chain.id) && !chainWaits(botId, inst.chain))) ? inst.chain : undefined;
  if (removed) delete inst.chain;
  if (inst.chain && unsavedPassed.get(botId) === inst.chain.id) inst.chain = { ...inst.chain, passed: true };
  if (next) inst.chain = next;
  also?.(inst);
  saveRegistry(registry);
  unsavedPassed.delete(botId);
  if (removed && removed.id !== work.id) tellRemovedChain(inst, removed, held);
  heldWorks.delete(botId);
  owedWorks.delete(botId);
  endedChains.delete(botId);
  removeUnnamedWorkLogs(inst);
}

const failedWorkOf = ({ id, kind, endedAt }: LastWork): FailedWork => ({ id, kind, endedAt });

/** Keeps the newest of `list`. Throws when the registry cannot be written; every entry then still stands, with its files. */
function saveGoneWork(list: GoneWork[]): void {
  const kept = list.slice(0, GONE_WORKS_KEPT);
  const registry = loadRegistry();
  registry.goneWork = kept;
  saveRegistry(registry);
  heldGoneWorks.delete(kept[0].botId);
  workEnds.removeOtherWorkLogs(kept[0].botId, [kept[0].work.id]);
  for (const old of list.slice(GONE_WORKS_KEPT)) {
    try {
      workEnds.removeWorkLogs(old.botId);
    } catch (err) {
      console.error(`[Error] ${old.botId}: the log file of the last work of this deleted bot could not be removed: ${errorText(err)}`);
    }
  }
}

/**
 * Stores how a work ended: its log file, then the outcome in one save. Nothing refused here changes what the work
 * answers; an outcome that cannot be saved is held in memory. With `before` its bot is waited for from now on.
 */
function endWork(work: RunningWork, end: workEnds.WorkEnd, log?: LogCollector, before?: BeforeWork): void {
  runningWorks.delete(work.id);
  const { id, botId, kind, by, startedAt } = work;
  readHidden(botId, work.hidden);
  const entries = log?.getLogs() ?? [];
  const text = work.hidden.clean(end.text);
  const now = Date.now();
  const outcome: LastWork = {
    id, kind, by, outcome: end.outcome, text: workEnds.cutText(text), startedAt, endedAt: new Date(now).toISOString(),
    seen: false, steps: log?.getSteps() ?? [], log: true, ...(work.request ? { request: work.request } : {}),
    ...(end.asks ? { asks: cleanedQuestion(end.asks, said => work.hidden.clean(said)) } : {}), ...(end.left ? { left: end.left } : {}),
  };
  const registry = loadRegistry();
  const gone = !brokenRegistryLoads.has(registry) && !registry.instances[botId];
  const waited = before && !gone ? beginWait(work, outcome, text, work.hidden.clean(end.onlineText ?? end.text), entries, before, now) : null;
  const goneList: GoneWork[] = gone ? [{ botId, name: work.name, work: outcome }, ...(registry.goneWork ?? []).filter(g => g.botId !== botId)] : [];
  try {
    workEnds.writeWorkLog(botId, outcome, text, entries, work.hidden, work.before);
  } catch (err) {
    outcome.log = false;
    console.error(`[Error] ${botId}: the lines of its ${kind} could not be kept: ${errorText(err)}`);
  }
  const failed = outcome.outcome === 'bad' && entries.length > 0 ? failedWorkOf(outcome) : undefined;
  if (work.chainText && !gone) endedChains.set(botId, id);
  try {
    if (gone) saveGoneWork(goneList);
    else saveLastWork(botId, outcome, failed);
  } catch (err) {
    if (gone) heldGoneWorks.set(botId, goneList[0]);
    else holdWork(botId, outcome, failed);
    console.error(`[Error] ${botId}: how its ${kind} ended could not be saved, so a restart of the manager drops it: ${errorText(err)}`);
  }
  if (waited) void listenForOnline(waited);
}

/** Makes `told` the outcome of a work whose bot is waited for, and keeps the wait, which its save then records. */
function beginWait(work: RunningWork, told: LastWork, base: string, onlineBase: string, entries: BuildLogEntry[], before: BeforeWork, since: number): WaitedWork {
  const { boundMs } = UPDATE_CHECK;
  const unsure = told.outcome === 'unsure';
  told.outcome = 'unsure';
  told.text = workEnds.cutJoined(base, workEnds.waitsTail(boundMs));
  // A chain can have listed the step, which its own end then passed over.
  told.steps = [...told.steps.filter(s => s.id !== 'online' || s.state !== 'not-needed'), { id: 'online', label: stepLabel('online'), state: 'working', startedAt: since }];
  told.waits = true;
  const record = getBot(work.botId)?.maintenance;
  const waited: WaitedWork = {
    work, told, base, onlineBase, unsure, entries, before, record, since, until: since + boundMs,
    rule: { from: runningIsOpen(record) ? null : work.waitingFrom ?? 0 }, stop: new AbortController(),
  };
  onlineWaits.set(work.botId, waited);
  return waited;
}

function servedWait(botId: string): ServedRecord['onlineWait'] {
  const waited = onlineWaits.get(botId);
  return waited ? { id: waited.work.id, since: new Date(waited.since).toISOString(), until: new Date(waited.until).toISOString() } : null;
}

/** Runs beside every operation, without a lock, until a report, docker or the bound ends the wait, or endOnlineWait did. */
async function listenForOnline(waited: WaitedWork): Promise<void> {
  const { work, before, since, rule, stop } = waited;
  const { botId, kind } = work;
  const { boundMs } = UPDATE_CHECK;
  let end: workEnds.WaitEnd;
  try {
    const { report, gone, runs } = await waitOnline(botId, since, stop.signal, {
      rule,
      appRuns: () => appContainerRunning(botId, before.appName),
      onBackup: (backupEnd) => {
        waited.until = backupEnd + boundMs;
        if (getBot(botId)) broadcastBotUpdated(botId);
      },
    });
    const bot = getBot(botId);
    const record = bot ? bot.maintenance : waited.record;
    const { base } = waited;
    if (!gone && report?.state === 'online') waited.base = waited.onlineBase;
    if (!gone && (runs || report?.state === 'online')) waited.base = waited.base.replace(` ${workEnds.RUNS_UNKNOWN}`, '');
    const unsure = waited.unsure && waited.base === base;
    end = gone ? workEnds.APP_GONE : workEnds.endOfWait(report, {
      kind, boundMs, unsure, state: { before: before.state, now: record?.state ?? 'running' }, loginBlocked: record?.login === 'blocked', clean: text => cleanForWork(work, text),
    });
  } catch (err) {
    end = workEnds.waitFailed(cleanForWork(work, errorText(err)));
  }
  endWait(waited, end);
}

/** Stores the end of a wait, once: the log file whole again, then the outcome in one save. A bot that is gone keeps none. */
function endWait(waited: WaitedWork, end: workEnds.WaitEnd): void {
  const { work, base, entries } = waited;
  const { botId, kind } = work;
  if (onlineWaits.get(botId) !== waited) return;
  onlineWaits.delete(botId);
  waited.stop.abort();
  const registry = loadRegistry();
  if (!brokenRegistryLoads.has(registry) && !registry.instances[botId]) return;
  const { waits, ...told } = waited.told;
  const tail = cleanForWork(work, end.tail);
  const endedAt = new Date().toISOString();
  const outcome: LastWork = { ...told, outcome: end.outcome, text: workEnds.cutJoined(base, tail), endedAt, steps: workEnds.endOnlineStep(told.steps, end.step, endedAt) };
  let written = false;
  if (outcome.log) {
    try {
      workEnds.writeWorkLog(botId, outcome, workEnds.joined(base, tail), entries, work.hidden, work.before);
      written = true;
    } catch (err) {
      console.error(`[Error] ${botId}: the end of the wait after its ${kind} could not be written to the log file of the ${kind}: ${errorText(err)}`);
    }
  }
  // A file that still says that the work waits does not tell the failure.
  const failed = outcome.outcome === 'bad' && written && entries.length > 0 ? failedWorkOf(outcome) : undefined;
  try {
    saveLastWork(botId, outcome, failed);
  } catch (err) {
    holdWork(botId, outcome, failed);
    console.error(`[Error] ${botId}: how the wait after its ${kind} ended could not be saved: ${errorText(err)}`);
  }
  if (getBot(botId)) broadcastBotUpdated(botId);
}

/** Ends the wait for this bot's "online", if one stands, because an operation begins on it. `word`: what the operation is called. */
export function endOnlineWait(botId: string, word: string): void {
  const waited = onlineWaits.get(botId);
  if (waited) endWait(waited, workEnds.waitCutBy(word));
}

/** The app's container of a bot that never reports, also one that has ended, and how it runs; undefined when docker did not answer. */
async function appContainerBefore(botId: string, appName: string): Promise<BeforeWork['container']> {
  const id = await runningAppContainerId(botId, appName, true);
  if (typeof id !== 'string') return id;
  const run = await dockerClient.containerRun(id);
  return { id, run: 'ok' in run ? run : null };
}

/** The end of a work whose bot never reports, from docker's one answer about its app. */
async function endWithoutReports(work: RunningWork, end: workEnds.WorkEnd, { appName, container: before }: BeforeWork): Promise<workEnds.WorkEnd> {
  const id = await runningAppContainerId(work.botId, appName);
  const run = id ? await dockerClient.containerRun(id) : null;
  const ended = !!run && ('gone' in run || ('ok' in run && !run.running && !run.restarting));
  if (id === null || ended) return { outcome: workEnds.APP_GONE.outcome, text: workEnds.joined(end.text, workEnds.APP_GONE.tail) };
  if (!id || !run || !('ok' in run)) return workEnds.endUnseen(end.text, null);
  return workEnds.endUnseen(end.text, workEnds.restartsSince(before, { id, run }), run.count);
}

/** Whether a work that ended this way started its bot, whose report is then to be waited for. */
function asksForOnline(kind: string, result: LaneResult): boolean {
  return result.success && (result.online === true || kind === 'start' || kind === 'restart');
}

/** cleanNow for a work, which can outlive its bot. */
export function cleanForWork(work: RunningWork, text: string): string {
  return readHidden(work.botId, work.hidden).clean(text);
}

/** Runs a work that holds the bot's lock and stores its end. The error of one that throws still reaches the caller. */
async function runWork<T extends LaneResult>(work: RunningWork, log: LogCollector, fn: () => Promise<T>): Promise<T> {
  let result: T;
  const { botId, kind } = work;
  const bot = getBot(botId);
  // hasAppHooks of appHookClient, which imports this module.
  const hooks = !!findAppCapabilities(bot?.sourceUrl)?.hooks;
  const before: BeforeWork = { appName: bot?.sanitizedName ?? '', state: bot?.maintenance?.state ?? 'running', reports: !bot || hooks || botReport.current(botId) !== null };
  work.stateBefore = before.state;
  try {
    if (!before.reports && kind !== 'stop' && kind !== 'build') before.container = await appContainerBefore(botId, before.appName);
    result = await fn();
  } catch (err) {
    log.endSteps('failed');
    recordOpWork(work);
    endWork(work, workEnds.endOfWork(work.kind, work.name, { success: false, error: cleanForWork(work, String(err)) }, work.chainText), log);
    throw err;
  }
  if (work.kind === 'stop' && (result.error === NOT_RUNNING || result.refused)) {
    // Nothing was there to stop, so the outcome of the work before it stands.
    runningWorks.delete(work.id);
    return result;
  }
  log.endSteps(result.success ? 'done' : 'failed');
  recordOpWork(work);
  const { error, warning, stays } = result;
  const endWith = (warned: string | undefined) => workEnds.endOfWork(work.kind, work.name, {
    ...result, ...(error ? { error: cleanForWork(work, error) } : {}), warning: warned && cleanForWork(work, warned),
  }, work.chainText);
  let end = endWith(warning);
  if (stays) end.onlineText = endWith(stays.besides).text;
  const asks = asksForOnline(kind, result);
  // The text of an update that docker did not confirm says so already.
  if (asks && !before.reports && !result.unsure) end = await endWithoutReports(work, end, before);
  endWork(work, { ...end, asks: result.asks, left: result.left }, log, asks && before.reports ? before : undefined);
  return result;
}

/** The begin of a Back up now, which holds the backup slot in place of the bot's lock. */
export function beginBackupWork(botId: string): RunningWork | null {
  const work = beginWork(botId, 'backup');
  if (!work) return null;
  try {
    const registry = loadRegistry();
    const inst = recordToUpdate(registry, botId, true);
    if (inst) setBackupRunning(inst);
    saveRegistry(registry);
  } catch (err) {
    console.error(`[Error] ${botId}: the backup was not recorded, so a manager restart during it will not be reported: ${errorText(err)}`);
  }
  return work;
}

/** `result`: null when the database does not run. */
export function endBackupWork(work: RunningWork | null, result: { file: string } | { error: string } | null): void {
  if (work) endWork(work, workEnds.endOfBackup(work.name, result && 'error' in result ? { error: cleanForWork(work, result.error) } : result));
}

/** What a work that the manager's stop cut left on the disk: its note, its chain, onlineWait (`wait`) or backupRunning. `before`: the works that an earlier stop had cut. */
interface CutMark { id: string; kind: string; by: WorkBy; startedAt: string; after?: string; before: Array<string | undefined>; lane?: string; chain?: true; wait?: true; request?: string }
/** `cut`: it ran until the manager stopped. `failed`: it ended bad and its file has lines. */
interface CutEnd { work: LastWork; cut: boolean; failed?: FailedWork; before: CutMark['before'] }

/** How the work of a mark ended; null when the registry has its end, or that of a work which ended after it. */
function cutEndOf(inst: InstanceConfig, mark: CutMark): Omit<CutEnd, 'before'> | null {
  const { lastWork, lastUpdate } = inst;
  // Holds for the mark's own end too: `after` and ranBeside name other works alone. The save of an end after a chain's own
  // would have removed the chain, and that of a wait its mark.
  if (!mark.chain && !mark.wait && lastWork && mark.after !== lastWork.id && !inst.ranBeside?.includes(mark.id)) return null;
  const stored = (text: string) => workEnds.cutText(cleanNow(inst.id, text));
  const ended = (end: workEnds.WorkEnd, log = false, endedAt = new Date().toISOString()): LastWork => ({
    id: mark.id, kind: mark.kind, by: mark.by, outcome: end.outcome, text: stored(end.text), startedAt: mark.startedAt, endedAt, seen: false, steps: [], log, ...(mark.request ? { request: mark.request } : {}),
  });
  const name = inst.displayName || inst.id;
  const word = chainWord(mark.kind);
  const read = workEnds.readWorkLog(inst.id, mark.id);
  const waiting = 'lines' in read && read.work.waits ? read.work : null;
  if (waiting || (mark.wait && !('lines' in read))) {
    const source = lastWork?.id === mark.id ? lastWork : waiting;
    const base = source ? workEnds.baseOfWaiting(source.text) : startedText(mark.kind, name);
    const end = workEnds.waitCutOff();
    const work = ended({ outcome: end.outcome, text: '' }, !('missing' in read));
    return { work: { ...work, ...(source?.request ? { request: source.request } : {}), text: workEnds.cutJoined(cleanNow(inst.id, base), end.tail), steps: workEnds.endOnlineStep(source?.steps ?? [], end.step, work.endedAt) }, cut: true };
  }
  if ('fault' in read) return { work: ended(workEnds.unreadEnd(word, name), true), cut: false };
  if ('lines' in read) {
    const work = { ...read.work, text: stored(read.work.text) };
    // The last line of a work that did not end good is its own text.
    return { work, cut: false, ...(work.outcome === 'bad' && read.lines.length > 1 ? { failed: failedWorkOf(work) } : {}) };
  }
  if (mark.kind === 'update' && lastUpdate?.id === (mark.lane ?? mark.id)) {
    const outcome = lastUpdate.result !== 'updated' ? 'bad' : lastUpdate.unsure ? 'unsure' : 'good';
    return { work: ended({ outcome, text: lastUpdate.text }, false, lastUpdate.finishedAt), cut: false };
  }
  return { work: ended(workEnds.cutOff(word, name)), cut: true };
}

/** What a work of this kind says when it ended well, for one that left no text of its own. */
function startedText(kind: string, name: string): string {
  const rule = chainRules.get(kind);
  if (rule) return rule.text('good', name);
  return ['start', 'restart', 'update'].includes(kind) ? workEnds.endOfWork(kind, name, { success: true }).text : `The ${kind} of ${name} ended.`;
}

/** The note on this bot that names a cut work without a stored outcome. */
function noteToSettle(botId: string): OpRecord | undefined {
  const cut = cutOps.get(botId);
  return cut && 'op' in cut && cut.work ? cut : owedWorks.get(botId);
}

/** Who began the cut work with this id: a person when no note names it. */
export function cutWorkBy(botId: string, workId: string): WorkBy {
  const cut = cutOps.get(botId);
  const note = cut && 'op' in cut && cut.work === workId ? cut : owedWorks.get(botId);
  return (note?.work === workId && note.by) || 'person';
}

/** Whether this chain ended, or without a known end was opened, after the noted work began. One lock holds both, so the chain then ran after that work. */
function chainRanAfter(chain: ChainRecord, endedAt: string | undefined, note: OpRecord): boolean {
  return Date.parse(endedAt ?? chain.startedAt) > Date.parse(note.startedAt);
}

/** Whether `b` ended after `a`; of two that one stop of the manager cut the first one stands. */
function endedLater(a: CutEnd, b: CutEnd): boolean {
  // The work that names the other one began after the stop that cut it.
  if (b.before.includes(a.work.id)) return true;
  if (a.before.includes(b.work.id)) return false;
  return a.cut !== b.cut ? b.cut : !a.cut && Date.parse(b.work.endedAt) > Date.parse(a.work.endedAt);
}

/**
 * Stores one outcome per bot for the works that the manager's stop cut and that are not run again. Runs once at the
 * manager's start, after resumeLanes and resumeChains and before any request. What cannot be saved keeps its marks for the
 * next start, and so does a chain that can still be handed to its rule.
 */
export function settleCutWork(): void {
  const registry = loadRegistry();
  if (brokenRegistryLoads.has(registry)) return;
  const { instances } = registry;
  let notesChanged = false;
  for (const botId of new Set([...cutOps.keys(), ...owedWorks.keys(), ...Object.keys(instances)])) {
    const inst = instances[botId];
    const note = noteToSettle(botId);
    const backup = inst?.backupRunning;
    const open = inst?.chain && !runningWorks.has(inst.chain.id) ? inst.chain : null;
    const waits = !!open && chainWaits(botId, open);
    const chain = waits ? null : open;
    const ofChain = !!open && note?.work === open.id;
    const waited = onlineWaits.has(botId) ? undefined : inst?.onlineWait;
    // The note of a work that was waited for already names the same work.
    const noted = note && !ofChain && note.work !== waited?.id;
    if (inst && (noted || chain || waited || backup)) {
      // In the order in which they stand when one stop cut them all. The note of another work than the chain is the later one unless chainLater.
      const chainLog = chain && workEnds.readWorkLog(botId, chain.id);
      const chainEnd = chainLog && 'lines' in chainLog ? chainLog : null;
      const chainLater = !!chain && !!note && !ofChain && chainRanAfter(chain, chainEnd?.work.endedAt, note);
      // `before` holds one id, so a work that began while the marks of a cut backup and a cut wait stood names the backup alone.
      const waitBeside = (...before: Array<string | undefined>) => (backup && before.includes(backup.id) ? waited?.id : undefined);
      const marks: CutMark[] = [
        ...(noted ? [{ ...note, id: note.work!, kind: note.op, by: note.by ?? 'person', before: [note.before, waitBeside(note.before), chainLater ? undefined : chain?.id] }] : []),
        ...(chain ? [{ id: chain.id, kind: chain.kind, by: cutWorkBy(botId, chain.id), startedAt: chain.startedAt, before: [ofChain ? note?.before : chainLater ? note?.work : undefined, chainEnd?.before, waitBeside(ofChain || chainLater ? note?.before : undefined, chainEnd?.before)], chain: true as const, request: chain.request }] : []),
        ...(waited ? [{ ...waited, before: [], wait: true as const }] : []),
        ...(backup ? [{ ...backup, kind: 'backup', by: 'person' as const, before: [backup.before] }] : []),
      ];
      let last: CutEnd | undefined;
      try {
        const ends = marks.flatMap((mark): CutEnd[] => {
          const end = cutEndOf(inst, mark);
          return end ? [{ ...end, before: mark.before }] : [];
        });
        for (const end of ends) if (!last || endedLater(last, end)) last = end;
        if (chain) endedChains.set(botId, chain.id);
        for (const end of ends) if (end !== last) tellAlone(botId, end.work.text);
        // A backup that ended during the wait gives way to the end of the wait, and has no mark of its own.
        if (last && waited && last.work.id === waited.id && inst.lastWork && inst.lastWork.id !== waited.id) tellAlone(botId, inst.lastWork.text);
        if (chain && last?.work.id !== chain.id) toldChains.add(chain.id);
        const failed = ends.find(end => end.failed)?.failed;
        if (last) {
          holdWork(botId, last.work, failed);
          saveLastWork(botId, last.work, failed);
        }
      } catch (err) {
        console.error(`[Error] ${botId}: how its last work ended could not be saved, so the next start of the manager tries again: ${errorText(err)}`);
        continue;
      }
    }
    if (note && !(waits && ofChain)) {
      if (cutOps.get(botId) === note) cutOps.set(botId, { op: note.op, startedAt: note.startedAt });
      owedWorks.delete(botId);
      notesChanged = true;
    }
  }
  if (!notesChanged) return;
  try {
    writeOpRecords();
  } catch (err) {
    console.error(`[Error] The notes of the works that a restart cut could not be updated, so the next start of the manager looks at them again: ${errorText(err)}`);
  }
}

const notSaved = (work: LastWork): LastWork => ({ ...work, text: `${work.text}${workEnds.NOT_SAVED}` });

/** The stored outcome. One that waits while nothing here waits for it was cut, and instances.json did not read when the manager started. */
function storedWork({ id, lastWork }: InstanceConfig): LastWork | null {
  if (!lastWork?.waits || onlineWaits.get(id)?.work.id === lastWork.id) return lastWork ?? null;
  const { waits, ...told } = lastWork;
  const end = workEnds.waitCutOff();
  return { ...told, text: workEnds.cutJoined(workEnds.baseOfWaiting(told.text), end.tail), steps: workEnds.endOnlineStep(told.steps, end.step, told.endedAt) };
}

function servedWork(inst: InstanceConfig): LastWork | null {
  const held = heldWorks.get(inst.id);
  return held ? notSaved(held.work) : storedWork(inst);
}

/** The outcomes of works that ended after their bot was deleted, the newest first. */
export function goneWorks(): GoneWork[] {
  const held = [...heldGoneWorks.values()].reverse().map(g => ({ ...g, work: notSaved(g.work) }));
  return [...held, ...(loadRegistry().goneWork ?? []).filter(g => !heldGoneWorks.has(g.botId))].slice(0, GONE_WORKS_KEPT);
}

/** Marks the end of the last move of the bot's data, named by its time, as seen. Throws when it cannot be saved. */
function markMoveSeen(botId: string, at: string): boolean {
  const registry = loadRegistry();
  const inst = recordToUpdate(registry, botId, true);
  const last = inst?.migrateLast;
  if (last?.at !== at) return false;
  if (!last.seen) {
    inst!.migrateLast = { ...last, seen: true };
    saveRegistry(registry);
  }
  return true;
}

/**
 * Marks the outcome a person saw, of a work or of a move of the data: false when another work ended since or its bot is still waited for, null when there is neither such a bot nor an
 * outcome of one that is gone. The outcome of a bot that is gone goes with its lines. Throws when it cannot be saved.
 */
export function markWorkSeen(botId: string, workId: string): boolean | null {
  const bot = getBot(botId);
  if (bot?.migrateLast?.at === workId) return markMoveSeen(botId, workId);
  if (bot) {
    const held = heldWorks.get(botId);
    const last = held?.work ?? storedWork(bot);
    if (last?.id !== workId || last.waits) return false;
    if (held) saveLastWork(botId, { ...held.work, seen: true }, held.failed);
    else if (!last.seen) {
      const registry = loadRegistry();
      const inst = recordToUpdate(registry, botId, true);
      if (!inst) return null;
      if (inst.lastWork?.waits) setOnlineWait(inst);
      inst.lastWork = { ...last, seen: true };
      // One that does not run here was cut and has no outcome yet, which the next start of the manager stores.
      if (runningBackup(botId)) setBackupRunning(inst);
      saveRegistry(registry);
      removeUnnamedWorkLogs(inst, [inst.backupRunning?.id, noteToSettle(botId)?.work, inst.chain?.id]);
    }
    return true;
  }
  const gone = goneWorks().find(g => g.botId === botId);
  if (!gone) return null;
  if (gone.work.id !== workId) return false;
  workEnds.removeWorkLogs(botId);
  const registry = loadRegistry();
  if (registry.goneWork?.some(g => g.botId === botId)) {
    registry.goneWork = registry.goneWork.filter(g => g.botId !== botId);
    if (registry.goneWork.length === 0) delete registry.goneWork;
    saveRegistry(registry);
  }
  heldGoneWorks.delete(botId);
  return true;
}

const LINES_NOT_KEPT = 'The lines of this work were not kept.';

export interface WorkLogAnswer { work: LastWork | FailedWork | null; lines: workEnds.WorkLine[] | null; why?: string }

/** The last work of a bot, or its last one that failed, with its lines; null when there is neither such a bot nor an outcome of one that is gone. */
export function workLogOf(botId: string, which: 'last' | 'failed'): WorkLogAnswer | null {
  const bot = getBot(botId);
  const gone = bot ? undefined : goneWorks().find(g => g.botId === botId);
  if (!bot && !gone) return null;
  const last = bot ? servedWork(bot) : gone!.work;
  const work = which === 'last' ? last : bot?.failedWork ?? null;
  if (!work) return { work: null, lines: [] };
  if ('log' in work && !work.log) return { work, lines: null, why: LINES_NOT_KEPT };
  const read = workEnds.readWorkLog(bot?.id ?? gone!.botId, work.id);
  // A file whose second write was refused still says that its work waits.
  if ('lines' in read) return { work: last?.id === work.id ? last : read.work, lines: read.lines };
  return { work, lines: null, why: 'missing' in read ? LINES_NOT_KEPT : `The lines of this work could not be read (${read.fault}).` };
}

/**
 * Refuses an operation that begins while instances.json cannot be read: `refused` words the answer, else it throws.
 * `asWork`: `fn` runs it as a work. `endsWait`: what the operation is called in the end of a wait for "online", which it ends.
 */
async function withBotOp<T>(botId: string, op: string, fn: (work: RunningWork | null) => Promise<T>, { refused, asWork = false, endsWait }: { refused?: (error: string) => T; asWork?: boolean; endsWait?: string } = {}): Promise<T> {
  const current = activeOps.get(botId);
  if (current) {
    throw new Error(`Operation '${current}' is already in progress for this bot`);
  }
  const fault = operationFault();
  if (fault) {
    if (refused) return refused(fault);
    throw new Error(fault);
  }
  if (endsWait) endOnlineWait(botId, endsWait);
  const work = asWork ? beginWork(botId, op) : null;
  activeOps.set(botId, op);
  recordOpBegin(botId, op, work);
  try {
    return await fn(work);
  } finally {
    activeOps.delete(botId);
    opHidden.delete(botId);
    recordOpEnd(botId, op);
    broadcastOpReleased(botId);
  }
}

/** Throws when the registry cannot be written; the lane must then not start. */
function writeLane(botId: string, lane: InstanceLane | undefined): void {
  const registry = loadRegistry();
  const inst = recordToUpdate(registry, botId, false);
  if (!inst) return;
  if (lane) inst.lane = lane;
  else if (!inst.lane) return;
  else delete inst.lane;
  inst.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

function newLane(op: InstanceLane['op'], wasRunning: boolean, work: RunningWork | null, keepData?: boolean): InstanceLane {
  return { op, id: work?.id ?? uuidv4(), ...(work ? { by: work.by } : {}), wasRunning, ...(keepData === undefined ? {} : { keepData }), startedAt: new Date().toISOString() };
}

/**
 * Clears an update, restart or build record once its obligation is met; a delete record stands. `stood`: the lane the
 * caller knows of, which tells whether there is one to clear when the registry no longer reads. `unable`: what a refusal says.
 */
function clearFinishedLane(botId: string, stood: InstanceConfig['lane'], unable = 'the record of the earlier lane could not be cleared'): Unsaved | null {
  const lane = getBot(botId)?.lane ?? stood;
  if (!lane || lane.op === 'delete') return null;
  try {
    writeLane(botId, undefined);
    return null;
  } catch (err) {
    const unsaved = unsavedBy(unable, err);
    console.error(`[ContainerManager] ${botId}: ${unsaved.text}`);
    return unsaved;
  }
}

/** Whether an earlier update, restart or build left the bot without the start it was owed. */
function owesStart(instance: InstanceConfig): boolean {
  return !!instance.lane && instance.lane.op !== 'delete' && instance.lane.wasRunning;
}

/**
 * Runs a restart or build whose lane is written, then ends the lane: it stays, ended, while the bot is owed a start,
 * which one that docker says runs is not. `run` calls `cleared` when it has cleared the lane itself.
 */
async function endingLane<T extends LaneResult>(botId: string, run: (cleared: () => void) => Promise<T>): Promise<T> {
  let lane = getBot(botId)?.lane;
  const unable = `the end of the ${lane?.op ?? 'operation'} could not be recorded`;
  let unended: Unsaved | null = null;
  let result: T;
  try {
    result = await run(() => { lane = undefined; });
  } finally {
    const instance = getBot(botId);
    if (instance?.lane && owesStart(instance) && typeof await runningAppContainerId(botId, instance.sanitizedName) !== 'string') {
      try {
        writeLane(botId, { ...instance.lane, ended: true });
      } catch (err) {
        unended = unsavedBy(unable, err);
        console.error(`[ContainerManager] ${botId}: ${unended.text}`);
      }
    } else {
      unended = clearFinishedLane(botId, lane, unable);
    }
  }
  if (!unended || result.success) return withWarning(result, unended);
  return { ...result, error: joinTexts(result.error || 'unknown error', unended) };
}

export function deleteLaneRefusal(botId: string, action: string): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  const lane = bots.find(b => b.id === botId)?.lane;
  if (lane?.op !== 'delete') return null;
  return { success: false, error: `A Delete of this instance${lane.keepData ? ' (keeping its data)' : ''} did not finish, so its containers, image or compose may already be gone; ${action} is refused until Delete is run again` };
}

function deleteFenceKept(volume: string, why: string): string {
  return `The delete stopped before it removed the instance record: the lines the open migration added to the database's pg_hba.conf, which refuse every connection but this bot's and the manager's, could not be removed from the kept database volume ${volume} (${why}), and a reinstall on that volume would meet them. Press Delete again to remove them and finish the delete.`;
}

function laneRecordRefusal(op: string, err: unknown): { success: false; error: string } {
  return { success: false, error: `The ${op} did not start: the manager could not record it before changing anything (${err instanceof Error ? err.message : String(err)})` };
}

/** What could not be saved and the reason, which ends the text. */
export interface Unsaved { text: string; why: string }

export function unsavedBy(what: string, err: unknown): Unsaved {
  const why = errorText(err);
  return { text: `${what}: ${why}`, why };
}

/**
 * `extra` as it is added to `text`: without its reason when the text has that already, for the unreadable registry in
 * whichever sentence told it. The reason of a plain string is the unreadable registry.
 */
function untold(text: string | undefined, extra: string | Unsaved): string {
  const added = typeof extra === 'string' ? { text: extra, why: brokenRegistryError().message } : extra;
  const told = added.why.startsWith(REGISTRY_UNREAD) ? REGISTRY_UNREAD : added.why;
  return told && text?.includes(told) ? added.text.split(`: ${added.why}`).join('') : added.text;
}

export function joinTexts(text: string | undefined, extra: string | Unsaved): string {
  return text ? `${text}; ${untold(text, extra)}` : untold(text, extra);
}

function withWarning<T extends LaneResult>(result: T, extra: string | Unsaved | null): T {
  if (!extra || !result.success) return result;
  return { ...result, warning: joinTexts(result.warning, extra) };
}

/** Op-lock for long-running work owned by other modules (e.g. replica seeding):
 * start/rebuild/delete refuse while it holds the lock, and vice versa. */
export function withExternalBotOp<T>(botId: string, op: string, fn: () => Promise<T>): Promise<T> {
  return withBotOp(botId, op, fn);
}

type EmitFn = (msg: string, type?: BuildLogEntry['type'], key?: string) => void;

// Logged variant for session ops (start/build/update/restart): the lock and the
// collector's beginOp both run synchronously before any await, so a client that
// connects after the trigger POST resolves always sees the running session.
// `external`: another module's operation, which is no work; neither is a `step`. A `resume` runs for whoever began the
// lane that a restart of the manager cut.
async function withLoggedBotOp(
  botId: string,
  op: string,
  fn: (work: RunningWork | null) => Promise<LaneResult>,
  { opId, step = false, by, resume, external, chain }: OpIdOption & StepOption & ByOption & ResumeOption & { external?: true; chain?: ChainRun } = {}
): Promise<LaneResult> {
  const current = activeOps.get(botId);
  if (current) {
    throw new Error(`Operation '${current}' is already in progress for this bot`);
  }
  const fault = operationFault(step);
  if (fault) return { success: false, error: fault };
  if (!external) endOnlineWait(botId, chainWord(op));
  const lane = resume ? getBot(botId)?.lane : null;
  const work = step || external ? null : beginWork(botId, op, lane?.by ?? by, lane?.id, chain);
  const hidden = work?.hidden ?? readHidden(botId, new workEnds.HiddenValues());
  activeOps.set(botId, op);
  opHidden.set(botId, hidden);
  recordOpBegin(botId, op, work);
  const log = logCollectors.get(botId);
  log.beginOp(op, opId);
  const endStatus = () => { try { return getBot(botId)?.status; } catch { return undefined; } };
  try {
    const result = work ? await runWork(work, log, () => fn(work)) : await fn(null);
    if (!work) readHidden(botId, hidden);
    if (result.success) log.endOp('done', undefined, endStatus(), result.warning && hidden.clean(result.warning));
    else log.endOp('failed', hidden.clean(result.error || 'unknown error'), endStatus());
    return external ? result : withoutInnerFields(result);
  } catch (err) {
    log.endOp('failed', hidden.clean(String(err)), endStatus());
    throw err;
  } finally {
    activeOps.delete(botId);
    opHidden.delete(botId);
    recordOpEnd(botId, op);
    broadcastOpReleased(botId);
  }
}

/** Runs the work of a chain under the bot's lock and reads docker once more at its end; the save of its end removes the record. */
export async function runChain(botId: string, rec: ChainRecord, by: WorkBy, fn: () => Promise<LaneResult>): Promise<LaneResult> {
  const rule = chainRules.get(rec.kind);
  if (!rule) throw new Error(`There is no rule for a work of the kind '${rec.kind}', so it was not begun`);
  const chain: ChainRun = {
    id: rec.id, startedAt: rec.startedAt, chainText: (outcome, name, reason) => rule.text(outcome, name, reason), ...(rec.request ? { request: rec.request } : {}),
  };
  return withLoggedBotOp(botId, rec.kind, () => thenRead(botId, (async () => fn())()), { by, opId: rec.id, chain });
}

const IMAGE_FETCH = 'Getting the image';

/** Lists steps of the operation that runs on this bot, the fetch of a bot from an image under its own name. */
export function listSteps(botId: string, ids: string[], state?: WorkStepState, labels: Record<string, string> = {}): void {
  logCollectors.get(botId).steps(ids, state, { ...(getBot(botId)?.sourceType === 'docker-image' ? { fetch: IMAGE_FETCH } : {}), ...labels });
}

// ─── Delete ───

/** A path is absent only when stat says ENOENT or ENOTDIR; any other stat
 * error means its fate cannot be known. */
function pathState(p: string): 'exists' | 'absent' | 'unknown' {
  try {
    fs.lstatSync(p);
    return 'exists';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown';
  }
}

function removePathTracked(p: string, label: string, failures: string[]): void {
  const before = pathState(p);
  if (before === 'absent') return;
  if (before === 'unknown') {
    failures.push(`${label}: cannot be stat-ed, removal unverifiable`);
    return;
  }
  try { fs.rmSync(p, { recursive: true, force: true }); }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${label}: ${msg}`);
    return;
  }
  const after = pathState(p);
  if (after === 'exists') failures.push(`${label}: still present after removal`);
  else if (after === 'unknown') failures.push(`${label}: cannot be stat-ed, removal unverifiable`);
}

function pushPathRemnant(p: string, label: string, remnants: string[]): void {
  const state = pathState(p);
  if (state === 'exists') remnants.push(label);
  else if (state === 'unknown') remnants.push(`${label} (unverifiable, cannot be stat-ed)`);
}

async function performManualCleanup(appName: string, removeData: boolean): Promise<{ failures: string[] }> {
  console.log(`[ContainerManager] Manual cleanup for ${appName} (removeData: ${removeData})`);

  const pcsDataRoot = process.env.DATA_ROOT || '/DATA';
  const failures: string[] = [];

  // 1. Try compose down first: this properly tears down the compose project
  //    so CasaOS detects the removal and deregisters the app from its UI.
  //    Failure here is recoverable (next steps force-remove anyway), but
  //    track it so deleteBot can surface partial issues.
  const composePath = path.join(pcsDataRoot, 'AppData', 'casaos', 'apps', appName, 'docker-compose.yml');
  if (fs.existsSync(composePath)) {
    try {
      await execAsync(
        `docker compose -p ${appName} -f "${composePath}" down --remove-orphans`,
        { timeout: dockerClient.DOCKER_STOP_CLI_MS }
      );
      console.log(`[ContainerManager] Compose down succeeded for ${appName}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`compose down ${appName}: ${msg}`);
    }
  }

  // 2. Force-remove any remaining containers from this compose project.
  // Scope strictly to the compose-project label, which is an exact match.
  // Docker's `name` filter is a SUBSTRING match, so a generic appName like
  // "bot" would force-remove every container whose name contains it - including
  // the manager itself (discordbotmanagerapp).
  try {
    await execAsync(
      `docker ps -aq --filter "label=com.docker.compose.project=${appName}" | xargs -r docker rm -f`,
      { timeout: 30000 }
    );
    // Verify no containers linger
    const { stdout } = await execAsync(
      `docker ps -aq --filter "label=com.docker.compose.project=${appName}"`,
      { timeout: 10000 }
    );
    const remaining = stdout.trim().split('\n').filter(Boolean);
    if (remaining.length > 0) {
      failures.push(`containers still present after force-remove: ${remaining.join(', ')}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`force-remove containers ${appName}: ${msg}`);
  }

  // 3. Remove orphan networks (same project-label scoping as containers; the
  // shared external `pcs` network carries no project label and is never matched).
  try {
    await execAsync(
      `docker network ls --filter "label=com.docker.compose.project=${appName}" --format "{{.Name}}" | xargs -r docker network rm`,
      { timeout: 10000 }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`networks ${appName}: ${msg}`);
  }

  // 4. Remove CasaOS metadata directory
  const metadataDir = path.join(pcsDataRoot, 'AppData', 'casaos', 'apps', appName);
  removePathTracked(metadataDir, `metadata dir ${metadataDir}`, failures);

  // 5. Remove app data directory if requested
  if (removeData) {
    const appDataDir = path.join(pcsDataRoot, 'AppData', appName);
    removePathTracked(appDataDir, `app data ${appDataDir}`, failures);
  }

  return { failures };
}

/**
 * Tear down a docker-mode bot: `compose down` then a label-scoped force-remove of
 * any lingering containers and the project's networks. No CasaOS metadata steps.
 */
async function performDockerCleanup(appName: string, composePath: string): Promise<{ failures: string[] }> {
  const failures: string[] = [];

  if (fs.existsSync(composePath)) {
    try {
      await dockerClient.composeDown(composePath, appName);
    } catch (err) {
      failures.push(`compose down ${appName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Force-remove any lingering containers / networks for this compose project.
  // Done in JS (list, then remove) - no shell pipe / `xargs`, so it works on
  // Windows too (compose down above already handles the normal case).
  try {
    const { stdout } = await execAsync(
      `docker ps -aq --filter "label=com.docker.compose.project=${appName}"`,
      { timeout: 15000 }
    );
    const ids = stdout.split('\n').map(s => s.trim()).filter(Boolean);
    if (ids.length) await execAsync(`docker rm -f ${ids.join(' ')}`, { timeout: 30000 });
  } catch (err) {
    failures.push(`force-remove containers ${appName}: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const { stdout } = await execAsync(
      `docker network ls --filter "label=com.docker.compose.project=${appName}" --format "{{.Name}}"`,
      { timeout: 10000 }
    );
    const nets = stdout.split('\n').map(s => s.trim()).filter(Boolean);
    if (nets.length) await execAsync(`docker network rm ${nets.join(' ')}`, { timeout: 10000 });
  } catch (err) {
    failures.push(`networks ${appName}: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { failures };
}

export async function deleteBot(botId: string, keepData: boolean = false, keepEnv: boolean = true, confirmFleetData = false, confirmPromoted = false, notes: string[] = []): Promise<boolean> {
  return withBotOp(botId, 'delete', () => deleteBotImpl(botId, keepData, keepEnv, confirmFleetData, confirmPromoted, notes), { endsWait: 'removal' });
}

/**
 * The manager's env copies inside the bot dir: the store with its write and
 * corruption siblings, and both .env files. The env folder also holds the
 * config file store, which is not one of them.
 */
export function botEnvCopies(botId: string): string[] {
  const store = path.join(getEnvPath(botId), 'storage.json');
  const copies = listCorruptCopies(store).map(n => path.join(getEnvPath(botId), n));
  return [store, `${store}.tmp`, ...copies, path.join(getEnvPath(botId), '.env'), path.join(getBotDir(botId), '.env')];
}

/**
 * Everything a delete is responsible for removing that still exists. Empty
 * means the delete achieved its goal regardless of what individual steps
 * reported (a step can error, such as a failed docker rm or a retry after a
 * partial delete, while nothing it owns actually remains).
 */
async function listDeleteRemnants(
  instance: InstanceConfig,
  appName: string,
  botDir: string,
  keepData: boolean,
  keepEnv: boolean,
  deploymentMode: DeploymentMode,
  ownVolumes: string[],
  volumesVerified: boolean
): Promise<string[]> {
  const remnants: string[] = [];
  // One reachability verdict up front; each probe below still tells "none"
  // from "docker did not answer", since the daemon can stop answering later.
  if (!await dockerClient.checkDockerConnection()) {
    return ['docker unreachable (nothing could be verified)'];
  }
  try {
    // The bot-id label is the exact ownership key (every processed compose
    // service carries it, injected sidecars included): name matching either
    // claimed a sibling's containers (startsWith(appName) vs fmdbworker2app)
    // or missed own containers with imported no-separator names.
    for (const c of await dockerClient.listContainersByBotId(instance.id)) {
      remnants.push(`container ${c.name}`);
    }
  } catch {
    // Cannot see containers at all: do not deregister on blind faith.
    remnants.push('unverified containers (docker unreachable)');
  }
  // The seed helpers are docker-run without labels, so the label scan cannot
  // see them; their names are exactly enumerable, probed one by one.
  for (const name of [
    `${instance.sanitizedName}-fleet-replica-seed`,
    `${instance.sanitizedName}-fleet-replica-seed-slot`,
    `${instance.sanitizedName}-fleet-replica-seed-slot-drop`,
    `${instance.sanitizedName}-fleet-replica-seed-probe`,
    `${instance.sanitizedName}-fleet-postgres-replica-data-helper`,
  ]) {
    if (!name) continue;
    const state = await execAsync(`docker inspect "${name}"`).then(() => 'exists' as const).catch((err) =>
      String(err instanceof Error ? err.message : err).toLowerCase().includes('no such object') ? 'absent' as const : 'unknown' as const);
    if (state === 'exists') remnants.push(`container ${name}`);
    else if (state === 'unknown') remnants.push(`container ${name} (unverifiable, docker did not answer)`);
  }

  const images = await builtImageNames(instance);
  if (images) remnants.push(...images.map(name => `image ${name}`));
  else remnants.push('the images built for this bot (unverifiable, docker did not answer)');

  if (!keepData) {
    if (!volumesVerified) remnants.push(`unverified volumes of ${appName} (a compose file of this instance could not be read)`);
    // Companion volumes carry explicit names without the {project}_ prefix;
    // probe each directly and treat an unanswerable probe as a remnant.
    for (const vol of [...ownVolumes, instance.fleetDb?.volume, instance.fleetDbReplica?.volume]) {
      if (!vol) continue;
      const state = dockerClient.volumeState(vol);
      if (state === 'exists') remnants.push(`volume ${vol}`);
      else if (state === 'unknown') remnants.push(`volume ${vol} (unverifiable, docker did not answer)`);
    }
    pushPathRemnant(botDir, `directory ${botDir}`, remnants);
  } else {
    pushPathRemnant(path.join(botDir, 'docker-compose.yml'), `compose file in ${botDir}`, remnants);
    // With the mark and no record, the next start of the manager would take the kept settings for a cut add and remove them.
    pushPathRemnant(addMarkOf(instance.id), `the mark of its add in ${botDir}`, remnants);
    if (!keepEnv) {
      for (const p of botEnvCopies(instance.id)) pushPathRemnant(p, `env ${p}`, remnants);
    }
  }

  if (deploymentMode === 'casaos') {
    const dataRoot = process.env.DATA_ROOT || '/DATA';
    pushPathRemnant(path.join(dataRoot, 'AppData', 'casaos', 'apps', appName), 'CasaOS app metadata', remnants);
    if (!keepData) pushPathRemnant(path.join(dataRoot, 'AppData', appName), `AppData/${appName}`, remnants);
  }
  return remnants;
}

/** rm -f that tolerates only PROVEN absence: an "is already gone" error is
 * the normal case, but any other failure (daemon down, removal in progress)
 * must land in the failure list, or the remnants gate is never consulted and
 * a surviving helper container is orphaned with the registry entry gone. */
async function rmContainerTolerant(name: string, failures: string[]): Promise<void> {
  try {
    await execAsync(`docker rm -f "${name}"`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes('no such container')) failures.push(`container ${name}: ${msg}`);
  }
}

/**
 * The project-prefixed volumes this instance's deployed compose declares, or
 * null when that compose exists but cannot be read. A kept volume of an
 * earlier install under the same name shares the {project}_ prefix, so the
 * prefix alone never proves a volume belongs to this instance.
 */
function ownProjectVolumes(botId: string, appName: string): string[] | null {
  const composePath = resolveComposePath(botId, appName);
  let compose: any;
  try {
    compose = YAML.parse(fs.readFileSync(composePath, 'utf-8'));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? [] : null;
  }
  if (compose === null || compose === undefined) return [];
  if (typeof compose !== 'object') return null;
  const volumes = compose.volumes;
  if (volumes === undefined || volumes === null) return [];
  if (typeof volumes !== 'object' || Array.isArray(volumes)) return null;
  return Object.entries(volumes)
    .filter(([, v]) => !(v && typeof v === 'object' && ((v as any).external || (v as any).name)))
    .map(([key]) => `${appName}_${key}`);
}

/** Every volume name a deployed compose declares; [] when there is none, null when it cannot be read. */
function composeVolumeNames(botId: string, appName: string): string[] | null {
  let compose: any;
  try {
    compose = YAML.parse(fs.readFileSync(resolveComposePath(botId, appName), 'utf-8'));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? [] : null;
  }
  if (compose === null || compose === undefined) return [];
  if (typeof compose !== 'object') return null;
  const volumes = compose.volumes;
  if (volumes === undefined || volumes === null) return [];
  if (typeof volumes !== 'object' || Array.isArray(volumes)) return null;
  return Object.entries(volumes).map(([key, v]: [string, any]) => {
    if (v && typeof v === 'object') {
      if (typeof v.name === 'string') return v.name;
      if (v.external) return typeof v.external?.name === 'string' ? v.external.name : key;
    }
    return `${appName}_${key}`;
  });
}

/**
 * Why a custom-named volume of `botId` must be kept, or null when no other
 * instance declares it. The names are derived, so two records can name one
 * volume (a keep-data delete and a reinstall under the same name, a restored
 * record); removing it then destroys the other bot's data.
 */
export function sharedVolumeReason(volume: string, botId: string, opts: { exceptSet?: string } = {}): string | null {
  const registry = loadRegistry();
  if (brokenRegistryLoads.has(registry)) return `the manager can't confirm no other bot uses it (the instance registry cannot be read)`;
  const kept = keptVolumeReason(volume, { botId, exceptSet: opts.exceptSet });
  if (kept) return kept;
  const others = Object.entries(registry.instances).filter(([id, other]) => id !== botId && other.id !== botId);
  for (const [id, other] of others) {
    if (other.fleetDb?.volume === volume || other.fleetDbReplica?.volume === volume || (other.projectVolumes ?? []).includes(volume)) {
      return `instance ${other.displayName || id} (${id}) uses it`;
    }
  }
  for (const [id, other] of others) {
    const declared = composeVolumeNames(id, other.sanitizedName);
    if (declared === null) return `the manager can't confirm no other bot uses it (the compose of instance ${id} cannot be read)`;
    if (declared.includes(volume)) return `instance ${other.displayName || id} (${id}) declares it in its compose`;
  }
  return null;
}

function recordProjectVolumes(instance: InstanceConfig, declared: string[] | null): void {
  if (declared === null) instance.projectVolumesUnverified = true;
  else instance.projectVolumes = [...new Set([...(instance.projectVolumes ?? []), ...declared])];
}

/**
 * R10, R24, R37, R46, R48: a copy's own row taken off the main's list as its login, and DEL-LOGIN for each database
 * that holds this machine's login. The notes are for the operator; nothing here is a local remnant.
 */
async function joinedLoginNotes(instance: InstanceConfig): Promise<string[]> {
  const notes: string[] = [];
  const replica = instance.fleetDbReplica;
  if (replica?.publicHost) {
    const fleetJoin = await import('../instance/fleetJoin');
    const code = fleetJoin.currentMainCode(instance);
    let reason: string | null;
    if (!code) reason = 'the stored join code no longer decodes';
    else if (!fleetJoin.copyLoginOf(instance, code)) reason = 'no login to the main was stored for it';
    else {
      try {
        const cert = await fleetJoin.mainCertificate(code);
        reason = cert.ok ? await fleetJoin.deleteAddress(instance, code, cert.pem) : cert.reason;
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err);
      }
    }
    if (reason) notes.push(`This machine's address could not be taken off the main's list (${reason}).`);
  }
  const holders: Array<{ host: string; port: number }> = [];
  if (replica?.primaryHost && replica.primaryPort) holders.push({ host: replica.primaryHost, port: replica.primaryPort });
  else if (instance.fleetJoin) holders.push({ host: instance.fleetJoin.host, port: instance.fleetJoin.port });
  if (instance.fleetJoin?.readFrom) holders.push({ host: instance.fleetJoin.readFrom.host, port: instance.fleetJoin.readFrom.port });
  const db = instance.fleetDb;
  for (const r of [db?.formerMain, db?.replacedBy, db?.mainConflict, db?.handover?.mode === 'stream' ? db.handover : undefined]) {
    if (r?.host && r.port) holders.push({ host: r.host, port: r.port });
  }
  const login = copyLogin(instance.id);
  const named = new Set<string>();
  for (const { host, port } of holders) {
    if (named.has(`${host}:${port}`)) continue;
    named.add(`${host}:${port}`);
    notes.push(`This machine's login ${login} stays on the database at ${host}:${port} until that database's operator removes it on its Database screen, which also drops its slot and any row left.`);
  }
  return notes;
}

async function deleteBotImpl(botId: string, keepData: boolean, keepEnv: boolean, confirmFleetData: boolean, confirmPromoted: boolean, notes: string[]): Promise<boolean> {
  const instance = getBot(botId);
  if (!instance) return false;
  const refusal = await (await import('../instance/fleetReplica')).instanceRemovalRefusal(instance, keepData, confirmFleetData, confirmPromoted);
  if (refusal) throw new Error(refusal.error);

  const deploymentMode = await getDeploymentMode();
  const appName = resolveAppName(botId);
  const botDir = getBotDir(botId);
  // Resolved and stored before step 1, which can remove the compose file, so a
  // retry after a partial Remove still knows every volume this instance made.
  let ownVolumes: string[] = [];
  let volumesVerified = true;
  if (!keepData) {
    const registry = loadRegistry();
    const record = recordToUpdate(registry, botId, false);
    if (record) {
      recordProjectVolumes(record, ownProjectVolumes(botId, appName));
      saveRegistry(registry);
      const claimed = (v: string): boolean => Object.values(registry.instances).some(other =>
        other.id !== botId && ((other.projectVolumes ?? []).includes(v) || v.startsWith(`${other.sanitizedName}_`)));
      ownVolumes = (record.projectVolumes ?? []).filter(v => {
        if (!claimed(v)) return true;
        console.log(`[ContainerManager] Left volume ${v}: another instance uses it`);
        return false;
      });
      volumesVerified = !record.projectVolumesUnverified;
    }
  }

  try {
    writeLane(botId, newLane('delete', instance.status === 'running', null, keepData));
  } catch (err) {
    throw new Error(laneRecordRefusal('delete', err).error);
  }

  // Transient status: the reconciler only touches terminal states, so the bot
  // can't be flipped back to running/stopped while containers go down.
  updateBotStatus(botId, 'stopping');

  // Track per-step failures so the function reports an honest result. We
  // still attempt every cleanup step (a stuck container shouldn't prevent
  // image removal etc.) but the aggregate failure list propagates upstream
  // - silently returning true while orphaned containers/images linger is
  // exactly the false-positive pattern we're banning project-wide.
  const failures: string[] = [];

  // 1. Uninstall containers
  try {
    if (deploymentMode === 'casaos') {
      const cleanup = await performManualCleanup(appName, !keepData);
      failures.push(...cleanup.failures);
    } else {
      const composePath = path.join(botDir, 'docker-compose.yml');
      const cleanup = await performDockerCleanup(appName, composePath);
      failures.push(...cleanup.failures);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    failures.push(`uninstall step: ${msg}`);
  }

  // 2. Remove every image the manager built for the bot
  try {
    const images = await builtImageNames(instance);
    if (!images) failures.push('images: docker did not list the images built for this bot');
    for (const image of images ?? []) {
      console.log(`[ContainerManager] Removing image ${image}...`);
      let refused = '';
      if (!await dockerClient.removeImage(image, reason => { refused = reason; })) failures.push(`image ${image}: ${refused || 'docker rmi reported failure'}`);
    }
  } catch (error) {
    failures.push(`images: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 3. Remove named volumes
  if (!keepData) {
    if (!volumesVerified) {
      failures.push(`volumes for ${botId}: a compose file of this instance was unreadable, so its volume list could not be confirmed complete`);
    }
    for (const volumeName of ownVolumes) {
      if (dockerClient.volumeState(volumeName) === 'absent') continue;
      console.log(`[ContainerManager] Removing volume ${volumeName}...`);
      if (!dockerClient.removeVolume(volumeName)) failures.push(`volume ${volumeName}: docker volume rm reported failure`);
    }
    try {
      const others = dockerClient.listProjectVolumes(appName).filter(v => !ownVolumes.includes(v));
      if (others.length) console.log(`[ContainerManager] Left volumes ${others.join(', ')}: they carry the ${appName}_ prefix but are not among this instance's known volumes`);
    } catch { /* informational only */ }
  }

  // 3a. The managed fleet database volume is custom-named too (never project-
  // prefixed, so step 3 misses it - live-proven leak 2026-09-01); the sidecar
  // container is compose-managed and went down with the project in step 1.
  if (instance.fleetDb) {
    await rmContainerTolerant(instance.fleetDb.containerName, failures);
    if (!keepData) {
      const shared = sharedVolumeReason(instance.fleetDb.volume, botId);
      if (shared) failures.push(`database volume ${instance.fleetDb.volume} kept: ${shared}`);
      else if (!dockerClient.removeVolume(instance.fleetDb.volume)) failures.push(`database volume ${instance.fleetDb.volume}: docker volume rm reported failure`);
    }
  }

  // O43: a kept volume would bring the open migration's pg_hba lines to a reinstall.
  if (keepData && instance.fleetDb && instance.migrate?.hbaFence) {
    const lift = await (await import('../instance/fleetBackup')).liftMigrateFence(instance.fleetDb, instance.migrate.hbaFence);
    if (lift.result === 'locked' || lift.result === 'unknown') {
      await stampFailureFromDocker(botId, instance.status);
      throw new Error(deleteFenceKept(instance.fleetDb.volume, lift.result === 'locked'
        ? `docker could not change the file in the volume (${lift.detail || 'no reason given'})`
        : 'docker did not answer whether the volume exists'));
    }
  }

  // 3b. Standby replica leftovers: its volume is custom-named (never project-
  // prefixed, so step 3 misses it) and a leftover would block any same-name
  // reinstall from provisioning. Deleting the standby also orphans the
  // PRIMARY's replication slot, which retains WAL over there - warn loudly.
  notes.push(...await joinedLoginNotes(instance));
  if (instance.fleetDbReplica) {
    await rmContainerTolerant(instance.fleetDbReplica.containerName, failures);
    if (!keepData) {
      const shared = sharedVolumeReason(instance.fleetDbReplica.volume, botId);
      if (shared) failures.push(`replica volume ${instance.fleetDbReplica.volume} kept: ${shared}`);
      else if (!dockerClient.removeVolume(instance.fleetDbReplica.volume)) failures.push(`replica volume ${instance.fleetDbReplica.volume}: docker volume rm reported failure`);
    }
    console.warn(`[ContainerManager] Instance ${botId} hosted a database standby: the PRIMARY at ${instance.fleetDbReplica.primaryHost}:${instance.fleetDbReplica.primaryPort} keeps replication slot ${instance.fleetDbReplica.slot}, which retains WAL until it is dropped there (its Database screen lists the slot with a Drop action once nothing streams on it). Its login ${copyLogin(instance.id)} stays on the main until the main's operator removes it there.`);
  }

  // The volumes Remove replica left are custom-named as well; one that is kept data or another bot's stays.
  const leftVolumes: string[] = [];
  if (!keepData) {
    for (const { volume, held } of replicaVolumesLeft(instance)) {
      if (volume === instance.fleetDbReplica?.volume || volume === instance.fleetDb?.volume) continue;
      const state = dockerClient.volumeState(volume);
      if (state === 'absent') continue;
      const shared = sharedVolumeReason(volume, botId);
      // A real owner's volume stays theirs; an unconfirmed one keeps the instance and its record for a retry.
      if (shared && !shared.startsWith("the manager can't confirm")) {
        notes.push(`The replica volume ${volume} that Remove replica left was not deleted: ${shared}.`);
        continue;
      }
      leftVolumes.push(volume);
      // The refusal asked from an earlier read; a volume not proven a standby or cleared is never deleted unconfirmed.
      if (held !== 'standby' && held !== 'cleared' && !confirmPromoted) failures.push(`replica volume ${volume} kept: it may hold a promoted copy and this Remove was not confirmed for it; remove again to be asked`);
      else if (shared) failures.push(`replica volume ${volume} kept: ${shared}`);
      else if (state === 'unknown') failures.push(`replica volume ${volume}: docker did not say whether it exists`);
      else if (!dockerClient.removeVolume(volume)) failures.push(`replica volume ${volume}: docker volume rm reported failure`);
    }
  } else {
    for (const { volume } of replicaVolumesLeft(instance)) {
      if (volume === instance.fleetDbReplica?.volume || volume === instance.fleetDb?.volume) continue;
      if (dockerClient.volumeState(volume) === 'exists') notes.push(`The replica volume ${volume} that Remove replica left stays; nothing records it after this delete.`);
    }
  }

  // 3c. Derived-name helpers run UNCONDITIONALLY: a helper can outlive its
  // record (a seed whose --rm was defeated by a daemon crash), and the remnants gate probes these
  // same names unconditionally - a remnant the delete never retries removing
  // would wedge the delete in error forever.
  await rmContainerTolerant(`${instance.sanitizedName}-fleet-replica-seed`, failures);
  await rmContainerTolerant(`${instance.sanitizedName}-fleet-replica-seed-slot`, failures);
  await rmContainerTolerant(`${instance.sanitizedName}-fleet-replica-seed-slot-drop`, failures);
  await rmContainerTolerant(`${instance.sanitizedName}-fleet-replica-seed-probe`, failures);
  await rmContainerTolerant(`${instance.sanitizedName}-fleet-postgres-replica-data-helper`, failures);

  // 4. Remove instance directory
  if (!keepData) {
    removePathTracked(botDir, `bot directory ${botDir}`, failures);
  } else {
    // Keep the data but remove compose (recreated on reinstall), and the env
    // copies too unless they are kept.
    const doomed = [path.join(botDir, 'docker-compose.yml'), addMarkOf(botId), ...(keepEnv ? [] : botEnvCopies(botId))];
    for (const p of doomed) removePathTracked(p, p, failures);
  }

  if (failures.length > 0) {
    // Judge by the goal, not the step results: a retry after a partial delete
    // (or an app someone already removed) hits step errors like "app not
    // found" even though nothing is left to clean, and would otherwise stay
    // stuck in error forever. Only keep the registry entry when something the
    // delete owns actually remains; then the user retains a Delete button to
    // retry against the listed remnants.
    const remnants = await listDeleteRemnants(instance, appName, botDir, keepData, keepEnv, deploymentMode, [...ownVolumes, ...leftVolumes], volumesVerified);
    if (remnants.length > 0) {
      await stampFailureFromDocker(botId, instance.status);
      const summary =
        `Bot ${botId} uninstall incomplete - still present: ${remnants.join(', ')}\n` +
        `Step errors:\n  - ${failures.join('\n  - ')}`;
      console.error(`[ContainerManager] ${summary}`);
      throw new Error(summary);
    }
    console.warn(`[ContainerManager] Uninstall steps reported errors but nothing remains for ${appName}; treating as complete: ${failures.join('; ')}`);
  }

  const removed = keepData
    ? `The containers, image and compose file${keepEnv ? '' : ' and env copies'} were removed (the data and volumes were kept${keepEnv ? ', env values kept' : ''})`
    : 'The containers, image, volumes, bot directory and data were removed';
  try {
    workEnds.removeWorkLogs(botId);
  } catch (err) {
    stampErrorBestEffort(botId);
    console.error(`[ContainerManager] Instance ${botId} uninstalled but its work logs could not be removed: ${errorText(err)}`);
    throw new Error(`${removed}, but the log files of its last works could not be removed: ${errorText(err)}. Delete it again.`);
  }

  // Cleanup succeeded: remove the registry entry LAST. Fresh load - the
  // snapshot from function entry is stale after the status updates above.
  try {
    const registry = loadRegistry();
    delete registry.instances[botId];
    saveRegistry(registry);
  } catch (err) {
    stampErrorBestEffort(botId);
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[ContainerManager] Instance ${botId} uninstalled but its record could not be cleared: ${msg}`);
    throw new Error(`${removed}, but its record could not be cleared: ${msg} Delete it again once the registry can be written.`);
  }
  heldWorks.delete(botId);
  owedWorks.delete(botId);
  logCollectors.remove(botId);
  botReport.forgetReport(botId);
  // Imported here: dbLogin reaches this module through fleetReplication.
  const dbLogin = await import('../instance/dbLogin');
  for (const container of [instance.fleetDb?.containerName, instance.fleetDbReplica?.containerName]) if (container) dbLogin.forgetManagerRole(container);

  console.log(`[ContainerManager] Instance ${botId} uninstalled cleanly (keepData: ${keepData}, keepEnv: ${keepEnv})`);
  return true;
}

// Alias
export const deleteInstance = deleteBot;

// ─── Status Updates ───

function updateBotStatus(botId: string, status: BotStatus, containerIds?: string[] | null, started = false): void {
  // The container that sent the last report is gone or about to be replaced.
  if (status === 'starting' || status === 'stopped' || status === 'error') botReport.forgetReport(botId);
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (instance) {
    instance.status = status;
    if (started) instance.hasBeenStarted = true;
    // A (re)start means the bot is booting again and its web UI is not reachable
    // until it pings back ready (or the grace period elapses); gate Open on that.
    if (status === 'starting') {
      instance.webUiReady = false;
      instance.lastStartAt = Date.now();
      recordProjectVolumes(instance, ownProjectVolumes(botId, resolveAppName(botId)));
    }
    if (containerIds !== undefined) {
      instance.containerIds = containerIds || [];
    }
    instance.updatedAt = new Date().toISOString();
    registry.instances[botId] = instance;
    saveRegistry(registry);
    if (broadcastFn) {
      broadcastFn('bot:status', { id: botId, status, activeOp: isBotBusy(botId) });
    }
    // A bot that does not implement the readiness ping never flips webUiReady;
    // nudge the UI once the grace period elapses so its Open button un-gates.
    if (status === 'starting') {
      setTimeout(() => {
        if (broadcastFn) broadcastFn('bot:updated', withoutRecordSecrets(getBot(botId)));
      }, WEBUI_READY_GRACE_MS).unref();
    }
  }
}

/**
 * A status written after a docker step took effect, before the up of a start,
 * whose bot may be down already, or while a build runs. A refused write never replaces the lane's own
 * answer: the card is told the status and the refusal comes back for the lane
 * to word.
 */
function recordStatusAfterDockerStep(botId: string, status: BotStatus, containerIds?: string[] | null, started = false): string | null {
  try {
    updateBotStatus(botId, status, containerIds, started);
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[ContainerManager] ${botId}: status '${status}' could not be recorded: ${msg}`);
    if (broadcastFn) broadcastFn('bot:status', { id: botId, status, activeOp: isBotBusy(botId) });
    return msg;
  }
}

/**
 * The status a failed lane leaves, read from docker: 'running' while the app
 * container runs, 'error' once it is down, and the status from before the lane
 * when docker does not answer.
 */
async function stampFailureFromDocker(botId: string, statusBefore: BotStatus): Promise<void> {
  const appName = getBot(botId)?.sanitizedName;
  const appId = appName === undefined ? undefined : await runningAppContainerId(botId, appName);
  const kept = statusBefore === 'running' || statusBefore === 'stopped' || statusBefore === 'error' ? statusBefore : 'error';
  const status: BotStatus = typeof appId === 'string' ? 'running' : appId === null ? 'error' : kept;
  const ids = appName !== undefined && typeof appId === 'string' ? (await getContainerIdsForBot(botId, appName).catch(() => null)) ?? undefined : undefined;
  try {
    updateBotStatus(botId, status, ids);
  } catch (err) {
    console.error(`[ContainerManager] ${botId}: status '${status}' could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function stampErrorBestEffort(botId: string): void {
  try {
    updateBotStatus(botId, 'error');
  } catch (err) {
    console.error(`[ContainerManager] ${botId}: status 'error' could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function updateLastBuiltCommit(botId: string, commitHash: string | null): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (instance) {
    instance.lastBuiltCommit = commitHash;
    instance.updatedAt = new Date().toISOString();
    registry.instances[botId] = instance;
    saveRegistry(registry);
  }
}

/** `startUnrecorded`: why the 'starting' status was refused, told when the 'running' one was saved. */
function startedResult(emit: EmitFn, startUnrecorded: string | null, unrecorded: string | null, { notApplied }: StartRun): LaneResult {
  const warnings: string[] = [];
  const retry = notApplied.some(n => !n.includes('press Build') && !n.includes('only in part')) ? '. Apply or Restart to retry' : '';
  const listed = notApplied.length > 0 ? [`The bot is running, but these changes were not applied: ${notApplied.join('; ')}${retry}`] : [];
  warnings.push(...listed);
  if (unrecorded) warnings.push(`The bot is running, but its status could not be recorded: ${unrecorded}`);
  else if (startUnrecorded) warnings.push(`The bot is running, but the time of its start and the volumes of its compose could not be recorded: ${startUnrecorded}`);
  for (const w of warnings) emit(`[Warning] ${w}`, 'warning');
  return warnings.length > 0
    ? { success: true, warning: warnings.join('; '), ...(notApplied.length > 0 ? { notApplied, listed } : {}) }
    : { success: true };
}

/** Why the record of the delivered files is lost, null when it is not. `built`: what the last build recorded; one that lists files wrote that record too. */
function deliveredLost({ state }: configFileManager.DeliveredRecord, built: BuiltFacts | null): string | null {
  if (state === 'damaged') return 'the record of the delivered files does not read';
  return state === 'missing' && built?.files ? 'the record of the delivered files is gone' : null;
}

/** The files whose text is not known, as the record holds them. */
const unknownTexts = (files: string[]): Record<string, null> => Object.fromEntries(files.map(file => [file, null]));

/**
 * Store which override files a delivery wrote, beside the entries of the record before it (`carry`), so a file that
 * was not written again keeps its entry.
 */
function recordDeliveredOverrides(botId: string, report: DeliveryReport, emit: EmitFn, carry: Record<string, string | null>): void {
  try {
    configFileManager.setDeliveredOverrides(botId, { ...carry, ...report.delivered });
  } catch (err) {
    undeliveredRecord(emit, err instanceof Error ? err.message : String(err));
  }
}

function undeliveredRecord(emit: EmitFn, why: string): void {
  emit(`[Config] Warning: could not record which config files were delivered (${why}); a later build keeps them instead of restoring the repo template`, 'warning');
}

/** Adds what a start wrote to the record. */
function addDeliveredOverrides(botId: string, report: DeliveryReport, mode: DeploymentMode, emit: EmitFn): void {
  if (Object.keys(report.delivered).length === 0) return;
  const before = configFileManager.readDeliveredOverrides(botId);
  const lost = deliveredLost(before, deployedBuiltFacts(botId, resolveAppName(botId), mode));
  // A record with this delivery alone would read, and hide that the ones before it are not known.
  if (lost) undeliveredRecord(emit, lost);
  else recordDeliveredOverrides(botId, report, emit, { ...before.record, ...unknownTexts(before.unknown) });
}

// What the last build used stands in the compose file it wrote, so the file and its facts are one write. Compose ignores x- keys.
const BUILT_KEY = 'x-dbm-built';
// Beside the values, so that an install under the same name still knows the chosen secrets of a compose file whose bot is gone.
const SECRETS_KEY = 'x-dbm-secrets';

function writeSecretNames(compose: Record<string, unknown>, chosen: string[]): void {
  if (chosen.length > 0) compose[SECRETS_KEY] = chosen;
  else delete compose[SECRETS_KEY];
}

function readBuiltFacts(compose: any): BuiltFacts | null {
  const isMap = (value: unknown, ok: (item: unknown) => boolean) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(ok);
  const isText = (value: unknown) => typeof value === 'string';
  const entry = compose?.[BUILT_KEY];
  if (!isMap(entry, () => true) || !isText(entry.web) || !isMap(entry.names, name => name === null || isText(name))) return null;
  if ((entry.source !== undefined && !isText(entry.source)) || (entry.files !== undefined && !isMap(entry.files, isText))) return null;
  return entry;
}

/** What the build of the compose file that a start in this mode deploys recorded; null when that does not read. */
function deployedBuiltFacts(botId: string, appName: string, mode: DeploymentMode): BuiltFacts | null {
  try {
    return readBuiltFacts(YAML.parse(fs.readFileSync(startedComposePath(botId, appName, mode), 'utf-8')));
  } catch {
    return null;
  }
}

const webChoice = (instance: InstanceConfig): string => instance.webAuth ?? 'auto';

/** The address and the branch of a bot's source; null for a ready image, and for a source that is not in the list or while the list does not read. */
function sourceOf({ sourceType, sourceId }: InstanceConfig): { url: string; branch: string } | null {
  const source = sourceType !== 'docker-image' && sourceId ? sourceManager.getSource(sourceId) : null;
  return source && { url: source.url, branch: source.branch };
}

/** The fingerprint of a source, the login in its address left out. */
function sourcePrint(source: ReturnType<typeof sourceOf>): string | null {
  return source && envManager.fingerprint(JSON.stringify([sourceManager.normalizeSourceUrl(source.url ?? ''), source.branch]));
}

const settingPrint = (vars: Record<string, string>, name: string): string | null => (Object.prototype.hasOwnProperty.call(vars, name) ? envManager.fingerprint(vars[name]) : null);

const LOGIN_SET = 'set';
/** How a login of the web page counts where a start writes the new value itself: set, or null for blank. */
const loginPrint = (vars: Record<string, string>, name: string): string | null => (vars[name]?.trim() ? LOGIN_SET : null);

/** Whether a setting is another one than the build recorded. */
function nameDiffers(built: string | null, vars: Record<string, string>, name: string): boolean {
  const login = SUBSTITUTION_ONLY_ENV.includes(name) && (built === null || built === LOGIN_SET);
  return built !== (login ? loginPrint : settingPrint)(vars, name);
}

/** The compose of a build with the facts of that build. `names`: the ones whose value it put into the text. `chosen`: the chosen secrets, read with `vars`. */
function withBuiltFacts(content: string, facts: { instance: InstanceConfig; source: string | null; vars: Record<string, string>; chosen: string[]; names: string[]; files: Record<string, string> }): string {
  const { instance, source, vars, files } = facts;
  const managerKeys = managerEnvKeys(instance.sourceUrl);
  // A start writes a changed login into a gateway, but neither blanks one nor publishes a port that waits for a password, so the two are always in the list.
  const names = [...new Set([...facts.names, ...SUBSTITUTION_ONLY_ENV])].filter(name => !managerKeys.has(name));
  const built: BuiltFacts = {
    web: webChoice(instance), ...(source ? { source } : {}),
    names: Object.fromEntries(names.map(name => [name, (facts.names.includes(name) ? settingPrint : loginPrint)(vars, name)])),
    ...(Object.keys(files).length > 0 ? { files } : {}),
  };
  const { [BUILT_KEY]: _replaced, ...rest } = YAML.parseDocument(content).toJSON();
  const compose = { ...rest, [BUILT_KEY]: built };
  writeSecretNames(compose, facts.chosen);
  return YAML.stringify(compose, { lineWidth: 0 });
}

/** The stores of a bot, as they are or as a save would leave them. `lost`, `unreadable`: the settings and the paths of the files whose stored value no longer decrypts. `chosen`: the settings that a person chose as secrets. */
export interface BotStores {
  instance: InstanceConfig;
  vars: Record<string, string>;
  lost: string[];
  chosen: string[];
  envRead: boolean;
  files: configFileManager.BotConfigFile[];
  unreadable: string[];
  filesRead: boolean;
  hasFilesStore: boolean;
}

export function storesOf(botId: string): BotStores | null {
  const instance = getBot(botId);
  if (!instance) return null;
  const { files, undecryptable, corrupt } = configFileManager.getConfigFilesWithStatus(botId);
  const env = envManager.getEnvVarsWithStatus(botId);
  return { instance, vars: env.vars, lost: env.undecryptable, chosen: env.chosen, envRead: !env.corrupt, files, unreadable: undecryptable, filesRead: !corrupt, hasFilesStore: configFileManager.hasConfigStore(botId) };
}

/** The deployed compose file, on CasaOS the platform's, when it can be compared with what a build would write; `fault` says why it cannot. */
function comparedCompose({ id: botId, sanitizedName }: InstanceConfig, mode: DeploymentMode): { content: string; compose: any } | { fault: string } {
  const composePath = mode === 'casaos' ? casaosComposePath(sanitizedName) : path.join(getBotDir(botId), 'docker-compose.yml');
  let content: string;
  try {
    content = fs.readFileSync(composePath, 'utf-8');
  } catch (err: any) {
    return { fault: err?.code === 'ENOENT' ? 'the deployed compose file is gone' : 'the deployed compose file cannot be read' };
  }
  let compose: any;
  try {
    compose = YAML.parse(content);
  } catch {
    return { fault: 'the deployed compose file does not parse' };
  }
  const services = compose?.services;
  if (!services || typeof services !== 'object' || Array.isArray(services) || Object.keys(services).length === 0) return { fault: 'the deployed compose file has no services' };
  if (mode === 'casaos' && casaosBuildReason(botId, composePath) !== null) return { fault: 'the deployed compose file is not of this bot' };
  return { content, compose };
}

const ENV_UNREAD = 'the env store does not read';
const FILES_STORE_UNREAD = 'the store of the settings files does not read';
const lostText = (names: string[]): string => `the stored value of ${names.join(', ')} no longer decrypts`;

/** The deployed compose file of a bot beside what a build of these stores would write. Docker is not asked. */
export function buildFactsOf(stores: BotStores, mode: DeploymentMode): BuildFacts | NotCompared {
  const { instance, vars, files } = stores;
  const unread: string[] = [];
  const cannot = (what: string, why: string | null | false) => { if (why) unread.push(`can't confirm ${what}: ${why}`); };
  cannot('that every setting is saved whole', apartIn(stores).unread);
  const file = comparedCompose(instance, mode);
  if ('fault' in file) {
    cannot('that every saved change is in use', file.fault);
    return { notCompared: true, unread };
  }
  const { content, compose } = file;
  const name = instance.displayName;
  const built = readBuiltFacts(compose);
  const casaos = mode === 'casaos';
  const caps = instance.sourceType === 'docker-image' ? null : findAppCapabilities(instance.sourceUrl);
  const env = deployedEnv(instance, vars, stores.chosen);
  const stored = { ...env, ...vars };
  const database = caps?.companionDb;
  const container = fleetDbContainer(instance);
  const folder = casaos ? casaosBotDir(instance.sanitizedName) : hostBotDirFor(instance.id);
  const on = files.filter(f => f.enabled !== false).map(f => f.path);

  // Why the values of these settings cannot be told; a plain one is read from the record, whatever the env store does.
  const unknown = (keys: string[]): string | null => {
    const lost = keys.filter(key => stores.lost.includes(key));
    return lost.length > 0 ? lostText(lost) : !stores.envRead && keys.some(key => !(key in env)) ? ENV_UNREAD : null;
  };
  const source = sourcePrint(sourceOf(instance));
  if (built && !source && instance.sourceType !== 'docker-image') cannot(`that ${name} runs the code of its source`, sourceManager.sourceRegistryFault() ? 'the list of sources does not read' : "the source is not in the manager's list");

  const deployedSite = caps?.devSite ? devSiteHost(compose) : null;
  const siteUnread = caps?.devSite && !casaos ? siteUnknown(caps.devSite, instance, env, unknown) : null;
  cannot(`whether ${name} should have a dev site`, siteUnread);

  const deployedPlace = !!database && Object.values<any>(compose.services).some(svc => svc?.container_name === container);
  const placeUnread = database ? unknown([database.env.url, ...(database.env.mode ? [database.env.mode.key] : [])]) : null;
  cannot(`that ${name} keeps its data where its settings say`, placeUnread);

  const names = built ? Object.keys(built.names) : [];
  const unreadNames = names.filter(key => unknown([key]));
  if (unreadNames.length > 0) cannot(`that the compose file has the saved value of ${unreadNames.join(', ')}`, unknown(unreadNames));

  const mounts = mountsLeft(stores);
  cannot('that the config file mounts are those of the last build', mounts.unread);

  const delivered = configFileManager.readDeliveredOverrides(instance.id);
  const deliveredFault = deliveredLost(delivered, built);
  const texts = built?.files && stores.filesRead && !deliveredFault
    ? leftDeliveredTexts(content, built.files, on, delivered, folder, casaos ? folder : getBotDir(instance.id)) : { left: [], unread: [], unknown: [] };
  if (built?.files) {
    cannot("that the settings files which are off have the repository's own text", !stores.filesRead ? FILES_STORE_UNREAD
      : deliveredFault ?? (texts.unread.length > 0 && `the text of ${texts.unread.join(', ')} on the host does not read`));
  }
  for (const p of texts.unknown) cannot(`that ${p} holds the repository's own text`, 'the record of the delivered files was lost. Turn the file on and save, turn it off again, then Build');

  return {
    built, unread,
    site: { deployed: deployedSite, wanted: siteUnread ? deployedSite : caps?.devSite && !casaos ? devSiteRoute(caps.devSite, instance, env)?.host ?? null : null },
    mounts: mounts.left,
    web: webChoice(instance),
    source,
    place: placeUnread ? { deployed: deployedPlace, wanted: deployedPlace, joinCode: false } : {
      deployed: deployedPlace,
      wanted: !!database && managedBackend(instance, stored, instance.migrate?.companion === true) !== null,
      joinCode: !!database && isJoinCode(stored[database.env.url]),
    },
    names: names.filter(key => !unreadNames.includes(key) && nameDiffers(built!.names[key], env, key)),
    files: texts.left,
  };
}

/** Why it cannot be told whether the bot should have a dev site; null when it can. `unknown`: as in buildFactsOf. */
function siteUnknown(spec: DevSiteSpec, instance: InstanceConfig, env: Record<string, string>, unknown: (keys: string[]) => string | null): string | null {
  if (instance.devSiteChoice || !process.env.BOT_DOMAIN_BASE) return null;
  const unread = spec.needs.filter(n => unknown([n.key]));
  if (devSiteMissing({ ...spec, needs: spec.needs.filter(n => !unread.includes(n)) }, env).length > 0) return null;
  if (unread.length > 0) return unknown(unread.map(n => n.key));
  return (instance.updateToken ?? '').trim() ? null : 'the manager holds no readable update token of this bot';
}

/** Why what is stored needs a build before the bot can use it; empty when a start uses it all. Docker is not asked. */
export async function buildReasonsOf(botId: string): Promise<BuildReason[]> {
  const mode = await getDeploymentMode();
  const stores = storesOf(botId);
  if (!stores) return registryFault() ? ['unbuilt'] : [];
  return buildReasons(buildFactsOf(stores, mode));
}

/** Whether a start in this mode has a compose file to deploy; without one it builds first. */
function startDeploys({ id: botId, sanitizedName: appName }: InstanceConfig, mode: DeploymentMode): boolean {
  try {
    return startBuildReason(botId, appName, mode) === null;
  } catch {
    // A file that cannot be read is there.
    return true;
  }
}

/** Whether a start alone brings into use what is stored: there is a compose file to deploy, and nothing needs a build. Docker is not asked. */
export function startIsEnough(stores: BotStores, mode: DeploymentMode): boolean {
  return startDeploys(stores.instance, mode) && buildReasons(buildFactsOf(stores, mode)).length === 0;
}

/** What docker says of a bot before a save: the running container of its app, and whether an image that the manager built for the deployed compose file is gone. */
export interface DockerFacts { app: string | null; imageGone: boolean }

/** 'silent' when docker did not say whether the app runs. */
export async function dockerFactsOf(instance: InstanceConfig): Promise<DockerFacts | 'silent'> {
  const { id: botId, sanitizedName: appName } = instance;
  const app = await runningAppContainerId(botId, appName);
  if (app === undefined) return 'silent';
  const mode = await getDeploymentMode();
  return { app, imageGone: startDeploys(instance, mode) && await builtImageMissing(instance, startedComposePath(botId, appName, mode)) };
}

/** What a save is judged by, beside the stores as they are. Nothing is asked of docker. */
export function needFactsOf(stores: BotStores, { app, imageGone }: DockerFacts, mode: DeploymentMode): NeedFacts {
  const { instance } = stores;
  const { id: botId, sanitizedName: appName } = instance;
  const deployed = startDeploys(instance, mode);
  const facts = buildFactsOf(stores, mode);
  const held = heldEnvKeys(instance);
  return {
    name: instance.displayName, state: instance.maintenance?.state ?? 'running', held: instance.maintenance?.held, app, deployed, imageGone: deployed && imageGone,
    appBuilt: appIsBuilt(instance, startedComposePath(botId, appName, mode)),
    versionRecorded: instance.sourceType === 'docker-image' || (!('notCompared' in facts) && !!facts.built) || !!instance.lastBuiltCommit,
    marked: isMarked(instance), apart: apartIn(stores).apart.some(key => !held.includes(key)),
    earlier: { reasons: buildReasons(facts), files: filesWait(instance, app), siteGoes: siteGoes(facts) },
  };
}

/** A build refuses to finish when a bind or config file it authored was not delivered. */
function refuseUndelivered(report: DeliveryReport): void {
  if (report.failed.length === 0) return;
  throw new Error(`${report.failed.length} file(s) not delivered: ${report.failed.join(', ')}. The build stopped there; fix the cause shown in the log above and build again`);
}

function setPendingApply(botId: string, pending: boolean): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (!instance) return;
  if (!pending) unmarked.delete(botId);
  if ((instance.pendingApply === true) === pending) return;
  if (pending) instance.pendingApply = true;
  else delete instance.pendingApply;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
  unmarked.delete(botId);
}

/**
 * A change to the deployed project made while it runs (a standby attached,
 * whose endpoint the app only learns from a recreated container) is applied
 * the same way a build is: Start on the running instance, or Restart.
 */
export async function markPendingApplyIfRunning(botId: string): Promise<void> {
  const appId = await runningAppContainerId(botId, resolveAppName(botId));
  // An unanswered probe marks too: the apply itself refuses on one, and a
  // mark on an instance that turns out stopped clears at its next start.
  if (appId !== null) setPendingApply(botId, true);
}

/**
 * Whether the settings files that are on have texts which this container of the app did not start with; true for a stale
 * record whatever the texts are. False when no app runs (null), and for files that cannot be delivered, which the start names.
 * `print`: the fingerprint of the files, null for none or for ones that cannot be delivered.
 */
export function filesWait(instance: InstanceConfig, container: string | null, print = configFileManager.filesFingerprint(instance.id)): boolean {
  if (container === null) return false;
  if (instance.filesInUse?.stale) return true;
  return print !== null && (instance.filesInUse?.container !== container || instance.filesInUse.print !== print);
}

/** What a save of a settings file left: the running app does not have the text, docker did not say whether the app runs, why the mark could not be saved. */
export interface FilesMark { waits: boolean; unanswered?: true; unsaved?: string }

/** After a save of the settings files: marks the bot when its running app does not have their texts. `changed`: the save changed one; without that only a stale record can wait. */
export async function markFilesWaiting(botId: string, changed: boolean): Promise<FilesMark> {
  if (!changed && !getBot(botId)?.filesInUse?.stale) return { waits: false };
  const container = await runningAppContainerId(botId, resolveAppName(botId));
  // An unanswered probe marks too, as in markPendingApplyIfRunning.
  const unanswered = container === undefined ? { unanswered: true as const } : {};
  try {
    const instance = getBot(botId);
    if (!instance || !(container === undefined ? instance.filesInUse?.stale || configFileManager.filesFingerprint(botId) !== null : filesWait(instance, container))) return { waits: false };
    setPendingApply(botId, true);
    return { waits: true, ...unanswered };
  } catch (err) {
    return { waits: false, ...unanswered, unsaved: errorText(err) };
  }
}

/** The settings files a start wrote: the fingerprint of the list it read, null for none, and whether each reached the place the container reads it from. */
interface Delivery { print: string | null; all: boolean }

/** What a start did on its way, also when it fails after that. `files`: absent until the settings files are written. `mode`: the deployment mode, once the start has looked for what only a build brings in; `left`: what it found then. */
interface StartRun { notApplied: string[]; files?: Delivery; mode?: DeploymentMode; left?: LeftEntry[] }

/** One entry of what a start leaves out. `names`: the settings or files it lists, none for a reason that has no list. */
interface LeftEntry { reason: BuildReason | 'saved' | 'removed'; names: string[]; tell: (names: string[]) => string }

/**
 * Docker's word at the end of a start on the app's container. 'another': not the one from before, or none ran before.
 * 'same', 'same-in-use': the one from before; the record says that it started with the texts of this start only for the
 * second, which a stale record never does. 'none': no app runs. 'silent': no answer, now or before the start. 'unasked':
 * no settings file is on, and the bot has no record of one.
 */
export type AppSeen = 'another' | 'same' | 'same-in-use' | 'none' | 'silent' | 'unasked';

/** Whether the end of a start looks for the app: not for a bot without a record of settings files that has none on. */
function looksForApp(record: FilesInUse | undefined, files: Delivery, stored: string | null): boolean {
  return record !== undefined || files.print !== null || !files.all || stored !== null;
}

/** `delivered`, `all`: as Delivery has them. `stored`: the fingerprint of the files stored now. `left`: the start left something else out. `marked`: a mark stands; a build for a start leaves it, so this holds for one from before the order. */
export interface StartEnd { app: AppSeen; delivered: string | null; stored: string | null; all: boolean; left: boolean; marked: boolean }

/** Whether "Not applied" stands after a start. `waits`: a text waits, or may, that the start did not name as left out. `unseen`: the start warns with FILES_UNSEEN. */
export function endOfStart({ app, delivered, stored, all, left, marked }: StartEnd): { mark: boolean; waits: boolean; unseen: boolean } {
  const waits = app !== 'none' && (app === 'same' || stored !== delivered);
  const stays = marked && (app === 'none' || app === 'silent');
  return { mark: stays || waits || left || !all, waits, unseen: app === 'silent' };
}

/** Saves the end of a start in one write: the mark, and after a start that succeeded, delivered every file and saw another container, the record: valid with the files it started with, absent when none is on. `failed`, `unconfirmed`: such a start clears no mark, and sets none for that. */
function saveStartEnd(botId: string, files: Delivery, app: AppSeen, container: string | null | undefined, left: boolean, { failed = false, unconfirmed = false }: { failed?: boolean; unconfirmed?: boolean } = {}): ReturnType<typeof endOfStart> & { refused?: { err: unknown } } {
  const endWith = (marked: boolean) => endOfStart({ app, delivered: files.print, stored: configFileManager.filesFingerprint(botId), all: files.all, left: left || ((failed || unconfirmed) && marked), marked });
  let end = endWith(false);
  try {
    const registry = loadRegistry();
    const instance = recordToUpdate(registry, botId, false);
    if (!instance) return end;
    end = endWith(isMarked(instance));
    if (!end.mark) unmarked.delete(botId);
    const seen = !failed && app === 'another' && files.all && container ? container : null;
    const recorded = seen !== null && (files.print !== null || instance.filesInUse !== undefined);
    if (!recorded && end.mark === (instance.pendingApply === true)) return end;
    if (seen !== null && files.print !== null) instance.filesInUse = { container: seen, print: files.print };
    else if (recorded) delete instance.filesInUse;
    if (end.mark) instance.pendingApply = true;
    else delete instance.pendingApply;
    instance.updatedAt = new Date().toISOString();
    saveRegistry(registry);
    unmarked.delete(botId);
    return end;
  } catch (err) {
    return { ...end, refused: { err } };
  }
}

/**
 * Called before the settings files of a start or a build are written to the host: makes the record stale unless `stands`
 * keeps it. While a valid one stands the host holds its texts, since docker can start that container again by itself. Why
 * it could not be saved, or null.
 */
function staleFilesInUse(botId: string, stands: (record: FilesInUse | undefined) => boolean): string | null {
  try {
    const registry = loadRegistry();
    const instance = recordToUpdate(registry, botId, false);
    if (!instance || instance.filesInUse?.stale || stands(instance.filesInUse)) return null;
    instance.filesInUse = { stale: true, ...(instance.filesInUse ? { container: instance.filesInUse.container } : {}) };
    instance.updatedAt = new Date().toISOString();
    saveRegistry(registry);
    return null;
  } catch (err) {
    return errorText(err);
  }
}

/** The same for a build, which ends when the record cannot be saved. The texts do not count: it can put the repository's template over a delivered file before it writes the stored text back. `writes`: it writes a settings file, or the template over one. */
function staleFilesInUseForBuild(instance: InstanceConfig, writes: boolean): void {
  const refused = writes || instance.filesInUse ? staleFilesInUse(instance.id, () => false) : null;
  if (refused) throw new Error(`The settings files were not written, because the manager could not record that they change: ${refused}`);
}

/** Bot -> manager readiness ping: the bot's web UI is serving. Gates the Open button. */
export function setWebUiReady(botId: string, ready: boolean): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (instance && instance.webUiReady !== ready) {
    instance.webUiReady = ready;
    instance.updatedAt = new Date().toISOString();
    registry.instances[botId] = instance;
    saveRegistry(registry);
  }
}

// Base domain for per-bot subdomains in remote mode (e.g. the sslip.io IP host or
// your registrable domain). When set, a web bot is routed through the bundled Caddy
// at <sanitizedName>.<base> over TLS, in addition to its localhost host-port.
const BOT_DOMAIN_BASE = process.env.BOT_DOMAIN_BASE || '';

function updateInstanceWebAccess(botId: string, hostPort?: number, webContainerPort?: number, publicUrl?: string, webUiPath?: string): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (instance) {
    instance.hostPort = hostPort;
    instance.webContainerPort = webContainerPort;
    instance.publicUrl = publicUrl;
    instance.webUiPath = webUiPath;
    instance.updatedAt = new Date().toISOString();
    registry.instances[botId] = instance;
    saveRegistry(registry);
  }
}

/**
 * Docker mode: publish the bot's web UI on a host port (no Caddy gateway) and
 * persist it on the instance. A bot keeps its port across rebuilds. Headless bots
 * (no detectable web port) get no host port. Returns the updated compose content;
 * a refused save goes into `unrecorded`.
 */
export function applyDockerHostPort(composeContent: string, instance: InstanceConfig, unrecorded: Unsaved[] = []): string {
  const info = getMainServiceWebPort(composeContent);
  let content = composeContent;
  let webUiPath: string | undefined;
  let publicUrl: string | undefined;
  let hostPort: number | undefined;

  // A running bot publishes its own port; that must not block reusing it on
  // rebuild. Boundary-exact on purpose (no labels reach this sync listing):
  // bare startsWith would claim a sibling whose name this one prefixes.
  const isOwnContainer = (name: string) =>
    name === instance.sanitizedName
    || name === `${instance.sanitizedName}app`
    || name.startsWith(`${instance.sanitizedName}-`)
    || name === `bot-${instance.id}`
    || name.includes(`-${instance.id}-`);
  const portsClaimedByOthers = () => {
    const used = new Set<number>();
    for (const b of getAllBots()) {
      if (b.id === instance.id) continue;
      if (typeof b.hostPort === 'number') used.add(b.hostPort);
    }
    return used;
  };
  const portsBoundOnHost = () => {
    const hostBound = new Set<number>();
    for (const [port, names] of dockerClient.listPublishedHostPorts()) {
      if (!names.every(isOwnContainer)) hostBound.add(port);
    }
    return hostBound;
  };

  if (info) {
    // Web entry path the bot declares (x-casaos.index, hash already substituted).
    webUiPath = getWebUiIndexPath(content) || undefined;

    // Remote mode: a public base (its own sub-level, e.g. dbot.<domain>) is
    // configured -> route the bot through the bundled Caddy at <name>.<base> with
    // automatic TLS (in addition to a localhost port). The base is a dedicated
    // sub-level so per-bot names live under *.<base> and never touch the apex
    // domain, its other subdomains, or the manager/auth hosts.
    if (BOT_DOMAIN_BASE) {
      const host = `${instance.sanitizedName}.${BOT_DOMAIN_BASE}`;
      // Auth in front of the public vhost: explicit instance setting wins; in auto
      // mode a self-authenticating main service is left to protect itself, everything
      // else goes behind our managed gate (Authelia MFA on this stack).
      const forwardAuth = domainRouteForwardAuth(content, instance.webAuth);
      content = attachBotToProxy(content, host, info.containerPort, { forwardAuth });
      publicUrl = `https://${host}`;
    }

    // Localhost host-port (tunnel fallback + the Open link when not proxied).
    if (info.existingHostPort !== null) {
      hostPort = info.existingHostPort;   // compose already publishes it; keep that mapping
    } else {
      const allocated = allocateHostPort({
        botId: instance.id,
        reuse: instance.hostPort,
        used: portsClaimedByOthers(),
        hostBound: portsBoundOnHost(),
      });
      if (allocated !== null && gatewayOnDefaultPassword(content, !!mergedEnvVars(instance)['WEBUI_PASSWORD'])) {
        console.warn(`[Docker] ${instance.sanitizedName}: web UI not published on ${botPortBind()}: its gateway would use the default password; set WEBUI_PASSWORD or APP_DEFAULT_PASSWORD, then rebuild the bot`);
      } else if (allocated !== null) {
        hostPort = allocated;
        content = publishHostPort(content, allocated, info.containerPort);
      }
    }
  }

  saveBesideBuild(unrecorded, 'the web address', () => updateInstanceWebAccess(instance.id, hostPort, info ? info.containerPort : undefined, publicUrl, webUiPath));
  return content;
}

/** The dev site of a build's compose: its route and its address together, or neither. A compose of an app without such a site is returned as it is. */
function withDevSite(composeContent: string, instance: InstanceConfig, isCasaOS: boolean): string {
  const spec = findAppCapabilities(instance.sourceUrl)?.devSite;
  if (!spec) return composeContent;
  const compose = YAML.parseDocument(composeContent).toJSON();
  writeDevSite(compose, spec.urlKey, isCasaOS ? null : devSiteRoute(spec, instance, mergedEnvVars(instance)));
  return YAML.stringify(compose, { lineWidth: 0 });
}

/** The address of the dev site in the deployed compose file; null without one, undefined when the file does not read. */
export function deployedSite(botId: string): string | null | undefined {
  const composePath = resolveComposePath(botId, resolveAppName(botId));
  if (!fs.existsSync(composePath)) return null;
  const split = deployedServiceSplit(botId, composePath);
  if (!split?.compose) return undefined;
  const host = devSiteHost(split.compose);
  return host && `https://${host}`;
}

/** Keeps the record's dev site address the one the deployed compose holds; a record that has it already is not read again. */
function recordDevSite(known: InstanceConfig, compose: Record<string, unknown>): void {
  const host = devSiteHost(compose);
  const url = host ? `https://${host}` : undefined;
  if (known.devSiteUrl === url) return;
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, known.id, false);
  if (!instance || instance.devSiteUrl === url) return;
  instance.devSiteUrl = url;
  instance.updatedAt = new Date().toISOString();
  saveRegistry(registry);
}

/** The dev site for the bot list: its address, or what keeps it off; undefined for an app that declares none. */
export function devSiteView(instance: InstanceConfig, mode: DeploymentMode | null): DevSiteView | undefined {
  const spec = findAppCapabilities(instance.sourceUrl)?.devSite;
  if (!spec) return undefined;
  const place = mode && devSitePlace(mode);
  if (place !== 'served') return { place, missing: [] };
  const next = `https://${devSiteHostName(instance.sanitizedName)}`;
  const view: DevSiteView = { place, next, returnAddress: `${next}${spec.returnPath}`, missing: [], ...(instance.devSiteUrl ? { url: instance.devSiteUrl } : {}) };
  const { vars, undecryptable, corrupt, chosen } = envManager.getEnvVarsWithStatus(instance.id);
  if (corrupt) return { ...view, unread: "the bot's env store could not be read" };
  const lost = spec.needs.filter(n => undecryptable.includes(n.key)).map(n => n.name);
  if (lost.length > 0) return { ...view, unread: `the stored value of ${lost.join(' and ')} no longer decrypts` };
  if (!(instance.updateToken ?? '').trim()) return { ...view, unread: 'the manager holds no readable update token of this bot, which the site needs' };
  return { ...view, missing: devSiteMissing(spec, deployedEnv(instance, vars, chosen)) };
}

/**
 * Write a .env next to the bot's compose so `${VAR}` interpolation and `env_file:`
 * services resolve in docker mode. Mirrors writeComposeEnvFile, but under the
 * manager data dir rather than /DATA. Returns why the write failed, or null.
 */
export function writeDockerEnvFile(botDir: string, env: Record<string, string>): string | null {
  try {
    const lines = Object.entries(env)
      .filter(([k]) => k)
      .map(([k, v]) => `${k}=${formatDotenvValue(v)}`);
    writePrivateFile(path.join(botDir, '.env'), lines.join('\n') + '\n');
    return null;
  } catch (err) {
    console.warn(`[ContainerManager] Failed to write .env file: ${err}`);
    return err instanceof Error ? err.message : String(err);
  }
}

/** A save that no build fails on: a refusal goes into the build's answer. */
function saveBesideBuild(unrecorded: Unsaved[], what: string, save: () => void): void {
  try {
    save();
  } catch (err) {
    unrecorded.push(unsavedBy(what, err));
  }
}

function updateInstanceDetection(botId: string, detection: DetectionResult): void {
  const registry = loadRegistry();
  const instance = recordToUpdate(registry, botId, false);
  if (instance) {
    instance.botType = detection.type;
    instance.hasDatabase = detection.hasDatabase;
    instance.databases = detection.databases;
    instance.needsLavalink = detection.needsLavalink;
    instance.hasWebDashboard = detection.hasWebDashboard;
    instance.tokenVarName = detection.tokenVarDetected ? detection.tokenVarName : undefined;
    instance.updatedAt = new Date().toISOString();
    registry.instances[botId] = instance;
    saveRegistry(registry);
  }
}

/**
 * Write a .botmanager marker file inside the AppData folder.
 * This identifies the folder as Bot Manager-managed, surviving even if
 * the Bot Manager itself is wiped. Used by name validation and folder reuse.
 *
 * Location: /DATA/AppData/{appName}/.botmanager
 */
export function writeBotManagerMarker(instance: InstanceConfig, appName: string, isCasaOS: boolean): void {
  // CasaOS: marker lives in the platform AppData folder (folder-reuse detection).
  // Docker: no /DATA; keep the marker inside the bot's own data dir.
  const appDataPath = isCasaOS
    ? path.join(process.env.DATA_ROOT || '/DATA', 'AppData', appName)
    : getBotDir(instance.id);

  // A folder adopted from an earlier instance keeps the record of whose data
  // it held (refuseUnownedStorage admitted only the same source).
  let lineage: BotManagerMarkerLineage[] = [];
  if (isCasaOS) {
    const prior = readBotManagerMarker(appName);
    if (prior.state === 'unreadable') {
      throw new Error(`The .botmanager marker in ${appDataPath} cannot be read (${prior.error}), so it was not replaced`);
    }
    if (prior.state === 'ok') {
      lineage = Array.isArray(prior.marker.lineage) ? prior.marker.lineage : [];
      if (prior.marker.instanceId !== instance.id) {
        lineage = [...lineage, {
          instanceId: prior.marker.instanceId,
          displayName: prior.marker.displayName,
          sourceUrl: prior.marker.sourceUrl ?? null,
          sourceType: prior.marker.sourceType,
          imageRef: prior.marker.imageRef ?? null,
          lastBuildAt: prior.marker.lastBuildAt,
        }];
      }
    }
  }

  const marker: BotManagerMarker = {
      managedBy: 'docker-discord-bot-manager',
      instanceId: instance.id,
      displayName: instance.displayName,
      sanitizedName: instance.sanitizedName,
      sourceUrl: instance.sourceUrl || null,
      sourceType: instance.sourceType || 'git',
      imageRef: instance.imageRef || null,
      createdAt: instance.createdAt,
      lastBuildAt: new Date().toISOString(),
      ...(lineage.length ? { lineage } : {}),
  };
  try {
    writeFileAtomic(path.join(appDataPath, '.botmanager'), JSON.stringify(marker, null, 2));
  } catch (err: any) {
    throw new Error(`Could not write the .botmanager marker in ${appDataPath}: ${err?.message || err}`);
  }
}

export interface BotManagerMarker {
  managedBy: string;
  instanceId: string;
  displayName: string;
  sanitizedName: string;
  sourceUrl: string | null;
  sourceType: string;
  imageRef?: string | null;
  createdAt: string;
  lastBuildAt: string;
  lineage?: BotManagerMarkerLineage[];
}

/** An earlier instance whose data folder this instance adopted. */
export interface BotManagerMarkerLineage {
  instanceId: string;
  displayName: string;
  sourceUrl: string | null;
  sourceType: string;
  imageRef: string | null;
  lastBuildAt: string;
}

export type BotManagerMarkerRead =
  | { state: 'absent' }
  | { state: 'unreadable'; error: string }
  | { state: 'ok'; marker: BotManagerMarker };

/** Read the .botmanager marker from an AppData folder. */
export function readBotManagerMarker(appName: string): BotManagerMarkerRead {
  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const markerPath = path.join(dataRoot, 'AppData', appName, '.botmanager');
  const state = storeFileState(markerPath);
  if (state.kind === 'absent') return { state: 'absent' };
  if (state.kind === 'broken') return { state: 'unreadable', error: state.error };
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.instanceId !== 'string' || !parsed.instanceId) {
      return { state: 'unreadable', error: '.botmanager names no instance' };
    }
    return { state: 'ok', marker: parsed as BotManagerMarker };
  } catch (err: any) {
    return { state: 'unreadable', error: `.botmanager cannot be read (${err?.code || err?.message || err})` };
  }
}

/**
 * Who owns an existing compose project: another instance (a ghost to tear
 * down), this one, nobody (no containers), or unknown (the build refuses).
 */
export async function composeProjectOwner(appName: string, botId: string): Promise<{ kind: 'other'; evidence: string } | { kind: 'self' | 'none' } | { kind: 'unknown'; reason: string }> {
  const read = readBotManagerMarker(appName);
  if (read.state === 'ok') {
    return read.marker.instanceId === botId ? { kind: 'self' } : { kind: 'other', evidence: `marker instanceId=${read.marker.instanceId}` };
  }
  const markerReason = read.state === 'absent' ? 'no .botmanager marker' : read.error;
  let ids: string[];
  try {
    ids = await dockerClient.listProjectBotIds(appName);
  } catch (err: any) {
    return { kind: 'unknown', reason: `${markerReason}, and docker did not list the project's containers (${err?.message || err})` };
  }
  if (ids.length === 0) return { kind: 'none' };
  const other = ids.find(id => id && id !== botId);
  if (other) return { kind: 'other', evidence: `container bot-id=${other}` };
  if (ids.every(id => id === botId)) return { kind: 'self' };
  return { kind: 'unknown', reason: `${markerReason}, and a container of the project carries no bot-id label` };
}

/**
 * Compose projects on this docker host that hold a container of no registered
 * bot, with those containers' names. Throws when docker does not answer, so a
 * name check never reads silence as "no such project".
 */
export async function foreignDockerProjects(registeredIds: Iterable<string>): Promise<Map<string, string[]>> {
  const known = new Set(registeredIds);
  let rows: Array<{ project: string; botId: string; name: string }>;
  try {
    rows = await dockerClient.listComposeContainers();
  } catch (err: any) {
    throw new Error(`docker did not list its compose projects (${err?.message || err}), so the name could not be checked against them`);
  }
  const foreign = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.project || (row.botId && known.has(row.botId))) continue;
    foreign.set(row.project, [...(foreign.get(row.project) ?? []), row.name]);
  }
  return foreign;
}

/**
 * A repo compose that binds $AppID paths: earlier builds resolved $AppID to
 * bot-<id>, so their data is in AppData/bot-<id>, which this build no longer mounts.
 */
export function appIdFolderRefusal(instance: InstanceConfig, rawCompose: string): string | null {
  if (!/\$\{?AppID(?![A-Za-z0-9_])/.test(rawCompose)) return null;
  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const oldDir = path.join(dataRoot, 'AppData', `bot-${instance.id}`);
  if (!fs.existsSync(oldDir)) return null;
  return `This compose binds $AppID paths, which now resolve to ${path.join(dataRoot, 'AppData', instance.sanitizedName)}; the data of earlier builds is in ${oldDir}. Move it there by hand, then build again`;
}

/**
 * Refuses a build that would mount storage this instance does not own: a CasaOS
 * data folder kept from another source, or a volume or data folder that another
 * instance's deployed compose declares. Also refuses an external network that
 * another instance's deployed compose declares.
 */
export function refuseUnownedStorage(instance: InstanceConfig, appName: string, composeContent: string, isCasaOS: boolean): void {
  if (isCasaOS) {
    const refusal = keptFolderRefusal(instance, appName);
    if (refusal) throw new Error(refusal);
  }
  const conflicts = sharedStorageConflicts(instance.id, composeContent);
  if (conflicts.length > 0) throw new Error(`Storage shared with another bot: ${conflicts.join('; ')}`);
  const shared = sharedNetworkConflicts(instance.id, composeContent);
  if (shared.length > 0) throw new Error(`Network shared with another bot: ${shared.join('; ')}`);
}

/**
 * The docker names of the networks a compose joins outside its own project:
 * external ones, and ones with an explicit name. The manager's own shared
 * networks are left out. Null when the compose cannot be parsed.
 */
function namedNetworks(composeContent: string): { external: string[]; named: string[] } | null {
  const parsed = YAML.parseDocument(composeContent);
  if (parsed.errors.length > 0) return null;
  const doc: any = parsed.toJSON();
  const out = { external: [] as string[], named: [] as string[] };
  const nets = doc && typeof doc === 'object' ? doc.networks : null;
  if (!nets || typeof nets !== 'object') return out;
  const platform = platformNetworkNames();
  for (const [key, v] of Object.entries(nets) as Array<[string, any]>) {
    const external = !!(v && typeof v === 'object' && v.external);
    const name = v && typeof v === 'object' && typeof v.name === 'string' ? v.name
      : (external && typeof v.external === 'object' && typeof v.external.name === 'string') ? v.external.name
      : external ? key : null;
    if (name === null || platform.includes(name)) continue;
    (external ? out.external : out.named).push(name);
  }
  return out;
}

/**
 * The external networks this compose would share with another instance's
 * deployed compose: on a shared network a service name such as db or redis
 * answers with both instances' containers. An unreadable compose of another
 * instance, or an unreadable list of bots, is a conflict too, since the
 * networks cannot be checked.
 */
export function sharedNetworkConflicts(botId: string, composeContent: string): string[] {
  const own = namedNetworks(composeContent);
  if (own === null) return ['the compose about to be written cannot be parsed, so its networks could not be checked against other bots'];
  if (own.external.length === 0) return [];
  const bots = listedBots();
  if (!bots) return [`the networks of the compose about to be written could not be checked against other bots (${unlistedReason()})`];
  const conflicts: string[] = [];
  for (const other of bots) {
    if (other.id === botId) continue;
    const composePath = resolveComposePath(other.id, other.sanitizedName);
    let body: string;
    try {
      body = fs.readFileSync(composePath, 'utf-8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue;
      conflicts.push(`${other.displayName}'s compose (${composePath}) cannot be read (${err?.code || err?.message || err}), so its networks could not be checked`);
      continue;
    }
    const theirs = namedNetworks(body);
    if (theirs === null) {
      conflicts.push(`${other.displayName}'s compose (${composePath}) cannot be parsed, so its networks could not be checked`);
      continue;
    }
    for (const n of own.external) {
      if (theirs.external.includes(n) || theirs.named.includes(n)) {
        conflicts.push(`network ${n} is also used by ${other.displayName}; services named db or redis would answer for both bots`);
      }
    }
  }
  return conflicts;
}

/**
 * Where a generated database's password was set when its volume was first
 * initialized: the deployed compose service that mounts that volume. Null when
 * no deployed compose mounts it. Throws when the value cannot be confirmed.
 */
function deployedInitPassword(instance: InstanceConfig, secret: BackingSecret): string | null {
  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const candidates = [
    path.join(getBotDir(instance.id), 'docker-compose.yml'),
    path.join(dataRoot, 'AppData', 'casaos', 'apps', instance.sanitizedName, 'docker-compose.yml'),
  ];
  const cannot = (why: string) => new Error(`Could not confirm the password the ${secret.service} database was created with (${why}); a different password would lock the bot out of it, so the build stopped`);
  for (const file of candidates) {
    let body: string;
    try {
      body = fs.readFileSync(file, 'utf-8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue;
      throw cannot(`${file} cannot be read: ${err?.code || err?.message || err}`);
    }
    // failsafe: every scalar stays the text compose read.
    const parsed = YAML.parseDocument(body, { schema: 'failsafe' });
    if (parsed.errors.length > 0) throw cannot(`${file} cannot be parsed`);
    const doc: any = parsed.toJSON();
    const services = doc && typeof doc === 'object' && doc.services && typeof doc.services === 'object' ? doc.services : {};
    for (const svc of Object.values(services) as any[]) {
      const mounts = Array.isArray(svc?.volumes) ? svc.volumes : [];
      const mountsVolume = mounts.some((v: any) => typeof v === 'string'
        ? v.split(':')[0] === secret.volume
        : v && typeof v === 'object' && v.source === secret.volume);
      if (!mountsVolume) continue;
      const env = svc.environment;
      let value: unknown;
      if (Array.isArray(env)) {
        const entry = env.find((e: unknown) => typeof e === 'string' && e.startsWith(`${secret.initEnv}=`));
        value = entry === undefined ? undefined : entry.slice(secret.initEnv!.length + 1);
      } else if (env && typeof env === 'object') {
        value = env[secret.initEnv!];
      }
      if (typeof value !== 'string' || value === '') throw cannot(`${file} sets no ${secret.initEnv}`);
      if (value.replace(/\$\$/g, '').includes('$')) throw cannot(`${file} sets ${secret.initEnv} through a variable`);
      return composeEnvLiteral(value);
    }
  }
  return null;
}

/**
 * The passwords of the generated backing services, on record before the
 * compose is written. A database volume initialized earlier keeps the password
 * its deployed compose set; anything new gets a random password. Throws when
 * an existing volume's password cannot be confirmed.
 */
export function generatedBackingPasswords(instance: InstanceConfig, detection: DetectionResult): { passwords: Record<string, string>; notes: string[] } {
  const needed = generatedBackingSecrets(instance.id, detection);
  if (needed.length === 0) return { passwords: {}, notes: [] };
  const stored = envManager.getBackingPasswords(instance.id);
  const add: Record<string, string> = {};
  const notes: string[] = [];
  for (const secret of needed) {
    if (stored[secret.key]) continue;
    if (secret.initEnv) {
      const existing = deployedInitPassword(instance, secret);
      if (existing !== null) {
        add[secret.key] = existing;
        notes.push(`[Compose] Recorded the password the ${secret.service} database was created with (${secret.initEnv})`);
        continue;
      }
      const volume = `${instance.sanitizedName}_${secret.volume}`;
      const state = dockerClient.volumeState(volume);
      if (state === 'exists') {
        throw new Error(`Volume ${volume} already holds the ${secret.service} database, but the password it was created with is not on record, and a new password would lock the bot out of it. Restore the deployed compose that created it, then build again`);
      }
      if (state === 'unknown') {
        throw new Error(`Could not confirm whether volume ${volume} already holds the ${secret.service} database (docker did not answer), so no new password was set; build again once docker answers`);
      }
    }
    add[secret.key] = crypto.randomBytes(24).toString('base64url');
    notes.push(`[Compose] Generated a password for the ${secret.service} service (${secret.key})`);
  }
  if (Object.keys(add).length > 0) envManager.addBackingPasswords(instance.id, add);
  return { passwords: { ...stored, ...add }, notes };
}

export function keptFolderRefusal(instance: InstanceConfig, appName: string): string | null {
  const folder = path.join(process.env.DATA_ROOT || '/DATA', 'AppData', appName);
  const read = readBotManagerMarker(appName);
  if (read.state === 'absent') return null;
  if (read.state === 'unreadable') {
    return `${folder} holds a .botmanager marker that cannot be read (${read.error}), so whose data the folder holds cannot be checked; repair or remove the marker, then build again`;
  }
  if (read.marker.instanceId === instance.id) return null;
  const source = { sourceUrl: instance.sourceUrl || null, sourceType: instance.sourceType || 'git', imageRef: instance.imageRef || null };
  if (sameSource(read.marker, source)) return null;
  return `${folder} holds data kept from ${describeSource(read.marker)}; this bot is built from ${describeSource(source)}, so it would mount that data and its Remove could delete it`;
}

interface StorageClaims {
  volumes: string[];
  binds: string[];
}

function normalizeHostPath(p: string): string {
  return path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, '');
}

/** Folders that hold bot data: a bind under one of them is never shared. */
function dataFolderRoots(): string[] {
  const hostRoot = hostBotDirFor('x').replace(/\/x$/, '');
  return [`${normalizeHostPath(process.env.DATA_ROOT || '/DATA')}/AppData/`, `${normalizeHostPath(hostRoot)}/`];
}

/**
 * The storage a compose names outside its own project: explicitly named or
 * external volumes, and bind sources under the data roots. Null when the
 * compose cannot be parsed.
 */
function storageClaims(composeContent: string): StorageClaims | null {
  const parsed = YAML.parseDocument(composeContent);
  if (parsed.errors.length > 0) return null;
  const doc: any = parsed.toJSON();
  const claims: StorageClaims = { volumes: [], binds: [] };
  if (!doc || typeof doc !== 'object') return claims;
  if (doc.volumes && typeof doc.volumes === 'object') {
    for (const [key, v] of Object.entries(doc.volumes) as Array<[string, any]>) {
      if (v && typeof v === 'object' && v.external) {
        claims.volumes.push(typeof v.name === 'string' ? v.name
          : (typeof v.external === 'object' && typeof v.external.name === 'string') ? v.external.name : key);
      } else if (v && typeof v === 'object' && typeof v.name === 'string') {
        claims.volumes.push(v.name);
      }
    }
  }
  const roots = dataFolderRoots();
  for (const service of Object.values(doc.services && typeof doc.services === 'object' ? doc.services : {}) as any[]) {
    for (const vol of Array.isArray(service?.volumes) ? service.volumes : []) {
      let source: string | null = null;
      if (typeof vol === 'string') {
        const parts = vol.split(':');
        if (parts.length > 1) source = parts[0];
      } else if (vol && typeof vol === 'object' && typeof vol.source === 'string' && vol.type !== 'volume') {
        source = vol.source;
      }
      if (!source || !source.startsWith('/')) continue;
      const normalized = normalizeHostPath(source);
      if (roots.some(root => `${normalized}/`.startsWith(root) && `${normalized}/` !== root)) claims.binds.push(normalized);
    }
  }
  return claims;
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * What this compose would share with another instance's deployed compose:
 * a named or external volume, or a bind source under the data roots. An
 * unreadable compose of another instance, or an unreadable list of bots, is a
 * conflict too, since the storage cannot be checked.
 */
export function sharedStorageConflicts(botId: string, composeContent: string): string[] {
  const own = storageClaims(composeContent);
  if (own === null) return ['the compose about to be written cannot be parsed, so its storage could not be checked against other bots'];
  if (own.volumes.length === 0 && own.binds.length === 0) return [];
  const bots = listedBots();
  if (!bots) return [`the storage of the compose about to be written could not be checked against other bots (${unlistedReason()})`];
  const conflicts: string[] = [];
  for (const other of bots) {
    if (other.id === botId) continue;
    const composePath = resolveComposePath(other.id, other.sanitizedName);
    let body: string;
    try {
      body = fs.readFileSync(composePath, 'utf-8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue;
      conflicts.push(`${other.displayName}'s compose (${composePath}) cannot be read (${err?.code || err?.message || err}), so its storage could not be checked`);
      continue;
    }
    const theirs = storageClaims(body);
    if (theirs === null) {
      conflicts.push(`${other.displayName}'s compose (${composePath}) cannot be parsed, so its storage could not be checked`);
      continue;
    }
    for (const v of own.volumes) {
      if (theirs.volumes.includes(v)) conflicts.push(`volume ${v} is already used by ${other.displayName}`);
    }
    for (const b of own.binds) {
      const hit = theirs.binds.find(t => pathsOverlap(b, t));
      if (hit) conflicts.push(`folder ${b} is already used by ${other.displayName} (${hit})`);
    }
  }
  return conflicts;
}

/** The record's env under the store's sensitive values, without a dev site address someone typed: only the manager writes that one. */
function deployedEnv(instance: InstanceConfig, storeVars: Record<string, string>, chosen: readonly string[]): Record<string, string> {
  const merged: Record<string, string> = { ...instance.envVars };
  for (const [key, value] of Object.entries(storeVars)) {
    if (envManager.isSensitive(key, value, chosen)) merged[key] = value;
  }
  const siteKey = findAppCapabilities(instance.sourceUrl)?.devSite?.urlKey;
  if (siteKey) delete merged[siteKey];
  return merged;
}

/**
 * The instance's user-configured env: the record's non-sensitive keys plus the
 * env store's SENSITIVE values (post the two-store strip the record never
 * carries a sensitive value, so the store is the only source of secrets at
 * injection time). Only the sensitive store keys merge: a non-sensitive key
 * the store holds alone is a deliberate store-only value (the adopt lane's
 * mode key, per the appCapabilities env.mode contract) that must NOT be baked
 * into the compose. Throws when the store is unreadable or a stored
 * ciphertext no longer decrypts: silently starting a bot without its secrets
 * (and letting the compose sync strip keys a working deploy still carries)
 * would be far worse than refusing with the cause named.
 */
export function mergedEnvVars(instance: InstanceConfig): Record<string, string> {
  const { vars, undecryptable, corrupt, chosen } = envManager.getEnvVarsWithStatus(instance.id);
  if (corrupt) {
    throw new Error(`The env store for ${instance.displayName} exists but cannot be read. Repair or replace storage.json (a copy of the damaged file is kept beside it as storage.json.corrupt-<time> when it could be read), or delete storage.json to deliberately start with an empty store and re-enter the values.`);
  }
  if (undecryptable.length > 0) {
    throw new Error(`The encrypted env store for ${instance.displayName} holds values that no longer decrypt (${undecryptable.join(', ')}). The encryption key or salt changed; re-enter them in the env editor.`);
  }
  const merged = deployedEnv(instance, vars, chosen);
  const urlKey = findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  if (urlKey && isJoinCode(merged[urlKey] || vars[urlKey])) {
    throw new Error(`The Database URL of ${instance.displayName} holds a join code the manager has not checked yet. Build the instance, or paste the code into Join on its Database screen.`);
  }
  return merged;
}

/**
 * The bot's effective env: user-configured vars plus the manager-injected
 * wiring. Used both for per-service compose injection and the deployed .env file.
 */
function buildEffectiveEnv(instance: InstanceConfig): Record<string, string> {
  const internalUrl = process.env.BOT_MANAGER_INTERNAL_URL || `http://discordbotmanagerapp:${process.env.PORT || '8080'}`;
  return {
    ...mergedEnvVars(instance),
    BOT_MANAGER_UPDATE_TOKEN: instance.updateToken || '',
    BOT_ID: instance.id,
    BOT_MANAGER_INTERNAL_URL: internalUrl,
  };
}

// Env vars that are inputs to compose $-substitution (e.g. the AppShield gateway
// login) rather than configuration for the bot's app container. They feed the
// gateway via $WEBUI_USER/$WEBUI_PASSWORD and must never reach a container as
// literal app env.
const SUBSTITUTION_ONLY_ENV = ['WEBUI_USER', 'WEBUI_PASSWORD'];

/** Update an existing env KEY's value in a compose service (array or object form); no-op if absent. */
function setComposeEnvIfPresent(env: any, key: string, value: string): void {
  if (Array.isArray(env)) {
    for (let i = 0; i < env.length; i++) {
      if (typeof env[i] === 'string' && env[i].split('=')[0] === key) env[i] = `${key}=${value}`;
    }
  } else if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, key)) {
    env[key] = value;
  }
}

/**
 * Sync current instance env vars into the on-disk compose file before start, so
 * edits made while the bot was stopped take effect without a rebuild. The app
 * service gets the bot's env; any service that already declares USER/PASSWORD (the
 * AppShield gateway) has them refreshed from the current WEBUI_USER/WEBUI_PASSWORD.
 * `privateFile` is for the manager's own bot-dir copy; the CasaOS metadata copy
 * keeps the platform's mode. Returns why the sync failed, or null.
 */
export function syncComposeEnvVars(instance: InstanceConfig, composePath: string, privateFile = false, syncedPorts?: Set<string>): string | null {
  if (!fs.existsSync(composePath)) return null;

  // Outside the catch-all: an undecryptable store must refuse the start before
  // this rewrites the compose, not degrade into a sync warning.
  const merged = mergedEnvVars(instance);

  try {
    const raw = fs.readFileSync(composePath, 'utf-8');
    const doc = YAML.parseDocument(raw);
    const compose = doc.toJSON();

    const services = compose?.services;
    if (!services || typeof services !== 'object') return null;

    // App service (x-casaos.build, else first non-infra) gets the bot's env, MINUS
    // substitution-only inputs - a repo compose whose first service is a database
    // does not receive the bot's env.
    const targetName = getAppServiceName(compose);
    if (targetName && services[targetName]) {
      const allEnv = buildEffectiveEnv(instance);
      for (const k of SUBSTITUTION_ONLY_ENV) delete allEnv[k];
      for (const k of Object.keys(allEnv)) allEnv[k] = composeEnvValue(allEnv[k]);

      const service = services[targetName];
      const env = service.environment;

      if (Array.isArray(env)) {
        const existingKeys = new Set(Object.keys(allEnv));
        const filtered = env.filter((e: string) => {
          const key = typeof e === 'string' ? e.split('=')[0] : '';
          return !existingKeys.has(key);
        });
        for (const [key, value] of Object.entries(allEnv)) filtered.push(`${key}=${value}`);
        service.environment = filtered;
      } else if (typeof env === 'object' && env !== null) {
        Object.assign(env, allEnv);
      } else {
        service.environment = { ...allEnv };
      }
      compose.services[targetName] = service;
    }

    // Only a build adds the dev site; a start takes it away when it was turned off or a value it needs is gone, and writes it whole again otherwise.
    const site = findAppCapabilities(instance.sourceUrl)?.devSite;
    if (site) {
      const host = devSiteHost(compose);
      const route = host ? devSiteRoute(site, instance, merged) : null;
      writeDevSite(compose, site.urlKey, route && { ...route, host: host! });
    }

    // AppShield gateway login: refresh any service's EXISTING USER/PASSWORD from the
    // current credentials (so a change while stopped applies on start), and strip the
    // substitution-only inputs from every service. Structural - keyed on the env that
    // exists, never on a bot/image name. Blank credentials leave the compose's shipped
    // login untouched: blanking USER/PASSWORD would disable the gateway's auth.
    const webUser = merged['WEBUI_USER'] || '';
    const webPass = merged['WEBUI_PASSWORD'] || '';
    for (const svc of Object.values(services) as any[]) {
      if (!svc || !svc.environment) continue;
      if (webUser) setComposeEnvIfPresent(svc.environment, 'USER', composeEnvValue(webUser));
      if (webPass) setComposeEnvIfPresent(svc.environment, 'PASSWORD', composeEnvValue(webPass));
      for (const k of SUBSTITUTION_ONLY_ENV) deleteComposeEnv(svc.environment, k);
    }

    // Replication toggles between starts must not require a rebuild: keep the
    // sidecar's published port in step with the record on every start.
    // Keyed on the container the record names, not the service key: an adopted
    // standby keeps the replica service name until its next rebuild, and its
    // published port must keep tracking the record meanwhile.
    const dbKey = instance.fleetDb
      ? Object.keys(services).find(k => services[k] && typeof services[k] === 'object' && services[k].container_name === instance.fleetDb!.containerName)
      : undefined;
    const dbSvc = dbKey ? services[dbKey] : undefined;
    if (dbSvc && typeof dbSvc === 'object') {
      syncedPorts?.add(dbKey!);
      const repl = instance.fleetDb?.replication;
      const ports = Array.isArray(dbSvc.ports) ? dbSvc.ports.filter((p: unknown) =>
        !(typeof p === 'string' && p.endsWith(':5432'))) : [];
      if (repl) ports.push(`${repl.hostPort}:5432`);
      if (ports.length > 0) dbSvc.ports = ports;
      else delete dbSvc.ports;
    }
    const replicaSvc = services['fleet-postgres-replica'];
    if (replicaSvc && typeof replicaSvc === 'object' && instance.fleetDbReplica) {
      syncedPorts?.add('fleet-postgres-replica');
      if (instance.fleetDbReplica.publicHost && instance.fleetDbReplica.hostPort) replicaSvc.ports = [`${instance.fleetDbReplica.hostPort}:5432`];
      else delete replicaSvc.ports;
    }
    // A standby removed while a build wrote its snapshot back must not return
    // on this start; an adopted copy keeps the service key under fleetDb.
    const unrecordedReplica = !!replicaSvc && typeof replicaSvc === 'object' && !instance.fleetDbReplica
      && !(instance.fleetDb && replicaSvc.container_name === instance.fleetDb.containerName);

    capServiceLogs(services);
    writeSecretNames(compose, envManager.getEnvVarsWithStatus(instance.id).chosen);
    let yaml = YAML.stringify(compose, { lineWidth: 0 });
    if (unrecordedReplica) {
      yaml = removeFleetPostgresReplicaService(yaml);
      console.warn(`[ContainerManager] ${instance.id}: the compose named a standby service that no record holds, so it was taken out of the compose; its data volume is kept`);
    }
    if (privateFile) writePrivateFile(composePath, yaml);
    else rewriteComposeFile(composePath, yaml);
    if (site) {
      try {
        recordDevSite(instance, compose);
      } catch (err) {
        console.error(`[ContainerManager] ${instance.id}: the address of the dev site could not be recorded, so the bot screen may show an old one: ${errorText(err)}`);
      }
    }
    return null;
  } catch (err) {
    console.warn(`[ContainerManager] Failed to sync env vars into compose: ${err}`);
    return String(err);
  }
}

// ─── Start ───

/** The instance's running compose containers other than its own fleet sidecar, for an instance with or without one; null when docker did not answer. */
export async function runningInstanceContainers(botId: string): Promise<string[] | null> {
  if (getBot(botId)?.fleetDb) return runningNonSidecarContainers(botId);
  return runningProjectContainersExcept(botId, null);
}

type QuietGateway = { name: string; service: string; image: string };

/** The volume keys, their declared names and the bind sources a compose service mounts, trailing slashes dropped; anonymous volumes have none. */
function mountSources(svc: Record<string, unknown> | undefined, declared: Record<string, unknown> | undefined): string[] {
  const volumes = svc?.volumes;
  if (!Array.isArray(volumes)) return [];
  const sources: string[] = [];
  for (const v of volumes) {
    let source: unknown;
    if (typeof v === 'string') source = v.includes(':') ? v.slice(0, v.indexOf(':')) : undefined;
    else if (v && typeof v === 'object') source = (v as Record<string, unknown>).source;
    if (typeof source !== 'string' || !source.trim()) continue;
    const key = source.trim().replace(/\/+$/, '') || '/';
    sources.push(key);
    const name = (declared?.[key] as Record<string, unknown> | undefined)?.name;
    if (typeof name === 'string' && name.trim()) sources.push(name.trim());
  }
  return sources;
}

/** Every key and string value in a compose service, at any depth, numbers and booleans as text. */
function serviceStrings(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) serviceStrings(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      serviceStrings(v, out);
    }
  } else if (value !== null && value !== undefined) out.push(String(value));
  return out;
}

/**
 * The deployed compose's fronting gateway when that compose shows it cannot
 * receive the database: not the service the bot's env goes to; no env_file,
 * secrets, configs or extends; no mount shared with or nested in another
 * service's; and no string anywhere in it naming a companion key, a stored
 * URL or a database host. Null on anything unknown, so the caller counts the
 * container.
 */
function quietGateway(instance: InstanceConfig): QuietGateway | null {
  try {
    const doc = YAML.parseDocument(fs.readFileSync(resolveComposePath(instance.id, instance.sanitizedName), 'utf-8'));
    if (doc.errors.length > 0) return null;
    const compose = doc.toJSON();
    if (!compose || typeof compose !== 'object') return null;
    const found = frontingGateway(compose);
    if (!found || found.gateway === getAppServiceName(compose)) return null;
    const svc = compose.services?.[found.gateway];
    if (!svc || typeof svc !== 'object') return null;
    if (svc.env_file !== undefined || svc.secrets !== undefined || svc.configs !== undefined || svc.extends !== undefined || svc.volumes_from !== undefined) return null;
    if (['pid', 'ipc', 'network_mode'].some(k => /^\s*(service|container):/i.test(String(svc[k] ?? '')))) return null;
    if (String(svc.pid ?? '').trim().toLowerCase() === 'host') return null;
    const socketParents = ['/', '/var', '/var/run', '/run'];
    if (mountSources(svc, compose.volumes).some(source => /(^|\/)docker\.sock$/.test(source) || socketParents.includes(source))) return null;
    const name = svc.container_name;
    const image = svc.image;
    if (typeof name !== 'string' || !name || typeof image !== 'string' || !image) return null;
    const otherMounts = Object.entries(compose.services ?? {})
      .filter(([key]) => key !== found.gateway)
      .flatMap(([, other]) => mountSources(other as Record<string, unknown>, compose.volumes));
    // Any bind path, `$DATA_ROOT/...` included, lies under '/'; a plain volume name does not.
    const under = (child: string, parent: string) => parent === '/' ? !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(child) : child.startsWith(`${parent}/`);
    const nested = (a: string, b: string) => a === b || under(b, a) || under(a, b);
    if (mountSources(svc, compose.volumes).some(source => otherMounts.some(other => nested(source, other)))) return null;
    const db = findAppCapabilities(instance.sourceUrl)?.companionDb;
    const keys = db ? [db.env.url, db.env.mode?.key].filter((k): k is string => !!k) : [];
    const urls = new Set<string>();
    const hosts = new Set<string>();
    if (instance.fleetDb?.containerName) hosts.add(instance.fleetDb.containerName.toLowerCase());
    if (db) {
      const store = envManager.getEnvVarsWithStatus(instance.id);
      if (store.corrupt || store.undecryptable.includes(db.env.url)) return null;
      for (const value of [instance.envVars?.[db.env.url], store.vars[db.env.url]]) {
        for (const url of splitBackendUrls(typeof value === 'string' ? value : '')) {
          urls.add(url);
          for (const a of readDatabaseUrl(url).addresses) if (a.host) hosts.add(a.host.toLowerCase());
        }
      }
    }
    // Labels are read by docker and Caddy, never by the process inside.
    const { labels: _labels, ...readable } = svc;
    for (const text of serviceStrings(readable)) {
      const value = composeEnvLiteral(text);
      if (keys.some(key => value.includes(key))) return null;
      if ([...urls].some(url => value.includes(url))) return null;
      const lower = value.toLowerCase();
      if ([...hosts].some(host => lower.includes(host))) return null;
    }
    return { name, service: found.gateway, image };
  } catch {
    return null;
  }
}

/** The project's running containers other than skip and a quiet fronting gateway (matched by name, service label and image); null when docker did not answer or the instance has no record. */
async function runningProjectContainersExcept(botId: string, skip: string | null): Promise<string[] | null> {
  const instance = getBot(botId);
  if (!instance) return null;
  const gateway = quietGateway(instance);
  try {
    const { stdout } = await execAsync(
      `docker ps --filter "label=com.docker.compose.project=${instance.sanitizedName}" --format "{{.Names}}|{{.Label \\"com.docker.compose.service\\"}}|{{.Image}}"`, { timeout: 10000 });
    return stdout.split('\n').map(s => s.trim()).filter(Boolean)
      .map(line => line.split('|'))
      .filter(([name, service, image]) => !(gateway && name === gateway.name && service === gateway.service && image === gateway.image))
      .map(([name]) => name)
      .filter(name => name !== skip);
  } catch {
    return null;
  }
}

/**
 * Names of this instance's RUNNING compose containers other than the fleet
 * sidecar, read from container truth rather than the registry status. Null = docker query failed,
 * so the caller must refuse rather than assume quiet.
 */
export async function runningNonSidecarContainers(botId: string): Promise<string[] | null> {
  // Exclusion by the record's exact container name, not by service key: an
  // adopted standby's database keeps service 'fleet-postgres-replica' until
  // its next rebuild, and misclassifying it as a leftover would stop it.
  const sidecarName = getBot(botId)?.fleetDb?.containerName;
  if (!sidecarName) return null;
  return runningProjectContainersExcept(botId, sidecarName);
}

/** The bot's app service in its deployed compose: null when the compose cannot be read or names none. */
export function appServiceName(botId: string, appName: string): string | null {
  try {
    const composePath = resolveComposePath(botId, appName);
    if (!fs.existsSync(composePath)) return null;
    const compose = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON();
    return getAppServiceName(compose) || null;
  } catch {
    return null;
  }
}

/**
 * The running app container's id: null when none runs, undefined when docker
 * could not answer, which is evidence of nothing. `ended`: also one that has ended.
 */
async function runningAppContainerId(botId: string, appName: string, ended = false): Promise<string | null | undefined> {
  let filters = `${ended ? '-a ' : ''}--filter "label=com.docker.compose.project=${appName}"`;
  const appService = appServiceName(botId, appName);
  if (appService) filters += ` --filter "label=com.docker.compose.service=${appService}"`;
  // Without a compose file that names the app, the recorded databases must not pass for it.
  const instance = appService ? null : getBot(botId);
  const databases = instance ? standaloneNames(instance) : new Set<string>();
  try {
    if (databases.size > 0) {
      const { stdout } = await execAsync(`docker ps ${filters} --format "{{.ID}}|{{.Names}}"`, { timeout: 10000 });
      const rows = stdout.split('\n').map(line => line.trim().split('|')).filter(([id, name]) => id && !databases.has(name));
      return rows[0]?.[0] ?? null;
    }
    const { stdout } = await execAsync(`docker ps -q ${filters}`, { timeout: 10000 });
    const id = stdout.trim().split('\n')[0]?.trim();
    return id ? id : null;
  } catch {
    return undefined;
  }
}

/** The running app container's id: null when none runs, undefined when docker could not answer. */
export function runningAppContainer(instance: InstanceConfig): Promise<string | null | undefined> {
  return runningAppContainerId(instance.id, instance.sanitizedName);
}

function containerCountText(ids: string[] | null): string {
  return ids ? `${ids.length} containers` : 'container count unknown: docker did not answer';
}

/** The record as the health and posture readers see it: a 'building' or 'starting' record whose app docker says runs reads as running; unanswered when docker could not say. */
export async function withServingStatus(instance: InstanceConfig): Promise<{ instance: InstanceConfig; unanswered?: true }> {
  const stored = storedStatus(instance);
  if (stored !== 'building' && stored !== 'starting') return { instance };
  const appId = await runningAppContainerId(instance.id, instance.sanitizedName);
  if (appId === undefined) return { instance, unanswered: true };
  return { instance: typeof appId === 'string' ? { ...instance, status: 'running' } : instance };
}

/**
 * Whether this bot's app container runs: null when docker could not answer.
 * `appName`: the name the caller read already, so the answer needs no registry.
 */
export async function appContainerRunning(botId: string, appName?: string): Promise<boolean | null> {
  const id = await runningAppContainerId(botId, appName ?? resolveAppName(botId));
  return id === undefined ? null : id !== null;
}

/** Names the reconciler and Stop's gate leave out: the fleet database and the standby, which run alone. */
function standaloneNames(instance: InstanceConfig): Set<string> {
  return new Set([instance.fleetDb?.containerName || '', instance.fleetDbReplica?.containerName || ''].filter(Boolean));
}

const LIVE_STATES = new Set(['running', 'restarting', 'paused']);

/** The bot's containers docker lists as running, restarting or paused, by the reconciler's matching, without the standalone ones unless `withStandalone`. */
function liveContainers(containers: ContainerInfo[], instance: InstanceConfig, withStandalone = false): ContainerInfo[] {
  const skip = withStandalone ? new Set<string>() : standaloneNames(instance);
  return ownedBotContainers(containers, instance.id, instance.sanitizedName).filter(c => !skip.has(c.name) && LIVE_STATES.has(c.state));
}

/** One listing of every bot's containers; for a bot, the containers Stop's gate counts. Null when docker did not answer. */
export async function liveContainersNow(): Promise<((instance: InstanceConfig, withStandalone?: boolean) => ContainerInfo[]) | null> {
  const list = await dockerClient.listBotContainersAsync();
  return list ? (instance: InstanceConfig, withStandalone?: boolean) => liveContainers(list, instance, withStandalone) : null;
}

/** Stop's gate: the names of liveContainers; null when docker did not answer. */
async function liveForStop(instance: InstanceConfig, withStandalone = false): Promise<string[] | null> {
  const live = await liveContainersNow();
  return live ? live(instance, withStandalone).map(c => c.name) : null;
}

/** The names of every running container of the compose project, also of one without the manager's labels; null when docker did not answer. */
async function runningInProject(appName: string): Promise<string[] | null> {
  try {
    const { stdout } = await execAsync(`docker ps --filter "label=com.docker.compose.project=${appName}" --format "{{.Names}}"`, { timeout: 10000 });
    return stdout.trim().split('\n').map(line => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** The containers Stop's gate counts for this bot (liveForStop); null when docker did not answer or the bot has no record. */
export async function liveContainerNames(botId: string): Promise<string[] | null> {
  const instance = getBot(botId);
  return instance ? liveForStop(instance) : null;
}

/** The named keys of the running app container's env as docker reads it; absent keys are left out. */
export async function appContainerEnv(botId: string, keys: string[]): Promise<{ ok: true; env: Record<string, string> } | { ok: false; error: string }> {
  const id = await runningAppContainerId(botId, resolveAppName(botId));
  if (id === undefined) return { ok: false, error: 'docker did not answer' };
  if (id === null) return { ok: false, error: 'the bot container is not running' };
  return containerEnv(id, keys);
}

/** The named keys of a container's env as docker inspect reads it; absent keys are left out. */
export async function containerEnv(id: string, keys: string[]): Promise<{ ok: true; env: Record<string, string> } | { ok: false; error: string }> {
  try {
    const { stdout } = await execAsync(`docker inspect --format "{{json .Config.Env}}" ${id}`, { timeout: 30_000 });
    const list = JSON.parse(stdout.trim());
    if (!Array.isArray(list)) return { ok: false, error: 'docker inspect gave no env list' };
    const env: Record<string, string> = {};
    for (const entry of list) {
      if (typeof entry !== 'string') continue;
      const i = entry.indexOf('=');
      const key = i < 0 ? entry : entry.slice(0, i);
      if (keys.includes(key)) env[key] = i < 0 ? '' : entry.slice(i + 1);
    }
    return { ok: true, env };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

/** The addresses docker reports for the running app container, on every network it joins (D97). */
export async function appContainerAddresses(botId: string): Promise<{ ok: true; addresses: string[] } | { ok: false; error: string }> {
  const id = await runningAppContainerId(botId, resolveAppName(botId));
  if (id === undefined) return { ok: false, error: 'docker did not answer' };
  if (id === null) return { ok: false, error: 'the bot container is not running' };
  try {
    const { stdout } = await execAsync(`docker inspect --format "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{.GlobalIPv6Address}} {{end}}" ${id}`, { timeout: 30_000 });
    const addresses = Array.from(new Set(stdout.split(/\s+/).filter(a => /^[0-9A-Fa-f:.]+$/.test(a))));
    return { ok: true, addresses };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

async function hasRunningContainer(botId: string, appName: string): Promise<boolean> {
  // A docker query that failed keeps the conservative refusal.
  return await runningAppContainerId(botId, appName) !== null;
}

/** The running containers of the named services of the project, sorted; undefined when docker could not answer. */
async function runningServiceContainerIds(appName: string, services: string[]): Promise<string[] | undefined> {
  const ids: string[] = [];
  try {
    for (const service of services) {
      const { stdout } = await execAsync(`docker ps -q --filter "label=com.docker.compose.project=${appName}" --filter "label=com.docker.compose.service=${service}"`, { timeout: 10000 });
      ids.push(...stdout.trim().split('\n').map(line => line.trim()).filter(Boolean));
    }
    return ids.sort();
  } catch {
    return undefined;
  }
}

/** Every running container of the project, sorted; undefined when docker could not answer. */
async function runningProjectContainerIds(appName: string): Promise<string[] | undefined> {
  try {
    const { stdout } = await execAsync(`docker ps -q --filter "label=com.docker.compose.project=${appName}"`, { timeout: 10000 });
    return stdout.trim().split('\n').map(line => line.trim()).filter(Boolean).sort();
  } catch {
    return undefined;
  }
}

/** The Open-button readiness an in-place apply must not reset when it recreated nothing. */
function restoreWebUiReadiness(botId: string, snapshot: { webUiReady?: boolean; lastStartAt?: number }): void {
  try {
    const registry = loadRegistry();
    const instance = recordToUpdate(registry, botId, false);
    if (!instance) return;
    instance.webUiReady = snapshot.webUiReady;
    instance.lastStartAt = snapshot.lastStartAt;
    instance.updatedAt = new Date().toISOString();
    saveRegistry(registry);
  } catch (err) {
    console.error(`[ContainerManager] ${botId}: web UI readiness could not be restored: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (broadcastFn) broadcastFn('bot:updated', withoutRecordSecrets(getBot(botId)));
}

/** `opId`: the id a route's answer named, which the operation's log gives with its end. */
export interface OpIdOption { opId?: string }
/** `step`: another bot's operation runs this one, and puts its error into an answer of its own. */
export interface StepOption { step?: boolean }
/** Who asked for the work; a person when nothing is given. */
export interface ByOption { by?: WorkBy }

/** A bot in Maintenance or Off is ordered to Running first, unless this is a `step`. `apply`: applies the change that waits, and never ends a maintenance. */
export async function startBot(botId: string, opts: OpIdOption & StepOption & { apply?: boolean } = {}): Promise<LaneResult> {
  return withLoggedBotOp(botId, 'start', () => thenRead(botId, (async () => {
    const state = getBot(botId)?.maintenance?.state ?? 'running';
    if (opts.step || state === 'running' || (opts.apply && state === 'maintenance')) return startBotImpl(botId);
    return startPreflightRefusal(botId) ?? (await orderRunning(botId, 'start', 'start')).end;
  })()), opts);
}

/** The end of an order that a chain gave: that of the start it made, and why the order is not settled. */
function chainOrderEnd({ why, runs, start, warning }: { why?: string; runs: boolean | null; start?: LaneResult; warning?: string }): LaneResult {
  const order = why === undefined ? {} : { order: { open: why } };
  if (why !== undefined && (!start?.success || runs === false)) return { success: false, error: start?.error ?? why, ...order };
  const { notApplied, listed, unconfirmed, filesUnseen } = start ?? {};
  return { success: true, ...(warning ? { warning } : {}), ...(notApplied ? { notApplied } : {}), ...(listed ? { listed } : {}), ...(unconfirmed ? { unconfirmed } : {}), ...(filesUnseen ? { filesUnseen } : {}), ...order };
}

/**
 * The order Running of a Start, or of a Restart from Off, under the lock `op`: it starts a bot that is down. `ran`: the app ran
 * when the order was admitted, so its container is still the one from before. `chain`: a chain gives the order, and `end`
 * keeps what the start inside it told.
 */
async function orderRunning(botId: string, op: string, word: 'start' | 'restart', chain?: OrderInOp): Promise<{ end: LaneResult; ran: boolean }> {
  const log = logCollectors.get(botId);
  listSteps(botId, ['ready']);
  log.step('ready');
  // Imported here: maintenance imports this module.
  const maintenance = await import('../instance/maintenance');
  const before = getBot(botId);
  const name = before?.displayName || botId;
  const order = await maintenance.runOrderInOp(botId, 'running', before?.maintenance?.message ?? '', op, ...(chain ? [chain] : []))
    .catch(err => ({ settled: false, text: maintenance.unexpectedText(errorText(err)), why: errorText(err), ran: false, runs: null, warning: undefined, stays: undefined, start: undefined }));
  if ('refused' in order) return { ran: false, end: { success: false, error: order.error, order: { refused: order.error } } };
  const ran = order.ran === true;
  if (order.settled) {
    const now = getBot(botId);
    if (chain) return { ran, end: { ...orderSettledEnd(name, { ran: false, runs: null, took: true, stays: order.stays, waits: false, warning: order.warning }), ...chainOrderEnd({ runs: order.runs ?? null, start: order.start }) } };
    // An app that ran was not started, so no start has told it. A Restart goes on with a start of its own.
    const warning = ran && order.runs && word === 'start' && now && formMixed(now) ? joinTexts(order.warning, STARTED_MIXED) : order.warning;
    return { ran, end: orderSettledEnd(name, { ran, runs: order.runs ?? null, took: now?.maintenance?.hook === 'confirmed', stays: order.stays, waits: isMarked(now), warning }) };
  }
  const why = cleanNow(botId, order.why ?? order.text);
  if (chain) return { ran, end: chainOrderEnd({ why, runs: order.runs ?? null, start: order.start, warning: order.warning }) };
  return { ran, end: orderUnsettledEnd(word, name, { error: order.text, why, runs: await appContainerRunning(botId, before?.sanitizedName) }) };
}

export const OFF_START_REFUSAL = 'This bot is Off. Choose Running on its State screen to start it';

/** The synchronous refusal a start or restart answers before touching anything; null when it may proceed. A bot in Off may: they order Running first. */
export function startPreflightRefusal(botId: string): { success: false; error: string } | null {
  return startRefusal(botId, { ordered: true });
}

/** `ordered`: Off is no refusal. Only the migrate lane's own start (startBotInOp under 'migrate') skips MG-START. */
function startRefusal(botId: string, { migrateLane, ordered }: { migrateLane?: boolean; ordered?: boolean } = {}): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  const instance = bots.find(b => b.id === botId);
  const kept = keptOpRefusal(botId, 'start');
  if (kept) return kept;
  if (!ordered && instance?.maintenance?.state === 'off') return { success: false, error: OFF_START_REFUSAL };
  const retiringAt = instance?.fleetDb?.retiringAt;
  if (retiringAt) return { success: false, error: unfinishedRetireRefusal(retiringAt) };
  const switched = instance ? switchStartRefusal(instance) : null;
  if (switched) return { success: false, error: switched };
  return (migrateLane ? null : migrateRefusal(botId, 'start')) ?? sharerRefusal(botId, { closingStart: true }) ?? keptSharerRefusal(botId, 'Start') ?? databaseHoldRefusal(botId, 'Start') ?? deleteLaneRefusal(botId, 'Start');
}

/** `replaced`: replaceApp has just removed the app, so this start does not do it again. */
interface StartOptions { migrateLane?: boolean; updateLane?: boolean; cleared?: () => void; commit?: string; replaced?: true }

const NO_BUILD_RECORD = "can't confirm that every saved change is in use: no build has recorded what it used (press Build, then Restart)";
const STARTED_MIXED = "Can't confirm that all of the changed form was saved, so it can run with settings of both forms. Send the form again";
/** Whether the end of an Apply may say how it went with the waiting changes. */
const tellsApplied = (result: LaneResult): boolean => !result.unconfirmed || !!result.notApplied;
const FILES_UNSEEN = "can't confirm that the changed settings files are in use: docker did not answer";
const FILES_UNRECORDED = 'It could not be recorded that the changed settings files wait, so Apply may not be offered';
const LEFT_UNRECORDED = 'The changes listed as not applied could not be recorded as pending, so this instance may not offer to apply them';
const WAIT_UNRECORDED = 'It could not be recorded whether a change still waits, so Apply may be offered or missing wrongly';

/** Whether the image of the bot's own service is one the manager built, so that every start gives the app a new container. */
export function appIsBuilt(instance: InstanceConfig, composePath = resolveComposePath(instance.id, instance.sanitizedName)): boolean {
  const service = appServiceName(instance.id, instance.sanitizedName);
  return !!service && isBuiltImage(instance, deployedServiceSplit(instance.id, composePath)?.compose?.services?.[service]?.image);
}

/** Whether the deployed compose names an image the manager built for this bot. */
function deploysBuild(instance: InstanceConfig): boolean {
  const split = deployedServiceSplit(instance.id, resolveComposePath(instance.id, instance.sanitizedName));
  return split?.apps.some(k => isBuiltImage(instance, split.compose.services[k]?.image)) ?? false;
}

/** The first line of a start on a running bot. It names a build only for a bot that has one, and not when a settings file waits: the record does not say what else does. */
function applyLine(instance: InstanceConfig, container: string, update: boolean): string {
  if (!update && filesWait(instance, container)) return '[Start] Applying the changed settings files, and anything else that waits, to the running project; the app reads them when it starts again';
  return deploysBuild(instance)
    ? '[Start] Applying the last build to the running project; the containers of the services the manager built are recreated, and any other container of the app whose definition changed'
    : '[Start] Applying the saved settings, and the image that the compose file names, to the running project; the containers whose definition or image changed are recreated';
}

/**
 * `updateLane`: the start of an Update, which applies the deployed compose even when no build is marked pending and leaves the lane to the Update.
 * `cleared`: the start of a lane that ends itself; called when the start has cleared its record, and a refusal is left to that lane to tell.
 * `commit`: what the start builds when the image is gone, in place of the source's newest commit.
 */
async function startBotImpl(botId: string, opts: StartOptions = {}): Promise<LaneResult> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotText() };
  const preflight = startRefusal(botId, { migrateLane: opts.migrateLane });
  if (preflight) return preflight;
  let statusBefore = instance.status;
  let applyInPlace: { projectIds: string[] | undefined; webUiReady?: boolean; lastStartAt?: number } | null = null;
  const lookForApp = () => runningAppContainerId(botId, instance.sanitizedName);
  let appBefore: string | null | undefined;
  if (instance.status === 'running') {
    // Reconcile against live container state: an externally-stopped bot
    // (docker kill, OOM) leaves the registry claiming running, and Start
    // would refuse forever while the container sits Exited.
    const appId = await lookForApp();
    appBefore = appId;
    if (appId !== null) {
      // A build that finished while the project ran left its compose and
      // image unapplied; compose up on the live project applies them and
      // recreates what changed, so this is the one start that proceeds
      // on a running instance. Only on a concrete answer: an unanswered
      // probe is evidence of nothing, and compose could not act on it either.
      if (appId === undefined) return { success: false, error: 'Docker could not confirm whether the bot is running; retry in a moment' };
      if (!isMarked(instance) && !opts.updateLane) return { success: false, error: 'Bot is already running' };
      applyInPlace = {
        projectIds: await runningProjectContainerIds(instance.sanitizedName),
        webUiReady: instance.webUiReady,
        lastStartAt: instance.lastStartAt,
      };
      logCollectors.get(botId).addLog(applyLine(instance, appId, opts.updateLane === true), 'info');
    } else {
      console.warn(`[ContainerManager] ${botId} marked running but no container is up; correcting to stopped`);
      recordStatusAfterDockerStep(botId, 'stopped');
      statusBefore = 'stopped';
    }
  } else {
    appBefore = await lookForApp();
  }

  listSteps(botId, ['start']);
  const op = activeOps.get(botId);
  const stillReadOnly = op === 'start' || op === 'restart' || (op !== undefined && chainRules.has(op)) ? await oweWritableDatabase(instance) : null;
  const sourceType = instance.sourceType || 'git';
  const run: StartRun = { notApplied: [] };
  let result = sourceType === 'docker-image' ? await startDockerImageBot(instance, statusBefore, run) : await startGitBot(instance, statusBefore, run, opts.commit);
  const files = run.files ?? { print: null, all: false };
  const filesRecord = () => (getBot(botId) ?? instance).filesInUse;
  const asked = !!run.files && looksForApp(filesRecord(), files, configFileManager.filesFingerprint(botId));
  let appAfter = asked ? await lookForApp() : null;
  const appSeen = (): AppSeen => {
    if (!asked) return 'unasked';
    if (appAfter === null) return 'none';
    if (appAfter === undefined || appBefore === undefined) return 'silent';
    if (appAfter !== appBefore) return 'another';
    const record = filesRecord();
    return record && !record.stale && record.container === appAfter && record.print === files.print ? 'same-in-use' : 'same';
  };
  // The start inside a restart for the files saves how it ended itself.
  let ended = false;
  let textLeft = false;
  if (result.success && (files.print !== null || filesRecord()?.stale) && appSeen() === 'same' && !opts.replaced) {
    const restarted = await restartForFiles(botId, op, opts);
    if ('unrecorded' in restarted) result = filesNotApplied(botId, result, restarted.unrecorded);
    else if (restarted.success) return applyInPlace && !restarted.filesUnseen && tellsApplied(restarted) ? { ...restarted, applied: true } : restarted;
    else {
      result = restarted;
      ended = !('stopped' in restarted);
      textLeft = true;
      appAfter = await lookForApp();
    }
  }
  if (applyInPlace && !result.success) result.applied = true;
  if (stillReadOnly && result.success) result.warning = joinTexts(result.warning, stillReadOnly);
  // Any successful start deploys the current compose and image, whichever way
  // the project was reached (Restart, Stop then Start, Update).
  if (result.success) {
    // An unsettled state order ends the mark itself, once it settles with the bot running.
    const now = getBot(botId) ?? instance;
    if (now.laneStoppedAt !== undefined && now.maintenance?.settled !== false) {
      try {
        clearLaneStop(botId);
      } catch (err) {
        console.error(`[ContainerManager] ${botId}: the mark that a lane stopped the bot could not be removed after the start; the maintenance check removes it at its next pass: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    result = withLeftSince(botId, run, result);
    const app = appSeen();
    const end = saveStartEnd(botId, files, app, appAfter, !!result.notApplied, { unconfirmed: !!result.unconfirmed });
    if (!files.all || app === 'same' || app === 'none' || app === 'silent') result.filesUnseen = app;
    else if (applyInPlace && tellsApplied(result)) result.applied = true;
    if (end.unseen) {
      logCollectors.get(botId).addLog(`[Start] Warning: ${FILES_UNSEEN}`, 'warning');
      result.warning = joinTexts(result.warning, FILES_UNSEEN);
      result.unconfirmed = [...(result.unconfirmed ?? []), FILES_UNSEEN];
    }
    if (end.refused) {
      const unsaved = unsavedBy(end.waits
        ? FILES_UNRECORDED
        : result.notApplied
          ? LEFT_UNRECORDED
          : end.unseen || app === 'none' || result.unconfirmed || !deploysBuild(instance)
            ? WAIT_UNRECORDED
            : 'The deployed build is applied, but that could not be recorded', end.refused.err);
      logCollectors.get(botId).addLog(`[Start] ${unsaved.text}`, 'warning');
      result.warning = joinTexts(result.warning, unsaved);
    }
    const laneUncleared = opts.updateLane ? null : clearFinishedLane(botId, instance.lane);
    if (!laneUncleared) opts.cleared?.();
    else if (!opts.cleared) result.warning = joinTexts(result.warning, laneUncleared);
    const keptFleetDb = getBot(botId)?.fleetDb;
    if (keptFleetDb?.replication?.keptPlain?.length || keptFleetDb?.keptPlain?.length) {
      // Imported here: fleetReplication imports this module.
      const narrowed = await (await import('../instance/fleetReplication')).narrowKeptPlainHba(botId).catch(err => `pg_hba could not be narrowed: ${err instanceof Error ? err.message : String(err)}`);
      if (narrowed) {
        logCollectors.get(botId).addLog(`[Start] ${narrowed}`, 'warning');
        result.warning = result.warning ? `${result.warning}; ${narrowed}` : narrowed;
      }
    }
    // Before the write fence is read, whose warning has to be the end of the whole.
    if (formMixed(getBot(botId) ?? instance)) {
      logCollectors.get(botId).addLog(`[Start] Warning: ${STARTED_MIXED}`, 'warning');
      result.warning = joinTexts(result.warning, STARTED_MIXED);
    }
    const startedDb = getBot(botId)?.fleetDb;
    const deadline = Date.now() + START_DB_READY.deadlineMs;
    const dbReady = startedDb ? await databaseReady(startedDb) : false;
    if (startedDb && dbReady) {
      // Imported here: dbLogin reaches this module through fleetReplication.
      const role = await (await import('../instance/dbLogin')).ensureManagerDbRole({ container: startedDb.containerName, user: startedDb.user })
        .catch(err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
      if (!role.ok) console.warn(`[ContainerManager] ${botId}: the manager's database role dbm_admin could not be confirmed after the start: ${role.error}`);
      else await provisionAtStart(botId, deadline);
    }
    if (startedDb && !dbReady) {
      const noAnswer = "The database did not answer within 30 seconds of the start, so the manager could not check it for a write fence yet; the maintenance check sets up the database's roles at its next pass";
      logCollectors.get(botId).addLog(`[Start] ${noAnswer}`, 'warning');
      result.warning = result.warning ? `${result.warning}; ${noAnswer}` : noAnswer;
    } else if (getBot(botId)?.fleetDb) {
      // Imported here: fleetBackup imports this module.
      const fenced = await (await import('../instance/fleetBackup')).fenceStartWarning(botId).catch(() => undefined);
      if (fenced !== undefined) result.fenceRead = fenced;
      if (fenced) {
        logCollectors.get(botId).addLog(`[Start] ${fenced}`, 'warning');
        result.warning = result.warning ? `${result.warning}; ${fenced}` : fenced;
      }
    }
    await removeUnnamedImages(botId);
  }
  const appLeft = result.success ? null : asked ? appAfter : applyInPlace ? await lookForApp() : null;
  if (!result.success && !ended && asked && appLeft !== null) {
    const end = saveStartEnd(botId, files, appSeen(), appLeft, textLeft || run.notApplied.length > 0, { failed: true });
    if (end.refused) {
      const left = run.notApplied.length > 0 ? `. Not applied: ${run.notApplied.join('; ')}` : '';
      const unsaved = end.waits || textLeft ? FILES_UNRECORDED : left ? LEFT_UNRECORDED : WAIT_UNRECORDED;
      logCollectors.get(botId).addLog(`[Start] ${unsaved}: ${errorText(end.refused.err)}${left}`, 'warning');
    }
  }
  if (!applyInPlace) return result;

  // The lane stamps 'starting' before compose up, which gates the Open button
  // until the app pings back; a project compose left whole never pings again,
  // so its readiness is put back. Keyed on every container of the project, not
  // the app service alone: the web-facing service may be a different one.
  const projectAfter = async (): Promise<'same' | 'changed' | 'unknown'> => {
    const after = await runningProjectContainerIds(instance.sanitizedName);
    if (!applyInPlace?.projectIds || !after) return 'unknown';
    return after.join(',') === applyInPlace.projectIds.join(',') ? 'same' : 'changed';
  };
  if (result.success) {
    if (await projectAfter() === 'same') restoreWebUiReadiness(botId, applyInPlace);
    return result;
  }
  if (typeof appLeft === 'string') {
    recordStatusAfterDockerStep(botId, 'running', (await getContainerIdsForBot(botId, instance.sanitizedName)) ?? undefined);
    const project = await projectAfter();
    logCollectors.get(botId).addLog(project === 'same'
      ? "[Start] The apply failed; the bot's containers were left as they were, and the change still waits"
      : project === 'changed'
        ? '[Start] The apply failed after recreating some of the project; it keeps running, and Start applies whatever is still pending'
        : '[Start] The apply failed; the project keeps running, and docker could not say whether any of its containers were recreated first', 'warning');
    if (project === 'same') restoreWebUiReadiness(botId, applyInPlace);
  } else if (appLeft === undefined) {
    logCollectors.get(botId).addLog("[Start] The apply failed, and docker could not say whether the bot's containers still run", 'warning');
  }
  return result;
}

/**
 * The restart of an app that docker left as it was while the text of a settings file waits. Under a Start its lane is written
 * first, so that a manager that stops in between brings the bot back; another operation has a record of its own for that.
 */
async function restartForFiles(botId: string, op: string | undefined, opts: StartOptions): Promise<LaneResult | { unrecorded: string }> {
  logCollectors.get(botId).addLog('[Start] The container of the bot was left as it was, and it reads its settings files when it starts; restarting it for the changed ones', 'info');
  const told = (result: LaneResult): LaneResult => (result.success || !result.unsure || result.text ? result
    : { ...result, text: `Can't confirm whether ${getBot(botId)?.displayName || botId} still runs: docker did not answer while it was stopped to use its changed settings files.` });
  if (op !== 'start') return told(await replaceApp(botId, opts));
  try {
    writeLane(botId, newLane('restart', true, worksOf(botId).find(w => w.kind === 'start') ?? null));
  } catch (err) {
    return { unrecorded: errorText(err) };
  }
  return told(await endingLane(botId, cleared => replaceApp(botId, { ...opts, cleared })));
}

/** The result of a start whose restart for the settings files could not be recorded, so that nothing was stopped. */
function filesNotApplied(botId: string, result: LaneResult, why: string): LaneResult {
  const left = 'the changed settings files (the bot has to restart to use them)';
  const text = `The bot is running, but these changes were not applied: ${left}. That restart did not begin, because the manager could not record it: ${why}. Apply or Restart to retry`;
  logCollectors.get(botId).addLog(`[Warning] ${text}`, 'warning');
  return { ...result, warning: joinTexts(result.warning, { text, why }), notApplied: [...(result.notApplied ?? []), left] };
}

/** Records the restart that ends a read-only setting the database's configuration does not hold; the start makes it. What could not be recorded, or null. */
async function oweWritableDatabase(instance: InstanceConfig): Promise<Unsaved | null> {
  const db = instance.fleetDb;
  if (!db) return null;
  // Imported here: dbLogin reaches this module through fleetReplication.
  const fence = await (await import('../instance/dbLogin')).readWriteFence({ container: db.containerName, user: db.user });
  if (!fence.ok || !fence.on || fence.persisted !== false) return null;
  try {
    markRestartOwed(instance.id, 'fleetDb', dbPin.READ_ONLY_REASON);
    return null;
  } catch (err) {
    const unsaved = unsavedBy('The database is READ-ONLY until its container restarts, and that restart could not be recorded', err);
    logCollectors.get(instance.id).addLog(`[Start] ${unsaved.text}`, 'warning');
    return unsaved;
  }
}

/** The deployed compose's database services the manager wrote, and its other services; null when the file cannot be read. */
function deployedServiceSplit(botId: string, composePath: string): { compose: any; companions: dbPin.Companion[]; apps: string[] } | null {
  const instance = getBot(botId);
  try {
    const compose = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON();
    const companions = instance ? dbPin.companionServices(compose, instance) : [];
    const keys = new Set(companions.map(c => c.key));
    return { compose, companions, apps: Object.keys(compose?.services ?? {}).filter(k => !keys.has(k)) };
  } catch {
    return null;
  }
}

/** Whether a compose file reads without an error and has a map of services. */
function namesServices(composePath: string): boolean {
  try {
    const doc = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8'));
    const services = doc.errors.length === 0 ? doc.toJSON()?.services : null;
    return !!services && typeof services === 'object' && !Array.isArray(services);
  } catch {
    return false;
  }
}

/** The services compose starts before this one: those it depends on, links to, or takes a namespace or volumes from. */
function servicesNeeded(svc: any): string[] {
  const deps = svc?.depends_on;
  const names = (list: unknown) => (Array.isArray(list) ? list : []).map(v => String(v).split(':')[0]);
  return [
    ...(Array.isArray(deps) ? deps.map(String) : Object.keys(deps ?? {})),
    ...['network_mode', 'ipc', 'pid'].flatMap(k => /^service:(.+)$/.exec(String(svc?.[k] ?? ''))?.[1] ?? []),
    ...names(svc?.links),
    ...names(svc?.volumes_from),
  ];
}

/** The services compose waits for, until they are healthy or have completed, before it starts this one. */
function servicesAwaited(svc: any): string[] {
  const deps = svc?.depends_on;
  if (!deps || Array.isArray(deps)) return [];
  return Object.keys(deps).filter(k => ['service_healthy', 'service_completed_successfully'].includes(deps[k]?.condition));
}

/** The services of a deployed compose that another one awaits until they completed: their containers may have ended. */
function completingServices(botId: string, composePath: string): string[] {
  const services = deployedServiceSplit(botId, composePath)?.compose?.services ?? {};
  return Object.keys(services).filter(k => Object.values<any>(services).some(s => servicesAwaited(s).includes(k) && s.depends_on[k].condition === 'service_completed_successfully'));
}

/** The limit on a CasaOS up that waits for a condition: long enough for compose to report an unhealthy service itself. */
const WAITING_UP_MS = 30 * 60_000;

/**
 * The up of an app lane. A project with database services the manager wrote brings them up first without
 * recreating a running one, recreates only one whose restart is owed, then brings the app's services up alone.
 * A service the manager built that already has a container comes up with fresh anonymous volumes, after the services it
 * needs and before the rest, so a recreated container never keeps the files of an earlier image; no other service's
 * anonymous volumes are renewed. A call with --no-deps waits for no condition of a service outside it, so when a service
 * has such a condition the calls only create the containers, and one last up starts them all in compose's own order.
 * Images that are not here are pulled before the first of several calls, so one that cannot be had fails the start while
 * the running container is still untouched.
 */
async function upProjectKeepingDatabase(botId: string, composePath: string, appName: string, casaos: boolean, emit: EmitFn, syncedPorts: Set<string>): Promise<void> {
  const progress = (msg: string, key?: string) => emit(`[Compose] ${msg}`, 'info', key);
  const split = deployedServiceSplit(botId, composePath);
  const waits = split?.apps.some(k => servicesAwaited(split.compose.services[k]).length > 0);
  const completes = completingServices(botId, composePath);
  const up = async (services?: string[], flags?: string[], verify = true) => {
    if (casaos) {
      const r = await casaosApi.deployApp(appName, composePath, progress, waits ? WAITING_UP_MS : undefined, { ...(services ? { services, flags, verify } : {}), ...(completes.length > 0 ? { completes } : {}) });
      if (!r.success) throw new Error(`Failed to deploy via docker compose: ${r.error || 'unknown error'}`);
    } else {
      await dockerClient.composeUp(composePath, appName, progress, services ? { services, flags } : {});
    }
  };
  const instance = getBot(botId);
  if (!split || !instance) {
    await up();
    return;
  }
  const { compose, companions, apps } = split;
  const built = apps.filter(k => isBuiltImage(instance, compose.services[k]?.image));
  const existing = built.length > 0 ? await dockerClient.listProjectContainers(appName) : [];
  const renewed = existing ? built.filter(k => existing.some(c => c.service === k)) : built;
  const upApps = async (restFlags: string[]) => {
    const steps: string[][] = [];
    const placed = new Set<string>();
    const place = (key: string) => {
      if (placed.has(key) || !apps.includes(key)) return;
      placed.add(key);
      servicesNeeded(compose.services[key]).forEach(place);
      const last = steps[steps.length - 1];
      if (last && renewed.includes(last[0]) === renewed.includes(key)) last.push(key);
      else steps.push([key]);
    };
    renewed.forEach(place);
    const rest = apps.filter(k => !placed.has(k));
    const calls = steps.map(services => ({ services, flags: renewed.includes(services[0]) ? ['--no-deps', '--renew-anon-volumes', '--remove-orphans'] : ['--no-deps', '--remove-orphans'] }));
    if (rest.length > 0) calls.push({ services: rest, flags: restFlags });
    if (calls.length > 1) {
      const pulled = apps.filter(k => !built.includes(k) && compose.services[k]?.image && !compose.services[k].build);
      const own = pulled.filter(k => !['missing', 'if_not_present'].includes(compose.services[k].pull_policy ?? 'missing'));
      const missing: string[] = [];
      const looked = pulled.filter(k => !own.includes(k));
      const resolved = looked.some(k => String(compose.services[k].image).includes('$')) ? await dockerClient.composeImages(composePath, appName) : null;
      for (const k of looked) if (await dockerClient.imageState(resolved?.[k] ?? String(compose.services[k].image)) !== 'exists') missing.push(k);
      if (missing.length > 0) await dockerClient.composePull(composePath, appName, missing, true, progress);
      if (own.length > 0) await dockerClient.composePull(composePath, appName, own, false, progress);
    }
    const createFirst = calls.some(c => c.services.some(k => servicesAwaited(compose.services[k]).some(n => !c.services.includes(n))));
    for (const [i, c] of calls.entries()) await up(c.services, createFirst ? [...c.flags, '--no-start'] : c.flags, !createFirst && i === calls.length - 1);
    if (createFirst) await up(apps, ['--no-recreate']);
  };
  if (companions.length === 0) {
    if (renewed.length === 0) await up();
    else await upApps(['--remove-orphans']);
    return;
  }
  const reasons = new Map<string, string[]>();
  const owe = (key: string, list: string[]) => reasons.set(key, [...new Set([...(reasons.get(key) ?? []), ...list])]);
  let labels = false;
  for (const c of companions) {
    if (c.owner) {
      const rec = instance[c.owner]!;
      if (rec.restartOwed) owe(c.key, rec.restartOwed.split(' and '));
      if (rec.definitionVersion === undefined) recordCompanionBestEffort(botId, c, { definitionVersion: dbPin.DB_DEFINITION_VERSION }, emit);
      else if (rec.definitionVersion < dbPin.DB_DEFINITION_VERSION) owe(c.key, [dbPin.DEFINITION_REASON]);
    } else {
      const stored = dbPin.definitionLabel(compose.services[c.key]);
      if (stored === undefined) {
        dbPin.setDefinitionLabel(compose.services[c.key], dbPin.DB_DEFINITION_VERSION);
        labels = true;
      } else if (stored < dbPin.DB_DEFINITION_VERSION) owe(c.key, [dbPin.DEFINITION_REASON]);
    }
  }
  const states = new Map<string, Awaited<ReturnType<typeof dbPin.containerState>>>();
  for (const c of companions) states.set(c.key, await dbPin.containerState(c.containerName));
  const portReasons = new Map<string, string>();
  const unknownPorts = new Map<string, string>();
  for (const c of companions) {
    if (!syncedPorts.has(c.key) || states.get(c.key) === 'missing') continue;
    const port = await portRestartReason(c.containerName, compose.services[c.key]);
    if (!port) continue;
    if ('error' in port) unknownPorts.set(c.key, port.error);
    else {
      portReasons.set(c.key, port.reason);
      owe(c.key, [port.reason]);
    }
  }
  for (const c of companions) {
    const error = unknownPorts.get(c.key);
    if (error === undefined) continue;
    const line = dbPin.unknownPortLine(c.containerName, error, states.get(c.key) === 'running', reasons.get(c.key)?.join(' and '));
    console.warn(line);
    emit(line, 'warning');
  }
  let pinned = false;
  for (const c of companions) {
    // Only a container this up creates or recreates takes the file's image; a kept one keeps its own.
    if (states.get(c.key) !== 'missing' && !reasons.has(c.key)) continue;
    const image = await pinDeployedCompanion(botId, c, emit);
    if (image) {
      compose.services[c.key].image = image;
      pinned = true;
    }
  }
  if (labels || pinned) rewriteComposeFile(composePath, YAML.stringify(compose, { lineWidth: 0 }));
  await up(companions.map(c => c.key), ['--no-deps', '--no-recreate'], false);
  for (const c of companions) {
    const why = reasons.get(c.key);
    if (!why) continue;
    if (states.get(c.key) !== 'missing') {
      const line = dbPin.restartLine(c.containerName, why.join(' and '));
      console.log(line);
      emit(line, 'warning');
      await up([c.key], ['--no-deps', '--force-recreate'], false);
    }
    const rec = c.owner ? instance[c.owner] : undefined;
    const ready = await dbPin.engineReady(c.containerName, dbPin.imageRepository(compose.services[c.key].image ?? c.image), { user: rec?.user, db: rec?.db }, { readyMs: START_DB_READY.deadlineMs, pauseMs: START_DB_READY.pauseMs, tryMs: START_DB_READY.tryMs });
    if (ready === false) {
      // A port reason is never stored: the deployed file already holds the new port.
      const left = why.filter(r => r !== portReasons.get(c.key));
      const line = `[Database] The database container ${c.containerName} did not answer within ${Math.round(START_DB_READY.deadlineMs / 1000)} seconds of its start${left.length > 0 ? `, so ${left.join(' and ')} stays owed and the next start restarts it again` : ''}`;
      console.warn(line);
      emit(line, 'warning');
      continue;
    }
    if (c.owner) clearOwedRestart(botId, c.owner, rec?.restartOwed);
    else {
      dbPin.setDefinitionLabel(compose.services[c.key], dbPin.DB_DEFINITION_VERSION);
      rewriteComposeFile(composePath, YAML.stringify(compose, { lineWidth: 0 }));
    }
  }
  await upApps(['--no-deps', '--remove-orphans']);
}

/**
 * Why an existing database container must be recreated for its published port: the port the container publishes for
 * 5432 differs from the one its deployed service names. The error when docker does not say what the container publishes.
 */
async function portRestartReason(containerName: string, svc: any): Promise<{ reason: string } | { error: string } | null> {
  const read = await dbPin.publishedPorts(containerName);
  if ('gone' in read) return null;
  if ('error' in read) return { error: read.error };
  const named = dbPin.filePorts(svc);
  if (named.join(',') === read.ports.join(',')) return null;
  const opened = named.find(p => !read.ports.includes(p));
  return { reason: dbPin.portReason(opened ?? read.ports[0], opened !== undefined) };
}

/**
 * The digest a deployed database service is pinned to before an up creates or recreates its container, written into
 * the record; null when the service already names a digest, is no database image, or no digest can be had (logged).
 */
async function pinDeployedCompanion(botId: string, c: dbPin.Companion, emit: EmitFn): Promise<string | null> {
  const repository = dbPin.imageRepository(c.image);
  if (!(dbPin.DB_REPOSITORIES as readonly string[]).includes(repository) || dbPin.isDigestRef(c.image)) return null;
  const rec = c.owner ? getBot(botId)?.[c.owner] : undefined;
  const pin = await dbPin.resolveCompanionImage({ recorded: rec?.image, containerName: c.containerName, tag: c.image });
  if (!pin.pinned) {
    emit(dbPin.unpinnedLine(c.containerName, c.image, pin.error), 'warning');
    return null;
  }
  if (rec?.image !== pin.image) recordCompanionBestEffort(botId, c, { image: pin.image }, emit);
  return pin.image;
}

/** Saves a database container's record during an up or a build. A refusal is logged and the operation goes on: at an up the app may be down already. */
function recordCompanionBestEffort(botId: string, c: dbPin.Companion, patch: CompanionRecordPatch, emit: EmitFn): void {
  if (!c.owner) return;
  try {
    updateCompanionRecord(botId, c.owner, patch);
  } catch (err) {
    emit(`[Database] The record of the database container ${c.containerName} could not be updated: ${errorText(err)}`, 'warning');
  }
}

async function startGitBot(instance: InstanceConfig, statusBefore: BotStatus, run: StartRun, commit?: string): Promise<LaneResult> {
  const botId = instance.id;
  const log = logCollectors.get(botId);

  const emit: EmitFn = (msg, type = 'info', key) => {
    console.log(`[Start ${botId}] ${forConsole(botId, msg)}`);
    log.addLog(msg, type, key);
  };
  let startUnrecorded: string | null = null;
  let unrecorded: string | null = null;
  const { notApplied } = run;
  const syncedPorts = new Set<string>();

  try {
    emit(`[Start] Starting ${instance.displayName}...`, 'system');

    const latestInstance = getBot(botId) || instance;
    const botDir = getBotDir(botId);

    const appName = resolveAppName(botId);
    const deploymentMode = await getDeploymentMode();
    const deployedComposePath = startedComposePath(botId, appName, deploymentMode);

    const noCompose = startBuildReason(botId, appName, deploymentMode);
    if (noCompose || (await builtImageMissing(latestInstance, deployedComposePath))) {
      const migrating = activeOps.get(botId) === 'migrate' ? getBot(botId)?.migrate : null;
      if (migrating && migrating.phase !== 'finishing') {
        emit(`[Start] ${MIGRATE_GATE.needsBuild}`, 'error');
        return { success: false, error: MIGRATE_GATE.needsBuild };
      }
      emit(`[Build] ${noCompose ?? 'The bot image is missing'}, running build first...`, 'info');
      const buildResult = await buildBotImpl(botId, { commit, forStart: true });
      if (!buildResult.success) {
        throw new Error(`Build failed: ${buildResult.error || 'unknown error'}`);
      }
      log.closeStep('done', 'build');
    }

    if (deploymentMode === 'casaos') {
      const composePath = resolveComposePath(botId, appName);

      // Sync env vars into compose before deploy (env changes after build)
      const envErr = syncComposeEnvVars(latestInstance, composePath, false, syncedPorts);
      if (envErr) notApplied.push(`environment variables (${envErr})`);
      try {
        await writeComposeEnvFile(appName, buildEffectiveEnv(latestInstance), (msg) => emit(msg, 'info'));
      } catch (err) {
        notApplied.push(`the .env file (${err instanceof Error ? err.message : String(err)})`);
      }

      // Re-apply edited config files so config changes made while stopped take
      // effect on start (mirrors the env re-sync above). Binds already exist from
      // the build, so this only rewrites the bind-mounted host files.
      run.files = await reapplyConfigFilesCasaOS(botId, appName, composePath, emit, run, instance);

      log.step('start');
      emit(`[Start] Starting containers (${appName})...`, 'info');
      startUnrecorded = recordStatusAfterDockerStep(botId, 'starting');

      await upProjectKeepingDatabase(botId, composePath, appName, true, emit, syncedPorts);

      await new Promise(resolve => setTimeout(resolve, 3000));

      emit('[PCS] Fixing post-deploy ownership...', 'info');
      await fixPostDeployOwnership(appName, (msg) => emit(msg, 'info'));

      let postInstallFailed = false;
      // The registry's hasBeenStarted rides the running stamp; this file keeps the fact when that stamp is refused.
      const postInstallMark = path.join(botDir, 'post-install.done');
      if (!latestInstance.hasBeenStarted && !fs.existsSync(postInstallMark)) {
        const composeContent = fs.readFileSync(composePath, 'utf-8');
        postInstallFailed = !(await executeInstallCommand('post', composeContent, (msg) => emit(msg, 'info')));
        if (!postInstallFailed) {
          try {
            fs.writeFileSync(postInstallMark, new Date().toISOString());
          } catch (err) {
            emit(`[Start] Could not write ${postInstallMark} (${err instanceof Error ? err.message : String(err)}); if the status below is not recorded either, the post-install command runs again at the next start`, 'warning');
          }
        }
      }

      const containerIds = await getContainerIdsForBot(botId, appName);
      unrecorded = recordStatusAfterDockerStep(botId, 'running', containerIds ?? undefined, !postInstallFailed);
      if (postInstallFailed) notApplied.push('the post-install command (it runs again at the next start)');
      emit(`[Done] Bot deployed (${containerCountText(containerIds)})`, 'success');
    } else {
      const composePath = path.join(botDir, 'docker-compose.yml');

      // Sync env into the compose (covers post-build env edits) + a .env file for
      // ${VAR} / env_file services, then deploy the full compose (multi-service).
      const envErr = syncComposeEnvVars(latestInstance, composePath, true, syncedPorts);
      if (envErr) notApplied.push(`environment variables (${envErr})`);
      const dotenvErr = writeDockerEnvFile(botDir, buildEffectiveEnv(latestInstance));
      if (dotenvErr) notApplied.push(`the .env file (could not be written: ${dotenvErr}; compose read the .env already there, if any)`);

      // Re-apply edited config files so changes made while stopped take effect.
      run.files = reapplyConfigFilesDocker(botId, botDir, composePath, emit, run, instance);

      // Re-assert ownership of manager-delivered files (written root) to the bot's
      // PUID:GID before the container starts; mirrors casaos fixPostDeployOwnership.
      fixDockerBotOwnership(botDir, (msg) => emit(msg, 'info'));

      log.step('start');
      emit(`[Start] Starting containers (${appName})...`, 'info');
      startUnrecorded = recordStatusAfterDockerStep(botId, 'starting');

      await upProjectKeepingDatabase(botId, composePath, appName, false, emit, syncedPorts);
      const verify = await dockerClient.verifyComposeProjectRunning(appName, 15000, undefined, completingServices(botId, composePath));
      if (!verify.allRunning) {
        throw new Error(`Containers did not reach running state: ${verify.problems.join('; ')}`);
      }

      const containerIds = await getContainerIdsForBot(botId, appName);
      unrecorded = recordStatusAfterDockerStep(botId, 'running', containerIds ?? undefined, true);
      emit(`[Done] Bot deployed (${containerCountText(containerIds)})`, 'success');
    }

    emit(`[Success] ${instance.displayName} is now running!`, 'success');
    return startedResult(emit, startUnrecorded, unrecorded, run);
  } catch (error) {
    const msg = String(error);
    emit(`[Error] Start failed: ${msg}`, 'error');
    emit('[Fatal] Start process terminated with error', 'error');
    console.error(`[ContainerManager] Failed to start instance ${botId}:`, forConsole(botId, error));
    await stampFailureFromDocker(botId, statusBefore);
    return { success: false, error: msg };
  }
}

/**
 * Config files for the start-path re-apply. A broken store skips the rewrite
 * loudly instead of rewriting real host configs to '': the previously
 * delivered files stay in place as the last-known-good config, so the start
 * can proceed. The build lanes, which author the host files fresh, refuse
 * instead (getConfigFilesStrict). Null: files that are on cannot be delivered.
 */
function reapplyableConfigFiles(botId: string, emit: EmitFn, notApplied: string[]): configFileManager.BotConfigFile[] | null {
  const { files, undecryptable, corrupt } = configFileManager.getConfigFilesWithStatus(botId);
  if (corrupt) {
    emit('[Config] The config-file store cannot be read (a copy of the damaged file is kept beside it as configFiles.json.corrupt-<time> when it could be read); keeping the previously delivered config files', 'warning');
    notApplied.push('config files (the config-file store cannot be read)');
    return null;
  }
  const enabled = files.filter(c => c.enabled !== false);
  const blocking = enabled.filter(f => undecryptable.includes(f.path));
  if (blocking.length > 0) {
    emit(`[Config] Stored config file bodies no longer decrypt (${blocking.map(f => f.path).join(', ')}); keeping the previously delivered config files`, 'warning');
    notApplied.push(`config files (${blocking.map(f => f.path).join(', ')} no longer decrypt)`);
    return null;
  }
  return enabled;
}

function noteUndelivered(report: DeliveryReport, emit: EmitFn, notApplied: string[]): void {
  if (report.unbound.length > 0) notApplied.push(`config files not mounted yet (press Build, then Restart, to mount): ${report.unbound.join(', ')}`);
  if (report.failed.length === 0) return;
  emit(`[Config] Warning: ${report.failed.length} config file(s) not re-applied: ${report.failed.join(', ')}`, 'warning');
  notApplied.push(`config files (${report.failed.length} not delivered: ${report.failed.join(', ')})`);
}

/** Whether every file of the report is in the place the container reads it from. */
const allDelivered = (report: DeliveryReport): boolean => report.failed.length === 0 && report.unbound.length === 0;

/** `left`: what a start tells of mounts added, removed or flipped since the last build; null when they match. `unread`: why that cannot be told. A start never edits the compose. */
function mountsLeft({ instance, files, unreadable, filesRead, hasFilesStore }: BotStores): { left: string | null; unread: string | null } {
  if (!filesRead) return { left: null, unread: FILES_STORE_UNREAD };
  const told = (left: string | null) => ({ left, unread: null });
  let built: string[] | null;
  try { built = configFileManager.getBuiltMounts(instance.id); } catch (err) {
    return told(`config file mounts (can't confirm they match the last build: ${err instanceof Error ? err.message : String(err)}; press Build, then Restart)`);
  }
  if (built === null) return told(hasFilesStore ? 'config file mounts (no record of the mounts the last build authored; press Build, then Restart, to be sure)' : null);
  if (!configFileManager.mountsMatch(built, files, unreadable)) return told('config file mounts changed since the last build (press Build, then Restart)');
  const lost = configFileManager.mountsUnread(built, files, unreadable);
  return { left: null, unread: lost.length > 0 ? `the stored text of ${lost.join(', ')} no longer decrypts` : null };
}

/**
 * What a start in this mode leaves out because only a build brings it in, and the settings that are saved only in part.
 * No name stands in two entries. `unread`: what cannot be confirmed, a sentence for each fact.
 */
function leftToBuild(botId: string, mode: DeploymentMode): { entries: LeftEntry[]; unread: string[]; databaseLeft: boolean } {
  const stores = storesOf(botId);
  if (!stores) return { entries: [], unread: registryFault() ? [`can't confirm that every saved change is in use: ${brokenRegistryError().message}`] : [], databaseLeft: false };
  const facts = buildFactsOf(stores, mode);
  const { apart } = apartIn(stores);
  const entries: LeftEntry[] = [];
  const list = (reason: LeftEntry['reason'], names: string[], tell: LeftEntry['tell']) => { if (names.length > 0) entries.push({ reason, names, tell }); };
  if (!('notCompared' in facts)) listDifferences(facts, apart, entries, list);
  list('saved', apart.filter(key => key in stores.vars), names => `${names.join(', ')}, saved only in part (save them again)`);
  // The Env screen lists what the env store has, so it cannot remove a setting that is on the record alone.
  list('removed', apart.filter(key => !(key in stores.vars)), names => `${names.join(', ')}, removed only in part (add them on the Env screen and save, then remove them there)`);
  // Without the mark nobody was told of a change that a build could hold.
  const noRecord = !('notCompared' in facts) && !facts.built && isMarked(stores.instance);
  return { entries, unread: noRecord ? [...facts.unread, NO_BUILD_RECORD] : facts.unread, databaseLeft: !('notCompared' in facts) && leavesDatabase(facts) };
}

/** The start gave the app its new data place, and only the service that it left stays until a build. */
const leavesDatabase = ({ place }: BuildFacts): boolean => place.deployed && !place.wanted && !place.joinCode;

/** Adds an entry for each reason of these facts that a start names. */
function listDifferences(facts: BuildFacts, apart: string[], entries: LeftEntry[], list: (reason: LeftEntry['reason'], names: string[], tell: LeftEntry['tell']) => void): void {
  const press = '(press Build, then Restart)';
  const texts: Record<Exclude<BuildReason, 'names' | 'files'>, string | null> = {
    mounts: facts.mounts,
    web: `who can open the web page ${press}`,
    source: `the changed source ${press}`,
    site: `the dev site ${press}`,
    place: leavesDatabase(facts) ? null : `where the bot keeps its data ${press}`,
    unbuilt: null,
  };
  for (const reason of buildReasons(facts)) {
    // A setting that is saved only in part has to be saved again before a build can bring it in.
    if (reason === 'names') list(reason, facts.names.filter(name => !apart.includes(name)), names => `${names.join(', ')} in the compose file ${press}`);
    else if (reason === 'files') list(reason, facts.files, names => `the repository's own text of ${names.join(', ')} ${press}`);
    else {
      const text = texts[reason];
      if (text !== null) entries.push({ reason, names: [], tell: () => text });
    }
  }
}

/** Names what a start leaves to a build. What cannot be confirmed is told at its end (withLeftSince). */
function noteLeftToBuild(botId: string, mode: DeploymentMode, emit: EmitFn, run: StartRun): void {
  run.mode = mode;
  const left = leftToBuild(botId, mode);
  if (left.databaseLeft) emit("[Database] The settings name another place for the data than the bot's own database, whose service is still in the compose file. A Build takes it out.", 'info');
  run.left = left.entries;
  run.notApplied.push(...left.entries.map(({ names, tell }) => tell(names)));
}

/** What `now` has and the start had not listed `before`: an entry without a list by its reason, any other by its names. */
function entriesSince(before: LeftEntry[], now: LeftEntry[]): string[] {
  const listed = new Set(before.flatMap(({ names }) => names));
  return now.flatMap(({ reason, names, tell }) => {
    const fresh = names.filter(name => !listed.has(name));
    return (names.length > 0 ? fresh.length > 0 : !before.some(entry => entry.reason === reason)) ? [tell(fresh)] : [];
  });
}

/** The result of a start with what was saved while it ran and only a build brings in, and what cannot be confirmed. No await between this and saveStartEnd, so that no save comes between them. */
function withLeftSince(botId: string, run: StartRun, result: LaneResult): LaneResult {
  if (!run.mode) return result;
  const { entries, unread } = leftToBuild(botId, run.mode);
  const since = entriesSince(run.left ?? [], entries);
  const listed = since.length > 0 ? [`The bot is running, but these changes were saved while it started and were not applied: ${since.join('; ')}`] : [];
  const warnings = [...listed, ...unread];
  if (warnings.length === 0) return result;
  for (const warning of warnings) logCollectors.get(botId).addLog(`[Warning] ${warning}`, 'warning');
  return {
    ...result, warning: warnings.reduce<string | undefined>(joinTexts, result.warning),
    ...(since.length > 0 ? { notApplied: [...(result.notApplied ?? []), ...since], listed: [...(result.listed ?? []), ...listed] } : {}), ...(unread.length > 0 ? { unconfirmed: unread } : {}),
  };
}

/** Store the config file mounts of the compose just deployed, for mountsLeft at the next start; outside as mountKeys takes it. */
function recordBuiltMounts(botId: string, configFiles: configFileManager.BotConfigFile[], emit: EmitFn, outside: Iterable<string> = []): void {
  try { configFileManager.setBuiltMounts(botId, configFileManager.mountKeys(configFiles, outside)); }
  catch (err) {
    emit(`[Config] Warning: could not record the config file mounts of this build (${err}); the next start can't confirm they are current`, 'warning');
    // The record on disk describes the compose this build replaced.
    try { configFileManager.clearBuiltMounts(botId); } catch (clearErr) {
      emit(`[Config] Warning: the record of the build before could not be removed (${clearErr}); the next start may compare the config file mounts with it`, 'warning');
    }
  }
}

/** True for a file that holds the repository's own text at a path the bot's service binds from outside its folder, from a source not known to be missing: that bind stays. */
function leftToRepoBind(f: configFileManager.BotConfigFile, outside: Map<string, boolean>): boolean {
  return outside.get(f.path) === true && configFileManager.isRepoText(f);
}

/** The stored files a start writes again, the ones the last build left to the repository's bind marked. */
function redeliverableFiles(composeContent: string, files: configFileManager.BotConfigFile[], botFolder: string, localBotDir: string, emit: EmitFn): Array<configFileManager.BotConfigFile & { leftToRepo: boolean }> {
  const outside = outsideConfigBinds(composeContent, files.map(f => f.path), botFolder, localBotDir);
  const marked = files.map(f => ({ ...f, leftToRepo: leftToRepoBind(f, outside) }));
  const count = marked.filter(f => !f.leftToRepo).length;
  if (count > 0) emit(`[Config] Re-applying ${count} config file(s)`, 'info');
  return marked;
}

/** Whether the files of this fingerprint, null for none, may be written (staleFilesInUse); a start that may not goes on with the ones on the host. */
function mayRedeliver(botId: string, print: string | null, emit: EmitFn, notApplied: string[]): boolean {
  const refused = staleFilesInUse(botId, record => (record?.print ?? null) === print);
  if (refused === null) return true;
  emit(`[Config] Kept the settings files delivered before: the manager could not record that they change (${refused})`, 'warning');
  notApplied.push(`config files (not written, because the manager could not record that they change: ${refused})`);
  return false;
}

/** Writes the stored settings files again, and names what the start leaves to a build. `before`: the bot when the start began. */
async function reapplyConfigFilesCasaOS(botId: string, appName: string, composePath: string, emit: EmitFn, run: StartRun, before: InstanceConfig): Promise<Delivery> {
  const { notApplied } = run;
  noteLeftToBuild(botId, 'casaos', emit, run);
  const cfgFiles = reapplyableConfigFiles(botId, emit, notApplied);
  if (!cfgFiles) return { print: null, all: false };
  const print = configFileManager.fingerprintOf(cfgFiles);
  if ((print !== null || before.filesInUse !== undefined) && !mayRedeliver(botId, print, emit, notApplied)) return { print: null, all: false };
  if (print === null) return { print, all: true };
  const report = newDeliveryReport();
  let threw = false;
  try {
    const compose = fs.readFileSync(composePath, 'utf-8');
    const files = redeliverableFiles(compose, cfgFiles, casaosBotDir(appName), casaosBotDir(appName), emit);
    await redeliverConfigFiles(compose, appName, files, (msg) => emit(msg, 'info'), report, configFileManager.getDeliveredOverrides(botId));
  } catch (err) {
    threw = true;
    emit(`[Config] Warning: could not re-apply config files: ${err}`, 'warning');
    notApplied.push(`config files (${err})`);
  }
  noteUndelivered(report, emit, notApplied);
  addDeliveredOverrides(botId, report, 'casaos', emit);
  return { print, all: !threw && allDelivered(report) };
}

/** As reapplyConfigFilesCasaOS. */
function reapplyConfigFilesDocker(botId: string, botDir: string, composePath: string, emit: EmitFn, run: StartRun, before: InstanceConfig): Delivery {
  const { notApplied } = run;
  noteLeftToBuild(botId, 'docker', emit, run);
  const cfgFiles = reapplyableConfigFiles(botId, emit, notApplied);
  if (!cfgFiles) return { print: null, all: false };
  const print = configFileManager.fingerprintOf(cfgFiles);
  if (print !== null && !fs.existsSync(composePath)) return { print, all: false };
  if ((print !== null || before.filesInUse !== undefined) && !mayRedeliver(botId, print, emit, notApplied)) return { print: null, all: false };
  if (print === null) return { print, all: true };
  const report = newDeliveryReport();
  let threw = false;
  try {
    const compose = fs.readFileSync(composePath, 'utf-8');
    const hostBotDir = hostBotDirFor(botId);
    const files = redeliverableFiles(compose, cfgFiles, hostBotDir, botDir, emit);
    redeliverDockerConfigFiles(compose, botDir, hostBotDir, files, report, configFileManager.getDeliveredOverrides(botId), (msg) => emit(msg, 'info'));
  } catch (err) {
    threw = true;
    emit(`[Config] Warning: could not re-apply config files: ${err}`, 'warning');
    notApplied.push(`config files (${err})`);
  }
  noteUndelivered(report, emit, notApplied);
  addDeliveredOverrides(botId, report, 'docker', emit);
  return { print, all: !threw && allDelivered(report) };
}

// A compose written before the log caps existed gets them on its next start; the file is rewritten only when a cap
// was added, and keeps the mode it has.
function capComposeFileLogs(composePath: string): void {
  if (!fs.existsSync(composePath)) return;
  try {
    const compose = YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON();
    const services = compose?.services;
    if (!services || typeof services !== 'object') return;
    const before = JSON.stringify(services);
    capServiceLogs(services);
    if (JSON.stringify(services) !== before) rewriteComposeFile(composePath, YAML.stringify(compose, { lineWidth: 0 }));
  } catch (err) {
    console.warn(`[ContainerManager] Failed to cap container logs in compose: ${err}`);
  }
}

async function startDockerImageBot(instance: InstanceConfig, statusBefore: BotStatus, run: StartRun): Promise<LaneResult> {
  const botId = instance.id;
  const log = logCollectors.get(botId);

  const emit: EmitFn = (msg, type = 'info', key) => {
    console.log(`[Start ${botId}] ${forConsole(botId, msg)}`);
    log.addLog(msg, type, key);
  };

  if (!instance.imageRef) {
    return { success: false, error: 'imageRef is required for docker-image source type' };
  }
  let startUnrecorded: string | null = null;
  let unrecorded: string | null = null;
  const { notApplied } = run;
  const syncedPorts = new Set<string>();

  try {
    emit(`[Start] Starting ${instance.displayName}...`, 'system');
    const botDir = getBotDir(botId);

    const appName = resolveAppName(botId);
    const deploymentMode = await getDeploymentMode();

    const noCompose = startBuildReason(botId, appName, deploymentMode);
    if (noCompose) {
      emit(`[Build] ${noCompose}, running build first...`, 'info');
      const buildResult = await buildBotImpl(botId, { forStart: true });
      if (!buildResult.success) {
        return { success: false, error: `Build failed: ${buildResult.error || 'unknown error'}` };
      }
      log.closeStep('done', 'build');
    }

    if (deploymentMode === 'casaos') {
      const composePath = resolveComposePath(botId, appName);
      capComposeFileLogs(composePath);

      const latestInstance = getBot(botId) || instance;
      const envErr = syncComposeEnvVars(latestInstance, composePath, false, syncedPorts);
      if (envErr) notApplied.push(`environment variables (${envErr})`);
      try {
        await writeComposeEnvFile(appName, buildEffectiveEnv(latestInstance), (msg) => emit(msg, 'info'));
      } catch (err) {
        notApplied.push(`the .env file (${err instanceof Error ? err.message : String(err)})`);
      }

      log.step('start');
      emit(`[Start] Starting containers (${appName})...`, 'info');
      startUnrecorded = recordStatusAfterDockerStep(botId, 'starting');

      // Re-apply edited config files so config changes take effect on start.
      run.files = await reapplyConfigFilesCasaOS(botId, appName, composePath, emit, run, instance);

      await upProjectKeepingDatabase(botId, composePath, appName, true, emit, syncedPorts);

      await new Promise(resolve => setTimeout(resolve, 3000));
      emit('[PCS] Fixing post-deploy ownership...', 'info');
      await fixPostDeployOwnership(appName, (msg) => emit(msg, 'info'));

      const containerIds = await getContainerIdsForBot(botId, appName);
      unrecorded = recordStatusAfterDockerStep(botId, 'running', containerIds ?? undefined, true);
      emit(`[Done] Bot deployed (${containerCountText(containerIds)})`, 'success');
    } else {
      const composePath = path.join(botDir, 'docker-compose.yml');
      const latestInstance = getBot(botId) || instance;
      const envErr = syncComposeEnvVars(latestInstance, composePath, true, syncedPorts);
      if (envErr) notApplied.push(`environment variables (${envErr})`);
      const dotenvErr = writeDockerEnvFile(botDir, buildEffectiveEnv(latestInstance));
      if (dotenvErr) notApplied.push(`the .env file (could not be written: ${dotenvErr}; compose read the .env already there, if any)`);

      run.files = reapplyConfigFilesDocker(botId, botDir, composePath, emit, run, instance);

      // Re-assert ownership of manager-delivered files (written root) to the bot's
      // PUID:GID before the container starts; mirrors casaos fixPostDeployOwnership.
      fixDockerBotOwnership(botDir, (msg) => emit(msg, 'info'));
      log.step('start');
      emit(`[Start] Starting containers (${appName})...`, 'info');
      startUnrecorded = recordStatusAfterDockerStep(botId, 'starting');
      await upProjectKeepingDatabase(botId, composePath, appName, false, emit, syncedPorts);
      const verify = await dockerClient.verifyComposeProjectRunning(appName, 15000, undefined, completingServices(botId, composePath));
      if (!verify.allRunning) {
        throw new Error(`Containers did not reach running state: ${verify.problems.join('; ')}`);
      }
      const containerIds = await getContainerIdsForBot(botId, appName);
      unrecorded = recordStatusAfterDockerStep(botId, 'running', containerIds ?? undefined, true);
      emit(`[Done] Bot deployed (${containerCountText(containerIds)})`, 'success');
    }

    emit(`[Success] ${instance.displayName} is now running!`, 'success');
    return startedResult(emit, startUnrecorded, unrecorded, run);
  } catch (error) {
    const msg = String(error);
    emit(`[Error] Start failed: ${msg}`, 'error');
    emit('[Fatal] Start process terminated with error', 'error');
    console.error(`[ContainerManager] Failed to start docker-image instance ${botId}:`, forConsole(botId, error));
    await stampFailureFromDocker(botId, statusBefore);
    return { success: false, error: msg };
  }
}

// ─── Container ID Resolution ───

/**
 * Ownership by label first, name shapes last: name.startsWith(appName) is
 * substring matching, so "fmdbworker" would claim "fmdbworker2app". A bot-id
 * or compose-project label is authoritative either way it points; the name
 * arms remain only for containers from before either label was stamped.
 */
function ownedBotContainers(containers: ContainerInfo[], botId: string, appName: string): ContainerInfo[] {
  return containers.filter(c => {
    if (c.botId) return c.botId === botId;
    if (c.project) return c.project === appName || c.project === `bot-${botId}`;
    return c.name.startsWith(appName) || c.name.includes(`-${botId}-`);
  });
}

/** The bot's container ids; null when docker did not answer the listing. */
async function getContainerIdsForBot(botId: string, appName: string): Promise<string[] | null> {
  const containers = await dockerClient.listBotContainers();
  return containers && ownedBotContainers(containers, botId, appName).map(c => c.id);
}

// ─── Stop ───

/** Ends the mark of a lane's stop for a stop of the bot; the refusal when that cannot be saved. */
function laneStopRefusal(botId: string): LaneResult | null {
  try {
    clearLaneStop(botId);
    return null;
  } catch (err) {
    return { success: false, error: `The stop could not be recorded, so nothing was stopped: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Stop under the 'stop' op; a bot whose status is not running is stopped when docker runs its container. `keepDatabase`:
 * the container of its recorded database, main or live copy, is left as it is. `withDatabase`: that container is stopped
 * also when nothing else of the bot runs. `onlyStopped`, beside it: nothing is stopped when a part of the bot runs.
 */
export async function stopBot(botId: string, opts: StepOption & { keepDatabase?: true; withDatabase?: true; onlyStopped?: true } = {}): Promise<LaneResult> {
  const stop = async (emit?: EmitFn, onFound?: () => void): Promise<LaneResult> => {
    const unrecorded = opts.withDatabase ? null : laneStopRefusal(botId);
    if (unrecorded) return unrecorded;
    const lane = getBot(botId)?.lane;
    const result = await thenRead(botId, stopBotImpl(botId, emit, {
      onFound, withDatabase: opts.withDatabase, onlyStopped: opts.onlyStopped, ...(opts.keepDatabase ? { keep: 'database' } : {}), ...(opts.step ? {} : { tellDatabase: true }),
    }));
    if (result.success) return withWarning(result, clearFinishedLane(botId, lane));
    if (result.error !== NOT_RUNNING && result.refused !== 'stopped') return result;
    const uncleared = clearFinishedLane(botId, lane);
    return uncleared ? { ...result, warning: uncleared.text } : result;
  };
  const result = await withBotOp(botId, 'stop', work => {
    if (!work) return stop();
    // Its lines are for its file alone: the build log of the bot stays that of the operation before.
    const log = new LogCollector(botId);
    return runWork(work, log, () => stop((msg, type, key) => log.addLog(msg, type, key), () => recordOpWork(work)));
  }, { refused: (error): LaneResult => ({ success: false, error: opts.step ? noBotText() : error }), asWork: !opts.step, endsWait: 'stop' });
  return withoutInnerFields(result);
}

/** Build for the holder of this instance's op lock under op; refuses when it is not held. */
export async function buildBotInOp(botId: string, op: string, opts: BuildOptions = {}): Promise<BuildResult> {
  if (activeOps.get(botId) !== op) return { success: false, error: `the build must run under the '${op}' operation, which is not held` };
  return buildPreflightRefusal(botId) ?? await buildBotImpl(botId, opts);
}

/**
 * Start for a caller that already holds this instance's op lock under op (withExternalBotOp); refuses when it does not.
 * `commit`: what it builds when the image or the compose file is gone. `order`: the time of an order Running that is given
 * first; an app that ran is then started in place. Under the lock of a chain the result keeps its inner fields.
 */
export async function startBotInOp(botId: string, op: string, { commit, order }: { commit?: string; order?: string } = {}): Promise<LaneResult> {
  if (activeOps.get(botId) !== op) return { success: false, error: `the start must run under the '${op}' operation, which is not held` };
  const answer = (result: LaneResult) => (chainRules.has(op) ? result : withoutInnerFields(result));
  let ordered: LaneResult | undefined;
  if (order !== undefined) {
    const { end, ran } = await orderRunning(botId, op, 'start', { app: 'start', commit, at: order });
    if (!ran) return answer(end);
    logCollectors.get(botId).closeStep(end.order ? 'failed' : 'done', 'ready');
    ordered = end;
  }
  const started = await startBotImpl(botId, { migrateLane: op === 'migrate', commit });
  return answer(ordered?.order ? { ...started, order: ordered.order } : started);
}

/** The build a start makes when it finds no compose file, for the holder of the op lock that starts the database from that file first; null when none is needed. `commit`: as startBotInOp. */
export async function buildForStartInOp(botId: string, op: string, { commit }: { commit?: string } = {}): Promise<LaneResult | null> {
  if (activeOps.get(botId) !== op) return { success: false, error: `the build must run under the '${op}' operation, which is not held` };
  const log = logCollectors.get(botId);
  try {
    const why = startBuildReason(botId, resolveAppName(botId), await getDeploymentMode());
    if (!why) return null;
    const line = `[Build] ${why}, running build first...`;
    console.log(`[Start ${botId}] ${line}`);
    log.addLog(line, 'info');
    const built = await buildBotImpl(botId, { commit, forStart: true });
    log.closeStep(built.success ? 'done' : 'failed');
    return built.success ? { success: true } : { success: false, error: `Build failed: ${built.error || 'unknown error'}` };
  } catch (err) {
    return { success: false, error: errorText(err) };
  }
}

/** Stop for a caller that already holds this instance's op lock under op (withExternalBotOp); refuses when it does not. */
export async function stopBotInOp(botId: string, op: string): Promise<LaneResult> {
  if (activeOps.get(botId) !== op) return { success: false, error: `the stop must run under the '${op}' operation, which is not held` };
  endOnlineWait(botId, 'stop');
  const lane = getBot(botId)?.lane;
  const result = await stopBotImpl(botId);
  return withoutInnerFields(result.success ? withWarning(result, clearFinishedLane(botId, lane)) : result);
}

/**
 * The stop and the start inside a Restart (replaceApp) for a caller that already holds this instance's op lock under op;
 * refuses when it does not, and before it stops anything when the start would be refused. `commit`: as startBotInOp. Under
 * the lock of a chain the result keeps its inner fields.
 */
export async function replaceAppInOp(botId: string, op: string, { commit }: { commit?: string } = {}): Promise<LaneResult> {
  if (activeOps.get(botId) !== op) return { success: false, error: `the restart must run under the '${op}' operation, which is not held` };
  const refusal = startRefusal(botId);
  if (refusal) return refusal;
  endOnlineWait(botId, 'stop');
  logCollectors.get(botId).step('stop');
  const result = await replaceApp(botId, { commit });
  return chainRules.has(op) ? result : withoutInnerFields(result);
}

export const STOP_UNSEEN = 'Docker did not say whether the bot runs, so nothing was stopped';
const NOT_RUNNING = 'Bot is not running';

/**
 * `onFound`: called when there is something to stop, before anything is. `keep`: 'companions' leaves every database
 * service the manager wrote as it is, 'database' the recorded databases alone. `tellDatabase`: the result says what docker
 * shows of the recorded database afterwards. `withDatabase`, `onlyStopped`: as stopBot has them.
 */
async function stopBotImpl(botId: string, emit?: EmitFn, opts: { keep?: 'companions' | 'database'; tellDatabase?: boolean; withDatabase?: boolean; onlyStopped?: boolean; onFound?: () => void } = {}): Promise<LaneResult> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotText() };
  const databases = [...standaloneNames(instance)];
  const deployedPath = resolveComposePath(botId, resolveAppName(botId));
  // A file that does not read names no service to remove, and a compose down of it takes the database too.
  const lost = !fs.existsSync(deployedPath) || (opts.keep === 'database' && databases.length > 0 && !namesServices(deployedPath));
  let listed: string[] | null = null;
  if (instance.status !== 'running' || lost || opts.onlyStopped) {
    listed = await liveForStop(instance);
    if (listed === null) return { success: false, error: STOP_UNSEEN };
    if (opts.onlyStopped && listed.length > 0) return { success: false, refused: 'running', error: `Docker runs ${listed.join(', ')} for this bot now, so nothing was stopped` };
    if (opts.withDatabase && listed.length === 0 && databases.length > 0) return stopDatabaseAlone(instance, databases, deployedPath, emit, opts.onFound);
    if ((instance.status !== 'running' || opts.onlyStopped) && listed.length === 0) return { success: false, error: NOT_RUNNING };
  }
  if (instance.status !== 'running' && listed) {
    const line = `[Stop] ${instance.displayName}: the status reads ${instance.status}, but docker runs ${listed.join(', ')}; stopping the bot`;
    console.log(line);
    emit?.(line, 'info');
  }
  // Running starts the bot while the mark stands, so only a stop of a part of the bot ends it.
  const unrecordedStop = opts.withDatabase ? laneStopRefusal(botId) : null;
  if (unrecordedStop) return unrecordedStop;

  opts.onFound?.();
  try {
    updateBotStatus(botId, 'stopping');

    const deploymentMode = await getDeploymentMode();
    const appName = resolveAppName(botId);
    emit?.(`[Stop] Stopping containers (${appName})...`, 'info');
    let downError: string | null = null;
    let composeDownRan = false;
    let keptNames: string[] | null = null;
    let removedApps: string[] = [];
    // A Restart removes only the app's containers: the database services the manager wrote keep running.
    const keptCompanions = (composePath: string): { apps: string[] } | null => {
      if (!opts.keep || (opts.keep === 'database' && databases.length === 0)) return null;
      const split = deployedServiceSplit(botId, composePath);
      if (!split || (opts.keep === 'companions' && split.companions.length === 0)) return null;
      const stopped = opts.keep === 'database' ? split.companions.filter(c => !c.owner).map(c => c.key) : [];
      keptNames = opts.keep === 'database' ? databases : split.companions.map(c => c.containerName);
      removedApps = [...split.apps, ...stopped];
      const one = keptNames.length === 1;
      emit?.(`[Stop] Removing the bot's containers (${removedApps.join(', ')}); the database container${one ? '' : 's'} ${keptNames.join(', ')} ${opts.keep === 'database' ? `${one ? 'is' : 'are'} left as ${one ? 'it is' : 'they are'}` : `keep${one ? 's' : ''} running`}`, 'info');
      return { apps: removedApps };
    };

    if (lost) {
      downError = await stopContainersByName(botId, [...listed!, ...(opts.keep ? [] : databases)]);
    } else {
      composeDownRan = true;
      downError = await takeProjectDown(botId, deploymentMode, deployedPath, emit, keptCompanions);
    }

    let survivors: string[] | undefined;
    if (listed || (opts.tellDatabase && databases.length > 0)) {
      const ofProject = !listed;
      // A lost compose file leaves a step no other look at the databases it stopped by name.
      const withDatabases = lost && !opts.keep && !opts.tellDatabase;
      const appsLeft = async () => {
        const names = ofProject ? await runningInProject(appName) : await liveForStop(instance, withDatabases);
        const kept: string[] = [...(keptNames ?? []), ...(withDatabases ? [] : databases)];
        return names && names.filter(n => !kept.includes(n));
      };
      let after = await appsLeft();
      // A stop of both whose compose down failed keeps the bot as running, so that Stop can be pressed again.
      if (after && after.length > 0 && composeDownRan && (listed || opts.keep)) {
        downError = await stopContainersByName(botId, after) ?? downError;
        after = await appsLeft();
      }
      survivors = after ?? undefined;
    } else {
      survivors = keptNames ? await runningServiceContainerIds(appName, removedApps) : await runningProjectContainerIds(appName);
    }
    if (survivors === undefined && downError !== null) {
      const unrecorded = recordStatusAfterDockerStep(botId, 'running');
      const error = `The stop failed (${downError}) and docker could not confirm whether the containers still run${unrecorded ? `; the status could not be recorded: ${unrecorded}` : ''}`;
      emit?.(`[Stop] ${error}`, 'error');
      return { success: false, error, unsure: true };
    }
    if (survivors && survivors.length > 0) {
      const unrecorded = recordStatusAfterDockerStep(botId, 'running', (await getContainerIdsForBot(botId, appName)) ?? undefined);
      const error = `The stop failed: ${survivors.length} container${survivors.length === 1 ? '' : 's'} of the project still run${downError ? ` (${downError})` : ''}${unrecorded ? `; the status could not be recorded: ${unrecorded}` : ''}`;
      emit?.(`[Stop] ${error}`, 'error');
      return { success: false, error };
    }
    const end: LaneResult = survivors && opts.tellDatabase ? await databaseAfterStop(instance, databases, !!opts.keep) : { success: true };
    const unrecorded = recordStatusAfterDockerStep(botId, 'stopped', []);
    if (survivors === undefined) {
      const warning = `The stop finished, but docker could not confirm that no container still runs${unrecorded ? `; the status could not be recorded: ${unrecorded}` : ''}`;
      emit?.(`[Stop] Warning: ${warning}`, 'warning');
      return { success: true, warning, unsure: true };
    }
    emit?.('[Stop] Containers stopped', 'info');
    if (end.error) emit?.(`[Stop] ${end.error}`, 'error');
    if (end.warning) emit?.(`[Stop] Warning: ${end.warning}`, 'warning');
    if (unrecorded) {
      const warning = `The containers were stopped, but the status could not be recorded: ${unrecorded}`;
      emit?.(`[Stop] Warning: ${warning}`, 'warning');
      return end.success ? { ...end, warning: end.warning ? `${end.warning}. ${warning}` : warning } : { ...end, error: `${end.error}; the status could not be recorded: ${unrecorded}` };
    }
    return end;
  } catch (error) {
    console.error(`[ContainerManager] Failed to stop instance ${botId}:`, forConsole(botId, error));
    await stampFailureFromDocker(botId, 'running');
    return { success: false, error: String(error) };
  }
}

/** `docker stop` of each container by its exact name; the last error, null when none failed. */
async function stopContainersByName(botId: string, names: string[]): Promise<string | null> {
  let failed: string | null = null;
  for (const name of names) {
    try {
      await dockerClient.stopContainer(name);
    } catch (err) {
      failed = err instanceof Error ? err.message : String(err);
      console.warn(`[ContainerManager] Failed to stop container ${name}:`, forConsole(botId, err));
    }
  }
  return failed;
}

/** The project's compose down, or with an answer of `keptOf` the removal of its `apps` alone; the error, null when it did not fail. */
async function takeProjectDown(botId: string, mode: Awaited<ReturnType<typeof getDeploymentMode>>, deployedPath: string, emit?: EmitFn, keptOf: (composePath: string) => { apps: string[] } | null = () => null): Promise<string | null> {
  const appName = resolveAppName(botId);
  if (mode === 'casaos') {
    const kept = keptOf(deployedPath);
    const onLine = emit ? (msg: string, key?: string) => emit(`[Compose] ${msg}`, 'info', key) : undefined;
    const downResult = kept
      ? await casaosApi.composeRemoveServices(appName, deployedPath, kept.apps, onLine)
      : await casaosApi.composeDown(appName, deployedPath, onLine);
    if (downResult.success) return null;
    console.warn(`[ContainerManager] Compose down failed for ${appName}: ${forConsole(botId, downResult.error)}`);
    emit?.(`[Stop] Warning: compose down failed: ${downResult.error}`, 'warning');
    return String(downResult.error);
  }
  const own = path.join(getBotDir(botId), 'docker-compose.yml');
  const composePath = fs.existsSync(own) ? own : deployedPath;
  try {
    const kept = keptOf(composePath);
    if (kept) await dockerClient.composeRemoveServices(composePath, appName, kept.apps);
    else await dockerClient.composeDown(composePath, appName);
    return null;
  } catch (err) {
    console.warn(`[ContainerManager] compose down failed for ${appName}:`, forConsole(botId, err));
    emit?.(`[Stop] Warning: compose down failed: ${err}`, 'warning');
    return err instanceof Error ? err.message : String(err);
  }
}

/** Docker's answer about each recorded database container, by its exact name; the main is the first one. */
async function readDatabases(databases: string[]): Promise<DatabaseRead[]> {
  const reads: DatabaseRead[] = [];
  for (const container of databases) reads.push({ container, up: await containerRunningExact(container) });
  return reads;
}

/** The value for the list: the main's, and the copy's while the main does not run. */
const databaseUpOf = ([main, copy]: DatabaseUp[]): DatabaseUp => (main === false && copy !== undefined ? copy : main);

/**
 * The stop of the recorded databases of a bot of which docker shows no other part. The bot's status is not written,
 * since no part of the bot stops.
 */
async function stopDatabaseAlone(instance: InstanceConfig, databases: string[], deployedPath: string, emit?: EmitFn, onFound?: () => void): Promise<LaneResult> {
  const which = databases.length > 1 ? 'both' : instance.fleetDb?.containerName ? 'main' : 'copy';
  const endOf = (reads: DatabaseRead[], before: boolean): LaneResult => {
    const end = databaseStopEnd(instance.displayName || instance.id, which, reads, before);
    emit?.(`[Stop] ${end.error ?? 'Containers stopped'}`, end.success ? 'info' : end.unsure ? 'warning' : 'error');
    return end;
  };
  const found = await readDatabases(databases);
  if (!found.some(r => r.up)) return endOf(found, true);
  onFound?.();
  const names = found.filter(r => r.up !== false).map(r => r.container);
  emit?.(`[Stop] The bot does not run; stopping ${names.join(', ')}...`, 'info');
  try {
    if (fs.existsSync(deployedPath)) await takeProjectDown(instance.id, await getDeploymentMode(), deployedPath, emit);
    else await stopContainersByName(instance.id, names);
  } catch (err) {
    console.error(`[ContainerManager] Failed to stop the database of ${instance.id}:`, err);
    emit?.(`[Stop] Warning: ${err instanceof Error ? err.message : String(err)}`, 'warning');
  }
  return endOf(await readDatabases(databases), false);
}

/** How the stop of a bot whose app is gone ends for its recorded database, from docker's answer. */
async function databaseAfterStop(instance: InstanceConfig, databases: string[], kept: boolean): Promise<LaneResult> {
  if (databases.length === 0) return { success: true };
  const reads = await readDatabases(databases);
  const told = kept ? reads[0] : reads.find(r => r.up) ?? reads.find(r => r.up === null) ?? reads[0];
  return databaseEnd(instance.displayName || instance.id, { kept, copy: told.container !== instance.fleetDb?.containerName, ...told });
}

// ─── Restart ───

/** `resume`: runs the lane that stands on the bot's record, which a restart of the manager cut, instead of a new one. */
export interface ResumeOption { resume?: boolean }

export async function restartBot(botId: string, opts: ResumeOption & OpIdOption = {}): Promise<LaneResult> {
  return withLoggedBotOp(botId, 'restart', async work => {
    // A lane that a manager restart cut gives no order, so it asks for Off itself.
    const preflight = startRefusal(botId, { ordered: !opts.resume });
    if (!opts.resume && !preflight && getBot(botId)?.maintenance?.state === 'off') {
      const { end, ran } = await orderRunning(botId, 'restart', 'restart');
      if (!ran) return thenRead(botId, Promise.resolve(end));
      logCollectors.get(botId).closeStep(end.success ? 'done' : 'failed', 'ready');
    }
    if (!preflight) listSteps(botId, ['stop', 'start']);
    if (opts.resume) {
      noteResumed(botId, 'restart');
      if (preflight) return endingLane(botId, async () => preflight);
    } else {
      if (preflight) return preflight;
      try {
        writeLane(botId, newLane('restart', true, work));
      } catch (err) {
        return laneRecordRefusal('restart', err);
      }
    }
    return thenRead(botId, endingLane(botId, cleared => {
      logCollectors.get(botId).step('stop');
      return replaceApp(botId, { cleared });
    }));
  }, opts);
}

/**
 * The stop and the start inside a Restart, for the holder of the bot's lock: the app's containers go, and the databases the
 * manager wrote keep running. `stopped` is false in the result when the stop failed, so that nothing was started.
 */
async function replaceApp(botId: string, opts: StartOptions = {}): Promise<LaneResult> {
  const log = logCollectors.get(botId);
  const emit: EmitFn = (msg, type = 'info', key) => {
    console.log(`[Restart ${botId}] ${forConsole(botId, msg)}`);
    log.addLog(msg, type, key);
  };
  const bot = getBot(botId);
  const before = bot && await runningAppContainerId(botId, bot.sanitizedName);
  const stopResult = await stopBotImpl(botId, emit, { keep: 'companions' });
  if (!stopResult.success && stopResult.error !== NOT_RUNNING) return { ...stopResult, stopped: false };
  log.closeStep(stopResult.success ? 'done' : 'not-needed', 'stop');
  const started = await startBotImpl(botId, { ...opts, replaced: true });
  if (!started.success || !before || await runningAppContainerId(botId, bot.sanitizedName) !== before) return started;
  return { ...started, ...notReplacedEnd(bot.displayName || botId) };
}

// ─── Pull & Rebuild (Instance Update) ───

export { UPDATE_CHECK };

export interface UpdateOptions extends ResumeOption, OpIdOption, ByOption {
  /** Called once the Update is admitted and its lane is written, with the lane's id; a refusal is the result alone. */
  onAdmitted?: (id: string) => void;
}

export async function pullAndRebuild(botId: string, opts: UpdateOptions = {}): Promise<LaneResult> {
  return withLoggedBotOp(botId, 'update', work => pullAndRebuildImpl(botId, opts, work).finally(() => clearUpdatePhase(botId)), opts);
}

async function pullAndRebuildImpl(botId: string, opts: UpdateOptions, work: RunningWork | null): Promise<LaneResult> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotText() };
  if (opts.resume) return resumeUpdate(botId, instance);
  const refusal = updatePreflightRefusal(botId) ?? sourceRefusal(instance);
  if (refusal) return refusal;
  const modeRefusal = await modeMismatchRefusal(instance);
  if (modeRefusal) return { success: false, error: modeRefusal };

  const appId = await runningAppContainerId(botId, instance.sanitizedName);
  const owed = owesStart(instance);
  const wasRunning = getBot(botId)?.maintenance?.state !== 'off' && (typeof appId === 'string' || instance.status === 'running' || owed);
  const startRefused = wasRunning ? startRefusal(botId) : null;
  if (startRefused) return startRefused;

  const from = typeof appId === 'string' ? await runningCommit(instance, appId) : undefined;
  const lane: InstanceLane = { ...newLane('update', wasRunning, work), ...(from ? { from } : {}), ...(appId ? { container: appId } : {}), step: 'build' };
  try {
    writeLane(botId, lane);
  } catch (err) {
    return laneRecordRefusal('update', err);
  }
  setUpdatePhase(botId, lane, 'building');
  opts.onAdmitted?.(lane.id);
  return runUpdate(botId, instance, lane, { owed: owed && wasRunning });
}

/** The Update whose lane a restart of the manager cut, from the step it had saved. */
async function resumeUpdate(botId: string, instance: InstanceConfig): Promise<LaneResult> {
  if (instance.lane?.op !== 'update') return { success: false, error: 'No cut update stands on this instance' };
  const lane: InstanceLane = { ...instance.lane, wasRunning: instance.lane.wasRunning && instance.maintenance?.state !== 'off' };
  noteResumed(botId, 'update');
  if (lane.step === 'start') {
    listSteps(botId, ['fetch', 'build'], 'done');
    listSteps(botId, ['start', ...(lane.expect ? ['online'] : [])]);
    return startAndCheck(botId, instance.sanitizedName, lane);
  }
  if (isGoingBack(lane)) {
    listSteps(botId, ['fetch', 'build', 'start'], 'done');
    listSteps(botId, ['online'], 'failed');
    return goBack(botId, instance.sanitizedName, lane);
  }
  setUpdatePhase(botId, lane, 'building');
  return runUpdate(botId, instance, lane, { cut: true });
}

/** The version the deployed compose names, by the commit label of its app image. */
export async function versionInPlace(botId: string, appName: string): Promise<InPlace> {
  if (!fs.existsSync(resolveComposePath(botId, appName))) return { none: true };
  const service = appServiceName(botId, appName);
  let image: unknown;
  try {
    image = service && YAML.parse(readDeployedCompose(botId, appName) ?? '')?.services?.[service]?.image;
  } catch { /* answered as unreadable below */ }
  if (typeof image !== 'string' || !image) return { unknown: 'the deployed compose file names no image for the bot' };
  const label = await dockerClient.imageLabel(image, IMAGE_COMMIT_LABEL);
  if ('gone' in label) return { unknown: 'the image it names is gone' };
  if ('error' in label) return { unknown: 'docker did not answer', silent: true };
  return label.value ? { commit: label.value } : { unknown: 'its image names no commit' };
}

/** The version that a build of this record can keep: the commit in place when the source's clone holds it, or the ready image that is on this machine; null when docker did not answer. */
export async function versionToKeep(instance: InstanceConfig): Promise<VersionInPlace | null> {
  if (instance.sourceType === 'docker-image') {
    const image = await dockerClient.imageState(instance.imageRef ?? '');
    return image === 'unknown' ? null : image === 'exists' ? { kept: true } : 'unknown';
  }
  const place = await versionInPlace(instance.id, instance.sanitizedName);
  if ('silent' in place) return null;
  if (!('commit' in place) || !instance.sourceId || !await sourceManager.sourceHoldsCommit(instance.sourceId, place.commit)) return 'unknown';
  return { kept: true, commit: place.commit };
}

/** The commit the running app container was built from, when the source's clone holds it. */
async function runningCommit(instance: InstanceConfig, appId: string): Promise<string | undefined> {
  const label = await dockerClient.containerLabel(appId, IMAGE_COMMIT_LABEL);
  if (!('ok' in label) || !label.value || !instance.sourceId) return undefined;
  return await sourceManager.sourceHoldsCommit(instance.sourceId, label.value) ? label.value : undefined;
}

function updateEmit(botId: string): EmitFn {
  const log = logCollectors.get(botId);
  return (msg, type = 'info', key) => {
    console.log(`[Update ${botId}] ${msg}`);
    log.addLog(msg, type, key);
  };
}

/** The end of a build or start an Update makes: it never throws, and its error is cleaned before UPDATE_TEXT rewords it. */
async function updatePart(botId: string, part: Promise<BuildResult>): Promise<BuildResult> {
  const clean = (text: string) => cleanNow(botId, text);
  const result = await part.catch((err): BuildResult => ({ success: false, error: errorText(err, clean) }));
  return result.error ? { ...result, error: clean(result.error) } : result;
}

/** `commit`: the version it goes back to. */
const updateStart = (botId: string, commit?: string): Promise<LaneResult> => updatePart(botId, startBotImpl(botId, { updateLane: true, commit }));
const updateBuild = (botId: string, opts: BuildOptions): Promise<BuildResult> => updatePart(botId, buildBotImpl(botId, opts));

/**
 * An Update from its written lane to its recorded end: build, start, check. `cut`: it runs again after a restart of the
 * manager, so its first run may have written the compose already, and a source it cannot fetch is built from its newest fetched commit.
 */
async function runUpdate(botId: string, instance: InstanceConfig, lane: InstanceLane, { owed, cut }: { owed?: boolean; cut?: boolean }): Promise<LaneResult> {
  const emit = updateEmit(botId);
  const { wasRunning } = lane;
  const appName = instance.sanitizedName;
  const log = logCollectors.get(botId);
  listSteps(botId, ['fetch', 'build', ...(wasRunning ? ['start'] : [])]);
  emit(`[Update] Updating ${instance.displayName}...`, 'system');
  if (owed) emit('[Update] An earlier operation left this bot without the start it was owed; it is started again after this build', 'warning');

  const refusal = cut ? updatePreflightRefusal(botId) ?? sourceRefusal(instance) : null;
  const build: BuildResult = refusal ?? await updateBuild(botId, { requireFetch: !cut, forStart: wasRunning });
  const to = build.commit;

  if (!build.success) {
    log.closeStep('failed');
    let place = cut ? await versionInPlace(botId, appName) : undefined;
    const compared: Compared = !place ? 'unswapped' : 'commit' in place ? { commit: place.commit } : 'unread';
    let answer = await appAfterUpdate(botId, appName, compared);
    let again: StartedAgain | undefined;
    if (wasRunning && answer.app === 'down') {
      emit(`[Update] The build failed and the bot does not run; starting the version in place`, 'warning');
      const started = await updateStart(botId);
      if (started.success) log.closeStep('done');
      place ??= await versionInPlace(botId, appName);
      again = { place, ...(started.success ? {} : { error: started.error }) };
      answer = await appAfterUpdate(botId, appName, compared);
    }
    const error = build.error || 'unknown error';
    if (cut && place) return finishUpdate(botId, { ...lane, to }, 'failed', UPDATE_TEXT.cutFailed(to, error, place, answer, wasRunning, again), answer, emit);
    const runs = runText(answer, wasRunning, again);
    // Without a commit in the text the bot's state is only told when it is not simply as it was.
    const asItWas = answer.app === 'before' && !again && confirmedToRun(answer);
    const changed = wasRunning && !asItWas ? ` ${runs}` : '';
    const text = build.unfetched ? UPDATE_TEXT.notStartedFetch(error) + changed
      : to || build.composeChanged || build.pulled || build.buildRan ? UPDATE_TEXT.buildFailed(to, error, runs, build)
        : UPDATE_TEXT.notStarted(error) + changed;
    return finishUpdate(botId, { ...lane, to }, 'failed', text, answer, emit);
  }
  log.closeStep('done', 'build');

  if (!wasRunning) {
    const answer = await appAfterUpdate(botId, appName, 'unswapped');
    return finishUpdate(botId, { ...lane, to }, 'updated', UPDATE_TEXT.built(to, runText(answer, false)), answer, emit, build);
  }

  const report = botReport.current(botId);
  const expect = !!lane.from && report?.state === 'online';
  const container = await runningAppContainerId(botId, appName);
  const starting: InstanceLane = { ...lane, step: 'start', ...(to ? { to } : {}), expect, ...(container ? { container } : {}) };
  if (expect) listSteps(botId, ['online']);
  try {
    writeLane(botId, starting);
  } catch (err) {
    const answer = await appAfterUpdate(botId, appName, 'unswapped');
    return finishUpdate(botId, { ...lane, to }, 'failed', UPDATE_TEXT.builtNotStarted(to, errorText(err, text => cleanNow(botId, text)), runText(answer, true)), answer, emit);
  }
  return startAndCheck(botId, appName, starting, build.warning);
}

/** The start of the version just built. When it fails, docker is read once, and what Apply needs is recorded from that answer. `commit`: the version the Update goes back to. */
async function startBuilt(botId: string, appName: string, compared: Compared, emit: EmitFn, commit?: string): Promise<{ started: LaneResult; failed?: AppAnswer }> {
  const started = await updateStart(botId, commit);
  if (started.success) return { started };
  const answer = await appAfterUpdate(botId, appName, compared);
  if (answer.app === 'before' || answer.app === 'other') {
    try {
      setPendingApply(botId, true);
    } catch (err) {
      emit(`[Update] It could not be recorded that the built version is not applied, so Apply may not be offered: ${errorText(err)}`, 'warning');
    }
  }
  if (confirmedToRun(answer) && getBot(botId)?.status !== 'running') {
    const unrecorded = recordStatusAfterDockerStep(botId, 'running');
    if (unrecorded) emit(`[Update] It could not be recorded that the bot runs, so Apply may not be offered: ${unrecorded}`, 'warning');
  }
  return { started, failed: answer };
}

/**
 * The report that ends the check of the version whose start just returned; null when none came within the bound.
 * `clockMoved`: a schema backup moved the bounds before in this Update, and no second one does. The detail of the report is
 * cleaned.
 */
async function checkStarted(botId: string, version: string, emit: EmitFn, clockMoved = false): Promise<{ report: botReport.BotReport | null; clockMoved: boolean }> {
  const since = Date.now();
  const minutes = Math.round(UPDATE_CHECK.boundMs / 60_000);
  emit(`[Update] ${version} was started; the update waits until the bot reports that it is online, ${minutes} minutes at most`, 'info');
  const { report, clockMoved: moved } = await waitOnline(botId, since, undefined, {
    clockMoved,
    onBackup: () => emit(`[Update] The bot asked for a backup of its database first; the ${minutes} minutes count from the end of that backup`, 'info'),
  });
  return { report: report?.detail ? { ...report, detail: cleanNow(botId, report.detail) } : report, clockMoved: moved };
}

/** The Update from its step start on: the start, the check of the new version, going back when it is not online, and the recorded end. */
async function startAndCheck(botId: string, appName: string, lane: InstanceLane, buildWarning?: string): Promise<LaneResult> {
  const emit = updateEmit(botId);
  const log = logCollectors.get(botId);
  setUpdatePhase(botId, lane, 'starting');
  log.step('start');
  const { started, failed } = await startBuilt(botId, appName, { container: lane.container }, emit);
  if (failed) return finishUpdate(botId, lane, failed.app === 'before' ? 'failed' : 'not-online', UPDATE_TEXT.startFailed(lane.to, started.error || 'no reason given', failed), failed, emit);
  let why: string | null = null;
  let online = false;
  let detail: string | undefined;
  let clockMoved = false;
  if (lane.expect) {
    setUpdatePhase(botId, lane, 'checking');
    log.step('online');
    const checked = await checkStarted(botId, 'The new version', emit);
    clockMoved = checked.clockMoved;
    const { report } = checked;
    online = report?.state === 'online';
    if (report?.state === 'online') detail = report.detail;
    else if (!report) why = UPDATE_TEXT.silent(UPDATE_CHECK.boundMs);
    else why = report.detail || botReport.silentReason(report.state);
  }
  if (why !== null && lane.from && lane.to && lane.from !== lane.to) {
    log.closeStep('failed');
    const back: BackLane = { ...lane, from: lane.from, step: 'back', reason: scrubbedRecordText(botId, why) };
    let unsaved: string | null = null;
    try {
      writeLane(botId, back);
    } catch (err) {
      unsaved = errorText(err);
    }
    if (unsaved === null) return goBack(botId, appName, back, clockMoved);
    emit(`[Update] The version from before is not built again, because that step could not be recorded: ${unsaved}`, 'warning');
  }
  const answer = await appAfterUpdate(botId, appName, { container: lane.container });
  if (why !== null) return finishUpdate(botId, lane, 'not-online', UPDATE_TEXT.notOnline(lane.to, why, runText(answer, true)), answer, emit);
  if (answer.app === 'down' || isRestarting(answer)) return finishUpdate(botId, lane, 'not-online', UPDATE_TEXT.wentDown(lane.to, answer), answer, emit);
  const text = [UPDATE_TEXT.updated(lane.to, Date.now(), detail)];
  if (!lane.expect && getBot(botId)?.maintenance?.state === 'maintenance') text.push(UPDATE_TEXT.inMaintenance);
  if (!confirmedToRun(answer, online) || (!online && newOneEnded(answer))) text.push(runText(answer, true));
  const updated = finishUpdate(botId, lane, 'updated', text.join(' '), answer, emit, withWarning(started, buildWarning ?? null), online);
  return lane.expect ? updated : { ...updated, online: true };
}

const isGoingBack = (lane: InstanceLane): lane is BackLane => lane.step === 'back' && !!lane.from && !!lane.reason;

/** The Update from its step back on: the commit that ran before is built again, started and checked, and the end is recorded. */
async function goBack(botId: string, appName: string, lane: BackLane, clockMoved = false): Promise<LaneResult> {
  const emit = updateEmit(botId);
  const log = logCollectors.get(botId);
  setUpdatePhase(botId, lane, 'going-back');
  log.step('back');
  emit(`[Update] The new version did not come online; the version from before, ${lane.from.slice(0, 7)}, is built again`, 'warning');
  const instance = getBot(botId);
  const refusal = updatePreflightRefusal(botId) ?? (instance && sourceRefusal(instance));
  const build: BuildResult = refusal ?? await updateBuild(botId, { commit: lane.from, forStart: true });
  if (!build.success) {
    const place = await versionInPlace(botId, appName);
    const fromInPlace = 'commit' in place && place.commit === lane.from;
    const compared: Compared = fromInPlace ? { commit: lane.from } : 'swapped';
    let answer = await appAfterUpdate(botId, appName, compared);
    let again: StartedAgain | undefined;
    if (lane.wasRunning && fromInPlace && answer.app === 'down') {
      emit('[Update] The build failed and the bot does not run; starting the version from before, which is in place', 'warning');
      const started = await updateStart(botId, lane.from);
      again = started.success ? {} : { error: started.error };
      answer = await appAfterUpdate(botId, appName, compared);
    }
    return finishUpdate(botId, lane, 'not-online', UPDATE_TEXT.backNotBuilt(lane, build.error || 'no reason given', place, answer, again), answer, emit);
  }
  const { started, failed } = await startBuilt(botId, appName, 'swapped', emit, lane.from);
  if (failed) return finishUpdate(botId, lane, 'not-online', UPDATE_TEXT.backNotStarted(lane, started.error || 'no reason given', runText(failed, true)), failed, emit);
  const { report } = await checkStarted(botId, 'The version from before', emit, clockMoved);
  const answer = await appAfterUpdate(botId, appName, 'swapped');
  const online = report?.state === 'online';
  if ((online || !report) && (answer.app === 'down' || isRestarting(answer))) return finishUpdate(botId, lane, 'not-online', UPDATE_TEXT.backWentDown(lane, runText(answer, true)), answer, emit);
  const text = [online ? UPDATE_TEXT.wentBack(lane, report.detail) : UPDATE_TEXT.backNotOnline(lane, report)];
  if (!confirmedToRun(answer, online) || (!online && newOneEnded(answer))) text.push(runText(answer, true));
  if (online) log.closeStep('done');
  return finishUpdate(botId, lane, online ? 'went-back' : 'not-online', text.join(' '), answer, emit, undefined, online);
}

/**
 * What tells whether a running app container holds the version from before: no start was made, the container that ran
 * before the start (absent: none was seen), or the commit of the version in place, which may not be known. `swapped`:
 * the new version was started, so the container is no longer told as the one from before.
 */
type Compared = 'unswapped' | 'swapped' | 'unread' | { container: string | undefined } | { commit: string };

/** Docker's one answer about the app container at the end of an Update: the text, the lane and the owner's message all follow from it. */
async function appAfterUpdate(botId: string, appName: string, compared: Compared): Promise<AppAnswer> {
  const appId = await runningAppContainerId(botId, appName);
  if (appId === undefined) return { app: 'unknown' };
  if (appId === null) return { app: 'down' };
  let app: 'before' | 'other';
  if (compared === 'unswapped') app = 'before';
  else if (compared === 'unread' || compared === 'swapped') app = 'other';
  else if ('container' in compared) app = appId === compared.container ? 'before' : 'other';
  else {
    const label = await dockerClient.containerLabel(appId, IMAGE_COMMIT_LABEL);
    if ('gone' in label) return { app: 'down' };
    app = 'ok' in label && label.value !== compared.commit ? 'before' : 'other';
  }
  const restarts = await dockerClient.containerRestarts(appId);
  if ('gone' in restarts) return { app: 'down' };
  return { app, restarts: 'ok' in restarts ? { restarting: restarts.restarting, count: restarts.count } : null };
}

/**
 * Saves how the Update ended and the end of its lane in one write, has the owner told when the bot went back, is not
 * confirmed online or its new container already ended once, and answers the Update. `online`: the started version reported that it is.
 */
function finishUpdate(botId: string, lane: InstanceLane, result: UpdateOutcome['result'], text: string, answer: AppAnswer, emit: EmitFn, good: LaneResult = { success: true }, online = false): LaneResult {
  const shown = readHidden(botId, hiddenNow(botId)).clean(text);
  let unsaved: Unsaved | null = null;
  const owed = lane.wasRunning && !confirmedToRun(answer, online);
  const unsure = result === 'updated' && !online && (owed || newOneEnded(answer));
  const told = { text: shown, ...(unsure ? { unsure } : {}) } as { text: string; unsure?: true };
  try {
    const registry = loadRegistry();
    const inst = recordToUpdate(registry, botId, false);
    if (inst) {
      const finishedAt = new Date().toISOString();
      endUpdate(inst, {
        id: lane.id, result, ...(lane.from ? { from: lane.from } : {}), ...(lane.to ? { to: lane.to } : {}),
        startedAt: lane.startedAt, finishedAt, ...told,
      }, owed, result === 'not-online' || result === 'went-back' || unsure || (!online && owed));
      inst.updatedAt = finishedAt;
      saveRegistry(registry);
      void tellOwner(botId);
    }
  } catch (err) {
    unsaved = unsavedBy('The manager could not record how the update ended', err);
    emit(`[Warning] ${unsaved.text}`, 'warning');
  }
  if (result === 'updated') {
    emit(`[Update] ${shown}`, 'success');
    return { ...withWarning(good, unsaved), ...told };
  }
  emit(`[Error] ${shown}`, 'error');
  if (!unsaved) return { success: false, error: shown, ...told };
  const added = untold(shown, unsaved);
  return { success: false, error: `${shown}${/[.!?]$/.test(shown) ? '' : '.'} ${added}${added === unsaved.text ? '' : '.'}`, ...told };
}

/** An Update or Build of a bot whose database list is owed would author a deployment it must not start on. */
function joinOwedRefusal(botId: string): { success: false; error: string } | null {
  const bots = listedBots();
  if (!bots) return unlistedRefusal();
  const instance = bots.find(b => b.id === botId);
  const owed = instance && joinOwedText(instance);
  return owed ? { success: false, error: `${owed}; nothing was changed` } : null;
}

/** The synchronous checks an update refuses on, before the source is fetched or anything is built; null when it may proceed. */
export function updatePreflightRefusal(botId: string): { success: false; error: string } | null {
  const envStatus = envManager.getEnvVarsWithStatus(botId);
  if (envStatus.corrupt) {
    return { success: false, error: 'The env store for this instance cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read); restore it before updating' };
  }
  if (envStatus.undecryptable.length > 0) {
    return { success: false, error: `The env store holds values that no longer decrypt (${envStatus.undecryptable.join(', ')}); re-enter them or restore the encryption key before updating` };
  }
  const cfgStatus = configFileManager.getConfigFilesWithStatus(botId);
  if (cfgStatus.corrupt) {
    return { success: false, error: 'The config-file store for this instance cannot be read (a copy is kept beside it as configFiles.json.corrupt-<time> when it could be read); repair or replace it before updating' };
  }
  const cfgBroken = cfgStatus.files.filter(f => f.enabled !== false && cfgStatus.undecryptable.includes(f.path)).map(f => f.path);
  if (cfgBroken.length > 0) {
    return { success: false, error: `Stored config file bodies no longer decrypt (${cfgBroken.join(', ')}); re-enter them in the config editor or restore the encryption key before updating` };
  }
  return migrateRefusal(botId, 'build') ?? keptOpRefusal(botId, 'build') ?? joinOwedRefusal(botId) ?? sharerRefusal(botId) ?? keptSharerRefusal(botId, 'Update') ?? databaseHoldRefusal(botId, 'Update') ?? deleteLaneRefusal(botId, 'Update');
}

/** An Update of a bot whose source is gone has nothing to build; a clone that is missing is made by the build. */
export function sourceRefusal(instance: InstanceConfig): { success: false; error: string } | null {
  if (instance.sourceType === 'docker-image') return null;
  if (!instance.sourceId) return { success: false, error: 'This instance has no source, so there is nothing to update it from' };
  if (!sourceManager.getSource(instance.sourceId)) return { success: false, error: 'The source of this instance is not in the source list, so there is nothing to update it from' };
  return null;
}

// ─── Build ───

export function getBotLogCollector(botId: string): LogCollector {
  return logCollectors.get(botId);
}

/**
 * In-container data path for a docker-image bot: a curated hint wins; else the
 * image's single declared VOLUME (Config.Volumes); else the /app/data default.
 * Curated hints work without the image present; inspection needs it pulled.
 */
function resolveImageDataTarget(imageRef: string): string {
  const curated = findImageDataPath(imageRef);
  if (curated) return curated;
  const vols = dockerClient.inspectImageVolumes(imageRef);
  if (vols && vols.length === 1) return vols[0];
  return '/app/data';
}

/**
 * The deployment mode an instance's DEPLOYED compose was authored under, read
 * back from where its binds point: docker mode roots them at the manager's own
 * host bot dir, CasaOS mode at the platform's AppData folder. Null when there is
 * no compose yet, or no bind that identifies either shape.
 *
 * The docker test must run FIRST: on a CasaOS-style host the manager's own data
 * dir lives under AppData too, so a docker-mode bind matches both prefixes and
 * only the more specific one tells the truth.
 */
function deployedBindMode(instance: InstanceConfig): DeploymentMode | null {
  const ownPath = path.join(getBotDir(instance.id), 'docker-compose.yml');
  let doc: any;
  try {
    const composePath = fs.existsSync(ownPath) ? ownPath : casaosComposePath(instance.sanitizedName);
    if (!fs.existsSync(composePath)) return null;
    doc = YAML.parse(fs.readFileSync(composePath, 'utf-8'));
    // The platform's file alone can be one that a deleted bot of the same name left.
    if (composePath !== ownPath && !composeNamesBot(doc, instance.id)) return null;
  } catch {
    return null;
  }

  const sources: string[] = [];
  for (const service of Object.values<any>(doc?.services || {})) {
    if (!Array.isArray(service?.volumes)) continue;
    for (const vol of service.volumes) {
      if (typeof vol === 'string') {
        const split = splitDockerVolume(vol);
        if (split) sources.push(split.source);
      } else if (vol && vol.type !== 'volume' && typeof vol.source === 'string') {
        sources.push(vol.source);
      }
    }
  }

  const norm = sources.map(s => s.replace(/\\/g, '/').replace(/\/+$/, ''));
  const under = (root: string) => norm.some(s => s === root || s.startsWith(`${root}/`));

  const hostBotDir = hostBotDirFor(instance.id).replace(/\/+$/, '');
  if (under(hostBotDir)) return 'docker';

  const appData = `${(process.env.DATA_ROOT || '/DATA').replace(/\\/g, '/').replace(/\/+$/, '')}/AppData`;
  if (under(appData)) return 'casaos';

  return null;
}

/**
 * Refusal text when a build would re-author this instance under a different
 * deployment mode than the one it was deployed with, else null. That moves its
 * data bind, so it would come back on an empty directory with its real data left
 * at the old path.
 *
 * Only the ACCIDENTAL move is refused. Once an operator has declared the mode,
 * the move is their intent, and refusing it would trap the instance: a build is
 * the only thing that re-authors a compose, so the guard would block its own
 * recovery path.
 */
export async function modeMismatchRefusal(instance: InstanceConfig, emit?: EmitFn): Promise<string | null> {
  return modeMismatchIn(instance, await getDeploymentMode(), emit);
}

/** modeMismatchRefusal for a deployment mode that is known. */
export function modeMismatchIn(instance: InstanceConfig, current: DeploymentMode, emit?: EmitFn): string | null {
  const deployed = deployedBindMode(instance);
  if (!deployed || deployed === current) return null;

  if (isModeExplicit()) {
    // Declared, so it proceeds. Still say it out loud in the build log: the
    // declaration is manager-wide while this consequence is per-instance, so
    // this may not be the instance the operator had in mind.
    if (emit) emit(`[Warning] ${instance.displayName} was deployed under ${deployed} mode and is being re-authored under ${current}. It will start on the ${current} path, and whatever it holds under the ${deployed} path stays there.`, 'warning');
    return null;
  }

  return `This instance was deployed under ${deployed} mode, but the manager auto-detected ${current} mode. Building would re-author its data bind, so it would start on the ${current} path while its current data stays under the ${deployed} one. Declare the mode and build again: PUT /api/system/deployment {"mode":"${deployed}"} keeps this instance where its data already is, and {"mode":"${current}"} accepts the detected mode for the whole manager, after which this instance moves on its next build.`;
}

/** The synchronous refusal a Build answers before touching anything; null when it may proceed. `laneOver`: as if this bot's own migration had ended, for a text. */
export function buildPreflightRefusal(botId: string, laneOver = false): { success: false; error: string } | null {
  const own = laneOver || getBot(botId)?.migrate?.phase === 'waiting' ? null : migrateRefusal(botId, 'build');
  return own ?? keptOpRefusal(botId, 'build') ?? joinOwedRefusal(botId) ?? sharerRefusal(botId) ?? keptSharerRefusal(botId, 'Build') ?? databaseHoldRefusal(botId, 'Build') ?? deleteLaneRefusal(botId, 'Build');
}

export async function buildBot(botId: string, opts: BuildOptions & ResumeOption & OpIdOption = {}): Promise<BuildResult> {
  return withLoggedBotOp(botId, 'build', async work => {
    const refusal = buildPreflightRefusal(botId);
    if (!refusal) listSteps(botId, ['fetch', 'build']);
    if (opts.resume) {
      noteResumed(botId, 'build');
      return endingLane(botId, async () => refusal ?? buildBotImpl(botId, opts));
    }
    if (refusal) return refusal;
    const instance = getBot(botId);
    if (!instance) return { success: false, error: noBotText() };
    try {
      writeLane(botId, { ...newLane('build', owesStart(instance), work), step: 'build' });
    } catch (err) {
      return laneRecordRefusal('build', err);
    }
    return endingLane(botId, () => buildBotImpl(botId, opts));
  }, opts);
}

/**
 * A build re-authors the deployed compose and rebuilds the image, but it
 * never recreates a RUNNING project: compose up belongs to the start lane.
 * Stamping such an instance 'stopped' made every lane trip over it: Stop
 * refused it, the reconciler flipped it back, Start refused it as already
 * running, and only an Update issued after the flip applied anything.
 */
async function stampBuildOutcome({ id: botId, sanitizedName: appName, status: statusBefore }: InstanceConfig, emit: EmitFn, forStart: boolean): Promise<Unsaved[]> {
  const unrecorded: Unsaved[] = [];
  const stamp = (status: BotStatus, ids?: string[]) => {
    const why = recordStatusAfterDockerStep(botId, status, ids);
    if (why) unrecorded.push({ text: `the status: ${why}`, why });
    return unrecorded;
  };
  const appId = await runningAppContainerId(botId, appName);
  // Docker not answering is evidence of nothing: what was known before the
  // build stands.
  if (appId === undefined) {
    emit('[Build] Could not check whether the project is running; keeping what was known before the build', 'warning');
    const kept: BotStatus = statusBefore === 'running' || statusBefore === 'stopped' || statusBefore === 'error' ? statusBefore : 'error';
    // An app that may still run has the build before, so Apply has to be offered.
    if (kept === 'running' || !forStart) saveBesideBuild(unrecorded, 'whether the build waits for Apply', () => setPendingApply(botId, true));
    return stamp(kept);
  }
  const running = appId !== null;
  // Ids are refreshed only from an answer; an unanswered listing keeps them.
  const ids = running ? (await getContainerIdsForBot(botId, appName)) ?? undefined : undefined;
  if (running) emit('[Build] The running project was not recreated; Start (applies in place) or Restart applies this build', 'warning');
  // Nothing runs that the next Start would not deploy whole; a start in this same operation ends the mark itself.
  if (running || !forStart) saveBesideBuild(unrecorded, 'whether the build waits for Apply', () => setPendingApply(botId, running));
  return stamp(running ? 'running' : 'stopped', ids);
}

/** `instance`: the record the build started from. `before`: what it could not save on its way. */
async function finishBuild(instance: InstanceConfig, emit: EmitFn, before: Unsaved[], run: BuildRun): Promise<LaneResult> {
  const unrecorded = [...before, ...await stampBuildOutcome(instance, emit, run.forStart)];
  emit(`[Success] Build completed for ${instance.displayName}`, 'success');
  if (unrecorded.length === 0) return { success: true };
  const warning = `The build completed, but its outcome could not be recorded: ${unrecorded.reduce(joinTexts, '')}`;
  emit(`[Warning] ${warning}`, 'warning');
  return { success: true, warning };
}

/** One run of a build: the caller's options (`at`: the commit to build in place of the newest one), the commit once it is pinned, and the database it added when it did. */
interface BuildRun { requireFetch: boolean; forStart: boolean; keepImage: boolean; at?: string; commit: string | null; unfetched?: true; composeChanged?: true; pulled?: true; buildRan?: true; minted?: MintedDatabase }

async function buildBotImpl(botId: string, opts: BuildOptions = {}): Promise<BuildResult> {
  const run: BuildRun = { requireFetch: opts.requireFetch === true, forStart: opts.forStart === true, keepImage: opts.keepImage === true, ...(opts.commit ? { at: opts.commit } : {}), commit: null };
  const result = await runBuild(botId, run);
  return { ...result, ...(run.commit ? { commit: run.commit } : {}), ...(run.unfetched ? { unfetched: true } : {}), ...(run.composeChanged ? { composeChanged: true } : {}), ...(!result.success && run.pulled ? { pulled: true } : {}), ...(!result.success && run.buildRan ? { buildRan: true } : {}) };
}

async function runBuild(botId: string, run: BuildRun): Promise<LaneResult> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotReason() };

  const sourceType = instance.sourceType || 'git';
  const log = logCollectors.get(botId);

  const emit: EmitFn = (msg, type = 'info', key) => {
    console.log(`[Build ${botId}] ${forConsole(botId, msg)}`);
    log.addLog(msg, type, key);
  };

  try {
    emit(`[Build] Build process started for ${instance.displayName}`, 'system');

    const deploymentMode = await getDeploymentMode();
    const isCasaOS = deploymentMode === 'casaos';

    const modeRefusal = await modeMismatchRefusal(instance, emit);
    if (modeRefusal) {
      emit(`[Error] ${modeRefusal}`, 'error');
      return { success: false, error: modeRefusal };
    }

    const joinRefusal = await (await import('../instance/fleetJoin')).resolveStoredJoinCode(instance, emit);
    if (joinRefusal) return { success: false, error: joinRefusal };

    recordStatusAfterDockerStep(botId, 'building');

    if (sourceType === 'docker-image') {
      return await buildDockerImageInstance(instance, emit, isCasaOS, run);
    }

    return await buildGitInstance(instance, emit, isCasaOS, run);
  } catch (error) {
    const msg = String(error);
    emit(`[Error] Build failed: ${msg}`, 'error');
    emit('[Fatal] Build process terminated with error', 'error');
    console.error(`[ContainerManager] Failed to build instance ${botId}:`, forConsole(botId, error));
    const minted = run.minted ?? unbuiltDatabase(botId);
    if (minted) putBackMintedDatabase(botId, instance.sanitizedName, minted, emit);
    if (error instanceof ComposeNotPutBack) {
      run.composeChanged = true;
      await recordChangedCompose(botId, run.commit, emit);
    }
    await stampFailureFromDocker(botId, instance.status);
    return { success: false, error: msg };
  }
}

class ComposeNotPutBack extends Error {}

/** After a failed build whose version stays in the deployed compose: the built commit and the mark for Apply follow that file. */
async function recordChangedCompose(botId: string, commit: string | null, emit: EmitFn): Promise<void> {
  const unrecorded: Unsaved[] = [];
  saveBesideBuild(unrecorded, 'the built commit', () => updateLastBuiltCommit(botId, commit));
  try {
    await markPendingApplyIfRunning(botId);
  } catch (err) {
    unrecorded.push(unsavedBy('the mark for Apply, so Apply may not be offered', err));
  }
  if (unrecorded.length > 0) emit(`[Build] The deployed compose file has the version of this build, but this could not be recorded: ${unrecorded.reduce(joinTexts, '')}`, 'warning');
}

/**
 * Writes a build's compose. On CasaOS the bot's own text is on the disk before the platform's file is replaced, so a full
 * disk stops the build before that; when the own file still cannot be put in place, the platform's gets its old text
 * back, or goes away when it was new. A build that fails leaves both files as they were. `recordMounts` runs once the
 * deployed file has the build's text for good, also when that is because it could not be put back.
 */
async function writeBuiltCompose(botDir: string, appName: string, content: string, isCasaOS: boolean, emit: EmitFn, recordMounts: () => void): Promise<void> {
  if (!isCasaOS) {
    writeComposeFile(botDir, content);
    emit('[Done] Compose file written', 'success');
    recordMounts();
    return;
  }
  const platformPath = casaosComposePath(appName);
  let before: string | null = null;
  try {
    before = fs.readFileSync(platformPath, 'utf-8');
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new Error(`${platformPath} cannot be read (${errorText(err)}), so it was not replaced`);
  }
  const own = stageComposeFile(botDir, content);
  emit('[PCS] Saving CasaOS metadata...', 'info');
  try {
    await saveToCasaOSMetadata(appName, content, (msg) => emit(msg, 'info'));
  } catch (err) {
    own.drop();
    throw err;
  }
  try {
    own.put();
  } catch (err) {
    try {
      if (before === null) fs.rmSync(platformPath, { force: true });
      else rewriteComposeFile(platformPath, before);
    } catch (backErr) {
      recordMounts();
      throw new ComposeNotPutBack(`${errorText(err)}; ${platformPath} already has the version of this build and could not be ${before === null ? 'removed' : 'put back as it was'} (${errorText(backErr)}), so the next Start runs the version of this build`);
    }
    emit(`[PCS] ${before === null ? 'Removed' : 'Put back'} the CasaOS metadata compose, because the bot's own compose file could not be written`, 'warning');
    throw err;
  }
  emit('[Done] Compose file written', 'success');
  recordMounts();
}

async function buildDockerImageInstance(
  instance: InstanceConfig,
  emit: EmitFn,
  isCasaOS: boolean,
  run: BuildRun,
): Promise<LaneResult> {
  const botId = instance.id;
  const unrecorded: Unsaved[] = [];

  if (!instance.imageRef) {
    emit('[Error] imageRef is required for docker-image source type', 'error');
    recordStatusAfterDockerStep(botId, 'stopped');
    return { success: false, error: 'imageRef is required' };
  }

  const log = logCollectors.get(botId);
  log.step('fetch', IMAGE_FETCH);
  const here = run.keepImage ? await dockerClient.imageState(instance.imageRef) : 'absent';
  if (here === 'unknown') throw new Error(`docker did not say whether the image ${instance.imageRef} is on this machine, so nothing was pulled`);
  if (here === 'exists') {
    emit(`[Pull] The image ${instance.imageRef} on this machine is kept; nothing is pulled`, 'info');
    log.closeStep('not-needed', 'fetch');
  } else {
    emit(`[Pull] Pulling image ${instance.imageRef}...`, 'info');
    await dockerClient.pullImage(instance.imageRef, (msg, key) => emit(`[Docker] ${msg}`, 'info', key));
    run.pulled = true;
  }
  log.step('build');

  emit('[Info] Generating compose file...', 'info');
  const botDir = getBotDir(botId);
  const dataPath = getDataPath(botId);
  fs.mkdirSync(botDir, { recursive: true });
  fs.mkdirSync(dataPath, { recursive: true });

  const internalUrl = process.env.BOT_MANAGER_INTERNAL_URL || `http://discordbotmanagerapp:${process.env.PORT || '8080'}`;
  const envWithToken = { ...mergedEnvVars(instance), BOT_MANAGER_UPDATE_TOKEN: instance.updateToken || '', BOT_ID: instance.id, BOT_MANAGER_INTERNAL_URL: internalUrl };
  const { chosen } = envManager.getEnvVarsWithStatus(botId);

  // Use displayName for the compose bot config (BotConfig compat)
  const botForCompose: any = { ...instance, envVars: envWithToken };
  const dataTarget = resolveImageDataTarget(instance.imageRef);
  let composeContent = generateImageCompose(botForCompose, botDir, dataTarget);
  const appName = instance.sanitizedName;
  const processed = processComposeForCasaOS(composeContent, appName, botForCompose, { mode: isCasaOS ? 'casaos' : 'docker', hostBotDir: isCasaOS ? undefined : hostBotDirFor(botId) });
  composeContent = processed.content;

  // Config files: deliver/bind user-supplied config files (mode-aware).
  const configFiles = configFileManager.getConfigFilesStrict(botId).filter(c => c.enabled !== false);
  staleFilesInUseForBuild(instance, configFiles.length > 0);
  const delivery = newDeliveryReport();
  if (isCasaOS) {
    if (configFiles.length > 0) {
      emit(`[Config] Delivering ${configFiles.length} config file(s)`, 'info');
      composeContent = addConfigFileBinds(composeContent, appName, configFiles, (msg) => emit(msg, 'info'), delivery);
    }
  } else {
    // Docker mode: align the ./data bind + deliver/bind config files locally.
    const restore = configFileManager.getDeliveredOverrides(botId);
    composeContent = prepareDockerBotFiles(composeContent, getBotDir(botId), hostBotDirFor(botId), null, configFiles, (msg) => emit(msg, 'info'), delivery, restore);
    recordDeliveredOverrides(botId, delivery, emit, restore);
  }
  refuseUndelivered(delivery);

  // Docker mode: publish the bot's web UI on a host port (no gateway).
  if (!isCasaOS) composeContent = applyDockerHostPort(composeContent, instance, unrecorded);

  // Same rule as the git lanes: a rebuilt compose missing the standby service
  // would destroy the replica on the next up --remove-orphans.
  const standby = standbyRecordNow(botId, instance);
  if (standby && !standby.copyCleared) {
    composeContent = addFleetPostgresReplicaService(composeContent, botForCompose, standby, { mode: isCasaOS ? 'casaos' : 'docker' });
    emit(`[Fleet] Managed Postgres standby attached (${standby.containerName})`, 'info');
  } else if (standby) {
    emit('[Fleet] Managed Postgres standby left out: its copy was cleared for a re-seed that has not finished', 'info');
  }

  composeContent = await pinCompanionsForBuild(instance, composeContent, emit);
  composeContent = withBuiltFacts(composeContent, { instance, source: null, vars: envWithToken, chosen, names: [], files: {} });
  refuseUnownedStorage(instance, appName, composeContent, isCasaOS);

  if (isCasaOS) {
    if (processed.sidecarInjected) {
      emit('[PCS] Writing status page...', 'info');
      await writeStatusPage(appName, generateStatusPageHtml(instance), (msg) => emit(msg, 'info'));
    }
    if (configFiles.length > 0) {
      emit('[PCS] Writing config files...', 'info');
      const restore = configFileManager.getDeliveredOverrides(botId);
      const written = await writeConfigFiles(appName, configFiles, (msg) => emit(msg, 'info'), newDeliveryReport(), restore);
      recordDeliveredOverrides(botId, written, emit, restore);
      refuseUndelivered(written);
    }
  }

  // Write .botmanager marker (CasaOS AppData folder, or the bot dir in docker mode)
  writeBotManagerMarker(instance, appName, isCasaOS);

  await writeBuiltCompose(botDir, appName, composeContent, isCasaOS, emit, () => recordBuiltMounts(botId, configFiles, emit));
  return finishBuild(instance, emit, unrecorded, run);
}

// Safe defaults for build args a Dockerfile commonly declares WITHOUT a default
// and expects to be supplied externally (compose/build script). Only applied when
// the Dockerfile declares the bare `ARG NAME` (no `=default`) and the compose did
// not already provide it, so a real author default is never overridden.
const KNOWN_BUILD_ARG_DEFAULTS: Record<string, string> = {
  USER: 'node',
  UID: '1000',
  GID: '1000',
  PUID: '1000',
  PGID: '1000',
  NODE_VERSION: '24',
};

// When a repo ships its own Dockerfile, detection.type stays 'dockerfile'; the
// real language lives in packageManager. Used to generate a fallback Dockerfile
// if the repo's own Dockerfile fails to build.
function languageTypeFromDetection(detection: DetectionResult): DetectionResult['type'] {
  switch (detection.packageManager) {
    case 'npm': case 'yarn': case 'pnpm': case 'bun': return 'nodejs';
    case 'pip': case 'poetry': case 'uv': case 'pipenv': case 'setuptools': return 'python';
    case 'go': return 'go';
    case 'cargo': return 'rust';
    case 'maven': case 'gradle': return 'java';
    case 'dotnet': return 'csharp';
    default: return 'unknown';
  }
}

function fillKnownDockerfileArgs(dockerfilePath: string, provided: Record<string, string>): Record<string, string> {
  let text: string;
  try {
    text = fs.readFileSync(dockerfilePath, 'utf-8');
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  const re = /^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/gm;   // bare `ARG NAME`, no '='
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    if (name in provided || name in out) continue;
    const def = KNOWN_BUILD_ARG_DEFAULTS[name.toUpperCase()];
    if (def !== undefined) out[name] = def;
  }
  return out;
}

const fleetDbContainer = (instance: InstanceConfig): string => instance.fleetDb?.containerName || `${instance.sanitizedName}-fleet-postgres`;

/**
 * The app's own managed database that a build attaches, or null: the decision of ensureFleetDataBackend, without what that
 * one makes. `stored`: the record's env under the whole env store. A blank `url` has no password yet.
 */
function managedBackend(instance: InstanceConfig, stored: Record<string, string>, forMigrate = false): { containerName: string; url: string; password: string } | null {
  const spec = findAppCapabilities(instance.sourceUrl)?.companionDb;
  if (!spec) return null;
  // An app declaring no mode key has no operator opt-in gate: the URL semantics
  // below decide alone.
  if (!forMigrate && spec.env.mode && (stored[spec.env.mode.key] || '').trim().toLowerCase() !== spec.env.mode.value) return null;
  const containerName = fleetDbContainer(instance);
  const url = (stored[spec.env.url] || '').trim();
  if (!instance.fleetDb && (instance.fleetJoin || joinOwed(instance) || isJoinCode(url) || isBackendUrlList(url))) return null;
  if (url === '') return { containerName, url, password: '' };
  let password: string;
  try {
    password = decodeURIComponent(new URL(url).password);
  } catch {
    return null;
  }
  const a = readDatabaseUrl(url).addresses[0];
  if (!a) return null;
  const bare = (h: string) => h.replace(/^\[|\]$/g, '').toLowerCase();
  // Managed = the sidecar's container name, OR the replication posture's public
  // host (the canonical URL rewrite points at the same sidecar through the
  // published port; treating it as external would drop the database service
  // from the next rebuild's compose).
  const replicationHost = instance.fleetDb?.replication?.publicHost;
  if (a.host !== containerName.toLowerCase() && !(replicationHost && a.host === bare(replicationHost))) return null;   // external lane
  return { containerName, url, password };
}

/**
 * Managed fleet data backend (Postgres sidecar). Structural trigger, no bot
 * names: the app's capability record declares a companion database AND the
 * stored env carries the record's opt-in mode value. A blank stored URL is the
 * managed lane: the first match generates the credentials, writes the URL into
 * the encrypted env store and stamps instance.fleetDb; redeploys reuse the
 * stored URL + record verbatim (never regenerated). A URL pointing anywhere
 * else is the external lane (no sidecar). Flipping the mode back stops the
 * injection but KEEPS the volume and the record (data retention). Returns what
 * the compose injection needs, or null when no sidecar applies.
 */
export function ensureFleetDataBackend(instance: InstanceConfig, opts: { forMigrate?: boolean; onMint?: (minted: MintedDatabase) => void } = {}): { containerName: string; volume: string; password: string; user: string; db: string } | null {
  const spec = findAppCapabilities(instance.sourceUrl)?.companionDb;
  if (!spec) return null;

  // Decision logic reads the FULL store over the record (the adopt lane writes
  // the mode key store-only); mergedEnvVars first so a broken store refuses
  // here instead of reading as opted-out and dropping the sidecar service.
  const managed = managedBackend(instance, { ...mergedEnvVars(instance), ...envManager.getEnvVars(instance.id) }, opts.forMigrate);
  if (!managed) return null;

  const { containerName, url } = managed;
  const plainVolume = `${instance.sanitizedName}-fleet-postgres-data`;
  const volume = instance.fleetDb?.volume || (keptVolumeReason(plainVolume) ? `${plainVolume}-${stampOf(Date.now())}` : plainVolume);

  if (url === '') {
    // Postgres keeps the password a volume was initialized with, so a new one
    // minted over a kept volume (a Remove that kept data, then a same-name
    // install) locks the app out of that database.
    const state = dockerClient.volumeState(volume);
    if (state === 'exists') {
      const kept = `The database volume ${volume} already exists (an earlier install under this name kept it), and a new password would not open it.`;
      if (opts.forMigrate) throw new Error(`${kept} Put that install's database URL back into ${spec.env.url}, or remove the volume by hand if it holds nothing to keep`);
      throw new Error(`${kept} To use that database, put that install's Database URL back: on the bot screen press E Env, go to ${spec.env.url}, press Tab to move from the name to its value (the bottom line then shows Ctrl+P Vault), press Ctrl+P and pick the URL from the vault, where a Delete that kept the environment values put it. Save, and answer Y when it asks to save anyway: the database is not running before a build, so the manager cannot test it yet. Then press B Build. An install form filled with Ctrl+L (Load envs) on the Name field has it from the start. To begin with an empty database, install the bot under another name; remove the volume by hand only if it holds nothing to keep`);
    }
    if (state === 'unknown') {
      throw new Error(`Docker did not say whether the database volume ${volume} exists, so the manager can't confirm a new database password is safe to mint; try again`);
    }
    const password = crypto.randomBytes(24).toString('base64url');
    const newUrl = `postgresql://${spec.user}:${password}@${containerName}:5432/${spec.database}`;
    const minted: MintedDatabase = { key: spec.env.url, url: newUrl, password, stored: envManager.snapshotStoredKeys(instance.id, [spec.env.url]), record: instance.fleetDb, recorded: false };
    opts.onMint?.(minted);
    envManager.setEnvVars(instance.id, { [spec.env.url]: newUrl });
    stampFleetDb(instance, { containerName, user: spec.user, db: spec.database, volume, password });
    minted.recorded = true;
    return { containerName, volume, password, user: spec.user, db: spec.database };
  }

  if (!instance.fleetDb) stampFleetDb(instance, { containerName, user: spec.user, db: spec.database, volume });
  return { containerName, volume, password: managed.password, user: instance.fleetDb!.user, db: instance.fleetDb!.db };
}

/** Whether an install under the same name, given these stored env values, opens this instance's managed database again. */
export function sameNameInstallReusesDb(instance: InstanceConfig, env: Record<string, string>): boolean {
  const spec = findAppCapabilities(instance.sourceUrl)?.companionDb;
  if (!spec || !instance.fleetDb) return false;
  if (spec.env.mode && (env[spec.env.mode.key] || '').trim().toLowerCase() !== spec.env.mode.value) return false;
  const url = (env[spec.env.url] || '').trim();
  if (!url || isJoinCode(url) || isBackendUrlList(url)) return false;
  return instance.fleetDb.volume === `${instance.sanitizedName}-fleet-postgres-data`
    && readDatabaseUrl(url).addresses[0]?.host === `${instance.sanitizedName}-fleet-postgres`;
}

/** A database URL and record a build made, with what the env store and the instance held before. `recorded`: the record was saved too. */
interface MintedDatabase { key: string; url: string; password: string; stored: envManager.StoredKeys; record: FleetDbRecord | undefined; recorded: boolean }

/**
 * The database an earlier build made a URL and record for and was cut before it wrote a compose with it: no deployed
 * compose has the record's password, and docker says that its volume does not exist. Null when there is none.
 */
function unbuiltDatabase(botId: string): MintedDatabase | null {
  const instance = getBot(botId);
  const record = instance?.fleetDb;
  const key = instance && findAppCapabilities(instance.sourceUrl)?.companionDb?.env.url;
  if (!key || !record?.password || readDeployedCompose(botId)?.includes(record.password)) return null;
  const url = envManager.getEnvVars(botId)[key] || '';
  if (!url.includes(`:${record.password}@${record.containerName}:`) || dockerClient.volumeState(record.volume) !== 'absent') return null;
  return { key, url, password: record.password, stored: { keys: [key], vars: {}, encrypted: {}, secret: [] }, record: undefined, recorded: true };
}

/** After a failed build: puts the URL and the record back unless the deployed compose has the database they are for. */
function putBackMintedDatabase(botId: string, appName: string, minted: MintedDatabase, emit: EmitFn): void {
  if (readDeployedCompose(botId, appName)?.includes(minted.password)) return;
  try {
    if (envManager.getEnvVars(botId)[minted.key] === minted.url) envManager.restoreStoredKeys(botId, minted.stored);
    if (!minted.recorded) return;
    const registry = loadRegistry();
    const inst = recordToUpdate(registry, botId, false);
    if (inst?.fleetDb?.password !== minted.password) return;
    if (minted.record) inst.fleetDb = minted.record;
    else delete inst.fleetDb;
    inst.updatedAt = new Date().toISOString();
    saveRegistry(registry);
  } catch (err) {
    emit(`[Fleet] The build failed before its new database was added, and the database URL ${minted.recorded ? 'and record it had saved could not all' : 'it had saved could not'} be taken back (${err instanceof Error ? err.message : String(err)}). Build again before the next Restart: until a build succeeds, ${minted.key} can name a database that does not exist`, 'warning');
  }
}

/** Persist the fleetDb record on the instance, in-memory and in the registry (the URL lives only in the encrypted env store). */
function stampFleetDb(instance: InstanceConfig, record: FleetDbRecord): void {
  const registry = loadRegistry();
  const inst = recordToUpdate(registry, instance.id, false);
  if (inst) {
    inst.fleetDb = record;
    inst.updatedAt = new Date().toISOString();
    saveRegistry(registry);
  }
  instance.fleetDb = record;
}

/**
 * The database services of a built compose, each written with its pinned image (the record's digest, the deployed
 * compose's, the running container's, or the tag's) under the key its existing container carries; the records get the
 * digest before the compose is written, and a refused save is logged. `snapshot`: the record the build holds, used
 * while the list of bots cannot be read.
 */
async function pinCompanionsForBuild(snapshot: InstanceConfig, content: string, emit: EmitFn): Promise<string> {
  const botId = snapshot.id;
  const bots = listedBots();
  const instance = bots ? bots.find(b => b.id === botId) : snapshot;
  if (!instance) return content;
  let compose: any;
  try {
    compose = YAML.parseDocument(content).toJSON();
  } catch {
    return content;
  }
  const companions = dbPin.companionServices(compose, instance);
  if (companions.length === 0) return content;
  let deployed: Record<string, any> = {};
  try {
    const p = resolveComposePath(botId, instance.sanitizedName);
    if (fs.existsSync(p)) deployed = YAML.parseDocument(fs.readFileSync(p, 'utf-8')).toJSON()?.services ?? {};
  } catch { /* nothing deployed to carry over */ }
  const patches: Array<[dbPin.Companion, CompanionRecordPatch]> = [];
  for (const c of companions) {
    const svc = compose.services[c.key];
    const dep = Object.entries(deployed).find(([, s]) => s?.container_name === c.containerName);
    const rec = c.owner ? instance[c.owner] : undefined;
    const repository = dbPin.imageRepository(c.image);
    if ((dbPin.DB_REPOSITORIES as readonly string[]).includes(repository) && !dbPin.isDigestRef(c.image)) {
      const pin = await dbPin.resolveCompanionImage({ recorded: rec?.image, deployed: dep?.[1]?.image, containerName: c.containerName, tag: c.image });
      svc.image = pin.image;
      if (!pin.pinned) emit(dbPin.unpinnedLine(c.containerName, c.image, pin.error), 'warning');
      else if (rec?.image !== pin.image) patches.push([c, { image: pin.image }]);
    }
    if (!c.owner) {
      const stored = dep ? dbPin.definitionLabel(dep[1]) : dbPin.DB_DEFINITION_VERSION;
      if (stored !== undefined) dbPin.setDefinitionLabel(svc, stored);
    }
    const live = await dbPin.containerServiceKey(c.containerName);
    const keep = live && /^[A-Za-z0-9._-]+$/.test(live) ? live : dep?.[0];
    if (keep && keep !== c.key && !compose.services[keep]) dbPin.renameService(compose, c.key, keep);
  }
  for (const [c, patch] of patches) recordCompanionBestEffort(botId, c, patch, emit);
  return YAML.stringify(compose, { lineWidth: 0 });
}

function buildGitInstance(instance: InstanceConfig, emit: EmitFn, isCasaOS: boolean, run: BuildRun): Promise<LaneResult> {
  if (!instance.sourceId) return buildGitInstanceHeld(instance, emit, isCasaOS, run);
  const { sourceId } = instance;
  return sourceManager.withSourceLock(sourceId, async () => {
    try {
      return await buildGitInstanceHeld(instance, emit, isCasaOS, run);
    } finally {
      if (run.at) {
        await sourceManager.resetSourceToOrigin(sourceId).catch(err =>
          emit(`[Fetch] Warning: the source could not be put back on its newest commit (${errorText(err, text => cleanNow(instance.id, text))}); its next fetch tries again`, 'warning'));
      }
    }
  });
}

async function buildGitInstanceHeld(
  instance: InstanceConfig,
  emit: EmitFn,
  isCasaOS: boolean,
  run: BuildRun,
): Promise<LaneResult> {
  const botId = instance.id;
  const unrecorded: Unsaved[] = [];
  let envFileNotWritten: string | null = null;
  let pinnedCommit: string | null = null;
  const log = logCollectors.get(botId);

  // Resolve source repo path: fetch from origin first so build uses latest commits
  let repoPath: string;
  // Read before the fetch: a source that is changed while the build runs differs from this one and is built next.
  const builtSource = sourceOf(instance);
  if (instance.sourceId) {
    repoPath = sourceManager.getSourceRepoPath(instance.sourceId);
    log.step('fetch');
    if (run.at) {
      emit(`[Fetch] Building commit ${run.at.slice(0, 7)} of the source; nothing is fetched`, 'info');
      try {
        await sourceManager.resetSourceTo(instance.sourceId, run.at);
      } catch (err) {
        const error = `the source could not be set to that commit: ${answeredErrorText(botId, err).trim()}`;
        emit(`[Error] Build failed: ${error}`, 'error');
        await stampFailureFromDocker(botId, instance.status);
        return { success: false, error };
      }
    } else try {
      emit('[Fetch] Pulling latest commits from origin...', 'info');
      const fetchResult = await sourceManager.fetchSourceHeld(instance.sourceId);
      if (builtSource && fetchResult.clonedBranch) builtSource.branch = fetchResult.clonedBranch;
      if (fetchResult.hasUpdates) {
        emit(`[Fetch] Source updated with ${fetchResult.behindBy} new commit(s)`, 'success');
      } else {
        emit('[Fetch] Source already up to date', 'info');
      }
      if (fetchResult.copyError) emit(`[Fetch] Warning: ${fetchResult.copyError}`, 'warning');
    } catch (err: any) {
      if (run.requireFetch) {
        run.unfetched = true;
        const error = `the source could not be fetched (${sourceManager.withoutCredential(cleanNow(botId, String(err?.message || err)), sourceManager.getSource(instance.sourceId)?.url ?? '')})`;
        emit(`[Error] Build failed: ${error}`, 'error');
        await stampFailureFromDocker(botId, instance.status);
        return { success: false, error };
      }
      emit(`[Fetch] Warning: could not fetch from origin (${err?.message || err}); building from local repo`, 'warning');
      try {
        await sourceManager.restoreCheckout(instance.sourceId);
      } catch (resetErr) {
        const error = `the source could not be fetched, and its files here could not be put on the newest commit fetched before (${answeredErrorText(botId, resetErr)})`;
        emit(`[Error] Build failed: ${error}`, 'error');
        await stampFailureFromDocker(botId, instance.status);
        return { success: false, error };
      }
      log.closeStep('failed', 'fetch');
    }
    log.step('build');
    pinnedCommit = await sourceManager.readSourceHead(instance.sourceId);
    run.commit = pinnedCommit;
    if (!fs.existsSync(repoPath)) {
      emit('[Error] Source repository not found', 'error');
      await stampFailureFromDocker(botId, instance.status);
      return { success: false, error: 'Source repository not found' };
    }
  } else {
    emit('[Error] Git instance has no sourceId', 'error');
    await stampFailureFromDocker(botId, instance.status);
    return { success: false, error: 'Git instance has no sourceId' };
  }

  const botDir = getBotDir(botId);
  const dataPath = getDataPath(botId);
  const imageStamp = stampOf(Date.now());
  const imageName = builtImageName(instance, imageStamp);
  const imageOpts = (args: Record<string, string>) => {
    const hidden = hiddenNow(botId);
    const secrets = buildArgSecrets(args, envManager.getEnvVarsWithStatus(botId).chosen);
    hidden.add(secrets);
    // The platform's password can be an ordinary word, so the answer hides it only when the build or the bot was given it.
    const platform = process.env.APP_DEFAULT_PASSWORD;
    const shown = platform && [...secrets, ...recordSecrets(instance)].includes(platform) ? undefined : platform;
    return {
      // An unread commit is written as empty, so a label of the base image never stands in for it.
      labels: { [IMAGE_BOT_LABEL]: botId, [IMAGE_COMMIT_LABEL]: pinnedCommit ?? '' },
      scrub: (text: string) => readHidden(botId, hidden).clean(text, shown),
      scrubCut: (text: string) => hidden.clean(text),
    };
  };
  fs.mkdirSync(dataPath, { recursive: true });

  // Tear down any ghost compose project from a previous bot manager install
  // (compose file at the CasaOS metadata path would otherwise be overwritten
  // while old containers keep running under the old project label)
  if (isCasaOS) {
    const earlyAppName = instance.sanitizedName;
    const pcsDataRoot = process.env.DATA_ROOT || '/DATA';
    const metadataComposePath = path.join(pcsDataRoot, 'AppData', 'casaos', 'apps', earlyAppName, 'docker-compose.yml');
    if (fs.existsSync(metadataComposePath)) {
      const owner = await composeProjectOwner(earlyAppName, botId);
      if (owner.kind === 'unknown') {
        const refusal = `cannot tell who owns ${earlyAppName}: ${owner.reason}`;
        emit(`[Error] ${refusal}`, 'error');
        await stampFailureFromDocker(botId, instance.status);
        return { success: false, error: refusal };
      }
      if (owner.kind === 'other') {
        emit(`[Cleanup] Stale compose found at ${metadataComposePath} (${owner.evidence}, current=${botId}), tearing down ghost containers`, 'warning');
        try {
          const downResult = await casaosApi.composeDown(earlyAppName, metadataComposePath, (msg) => emit(`[Compose down] ${msg}`, 'info'));
          if (!downResult.success) {
            emit(`[Cleanup] composeDown reported: ${downResult.error || 'failed'}; continuing`, 'warning');
          }
        } catch (err: any) {
          emit(`[Cleanup] composeDown threw: ${err?.message || err}; continuing`, 'warning');
        }
      }
    }
  }

  emit('[Detect] Detecting bot type...', 'info');
  const detection = detectBotType(repoPath);
  emit(`[Info] Detected: ${detection.type} bot (compose: ${detection.hasCompose}, databases: [${detection.databases.join(', ')}], music: ${detection.hasMusic}, lavalink: ${detection.needsLavalink}, web: ${detection.hasWebDashboard})`, 'info');
  saveBesideBuild(unrecorded, 'what the build detected', () => updateInstanceDetection(botId, detection));

  // Before env assembly so a freshly provisioned database URL rides this deploy.
  const fleetDb = ensureFleetDataBackend(instance, { forMigrate: getBot(botId)?.migrate?.companion === true, onMint: minted => { run.minted = minted; } });

  const internalUrl = process.env.BOT_MANAGER_INTERNAL_URL || `http://discordbotmanagerapp:${process.env.PORT || '8080'}`;
  const envWithToken = { ...mergedEnvVars(instance), BOT_MANAGER_UPDATE_TOKEN: instance.updateToken || '', BOT_ID: instance.id, BOT_MANAGER_INTERNAL_URL: internalUrl };
  const { chosen } = envManager.getEnvVarsWithStatus(botId);
  const botWithEnv: any = { ...instance, envVars: envWithToken };

  const existingComposePath = hasExistingCompose(repoPath);
  let composeContent: string;
  let appName: string;
  let buildTarget: string | null = null;
  let sidecarInjected = false;
  let droppedGatewayBinds: string[] = [];
  let composeBuildArgs: Record<string, string> = {};
  let builtNames: string[] = [];
  let usedGeneratedDockerfile = false;

  if (existingComposePath) {
    emit(`[Info] Using existing compose file: ${existingComposePath}`, 'info');

    const buildInfo = getComposeBuildInfo(repoPath);
    buildTarget = buildInfo.buildTarget;

    if (buildTarget) {
      emit(`[Config] Found build target: ${buildTarget}`, 'info');
    }

    // Read original compose
    let rawCompose = fs.readFileSync(existingComposePath, 'utf-8');
    const originalComposeName = extractAppName(rawCompose);
    appName = instance.sanitizedName;

    // Apply name substitution if we have an original compose name to replace
    let scopedContainerNames: Set<string> | undefined;
    if (originalComposeName === appName) {
      scopedContainerNames = substituteComposeNames(rawCompose, originalComposeName, appName).scopedContainerNames;
    }
    if (originalComposeName && originalComposeName !== appName) {
      let substituted;
      try {
        substituted = substituteComposeNames(rawCompose, originalComposeName, appName, instance.titleName);
      } catch (err: any) {
        throw new Error(`Name substitution refused: ${err?.message || err}`);
      }
      rawCompose = substituted.content;
      scopedContainerNames = substituted.scopedContainerNames;
      emit(`[Info] Substituted compose name: ${originalComposeName} -> ${appName}`, 'info');
      for (const note of substituted.notes) emit(note, 'info');
      // Substitution renamed the build-target service (its key and x-casaos.build),
      // so re-derive buildTarget from the substituted compose. Otherwise the image
      // swap below matches the old service name, no-ops, and the container keeps the
      // source's original (unbuilt) image - which is exactly how a 2nd instance ended
      // up running the upstream GHCR image instead of its freshly built one.
      if (buildTarget) {
        buildTarget = extractBuildTarget(rawCompose) || buildTarget;
      }
    }

    if (isCasaOS) {
      const refusal = appIdFolderRefusal(instance, rawCompose);
      if (refusal) throw new Error(refusal);
    }

    // Apply variable substitution
    builtNames = substitutedNames(rawCompose, buildSubstitutionVariables(botWithEnv));
    rawCompose = applyVariableSubstitution(rawCompose, botWithEnv);

    // Apply deployment processing (mode-aware: casaos vs plain docker)
    {
      const processed = processComposeForCasaOS(rawCompose, appName, botWithEnv, { mode: isCasaOS ? 'casaos' : 'docker', hostBotDir: isCasaOS ? undefined : hostBotDirFor(botId), scopedContainerNames: substituteVariablesInNames(scopedContainerNames, botWithEnv) });
      composeContent = processed.content;
      sidecarInjected = processed.sidecarInjected;
      droppedGatewayBinds = processed.droppedGatewayBinds || [];
      for (const note of processed.networkNotes || []) emit(note, 'info');
    }

    if (fleetDb) {
      composeContent = addFleetPostgresService(composeContent, botWithEnv, fleetDb, { mode: isCasaOS ? 'casaos' : 'docker' });
      emit(`[Fleet] Managed Postgres sidecar attached (${fleetDb.containerName})`, 'info');
    }

    emit(`[Info] App name: ${appName}`, 'info');

    if (buildTarget) {
      composeBuildArgs = extractComposeBuildArgs(rawCompose, buildTarget);
      if (Object.keys(composeBuildArgs).length > 0) {
        emit(`[Config] Relaying build args from compose: ${Object.keys(composeBuildArgs).join(', ')}`, 'info');
      }
      composeContent = replaceServiceImageWithBuild(composeContent, buildTarget, repoPath, imageName);
    }

    // Pre-build any service that builds from source, honoring the repo's own
    // build.context / build.dockerfile / build.args, then point each at the built
    // image. Deploy is `docker compose up` (no --build); relative contexts would
    // otherwise resolve against the metadata dir, not the repo, and fail.
    const buildSvcs = findBuildServices(composeContent, repoPath, buildTarget);
    if (buildSvcs.length > 0) {
      const imageMap: Record<string, string> = {};
      const stamp = new Date().toISOString();
      for (const bs of buildSvcs) {
        const safeSvc = bs.serviceName.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
        const tag = builtImageName(instance, imageStamp, safeSvc);
        emit(`[Build] Building service '${bs.serviceName}' (dockerfile ${bs.dockerfile})...`, 'info');
        const svcArgs: Record<string, string> = {
          ...fillKnownDockerfileArgs(bs.dockerfile, bs.args),
          ...bs.args,
          BUILD_MODE: 'managed',
          BUILD_DATE: stamp,
        };
        run.buildRan = true;
        await dockerClient.buildImage(bs.context, tag, (m, key) => emit(`[Docker] ${m}`, 'info', key), svcArgs, bs.dockerfile, imageOpts(svcArgs));
        imageMap[bs.serviceName] = tag;
      }
      composeContent = replaceBuildsWithImages(composeContent, imageMap);
      emit(`[Build] Pre-built ${buildSvcs.length} compose service image(s) from source`, 'success');
    }
  } else {
    emit(`[Info] No compose file found, generating for ${detection.type} bot`, 'info');

    if (!detection.hasDockerfile && detection.type !== 'compose') {
      emit(`[Config] Generating Dockerfile for ${detection.type} bot`, 'info');
      const dockerfile = generateDockerfile(detection);
      fs.writeFileSync(path.join(repoPath, 'Dockerfile'), dockerfile);
      usedGeneratedDockerfile = true;
    }

    const backing = generatedBackingPasswords(instance, detection);
    for (const note of backing.notes) emit(note, 'info');
    composeContent = generateCompose(botWithEnv, detection, botDir, imageName, backing.passwords);
    appName = instance.sanitizedName;
    {
      const processed = processComposeForCasaOS(composeContent, appName, botWithEnv, { mode: isCasaOS ? 'casaos' : 'docker', hostBotDir: isCasaOS ? undefined : hostBotDirFor(botId) });
      composeContent = processed.content;
      sidecarInjected = processed.sidecarInjected;
      for (const note of processed.networkNotes || []) emit(note, 'info');
    }
    buildTarget = 'bot';
  }

  // Re-inject the standby on every rebuild, in EVERY compose lane: compose up
  // runs --remove-orphans, so a rebuilt compose missing this service would
  // destroy the replica.
  const standby = standbyRecordNow(botId, instance);
  if (standby && !standby.copyCleared) {
    composeContent = addFleetPostgresReplicaService(composeContent, botWithEnv, standby, { mode: isCasaOS ? 'casaos' : 'docker' });
    emit(`[Fleet] Managed Postgres standby attached (${standby.containerName})`, 'info');
  } else if (standby) {
    emit('[Fleet] Managed Postgres standby left out: its copy was cleared for a re-seed that has not finished', 'info');
  }

  composeContent = await pinCompanionsForBuild(instance, composeContent, emit);
  refuseUnownedStorage(instance, appName, composeContent, isCasaOS);

  // The image is built before anything is delivered or written, so a failed build leaves the version in place whole.
  // Commit/branch this image is built from, resolved once and shared by the
  // baked build badge (.build-meta.json) and the manager's own record so the
  // two never disagree (which is what produced a "· null" badge).
  let resolvedCommit: string | null = null;
  let resolvedBranch: string | null = null;
  if (buildTarget) {
    emit(`[Build] Building Docker image (${imageName})...`, 'info');

    // Build args: repo compose args (authoritative) + safe defaults for known
    // args the Dockerfile declares with NO default (so e.g. a parameterized
    // `COPY --chown=${USER}` does not fail with an empty USER). Our own
    // BUILD_MODE/BUILD_DATE always win.
    const dockerfileArgDefaults = fillKnownDockerfileArgs(path.join(repoPath, 'Dockerfile'), composeBuildArgs);
    const buildArgs: Record<string, string> = {
      ...dockerfileArgDefaults,
      ...composeBuildArgs,
      BUILD_MODE: 'managed',
      BUILD_DATE: new Date().toISOString()
    };
    const relayed = { ...dockerfileArgDefaults, ...composeBuildArgs };
    if (Object.keys(relayed).length > 0) {
      emit(`[Build] Build args: ${Object.keys(relayed).join(', ')}`, 'info');
    }

    // Resolve commit/branch once. Order: the repo's actual HEAD (authoritative
    // after the fetch above), then the source registry, then the commit we last
    // recorded for this bot - so a transient fetch/clone gap bakes the previous
    // commit, never null.
    if (fs.existsSync(path.join(repoPath, '.git'))) {
      try {
        const simpleGit = require('simple-git').simpleGit;
        const git = simpleGit(repoPath);
        resolvedCommit = pinnedCommit;
        const br = await git.revparse(['--abbrev-ref', 'HEAD']);
        resolvedBranch = (br || '').trim() || null;
      } catch {
        // fall through to the registry / prior-record fallbacks below
      }
    }
    if (instance.sourceId) {
      const source = sourceManager.getSource(instance.sourceId);
      if (!resolvedCommit) resolvedCommit = source?.lastCommitHash || null;
      if (!resolvedBranch) resolvedBranch = source?.branch || null;
    }
    if (!resolvedCommit) resolvedCommit = instance.lastBuiltCommit || null;
    try {
      fs.writeFileSync(
        path.join(repoPath, '.build-meta.json'),
        JSON.stringify({ commit: resolvedCommit, branch: resolvedBranch, builtAt: buildArgs.BUILD_DATE }, null, 2)
      );
    } catch (err: any) {
      emit(`[Build] Could not write .build-meta.json: ${err?.message || err}`, 'warning');
    }

    const onBuildLog: DockerLogFn = (msg, key) => emit(`[Docker] ${msg}`, 'info', key);
    run.buildRan = true;
    try {
      await dockerClient.buildImage(repoPath, imageName, onBuildLog, buildArgs, undefined, imageOpts(buildArgs));
      emit('[Done] Docker image build completed', 'success');
    } catch (buildErr: any) {
      // Fallback for a first install: the repo's own Dockerfile failed (e.g. a broken multi-stage
      // ARG/ENV scope, or build steps the host can't satisfy). If we can generate
      // one for the detected language, retry with it. A bot with a version in place keeps that version instead.
      const lang = languageTypeFromDetection(detection);
      if (usedGeneratedDockerfile || lang === 'unknown' || fs.existsSync(path.join(botDir, 'docker-compose.yml')) || (isCasaOS && platformHoldsVersion(botId, appName))) {
        throw buildErr;
      }
      emit(`[Build] Repo Dockerfile failed: ${buildErr?.message || buildErr}`, 'warning');
      emit(`[Build] Retrying with a generated ${lang} Dockerfile...`, 'warning');
      const genDockerfile = generateDockerfile({ ...detection, type: lang });
      const genPath = path.join(repoPath, 'Dockerfile.botmgr');
      fs.writeFileSync(genPath, genDockerfile);
      await dockerClient.buildImage(repoPath, imageName, onBuildLog, buildArgs, genPath, imageOpts(buildArgs));
      emit('[Done] Fallback build with generated Dockerfile completed', 'success');
    }
  } else {
    emit('[Skip] No build target, docker compose will pull images at start', 'info');
  }

  // Deliver volume dirs + user-edited config files (mode-aware).
  run.buildRan = true;
  const storedFiles = configFileManager.getConfigFilesStrict(botId);
  const configFiles = storedFiles.filter(c => c.enabled !== false);
  const botFolder = isCasaOS ? casaosBotDir(appName) : hostBotDirFor(botId);
  // Overrides an earlier build wrote: one disabled or removed since gets the repo template back.
  const before = configFileManager.readDeliveredOverrides(botId);
  const restore = before.record;
  staleFilesInUseForBuild(instance, configFiles.length > 0 || restoresRepoText(composeContent, repoPath, restore, botFolder, isCasaOS ? botFolder : getBotDir(botId)));
  const outsideBinds = outsideConfigBinds(composeContent, configFiles.map(c => c.path), botFolder, isCasaOS ? botFolder : getBotDir(botId));
  const files = configFiles.map(c => ({ ...c, repoText: configFileManager.isRepoText(c), leftToRepo: leftToRepoBind(c, outsideBinds) }));
  const leftToRepo = files.filter(c => c.leftToRepo);
  const ownFiles = files.filter(c => !c.leftToRepo);
  if (leftToRepo.length > 0) {
    emit(`[Config] Kept the mount of the compose for ${leftToRepo.map(c => c.path).join(', ')}: the stored text is the repository's own`, 'info');
    composeContent = setDeclaredBindModes(composeContent, leftToRepo);
  }
  let bindOnlyConfigs: typeof ownFiles = [];
  const delivery = newDeliveryReport();
  if (isCasaOS) {
    emit('[PCS] Creating volume directories...', 'info');
    const filePaths = [...storedFiles.map(c => c.path), ...(detection.configFiles || []).map(c => c.inContainerPath)];
    await createVolumeDirectories(composeContent, appName, repoPath, (msg) => emit(msg, 'info'), delivery, restore, [...new Set(filePaths)]);
    // A config whose path matches a bind the compose already declares is delivered
    // over that existing bind (no second bind). The rest fall through to a fresh bind.
    const handled = await applyUserConfigOverrides(composeContent, appName, files, (msg) => emit(msg, 'info'), delivery, restore);
    bindOnlyConfigs = ownFiles.filter(c => !handled.has(c.path));
    const declared = ownFiles.filter(c => handled.has(c.path));
    if (declared.length > 0) composeContent = setDeclaredBindModes(composeContent, declared);
    // Config files the compose does NOT already mount: bind them in. Injected AFTER
    // createVolumeDirectories so the file path is not created as a directory.
    if (bindOnlyConfigs.length > 0) {
      emit(`[Config] Delivering ${bindOnlyConfigs.length} config file(s)`, 'info');
      composeContent = addConfigFileBinds(composeContent, appName, bindOnlyConfigs, (msg) => emit(msg, 'info'), delivery);
    }
  } else if (repoPath || configFiles.length > 0) {
    // Docker mode: create bind dirs, deliver repo files, and deliver/bind config
    // files directly to the bot's local data dir (no /DATA, no casaos container).
    emit('[Docker] Preparing volumes and config files...', 'info');
    composeContent = prepareDockerBotFiles(composeContent, getBotDir(botId), botFolder, repoPath, files, (msg) => emit(msg, 'info'), delivery, restore, droppedGatewayBinds);
  }
  // A file with a text that is not known keeps it: it can be the bot's own.
  const unknown = deliveredLost(before, deployedBuiltFacts(botId, appName, isCasaOS ? 'casaos' : 'docker'))
    ? boundRepoFiles(composeContent, repoPath, [...storedFiles.map(c => c.path), ...repoConfigDefaults(repoPath, instance.sourceUrl ?? '').keys()], botFolder, isCasaOS ? botFolder : getBotDir(botId))
    : before.unknown;
  const carried = { ...restore, ...unknownTexts(unknown) };
  recordDeliveredOverrides(botId, delivery, emit, carried);
  refuseUndelivered(delivery);
  for (const line of otherConfigReaders(composeContent, ownFiles.filter(c => !c.repoText).map(c => c.path), botFolder)) emit(`[Config] In the new compose, ${line}`, 'info');

  // Write .botmanager marker (CasaOS AppData folder, or the bot dir in docker mode)
  writeBotManagerMarker(instance, appName, isCasaOS);

  // CasaOS: execute pre-install command
  if (isCasaOS) {
    await executeInstallCommand('pre', composeContent, (msg) => emit(msg, 'info'));
    if (sidecarInjected) {
      emit('[PCS] Writing status page...', 'info');
      await writeStatusPage(appName, generateStatusPageHtml(instance), (msg) => emit(msg, 'info'));
    }
    if (bindOnlyConfigs.length > 0) {
      emit('[PCS] Writing config files...', 'info');
      const written = await writeConfigFiles(appName, bindOnlyConfigs, (msg) => emit(msg, 'info'), newDeliveryReport(), restore);
      recordDeliveredOverrides(botId, written, emit, { ...carried, ...delivery.delivered });
      refuseUndelivered(written);
    }
  }

  // Docker mode: publish the bot's web UI on a host port (no gateway).
  if (!isCasaOS) composeContent = applyDockerHostPort(composeContent, instance, unrecorded);
  composeContent = withDevSite(composeContent, instance, isCasaOS);
  composeContent = withBuiltFacts(composeContent, { instance, source: sourcePrint(builtSource), vars: envWithToken, chosen, names: builtNames, files: repoTexts(composeContent, repoPath, botFolder) });

  await writeBuiltCompose(botDir, appName, composeContent, isCasaOS, emit, () => recordBuiltMounts(botId, configFiles, emit, outsideBinds.keys()));
  saveBesideBuild(unrecorded, 'the address of the dev site', () => recordDevSite(instance, YAML.parseDocument(composeContent).toJSON()));

  // The deployed compose is the switch between versions: nothing after it fails the build.
  if (isCasaOS) {
    try {
      await writeComposeEnvFile(appName, buildEffectiveEnv(instance), (msg) => emit(msg, 'info'));
    } catch (err) {
      envFileNotWritten = `the .env file (${err instanceof Error ? err.message : String(err)}; the next start writes it again)`;
    }
  }

  // Record the commit this was built from so the manager's record and the bot's
  // baked badge agree. Prefer the value baked into the image; otherwise (no
  // build target) read the repo, then the source registry.
  if (instance.sourceId) {
    let recordCommit = pinnedCommit;
    const headNow = await sourceManager.readSourceHead(instance.sourceId);
    if (!pinnedCommit) {
      unrecorded.push({ text: 'the built commit: the commit of the source checkout could not be read', why: '' });
    } else if (headNow !== pinnedCommit) {
      unrecorded.push({ text: `the built commit: the source moved from ${pinnedCommit.substring(0, 7)} to ${headNow ? headNow.substring(0, 7) : 'an unreadable commit'} during the build; build again`, why: '' });
      recordCommit = null;
    }
    if (recordCommit) saveBesideBuild(unrecorded, 'the built commit', () => updateLastBuiltCommit(botId, recordCommit));
  }

  const built = await finishBuild(instance, emit, unrecorded, run);
  if (!envFileNotWritten) return built;
  const notWritten = `The build completed, but these changes were not applied: ${envFileNotWritten}`;
  emit(`[Warning] ${notWritten}`, 'warning');
  // The start behind the build of a chain writes the file again, and tells it when it cannot.
  if (run.forStart && chainRules.has(activeOps.get(botId) ?? '')) return built;
  return { ...built, warning: [notWritten, built.warning].filter(Boolean).join('; '), notApplied: [envFileNotWritten] };
}

// ─── Logs & Stats ───

export async function getBotLogs(botId: string, tail = 100): Promise<{ success: boolean; logs?: string[]; notes?: string[]; error?: string; unanswered?: true }> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotText() };

  // The recorded ids keep a stopped container's logs; docker adds the ones an
  // in-place apply or an external recreate started since.
  const live = await runningProjectContainerIds(instance.sanitizedName);
  if (live === undefined) return { success: false, unanswered: true, error: 'could not read logs from docker: docker did not answer' };
  const containerIds = [...new Set([...(instance.containerIds || []), ...live])];
  if (containerIds.length === 0) return { success: false, error: 'Bot has no containers' };

  try {
    const allLogs: Array<{ text: string; container: string; timestamp: string | null; entries: number }> = [];
    const unread: string[] = [];
    const damaged: Array<{ container: string; d: { readable: number; since: string | null } }> = [];
    let read = 0;
    for (const containerId of containerIds) {
      try {
        const logEntries = await dockerClient.getContainerLogs(containerId, Math.ceil(tail / containerIds.length));
        const containerName = containerId.substring(0, 12);
        if ('gone' in logEntries) continue;
        if ('error' in logEntries) { unread.push(`${containerName}: ${logEntries.error}`); continue; }
        read++;
        if (logEntries.damaged) damaged.push({ container: containerName, d: logEntries.damaged });
        for (const e of logEntries.entries) {
          if (logEntries.damaged && e.timestamp === null) continue;
          allLogs.push({ text: `[${e.timestamp ?? 'time unknown'}] [${containerName}] ${e.message}`, container: containerName, timestamp: e.timestamp, entries: dockerClient.logEntryCount(e) });
        }
      } catch (err) {
        console.warn(`[ContainerManager] Failed to get logs from container ${containerId}:`, err);
      }
    }
    if (unread.length > 0) {
      return { success: false, unanswered: true, error: `could not read logs from docker: ${unread.join('; ')}` };
    }
    if (read === 0) return { success: false, error: 'the recorded containers no longer exist and docker runs none for this bot' };
    allLogs.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    const shown = allLogs.slice(-tail);
    if (damaged.length === 0) return { success: true, logs: shown.map((l) => l.text) };
    const restart = await restartRecreatesContainers(botId);
    const notes = damaged.map(({ container, d }) => {
      const mine = shown.filter((l) => l.container === container && l.timestamp !== null);
      const count = mine.reduce((sum, l) => sum + l.entries, 0);
      return `${container}: ${dockerClient.damagedLogNotice(d, { restart, shown: { count, since: mine[0]?.timestamp ?? null } })}`;
    });
    return { success: true, logs: shown.map((l) => l.text), notes };
  } catch (error) {
    return { success: false, error: String(error) };
  }
}

export async function restartRecreatesContainers(botId: string): Promise<boolean> {
  const instance = getBot(botId);
  // A bot not recorded as running may skip compose down on Restart, and up -d then reuses its exited container.
  if (!instance || instance.status !== 'running') return false;
  try {
    if ((await getDeploymentMode()) === 'casaos') return fs.existsSync(resolveComposePath(botId, resolveAppName(botId)));
    return fs.existsSync(path.join(getBotDir(botId), 'docker-compose.yml'));
  } catch {
    return false;
  }
}

/** The app container's memory use and limit alone, for the memory reading; null running when docker did not answer. */
export async function getAppMemory(instance: InstanceConfig): Promise<AppMemory> {
  const appId = await runningAppContainerId(instance.id, instance.sanitizedName);
  if (appId === undefined) return { running: null, error: 'docker did not answer' };
  if (appId === null) return { running: false };
  const stats = await dockerClient.getContainerStats(appId);
  if ('gone' in stats) return { running: false };
  if ('error' in stats) return { running: null, error: stats.error };
  return { running: true, useMb: stats.memoryUsageMB, limitMb: stats.memoryLimitMB };
}

export async function getBotStats(botId: string): Promise<{ success: boolean; stats?: { cpuPercent: number; memoryUsageMB: number; memoryLimitMB: number }; error?: string; unanswered?: true }> {
  const instance = getBot(botId);
  if (!instance) return { success: false, error: noBotText() };

  // Docker, not the record, says whether the app runs: a 'building' record
  // may be serving, and a 'running' one may have crashed.
  const appId = await runningAppContainerId(botId, instance.sanitizedName);
  if (appId === undefined) return { success: false, unanswered: true, error: 'could not read stats from docker: docker did not answer' };
  if (appId === null) return { success: false, error: 'Bot is not running' };
  const containerIds = await runningProjectContainerIds(instance.sanitizedName);
  if (containerIds === undefined) return { success: false, unanswered: true, error: 'could not read stats from docker: docker did not answer' };
  if (containerIds.length === 0) return { success: false, error: 'Bot is not running' };

  try {
    let totalCpuPercent = 0;
    let totalMemoryUsageMB = 0;
    let totalMemoryLimitMB = 0;

    for (const containerId of containerIds) {
      try {
        const stats = await dockerClient.getContainerStats(containerId);
        if ('gone' in stats) continue;
        if ('error' in stats) {
          return { success: false, unanswered: true, error: `could not read stats from docker: ${stats.error}` };
        }
        totalCpuPercent += stats.cpuPercent;
        totalMemoryUsageMB += stats.memoryUsageMB;
        totalMemoryLimitMB += stats.memoryLimitMB;
      } catch (err) {
        console.warn(`[ContainerManager] Failed to get stats from container ${containerId}:`, err);
      }
    }

    return {
      success: true,
      stats: { cpuPercent: totalCpuPercent, memoryUsageMB: totalMemoryUsageMB, memoryLimitMB: totalMemoryLimitMB }
    };
  } catch (error) {
    return { success: false, error: String(error) };
  }
}

// ─── Container State Sync ───

/** The bots whose lane this start of the manager marked as cut, until resumeLanes runs those lanes again. */
let markedLanes: string[] = [];

/**
 * Boot-time pass: an in-flight op dies with the manager, but its transient
 * status was persisted. Reset to error so cards are not stuck disabled;
 * syncContainerStates then corrects bots whose containers are actually up.
 * A lane neither ended nor taken up by an earlier start is marked as cut.
 */
export function resetTransientStatuses(): void {
  markedLanes = [];
  const fault = registryFault();
  if (fault) { console.warn(`[Init] Transient statuses not reset: ${fault}`); return; }
  const registry = loadRegistry();
  const cut = Object.values(registry.instances).filter(i => i.lane && !i.lane.resumed && !i.lane.ended);
  if (cut.length > 0) {
    for (const instance of cut) {
      const lane = instance.lane!;
      lane.interrupted = true;
      // The cut may have fallen between the new compose and the record of its commit.
      if ((lane.op === 'update' || lane.op === 'build') && lane.step !== 'start') instance.lastBuiltCommit = null;
      console.warn(`[Init] ${instance.id}: its ${instance.lane!.op} (started ${instance.lane!.startedAt}${instance.lane!.wasRunning ? ', the bot was running' : ''}) did not finish before the manager stopped`);
    }
    try {
      saveRegistry(registry);
      markedLanes = cut.map(i => i.id);
    } catch (err) {
      console.error(`[Init] The interrupted lanes could not be marked, so none is run again: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const cutBuilds = Object.values(registry.instances).filter(i => i.chain && ['build', 'build-only'].includes(i.chain.step) && !i.chain.passed && i.lastBuiltCommit && 'missing' in workEnds.readWorkLog(i.id, i.chain.id));
  if (cutBuilds.length > 0) {
    for (const instance of cutBuilds) instance.lastBuiltCommit = null;
    try {
      saveRegistry(registry);
    } catch (err) {
      console.error(`[Init] It could not be recorded that a restart cut the build of ${cutBuilds.map(i => i.id).join(', ')}, so the commit of its last build may be a wrong one: ${errorText(err)}`);
    }
  }
  for (const instance of Object.values(registry.instances)) {
    if (instance.status === 'building' || instance.status === 'starting' || instance.status === 'stopping') {
      console.log(`[Init] ${instance.id} was '${instance.status}' when the manager stopped - marking error`);
      stampErrorBestEffort(instance.id);
    }
  }
}

export function noteResumed(botId: string, op: string): void {
  const msg = `A restart of the manager cut this ${op}, so it is run again`;
  console.log(`[ContainerManager] ${botId}: ${msg}`);
  logCollectors.get(botId).addLog(`[Resume] ${msg}`, 'warning');
}

/**
 * Runs each lane that this start marked as cut again, once: `resumed` is saved first and stays on a lane that is cut a
 * second time, so an operation that takes the server down cannot loop. Every bot's lock is taken before this returns.
 */
export function resumeLanes(): void {
  const marked = markedLanes;
  markedLanes = [];
  if (marked.length === 0) return;
  try {
    const registry = loadRegistry();
    for (const botId of marked) {
      const lane = registry.instances[botId]?.lane;
      if (lane) lane.resumed = true;
    }
    saveRegistry(registry);
  } catch (err) {
    console.error(`[Init] It could not be recorded that the cut lanes are run again, so none is: ${errorText(err)}`);
    return;
  }
  for (const botId of marked) {
    const bot = getBot(botId);
    const op = bot?.lane?.op;
    if (!bot || !op || op === 'delete') continue;
    if (bot.migrate) {
      console.warn(`[Init] ${botId}: its cut ${op} is not run again, because a data migration of this bot is open`);
      continue;
    }
    const run = op === 'update' ? pullAndRebuild : op === 'restart' ? restartBot : buildBot;
    run(botId, { resume: true })
      .then(r => { if (!r.success) console.error(`[Init] ${botId}: the cut ${op} was run again and failed: ${r.error}`); })
      .catch(err => console.error(`[Init] ${botId}: the cut ${op} could not be run again: ${errorText(err)}`));
  }
}

/**
 * Reconcile registry state with actual Docker container state.
 *
 * Detects drift from external events:
 *   - CasaOS stop/start of a managed bot
 *   - Container crash (exit, OOM, etc.)
 *   - Host reboot with restart: unless-stopped bringing containers back up
 *   - Manual docker stop/start on the host
 *
 * Only reconciles bots in terminal states (running/stopped/error). Transient
 * states (stopping/starting/building) are skipped to avoid interfering with
 * in-flight operations the manager is driving itself.
 */
export async function syncContainerStates(): Promise<void> {
  const fault = registryFault();
  if (fault) { console.warn(`[Reconciler] Skipped: ${fault}`); return; }
  const registry = loadRegistry();
  const began = ++readsBegun;
  const containers = await dockerClient.listBotContainers();
  if (!containers) { console.warn('[Reconciler] Skipped: docker did not answer the container listing'); return; }

  const checked: Record<string, ReconcileRead> = {};
  for (const instance of Object.values(registry.instances)) {
    const status = servedStatus(instance).status;
    if (status !== 'running' && status !== 'stopped' && status !== 'error') {
      continue;
    }

    const appName = resolveAppName(instance.id);
    const botContainers = recordRead(instance, containers, began);
    if (!botContainers) continue;
    const runningContainers = botContainers.filter(c => c.state === 'running');
    const runningIds = runningContainers.map(c => c.id);
    // The bot runs when its app service runs; a redis or status-page sibling
    // up beside a crash-looping app is not the bot running.
    const appService = reconcileAppService(instance.id, appName);
    const appRunning = appService && botContainers.some(c => c.service)
      ? runningContainers.some(c => c.service === appService)
      : runningContainers.length > 0;
    checked[instance.id] = reconcileReads.get(instance.id)!;
    // The start an ended lane reminds of is not owed to a bot that runs.
    if (appRunning && instance.lane?.ended && !activeOps.has(instance.id) && !clearFinishedLane(instance.id, instance.lane)) broadcastBotUpdated(instance.id);

    if (status === 'running' && runningContainers.length === 0) {
      console.log(`[Reconciler] ${instance.id} registry=running but no running containers - marking stopped`);
      recordStatusAfterDockerStep(instance.id, 'stopped', []);
    } else if (status === 'running' && !appRunning) {
      const up = runningContainers.map(c => c.service || c.name).join(', ');
      console.log(`[Reconciler] ${instance.id} registry=running but its app service is down (still up: ${up}) - marking error`);
      recordStatusAfterDockerStep(instance.id, 'error', runningIds);
    } else if (status !== 'running' && appRunning) {
      console.log(`[Reconciler] ${instance.id} registry=${instance.status} but containers are running - marking running`);
      recordStatusAfterDockerStep(instance.id, 'running', runningIds);
    } else if (status === 'running') {
      const currentIds = (instance.containerIds || []).slice().sort().join(',');
      const newIds = runningIds.slice().sort().join(',');
      if (currentIds !== newIds) {
        recordStatusAfterDockerStep(instance.id, 'running', runningIds);
      }
    }
  }
  if (broadcastFn && Object.keys(checked).length > 0) broadcastFn('bots:checked', checked);
}

/** `databaseUp`: of the recorded database, where there is a main and a copy the main's while it is not false; null without one. Every field is null before the first read and where thenRead got no answer from docker. */
type ReconcileRead = { statusCheckedAt: string | null; servicesUp: string[] | null; containersLive: string[] | null; databaseUp: DatabaseUp };

const NOT_READ: ReconcileRead = { statusCheckedAt: null, servicesUp: null, containersLive: null, databaseUp: null };

const reconcileReads = new Map<string, ReconcileRead>();

let readsBegun = 0;
/** For each bot, the number of the listing its read comes from: a listing that began earlier does not replace it. */
const readFrom = new Map<string, number>();

/**
 * The one writer of a bot's read. `containers`: docker's listing, null when docker gave none; `began`: its number.
 * Answers the bot's containers without the standalone ones, null when the read of a later listing stands.
 */
function recordRead(instance: InstanceConfig, containers: ContainerInfo[] | null, began: number): ContainerInfo[] | null {
  if ((readFrom.get(instance.id) ?? 0) > began) return null;
  readFrom.set(instance.id, began);
  if (!containers) {
    reconcileReads.set(instance.id, NOT_READ);
    return [];
  }
  // Same matching as getContainerIdsForBot (ownedBotContainers).
  // Standalone-capable service containers are excluded by exact name: the
  // fleet sidecar or a replica routinely runs ALONE (dumps, re-seeds), and
  // counting one as "the bot" flips the registry to running - which a later
  // stop turns into a compose down that kills the standby a seed fills.
  const standalone = standaloneNames(instance);
  const databaseState = (name: string): DatabaseUp => {
    const state = containers.find(c => c.name === name)?.state;
    return state === 'restarting' || state === 'paused' ? state : state === 'running';
  };
  const botContainers = ownedBotContainers(containers, instance.id, resolveAppName(instance.id)).filter(c => !standalone.has(c.name));
  reconcileReads.set(instance.id, {
    statusCheckedAt: new Date().toISOString(),
    servicesUp: botContainers.filter(c => c.state === 'running').map(c => c.service || c.name),
    containersLive: liveContainers(containers, instance).map(c => c.service || c.name),
    databaseUp: standalone.size > 0 ? databaseUpOf([...standalone].map(databaseState)) : null,
  });
  return botContainers;
}

/**
 * Awaits an operation that stops or starts containers of the bot, then reads them, however it ended. A stop refused with
 * STOP_UNSEEN changed no container, so the read before it stands when docker does not answer this one either.
 */
async function thenRead(botId: string, operation: Promise<LaneResult>): Promise<LaneResult> {
  let refused = false;
  try {
    const result = await operation;
    refused = !!result.error?.startsWith(STOP_UNSEEN);
    return result;
  } finally {
    const began = ++readsBegun;
    const containers = await dockerClient.listBotContainersAsync();
    const instance = getBot(botId);
    if (instance && (containers || !refused)) recordRead(instance, containers, began);
  }
}

/** When the manager last read this bot's containers from docker, which services were up, which containers Stop's gate counts and whether its database runs; null before the first read. */
export function getReconcileRead(botId: string): ReconcileRead | null {
  return reconcileReads.get(botId) ?? null;
}

/** The app service the reconciler keys on; null when the compose cannot say. */
function reconcileAppService(botId: string, appName: string): string | null {
  try {
    const composePath = resolveComposePath(botId, appName);
    if (!fs.existsSync(composePath)) return null;
    return getAppServiceName(YAML.parseDocument(fs.readFileSync(composePath, 'utf-8')).toJSON());
  } catch {
    return null;
  }
}

// ─── Helpers ───

function extractRepoName(url: string): string {
  // https://github.com/owner/my-bot.git -> my-bot
  const match = url.match(/\/([^\/]+?)(?:\.git)?$/);
  return match ? match[1] : 'unnamed-bot';
}
