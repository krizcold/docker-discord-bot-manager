/**
 * The bots' four hooks, the only routes on the manager's network port. Each one requires the bot's own token.
 */

import crypto from 'crypto';
import express, { Express, NextFunction, Request, Response } from 'express';
import { WebSocketServer } from 'ws';
import * as containerManager from '../../docker/containerManager';
import * as sourceManager from '../../source/sourceManager';
import { recordReport, REPORT_STATES, ReportState } from '../../instance/botReport';
import { broadcastToClients } from '../server';
import { InstanceConfig } from '../../types';

export const UPDATE_HEAD_UNREAD = "The source checkout's current commit could not be read, so the manager can't confirm whether an update is available.";
export const UPDATE_BUILT_UNKNOWN = "The manager has no record of the commit this bot was built from, so it can't confirm whether an update is available. Rebuilding the bot records it.";
export const UPDATE_SOURCE_MISSING = "The bot's source is not in the source list, so the manager can't confirm whether an update is available.";
const UPDATE_NOT_FETCHED = "The source could not be fetched from its repository, so the manager can't confirm whether an update is available.";

const NOT_FOUND = { success: false, error: 'Not found' };
const INVALID_TOKEN = { success: false, error: 'Invalid token' };
const TOKEN_REQUIRED = { success: false, error: 'X-Bot-Token header required' };

/** Whether a bot needs an update: the body both the hook and the socket's route answer. */
export async function updateCheck(bot: InstanceConfig): Promise<Record<string, unknown>> {
  if (bot.sourceType === 'docker-image') {
    return { success: true, hasUpdates: false, message: 'Cannot check updates for docker-image source type' };
  }
  if (!bot.sourceId) return { success: true, hasUpdates: false, behindBy: 0 };

  let fetched = true;
  try {
    await sourceManager.fetchSource(bot.sourceId);
  } catch (err) {
    fetched = false;
    console.warn(`[API] Failed to fetch source for update check: ${err}`);
  }

  if (!sourceManager.getSource(bot.sourceId)) return { success: true, hasUpdates: false, behindBy: 0, cantConfirm: UPDATE_SOURCE_MISSING };
  const head = await sourceManager.readSourceHead(bot.sourceId);
  if (head === null) return { success: true, hasUpdates: false, behindBy: 0, cantConfirm: UPDATE_HEAD_UNREAD };
  if (!bot.lastBuiltCommit) return { success: true, hasUpdates: false, behindBy: 0, cantConfirm: UPDATE_BUILT_UNKNOWN };
  if (bot.lastBuiltCommit !== head) {
    const behindBy = await sourceManager.getCommitsBehind(bot.sourceId, bot.lastBuiltCommit);
    return { success: true, hasUpdates: true, behindBy: behindBy || 1 };
  }
  if (!fetched) return { success: true, hasUpdates: false, behindBy: 0, cantConfirm: UPDATE_NOT_FETCHED };
  return { success: true, hasUpdates: false, behindBy: 0 };
}

const digest = (text: string): Buffer => crypto.createHash('sha256').update(text, 'utf8').digest();

/** Equal-length digests, so the compare takes the same time whatever the given token's length or content. */
export function tokenMatches(given: string, expected: string | undefined | null): boolean {
  const same = crypto.timingSafeEqual(digest(given), digest(expected || ''));
  return same && !!expected;
}

/** The bot whose token the request carries, or null once the refusal is sent: 401 without a token, 403 otherwise. */
function tokenBot(req: Request, res: Response): InstanceConfig | null {
  const given = req.headers['x-bot-token'];
  if (typeof given !== 'string' || !given) {
    res.status(401).json(TOKEN_REQUIRED);
    return null;
  }
  const bot = containerManager.getBot(req.params.id);
  if (!tokenMatches(given, bot?.updateToken) || !bot) {
    res.status(403).json(INVALID_TOKEN);
    return null;
  }
  return bot;
}

const REPORT_DETAIL_MAX = 500;
const parseReport = express.json({ limit: 4096, type: () => true });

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

  // Parsed here, after the token check: a parser on the app would read bodies of callers without a token, and the error handler below answers its 4xx as 404.
  app.post('/api/bots/:id/status', (req: Request, res: Response) => {
    try {
      if (!tokenBot(req, res)) return;
      parseReport(req, res, (err?: unknown) => {
        try {
          if (err) {
            const tooLarge = (err as { type?: string }).type === 'entity.too.large';
            res.status(400).json({ success: false, error: tooLarge ? 'The body is over 4 KB' : 'The body is not valid JSON' });
            return;
          }
          // The bot can be deleted while its body arrives.
          const bot = tokenBot(req, res);
          if (!bot) return;
          const report = readReport(req.body);
          if (typeof report === 'string') {
            res.status(400).json({ success: false, error: report });
            return;
          }
          recordReport(bot.id, report.state, report.detail);
          res.json({ success: true });
        } catch (error) {
          res.status(500).json({ success: false, error: String(error) });
        }
      });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error) });
    }
  });

  app.post('/api/bots/:id/request-update', async (req: Request, res: Response) => {
    try {
      const bot = tokenBot(req, res);
      if (!bot) return;
      // A rebuild admitted during SIGTERM's bounded wait would be cut short by the exit.
      if (containerManager.isShuttingDown()) {
        res.status(503).json({ success: false, error: containerManager.SHUTDOWN_REFUSAL });
        return;
      }
      const botId = bot.id;
      console.log(`[API] Bot ${botId} requested self-update`);
      broadcastToClients(wss, 'bot:update-requested', { id: botId });
      res.json({ success: true, message: 'Update started' });

      if (bot.sourceId) {
        try {
          await sourceManager.fetchSource(bot.sourceId);
        } catch (err) {
          console.warn(`[API] Failed to fetch source for self-update: ${err}`);
        }
      }

      containerManager.pullAndRebuild(botId).then((result) => {
        if (result.success) {
          const rebuilt = containerManager.withoutRecordSecrets(containerManager.getBot(botId));
          const activeOp = containerManager.isBotBusy(botId);
          broadcastToClients(wss, 'bot:rebuilt', { ...(rebuilt ? { ...rebuilt, activeOp } : {}), ...(result.warning ? { warning: result.warning } : {}) });
        } else {
          broadcastToClients(wss, 'bot:pull-failed', { id: botId, error: result.error });
        }
      }).catch((err) => {
        broadcastToClients(wss, 'bot:pull-failed', { id: botId, error: String(err) });
      });
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ success: false, error: String(error) });
    }
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json(NOT_FOUND);
  });

  app.use((err: { status?: number; statusCode?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err?.status ?? err?.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    console.error('[Hooks] Error:', err);
    res.status(500).json({ success: false, error: 'The manager failed while answering this request' });
  });

  return app;
}
