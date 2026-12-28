/**
 * The check that a bot's managed database runs while the bot does: one that has been stopped, gone or restarting for
 * a minute with nothing of the manager's holding it is started, and a start that fails is kept for the alert and the
 * Database screen.
 */
import * as containerManager from '../docker/containerManager';
import * as dockerClient from '../docker/dockerClient';
import { InstanceConfig } from '../types';
import * as dbLogin from './dbLogin';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from './fleetBackupGuards';
import * as maintenance from './maintenance';

export const watchTiming = { downMs: 60_000, retryMs: 10 * 60_000 };
const START_OP = 'database-start';

export interface DatabaseDown { since: number; triedAt: number | null; error: string | null }
const down = new Map<string, DatabaseDown>();

export function databaseDown(botId: string): DatabaseDown | null {
  return down.get(botId) ?? null;
}

/** Whether the bot's records say it should run on its managed database now, with no lane, chain, move or order that holds it; null when the list of bots, which names what other bots hold, cannot be read. */
function shouldRun(inst: InstanceConfig, scoped: boolean): boolean | null {
  const db = inst.fleetDb;
  const state = maintenance.maintenanceOf(inst);
  if (!db || !scoped || state.state !== 'running' || !state.settled) return false;
  if (db.retiringAt || db.handover || db.receive || db.replacedBy || db.mainConflict || db.pushBroken) return false;
  if (inst.lane || inst.chain || inst.laneStoppedAt !== undefined || inst.migrate || inst.keptOp || inst.fleetRestoreError || containerManager.isShuttingDown()) return false;
  const bots = containerManager.listedBots();
  if (!bots) return null;
  return !containerManager.databaseHoldRefusal(inst.id, 'a start of its database') && containerManager.migrationHolds(inst.id, bots)?.length === 0
    && !containerManager.keptSharerText(inst.id, 'a start of its database', bots);
}

async function start(botId: string, scoped: (inst: InstanceConfig) => boolean): Promise<{ error: string | null } | null> {
  return containerManager.withExternalBotOp(botId, START_OP, async () => {
    if (!claimFleetBackupBusy(botId)) return null;
    try {
      const inst = containerManager.getBot(botId);
      if (!inst?.fleetDb || !shouldRun(inst, scoped(inst)) || await containerManager.appContainerRunning(botId) !== true) return null;
      const { containerName, volume } = inst.fleetDb;
      const state = await dbLogin.sidecarState(containerName);
      if (state === null || state === 'running') return null;
      const has = dockerClient.volumeState(volume);
      if (has === 'unknown') return { error: `docker did not say whether its volume ${volume} exists` };
      if (has === 'absent') return { error: `its volume ${volume} is gone, and a start would make an empty database in its place; choose Off, then restore a backup on the Database screen` };
      const r = await containerManager.startFleetDbSidecar(botId);
      if (r.success) {
        console.warn(`[Database] ${inst.displayName}: its database was stopped while the bot ran; the manager started it`);
        return { error: null };
      }
      return { error: r.error || 'no reason given' };
    } finally {
      releaseFleetBackupBusy(botId);
    }
  });
}

/** One check of a bot's database; reads docker only for a bot whose records say the database should run. */
export async function watchDatabase(botId: string, scoped: (inst: InstanceConfig) => boolean): Promise<void> {
  const bots = containerManager.listedBots();
  if (!bots) return;
  const inst = bots.find(b => b.id === botId);
  const should = inst?.fleetDb ? shouldRun(inst, scoped(inst)) : false;
  if (should === null) return;
  if (!inst?.fleetDb || !should) { down.delete(botId); return; }
  if (containerManager.isBotBusy(botId) || isFleetBackupBusy(botId)) { down.delete(botId); return; }
  const state = await dbLogin.sidecarState(inst.fleetDb.containerName);
  if (state === null) return;
  const entry = down.get(botId);
  if (state === 'running') {
    if (entry && await containerManager.databaseReady(inst.fleetDb)) down.delete(botId);
    return;
  }
  const app = await containerManager.appContainerRunning(botId);
  if (app !== true) { if (app === false) down.delete(botId); return; }
  const now = Date.now();
  if (!entry) { down.set(botId, { since: now, triedAt: null, error: null }); return; }
  if (now - entry.since < watchTiming.downMs || (entry.triedAt !== null && now - entry.triedAt < watchTiming.retryMs)) return;
  if (containerManager.isBotBusy(botId)) return;
  let result: { error: string | null } | null;
  try {
    result = await start(botId, scoped);
  } catch (err) {
    result = { error: err instanceof Error ? err.message : String(err) };
  }
  if (!result) return;
  if (result.error === null) down.delete(botId);
  else {
    down.set(botId, { since: entry.since, triedAt: now, error: result.error });
    console.error(`[Database] ${inst.displayName}: its database is stopped while the bot runs, and it could not be started: ${result.error}`);
  }
}
