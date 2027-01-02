/**
 * Bot API Routes
 * RESTful API for managing Discord bot instances
 */

import { Router, Request, Response, NextFunction } from 'express';
import { WebSocketServer } from 'ws';
import { randomUUID } from 'crypto';
import * as containerManager from '../../docker/containerManager';
import { fsWriteBody, largeJsonBody } from '../fsWriteBody';
import { pipeContainerLogs } from '../logStream';
import * as dockerClient from '../../docker/dockerClient';
import * as envManager from '../../env/manager';
import { buildBotEnvList, buildBotConfigList, requiredEnvView, RequiredEnvView, withDefaultHashes } from '../../env/envList';
import * as configFileManager from '../../config/configFileManager';
import { findManifest, sanitizeSeedRows } from '../../config/installManifests';
import { parseConfig } from '../../config/configSerializer';
import * as terminal from '../terminal';
import * as sourceManager from '../../source/sourceManager';
import * as fleetBackup from '../../instance/fleetBackup';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from '../../instance/fleetBackupGuards';
import * as fleetReplication from '../../instance/fleetReplication';
import * as fleetReplica from '../../instance/fleetReplica';
import * as fleetJoin from '../../instance/fleetJoin';
import * as fleetCopyWatch from '../../instance/fleetCopyWatch';
import { isBackendUrlList, isMoveCode } from '../../config/joinCode';
import { readDatabaseUrl } from '../../config/databaseUrl';
import * as fleetSwitch from '../../instance/fleetSwitch';
import * as fleetMove from '../../instance/fleetMove';
import * as maintenance from '../../instance/maintenance';
import { memoryReading, readHostMemory } from '../../instance/memoryRoom';
import { memorySendState } from '../../instance/memorySend';
import * as migrate from '../../instance/migrate';
import * as keptData from '../../instance/keptData';
import * as dbImage from '../../instance/dbImage';
import * as botReport from '../../instance/botReport';
import { containerState, isDigestRef } from '../../instance/dbImagePin';
import { loadVault, readVault, saveVault, vaultFileBroken } from './vault';
import { getDeploymentInfo, setDeploymentMode, getDeploymentMode, DeploymentModeForcedError } from '../../casaos/detector';
import { broadcastToClients } from '../server';
import { DeploymentMode, FleetBackupConfig, InstanceConfig } from '../../types';
import { logCollectors, LOG_BOOT_ID } from '../../build/logCollector';
import { makeUniqueName, validateName, resolveNames, checkFolderReuse, sanitizeName, InstallSource } from '../../naming';
import * as fs from 'fs';
import * as path from 'path';
import { readEnvsFromComposeFile, readSecretNamesFromComposeFile } from '../../docker/containerManager';
import { getAppServiceName, getWebUiIndexPath, sharedNetworkName, frontingGatewayDropped, botPortBind, isLoopbackBind } from '../../templates/pcsProcessing';
import { getBotDir, getEnvPath } from '../../git/repoManager';
import { probeDatabaseUrl } from '../dbProbe';
import { listCorruptCopies } from '../../config/storeFile';
import { hasAppHooks } from '../../instance/appHookClient';
import { dataPlace } from '../../instance/dataPlace';
import { findAppCapabilities, managerEnvKeys } from '../../config/appCapabilities';
import { devSitePlace } from '../../instance/devSite';
import { tryDevSite } from '../../instance/devSiteTry';
import { CHANGES_BODY, checkChanges, isRequestMark } from '../../instance/changes';
import { saveChanges } from '../../instance/changeChain';
import { beginRestore } from '../../instance/restoreChain';
import { ADD_BODY, AddAnswer, addChecked, goOnWithAdd } from '../../instance/addBot';
import { readFirstRepos } from '../../config/moduleRepos';
import { isAutoRebuilding } from '../../instance/instanceUpdater';
import { updateCheck, UPDATE_BUILT_UNKNOWN, UPDATE_HEAD_UNREAD, UPDATE_SOURCE_MISSING } from './hooks';

// Every record that leaves for the browser (response or WS broadcast) goes
// through this: the registry-held secrets never ship to the UI.
const publicBot = containerManager.withoutRecordSecrets;

// Full-bot WS payloads carry activeOp so cards can clear/set busy state
// without waiting for the next GET /api/bots refresh.
function withActiveOp<T extends { id: string } | null | undefined>(bot: T): T | (T & { activeOp: string | null }) {
  if (!bot) return bot;
  return { ...bot, activeOp: containerManager.isBotBusy(bot.id) };
}

// The computed health keys every bot record carries to a client, so a push
// never replaces them with the raw record's fleetBackup config.
function botHealth(bot: InstanceConfig): { fleetBackup: ReturnType<typeof fleetBackup.fleetBackupStatus> | null; fenceStuck: string | null; maintenanceDrift: string | null; takeBack: boolean; noAddress: boolean; replacedWays: string | null } {
  return {
    fleetBackup: bot.fleetDb || bot.fleetDbReplica ? fleetBackup.fleetBackupStatus(bot) : null,
    fenceStuck: fleetBackup.getFleetFenceStuck(bot.id),
    maintenanceDrift: maintenance.getMaintenanceDrift(bot.id),
    // The hand-over stopped this database for a copy with no address: the card badges choose their text from it.
    takeBack: fleetSwitch.handedOverNoAddress(bot.fleetDb?.handover),
    // A hand-over to a copy with no address in either phase: the waiting badges and Run the main here again read it.
    noAddress: fleetSwitch.handoverNoAddress(bot.fleetDb?.handover),
    // What the records admit now under Replaced by: the badge shows the words of the Database screen's line.
    replacedWays: fleetSwitch.replacedWays(bot),
  };
}

function withHealth<T extends { id: string } | null | undefined>(bot: T): T {
  const record = bot ? containerManager.getBot(bot.id) : null;
  return record ? { ...bot, ...botHealth(record) } : bot;
}

/** The manager's last read of the bot's containers in docker, as the list and the answers of Stop, Start and Restart carry it. */
function dockerRead(bot: InstanceConfig): NonNullable<ReturnType<typeof containerManager.getReconcileRead>> {
  const read = containerManager.getReconcileRead(bot.id) ?? { statusCheckedAt: null, servicesUp: null, containersLive: null, databaseUp: null };
  return bot.fleetDb || bot.fleetDbReplica ? read : { ...read, databaseUp: null };
}

/** The bot as the end of a Stop, a Start or a Restart sends it. */
function endedBot(botId: string) {
  const record = containerManager.getBot(botId);
  return record && { ...withHealth(withActiveOp(publicBot(record))), ...dockerRead(record) };
}

/** What Start on a new database's button and confirm read, for a hook app; {} for a bot that is gone or has no hooks. */
function keptStartFields(bot: InstanceConfig | null | undefined): { keptStartVariant?: keptData.NewStartVariant | null; keptNoAdminOff?: boolean } {
  if (!bot || !hasAppHooks(bot)) return {};
  const variant = keptData.newStartVariantOf(bot);
  return { keptStartVariant: variant, keptNoAdminOff: variant === 'main' && maintenance.noAdminOff(maintenance.maintenanceOf(bot)) };
}

/** The bot's last report about itself; {} for a bot that never reported. */
function reportField(botId: string): { report?: ReturnType<typeof botReport.current> } {
  const report = botReport.current(botId);
  if (!report) return {};
  const detail = 'detail' in report && report.detail ? { detail: containerManager.scrubbedRecordText(botId, report.detail) } : {};
  return { report: { ...report, ...detail } };
}

async function envListArgs(bot: InstanceConfig): Promise<Parameters<typeof buildBotEnvList>> {
  const repoPath = (bot.sourceType !== 'docker-image' && bot.sourceId)
    ? sourceManager.getSourceRepoPath(bot.sourceId)
    : null;
  const mode = await getDeploymentMode();
  const gateway = { dropped: frontingGatewayDropped(mode, bot.webAuth), webAuth: bot.webAuth, publicUrl: !!bot.publicUrl };
  return [repoPath, bot.id, bot.tokenVarName, bot.sourceUrl || undefined, gateway, devSitePlace(mode)];
}

