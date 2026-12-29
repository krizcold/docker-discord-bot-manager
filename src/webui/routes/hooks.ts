/**
 * The bots' six hooks, the only routes on the manager's network port. Each one requires the bot's own token.
 */

import crypto from 'crypto';
import express, { Express, NextFunction, Request, Response } from 'express';
import { WebSocketServer } from 'ws';
import * as containerManager from '../../docker/containerManager';
import * as sourceManager from '../../source/sourceManager';
import { recordReport, REPORT_STATES, ReportState } from '../../instance/botReport';
import { schemaBackup, SchemaBackupRequest } from '../../instance/schemaBackup';
import { tellOwner, updateStatus } from '../../instance/updateOutcome';
import { errorTrace, REQUEST_FAILED } from '../requestErrors';
import { broadcastToClients } from '../server';
import { InstanceConfig } from '../../types';

export const UPDATE_HEAD_UNREAD = "The source checkout's current commit could not be read, so the manager can't confirm whether an update is available.";
export const UPDATE_BUILT_UNKNOWN = "The manager has no record of the commit this bot was built from, so it can't confirm whether an update is available. Rebuilding the bot records it.";
export const UPDATE_SOURCE_MISSING = "The bot's source is not in the source list, so the manager can't confirm whether an update is available.";
const UPDATE_NOT_FETCHED = "The source could not be fetched from its repository, so the manager can't confirm whether an update is available.";
const UPDATE_NOT_FETCHED_BEHIND = "An update is available, but the source could not be fetched from its repository, so the manager can't confirm that it is the newest version.";
const UPDATE_NO_SOURCE = 'This bot has no source, so there is nothing to check for updates.';
const UPDATE_READY_IMAGE = 'This bot runs a ready image and is not built from a source, so there is nothing to check for updates.';
const UPDATE_IMAGE_REFUSAL = 'This bot runs a ready image and is not built from a source, so there is nothing to update it from';

/** How long an update check waits for its fetch, the wait for the source's lock included. */
export const UPDATE_FETCH = { boundMs: 90_000 };

const NOT_FOUND = { success: false, error: 'Not found' };
const INVALID_TOKEN = { success: false, error: 'Invalid token' };
const TOKEN_UNREAD = { success: false, error: "The manager cannot read its list of bots, so it can't confirm this token. Nothing was changed." };
const TOKEN_REQUIRED = { success: false, error: 'X-Bot-Token header required' };

