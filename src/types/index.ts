/**
 * Discord Bot Manager Types
 * Phase 5: Source/Instance Architecture
 */

// ─── Enums / Literals ───

export type BotType = 'nodejs' | 'python' | 'go' | 'java' | 'rust' | 'csharp' | 'dockerfile' | 'compose' | 'unknown';
export type DeploymentMode = 'casaos' | 'docker';
export type BotStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error' | 'building';
export type BotSourceType = 'git' | 'docker-image';
/** Whether docker runs the container of a bot's recorded database: true only for one that runs without a restart loop and is not paused; null when docker did not say. */
export type DatabaseUp = boolean | 'restarting' | 'paused' | null;

export type PackageManager =
  | 'npm' | 'yarn' | 'pnpm' | 'bun'
  | 'pip' | 'poetry' | 'uv' | 'pipenv' | 'setuptools'
  | 'go'
  | 'cargo'
  | 'maven' | 'gradle'
  | 'dotnet';

export type DatabaseKind = 'postgres' | 'mongo' | 'mariadb' | 'mysql' | 'redis' | 'sqlite';
export type SystemDep = 'ffmpeg' | 'libopus' | 'libsodium' | 'build-essential' | 'libcairo';

// ─── Source ───

export interface SourceMeta {
  id: string;
  sourceType?: BotSourceType;          // 'git' (default) | 'docker-image'
  imageRef?: string;                   // prebuilt image, for docker-image sources
  url: string;                         // Git clone URL (includes token if private)
  branch: string;                      // e.g. "main"
  lastCommitHash: string | null;       // SHA of HEAD after last fetch/clone
  lastChecked: string | null;          // ISO timestamp of last fetch
  autoUpdate: boolean;                 // default true
  composeName: string | null;          // original "name:" from repo compose, or null
  cloneError?: string | null;          // why the last clone failed, cleared by a successful clone
  cloneFailedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SourceRegistry {
  sources: Record<string, SourceMeta>;
}

// ─── Instance (Bot) ───

// Manager-provisioned fleet Postgres sidecar. Once created it is never dropped:
// flipping the backend mode away keeps the record and the volume (data retention).
export interface FleetDbRecord {
  containerName: string;
  user: string;
  db: string;
  volume: string;
  password?: string;                   // the bot role's password in this database; encrypted at rest
  replication?: FleetDbReplication;
  retiringAt?: string;                 // ISO time a retire first began removing this database; leaves with the record once a retire finishes
  keptPlain?: string[];                // FleetDbReplication.keptPlain a Disable carried over; the next start narrows them
  handover?: FleetDbHandover;          // this main was handed over, pushed or moved out by file; cleared by Cancel or with the record at the rejoin
  receive?: FleetDbReceive;            // this database waits for a push from another machine
  replacedBy?: FleetDbReplaced;        // another database of this bot took over as the main with a higher generation
  mainConflict?: FleetDbConflict;      // another database accepts writes as the main with the same generation
  switchNotice?: FleetDbSwitchNotice;  // the switch-notice sent to the bot for the generation this main holds
  pushBroken?: { at: string; safetyDump: string; copies?: JoinAddress[]; generation?: number }; // a push replaced this database and did not finish; cleared by a finished push or a restore; generation as in FleetDbReceive
  formerMain?: FleetDbFormerMain;      // the main this database took over from, with its join code (encrypted at rest)
  image?: string;                      // the image its container runs, by repository digest (postgres@sha256:...); moved only by the image step
  previousImage?: string;              // the image the last image step moved away from
  restartOwed?: string;                // why the next start recreates the database container; cleared once it answers
  definitionVersion?: number;          // DB_DEFINITION_VERSION at the last deliberate create or recreate of the container
  noStart?: true;                      // put back from a set whose database could not start; cleared once a state order read its login
}

export interface FleetDbFormerMain {
  code: string;
  slot: string;
  machine: string;
  host: string;
  port: number;
  generation: number;
  at: string;
  /** Why N-d cannot check the old main: its certificate or its join code (D56). */
  checkError?: { kind: 'cert' | 'code'; reason: string };
}

export interface FleetDbHandover {
  mode: 'stream' | 'push' | 'file';
  phase: 'waiting' | 'stopped' | 'pushing' | 'done';
  at: string;
  slot?: string;
  machine?: string;
  host?: string;
  port?: number;
  cert?: string;
  /** A push: the receiver's join code, from its move code (encrypted at rest). */
  code?: string;
  /** In answers only, in place of the code: whether it reads. */
  hasCode?: boolean;
  /** A push: the id of its move code, which the push's received row names. */
  pushId?: string;
  generation?: number;
  file?: string;
  lastError?: string;
  /** A finished push whose rebuild here as a copy has not started; cleared once one starts. */
  rejoinOwed?: true;
  rejoinError?: string;
  /** The last try of the rejoin, or when a planned move's rebuild started or broke off; for a push whose rebuild was not tried yet, the time it finished. */
  rejoinTriedAt?: number;
  /** The operator cancelled the rebuild of a planned move's old main: the tick starts none, only Rejoin as a copy does. */
  rejoinCancelledAt?: string;
  lastCheck?: string;
  /** Run the main here again's target generation, fixed before its raise; a rerun raises to it. */
  runAgainGeneration?: number;
}

export interface FleetDbReceive {
  startedAt: string;
  expiresAt: string;
  safetyDump: string;
  /** The id the move code carries and the push's received row names; a new one at every Receive. */
  pushId: string;
  /** The push ids of the earlier codes of this mark (Receive again); a push made with one of them still counts (D53). */
  priorIds?: string[];
  /** The bot database's oid when receiving began: a push that dropped it changes it. */
  dbOid: string;
  /** This machine's copy rows, written back once a push finishes. */
  copies?: JoinAddress[];
  /** The generation this database had before it began to receive, 0 for no row; absent: not known. */
  generation?: number;
}

export interface FleetDbReplaced {
  machine: string;
  host: string;
  port: number;
  generation: number;
  own: number;
  since: string | null;
  at: string;
  cert?: string;
  blockError?: string;
  /** N-g: the replaced main's bot put in Off once it holds nothing it could not save. */
  off?: { state: 'off' | 'held' | 'failed'; held?: MaintenanceHeld; askedAt?: number; at: string; error?: string };
  dm?: OwnerDm;
}

/** The outcome of an owner message (contract 7), kept so a posted one is never sent again. */
export interface OwnerDm {
  key: string;
  state: 'posted' | 'repeat' | 'failed' | 'unknown' | 'unsupported';
  place?: 'channel' | 'dm';
  note?: string;
  error?: string;
  triedAt: number;
}

export interface FleetDbConflict {
  machine: string;
  host: string;
  port: number;
  generation: number;
  at: string;
  cert?: string;
  blockError?: string;
  dm?: OwnerDm;
}

export interface FleetDbSwitchNotice {
  generation: number;
  machine: string;
  since: string | null;
  state: 'pending' | 'sent' | 'already' | 'refused' | 'unknown' | 'unsupported' | 'not-owed';
  triedAt?: number;
  /** The bot's own note and where its copy went (contract 5's answer). */
  note?: string;
  channel?: string;
  /** The bot found another machine's notice of the same generation; `error` is its whole answer, the notice's fate included. */
  tie?: boolean;
  /** A tie's answer: this machine's notice is in the owner's DMs, and whether it is pinned there. */
  present?: boolean;
  pinned?: boolean;
  /** The last request after a tie whose notice is in the owner's DMs, when its answer says nothing about that notice. */
  again?: { at: number; error?: string };
  /** The bot was not running, or its state was not a settled Running, so nothing was sent yet. */
  waiting?: boolean;
  /** The last request posted nothing and the first one was made less than a quarter of an hour before this time: the bot may still be starting. */
  soonUntil?: number;
  error?: string;
}

export interface FleetDbTakeover {
  startedAt: string;
  planned: boolean;
  generation: number;
  inherit?: { file: string; at: string };
  /** Confirmed over an unchecked receive mark, so the raise expires the copy's shard claims (D18). */
  unchecked?: boolean;
  /** The machine that was the main when it was last known, when the join code does not name it. */
  former?: { machine: string; host: string; port: number; cert?: string };
}

// Replication posture for the managed sidecar (PLAN_REPLICATION.md Stage 1).
// Present = the database is exposed (published port, TLS required off-host) and
// carries the join login smdb_join, which a joining manager uses only to mint its
// own machine login; every copy streams as its own machine login on its own
// slot, so no slot is recorded here.
export interface FleetDbReplication {
  role: string;                        // the join login, 'smdb_join'
  password: string;                    // the join login's password; same trust domain as the URL mirror in this registry
  hostPort: number;                    // published host port (container 5432)
  publicHost: string;                  // operator-provided host workers/replicas dial
  certHost: string;                    // host the pinned cert names; differing publicHost forces regeneration
  slotWalKeepMb?: number;              // max_slot_wal_keep_size bound; written by a finished Enable, absent on the record a take-over writes before it
  disablingSince?: string;             // ISO time a Disable began changing the database; leaves with the record once Disable finishes
  keptPlain?: string[];                // addresses Enable left non-TLS access for (a running bot on its old URL); the next start narrows them
}

/** A volume Remove replica left on this machine, and what it held then. */
export interface FleetDbReplicaKeptEntry {
  volume: string;
  removedAt: string;
  held: 'standby' | 'promoted' | 'unknown' | 'cleared';
  clearedAt?: string;
}

// Manager-provisioned streaming REPLICA of another machine's fleet database
// (PLAN_REPLICATION.md Stage 2). Lives beside an instance that does not host the database;
// seeded with pg_basebackup, runs as a hot standby, exposed like the primary
// so it can serve the whole fleet after a promotion. The replicator password
// is deliberately NOT retained here - it lives only inside the standby's own
// postgresql.auto.conf after provisioning.
export interface FleetDbReplicaRecord {
  containerName: string;
  volume: string;
  /** App database identity, stamped from the capability record at provisioning.
   * Absent on records stamped before 2026-09-01: readers author/probe nothing
   * for those; retire + re-provision the standby. */
  user?: string;
  db?: string;
  slot: string;                        // slot name on the PRIMARY this standby consumes
  primaryHost: string;                 // primary endpoint (for display/diagnostics)
  primaryPort: number;
  publicHost?: string;                 // this machine's address for other machines; absent when it opens no port
  hostPort?: number;                   // published host port (container 5432); absent with publicHost
  certHost: string;                    // host THIS standby's own server cert names (its container name without an address)
  /** An operator cancelled or dismissed an automatic rebuild: none starts again until the next Re-seed or Provision. */
  autoRebuildHeldAt?: string;
  /** When the copy's last automatic safety dumps were taken (the newest 3): three within 24 hours hold the next rebuild until a Re-seed. */
  rebuildDumps?: number[];
  /** The manager cleared this copy for a re-seed that has not finished: there is nothing to serve, protect or start. */
  copyCleared?: boolean;
  /** When this copy was last built whole. Absent on records stamped before 2026-09-09. */
  seededAt?: number;
  /** The seed that last built this copy whole (its startedAt): the run that asked for that seed reads it back as identity. */
  seededBy?: number;
  /** A Take over that started and has not finished. */
  takeover?: FleetDbTakeover;
  /** The image the copy's container runs, by repository digest; moved only by the image step. */
  image?: string;
  previousImage?: string;
  /** Why the next start recreates the copy's container; cleared once it answers. */
  restartOwed?: string;
  definitionVersion?: number;
}

export type FleetReplicaSeedPurpose = 'provision' | 'reseed-standby' | 'reseed-stale-primary';
export type FleetReplicaSeedPhase = 'preparing' | 'seeding' | 'configuring' | 'starting';

// The standby seed in flight (PLAN_REPLICATION 20.14, B4m-2b). Persisted so a
// manager restart shows the operation instead of losing it; endpoints only,
// never the replication credential, which the seed takes from its intake.
export interface FleetReplicaSeedRecord {
  purpose: FleetReplicaSeedPurpose;
  phase: FleetReplicaSeedPhase;
  startedAt: number;
  updatedAt: number;
  publicHost?: string;
  hostPort?: number;
  primaryHost: string;
  primaryPort: number;
  /** The certificate the join code names; a stale main's re-seed keeps it, since one machine can have two addresses. */
  primaryFp?: string;
  slot: string;
  /** Past the first irreversible step (the copy cleared, or the stale database retired), so cancelling can no longer restore what was there. */
  committed?: boolean;
  /** No runner owns it any more (it failed, or the manager restarted mid-seed): kept for display until Retry or Dismiss. */
  parked?: boolean;
  /** An operator stopped this run, so nothing may restart it on their behalf. */
  cancelled?: boolean;
  lastError?: string;
  cancelRequested?: boolean;
  /** The stale-primary re-seed's safety dump, taken under the write fence and kept with the backups. */
  safetyDump?: string;
  /** The database env pins a re-seed could not retire after it retired the stale database: Finish retire removes them. */
  pinsUnretired?: string[];
  /** The copy's manager started this rebuild itself. */
  auto?: boolean;
  /** Why an automatic rebuild started: the main no longer kept the copy's place, or the copy was found cleared. */
  rebuildCause?: 'slot' | 'cleared';
}

/** One row of the main's address list (smdb_manager.addresses). slot null is the main's own row. */
export interface JoinAddress {
  host: string;
  port: number;
  slot: string | null;
  cert: string;
  machine: string;
}

/** One machine login on a main, as the Database screen lists it (3.11, R4). */
export interface MachineLoginStatus {
  login: string;
  own: boolean;                        // this machine's own login
  member: boolean;                     // in smdb_copies; false = blocked, not removed yet
  canLogin: boolean;
  slot: string | null;
  slotState: 'active' | 'kept' | 'lost' | 'absent';
  machine: string | null;              // the machine name of its address row
  address: string | null;              // host:port of its address row
  client: string | null;               // the address streaming on its slot
  read: { machine: string; bot: string; at: string; agoSeconds: number } | null; // its last recorded list read
}

// The main this instance joined with a join code. The code itself is a record secret (encrypted at rest); the
// decoded address fields stay readable for display when the key is lost.
export interface FleetJoinRecord {
  code: string;
  host: string;
  port: number;
  db: string;
  fp: string;
  machine: string;
  joinedAt: string;
  /** The main's IDENTIFY_SYSTEM system id, read at the join. */
  systemId?: string;
  /** The other databases the main lists, from its last good read. */
  addresses?: JoinAddress[];
  addressesReadAt?: number;
  addressesError?: string;
  /** The highest main generation read with the list. */
  generation?: number;
  /** The machine the list was last read from, when it is not the join code's own: the main moved there. */
  readFrom?: { host: string; port: number; machine: string };
  /** This machine's own database was retired for this main, and the bot's mode key and database list are not written yet: the bot does not start. */
  pending?: { since: string; error?: string };
}

// Backups of each database the manager holds for the instance. Absent means the defaults (enabled, 04:00):
// hourly dumps, and the daily dump and its test restore at the hour.
export interface FleetBackupConfig {
  enabled: boolean;
  hour: number;
}

/** main: the database this machine holds as the main; copy: its live copy of another machine's main. */
export type BackupFamily = 'main' | 'copy';

export interface FleetBackupTestRecord {
  file: string;
  startedAt: number;
  finishedAt?: number;
  result: 'running' | 'passed' | 'failed' | 'interrupted';
  /** How many manager restarts cut this test short; a second one fails it. */
  cutShort?: number;
  /** The failure reason, plus a cleanup or not-saved note. */
  text?: string;
  tables?: number;
  rows?: number;
}

export interface FleetBackupTests {
  last?: FleetBackupTestRecord;
  /** The newest dump that passed a test restore; the trim never deletes it. */
  lastGood?: string;
}

export interface FleetBackupAlert {
  kind: 'dumps' | 'test' | 'down' | 'held' | 'stopped' | 'rebuilt';
  text: string;
  since: number;
  dm: 'pending' | 'sent' | 'failed' | 'unknown' | 'unsupported';
  dmAt?: number;
  dmError?: string;
  dmPlace?: 'channel' | 'dm';         // where the bot said it posted (contract 7)
  dmNote?: string;
  dmRepeat?: true;                    // the bot had already posted this key
}

/** A stuck write fence warning as the manager last set it, when, what set it, and the database it is about. */
export interface FleetFenceStuckEntry {
  text: string;
  at: string;
  /** read: a read found the fence; left: the manager left it; may-have-left: a failed undo or a lift that cannot tell. */
  source: 'read' | 'left' | 'may-have-left';
  db: { containerName: string; user: string; db: string; volume: string };
}

export interface FleetRestoreNotice {
  file: string;
  text: string;
  at: string;
  doubt: boolean;
  /**
   * What holds the database as it was before the restore of file: the pre-restore dump, or with no dump the volume kept
   * under Kept data. Neither: dump null when that restore found the database missing, no dump field when not recorded.
   * Beside a dump, kept is the volume that restore left. partial: the last volume set aside after a restore that did not finish.
   */
  asWas?: { dump?: string | null; file: string; kept?: string; partial?: string };
  /** Written before any drop by a restore that followed no unfinished one: without asWas, the database is as it was. */
  beforeDrop?: true;
  /** A new database took the place of one that could not start and holds nothing yet; the notice cannot be dismissed. */
  aside?: true;
  /** A doubtful lane restore's two endings, after text: the reader adds still while the push is recorded as not finished, cleared otherwise. */
  ends?: { cleared: string; still: string };
  /** The generation of a restore over a push that did not finish, on a notice that offers to keep its data: dismissing it ends that push. */
  pushUndone?: number;
}

/**
 * What is known of the settings files a bot's app runs with. With `print`, the fingerprint of the files the app container
 * started with, which the host holds while this stands; stale: the app may hold other texts than the host or the store.
 */
export type FilesInUse = { container: string; print: string; stale?: undefined } | { stale: true; container?: string; print?: undefined };

export interface InstanceConfig {
  id: string;
  sourceId: string | null;             // FK to SourceMeta.id (null for docker-image)
  sourceUrl: string | null;            // Stored for re-association after source deletion

