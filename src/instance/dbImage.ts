import * as containerManager from '../docker/containerManager';
import * as envManager from '../env/manager';
import { findAppCapabilities } from '../config/appCapabilities';
import { execFileGuarded } from '../docker/processStart';
import { switchDbStartRefusal } from './switchSql';
import { databaseSharers } from './fleetBackup';
import * as dbPin from './dbImagePin';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from './fleetBackupGuards';
import type { InstanceConfig } from '../types';

/** The fleet database, its copy on this machine, or another database service the manager wrote, by its compose key. */
export type DbWhich = 'main' | 'standby' | { service: string };

export const DB_IMAGE_TIMING = { readyMs: 30_000, pauseMs: 1000 };

type Target = {
  name: string; volume: string; user?: string; db?: string; recorded?: string; deployed?: string;
  owner: 'fleetDb' | 'fleetDbReplica' | null; repository: string; tag: string;
};

export type ImagePreview = { success: true; container: string; from: { image: string; version: string | null }; to: { image: string; version: string | null }; same: boolean; bots: string[]; copiesFirst: boolean };
/** `back`, on a failure after a recreate: whether the database answered again on the image it ran before. */
export type ImageAnswer = { success: boolean; error?: string; message?: string; restarted?: boolean; back?: boolean };

export const IMAGE_SLOT_REFUSAL = 'A database backup, restore or replication change is running on this bot; nothing was changed';

const majorOf = (v: string | null) => (v ? v.split('.')[0] : null);

function targetOf(inst: InstanceConfig, which: DbWhich): Target | string {
  const deployed = containerManager.deployedCompanions(inst.id);
  const deployedOf = (name: string) => deployed.find(c => c.containerName === name)?.image;
  if (which === 'main' || which === 'standby') {
    const rec = which === 'main' ? inst.fleetDb : inst.fleetDbReplica;
    if (!rec) return which === 'main' ? 'This bot hosts no managed database on this machine; nothing was changed' : 'This bot holds no copy of a database on this machine; nothing was changed';
    return {
      name: rec.containerName, volume: rec.volume, user: rec.user, db: rec.db, recorded: rec.image, deployed: deployedOf(rec.containerName),
      owner: which === 'main' ? 'fleetDb' : 'fleetDbReplica', repository: 'postgres', tag: dbPin.PG_TAG,
    };
  }
  const c = deployed.find(s => s.key === which.service);
  if (!c) return `This bot has no database service ${which.service} that the manager wrote; nothing was changed`;
  if (c.owner) return `The database service ${which.service} is this bot's ${c.owner === 'fleetDb' ? 'managed database' : 'copy of a database'}; choose it as such; nothing was changed`;
  const repository = dbPin.imageRepository(c.image);
  const tag = dbPin.DB_TAGS[repository];
  if (!tag) return `The database service ${which.service} runs ${c.image}, which the manager does not write; nothing was changed`;
  return { name: c.containerName, volume: c.volume ?? `the volume of ${c.containerName}`, deployed: c.image, owner: null, repository, tag };
}

/** Why the step must not run now; null when it may. Nothing is changed by a refusal. */
export function imageStepRefusal(botId: string, which: DbWhich): string | null {
  const inst = containerManager.getBot(botId);
  if (!inst) return 'Bot not found';
  const t = targetOf(inst, which);
  if (typeof t === 'string') return t;
  if (containerManager.isShuttingDown()) return containerManager.SHUTDOWN_REFUSAL;
  const busy = containerManager.isBotBusy(botId);
  if (busy) return `The operation '${busy}' is running on this bot; nothing was changed`;
  if (isFleetBackupBusy(botId)) return IMAGE_SLOT_REFUSAL;
  const migrating = containerManager.migrateRefusal(botId, 'db');
  if (migrating) return migrating.error;
  if (which === 'main') {
    if (inst.fleetDb?.retiringAt) return `${containerManager.unfinishedRetireRefusal(inst.fleetDb.retiringAt)}; nothing was changed`;
    const handed = switchDbStartRefusal(inst);
    if (handed) return `${handed}; nothing was changed`;
  } else if (which === 'standby') {
    if (inst.fleetDbReplica?.copyCleared) return 'The copy on this machine was cleared for a re-seed that has not finished, so there is no database container to update; nothing was changed';
    const seed = inst.fleetDbReplicaSeed;
    if (seed && !seed.parked) return 'The copy on this machine is being seeded; nothing was changed';
  }
  return null;
}

/**
 * The digest of the image the database runs now: the container's own, else the record's or the deployed service's when
 * the container is gone or its image has no digest. A step cut after it wrote the record leaves the record ahead of
 * the container.
 */