/** The required variables a copy's bot has no value for; a reading that fails never fails the copy's status. */
async function copyRequiredEnv(bot: InstanceConfig): Promise<RequiredEnvView> {
  try {
    return requiredEnvView(containerManager.readDeployedCompose(bot.id, bot.sanitizedName), ...await envListArgs(bot));
  } catch (err) {
    return { missing: [], unread: `the manager could not read the bot's variables (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** Why a stop of the bot's database would lose a work that uses it now; null when none does. `copying`: the machine that takes a base backup from it. */
function databaseStopRefusal(botId: string, copying: string | null): { success: false; error: string } | null {
  const bot = containerManager.getBot(botId);
  const no = (error: string) => ({ success: false as const, error });
  const breaksOff = "this bot's database now, and stopping the database would break that off, so nothing was stopped; try again when the copy is made";
  const other = bot && fleetReplica.copyMadeFrom(bot);
  if (other) return no(`The copy of ${other.displayName || other.id} is being made from ${breaksOff}`);
  if (copying) return no(`${copying} is copying ${breaksOff}`);
  if (isFleetBackupBusy(botId)) return no('A backup of its database or another work on it is running, so nothing was stopped; try again when that has ended');
  if (bot?.fleetDb?.receive) return no('Its database waits to receive the main from another machine, so nothing was stopped; press Stop receiving on the Database screen first');
  return containerManager.keptOpRefusal(botId, 'db');
}

type HealthPush = { id: string } & ReturnType<typeof botHealth>;

/** Pushes for the bots whose verdict or backup status changed since the last call. */
export function collectHealthChanges(seen: Map<string, string>): HealthPush[] {
  const changed: HealthPush[] = [];
  const live = new Set<string>();
  for (const bot of containerManager.getAllBots()) {
    live.add(bot.id);
    let health: ReturnType<typeof botHealth>;
    try { health = botHealth(bot); } catch { continue; }
    const key = JSON.stringify([health.fleetBackup, health.fenceStuck, health.maintenanceDrift, health.takeBack, health.noAddress]);
    if (seen.get(bot.id) === key) continue;
    seen.set(bot.id, key);
    changed.push({ id: bot.id, ...health });
  }
  for (const id of [...seen.keys()]) if (!live.has(id)) seen.delete(id);
  return changed;
}

const HEALTH_PUSH_MS = 15000;

export function createBotRoutes(wss: WebSocketServer): Router {
  const router = Router();

  // A lane admitted during SIGTERM's bounded wait would be cut short by the exit.
  router.use(function shutdownGate(req: Request, res: Response, next: NextFunction) {
    if (!containerManager.isShuttingDown() || req.method === 'GET' || req.method === 'HEAD') return next();
    res.status(503).json({ success: false, error: containerManager.SHUTDOWN_REFUSAL });
  });

  /** True when an open migration record, or an open Start on a new database or Put back, refused the request (and the 409 is sent). */
  function refusedWhileMigrating(res: Response, botId: string, key: Parameters<typeof containerManager.migrateRefusal>[1]): boolean {
    const refusal = containerManager.migrateRefusal(botId, key) ?? containerManager.keptOpRefusal(botId, key)
      ?? (key === 'db' ? containerManager.migrationHoldRefusal(botId) : null);
    if (!refusal) return false;
    res.status(409).json(refusal);
    return true;
  }

  migrate.setMigrateListener((botId, ev) => {
    const inst = containerManager.getBot(botId);
    const bot = withHealth(withActiveOp(publicBot(inst)));
    broadcastToClients(wss, 'bot:migrate', { ...bot, ...keptStartFields(inst), id: botId, text: containerManager.scrubbedRecordText(botId, ev.text), final: ev.final });
  });

  maintenance.setMaintenanceListener((botId, result, notify) => {
    const inst = containerManager.getBot(botId);
    const bot = withHealth(withActiveOp(publicBot(inst)));
    broadcastToClients(wss, 'bot:maintenance', { ...bot, ...keptStartFields(inst), id: botId, opId: null, settled: result.settled, text: result.text, notify });
  });

  const healthSeen = new Map<string, string>();
  setInterval(() => {
    try {
      if (containerManager.registryFault()) return;
      for (const push of collectHealthChanges(healthSeen)) broadcastToClients(wss, 'bot:health', push);
    } catch (err) {
      console.error('[HealthPush] Health read failed:', err);
    }
  }, HEALTH_PUSH_MS).unref();

  router.use((req: Request, res: Response, next) => {
    const registryFault = containerManager.registryFault();
    if (registryFault) {
      res.status(503).json({ success: false, broken: true, error: registryFault });
      return;
    }
    next();
  });

  /**
   * GET /api/bots - List all bot instances
   * Joins source info for each instance.
   */
  router.get('/', async (req: Request, res: Response) => {
    try {
      const bots = containerManager.getAllBots();
      // The mode only builds the CasaOS Open link: an undecided mode must not
      // hide the bots, so the list carries on without it.
      let mode: Awaited<ReturnType<typeof getDeploymentMode>> | null = null;
      let deploymentModeError: string | undefined;
      try {
        mode = await getDeploymentMode();
      } catch (error: any) {
        deploymentModeError = String(error?.message || error);
      }

      // Join source info + compute commits-behind for bots that are behind
      const heads = new Map<string, Promise<string | null>>();
      const databaseUsers = fleetBackup.databaseUserReader();
      const botsWithSource = await Promise.all(bots.map(async bot => {
        let source = null;
        let updateAvailable = false;
        let updateCantConfirm: string | undefined;
        let sourceHead: string | null = null;
        let behindBy = 0;

        if (bot.sourceId) {
          source = sourceManager.getSource(bot.sourceId);
          if (source && bot.lastBuiltCommit) {
            if (!heads.has(bot.sourceId)) heads.set(bot.sourceId, sourceManager.readSourceHead(bot.sourceId, 'origin'));
            const head = await heads.get(bot.sourceId)!;
            sourceHead = head;
            if (head === null) {
              updateCantConfirm = UPDATE_HEAD_UNREAD;
            } else {
              updateAvailable = bot.lastBuiltCommit !== head;
              if (updateAvailable) {
                behindBy = await sourceManager.getCommitsBehind(bot.sourceId, bot.lastBuiltCommit);
              }
            }
          }
          if (source && !bot.lastBuiltCommit) updateCantConfirm = UPDATE_BUILT_UNKNOWN;
        }
        if (!source && bot.lastBuiltCommit) updateCantConfirm = UPDATE_SOURCE_MISSING;

        // CasaOS Open link: docker mode already carries publicUrl/hostPort; on CasaOS
        // neither exists, so derive the gateway URL from the bot's Caddy host here.
        const webOpenUrl = (mode === 'casaos' && bot.status === 'running')
          ? casaosWebOpenUrl(bot.sanitizedName, bot.id)
          : null;

        // A decommissioned database's safety dump must stay reachable: this
        // is the Database button's only reason to render once fleetDb is gone.
        let hasDbBackups: boolean | undefined;
        if (!bot.fleetDb) {
          try { hasDbBackups = fleetBackup.listFleetBackups(bot.id).length > 0; } catch { hasDbBackups = true; }
        }

        return {
          ...publicBot(bot)!,
          autoUpdate: bot.autoUpdate || false,
          autoUpdateInterval: bot.autoUpdateInterval || 86400000,
          autoUpdateHour: bot.autoUpdateHour ?? 4,
          hasDbBackups,
          ...dockerRead(bot),
          // Sidecar backup status (null without a managed fleet DB) and the
          // sampler's cached verdict; changes reach open tabs as bot:health.
          ...botHealth(bot),
          databaseUsers: databaseUsers(bot),
          ...reportField(bot.id),
          // Drives the Database button's replica surface: a node whose app
          // declares a companion database, set to that database's backend,
          // that does not host the database itself.
          fleetWorker: (() => {
            const mode = findAppCapabilities(bot.sourceUrl)?.companionDb?.env.mode;
            return !!mode && !bot.fleetDb && (bot.envVars?.[mode.key] ?? '').trim().toLowerCase() === mode.value;
          })(),
          // Whether this app declares lifecycle hooks, so the UI knows if the
          // one-click surfaces can work at all before offering them.
          appHooks: hasAppHooks(bot),
          // Bot settings run through the app's own console, so they are offered only for an app that declares one.
          botSettings: !!findAppCapabilities(bot.sourceUrl)?.console,
          // The Database screen's data line for a hooks bot with no managed database.
          ...(hasAppHooks(bot) && !bot.fleetDb && !bot.fleetDbReplica ? { dataPlace: dataPlace(bot) } : {}),
          // The variant Start on a new database would run, and whether its Off is unsettled only by a missing dbm_admin.
          ...keptStartFields(bot),
          source: source ? { id: source.id, composeName: source.composeName, lastCommitHash: source.lastCommitHash, url: source.url, autoUpdate: source.autoUpdate } : null,
          updateAvailable,
          ...(updateCantConfirm ? { updateCantConfirm } : {}),
          sourceHead,
          behindBy,
          webOpenUrl,
          devSite: containerManager.devSiteView(bot, mode),
          // Effective readiness (ping or grace fallback) drives the Open button.
          webUiReady: containerManager.isBotWebUiReady(bot),
          activeOp: containerManager.isBotBusy(bot.id),
        };
      }));

      const bind = botPortBind();
      // The zone of the manager's clock, which the backup hour and the auto-update hour are read in.
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      res.json({ success: true, bots: botsWithSource, goneWork: containerManager.goneWorks(), deploymentMode: mode, portBind: { bind, loopback: isLoopbackBind(bind) }, timeZone, ...(deploymentModeError ? { deploymentModeError } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots - Create a new bot instance
   *
   * Two formats:
   * - From source: { sourceId, displayName?, envVars? }
   * - Docker image: { sourceType: 'docker-image', displayName, imageRef, envVars? }
   */
  router.post('/', async (req: Request, res: Response) => {
    try {
      const body = req.body;

      if (body.sourceType === 'docker-image') {
        if (!body.displayName) {
          res.status(400).json({ success: false, error: 'displayName is required' });
          return;
        }
        if (!body.imageRef) {
          res.status(400).json({ success: false, error: 'imageRef is required for docker-image source type' });
          return;
        }

        const bot = await containerManager.createDockerImageInstance({
          displayName: body.displayName,
          imageRef: body.imageRef,
          envVars: body.envVars,
        });
        broadcastToClients(wss, 'bot:created', publicBot(bot));
        res.json({ success: true, bot: publicBot(bot) });
        return;
      }

      if (body.sourceId) {
        const bot = await containerManager.createInstance({
          sourceId: body.sourceId,
          displayName: body.displayName,
          envVars: body.envVars,
        });
        broadcastToClients(wss, 'bot:created', publicBot(bot));
        res.json({ success: true, bot: publicBot(bot) });
        return;
      }

      res.status(400).json({ success: false, error: 'Must provide sourceId or sourceType=docker-image' });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  function answerAdd(res: Response, { status, body }: AddAnswer): void {
    res.status(status).json(body);
    const bot = body.success ? containerManager.getBot(body.id) : null;
    if (bot && body.success) broadcastToClients(wss, body.again ? 'bot:updated' : 'bot:created', withActiveOp(publicBot(bot)));
  }

  /**
   * POST /api/bots/add - A whole form: checked, stored at once as a new bot, answered, and then built and started
   * (instance/addBot.ts). The form of a bot whose add is not done takes the place of the one before.
   */
  router.post('/add', largeJsonBody(ADD_BODY), async (req: Request, res: Response) => {
    answerAdd(res, await addChecked(req.body));
  });

  /** POST /api/bots/:id/add/again { request? } - Goes on with an add that is not done, with what is stored. */
  router.post('/:id/add/again', async (req: Request, res: Response) => {
    answerAdd(res, await goOnWithAdd(req.params.id, req.body));
  });

  /**
   * GET /api/bots/:id - Get bot instance details
   */
  router.get('/:id', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      // Source info
      let source = null;
      let updateAvailable = false;
      let updateCantConfirm: string | undefined;

      if (bot.sourceId) {
        source = sourceManager.getSource(bot.sourceId);
        if (source) {
          if (bot.lastBuiltCommit) {
            const head = await sourceManager.readSourceHead(bot.sourceId, 'origin');
            if (head === null) updateCantConfirm = UPDATE_HEAD_UNREAD;
            else updateAvailable = bot.lastBuiltCommit !== head;
          } else {
            updateCantConfirm = UPDATE_BUILT_UNKNOWN;
          }
        }
      }
      if (!source && bot.lastBuiltCommit) updateCantConfirm = UPDATE_SOURCE_MISSING;

      res.json({ success: true, bot: { ...withActiveOp(publicBot(bot)), ...reportField(bot.id) }, source, updateAvailable, ...(updateCantConfirm ? { updateCantConfirm } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id - Update bot instance configuration
   */
  router.put('/:id', async (req: Request, res: Response) => {
    try {
      const update = req.body;
      const current = containerManager.getBot(req.params.id);
      if (current && update && typeof update === 'object') {
        const held = update.envVars && typeof update.envVars === 'object' ? containerManager.migrateEnvRefusal(current.id, { vars: update.envVars }) : null;
        if (held) {
          res.status(409).json(held);
          return;
        }
        if (typeof update.displayName === 'string' && resolveNames(update.displayName).sanitizedName !== current.sanitizedName && refusedWhileMigrating(res, current.id, 'setup')) return;
      }
      const bot = await containerManager.updateBot(req.params.id, update);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      broadcastToClients(wss, 'bot:updated', publicBot(bot));
      res.json({ success: true, bot: publicBot(bot) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/source - Reassign instance to a different source
   */
  router.put('/:id/source', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'setup')) return;
    try {
      const { sourceId } = req.body as { sourceId: string };
      if (!sourceId) {
        res.status(400).json({ success: false, error: 'sourceId is required' });
        return;
      }

      const bot = containerManager.reassignSource(req.params.id, sourceId);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot or source not found' });
        return;
      }

      broadcastToClients(wss, 'bot:updated', publicBot(bot));
      res.json({ success: true, bot: publicBot(bot) });
    } catch (error) {
      if (error instanceof containerManager.ReadyImageSourceError) {
        res.status(409).json({ success: false, error: error.message });
        return;
      }
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * DELETE /api/bots/:id - Delete a bot instance
   */
  router.delete('/:id', async (req: Request, res: Response) => {
    try {
      const keepData = req.query.keepData !== 'false';
      const keepEnv = req.query.keepEnv !== 'false'; // default true (preserve env)
      const confirmFleetData = req.query.confirmFleetData === 'true';
      const confirmPromoted = req.query.confirmPromoted === 'true';
      const bot = containerManager.getBot(req.params.id);

      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const busyOp = containerManager.isBotBusy(req.params.id);
      if (busyOp) {
        res.status(409).json({ success: false, error: `Operation '${busyOp}' already in progress` });
        return;
      }

      const refusal = await fleetReplica.instanceRemovalRefusal(bot, keepData, confirmFleetData, confirmPromoted);
      if (refusal) {
        res.status(409).json({ success: false, ...refusal });
        return;
      }
      let dbDumps = 0;
      try { dbDumps = fleetBackup.listFleetBackups(req.params.id).length; } catch { /* the answer then names none */ }

      // Docker mode keys a bot's data folder by its id, so a later install
      // under the same name starts on a new, empty folder.
      const keptDataDir = keepData && (await getDeploymentMode()) === 'docker'
        ? containerManager.hostBotDirFor(req.params.id)
        : undefined;

      // When keepEnv=true (default), preserve env vars in vault for recovery.
      // When keepEnv=false, user explicitly wants them gone; don't save.
      // Every removal creates a new group so repeated removals of a same-named
      // bot are kept as separate recoverable versions. Saved before deleteBot
      // for crash-safety, rolled back if the deletion fails.
      let savedGroupId: string | null = null;
      let loadEnvs = false;
      if (keepEnv) {
        // A corrupt store would vault NOTHING, and undecryptable values would
        // vault as empty strings, while the deletion goes on to destroy the
        // bot dir including the last recoverable copy (a storage.json.corrupt-<time> copy,
        // or ciphertext a restored key file would decrypt again) - on the very
        // lane that promises preservation. Refuse; unchecking the env-preserve
        // option is the explicit consent path for deleting anyway.
        const { corrupt, undecryptable, chosen } = envManager.getEnvVarsWithStatus(req.params.id);
        if (corrupt) {
          res.status(409).json({ success: false, error: 'The env store for this bot cannot be read (a copy is kept beside it as storage.json.corrupt-<time> when it could be read), so its values cannot be vaulted. Restore the store first, or delete again without preserving env values to proceed.' });
          return;
        }
        if (undecryptable.length > 0) {
          res.status(409).json({ success: false, error: `The env store for this bot holds values that no longer decrypt (${undecryptable.join(', ')}), so they cannot be vaulted. Restoring the original encryption key would recover them; or delete again without preserving env values to proceed.` });
          return;
        }
        try {
          const envVars = envManager.getEnvVars(req.params.id);
          const managerKeys = managerEnvKeys(bot.sourceUrl);
          const entries = Object.entries(envVars || {})
            .filter(([key]) => !managerKeys.has(key))
            .map(([key, value]) => ({ key, value, ...(chosen.includes(key) ? { secret: true as const } : {}) }));
          if (entries.length > 0) {
            // An unreadable vault file loads as an empty vault, so saving the
            // new group into it would overwrite every previously vaulted
            // group. Probed only when there is something to vault: an empty
            // env store must not block the delete.
            if (vaultFileBroken()) {
              res.status(409).json({ success: false, error: 'The credentials vault (vault.json) exists but cannot be read, so preserving this bot\'s env values would overwrite every previously vaulted group. Repair or remove vault.json first (a copy of the damaged file is kept beside it as vault.json.corrupt-<time> when it could be read), or delete again without preserving env values to proceed.' });
              return;
            }
            const vault = loadVault();
            const groupId = randomUUID();
            vault.deletedBots.push({
              id: groupId,
              botName: bot.displayName,
              sanitizedName: bot.sanitizedName,
              deletedAt: Date.now(),
              entries,
            });
            saveVault(vault);
            savedGroupId = groupId;
            loadEnvs = containerManager.sameNameInstallReusesDb(bot, envVars);
          }
        } catch (err) {
          // A failed vault write on the lane that promises preservation must
          // refuse the deletion, not warn and destroy the only copy.
          res.status(409).json({ success: false, error: `Preserving the env values in the vault failed (${err}), so nothing was deleted. Fix the vault write, or delete again without preserving env values to proceed.` });
          return;
        }
      }

      const rollbackVaultGroup = () => {
        if (!savedGroupId) return;
        try {
          // A failed deleteBot may still have destroyed the bot dir (and the
          // env store in it) before its failure gate threw; the vault group is
          // then the only surviving copy and must stay. A duplicate group from
          // a later successful retry is benign; a removed group is
          // unrecoverable.
          if (!fs.existsSync(path.join(getEnvPath(req.params.id), 'storage.json'))) {
            console.warn('[API] Delete failed after the env store was destroyed; keeping the vault group as the only surviving copy');
            return;
          }
          const vault = loadVault();
          vault.deletedBots = vault.deletedBots.filter(g => g.id !== savedGroupId);
          saveVault(vault);
        } catch (err) {
          console.warn(`[API] Failed to roll back vault group: ${err}`);
        }
      };

      const dbUrlKey = findAppCapabilities(bot.sourceUrl)?.companionDb?.env.url;
      const dbPassword = bot.fleetDb?.password || (dbUrlKey ? urlPassword(envManager.getEnvVars(req.params.id)[dbUrlKey]) : '');
      const envCopies = containerManager.botEnvCopies(req.params.id);
      let success: boolean;
      const notes: string[] = [];
      try {
        success = await containerManager.deleteBot(req.params.id, keepData, keepEnv, confirmFleetData, confirmPromoted, notes);
      } catch (err) {
        rollbackVaultGroup();
        throw err;
      }
      if (!success) {
        rollbackVaultGroup();
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const envDeleted = !keepEnv && envCopies.every(p => !fs.existsSync(p));
      const dbVolume = keepData ? bot.fleetDb?.volume : undefined;
      const dbVolumeState = dbVolume ? dockerClient.volumeState(dbVolume) : 'absent';
      if (!keepEnv && dbVolumeState !== 'absent' && dbUrlKey && dbPassword) {
        const { envs } = recoverableEnvs(bot.sanitizedName, containerManager.getAllBots(), bot.sourceUrl);
        const recovered = Object.fromEntries(envs.map(e => [e.key, e.value]));
        loadEnvs = urlPassword(recovered[dbUrlKey]) === dbPassword && containerManager.sameNameInstallReusesDb(bot, recovered);
      }
      broadcastToClients(wss, 'bot:deleted', { id: req.params.id });
      res.json({
        success: true, vaulted: savedGroupId !== null, envDeleted,
        ...(keptDataDir ? { keptDataDir } : {}),
        ...(dbDumps > 0 ? { dbDumpsKept: { count: dbDumps, folder: `backups/${req.params.id}/fleet-postgres` } } : {}),
        ...(dbVolumeState !== 'absent' ? { dbVolumeKept: { volume: dbVolume, confirmed: dbVolumeState === 'exists', loadEnvs } } : {}),
        ...(notes.length > 0 ? { warning: notes.join(' ') } : {}),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** GET /api/bots/:id/maintenance - The bot's state, its message and the Database screen's state line. */
  router.get('/:id/maintenance', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json({ success: true, ...await maintenance.maintenanceStatus(bot, maintenance.getMaintenanceDrift(bot.id)) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** GET /api/bots/:id/migrate - The State screen's Migrate control: direction, destination, sharers, the open record and the last outcome. */
  router.get('/:id/migrate', (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json({ success: true, ...migrate.migrateView(bot) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/migrate - Start or go on with a data migration (non-blocking; progress arrives as bot:migrate). */
  router.post('/:id/migrate', async (req: Request, res: Response) => {
    const kept = containerManager.keptOpRefusal(req.params.id, 'db');
    if (kept) {
      res.status(409).json(kept);
      return;
    }
    try {
      const { to } = (req.body || {}) as { to?: unknown };
      const admission = await migrate.runMigration(req.params.id, to, 'press');
      if (!admission.accepted) {
        res.status(admission.status).json({ success: false, error: admission.error });
        return;
      }
      res.json({ success: true, opId: randomUUID() });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** PUT /api/bots/:id/maintenance - Order Running, Maintenance or Off (non-blocking; the result arrives as bot:maintenance). */
  router.put('/:id/maintenance', async (req: Request, res: Response) => {
    try {
      const { state, message } = (req.body || {}) as { state?: unknown; message?: unknown };
      if (message !== undefined && typeof message !== 'string') {
        res.status(400).json({ success: false, error: 'The maintenance message must be text' });
        return;
      }
      const botId = req.params.id;
      const opId = randomUUID();
      const admission = await maintenance.orderMaintenance(botId, state as any, message ?? '', (result) => {
        const inst = containerManager.getBot(botId);
        const bot = withHealth(withActiveOp(publicBot(inst)));
        broadcastToClients(wss, 'bot:maintenance', { ...bot, ...keptStartFields(inst), id: botId, opId, settled: result.settled, text: result.text });
      });
      if (!admission.accepted) {
        res.status(admission.status).json({ success: false, error: admission.error });
        return;
      }
      res.json({ success: true, opId });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/start - Start a bot (non-blocking). A bot in Maintenance or Off is ordered to Running first;
   * { "apply": true } applies the change that waits and leaves a bot in Maintenance there.
   */
  router.post('/:id/start', async (req: Request, res: Response) => {
    const apply: unknown = req.body?.apply;
    if (apply !== undefined && typeof apply !== 'boolean') {
      res.status(400).json({ success: false, error: 'apply must be true or false' });
      return;
    }
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const busyOp = containerManager.isBotBusy(req.params.id);
      if (busyOp) {
        res.status(409).json({ success: false, error: `Operation '${busyOp}' already in progress` });
        return;
      }

      const refusal = containerManager.startPreflightRefusal(req.params.id);
      if (refusal) {
        res.status(409).json(refusal);
        return;
      }

      const opId = randomUUID();
      res.json({ success: true, message: 'Starting bot', opId });

      const botId = req.params.id;
      containerManager.startBot(botId, { opId, ...(apply ? { apply } : {}) }).then((result) => {
        const updatedBot = endedBot(botId);
        if (result.success) {
          broadcastToClients(wss, 'bot:started', { ...updatedBot, opId, ...(result.warning ? { warning: result.warning } : {}) });
        } else {
          broadcastToClients(wss, 'bot:start-failed', { id: botId, opId, error: result.error });
        }
      }).catch((err) => {
        broadcastToClients(wss, 'bot:start-failed', { id: botId, opId, error: String(err) });
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/stop - Stop a bot; its database keeps running unless the body says { "database": true }, which
   * also stops the database of a bot that does not run. { "botStopped": true } beside it: nothing is stopped when the bot runs.
   */
  router.post('/:id/stop', async (req: Request, res: Response) => {
    const database: unknown = req.body?.database;
    const botStopped: unknown = req.body?.botStopped;
    for (const [field, value] of Object.entries({ database, botStopped })) {
      if (value === undefined || typeof value === 'boolean') continue;
      res.status(400).json({ success: false, error: `${field} must be true or false` });
      return;
    }
    const botId = req.params.id;
    let slot = false;
    try {
      const asked = database ? containerManager.getBot(botId) : null;
      const copying = asked && await fleetSwitch.baseBackupFrom(asked);
      // From here to the lock nothing waits, so that no other work can begin in between.
      const busyOp = containerManager.isBotBusy(req.params.id);
      if (busyOp) {
        res.status(409).json({ success: false, error: `Operation '${busyOp}' already in progress` });
        return;
      }

      if (database) {
        const refusal = databaseStopRefusal(botId, copying && 'machine' in copying ? copying.machine : null);
        if (refusal) {
          res.status(409).json(refusal);
          return;
        }
        slot = claimFleetBackupBusy(botId);
        if (!slot) {
          res.status(503).json({ success: false, error: containerManager.SHUTDOWN_REFUSAL });
          return;
        }
        if (copying && 'unread' in copying) console.warn(`[Stop] ${botId}: whether another machine is copying its database could not be read (${copying.unread}); the stop goes on`);
      }
      const result = await containerManager.stopBot(botId, database ? { withDatabase: true, ...(botStopped ? { onlyStopped: true } : {}) } : { keepDatabase: true });
      if (!result.success) {
        res.status(400).json(result);
        return;
      }

      const bot = endedBot(botId);
      broadcastToClients(wss, 'bot:stopped', bot);
      res.json(result.warning ? { success: true, bot, warning: result.warning } : { success: true, bot });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    } finally {
      if (slot) releaseFleetBackupBusy(botId);
    }
  });

  /**
   * POST /api/bots/:id/restart - Restart a bot (non-blocking)
   */
  router.post('/:id/restart', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const busyOp = containerManager.isBotBusy(req.params.id);
      if (busyOp) {
        res.status(409).json({ success: false, error: `Operation '${busyOp}' already in progress` });
        return;
      }

      const refusal = containerManager.startPreflightRefusal(req.params.id);
      if (refusal) {
        res.status(409).json(refusal);
        return;
      }

      const opId = randomUUID();
      res.json({ success: true, message: 'Restarting bot', opId });

      const botId = req.params.id;
      containerManager.restartBot(botId, { opId }).then((result) => {
        const updatedBot = endedBot(botId);
        if (result.success) {
          broadcastToClients(wss, 'bot:restarted', { ...updatedBot, opId, warning: result.warning });
        } else {
          broadcastToClients(wss, 'bot:restart-failed', { id: botId, opId, error: result.error });
        }
      }).catch((err) => {
        broadcastToClients(wss, 'bot:restart-failed', { id: botId, opId, error: String(err) });
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/update - Rebuild instance from latest source commit
   * Replaces the old /pull endpoint for source-backed instances.
   */
  router.post('/:id/update', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      if (bot.sourceType === 'docker-image') {
        res.status(400).json({ success: false, error: 'Cannot update docker-image instances this way' });
        return;
      }

      const busyOp = containerManager.isBotBusy(req.params.id);
      if (busyOp) {
        res.status(409).json({ success: false, error: `Operation '${busyOp}' already in progress` });
        return;
      }

      const refusal = containerManager.updatePreflightRefusal(req.params.id);
      if (refusal) {
        res.status(409).json(refusal);
        return;
      }

      broadcastToClients(wss, 'bot:pulling', { id: req.params.id });
      const opId = randomUUID();
      res.json({ success: true, message: 'Updating instance from source', opId });

      const botId = req.params.id;

      // Invoked synchronously after res.json so the op lock and log session
      // exist before the client's POST resolves (the frontend connects its SSE
      // stream only after this response). buildGitInstance re-fetches the
      // source itself, so no pre-fetch is needed here.
      containerManager.pullAndRebuild(botId, { opId }).then((result) => {
        if (result.success) {
          broadcastToClients(wss, 'bot:rebuilt', { ...withActiveOp(publicBot(containerManager.getBot(botId))), opId, ...(result.warning ? { warning: result.warning } : {}) });
        } else {
          broadcastToClients(wss, 'bot:pull-failed', { id: botId, opId, error: result.error });
        }
      }).catch((err) => {
        broadcastToClients(wss, 'bot:pull-failed', { id: botId, opId, error: String(err) });
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/build - Build bot image without starting (non-blocking)
   */
  router.post('/:id/build', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const busyOp = containerManager.isBotBusy(req.params.id);
      if (busyOp) {
        res.status(409).json({ success: false, error: `Operation '${busyOp}' already in progress` });
        return;
      }

      const refusal = containerManager.buildPreflightRefusal(req.params.id);
      if (refusal) {
        res.status(409).json(refusal);
        return;
      }

      const opId = randomUUID();
      res.json({ success: true, message: 'Build started', opId });

      const botId = req.params.id;
      containerManager.buildBot(botId, { opId }).then((result) => {
        const updatedBot = withHealth(withActiveOp(publicBot(containerManager.getBot(botId))));
        if (result.success) {
          broadcastToClients(wss, 'bot:built', { ...updatedBot, opId, ...(result.warning ? { warning: result.warning } : {}) });
        } else {
          broadcastToClients(wss, 'bot:build-failed', { id: botId, opId, error: result.error });
        }
      }).catch((err) => {
        broadcastToClients(wss, 'bot:build-failed', { id: botId, opId, error: String(err) });
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/build-logs - Stream operation logs via SSE (protocol v2).
   * Replays the collector's session history, then: while an op runs, live-tails
   * with a 15s liveness status heartbeat and closes after the terminal frame;
   * otherwise sends the terminal/idle frame and closes immediately. The steps
   * of the operation follow the history as one frame, the whole list each time,
   * then one per change, the last before the terminal frame. Streams
   * never idle open - the frontend relies on this to avoid reset frames.
   */
  router.get('/:id/build-logs', (req: Request, res: Response) => {
    const botId = req.params.id;
    const bot = containerManager.getBot(botId);
    if (!bot) {
      res.status(404).json({ success: false, error: 'Bot not found' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write('retry: 15000\n\n');

    const writeFrame = (frame: object) => {
      if (res.writable) {
        res.write(`data: ${JSON.stringify({ ...frame, bootId: LOG_BOOT_ID })}\n\n`);
      }
    };
    const currentStatus = () => containerManager.getBot(botId)?.status || 'unknown';

    const collector = logCollectors.getIfExists(botId);

    if (!collector || collector.opState === 'idle') {
      if (collector) {
        for (const log of collector.getLogs()) writeFrame(log);
      }
      const cutOp = containerManager.cutOpOf(botId);
      writeFrame({ type: 'idle', status: currentStatus(), ...(cutOp ? { cutOp } : {}), timestamp: Date.now() });
      res.end();
      return;
    }

    for (const log of collector.getLogs()) writeFrame(log);

    const writeSteps = () => writeFrame({
      type: 'steps', op: collector.opName, ...(collector.opId ? { opId: collector.opId } : {}), steps: collector.getSteps(), timestamp: Date.now()
    });
    if (collector.getSteps().length > 0) writeSteps();

    const writeTerminalFrame = () => {
      const endedAt = collector.opEndedAt || Date.now();
      const ending = {
        op: collector.opName, ...(collector.opId ? { opId: collector.opId } : {}), durationMs: endedAt - collector.opStartedAt,
        finalStatus: collector.opEndStatus || 'unknown', currentStatus: currentStatus(), timestamp: endedAt
      };
      if (collector.opState === 'done') {
        writeFrame({ type: 'done', ...ending, ...(collector.opWarning ? { warning: collector.opWarning } : {}) });
      } else {
        writeFrame({ type: 'failed', ...ending, error: collector.opError || 'unknown error' });
      }
      res.end();
    };

    if (collector.opState !== 'running') {
      writeTerminalFrame();
      return;
    }

    const statusFrame = () => ({
      type: 'status',
      op: collector.opName,
      startedAt: collector.opStartedAt,
      sinceLastLogMs: Math.max(0, Date.now() - collector.lastActivityAt),
      timestamp: Date.now()
    });
    writeFrame(statusFrame());

    const onLog = (log: unknown) => writeFrame(log as object);
    const heartbeat = setInterval(() => writeFrame(statusFrame()), 15000);
    const cleanup = () => {
      clearInterval(heartbeat);
      collector.removeListener('log', onLog);
      collector.removeListener('steps', writeSteps);
      collector.removeListener('op', onOp);
    };
    const onOp = () => {
      if (collector.opState === 'done' || collector.opState === 'failed') {
        cleanup();
        writeTerminalFrame();
      }
    };

    collector.on('log', onLog);
    collector.on('steps', writeSteps);
    collector.on('op', onOp);

    req.on('close', () => {
      cleanup();
      res.end();
    });
  });

  /** DELETE /api/bots/:id/cut-op - Dismiss the note that a manager restart cut an operation on this bot. */
  router.delete('/:id/cut-op', (req: Request, res: Response) => {
    try {
      if (!containerManager.getBot(req.params.id)) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const result = containerManager.dismissCutOp(req.params.id);
      if (result.success && result.dismissed) broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      res.status(result.success ? 200 : 500).json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/last-work/seen - Marks the outcome named by `id` as seen, for every window: the id of the last
   * work, or `migrateLast.at` for the end of a move of the data. `seen` is false when another one ended since. The
   * outcome of a bot that is gone goes with its lines.
   */
  router.put('/:id/last-work/seen', (req: Request, res: Response) => {
    const id: unknown = req.body?.id;
    if (typeof id !== 'string' || id === '') {
      res.status(400).json({ success: false, error: 'id is required' });
      return;
    }
    try {
      const seen = containerManager.markWorkSeen(req.params.id, id);
      if (seen === null) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const bot = seen ? containerManager.getBot(req.params.id) : null;
      if (bot) broadcastToClients(wss, 'bot:updated', publicBot(bot));
      res.json({ success: true, seen });
    } catch (error) {
      res.status(500).json({ success: false, error: `The mark could not be saved: ${error instanceof Error ? error.message : String(error)}` });
    }
  });

  /** GET /api/bots/:id/work-log?which=last|failed - The bot's last work, or its last one that failed, with its lines. */
  router.get('/:id/work-log', (req: Request, res: Response) => {
    const which = req.query.which ?? 'last';
    if (which !== 'last' && which !== 'failed') {
      res.status(400).json({ success: false, error: 'which must be last or failed' });
      return;
    }
    try {
      const answer = containerManager.workLogOf(req.params.id, which);
      if (!answer) res.status(404).json({ success: false, error: 'Bot not found' });
      else res.json({ success: true, ...answer });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/logs - Get bot logs
   */
  router.get('/:id/logs', async (req: Request, res: Response) => {
    try {
      const tail = parseInt(req.query.tail as string) || 100;
      const result = await containerManager.getBotLogs(req.params.id, tail);
      if (!result.success) {
        res.status(result.unanswered ? 503 : 400).json({ success: false, error: result.error });
        return;
      }
      res.json({ success: true, logs: result.logs, ...(result.notes ? { notes: result.notes } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/containers - List all containers for a bot's compose project
   */
  router.get('/:id/containers', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const appName = bot.sanitizedName;
      const containers = await dockerClient.listProjectContainers(appName);
      if (!containers) {
        res.status(503).json({ success: false, error: 'Docker did not answer, so the containers of this bot could not be listed' });
        return;
      }
      const appService = containerManager.appServiceName(bot.id, appName);
      res.json({ success: true, containers: containers.map(c => ({ ...c, app: !!appService && c.service === appService })), appName });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/containers/:container/logs/stream - Stream container logs via SSE
   */
  router.get('/:id/containers/:container/logs/stream', async (req: Request, res: Response) => {
    const containerName = req.params.container;
    const lines = parseInt(req.query.lines as string) || 50;

    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerName)) {
      res.status(400).json({ success: false, error: 'Invalid container name' });
      return;
    }

    const bot = containerManager.getBot(req.params.id);
    if (!bot) {
      res.status(404).json({ success: false, error: 'Bot not found' });
      return;
    }
    let owned: Array<{ name: string }> | null;
    try {
      owned = await dockerClient.listProjectContainers(bot.sanitizedName);
    } catch {
      owned = null;
    }
    if (!owned) {
      res.status(503).json({ success: false, error: 'Docker did not answer, so the containers of this bot could not be listed' });
      return;
    }
    if (!owned.some((c) => c.name === containerName)) {
      res.status(403).json({ success: false, error: 'Container does not belong to this bot' });
      return;
    }
    if (req.socket?.destroyed) return;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    res.write(`event: connected\ndata: ${JSON.stringify({ message: `Connected to ${containerName} logs` })}\n\n`);

    pipeContainerLogs(req, res, containerName, lines, req.query.follow !== '0', () => containerManager.restartRecreatesContainers(bot.id));
  });

  /**
   * GET /api/bots/:id/stats - Get bot resource stats
   */
  router.get('/:id/stats', async (req: Request, res: Response) => {
    try {
      const result = await containerManager.getBotStats(req.params.id);
      if (!result.success) {
        res.status(result.unanswered ? 503 : 400).json({ success: false, error: result.error });
        return;
      }
      res.json({ success: true, stats: result.stats });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/memory - The room to reshard beside the running shards
   */
  router.get('/:id/memory', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const sent = memorySendState(bot.id);
      res.json({ success: true, memory: memoryReading(await containerManager.getAppMemory(bot), () => readHostMemory()), ...(sent ? { sent } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/files - List repository files
   */
  router.get('/:id/files', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      if (bot.sourceType === 'docker-image') {
        res.json({ success: true, files: [], message: 'No files for docker-image source type' });
        return;
      }

      if (!bot.sourceId) {
        res.json({ success: true, files: [] });
        return;
      }
      const repoPath = sourceManager.getSourceRepoPath(bot.sourceId);
      const files = (repoPath && require('fs').existsSync(repoPath)) ? listFiles(repoPath) : [];
      res.json({ success: true, files });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** GET /api/bots/:id/updates - Whether the bot needs an update, for dbm bots check-updates; the bot's own check is a hook. */
  router.get('/:id/updates', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json(await updateCheck(bot));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/env - Get environment variables info
   */
  router.get('/:id/env', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const vars = buildBotEnvList(...await envListArgs(bot));
      const validation = envManager.hasRequiredEnvVars(req.params.id, bot.tokenVarName);
      const storePath = path.join(getEnvPath(req.params.id), 'storage.json');

      res.json({
        success: true,
        vars,
        tokenVarName: bot.tokenVarName,
        valid: validation.valid,
        missing: validation.missing,
        undecryptable: validation.undecryptable,
        storeBroken: envManager.getEnvVarsWithStatus(req.params.id).corrupt,
        corruptCopies: listCorruptCopies(storePath),
        secretKeyProblem: envManager.secretKeyProblem(),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/env - Update environment variables
   */
  router.put('/:id/env', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const { vars: given, removed, renamed } = req.body as { vars: Record<string, string>; removed?: string[]; renamed?: Record<string, string> };
      if (given && typeof given === 'object') {
        const held = containerManager.migrateEnvRefusal(bot.id, { vars: given, removed, renamed });
        if (held) {
          res.status(409).json(held);
          return;
        }
      }
      if (!given || typeof given !== 'object') {
        res.status(400).json({ success: false, error: 'vars object is required' });
        return;
      }
      if (removed !== undefined && (!Array.isArray(removed) || removed.some(k => typeof k !== 'string'))) {
        res.status(400).json({ success: false, error: 'removed must be a list of key names' });
        return;
      }
      if (renamed !== undefined && (!renamed || typeof renamed !== 'object' || Array.isArray(renamed) || Object.values(renamed).some(k => typeof k !== 'string'))) {
        res.status(400).json({ success: false, error: 'renamed must map each new key name to its old one' });
        return;
      }
      const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
      // A renamed secret row arrives blank (the editor never shows a stored
      // secret), so the stored value is carried to the new name here; when it
      // cannot be, nothing is saved, or the removal of the old name would
      // destroy the only copy.
      const vars: Record<string, string> = { ...given };
      let secrets: string[] = [];
      if (renamed && Object.keys(renamed).length > 0) {
        const { vars: stored, undecryptable, chosen } = envManager.getEnvVarsWithStatus(req.params.id);
        for (const key of undecryptable) stored[key] = '';
        // Nobody was shown the value of such a name, so the new one hides it too.
        secrets = Object.entries(renamed).filter(([, from]) => has(stored, from) && envManager.isSensitive(from, null, chosen)).map(([to]) => to);
        // Taken only when this same save does not free it: a stored name that is
        // neither removed nor itself renamed away (a swap, a chain, or a deleted
        // row whose name another row takes). Carried values below are read from
        // the store before anything is written.
        const sources = new Set(Object.values(renamed));
        const taken = Object.keys(renamed).filter(to => has(stored, to) && !(removed || []).includes(to) && !sources.has(to));
        if (taken.length > 0) {
          res.status(409).json({ success: false, error: `${taken.join(', ')} ${taken.length === 1 ? 'is' : 'are'} already stored, so a rename onto ${taken.length === 1 ? 'it' : 'them'} would overwrite a stored value; nothing was saved. Pick another name, or remove the stored key first.` });
          return;
        }
      }
      const carry = Object.entries(renamed || {}).filter(([to]) => !has(given, to));
      if (carry.length > 0) {
        const { vars: stored, undecryptable, corrupt } = envManager.getEnvVarsWithStatus(req.params.id);
        for (const [to, from] of carry) {
          if (corrupt || undecryptable.includes(from) || !has(stored, from)) {
            res.status(409).json({ success: false, error: `Could not carry the stored value of ${from} to ${to} (${corrupt ? 'the env store cannot be read' : undecryptable.includes(from) ? 'it no longer decrypts' : 'it is not stored'}); nothing was saved. Enter the value for ${to}, then save again.` });
            return;
          }
          vars[to] = stored[from];
        }
      }
      const carried = carry.length > 0 ? containerManager.migrateEnvRefusal(bot.id, { vars }) : null;
      if (carried) {
        res.status(409).json(carried);
        return;
      }
      const toRemove = (removed || []).filter(k => !has(vars, k));
      // Same reason as the single-key removal below: an in-flight start would
      // re-bake a removed key into the compose from its stale snapshot.
      if (toRemove.length > 0) {
        const activeOp = containerManager.isBotBusy(req.params.id);
        if (activeOp) {
          res.status(409).json({ success: false, error: `Bot operation in progress (${activeOp}); nothing was saved, retry when it completes` });
          return;
        }
      }

      // updateBot is the dual-write funnel: the store takes everything
      // (sensitive values encrypted), the record keeps the non-sensitive keys.
      await containerManager.updateBot(req.params.id, { envVars: { ...vars } }, secrets);
      let removal: ReturnType<typeof containerManager.removeStoredEnvKeys>;
      try {
        removal = containerManager.removeStoredEnvKeys(req.params.id, toRemove);
      } catch (err) {
        const stored = envManager.getEnvVars(req.params.id);
        const still = toRemove.filter(k => Object.prototype.hasOwnProperty.call(stored, k));
        broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
        res.status(500).json({ success: false, stillStored: still, error: `Saved, but the removal of the deleted keys stopped (${err instanceof Error ? err.message : String(err)})${still.length ? `: ${still.join(', ')} ${still.length === 1 ? 'is' : 'are'} still stored` : ''}; save again to retry the removal` });
        return;
      }
      // A running bot keeps the env it was deployed with until Apply or Restart applies the save.
      let pendingUnrecorded = '';
      try {
        await containerManager.markPendingApplyIfRunning(req.params.id);
      } catch (err) {
        pendingUnrecorded = err instanceof Error ? err.message : String(err);
      }
      const notApplied = containerManager.isMarked(containerManager.getBot(req.params.id));

      const validation = envManager.hasRequiredEnvVars(req.params.id, bot.tokenVarName);
      broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      if (removal.stillStored.length > 0) {
        res.status(500).json({
          success: false,
          removed: removal.removed,
          stillStored: removal.stillStored,
          valid: validation.valid,
          missing: validation.missing,
          error: `Saved${removal.removed.length ? ` and removed ${removal.removed.join(', ')}` : ''}, but could not edit ${removal.composeFailures.join(', ')}, so ${removal.stillStored.join(', ')} ${removal.stillStored.length === 1 ? 'is' : 'are'} still stored; save again to retry the removal`,
        });
        return;
      }
      res.json({
        success: true, removed: removal.removed, valid: validation.valid, missing: validation.missing,
        ...(notApplied ? { notApplied: true } : {}),
        ...(pendingUnrecorded ? { warning: `Saved, but could not record that the running bot needs Apply or Restart to apply it: ${pendingUnrecorded}` } : {}),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * DELETE /api/bots/:id/env/:key - Remove an environment variable
   */
  router.delete('/:id/env/:key', async (req: Request, res: Response) => {
    const heldKey = containerManager.migrateEnvRefusal(req.params.id, { removed: [req.params.key] });
    if (heldKey) {
      res.status(409).json(heldKey);
      return;
    }
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      // An in-flight start would re-bake the key into the compose from its
      // stale instance snapshot, and nothing would ever strip it again.
      const activeOp = containerManager.isBotBusy(req.params.id);
      if (activeOp) {
        res.status(409).json({ success: false, error: `Bot operation in progress (${activeOp}); retry when it completes` });
        return;
      }
      const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
      const deployedBefore = containerManager.deployedComposeEnvValues(req.params.id, [req.params.key]);
      const held = has(envManager.getEnvVars(req.params.id), req.params.key) || has(bot.envVars || {}, req.params.key)
        || deployedBefore === undefined || (deployedBefore !== null && deployedBefore.length > 0);
      const unedited = containerManager.removeEnvKeyEverywhere(req.params.id, req.params.key);
      // A running bot keeps the env it was deployed with until Apply or Restart applies the removal.
      let pendingUnrecorded = '';
      if (held) {
        try {
          await containerManager.markPendingApplyIfRunning(req.params.id);
        } catch (err) {
          pendingUnrecorded = err instanceof Error ? err.message : String(err);
        }
      }
      const notApplied = containerManager.isMarked(containerManager.getBot(req.params.id));
      const validation = envManager.hasRequiredEnvVars(req.params.id, bot.tokenVarName);
      broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      if (unedited.length > 0) {
        res.status(500).json({
          success: false,
          valid: validation.valid,
          missing: validation.missing,
          error: `Could not edit ${unedited.join(', ')}, so ${req.params.key} is still stored; retry the removal`,
        });
        return;
      }
      res.json({
        success: true, valid: validation.valid, missing: validation.missing,
        ...(notApplied ? { notApplied: true } : {}),
        ...(notApplied && held ? { message: `${req.params.key} removed. The running bot keeps the env it started with until you Apply or Restart it.` } : {}),
        ...(pendingUnrecorded ? { warning: `Removed, but could not record that the running bot needs Apply or Restart to apply it: ${pendingUnrecorded}` } : {}),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/validate-db - Test a database URL with a one-shot psql
   * (dbProbe: the password goes by environment, never argv). The run is
   * hard-killed after 10 seconds. Errors surface password-redacted.
   *
   * The probe joins the shared sidecar network, so a managed database's
   * container name resolves here exactly as it does from the bot; on the
   * default bridge it never could. sslmode=no-verify is translated first:
   * that spelling is node-postgres only and libpq rejects the URL outright,
   * which used to fail every managed fleet URL the replication rewrite mints.
   */
  router.post('/:id/validate-db', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const { url } = req.body as { url?: string };
      if (!url || typeof url !== 'string' || !url.trim()) {
        res.status(400).json({ success: false, error: 'url is required' });
        return;
      }
      const target = url.trim();
      if (isBackendUrlList(target)) {
        res.json({ success: true, ok: false, notTested: true, error: 'This value is a list of database addresses the manager writes from a join code; check them on the Database screen.' });
        return;
      }
      if (isMoveCode(target)) {
        res.json({ success: true, ok: false, notTested: true, error: "This is a move code, not a database address; paste it into Push the main on the Database screen of the machine that holds the main." });
        return;
      }

      const managedDb = bot.fleetDb?.containerName || `${bot.sanitizedName}-fleet-postgres`;
      if (findAppCapabilities(bot.sourceUrl)?.companionDb && readDatabaseUrl(target).addresses[0]?.host === managedDb.toLowerCase()
        && await containerState(managedDb) === 'missing') {
        res.json({ success: true, ok: false, notTested: true, error: "This is the bot's own database, and it is not running: the next Build starts it. Save, then press B Build." });
        return;
      }

      const network = sharedNetworkName(await getDeploymentMode());
      const result = await probeDatabaseUrl(target, network);

      if (result.ok) {
        res.json({ success: true, ok: true });
        return;
      }
      const hint = result.notTested ? null : sslModeHint(target);
      res.json({ success: true, ok: false, error: result.error, ...(result.notTested ? { notTested: true } : {}), ...(hint ? { hint } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/config - Get config files for a bot. storedHash is the hash of a file's stored text, null for one
   * that is not stored; it goes back as `was` with a change of the file.
   */
  router.get('/:id/config', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const repoPath = (bot.sourceType !== 'docker-image' && bot.sourceId)
        ? sourceManager.getSourceRepoPath(bot.sourceId)
        : null;
      const source = bot.sourceId ? sourceManager.getSource(bot.sourceId) : null;
      const gateway = { dropped: frontingGatewayDropped(await getDeploymentMode(), bot.webAuth), webAuth: bot.webAuth, publicUrl: !!bot.publicUrl };
      // Attach a guided install manifest + parsed body per file when one exists,
      // so the post-install editor renders the same guided form as the wizard.
      const files = buildBotConfigList(repoPath, req.params.id, source?.url, gateway).map(f => {
        const targetName = path.basename(f.path);
        const manifest = (source?.url ? findManifest(source.url, targetName) : undefined) || null;
        const format = envManager.configFileFormat(targetName);
        let body = f.body;
        let parsed: unknown = null;
        if (manifest) {
          body = sanitizeSeedRows(manifest, body);
          const r = parseConfig(manifest.format, body);
          if (r.ok) parsed = r.data ?? {};
        }
        return { ...f, body, storedHash: f.fromTemplate ? null : configFileManager.textHash(f.body), ...(f.fromTemplate ? { defaultHash: configFileManager.textHash(body) } : {}), format, manifest, parsed };
      });
      res.json({
        success: true,
        files,
        storeBroken: configFileManager.getConfigFilesWithStatus(req.params.id).corrupt,
        corruptCopies: listCorruptCopies(path.join(getEnvPath(req.params.id), 'configFiles.json')),
        secretKeyProblem: envManager.secretKeyProblem(),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/config - Replace config files for a bot
   * Body: { files: [{ path, body, readOnly?, enabled?, defaultHash? }] }; defaultHash is the one GET (or the
   * source's envs) gave the file, and without it the one stored, or that of the repository's text now, is used.
   */
  router.put('/:id/config', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'files')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const { files } = req.body as { files: configFileManager.BotConfigFile[] };
      if (!Array.isArray(files)) {
        res.status(400).json({ success: false, error: 'files array is required' });
        return;
      }

      const textsBefore = configFileManager.filesFingerprint(req.params.id);
      configFileManager.setConfigFiles(req.params.id, withDefaultHashes(files, bot.sourceType === 'docker-image' ? null : bot.sourceId, configFileManager.getConfigFiles(req.params.id)));
      const { files: after, undecryptable } = configFileManager.getConfigFilesWithStatus(req.params.id);
      let built: string[] | null = null;
      try { built = configFileManager.getBuiltMounts(req.params.id); } catch { /* unreadable: mounts unknown */ }
      // A running bot has the texts it started with until Apply or Restart.
      const { waits, unanswered, unsaved } = await containerManager.markFilesWaiting(req.params.id, configFileManager.filesFingerprint(req.params.id) !== textsBefore);
      const unseen = "Can't confirm whether the bot runs with the old settings files: docker did not answer.";
      const warning = unanswered && unsaved !== undefined
        ? `${unseen} It could not be recorded that the new ones may wait, so Apply may not be offered: ${unsaved}. If the bot runs, Restart it to use them.`
        : unsaved !== undefined
          ? `Saved, but could not record that the running bot needs Apply or Restart to apply it: ${unsaved}`
          : unanswered && waits ? `${unseen} If it runs, Apply or Restart it to use the new ones.` : undefined;
      broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      // Start only rewrites the bodies of mounted files; a mount set unlike the last build's needs a build.
      const mountsUnknown = built === null;
      res.json({
        success: true, needsUpdate: built !== null && !configFileManager.mountsMatch(built, after, undecryptable), mountsUnknown,
        ...(waits ? { notApplied: true } : {}),
        ...(warning ? { warning } : {}),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/changes - Stores every change of a save (BotChanges) in one work, or none of them. Answers after the
   * last store: { opId, need, starts, saved, missing }, or 409 with `asks` until each question is in `accept`.
   */
  router.post('/:id/changes', largeJsonBody(CHANGES_BODY), async (req: Request, res: Response) => {
    try {
      const { status, body } = await saveChanges(req.params.id, req.body);
      res.status(status).json(body);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/changes/check - What a save of these changes (BotChanges) would need, or why it would be refused.
   * Nothing is stored. Answers { need, starts, because, version, waits, asks, text }; a question in asks is no refusal here.
   */
  router.post('/:id/changes/check', largeJsonBody(CHANGES_BODY), async (req: Request, res: Response) => {
    try {
      const { status, body } = await checkChanges(req.params.id, req.body);
      res.status(status).json(body);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * Per-bot file browser/editor (Console + Files feature).
   * `target` is either a container name belonging to the bot, or "host" for the
   * bot's persistent /DATA/AppData/<app> folder. Scoping/validation happens in
   * the terminal module.
   */
  router.get('/:id/fs/list', async (req: Request, res: Response) => {
    try {
      const result = await terminal.fsList(req.params.id, String(req.query.target || 'host'), String(req.query.path || ''));
      res.json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  router.get('/:id/fs/read', async (req: Request, res: Response) => {
    try {
      const result = await terminal.fsRead(req.params.id, String(req.query.target || 'host'), String(req.query.path || ''));
      res.json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  router.put('/:id/fs/write', fsWriteBody, async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'files')) return;
    try {
      const { target, path, body, eol } = req.body as { target?: string; path?: string; body?: string; eol?: string };
      if (typeof path !== 'string' || typeof body !== 'string') {
        res.status(400).json({ success: false, error: 'path and body are required' });
        return;
      }
      res.json(await terminal.fsWrite(req.params.id, target || 'host', path, body, { eol }));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  router.post('/:id/fs/create', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'files')) return;
    try {
      const { target, path } = req.body as { target?: string; path?: string };
      if (typeof path !== 'string') { res.status(400).json({ success: false, error: 'path is required' }); return; }
      res.json(await terminal.fsCreate(req.params.id, target || 'host', path));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  router.post('/:id/fs/mkdir', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'files')) return;
    try {
      const { target, path } = req.body as { target?: string; path?: string };
      if (typeof path !== 'string') { res.status(400).json({ success: false, error: 'path is required' }); return; }
      res.json(await terminal.fsMkdir(req.params.id, target || 'host', path));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  router.post('/:id/fs/delete', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'files')) return;
    try {
      const { target, path } = req.body as { target?: string; path?: string };
      if (typeof path !== 'string') { res.status(400).json({ success: false, error: 'path is required' }); return; }
      res.json(await terminal.fsDelete(req.params.id, target || 'host', path));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  router.post('/:id/fs/rename', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'files')) return;
    try {
      const { target, from, to, overwrite } = req.body as { target?: string; from?: string; to?: string; overwrite?: boolean };
      if (typeof from !== 'string' || typeof to !== 'string') { res.status(400).json({ success: false, error: 'from and to are required' }); return; }
      res.json(await terminal.fsRename(req.params.id, target || 'host', from, to, { overwrite: overwrite === true }));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/first-repos - The install form's module repositories, kept until the running bot has them
   * (firstRepos.ts). Body: { repositories: [{ name, url, branch?, githubToken? }] }, in place of the ones that wait.
   */
  router.put('/:id/first-repos', (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const given = (req.body as { repositories?: unknown } | undefined)?.repositories;
      const read = readFirstRepos(given, !!findAppCapabilities(bot.sourceUrl)?.firstRepos, bot.displayName);
      if ('error' in read) {
        res.status(read.status).json({ success: false, error: `${read.error} Nothing was saved.` });
        return;
      }
      containerManager.setFirstRepos(bot.id, read.repos);
      broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(bot.id)));
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  const FIRST_REPO_GONE = { success: false, error: 'This module repository no longer waits: the bot has it, or it was dropped' };

  /** POST /api/bots/:id/first-repos/:entry/retry - A refused entry is tried again at the next pass, not at the bot's next start. */
  router.post('/:id/first-repos/:entry/retry', (req: Request, res: Response) => {
    try {
      if (!containerManager.patchFirstRepo(req.params.id, req.params.entry, { refused: null, error: null })) {
        res.status(404).json(FIRST_REPO_GONE);
        return;
      }
      broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** DELETE /api/bots/:id/first-repos/:entry - The manager forgets it; `maybeSent`: an add with no settled answer may still put it in the bot. */
  router.delete('/:id/first-repos/:entry', (req: Request, res: Response) => {
    try {
      const dropped = containerManager.dropFirstRepo(req.params.id, req.params.entry);
      if (!dropped) {
        res.status(404).json(FIRST_REPO_GONE);
        return;
      }
      broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      res.json({ success: true, maybeSent: !!dropped.sent });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/auto-update - Toggle instance auto-update
   * Sets autoUpdate and optional autoUpdateInterval on the INSTANCE (not source).
   */
  router.put('/:id/auto-update', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const { enabled, interval, hour } = req.body as { enabled: boolean; interval?: number; hour?: number };
      if (typeof enabled !== 'boolean') {
        res.status(400).json({ success: false, error: 'enabled (boolean) is required' });
        return;
      }

      const updated = containerManager.updateInstanceAutoUpdate(req.params.id, enabled, interval, hour);
      broadcastToClients(wss, 'bot:updated', publicBot(updated));
      const rebuildInProgress = isAutoRebuilding(req.params.id);
      res.json({
        success: true, autoUpdate: enabled, autoUpdateInterval: updated?.autoUpdateInterval, autoUpdateHour: updated?.autoUpdateHour,
        rebuildInProgress,
        ...(rebuildInProgress && !enabled ? { message: "Auto-update is off for future checks, but an automatic rebuild had already started and is still running; check the bot's log for its result." } : {}),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/fleet-backup-config - Update the sidecar backup schedule
   * on the INSTANCE. The body carries only the changed fields (enabled / hour)
   * and, under `expected`, the stored value each one replaces; a field
   * changed since answers 409 with what is stored, and nothing is saved.
   */
  router.put('/:id/fleet-backup-config', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const body = (req.body || {}) as { enabled?: unknown; hour?: unknown; expected?: Record<string, unknown> };
      const changes: Partial<FleetBackupConfig> = {};
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') { res.status(400).json({ success: false, error: 'enabled must be true or false. Nothing was saved.' }); return; }
        changes.enabled = body.enabled;
      }
      if (body.hour !== undefined) {
        if (typeof body.hour !== 'number' || !Number.isInteger(body.hour) || body.hour < 0 || body.hour > 23) {
          res.status(400).json({ success: false, error: 'hour must be a whole number from 0 to 23. Nothing was saved.' }); return;
        }
        changes.hour = body.hour;
      }
      const fields = Object.keys(changes) as Array<keyof FleetBackupConfig>;
      if (fields.length === 0) {
        res.status(400).json({ success: false, error: 'No backup setting was given. Nothing was saved.' });
        return;
      }
      const expected = body.expected && typeof body.expected === 'object' ? body.expected : null;
      if (!expected || fields.some(f => expected[f] === undefined)) {
        res.status(400).json({ success: false, error: 'expected must carry the stored value of each changed setting. Nothing was saved.' });
        return;
      }
      const prior: Partial<FleetBackupConfig> = {};
      for (const f of fields) (prior as Record<string, unknown>)[f] = expected[f];

      const result = containerManager.updateInstanceFleetBackup(req.params.id, changes, prior);
      if (!result.instance) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      if (result.conflict) {
        res.status(409).json({ success: false, error: 'The backup settings were changed elsewhere. Nothing was saved; the stored settings are shown.', fleetBackup: result.conflict });
        return;
      }
      broadcastToClients(wss, 'bot:updated', publicBot(result.instance));
      res.json({ success: true, fleetBackup: result.instance.fleetBackup });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** GET /api/bots/fleet/orphan-backups - Dump folders whose instance was removed. */
  router.get('/fleet/orphan-backups', (_req: Request, res: Response) => {
    try {
      const fault = containerManager.registryFault();
      if (fault) {
        res.status(503).json({ success: false, broken: true, error: fault });
        return;
      }
      const known = new Set(containerManager.getAllBots().map(b => b.id));
      res.json({ success: true, folders: fleetBackup.orphanedFleetBackups(known) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/fleet-backups - List sidecar dump files, newest first.
   * Answers for a removed instance too while its folder holds dumps.
   */
  router.get('/:id/fleet-backups', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        const fault = containerManager.registryFault();
        if (fault) {
          res.status(503).json({ success: false, broken: true, error: fault });
          return;
        }
        const kept = /^[A-Za-z0-9_-]+$/.test(req.params.id) ? fleetBackup.listFleetBackups(req.params.id) : [];
        if (kept.length > 0) {
          res.json({ success: true, removed: true, backups: kept });
          return;
        }
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json({ success: true, backups: fleetBackup.listFleetBackups(req.params.id) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-backups/now - A backup of the bot's database at once; held until it ends. */
  router.post('/:id/fleet-backups/now', async (req: Request, res: Response) => {
    try {
      if (!containerManager.getBot(req.params.id)) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json(await fleetBackup.backupNow(req.params.id));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** DELETE /api/bots/:id/fleet-backups/restore-error?at=<the notice's time> - Dismiss the restore notice. */
  router.delete('/:id/fleet-backups/restore-error', async (req: Request, res: Response) => {
    try {
      if (!containerManager.getBot(req.params.id)) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const result = await fleetBackup.dismissRestoreNotice(req.params.id, typeof req.query.at === 'string' ? req.query.at : '');
      if (result.error) {
        res.status(409).json({ success: false, error: result.error });
        return;
      }
      res.json({ success: true, dismissed: result.dismissed });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** GET /api/bots/:id/fleet-backups/restore-preview - The instances a restore would stop, for its confirm. */
  router.get('/:id/fleet-backups/restore-preview', async (req: Request, res: Response) => {
    try {
      if (!containerManager.getBot(req.params.id)) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json(await fleetBackup.previewFleetRestore(req.params.id));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/fleet-backups/restore - Restore a dump of the whole bot into the sidecar.
   * Runs only while the bot is in Maintenance or Off; stops the other instances on the same database,
   * takes a pre-restore safety dump (refusing the restore if it fails), pg_restores, compares the restored
   * table counts with the dump's counts file, raises the claim numbers, starts the other instances unless
   * the counts differed. The bot keeps its state. An answer with `confirm` { kind, text, cancelled } stopped at a question
   * before any data was replaced (cancelled: what a no leaves, once a volume was set aside or when a database started for the question did not stop): the same request with setAside (the database cannot start, so its volume is set aside) or
   * otherStore (the dump comes from another install) true goes on. For the kind replaced (another machine is recorded as
   * the main that replaced this database), `replaced` carries the question's text back; the manager reads that machine again
   * and asks again when the question is another one.
   */
  router.post('/:id/fleet-backups/restore', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const { file, setAside, otherStore, replaced } = req.body as { file?: string; setAside?: unknown; otherStore?: unknown; replaced?: unknown };
      if (!file || typeof file !== 'string') {
        res.status(400).json({ success: false, error: 'file is required' });
        return;
      }
      if (/[/\\]/.test(file)) {
        res.status(400).json({ success: false, error: 'file must be a bare file name' });
        return;
      }

      const result = await fleetBackup.restoreFleetBackup(req.params.id, file, { setAside: setAside === true, otherStore: otherStore === true, ...(typeof replaced === 'string' ? { replaced } : {}) });
      res.json(result.success
        ? {
          success: true,
          steps: result.steps,
          ...(result.warning ? { warning: result.warning } : {}),
          note: 'The bot stays in its state until you choose Running on its State screen. Then the bot loads the restored data: a process of it that ran before the restore, on this machine or another, restarts itself first. The State screen says whether the bot here confirmed its restart.',
        }
        : { success: false, error: result.error, steps: result.steps, ...(result.confirm ? { confirm: result.confirm } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/restore - { file, request? }: restore a backup of the whole bot from any State. Answers { opId } before
   * anything is stopped. The work checks the backup while the bot runs, takes it offline, backs up what it has, puts the
   * backup back and gives the bot the State it had; its end is the bot's lastWork. `request`: the sender's mark, which
   * the chain and the outcome carry.
   */
  router.post('/:id/restore', async (req: Request, res: Response) => {
    const no = (error: string) => { res.status(400).json({ success: false, error }); };
    try {
      const { file, answers, request } = (req.body ?? {}) as { file?: unknown; answers?: unknown; request?: unknown };
      if (!file || typeof file !== 'string') return no('file is required');
      if (/[/\\]/.test(file)) return no('file must be a bare file name');
      if (answers !== undefined) return no('The request could not be read: answers is not known');
      if (request !== undefined && !isRequestMark(request)) return no('The request could not be read: request must be 8 to 64 letters, digits or hyphens');
      const { status, body } = await beginRestore(req.params.id, file, request as string | undefined);
      res.status(status).json(body);
    } catch (error) {
      res.status(500).json({ success: false, error: containerManager.cleanNow(req.params.id, String(error)) });
    }
  });

  /**
   * POST /api/bots/:id/fleet-db/decommission - Destroy the managed fleet
   * database (B4m-2c, dump-gated destroy). The only permit is a fresh
   * pre-decommission dump, or the server's answer that it holds no database; the
   * refusals are the manager's own records, never app facts.
   */
  router.post('/:id/fleet-db/decommission', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json(await fleetReplica.decommissionFleetDb(bot.id));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/database/image - The one step that moves a database the manager wrote to the newest build of
   * its tag on this machine (postgres:16-alpine, mongo:7, mariadb:11). Body { which: 'main' | 'standby', confirm }, or
   * { service, confirm } for a database service with no record, by its compose key. Without confirm it pulls the tag
   * and answers what the step restarts and the versions it moves from and to; with confirm it runs. `only`, the digest
   * the question answered as `to.image`, makes the step run only on that build, without a second pull.
   */
  router.post('/:id/database/image', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    const { which, service, confirm, only } = (req.body || {}) as { which?: unknown; service?: unknown; confirm?: unknown; only?: unknown };
    if (service !== undefined && (typeof service !== 'string' || !/^[A-Za-z0-9._-]+$/.test(service))) {
      res.status(400).json({ success: false, error: 'service must name a database service of the bot\'s compose' });
      return;
    }
    if (only !== undefined && (typeof only !== 'string' || !isDigestRef(only))) {
      res.status(400).json({ success: false, error: 'only must be the image digest the question answered as to.image; nothing was changed' });
      return;
    }
    const target: dbImage.DbWhich = typeof service === 'string' ? { service } : which === 'standby' ? 'standby' : 'main';
    try {
      if (!containerManager.getBot(req.params.id)) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const answer = confirm === true
        ? await dbImage.updateDatabaseImage(req.params.id, target, typeof only === 'string' ? { only } : {})
        : await dbImage.previewDatabaseImage(req.params.id, target);
      res.status(answer.success ? 200 : 409).json(answer);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** A kept-data answer: 200 with its text, or its status with the error (open: true while the record stays open). */
  function sendKept(res: Response, answer: keptData.KeptAnswer): void {
    if (answer.success) res.json(answer);
    else res.status(answer.status).json({ success: false, ...(answer.open ? { open: true } : {}), error: answer.error });
  }

  /**
   * POST /api/bots/:id/fleet-db/new-start - Start on a new database: the database volume and data folder are set aside
   * as Kept data and the bot gets a new empty database and data folder. Answers when the operation ends.
   */
  router.post('/:id/fleet-db/new-start', async (req: Request, res: Response) => {
    try {
      sendKept(res, await keptData.startOnNewDatabase(req.params.id));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-db/kept/:set/put-back - Put back a kept set; `reverse: true` reverses the open record of that set. */
  router.post('/:id/fleet-db/kept/:set/put-back', async (req: Request, res: Response) => {
    try {
      const { reverse } = (req.body || {}) as { reverse?: unknown };
      sendKept(res, await keptData.putBack(req.params.id, req.params.set, { reverse: reverse === true }));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-db/kept/:set/delete - Delete a kept set after its checks; `again: true` is Run again on an open Delete. */
  router.post('/:id/fleet-db/kept/:set/delete', async (req: Request, res: Response) => {
    try {
      const { again } = (req.body || {}) as { again?: unknown };
      sendKept(res, await keptData.deleteKept(req.params.id, req.params.set, { again: again === true }));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-db/kept/abandon - Keep it: stop an open Delete before it removes anything. */
  router.post('/:id/fleet-db/kept/abandon', async (req: Request, res: Response) => {
    try {
      sendKept(res, await keptData.keepKept(req.params.id));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** GET /api/bots/:id/fleet-replication - Replication posture + live probe. */
  router.get('/:id/fleet-replication', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const status = await fleetReplication.getFleetReplicationStatus(bot);
      res.json({ success: true, replication: status });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** GET /api/bots/:id/fleet-connections - Whether the bot's machines can open more connections than the main accepts. */
  router.get('/:id/fleet-connections', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json({ success: true, connections: await fleetReplication.connectionReading(bot) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/fleet-replication/join-code - The join code other machines paste (it holds passwords; behind
   * manager auth by design, like the env editor).
   */
  router.get('/:id/fleet-replication/join-code', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json(await fleetReplication.getJoinCode(bot));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-replication/join-code/renew - New join code: a new join password, and this machine's own login a new one. */
  router.post('/:id/fleet-replication/join-code/renew', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json(await fleetReplication.renewJoinCode(bot));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** DELETE /api/bots/:id/fleet-replication/logins/:login - Remove a machine's login ({ confirm } when it streams, read the database list within 24 h, or its record can't show it did not). */
  router.delete('/:id/fleet-replication/logins/:login', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const confirm = (req.body as { confirm?: unknown } | undefined)?.confirm === true;
      res.json(await fleetReplication.removeCopyLogin(bot, String(req.params.login || ''), confirm));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-join - Join the main a join code names ({ joinCode }). */
  router.post('/:id/fleet-join', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const { joinCode } = (req.body ?? {}) as { joinCode?: unknown };
      if (typeof joinCode !== 'string' || !joinCode.trim()) {
        res.status(400).json({ success: false, error: 'joinCode is required' });
        return;
      }
      const result = await fleetJoin.joinFleet(bot, joinCode);
      if (result.success) broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      res.json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** DELETE /api/bots/:id/fleet-replication/slots/:slot - drop one inactive fleet standby slot on this primary. */
  router.delete('/:id/fleet-replication/slots/:slot', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json(await fleetReplication.dropFleetSlot(bot, String(req.params.slot || '')));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/fleet-replication - Enable/update ({enabled:true,
   * publicHost, hostPort?}) or disable ({enabled:false}) the replication
   * posture. Port publish and the rewritten URL apply on the next start.
   */
  router.post('/:id/fleet-replication', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const { enabled, publicHost, hostPort, slotWalKeepMb } = req.body as { enabled?: boolean; publicHost?: string; hostPort?: number; slotWalKeepMb?: number };
      if (typeof enabled !== 'boolean') {
        res.status(400).json({ success: false, error: 'enabled (boolean) is required' });
        return;
      }
      let result: { success: boolean; error?: string; addresses?: fleetJoin.AddressesOutcome };
      if (enabled) {
        if (!publicHost || typeof publicHost !== 'string') {
          res.status(400).json({ success: false, error: 'publicHost is required to enable replication' });
          return;
        }
        result = await fleetReplication.enableFleetReplication(bot, publicHost, hostPort, slotWalKeepMb, { dbPassword: await fleetReplica.fleetDbPasswordFallback(bot) });
      } else {
        result = await fleetReplication.disableFleetReplication(bot);
      }
      if (result.success) broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      const offered = fleetJoin.addressesText(result.addresses);
      res.json({ ...result, ...(offered ? { addressesText: offered } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/fleet-replica - Standby status (record + provisioning
   * phase + live streaming probe).
   */
  router.get('/:id/fleet-replica', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      res.json({
        success: true,
        replica: await fleetReplica.getFleetReplicaStatus(bot),
        copyBackup: fleetBackup.fleetBackupStatus(bot).copy,
        join: fleetCopyWatch.joinView(bot),
        rebuild: fleetCopyWatch.rebuildView(bot),
        ...(bot.fleetDbReplica && !bot.fleetDb ? { requiredEnv: await copyRequiredEnv(bot) } : {}),
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/fleet-replica - Provision a live copy from the joined main
   * ({joinCode?, publicHost?, hostPort?}); a joinCode joins first. A blank
   * publicHost makes a copy without an address. Async: poll the GET for the phase.
   */
  router.post('/:id/fleet-replica', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const { joinCode, publicHost, hostPort, confirm, confirmVolume } = (req.body ?? {}) as { joinCode?: string; publicHost?: string; hostPort?: number; confirm?: boolean; confirmVolume?: string };
      let joined: string | undefined;
      if (typeof joinCode === 'string' && joinCode.trim()) {
        const join = await fleetJoin.joinFleet(bot, joinCode);
        if (!join.success) {
          res.json(join);
          return;
        }
        joined = join.message;
      }
      const fresh = containerManager.getBot(req.params.id) ?? bot;
      const result = fleetReplica.provisionFleetReplica(fresh, typeof publicHost === 'string' ? publicHost : undefined, hostPort, confirm === true, { confirmVolume: typeof confirmVolume === 'string' ? confirmVolume : undefined });
      res.json(joined ? { ...result, joinMessage: joined } : result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/fleet-reseed - Heal a stale primary by making it a
   * standby of the machine that now serves the fleet ({joinCode,
   * publicHost?, hostPort?}). Destructive: the local database is dumped once
   * and then deleted. Async: poll GET /fleet-replica for the phase.
   */
  router.post('/:id/fleet-reseed', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const { joinCode, publicHost, hostPort, confirm, confirmVolume, replaced } = (req.body ?? {}) as { joinCode?: string; publicHost?: string; hostPort?: number; confirm?: boolean; confirmVolume?: string; replaced?: boolean };
      if (replaced === true && (typeof joinCode !== 'string' || !joinCode.trim())) {
        res.json(await fleetSwitch.rejoinComposed(bot.id, { confirm: confirm === true, confirmVolume: typeof confirmVolume === 'string' ? confirmVolume : undefined }));
        return;
      }
      if (typeof joinCode !== 'string' || !joinCode.trim()) {
        res.status(400).json({ success: false, error: 'joinCode is required' });
        return;
      }
      const codeRefused = fleetSwitch.pastedCodeRefusal(bot);
      if (codeRefused) {
        res.json({ success: false, error: codeRefused });
        return;
      }
      res.json(await fleetReplica.reseedStalePrimary(bot, joinCode, typeof publicHost === 'string' ? publicHost : undefined, hostPort, confirm === true, { confirmVolume: typeof confirmVolume === 'string' ? confirmVolume : undefined }));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  // ─── Switch and move (fleetSwitch, fleetMove) ───

  const switchDone = (botId: string, opId: string) => (r: fleetSwitch.LaneOutcome) => {
    const bot = withHealth(withActiveOp(publicBot(containerManager.getBot(botId))));
    broadcastToClients(wss, 'bot:switch', { ...(bot ?? {}), id: botId, opId, success: r.success, text: r.text, ...(r.file ? { file: r.file } : {}) });
  };

  /** Runs a lane: a refusal or a confirm question answers the request; an admitted lane answers { opId } and ends with bot:switch. */
  const laneRoute = async (req: Request, res: Response, op: string, fn: (admit: () => void) => Promise<fleetSwitch.LaneOutcome>) => {
    const botId = req.params.id;
    if (!containerManager.getBot(botId)) {
      res.status(404).json({ success: false, error: 'Bot not found' });
      return;
    }
    const opId = randomUUID();
    const answer = await fleetSwitch.startLane(botId, op, fn, switchDone(botId, opId));
    if ('accepted' in answer) {
      res.json({ success: true, opId });
      return;
    }
    if (answer.success) {
      broadcastToClients(wss, 'bot:updated', withHealth(withActiveOp(publicBot(containerManager.getBot(botId)))));
      res.json({ success: true, text: answer.text, ...(answer.moveCode ? { moveCode: answer.moveCode } : {}), ...(answer.file ? { file: answer.file } : {}) });
      return;
    }
    res.status(answer.status ?? 409).json({ success: false, error: answer.text, ...(answer.needsConfirm ? { needsConfirm: true } : {}), ...(answer.confirmFlag ? { confirmFlag: answer.confirmFlag } : {}), ...(answer.confirmDump !== undefined ? { confirmDump: answer.confirmDump } : {}), ...(answer.confirmRead ? { confirmRead: answer.confirmRead } : {}) });
  };

  /** GET /api/bots/:id/fleet-switch - The switch records as the Database screen reads them, and the streaming copies. */
  router.get('/:id/fleet-switch', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const generation = await fleetSwitch.generationView(bot);
      res.json({ success: true, ...fleetSwitch.switchView(bot), copies: await fleetSwitch.streamingCopies(bot), ...(generation !== undefined ? { generation } : {}) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-handover { slot, confirm? } - Hand the main over to the copy on that slot. */
  router.post('/:id/fleet-handover', async (req: Request, res: Response) => {
    try {
      const { slot, confirm } = (req.body ?? {}) as { slot?: unknown; confirm?: unknown };
      if (typeof slot !== 'string' || !slot) {
        res.status(400).json({ success: false, error: 'slot is required' });
        return;
      }
      await laneRoute(req, res, 'handover', admit => fleetSwitch.handOverMain(req.params.id, slot, confirm === true, admit));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** DELETE /api/bots/:id/fleet-handover?confirm=1&confirmRead= - Cancel the hand-over or the move. */
  router.delete('/:id/fleet-handover', async (req: Request, res: Response) => {
    try {
      await laneRoute(req, res, 'handover', () => fleetSwitch.cancelMove(req.params.id, req.query.confirm === '1', typeof req.query.confirmRead === 'string' ? req.query.confirmRead : ''));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-run-again { confirm?, confirmDump? } - Run the main here again after a hand-over to a copy with no address. */
  router.post('/:id/fleet-run-again', async (req: Request, res: Response) => {
    try {
      const { confirm, confirmDump } = (req.body ?? {}) as { confirm?: unknown; confirmDump?: unknown };
      const dump = typeof confirmDump === 'string' ? confirmDump : '';
      await laneRoute(req, res, fleetSwitch.RUN_AGAIN_OP, admit => fleetSwitch.runAgainMain(req.params.id, confirm === true, admit, dump));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-takeover { confirm?, confirmUnchecked?, start?, confirmRead? } - Make this machine's copy the main. */
  router.post('/:id/fleet-takeover', async (req: Request, res: Response) => {
    try {
      const { confirm, confirmUnchecked, start, confirmRead } = (req.body ?? {}) as { confirm?: unknown; confirmUnchecked?: unknown; start?: unknown; confirmRead?: unknown };
      await laneRoute(req, res, 'takeover', admit => fleetSwitch.takeOver(req.params.id, { confirm: confirm === true, start: start !== false, confirmUnchecked: confirmUnchecked === true, ...(typeof confirmRead === 'string' ? { confirmRead } : {}) }, admit));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-receive - Wait for a push: a dump, a time-limited login and the move code. */
  router.post('/:id/fleet-receive', async (req: Request, res: Response) => {
    try {
      await laneRoute(req, res, 'receive', () => fleetMove.receiveMain(req.params.id));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** DELETE /api/bots/:id/fleet-receive - Stop receiving: the login is removed. */
  router.delete('/:id/fleet-receive', async (req: Request, res: Response) => {
    try {
      await laneRoute(req, res, 'receive', () => fleetMove.stopReceiving(req.params.id));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-push { moveCode, confirm? } - Push this main to the machine that made the move code. */
  router.post('/:id/fleet-push', async (req: Request, res: Response) => {
    try {
      const { moveCode, confirm } = (req.body ?? {}) as { moveCode?: unknown; confirm?: unknown };
      if (typeof moveCode !== 'string' || !moveCode.trim()) {
        res.status(400).json({ success: false, error: 'moveCode is required' });
        return;
      }
      await laneRoute(req, res, 'push', admit => fleetMove.pushMain(req.params.id, moveCode, confirm === true, admit));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-move-out { confirm? } - A backup made for a move by file; the bot stays stopped here. */
  router.post('/:id/fleet-move-out', async (req: Request, res: Response) => {
    try {
      const { confirm } = (req.body ?? {}) as { confirm?: unknown };
      await laneRoute(req, res, 'move-out', () => fleetMove.moveOut(req.params.id, confirm === true));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-keep-main { confirm?, confirmRead? } - Keep this machine as the main: a press asks, the yes raises this database's generation. */
  router.post('/:id/fleet-keep-main', async (req: Request, res: Response) => {
    try {
      const { confirm, confirmRead } = (req.body ?? {}) as { confirm?: unknown; confirmRead?: unknown };
      const refused = fleetSwitch.keepRefusal(req.params.id);
      if (refused) {
        res.status(409).json({ success: false, error: refused });
        return;
      }
      await laneRoute(req, res, 'keep-main', () => fleetSwitch.keepMain(req.params.id, confirm === true, typeof confirmRead === 'string' ? confirmRead : ''));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * DELETE /api/bots/:id/fleet-replica - Remove the standby service + record
   * (volume retained). The primary's slot is orphaned by this: the response
   * reminds the caller, and the UI confirm warns beforehand.
   */
  router.delete('/:id/fleet-replica', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const slot = bot.fleetDbReplica?.slot;
      const result = await fleetReplica.removeFleetReplica(bot, { confirmPromoted: (req.body as { confirmPromoted?: boolean } | undefined)?.confirmPromoted === true });
      if (result.success) {
        broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
        res.json({ success: true, warning: `The primary keeps replication slot ${slot}, which retains WAL until it is dropped there: its Database screen lists the slot with a Drop action once nothing streams on it.${result.warning ? ` ${result.warning}` : ''}` });
        return;
      }
      res.json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * DELETE /api/bots/:id/fleet-replica/seed - Cancel the seed in flight
   * (preparing or seeding), or dismiss a parked one. Past the copy the answer
   * is to remove the standby afterwards. Body { startedAt, parked } names the
   * run the view showed; a needsConfirm answer carries the question and the
   * seed it was worded from, and the confirmed call adds { committed, confirm }.
   */
  router.delete('/:id/fleet-replica/seed', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const result = await fleetReplica.cancelReplicaSeed(bot, {
        startedAt: typeof body.startedAt === 'number' ? body.startedAt : undefined,
        parked: typeof body.parked === 'boolean' ? body.parked : undefined,
        committed: typeof body.committed === 'boolean' ? body.committed : undefined,
        confirm: body.confirm === true,
      });
      if (result.success) broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      res.json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** POST /api/bots/:id/fleet-replica/finish-retire - remove the env pins a stale-primary re-seed could not. */
  router.post('/:id/fleet-replica/finish-retire', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const result = await fleetReplica.finishPinsRetire(bot);
      broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      res.json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * POST /api/bots/:id/fleet-replica/reseed - Re-seed this standby from the main
   * in the stored join code ({joinCode?, confirm?}); a joinCode joins first.
   * Async: poll GET /fleet-replica for the phase.
   */
  router.post('/:id/fleet-replica/reseed', async (req: Request, res: Response) => {
    if (refusedWhileMigrating(res, req.params.id, 'db')) return;
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const { joinCode, confirm } = (req.body ?? {}) as { joinCode?: string; confirm?: boolean };
      if (typeof joinCode === 'string' && joinCode.trim()) {
        const join = await fleetJoin.joinFleet(bot, joinCode);
        if (!join.success) {
          res.json(join);
          return;
        }
      }
      const result = await fleetReplica.reseedStandby(containerManager.getBot(req.params.id) ?? bot, { confirm: confirm === true });
      if (result.success) broadcastToClients(wss, 'bot:updated', publicBot(containerManager.getBot(req.params.id)));
      res.json(result);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * PUT /api/bots/:id/web-auth - Set the public URL auth mode on the INSTANCE.
   * Applies on the bot's next Update or Build, which author the proxy labels.
   */
  router.put('/:id/web-auth', async (req: Request, res: Response) => {
    try {
      const bot = containerManager.getBot(req.params.id);
      if (!bot) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }

      const { mode } = req.body as { mode?: string };
      if (mode !== 'auto' && mode !== 'managed' && mode !== 'public') {
        res.status(400).json({ success: false, error: "mode must be 'auto', 'managed' or 'public'" });
        return;
      }

      const updated = containerManager.updateInstanceWebAuth(req.params.id, mode);
      broadcastToClients(wss, 'bot:updated', publicBot(updated));
      res.json({ success: true, bot: publicBot(updated) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /** PUT /api/bots/:id/dev-site-choice - { choice: "off" | "none" | null }: kept on the bot's record; the next start or build uses it. */
  router.put('/:id/dev-site-choice', (req: Request, res: Response) => {
    try {
      if (!containerManager.getBot(req.params.id)) {
        res.status(404).json({ success: false, error: 'Bot not found' });
        return;
      }
      const choice = (req.body as { choice?: unknown } | undefined)?.choice;
      if (choice !== 'off' && choice !== 'none' && choice !== null) {
        res.status(400).json({ success: false, error: 'choice must be "off", "none" or null. Nothing was saved.' });
        return;
      }
      const updated = containerManager.updateInstanceDevSiteChoice(req.params.id, choice);
      broadcastToClients(wss, 'bot:updated', publicBot(updated));
      res.json({ success: true, devSiteChoice: choice });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/bots/:id/dev-site/try - One try of the dev site's address at the server's web entrance: { state, text }, or 409
   * with `missing` for a site that is off. Takes up to 15 s; nothing is stored.
   */
  router.get('/:id/dev-site/try', async (req: Request, res: Response) => {
    try {
      const { status, body } = await tryDevSite(req.params.id);
      res.status(status).json(body);
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  return router;
}

/** The source an install would build from, as the .botmanager marker records it. */
function installSourceFor(sourceId: string | undefined, imageRef: string | undefined): InstallSource | undefined {
  if (imageRef) return { sourceUrl: null, sourceType: 'docker-image', imageRef };
  if (!sourceId) return undefined;
  const source = sourceManager.getSource(sourceId);
  if (!source) return undefined;
  if (source.sourceType === 'docker-image' && source.imageRef) {
    return { sourceUrl: null, sourceType: 'docker-image', imageRef: source.imageRef };
  }
  return { sourceUrl: source.url, sourceType: 'git' };
}

/** The password in a database URL, or '' when there is none to read. */
function urlPassword(url: string | undefined): string {
  try {
    return decodeURIComponent(new URL(url || '').password);
  } catch {
    return '';
  }
}

/**
 * Env values recoverable for a name: the newest deleted-bot vault group with
 * that sanitized name, then the CasaOS compose file left at
 * /DATA/AppData/casaos/apps/<sanitizedName>/docker-compose.yml. Vault entries
 * win over compose when the same key exists in both; the keys the manager
 * injects are left out. When the newest group chose the managed database but
 * never got its URL (its build failed), the URL comes from the newest older
 * group that has it.
 */
function recoverableEnvs(name: string, existingInstances: InstanceConfig[], sourceUrl: string | null | undefined): {
  envs: Array<{ key: string; value: string; sensitive: boolean; source: 'vault' | 'compose' }>;
  sources: { vault: number; compose: number };
  vaultBroken: boolean;
} {
  const targetSanitized = sanitizeName(name);
  const sensitivePatterns = ['TOKEN', 'SECRET', 'PASSWORD', 'API_KEY'];
  const isSensitive = (key: string, value: string) => sensitivePatterns.some(p => key.toUpperCase().includes(p)) || envManager.hasCredentialUrl(value);

  const fromVault: Record<string, string> = {};
  const secretInVault: string[] = [];
  const vaultLoad = readVault();
  const groups = vaultLoad.config.deletedBots
    .filter(g => g.sanitizedName === targetSanitized)
    .sort((a, b) => b.deletedAt - a.deletedAt);
  for (const entry of groups[0]?.entries || []) {
    fromVault[entry.key] = entry.value;
    if (entry.secret) secretInVault.push(entry.key);
  }
  const dbEnv = findAppCapabilities(sourceUrl)?.companionDb?.env;
  const onDatabase = !dbEnv?.mode || (fromVault[dbEnv.mode.key] || '').trim().toLowerCase() === dbEnv.mode.value;
  if (dbEnv && groups.length > 0 && onDatabase && !(fromVault[dbEnv.url] || '').trim()) {
    const managedUrl = groups.flatMap(g => g.entries).find(e => e.key === dbEnv.url
      && readDatabaseUrl(e.value).addresses[0]?.host === `${targetSanitized}-fleet-postgres`)?.value;
    if (managedUrl) fromVault[dbEnv.url] = managedUrl;
  }

  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const composePath = path.join(dataRoot, 'AppData', 'casaos', 'apps', targetSanitized, 'docker-compose.yml');
  const ownedByInstance = existingInstances.some(i => i.sanitizedName === targetSanitized);
  const fromCompose = ownedByInstance ? {} : readEnvsFromComposeFile(composePath, sourceUrl) || {};
  const secretInCompose = Object.keys(fromCompose).length > 0 ? readSecretNamesFromComposeFile(composePath) ?? Object.keys(fromCompose) : [];

  const merged: Record<string, { value: string; source: 'vault' | 'compose' }> = {};
  for (const [k, v] of Object.entries(fromCompose)) {
    merged[k] = { value: v, source: 'compose' };
  }
  for (const [k, v] of Object.entries(fromVault)) {
    merged[k] = { value: v, source: 'vault' };
  }

  const envs = Object.entries(merged).map(([key, { value, source }]) => ({ key, value, sensitive: isSensitive(key, value) || secretInVault.includes(key) || secretInCompose.includes(key), source }));
  return {
    envs,
    sources: { vault: envs.filter(e => e.source === 'vault').length, compose: envs.filter(e => e.source === 'compose').length },
    vaultBroken: vaultLoad.state === 'broken',
  };
}

/**
 * The name an install under `name` will save: a reserved or already-used name is
 * auto-uniquified on install rather than rejected. Throws while the list of bots
 * cannot be read: every name would look free, and a living bot's compose left over.
 */
async function resolveInstallTarget(name: string, req: Request) {
  const excludeId = req.query.excludeId as string;
  const existingInstances = containerManager.listedBots();
  if (!existingInstances) throw new Error(containerManager.noBotText());
  const source = installSourceFor(req.query.sourceId as string | undefined, req.query.imageRef as string | undefined);
  const foreignProjects = await containerManager.foreignDockerProjects(existingInstances.map(i => i.id));
  const uniqueName = makeUniqueName(name, existingInstances, excludeId, { foreignProjects, source });
  const conflicts = uniqueName !== name.trim() ? validateName(name, existingInstances, excludeId, { foreignProjects, source }).errors : [];
  return { uniqueName, conflicts, existingInstances, source };
}

/**
 * GET /api/validate-name - Validate a bot name
 * Query: ?name=...&excludeId=...&sourceId=... (or &imageRef=...)
 */
export function createValidationRoutes(): Router {
  const router = Router();

  router.get('/validate-name', async (req: Request, res: Response) => {
    try {
      const name = req.query.name as string;
      if (!name) {
        res.json({ valid: false, errors: ['Name is required'] });
        return;
      }

      let target: Awaited<ReturnType<typeof resolveInstallTarget>>;
      try {
        target = await resolveInstallTarget(name, req);
      } catch (err) {
        // No verdict on the name: the install form keeps an answer that has `errors` and checks this one again.
        const fault = containerManager.registryFault();
        if (fault) {
          res.status(503).json({ success: false, broken: true, error: fault });
          return;
        }
        res.json({ valid: false, errors: [err instanceof Error ? err.message : String(err)] });
        return;
      }
      const { uniqueName, conflicts, existingInstances, source } = target;
      const names = resolveNames(uniqueName);
      const reuse = checkFolderReuse(names.sanitizedName, existingInstances, source);
      const recoverable = recoverableEnvs(uniqueName, existingInstances, source?.sourceUrl);
      const envsAvailable: boolean | 'unknown' = recoverable.envs.length > 0 ? true : recoverable.vaultBroken ? 'unknown' : false;

      res.json({ valid: true, errors: [], ...names, ...reuse, envsAvailable, conflicts, adjusted: uniqueName !== name, requestedName: name });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  /**
   * GET /api/recover-envs?name=<displayName>&sourceId=... (or &imageRef=...)
   * Reads the envs for the name the install will save, the same name validate-name answers.
   * Returns recoverable plaintext env vars for a name, pulled from:
   *   1. newest deleted-bot vault group matching sanitizedName
   *   2. CasaOS compose file at /DATA/AppData/casaos/apps/<sanitizedName>/docker-compose.yml, unless an instance owns that name
   * Vault entries win over compose when the same key exists in both.
   * Keys only the manager writes (managerEnvKeys) are stripped.
   * Frontend calls this when the user clicks "Load envs from previous installation".
   */
  router.get('/recover-envs', async (req: Request, res: Response) => {
    try {
      const name = req.query.name as string;
      if (!name) {
        res.json({ success: false, error: 'Name is required', envs: [] });
        return;
      }

      let target: Awaited<ReturnType<typeof resolveInstallTarget>>;
      try {
        target = await resolveInstallTarget(name, req);
      } catch (err) {
        res.json({ success: false, error: err instanceof Error ? err.message : String(err), envs: [] });
        return;
      }
      res.json({ success: true, name: target.uniqueName, ...recoverableEnvs(target.uniqueName, target.existingInstances, target.source?.sourceUrl) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error), envs: [] });
    }
  });

  return router;
}

/**
 * System API Routes
 */
export function createSystemRoutes(): Router {
  const router = Router();

  router.get('/deployment', async (req: Request, res: Response) => {
    try {
      const info = await getDeploymentInfo();
      res.json({ success: true, ...info });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  router.put('/deployment', async (req: Request, res: Response) => {
    try {
      const { mode } = req.body as { mode: DeploymentMode };
      if (!mode || !['casaos', 'docker'].includes(mode)) {
        res.status(400).json({ success: false, error: 'Invalid mode' });
        return;
      }
      try {
        setDeploymentMode(mode);
      } catch (error) {
        if (error instanceof DeploymentModeForcedError) {
          res.status(409).json({ success: false, error: error.message });
          return;
        }
        res.status(500).json({ success: false, error: `The deployment mode could not be saved, so it was not changed: ${(error as Error)?.message || error}` });
        return;
      }
      let info;
      try {
        info = await getDeploymentInfo();
      } catch (error) {
        res.json({
          success: true,
          mode,
          warning: `The deployment mode was saved as ${mode}, but reading the deployment details failed: ${(error as Error)?.message || error}. The Manager screen shows the details once a read of them succeeds.`,
        });
        return;
      }
      res.json({ success: true, ...info });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  return router;
}

/**
 * TLS hint for remote databases: the host is not local (localhost/loopback and
 * managed sidecars excluded) and the URL carries no sslmode parameter.
 */
function sslModeHint(url: string): string | null {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return null;
    if (host.endsWith('-fleet-postgres')) return null;
    if (u.searchParams.has('sslmode')) return null;
    return 'consider sslmode=require for a remote database';
  } catch {
    return null;
  }
}

/**
 * CasaOS Open URL for a running web bot: the bot's Caddy route on the platform
 * gateway (`https://<sanitizedName>-<APP_DOMAIN>`) plus the web-UI index path. Auth
 * is the gateway's job (AppShield), not a URL param. Mirrors how pcsProcessing
 * stamps caddy_0 = `${appName}-${APP_DOMAIN}` for the web service. Returns null when
 * APP_DOMAIN is unavailable (not on Yundera) or the deployed compose declares no
 * web UI, so the UI shows no button rather than a fabricated link.
 */
function casaosWebOpenUrl(sanitizedName: string, botId: string): string | null {
  const appDomain = process.env.APP_DOMAIN || '';
  if (!appDomain) return null;
  const dataRoot = process.env.DATA_ROOT || '/DATA';
  const casaosPath = path.join(dataRoot, 'AppData', 'casaos', 'apps', sanitizedName, 'docker-compose.yml');
  const composePath = fs.existsSync(casaosPath) ? casaosPath : path.join(getBotDir(botId), 'docker-compose.yml');
  if (!fs.existsSync(composePath)) return null;
  const webUiPath = getWebUiIndexPath(fs.readFileSync(composePath, 'utf-8')) || '/';
  return `https://${sanitizedName}-${appDomain}${webUiPath}`;
}

// Helper: list files in a directory (max 100)
function listFiles(dirPath: string): string[] {
  const fs = require('fs');
  const path = require('path');
  const files: string[] = [];

  function walkDir(dir: string, prefix = ''): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walkDir(path.join(dir, entry.name), relativePath);
      } else {
        files.push(relativePath);
      }
    }
  }

  walkDir(dirPath);
  return files.slice(0, 100);
}