  sourceType: BotSourceType;           // 'git' | 'docker-image'
  imageRef?: string;                   // For docker-image source only

  // Three name layers
  displayName: string;                 // "My Custom Bot!", user's raw input
  sanitizedName: string;               // "mycustombot", compose name, folders, Caddy labels
  titleName: string;                   // "My Custom Bot", x-casaos.title

  status: BotStatus;
  containerIds: string[];

  // Authentication tokens
  updateToken?: string;

  // Runtime
  envVars?: Record<string, string>;
  port?: number;
  hostPort?: number;                   // docker mode: published host port for the bot's web UI
  webContainerPort?: number;           // docker mode: the container port hostPort maps to
  publicUrl?: string;                  // docker remote mode: https URL when routed through the bundled Caddy
  devSiteUrl?: string;                 // docker remote mode: the dev site's address in the deployed compose
  devSiteChoice?: 'off' | 'none' | null; // the operator's choice for the dev site: off, or none needed; absent = on when the bot can have one; null in a browser copy
  webUiPath?: string;                  // docker mode: web entry path from x-casaos.index, e.g. "/dashboard"
  webAuth?: 'auto' | 'managed' | 'public';   // web-UI auth mode, applies on the next Update or Build; 'auto' detects self-authenticating bots
  fleetDb?: FleetDbRecord;             // manager-provisioned fleet Postgres sidecar
  fleetDbReplica?: FleetDbReplicaRecord; // manager-provisioned standby of another machine's fleet DB
  fleetDbReplicaSeed?: FleetReplicaSeedRecord; // standby seed in flight or parked (B4m-2b); cleared on success, cancel or dismiss
  addressesPush?: { digest: string; state: 'pending' | 'refused' | 'unsupported'; error?: string; at: string }; // a database list offered to the running bot (contract 3), never the value
  fleetDbReplicaKept?: FleetDbReplicaKeptEntry[]; // each volume Remove replica left, oldest first; an entry goes when a seed refiles a standby on its volume or a data-deleting Remove deletes it
  fleetDbPinsWarning?: string;         // the last retire of the database env pins could not edit a deployed compose; cleared by a clean retire
  projectVolumes?: string[];          // every {project}_ volume this instance's deployed composes have declared (union over deploys)
  projectVolumesUnverified?: boolean; // a deploy or Remove found its compose unreadable, so projectVolumes may be incomplete
  fleetRestoreError?: FleetRestoreNotice; // a restore's notice, the time it was written, and whether it leaves the data in doubt; Running is refused while it stands
  fleetFenceStuck?: Record<string, FleetFenceStuckEntry>; // each database's stuck write fence warning, by container name, kept across a manager restart
  fleetBackup?: FleetBackupConfig;    // backup schedule; absent = defaults
  fleetBackupTests?: Partial<Record<BackupFamily, FleetBackupTests>>; // the daily test restore of each family
  fleetBackupAlerts?: Record<string, FleetBackupAlert>; // standing backup alerts by <family>:<dumps|test|down>
  fleetBackupStarts?: Partial<Record<BackupFamily, number>>; // when the scheduler first found each family to back up
  fleetJoin?: FleetJoinRecord;         // the main this instance joined with a join code
  laneStoppedAt?: string;              // when a hand-over, a move by file or Receive stopped the running bot; Running starts it while this stands
  fleetLogin?: { password: string };   // this machine's own login (smdb_copy_<id>) on every database of its lineage; never leaves this manager
  fleetServerCert?: { cert: string; key: string }; // this machine's database's server certificate and private key (encrypted at rest); kept across a rebuild, a move and Remove replica
  fleetCopyAlerts?: Record<string, FleetBackupAlert>; // the owner's messages about this machine's copy, by held|stopped|rebuilt
  firstRepos?: FirstRepo[];            // module repositories given at the install that the bot does not have yet