async function currentImage(t: Target): Promise<{ image: string } | { why: string }> {
  const running = await dbPin.runningImageDigest(t.name, t.repository);
  if ('digest' in running && running.digest) return { image: running.digest };
  if ('error' in running) return { why: `docker did not answer: ${running.error}` };
  if (t.recorded && dbPin.isDigestRef(t.recorded)) return { image: t.recorded };
  if (t.deployed && dbPin.isDigestRef(t.deployed) && dbPin.imageRepository(t.deployed) === t.repository) return { image: t.deployed };
  return { why: 'gone' in running ? 'its container does not exist; start the bot first' : 'its image has no registry digest on this machine' };
}

function usingBots(inst: InstanceConfig, t: Target): string[] {
  const names = [inst.displayName];
  if (t.owner !== 'fleetDb') return names;
  try {
    const key = findAppCapabilities(inst.sourceUrl)?.companionDb?.env.url;
    const url = key ? envManager.getEnvVars(inst.id)[key] : undefined;
    if (url) for (const b of databaseSharers(inst, url)) if (b.id !== inst.id) names.push(b.displayName);
  } catch { /* the bot itself is still named */ }
  return names;
}

/** Pulls the database's tag (not with `pull: false`) and reads what the step would move from and to; nothing is restarted. */
export async function previewDatabaseImage(botId: string, which: DbWhich, opts: { pull?: boolean } = {}): Promise<ImagePreview | { success: false; error: string }> {
  const refused = imageStepRefusal(botId, which);
  if (refused) return { success: false, error: refused };
  const moved = await readImageMove(botId, which, opts.pull !== false);
  return 'target' in moved ? moved.preview : moved;
}

async function readImageMove(botId: string, which: DbWhich, pull: boolean): Promise<{ preview: ImagePreview; target: Target } | { success: false; error: string }> {
  const inst = containerManager.getBot(botId)!;
  const t = targetOf(inst, which) as Target;
  // Read before the pull: a step that cannot name the image it runs could not put the database back on it.
  const old = await currentImage(t);
  if ('why' in old) return { success: false, error: `The manager cannot name the image the database container ${t.name} runs by a registry digest (${old.why}), so it could not start it again on that image if the new one failed; nothing was changed` };
  const pulled = pull ? await dbPin.pullTag(t.tag) : null;
  if (pulled) return { success: false, error: `${pulled}; nothing was changed` };
  const next = await dbPin.tagDigest(t.tag);
  if (!('digest' in next) || !next.digest) {
    return { success: false, error: `${t.tag} on this machine has no registry digest${'error' in next ? ` (${next.error})` : ''}, so the manager cannot pin the database to it; nothing was changed` };
  }
  return {
    target: t,
    preview: {
      success: true, container: t.name,
      from: { image: old.image, version: await dbPin.serverVersion(old.image) },
      to: { image: next.digest, version: await dbPin.serverVersion(next.digest) },
      same: old.image === next.digest, bots: usingBots(inst, t), copiesFirst: which === 'main' && !!inst.fleetDb?.replication,
    },
  };
}

function recreate(composePath: string, appName: string, service: string): Promise<string | null> {
  return new Promise(resolve => {
    execFileGuarded('docker', ['compose', '-f', composePath, '-p', appName, 'up', '-d', '--no-deps', '--force-recreate', service], { timeout: 300_000 }, (err, _o, stderr) => {
      resolve(err ? String(stderr || err.message).trim().split('\n').pop() || 'docker compose up failed' : null);
    });
  });
}

/**
 * The one deliberate move of a manager-written database's image: pulls the tag of its repository, and when it names
 * another build than the database runs, pins the service (and the record, when there is one) to it and recreates that
 * one database container. A database that does not answer within 30 seconds is put back on the image it ran before.
 * With `only`, the tag is not pulled again and the step runs only when the tag still names that digest. The bot's
 * backup slot is held for the whole step, so no scheduled dump runs on the database while it restarts.
 */
export function updateDatabaseImage(botId: string, which: DbWhich, opts: { only?: string } = {}): Promise<ImageAnswer> {
  const refused = imageStepRefusal(botId, which);
  if (refused) return Promise.resolve({ success: false, error: refused });
  if (!claimFleetBackupBusy(botId)) return Promise.resolve({ success: false, error: IMAGE_SLOT_REFUSAL });
  return containerManager.withLoggedExternalBotOp<ImageAnswer>(botId, 'db-image', () => runImageStep(botId, which, opts.only))
    .finally(() => releaseFleetBackupBusy(botId));
}