/** Whether the source was fetched within the bound; a fetch that takes longer goes on by itself. */
async function fetchedInTime(sourceId: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${UPDATE_FETCH.boundMs / 1000} s`)), UPDATE_FETCH.boundMs);
  });
  try {
    await Promise.race([sourceManager.fetchSource(sourceId), bound]);
    return true;
  } catch (err) {
    console.warn(`[API] Failed to fetch source for update check: ${err}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether a bot needs an update: the body both the hook and the socket's route answer. */
export async function updateCheck(bot: InstanceConfig): Promise<Record<string, unknown>> {
  const unchecked = { success: true, checked: false, hasUpdates: false, behindBy: 0 };
  const cantConfirm = (why: string) => ({ ...unchecked, cantConfirm: why, message: why });
  if (bot.sourceType === 'docker-image') return { ...unchecked, message: UPDATE_READY_IMAGE };
  if (!bot.sourceId) return { ...unchecked, message: UPDATE_NO_SOURCE };

  const checked = await fetchedInTime(bot.sourceId);
  if (!sourceManager.getSource(bot.sourceId)) return cantConfirm(UPDATE_SOURCE_MISSING);
  const head = await sourceManager.readSourceHead(bot.sourceId, 'origin');
  if (head === null) return cantConfirm(UPDATE_HEAD_UNREAD);
  if (!bot.lastBuiltCommit) return cantConfirm(UPDATE_BUILT_UNKNOWN);
  if (bot.lastBuiltCommit !== head) {
    const behindBy = await sourceManager.getCommitsBehind(bot.sourceId, bot.lastBuiltCommit);
    return { success: true, checked, hasUpdates: true, behindBy: behindBy || 1, ...(checked ? {} : { message: UPDATE_NOT_FETCHED_BEHIND }) };
  }
  return checked ? { success: true, checked, hasUpdates: false, behindBy: 0 } : cantConfirm(UPDATE_NOT_FETCHED);
}

const digest = (text: string): Buffer => crypto.createHash('sha256').update(text, 'utf8').digest();

/** Equal-length digests, so the compare takes the same time whatever the given token's length or content. */
export function tokenMatches(given: string, expected: string | undefined | null): boolean {
  const same = crypto.timingSafeEqual(digest(given), digest(expected || ''));
  return same && !!expected;
}

/** The bot whose token the request carries, or null once the refusal is sent: 401 without a token, 503 while the list of bots cannot be read, 403 otherwise. */
function tokenBot(req: Request, res: Response): InstanceConfig | null {
  const given = req.headers['x-bot-token'];
  if (typeof given !== 'string' || !given) {
    res.status(401).json(TOKEN_REQUIRED);
    return null;
  }
  const bot = containerManager.getBot(req.params.id);
  if (!bot && containerManager.registryFault()) {
    res.status(503).json(TOKEN_UNREAD);
    return null;
  }
  if (!tokenMatches(given, bot?.updateToken) || !bot) {
    res.status(403).json(INVALID_TOKEN);
    return null;
  }
  return bot;
}

const REPORT_DETAIL_MAX = 500;
const parseBody = express.json({ limit: 4096, type: () => true });

/**
 * Hands on the JSON body of a request whose token passed. Parsed after the token check: a parser on the app would read
 * bodies of callers without a token, and the app's error handler answers its 4xx as 404.
 */
function withBody(req: Request, res: Response, take: (bot: InstanceConfig, body: unknown) => void | Promise<void>): void {
  const failed = (error: unknown) => { res.status(500).json({ success: false, error: String(error) }); };
  try {
    if (!tokenBot(req, res)) return;
    parseBody(req, res, async (err?: unknown) => {
      try {
        if (err) {
          const tooLarge = (err as { type?: string }).type === 'entity.too.large';
          res.status(400).json({ success: false, error: tooLarge ? 'The body is over 4 KB' : 'The body is not valid JSON' });
          return;
        }
        // The bot can be deleted while its body arrives.
        const bot = tokenBot(req, res);
        if (bot) await take(bot, req.body);
      } catch (error) {
        failed(error);
      }
    });
  } catch (error) {
    failed(error);
  }
}

/** The report a status body holds, or the text of its refusal. */
function readReport(body: unknown): { state: ReportState; detail?: string } | string {
  const { state, detail } = (body ?? {}) as { state?: unknown; detail?: unknown };
  const known = REPORT_STATES.find((s) => s === state);
  if (!known) return `state must be one of: ${REPORT_STATES.join(', ')}`;
  if (detail === undefined) return { state: known };
  if (typeof detail !== 'string') return 'detail must be text';
  if (detail.length > REPORT_DETAIL_MAX) return `detail is over ${REPORT_DETAIL_MAX} characters`;
  return { state: known, detail };
}

const SCHEMA_VERSION_MAX = 99_999;
const isSchemaVersion = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= SCHEMA_VERSION_MAX;

/** The request a schema-backup body holds, or the text of its refusal. */
function readSchemaBackup(body: unknown): SchemaBackupRequest | string {
  const { from, to, database, ask } = (body ?? {}) as Record<string, unknown>;
  if (!isSchemaVersion(from)) return `from must be a whole number from 1 to ${SCHEMA_VERSION_MAX}`;
  if (!isSchemaVersion(to)) return `to must be a whole number from 1 to ${SCHEMA_VERSION_MAX}`;
  if (from >= to) return 'from must be lower than to';
  if (typeof database !== 'string' || !/^\d+\|\d+$/.test(database)) return 'database must be the start time of its server and its oid, as <digits>|<digits>';
  if (typeof ask !== 'string' || !/^[a-z0-9-]{8,64}$/.test(ask)) return 'ask must be 8 to 64 characters of a-z, 0-9 and -';
  return { from, to, database, ask };
}

export function createHookApp(wss: WebSocketServer): Express {
  const app = express();
  app.disable('x-powered-by');

  app.get('/api/bots/:id/updates', async (req: Request, res: Response) => {
    try {
      const bot = tokenBot(req, res);
      if (!bot) return;
      res.json(await updateCheck(bot));
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  // The bot pings this once its HTTP server listens, so its web address shows as ready only when it answers.
  app.post('/api/bots/:id/webui-ready', (req: Request, res: Response) => {
    try {
      const bot = tokenBot(req, res);
      if (!bot) return;
      containerManager.setWebUiReady(bot.id, true);
      broadcastToClients(wss, 'bot:updated', containerManager.withoutRecordSecrets(containerManager.getBot(bot.id)));
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  app.post('/api/bots/:id/status', (req: Request, res: Response) => withBody(req, res, (bot, body) => {
    const report = readReport(body);
    if (typeof report === 'string') {
      res.status(400).json({ success: false, error: report });
      return;
    }
    recordReport(bot.id, report.state, report.detail);
    if (report.state === 'online') void tellOwner(bot.id);
    res.json({ success: true });
  }));

  // The bot asks this before it changes its database to another schema version, and repeats it until the dump ended.
  app.post('/api/bots/:id/schema-backup', (req: Request, res: Response) => withBody(req, res, async (bot, body) => {
    const request = readSchemaBackup(body);
    if (typeof request === 'string') {
      res.status(400).json({ success: false, error: request });
      return;
    }
    res.json({ success: true, ...await schemaBackup(bot.id, request) });
  }));

  app.post('/api/bots/:id/request-update', async (req: Request, res: Response) => {
    try {
      const bot = tokenBot(req, res);
      if (!bot) return;
      // A rebuild admitted during SIGTERM's bounded wait would be cut short by the exit.
      if (containerManager.isShuttingDown()) {
        res.status(503).json({ success: false, error: containerManager.SHUTDOWN_REFUSAL });
        return;
      }
      if (bot.sourceType === 'docker-image') {
        res.status(409).json({ success: false, error: UPDATE_IMAGE_REFUSAL });
        return;
      }
      const botId = bot.id;
      const result = await containerManager.pullAndRebuild(botId, {
        by: 'bot',
        onAdmitted: (updateId) => {
          console.log(`[API] Bot ${botId} requested self-update`);
          res.json({ success: true, message: 'Update started', updateId });
          broadcastToClients(wss, 'bot:update-requested', { id: botId });
        },
      }).catch((err): containerManager.LaneResult => ({ success: false, error: err instanceof Error ? err.message : String(err) }));

      if (!res.headersSent) {
        res.status(409).json({ success: false, error: result.error });
      } else if (result.success) {
        const rebuilt = containerManager.withoutRecordSecrets(containerManager.getBot(botId));
        const activeOp = containerManager.isBotBusy(botId);
        broadcastToClients(wss, 'bot:rebuilt', { ...(rebuilt ? { ...rebuilt, activeOp } : {}), ...(result.warning ? { warning: result.warning } : {}) });
      } else {
        broadcastToClients(wss, 'bot:pull-failed', { id: botId, error: result.error });
      }
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ success: false, error: String(error) });
      else console.error('[Hooks] Error after an update was admitted:', error);
    }
  });

  app.get('/api/bots/:id/update-status', (req: Request, res: Response) => {
    try {
      const bot = tokenBot(req, res);
      if (!bot) return;
      res.json({ success: true, ...updateStatus(bot.id) });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json(NOT_FOUND);
  });

  app.use((err: { status?: number; statusCode?: number }, req: Request, res: Response, _next: NextFunction) => {
    const status = err?.status ?? err?.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    console.error(`[Hooks] ${req.method} ${req.path} failed (status 500): ${errorTrace(err)}`);
    res.status(500).json({ success: false, error: REQUEST_FAILED });
  });

  return app;
}