  // Detection (for git source)
  botType?: BotType;
  hasDatabase?: boolean;
  databases?: DatabaseKind[];
  needsLavalink?: boolean;
  hasWebDashboard?: boolean;
  tokenVarName?: string;

  // Lifecycle
  hasBeenStarted?: boolean;
  webUiReady?: boolean;                // true once the bot's web UI pinged back reachable after its last (re)start
  lastStartAt?: number;                // epoch ms of the last (re)start; drives the Open-button grace fallback
  pendingApply?: boolean;              // a build or a saved change is not in use by the running bot yet; Start (in place) or Restart applies it
  filesInUse?: FilesInUse;             // what is known of the settings files the app runs with; absent while no start has delivered one; in no browser copy
  lane?: InstanceLane | null;          // a lane in flight, cut short, or ended with a start owed; null in a browser copy once cleared
  lastUpdate?: UpdateOutcome;          // how the last Update ended
  lastWork?: LastWork | null;          // how the last work ended, whatever its kind; null in a browser copy
  ranBeside?: string[];                // the ids of this bot's works that still ran when lastWork was saved; absent when none did
  failedWork?: FailedWork | null;      // the last work that ended bad and had lines; null in a browser copy
  backupRunning?: BackupRunning | null; // a Back up now that runs; null in a browser copy
  onlineWait?: OnlineWait;             // the ended work whose bot has not said yet that it is online; a browser copy has the wait of this process instead
  chain?: ChainRecord | null;          // an open work of several steps (instance/chain.ts); absent = none; null in a browser copy
  addForm?: string;                    // the id of the form that added the bot; kept for good
  adding?: AddingRecord | null;        // stands from the add until a start of everything the form stored ended well; null in a browser copy
  skipCommit?: string;                 // the last commit whose Update did not end updated; the auto-update skips it
  ownerMessage?: OwnerMessage;         // the last message an Update's end owed the owner
  maintenance?: MaintenanceRecord | null; // the operator's state order; absent = Running, settled; null in a browser copy
  migrate?: MigrateRecord | null;      // an open data migration; absent = none; null in a browser copy
  migrateLast?: MigrateLast | null;    // the last migration's outcome
  keptSets?: KeptDataSet[];            // databases, live copies and data folders this instance used before, kept unchanged
  keptOp?: KeptOpRecord | null;        // an open Start on a new database, Put back or Delete; absent = none; null in a browser copy
  keptLast?: KeptLast | null;          // the last of those operations' outcome