async function runImageStep(botId: string, which: DbWhich, only?: string): Promise<ImageAnswer> {
  const log = containerManager.getBotLogCollector(botId);
  const say = (line: string, type: 'info' | 'warning' | 'error' | 'success' = 'info') => {
    console.log(line);
    log.addLog(line, type);
  };
  const refuse = (text: string): ImageAnswer => {
    say(`[Database] ${text}`, 'error');
    return { success: false, error: text };
  };
  const moved = await readImageMove(botId, which, only === undefined);
  if (!('target' in moved)) return refuse(moved.error);
  const { preview, target: t } = moved;
  const { from, to } = preview;
  if (only !== undefined && to.image !== only) return refuse(`${t.tag} on this machine moved to another build after its versions were read; nothing was changed`);
  const engine = dbPin.engineName(t.repository);
  const versionText = (v: string | null) => (v ? `${engine} ${v}` : `an unread ${engine} version`);
  if (preview.same) {
    const line = `[Database] The database container ${t.name} already runs the newest ${t.tag} on this machine (${versionText(to.version)}); nothing was restarted`;
    say(line, 'success');
    return { success: true, restarted: false, message: line.replace(/^\[Database\] /, '') };
  }
  if (dbPin.imageRepository(from.image) !== t.repository) {
    return refuse(`The database container ${t.name} runs ${dbPin.shortDigest(from.image)}, an image of another repository than ${t.tag}, so the manager does not move it to ${t.tag}; nothing was changed`);
  }
  if (from.version && majorOf(from.version) !== dbPin.tagMajor(t.tag)) {
    return refuse(`The database container ${t.name} runs ${versionText(from.version)}, and ${t.tag} is another major version, which cannot open the data in ${t.volume}; nothing was changed`);
  }
  if (majorOf(to.version) !== dbPin.tagMajor(t.tag)) {
    const line = `[Database] ${t.tag} on this machine is ${versionText(to.version)}, which cannot open the data in ${t.volume}; nothing was changed`;
    say(line, 'error');
    return { success: false, error: line.replace(/^\[Database\] /, '') };
  }
  say(`[Database] Updating the database image of ${t.name} from ${versionText(from.version)} (${dbPin.shortDigest(from.image)}) to ${versionText(to.version)} (${dbPin.shortDigest(to.image)}); this restarts the database container ${t.name}, and every bot that uses it loses its connection until it answers${preview.copiesFirst ? '; update the copies on the other machines first' : ''}`, 'warning');
  const previous = from.image;
  const record = (patch: { image: string; previousImage?: string }) => {
    if (t.owner) containerManager.updateCompanionRecord(botId, t.owner, patch);
  };
  record({ image: to.image, previousImage: previous });
  const written = containerManager.setDeployedServiceImage(botId, t.name, to.image);
  if ('error' in written) {
    record({ image: previous });
    const error = `The database service could not be rewritten (${written.error}); nothing was restarted`;
    say(`[Database] ${error}`, 'error');
    return { success: false, error };
  }
  const ready = () => dbPin.engineReady(t.name, t.repository, { user: t.user, db: t.db }, DB_IMAGE_TIMING);
  const upError = await recreate(written.composePath, written.appName, written.service);
  if (!upError && await ready() === true) {
    if (t.owner) containerManager.clearOwedRestart(botId, t.owner, containerManager.getBot(botId)?.[t.owner]?.restartOwed);
    const line = `[Database] The database container ${t.name} runs ${versionText(to.version)} (${dbPin.shortDigest(to.image)}) and answers; the database containers on other machines keep their own images`;
    say(line, 'success');
    return { success: true, restarted: true, message: line.replace(/^\[Database\] /, '') };
  }
  record({ image: previous });
  const back = containerManager.setDeployedServiceImage(botId, t.name, previous);
  const backError = 'error' in back ? back.error : await recreate(written.composePath, written.appName, written.service);
  const backUp = !backError && await ready() === true;
  const why = upError ? `did not start on ${versionText(to.version)} (${upError})` : `did not answer within ${Math.round(DB_IMAGE_TIMING.readyMs / 1000)} seconds on ${versionText(to.version)}`;
  const error = backUp
    ? `The database container ${t.name} ${why}, so it was started again on ${versionText(from.version)} (${dbPin.shortDigest(previous)}); its data stays on the volume ${t.volume}`
    : `The database container ${t.name} ${why}, and starting it again on ${versionText(from.version)} (${dbPin.shortDigest(previous)}) ${backError ? `failed (${backError})` : 'gave no answer either'}; its data stays on the volume ${t.volume}`;
  say(`[Database] ${error}`, 'error');
  return { success: false, error, restarted: true, back: backUp };
}
