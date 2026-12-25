/**
 * A restore's way past a database that cannot start: its volume is set aside under Kept data, never deleted, and a new
 * empty database on a new volume takes its place for the dump. The registry save that records the kept volume also
 * records the new one and a restore notice, so a stop at any later step leaves Running refused, and the next restore
 * goes on from there.
 */
import * as containerManager from '../docker/containerManager';
import * as dockerClient from '../docker/dockerClient';
import { execFileGuarded } from '../docker/processStart';
import { BotRunState, FleetDbRecord, FleetRestoreNotice, InstanceConfig } from '../types';
import { containerServiceKey, keptRecord } from './dbImagePin';
import * as dbLogin from './dbLogin';
import * as fleetBackup from './fleetBackup';
import * as fleetReplication from './fleetReplication';
import { keptTools, newStartNames } from './keptData';
import * as maintenance from './maintenance';
import { machineNameOf, raiseSql } from './switchSql';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const NOTHING = '; nothing was changed';
const DOCKER_MS = 30_000;
export const damageTiming = { tries: 10, gapMs: 1_000 };

function docker(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFileGuarded('docker', args, { timeout: DOCKER_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

const READY = /database system is ready to accept connections/;
const START = /LOG:\s+starting PostgreSQL/;
const FAILED = /\b(?:PANIC|FATAL):|could not find the database system|initdb: error:/;
// A session's own refusal, which a sound database logs too.
const SESSION = /the database system is |authentication failed|no pg_hba\.conf entry|terminating connection|too many clients|(?:role|database) ".*" does not exist|connection to client lost/;
// Errors that name the database's own files or log as unusable.
const DATA = new RegExp([
  'PANIC:', 'could not find the database system', 'initdb: error:', 'not a (?:valid data|database cluster) directory',
  'checkpoint record', 'invalid checkpoint', 'redo (?:location|point)', 'WAL (?:ends|was generated)', 'control file', 'pg_control',
  'invalid page', 'corrupt', 'checksum', 'contains invalid data', 'relation mapping file', 'status of transaction',
  'could not (?:open|read|stat|access)\\b.*"(?:\\./)?(?:base|global|pg_[a-z_]+|PG_VERSION|backup_label)\\b',
].join('|'));
// The machine or the setup stops the server: a new database would stop the same way.
const ENVIRONMENT: Array<[RegExp, (volume: string) => string]> = [
  [/No space left on device|Disk quota exceeded/i, () => 'The disk is full; free space on it, then try again'],
  [/Cannot allocate memory|out of memory/i, () => 'The server has too little memory for it; free memory, then try again'],
  [/Permission denied|Operation not permitted|has wrong ownership|has invalid permissions/, volume => `The database has no permission to use its files; correct the owner and the permissions of the files in the volume ${volume}, then try again`],
  [/Read-only file system/i, () => 'The disk can only be read, not written; have it checked or restart the server, then try again'],
  [/Too many open files/i, () => 'The server has too many files open; restart the server, then try again'],
  [/incompatible with server/i, volume => `The volume ${volume} was made by another version of PostgreSQL; put the database image it was made with back, then try again`],
];

type StartEnd = { started: boolean; error: string; stop?: string };

/** How the database ended after it last accepted connections and at each start since, from its log; a start with no error yet is left out, and `underWay` says that the newest is one. */
function startEnds(log: string, volume: string): { ends: StartEnd[]; underWay: boolean } {
  const lines = log.split('\n').map(l => l.trim()).filter(Boolean);
  const starts: string[][] = [[]];
  for (const line of lines.slice(lines.map(l => READY.test(l)).lastIndexOf(true) + 1)) {
    if (START.test(line)) starts.push([]);
    starts[starts.length - 1].push(line);
  }
  const found = starts.map((own): StartEnd | null => {
    const started = START.test(own[0] ?? '');
    const cause = ENVIRONMENT.find(([re]) => own.some(l => re.test(l)));
    if (cause) return { started, error: own.filter(l => cause[0].test(l)).pop()!, stop: cause[1](volume) };
    const error = own.filter(l => FAILED.test(l) && !SESSION.test(l)).pop();
    return error ? { started, error } : null;
  });
  return { ends: found.filter((e): e is StartEnd => !!e), underWay: found[found.length - 1] === null };
}

type Ends = { restarts: number; exit: string; oom: boolean; dockerError: string; ends: StartEnd[]; underWay: boolean };

async function readEnds(db: Pick<FleetDbRecord, 'containerName' | 'volume'>): Promise<Ends | null> {
  const inspect = await docker(['inspect', '-f', '{{.RestartCount}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.Error}}', db.containerName]);
  const m = /^(\d+)\|(\d+)\|(true|false)\|(.*)$/.exec(inspect.stdout.trim());
  if (!inspect.ok || !m) return null;
  const logs = await docker(['logs', '--tail', '2000', db.containerName]);
  return logs.ok ? { restarts: Number(m[1]), exit: m[2], oom: m[3] === 'true', dockerError: m[4], ...startEnds(`${logs.stdout}\n${logs.stderr}`, db.volume) } : null;
}

/** Docker starts it again and two starts in a row ended with an error: it runs only until its next end. */
const keepsEnding = (r: Ends): boolean => r.restarts > 0 && r.ends.filter(e => e.started).length >= 2;

/** Whether the database container ends at every start, read once: between two starts, or running after two failed ones. */
export async function endsAtEveryStart(db: Pick<FleetDbRecord, 'containerName' | 'volume'>): Promise<boolean> {
  const state = await dbLogin.sidecarState(db.containerName);
  if (state !== 'running') return state === 'restarting';
  const read = await readEnds(db);
  return !!read && keepsEnding(read);
}

/** The container's state and its ends, read again while it runs with nothing failed yet; `enough` ends the wait early, and without `wait` they are read once. */
async function settledEnds(db: Pick<FleetDbRecord, 'containerName' | 'volume'>, enough: (read: Ends) => boolean, wait = true): Promise<{ state: Awaited<ReturnType<typeof dbLogin.sidecarState>>; read: Ends | null }> {
  let state = await dbLogin.sidecarState(db.containerName);
  let read = await readEnds(db);
  for (let i = 1; wait && state === 'running' && !(read && enough(read)) && i < damageTiming.tries; i++) {
    await new Promise(resolve => setTimeout(resolve, damageTiming.gapMs));
    state = await dbLogin.sidecarState(db.containerName);
    read = await readEnds(db);
  }
  return { state, read };
}

const reasonOf = (error: string): string => error.replace(/^.*?(?=\b(?:PANIC|FATAL):)/, '').slice(0, 300);

/**
 * Why the database does not answer and what to do, for the state `to` (Off or Maintenance): 'runs' while its container
 * runs without failed starts, however late it answers; a start under way after failed ones is told as that; null when
 * docker and its log do not show that it ends by itself.
 */
export async function noStartCause(db: Pick<FleetDbRecord, 'containerName' | 'volume'>, to: BotRunState, wait = true): Promise<'runs' | string | null> {
  const { state, read } = await settledEnds(db, r => r.restarts === 0 || keepsEnding(r) && !r.underWay, wait);
  const again = `choose ${maintenance.NAME[to]} again`;
  if (state === null || !read) return null;
  if (!keepsEnding(read)) {
    if (state === 'running') return 'runs';
    if (state === 'restarting' && read.restarts < 2) return null;
    if (read.exit === '0' && !read.dockerError && !read.oom) return null;
  }
  const last = read.ends[read.ends.length - 1];
  // Shown also after the stop removed the container, so it says only what was read.
  if (state === 'running' && read.underWay) return `the database did not answer. An earlier start ended with: ${reasonOf(last.error)}. When the manager last read its log, a new start was under way, which can take minutes. ${maintenance.underWayNext(to)}`;
  const lead = 'the database does not start. ';
  if (read.dockerError) return `${lead}Docker could not start its container (${read.dockerError}). Correct that, then ${again}`;
  if (read.oom) return `${lead}The server ran out of memory for it; free memory, then ${again}`;
  if (!last) return state === 'stopped' ? null : `${lead}Its container ends at every start, and its log names no error of the database. Choose ${maintenance.NAME[to]} again to start it, then look in the log of the container ${db.containerName} for what ends it`;
  if (last.stop) return `${lead}${last.stop.replace(/try again$/, again)}`;
  return `${lead}Its log says: ${reasonOf(last.error)}. ${DATA.test(last.error) ? 'Restore a backup on the Database screen' : `Correct that, then ${again}`}`;
}

export type Damage = { damaged: true; reason: string } | { damaged: false; why?: string };

/** Proof that the database server ends by itself on its volume, and that its own error says its data is damaged. */
export async function readDamage(db: Pick<FleetDbRecord, 'containerName' | 'volume'>): Promise<Damage> {
  const { state, read } = await settledEnds(db, keepsEnding);
  if (state === null || !read) return { damaged: false };
  // Exit code 0 is a clean stop, or a start under way since the state was read.
  if (!keepsEnding(read)) {
    if (state === 'running') return { damaged: false, why: 'Its container runs; after a power cut a database can take minutes to accept connections, so wait a few minutes and try again' };
    if (read.exit === '0' && !read.dockerError && !read.oom) return { damaged: false };
  }
  if (dockerClient.volumeState(db.volume) !== 'exists') return { damaged: false };
  if (read.dockerError) return { damaged: false, why: `Docker could not start its container (${read.dockerError})` };
  if (read.oom) return { damaged: false, why: 'The server ran out of memory for it; free memory, then try again' };
  const last = read.ends[read.ends.length - 1];
  if (!last) return { damaged: false, why: 'Its log names no error of the database itself, so the manager can\'t confirm that its volume is damaged' };
  if (last.stop) return { damaged: false, why: last.stop };
  const reason = reasonOf(last.error);
  if (!DATA.test(last.error)) return { damaged: false, why: `Its log says: ${reason}. That does not say that its data is damaged, so its volume is not set aside; correct what the log names, then try again` };
  return { damaged: true, reason };
}

/** Why this bot's damaged volume is not set aside now, from its records and what docker runs; null when it may be. */
async function asideRefusal(inst: InstanceConfig): Promise<string | null> {
  const db = inst.fleetDb!;
  if (inst.keptOp) return containerManager.keptOpOpenText(inst.keptOp);
  if (inst.lane) return `Its ${inst.lane.op} did not finish; finish it first${NOTHING}`;
  if (db.retiringAt) return `${containerManager.unfinishedRetireRefusal(db.retiringAt)}${NOTHING}`;
  if (db.replication || inst.fleetDbReplica || inst.fleetDbReplicaSeed || db.formerMain || db.mainConflict) {
    return `This database is set up for live copies on other machines, so its volume is not set aside from here: a live copy holds newer data than a backup, so make that copy the main with Take over on its machine${NOTHING}`;
  }
  const env = keptTools.storedEnv(inst);
  if ('error' in env) return env.error;
  const url = keptTools.urlRefusal(db, env.url);
  if (url) return url;
  if (maintenance.maintenanceOf(inst).state !== 'off') {
    return `Its damaged volume can be set aside and a new database made for the restore, which needs the bot Off: choose Off on its State screen, then restore again${NOTHING}`;
  }
  const app = await containerManager.appContainerRunning(inst.id);
  if (app === null) return `Docker did not say whether the bot is running${NOTHING}; try again in a moment`;
  if (app) return `The bot's container runs although its State is Off; choose Off again to stop it, then restore again${NOTHING}`;
  return keptTools.sharersRefusal(inst, env.url);
}

/** What a restore says of a database it could not start: the question that sets its volume aside, or why there is none. */
export async function setAsideOffer(botId: string, file: string): Promise<{ question: string } | { why: string } | null> {
  const inst = containerManager.getBot(botId);
  if (!inst?.fleetDb) return null;
  const damage = await readDamage(inst.fleetDb);
  if (!damage.damaged) return damage.why ? { why: damage.why } : null;
  const refused = await asideRefusal(inst);
  if (refused) return { why: `The database ends with this error at every start: ${damage.reason}. ${refused}` };
  return {
    question: `The database cannot start; its log says: ${damage.reason}. The restore can go on in a new database. Its volume ${inst.fleetDb.volume} is then set aside unchanged and listed under Kept data; nothing is deleted. `
      + `A new empty database with the same login is made on a new volume, and ${file} is restored into it. What the bot saved after that backup was taken will not be in the new database. `
      + 'If a step fails, the volume set aside and the backups stay as they are, and this screen says where it stopped.',
  };
}

type AsWas = NonNullable<FleetRestoreNotice['asWas']>;

/** The volume set aside last. */
const lastAside = (was: AsWas | undefined): string | undefined => was?.partial ?? was?.kept;

/** The volume set aside last, and whether it is still under Kept data. */
const setAsideState = (inst: InstanceConfig | null | undefined, was: AsWas | undefined): { name: string; kept: boolean } => {
  const volume = lastAside(was);
  return { name: volume ?? 'of the earlier database', kept: !volume || fleetBackup.volumeKept(inst, volume) };
};

/** After a restore that did not finish: that the volume set aside last is its result, and what holds the database as it was. */
const earlierText = (was: AsWas | undefined, inst: InstanceConfig | null | undefined, last = setAsideState(inst, was)): string => (was && (was.partial || was.dump)
  ? `. The volume ${last.name} ${last.kept ? 'holds' : 'held'} what a restore that did not finish left: ${fleetBackup.asWasText(was, inst)}` : '');

/** What the notice records once `volume` is set aside: what an unfinished restore recorded stays, and the volume is then that restore's result. */
function asWasWith(notice: FleetRestoreNotice | undefined, volume: string, file: string): AsWas {
  const unfinished = fleetBackup.unfinishedRestore(notice);
  if (!unfinished) return { dump: null, file, kept: volume };
  const was = unfinished.asWas ?? { file: unfinished.file };
  return was.dump && !was.kept ? { ...was, kept: volume } : { ...was, partial: volume };
}

const progress = (volume: string, file: string, was: AsWas, inst: InstanceConfig) => `The database could not start, so its volume ${volume} was set aside under Kept data, and a new database that holds none of the bot's data takes its place until ${file} is restored; restore a dump before choosing Running, or put the kept data back${earlierText(was, inst, { name: volume, kept: true })}`;

/** Whether a restore set the volume aside and has not restored a dump into the new database yet. */
export const asideOpen = (inst: InstanceConfig | null | undefined): boolean => inst?.fleetRestoreError?.aside === true;

/** Where things stand while asideOpen, for every answer of a restore that did not reach the drop. */
export const asideText = (inst: InstanceConfig): string => {
  const was = inst.fleetRestoreError?.asWas;
  const last = setAsideState(inst, was);
  return `The volume ${last.name} was set aside ${last.kept ? 'unchanged under Kept data' : 'and is no longer under Kept data'}, and the new database holds none of the bot's data: restore a dump into it before choosing Running${fleetBackup.orPutBack(inst)}${earlierText(was, inst)}`;
};

/**
 * Sets the damaged volume aside: every check again, the container stopped, then one registry save. The caller holds
 * the bot's op lock and its backup slot.
 */
async function setAside(botId: string, file: string): Promise<string | null> {
  const inst = containerManager.getBot(botId);
  const db = inst?.fleetDb;
  if (!inst || !db) return `No fleet database record${NOTHING}`;
  const damage = await readDamage(db);
  if (!damage.damaged) return `The manager can't confirm that the volume ${db.volume} is damaged, so it was not set aside${damage.why ? `. ${damage.why}` : ''}${NOTHING}`;
  const refused = await asideRefusal(inst);
  if (refused) return refused;
  const env = keptTools.storedEnv(inst);
  if ('error' in env) return env.error;
  const names = newStartNames(inst, '', Date.now());
  const taken = dockerClient.volumeState(names.newVolume);
  if (taken !== 'absent' || containerManager.keptVolumeReason(names.newVolume)) {
    return taken === 'unknown' ? `Docker did not say whether the volume ${names.newVolume} exists${NOTHING}; try again` : `The volume ${names.newVolume} already exists, so that name is taken${NOTHING}; try again`;
  }
  const stop = await containerManager.stopContainerExact(db.containerName, 60);
  if (!stop.ok) return `The database container did not stop (${stop.error}), so its volume was not set aside`;
  dbLogin.forgetManagerRole(db.containerName);
  const password = decodeURIComponent(new URL(env.url).password);
  try {
    containerManager.setFleetDbAside(botId, db.volume, stored => {
      const asWas = asWasWith(stored.fleetRestoreError, db.volume, file);
      return {
        set: {
          id: names.stamp, keptAt: names.startedAt, by: 'restore', folder: null, db: keptRecord(stored.fleetDb!),
          ...(stored.fleetRestoreError ? { restoreNotice: stored.fleetRestoreError } : {}),
        },
        fleetDb: { containerName: db.containerName, user: db.user, db: db.db, volume: names.newVolume, password, ...(db.image ? { image: db.image } : {}) },
        notice: { file, text: progress(db.volume, file, asWas, stored), at: names.startedAt, doubt: true, aside: true, asWas },
      };
    });
  } catch (err) {
    return `The volume could not be recorded under Kept data (${errText(err)}), so it was not set aside and the bot's records name it as before`;
  }
  fleetBackup.forgetRestoreNotice(botId);
  console.log(`[KeptData] ${inst.displayName}: the volume ${db.volume} of a database that cannot start was set aside (set ${names.stamp})`);
  return null;
}

/** The new database up on its new volume with its roles, its generation and the bot's login blocked; every step may run again. */
async function bringUp(botId: string, op: string): Promise<string | null> {
  const inst = containerManager.getBot(botId);
  const db = inst?.fleetDb;
  if (!inst || !db) return 'the bot no longer has a database record';
  // Compose refuses the container's name to a service other than the one it was made under.
  const written = await containerManager.writeFleetDbService(botId, db, await containerServiceKey(db.containerName) ?? undefined);
  if (!written.success) return `its service could not be written into the deployed compose (${written.error})`;
  dbLogin.forgetManagerRole(db.containerName);
  const up = await containerManager.startFleetDbSidecar(botId, { dataVolume: db.volume });
  if (up.mount) return keptTools.upMountReason(db.containerName, db.volume, up.mount, up.started === true, up.ran !== undefined);
  if (!up.success) return `it did not start (${up.error})`;
  const roles = await fleetReplication.provisionManagedRoles(containerManager.getBot(botId) ?? inst);
  if (!roles.ok) return `its roles could not be set up (${roles.cls === 'in-recovery' ? 'the database is a live copy in recovery' : roles.error})`;
  const sums = await dbLogin.runCall(db.containerName, dbLogin.clusterPsql(db.containerName, 'SHOW data_checksums'));
  if (!sums.ok) return `the manager can't confirm that it has data checksums on (${sums.error})`;
  if (sums.stdout.trim() !== 'on') return 'it does not have data checksums on, so it was not made from an empty volume by this restore';
  const env = keptTools.storedEnv(inst);
  if (!('error' in env) && /[?&]sslmode=(?:no-verify|require|verify-ca|verify-full)(?:&|$)/.test(env.url)) {
    const tls = await fleetReplication.ensureLocalTls(db.containerName);
    if (tls) return `TLS, which the Database URL asks for, could not be turned on (${tls.why})`;
  }
  const generation = Math.max(0, ...(inst.keptSets ?? []).map(s => s.db?.switchNotice?.generation ?? 0));
  if (generation > 1) {
    const raised = await dbLogin.runCall(db.containerName, dbLogin.metaPsql(db.containerName, db.db, raiseSql(machineNameOf(inst), generation), { stdin: true, exempt: true }));
    if (!raised.ok) return `its generation could not be raised to the last one recorded (${raised.error})`;
  }
  const off = await maintenance.runOrderInOp(botId, 'off', maintenance.maintenanceOf(inst).message, op);
  if ('refused' in off) return `the bot's Off could not be confirmed on it (${off.error})`;
  return off.settled ? null : `the bot's Off is not confirmed on it (${off.text})`;
}

/**
 * Before a restore: with `choose`, sets the volume of a database that cannot start aside; then, or when an earlier
 * restore stopped after that, brings the new database up. Null when the restore may go on.
 */
export async function prepareNewDatabase(botId: string, file: string, choose: boolean, op: string): Promise<string | null> {
  if (!asideOpen(containerManager.getBot(botId))) {
    if (!choose) return null;
    const failed = await setAside(botId, file);
    if (failed) return failed;
  }
  let stopped: string | null;
  try {
    stopped = await bringUp(botId, op);
  } catch (err) {
    stopped = `an unexpected error (${errText(err)})`;
  }
  if (!stopped) return null;
  const inst = containerManager.getBot(botId);
  const was = inst?.fleetRestoreError?.asWas;
  const last = setAsideState(inst, was);
  return `The volume ${last.name} was set aside and is ${last.kept ? 'unchanged' : 'no longer'} under Kept data, ${last.kept ? 'but' : 'and'} the new database is not ready: ${stopped}. No backup was changed and nothing was restored. Restore a dump again to go on${fleetBackup.orPutBack(inst)}; until then Running is refused${earlierText(was, inst)}`;
}