  // Commit tracking
  lastBuiltCommit: string | null;      // SHA at time of last buildBot()

  // Instance auto-update (independent from source auto-update)
  autoUpdate?: boolean;                // default false; auto-rebuild when source has new commits
  autoUpdateInterval?: number;         // milliseconds between checks, default 86400000 (24 hours)
  autoUpdateHour?: number;             // 0-23, preferred hour for daily checks, default 4 (4am)

  // Metadata
  createdAt: string;
  updatedAt: string;
}

/** A module repository the install form asked for, kept until the running bot has it (firstRepos.ts). */
export interface FirstRepo {
  id: string;
  name: string;
  url: string;
  branch: string;
  /** Encrypted at rest; '' when its key was lost, absent for a public repository. */
  token?: string;
  /** In answers only, in place of the token. */
  hasToken?: boolean;
  /** The last add that no answer settled: when it went out and the container start it went to. */
  sent?: { at: number; start: string };
  /** The container start the bot refused it in; it is sent again in the next one. */
  refused?: string;
  error?: string;
}

export type BotRunState = 'running' | 'maintenance' | 'off';

/** The hook's answer a stop replaced: changes it could not save, or that it can't confirm every change is saved. */
export type MaintenanceHeldBefore = { state: 'no'; guilds: number; files: number } | { state: 'unknown' };

export type MaintenanceHeld =
  | { state: 'yes' | 'unknown' | 'not-running'; note?: string }
  /** `shut`: the login read blocked with no session when the stop ran (an older record without it reads false). */
  | { state: 'stopped'; before?: MaintenanceHeldBefore; shut?: boolean; note?: string }
  | { state: 'no'; guilds: number; files: number; note?: string };

export type SaveVerdictKind = 'confirmed' | 'uncovered' | 'notAsked' | 'askedBlocked' | 'restored' | 'cantConfirm' | 'unread';

/** Contract 11's save order as the maintenance record keeps it for the order it belongs to. */
export interface MaintenanceSaveOrder {
  orderId?: string;
  generation?: number;
  upMs?: number | null;
  /** The row was written while the login read blocked, so no bot could answer it. */
  askedBlocked?: boolean;
  /** The login read blocked since the answers; removed whenever it is found or made open outside Running. */
  blockedAt?: string;
  /** The record's orderedAt once its `order` step committed. */
  orderFor?: string;
  verdict?: { kind: SaveVerdictKind; text: string };
  orderFails?: number;
  orderError?: { reason: string; login: 'open' | 'blocked' | 'unread' };
}

export interface MaintenanceRecord {
  state: BotRunState;
  message: string;                    // '' = the bot's default text
  orderedAt: string;
  settled: boolean;                   // every step the order needs is confirmed
  hook: 'confirmed' | 'unconfirmed' | 'missing' | 'none' | 'not-sent'; // not-sent: set while the bot was stopped; its saved state decides its next boot
  login: 'blocked' | 'open' | 'unconfirmed' | 'not-managed';
  savedByBot: 'running' | 'maintenance' | null; // the last state the bot confirmed saving, across orders
  held?: MaintenanceHeld;             // what the bot answered about the changes it holds in memory (contract 1's saved)
  prior?: { state: BotRunState; message: string };
  lastError?: string;                 // why the order is not settled, or the warning a settled order carries
  hookError?: string;                 // why this order's hook was not confirmed
  noStart?: string;                   // an Off or a Maintenance not settled: why its database does not answer and what to do, kept once the stop removed its log
  noAdmin?: boolean;                  // the database had no dbm_admin when last asked: the manager cannot block its login
  fleet?: MaintenanceSaveOrder;       // contract 11's save order of this record
}

export type MigrateTo = 'postgres' | 'file';
export type MigratePhase = 'preparing' | 'posting' | 'following' | 'finishing' | 'closing' | 'waiting';

export interface MigrateRecord {
  to: MigrateTo;
  from: MigrateTo;                    // the stored DATA_BACKEND when the record opened
  destination: string | null;         // to postgres: host:port/db of the database the copy goes to (no credentials)
  companion: boolean;                 // to postgres onto this bot's managed database
  jobId: string;                      // the job the manager posts or follows
  jobIds: string[];                   // every jobId this record POSTed or followed
  posted: boolean;                    // a POST may have reached the bot, or the record follows a job; never cleared
  started: number;                    // POSTs answered 'started' since the operator's last press (cap 3)
  kept: number;                       // POSTs sent by the keep rule since the last press (bound 5)
  phase: MigratePhase;
  resumeAt?: Exclude<MigratePhase, 'waiting'>; // where a 'waiting' record goes on at the operator's press
  awaiting?: 'destination';           // the Database URL may change until the next press
  finishing?: 'stored' | 'applied' | 'confirmed';
  stage?: string;                     // the bot's last stage
  loginOpened: boolean;               // the manager opened a blocked login for this record
  hbaFence?: string;                  // the owner (migrate:<ms>) of the pg_hba lines the step of M5 and B35 (isolate) set on the bot's own managed database; lifted at F, G and a Delete that keeps the data
  hbaFenceSet?: true;                 // the full write of those lines stood once; until then each write is a full one
  fenceLift?: 'stripped' | 'unconfirmed'; // G21's lift left the file clean without a confirmed reload; read by the done text
  isolated?: true;                    // M5 and B35 ran to their end on this record; no POST of a move to file from Postgres goes out without it
  adoptedJob?: string;                // the job a press adopted (A29), written in the record's first write and never dropped; copyOpenOf reads it to set copyOpen, which the done text reads (G24)
  copyOpen?: 'open' | 'unsure';       // G24, G25: the copy that finished was started by the bot itself, with no line of this record (open) or after its step began without finishing (unsure); written in done()'s finishing write
  sharers: string[];                  // other instances on the source database; their Start, Build and Update refuse while the record is open
  sharersStopped: string[];           // the sharers M5 itself stopped, each id written before its stop; F5 starts only these
  openedAt: string;
  text?: string;                      // the progress line, or the reason it waits
}

export interface MigrateLast { to: MigrateTo; outcome: 'done' | 'failed'; jobId: string | null; text: string; at: string; seen?: true }

/** A database volume, a live copy's volume and a data folder this instance used before (NM31); kept unchanged until Put back or Delete. */
export interface KeptDataSet {
  id: string;                         // stampOf(keptAt), or `${stamp}-new` for what an undo sets aside
  keptAt: string;
  by: 'new-start' | 'put-back' | 'restore'; // restore: a volume whose database could not start
  folder: string | null;              // absolute, in the manager's path space; null when no folder is part of the set
  db?: FleetDbRecord;                 // the fleetDb record as it stood; db.volume is the kept volume
  restoreNotice?: FleetRestoreNotice; // fleetRestoreError as it stood beside that database
  copy?: FleetDbReplicaRecord;        // the live copy record as it stood; copy.volume is the kept copy volume
  join?: FleetJoinRecord;             // fleetJoin as it stood, whenever the instance had one
}

export type KeptOpKind = 'new-start' | 'put-back' | 'delete';
export type KeptStep = 'recorded' | 'db-stopped' | 'db-out' | 'swapped' | 'folder' | 'db-in' | 'db-up' | 'login'
  | 'settled' | 'copy-made' | 'dumped' | 'scratch-gone' | 'checked' | 'archived' | 'archive-checked' | 'removing';

export interface KeptOpRecord {
  op: KeptOpKind;
  set: string;                        // new-start: the id of the set it makes; put-back and delete: the set it acts on
  asideSet?: string;                  // put-back: the id of the set the data in use becomes
  setBy?: KeptDataSet['by'];          // put-back: the by of the set it acts on, which a reverse gives back
  stamp: string;                      // stampOf(startedAt)
  startedAt: string;
  parts: Array<'db' | 'copy' | 'folder'>;
  dataDir: string;                    // instanceDataDir() at admission
  outDir: string;                     // where the folder in use goes
  inDir: string;                      // the folder that comes into use
  owner?: { uid: number; gid: number; mode: number }; // new-start: the data folder's, read at admission
  newVolume?: string;                 // new-start with a database
  keptSsl?: boolean;                  // new-start with a database: the kept database's ssl as admission read it (NM36)
  offMessage: string;                 // the Off order's message at admission
  sharers: string[];                  // instance ids held while the record is open
  step: KeptStep;
  undo?: true;                        // new-start or put-back: the operator chose Put back before it finished
  dump?: string;                      // delete: the dump file, once written
  archive?: string;                   // delete: the archive file, once written
  folderSeen?: string;                // delete: treeEntries' hash of the kept folder, read before the archive compare that passed
  folderGoing?: true;                 // delete: the removal of the kept folder began, so it no longer matches folderSeen
  folderPart?: true;                  // delete: an archive was set aside after that removal began, so a later one may hold only the rest of the folder
  dropped?: string;                   // delete: the kept volume X0 dropped from the set (docker said it no longer exists)
  folderMissing?: true;               // a reverse: its folder step found the data folder missing and left it so
  folderGone?: true;                  // new-start: it last stopped because the data folder was missing (T-N-GONE)
  noAdminOff?: string;                // new-start or put-back: the orderedAt of the unsettled Off admitted with no dbm_admin
  lastError?: string;
}

export interface KeptLast { op: KeptOpKind | 'abandoned'; set: string; outcome: 'done' | 'failed'; text: string; at: string }

/**
 * Written before a lane's first step. An update, restart or build removes it when
 * it ends, unless the bot is owed a start: then it stays, ended, until a
 * successful Start or a Stop. A delete's stands until the record itself is
 * removed. Boot marks one that did not end interrupted, and resumed once it has
 * taken it up: run again, or left alone because it must not run again.
 */
export interface InstanceLane {
  op: 'update' | 'restart' | 'build' | 'delete';
  id: string;
  /** Who began the work that wrote it; a delete has none. */
  by?: WorkBy;
  /** The bot ran, or was owed a start, when the lane began. */
  wasRunning: boolean;
  keepData?: boolean;
  startedAt: string;
  interrupted?: boolean;
  resumed?: boolean;
  /** Of an update or build: what it does now. `back`: an update builds the commit `from` again and starts it. */
  step?: 'build' | 'start' | 'back';
  /** Of an update: the commit the running container was built from, when the clone holds it. */
  from?: string;
  /** Of an update: the commit its build pinned, known from step start on. */
  to?: string;
  /** Of an update at step start: the version before had said "online", so the new one has to say it too. */
  expect?: boolean;
  /** Of an update at step back: why the new version is not online. */
  reason?: string;
  /** Of an update: the app container that ran before the start. */
  container?: string;
  /** The operation is over and the bot is still owed a start. */
  ended?: boolean;
}

export interface UpdateOutcome {
  /** The id of the update's lane. */
  id: string;
  /** failed: the bot was not swapped; went-back: the version from before was built again and is online. */
  result: 'updated' | 'failed' | 'not-online' | 'went-back';
  from?: string;
  /** The commit the build pinned; absent when it pinned none. */
  to?: string;
  startedAt: string;
  finishedAt: string;
  text: string;
  /** Of `updated`: neither the bot nor docker confirmed that the new version stays up. */
  unsure?: true;
}

/** A step of a running operation. One that an earlier run of the manager passed has no times. */
export type WorkStepState = 'waiting' | 'working' | 'done' | 'failed' | 'not-reached' | 'not-needed';
export interface WorkStep { id: string; label: string; state: WorkStepState; startedAt?: number; endedAt?: number }

/** unsure: docker gave no answer that confirms how the work ended, a restart of the manager cut it, or the file with its result does not read. */
export type WorkOutcome = 'good' | 'bad' | 'unsure';
/** schedule: the automatic update; bot: the bot asked for it over its hook. */
export type WorkBy = 'person' | 'schedule' | 'bot';

/** How the last start, stop, restart, build, update or Back up now of a bot ended. */
export interface LastWork {
  /** The id of this run; also the name of its log file, and the id of the lane it writes. */
  id: string;
  kind: string;
  by: WorkBy;
  outcome: WorkOutcome;
  text: string;
  startedAt: string;
  endedAt: string;
  /** A person saw it in a program that told the manager so. */
  seen: boolean;
  /** Empty for a stop, a backup, and a work whose end the manager settled at its start without its log file. */
  steps: WorkStep[];
  /** Its log file was written. */
  log: boolean;
  /** The manager still waits for the bot to say that it is online; never on a good one. */
  waits?: true;
  /** The mark that the window gave its request, so that it knows its own work when the answer was lost. */
  request?: string;
  /** The question at which it stopped. */
  asks?: WorkQuestion;
  /** The bot before it, when it left the bot in another state. */
  left?: ChainBefore;
}

/** The work whose bot is waited for. It stands beside lastWork, which a backup that ends meanwhile replaces. */
export interface OnlineWait { id: string; kind: string; by: WorkBy; startedAt: string }

export interface FailedWork { id: string; kind: string; endedAt: string }

/**
 * `after`: the id of the lastWork that stood in the registry when this backup began. `before`: that of the cut work
 * without a stored outcome that the notes named then.
 */
export interface BackupRunning { id: string; startedAt: string; after?: string; before?: string }

/** A question of the manager, which a person answers with yes before it goes on. */
export interface Question { kind: string; text: string }

/** A question of a restore on its outcome. `given`: the answers given to the questions before this one. */
export interface WorkQuestion extends Question { kind: 'set-aside' | 'other-store' | 'replaced'; file: string; given: { setAside?: true; otherStore?: true; replaced?: string } }

/** The bot before a chain began: its State, whether docker ran its app, and whether docker ran its database. Without `db` docker was not asked: `ran` is then what the record said, and the chain gives the bot no order. */
export interface ChainBefore { state: BotRunState; ran: boolean; db?: boolean }

/** Of a restore: the backup, the backup made before it (null: there was no database), and the bots stopped for it, in `copies` those of which only the live copy ran. */
export interface RestoreOf { file: string; safety?: string | null; stopped?: string[]; copies?: string[] }

/** A work of several steps, from its opening to its end; the save that stores its outcome removes it. */
export interface ChainRecord {
  /** The id of its work. */
  id: string;
  kind: string;
  /** The step under way, written before that step begins. */
  step: string;
  startedAt: string;
  before: ChainBefore;
  commit?: string;
  /** A start of the manager handed it to its rule, which it does once. */
  resumed?: true;
  /** The mark of the request that began it; its outcome has the same. */
  request?: string;
  /** The time of the last order of a State that the chain itself gives, saved before that order. */
  orderedAt?: string;
  /** Another work than a backup began on the bot while the chain waited. */
  passed?: true;
  restore?: RestoreOf;
}

/** What the form that added a bot stored: names and paths, never a value. */
export interface AddingRecord {
  /** The names of the settings. */
  vars: string[];
  /** The paths of the settings files. */
  files: string[];
  /** The id of the source that the form named; the record of a bot from an image names none. */
  source: string;
  /** A form sent again began to replace the stores, and its end is not stored: a hash of each store before that, and the names of the form that they held then. The next start of the manager takes it away, or the next write of a store when that start could not read all of it. */
  partly?: { id: string; env: string; files: string; names: { vars: string[]; files: string[] } };
  /** The stores can hold settings of two forms. */
  mixed?: true;
}

/** The outcome of a work that ended after its bot was deleted. */
export interface GoneWork { botId: string; name: string; work: LastWork }

/** `sent`: the bot's notify-owner hook took it. */
export interface OwnerMessage { key: string; text: string; sent: boolean }

export interface InstanceRegistry {
  instances: Record<string, InstanceConfig>;
  deploymentMode?: DeploymentMode;
  /** The newest first, one per bot, 20 at most; an entry stays until it is marked seen. */
  goneWork?: GoneWork[];
}

// ─── Backward Compat Aliases ───

export type BotConfig = InstanceConfig;
export type BotRegistry = InstanceRegistry;

// ─── Name Resolution ───

export interface ResolvedNames {
  displayName: string;
  sanitizedName: string;
  titleName: string;
}

// ─── Reserved Names ───

export const RESERVED_NAMES: readonly string[] = [
  'casaos', 'portainer', 'caddy', 'discordbotmanager',
  'discordbotmanagerapp', 'discordbotmanagerterminal', 'nginx', 'redis', 'postgres',
  'mongodb', 'mariadb', 'traefik', 'watchtower',
  // 'manager', 'auth' and 'dev' are the manager/portal/dev site labels under the dbot. sub-level;
  // a bot must not take those names or it would shadow manager.dbot / auth.dbot / *.dev.dbot.
  'homeassistant', 'pcs', 'bot', 'auth', 'manager', 'dev',
] as const;

// ─── API DTOs ───

export interface CreateSourceRequest {
  url: string;
  branch?: string;
}

/** `secrets`: the names in `envVars` that are kept as secrets, whatever they are called. */
export interface CreateInstanceRequest {
  sourceId: string;
  displayName?: string;
  envVars?: Record<string, string>;
  secrets?: string[];
}

export interface CreateDockerImageInstanceRequest {
  displayName: string;
  imageRef: string;
  envVars?: Record<string, string>;
  secrets?: string[];
}

export interface UpdateInstanceRequest {
  displayName?: string;
  envVars?: Record<string, string>;
}

export interface UpdateSourceRequest {
  url?: string;
  autoUpdate?: boolean;
  branch?: string;
}

// ─── Detection ───

export interface DetectionResult {
  type: BotType;
  hasDockerfile: boolean;
  hasCompose: boolean;
  hasDatabase: boolean;
  entryPoint?: string;
  packageManager?: PackageManager;

  databases: DatabaseKind[];
  needsLavalink: boolean;
  hasMusic: boolean;
  hasWebDashboard: boolean;
  systemDeps: SystemDep[];
  tokenVarName: string;
  tokenVarDetected: boolean;    // true when a real token var was found; false when tokenVarName is just the fallback guess
  tokenVarUnchecked?: { scanned: number; total: number };   // the fallback guess came from a source scan that stopped at its file cap
  tokenFilesUnread?: true;      // a file that can name the token is there and did not read, so the token can be another one or missing
  isTypeScript: boolean;
  packageName?: string;         // Rust binary name / C# assembly name
  webPort?: number;             // detected web dashboard port, if any
  jarPattern?: string;          // Java jar glob to COPY (shade/shadow aware)
  prebuiltJar?: boolean;        // Java repo ships a .jar with no build files
  configFiles: DetectedConfigFile[];
  interactiveSetup?: InteractiveSetupHint;  // bot needs an interactive first-run step we cannot automate
}

// Guidance shown when a bot requires an interactive setup the manager cannot run
// unattended (e.g. redbot-setup, a first-run stdin prompt).
export interface InteractiveSetupHint {
  reason: string;
  advice: string;
}

// A config file the repo expects (copied from a *.example / *.sample template).
// Used by the wizard to surface its keys as env vars (env-first) and to offer
// raw file delivery for bots that are configured by a file rather than env.
export interface DetectedConfigFile {
  exampleName: string;          // template file as found, e.g. "config.json.example"
  targetName: string;           // resolved real name, e.g. "config.json"
  format: 'json' | 'yaml' | 'raw';
  inContainerPath: string;      // best-effort mount path, e.g. "/app/config.json"
  keys: Array<{ key: string; defaultValue: string; sensitive: boolean }>;
  rawBody: string;              // verbatim template contents (prefills the wizard)
  service?: string;             // the compose service that binds it, when found from a compose bind
  gatewayService?: string;      // set when that service is a fronting gateway a deploy may drop
}

// ─── Docker ───

export interface ContainerInfo {
  id: string;
  name: string;
  state: string;
  status: string;
  ports: PortBinding[];
  /** com.docker.compose.project label; absent on plain docker-run containers. */
  project?: string;
  /** bot-id ownership label; absent on containers from before it was stamped. */
  botId?: string;
  /** com.docker.compose.service label. */
  service?: string;
}

export interface PortBinding {
  containerPort: number;
  hostPort: number;
  protocol: string;
}

export interface LogEntry {
  timestamp: string | null;
  message: string;
  stream: 'stdout' | 'stderr';
}

// ─── API ───

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}
