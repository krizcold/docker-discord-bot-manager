/**
 * Manager self-update routes (standalone docker mode only; gated inside selfUpdate).
 *   GET  /api/manager/version  - current commit, whether an update is available, the running update and the last outcome, and what waits for an unreadable list of bots
 *   GET  /api/manager/lanes    - the running lane a recreate would cut short (blocker), null when none; the update scripts ask it
 *   POST /api/manager/update   - pull + rebuild + recreate, streaming progress over /ws under the answered opId
 *   GET  /api/manager/db-images - the daily database image update: on or off, its hour and zone, the next and last run
 *   PUT  /api/manager/db-images - { enabled?, hour? }: saves the switch and the hour; the run's own record is kept
 *   GET  /api/manager/terminal-options - the terminal program's options, each option's allowed values and default, and what is wrong with the stored file
 *   PUT  /api/manager/terminal-options - { <option>: <value>, ... }: saves all the given options or none
 */
import { randomUUID } from 'crypto';
import { Router, Request, Response } from 'express';
import { WebSocketServer } from 'ws';
import { broadcastToClients } from '../server';
import { getManagerVersion, runManagerUpdate, isUpdateInProgress, updateBlocker, updateLaneBlocker, updateRunning } from '../../manager/selfUpdate';
import { getDeploymentMode } from '../../casaos/detector';
import { cutWorkWaiting } from '../../instance/cutWork';
import { dbImageStatus, isDbImageRunRunning, saveDbImageSetting } from '../../instance/dbImageSchedule';
import { isShuttingDown, SHUTDOWN_REFUSAL } from '../../docker/containerManager';
import { readTerminalOptions, saveTerminalOptions, TERMINAL_OPTIONS } from '../../manager/terminalOptions';

export function createManagerRoutes(wss: WebSocketServer): Router {
  const router = Router();

  router.get('/version', async (_req: Request, res: Response) => {
    try {
      const version = await getManagerVersion();
      const waiting = cutWorkWaiting();
      res.json({ success: true, ...version, ...(waiting ? { waiting } : {}) });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.get('/lanes', (_req: Request, res: Response) => {
    try {
      res.json({ success: true, blocker: updateLaneBlocker() });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.get('/db-images', (_req: Request, res: Response) => {
    try {
      const s = dbImageStatus();
      if (!s.ok) {
        res.status(500).json({ success: false, error: s.error });
        return;
      }
      res.json({ success: true, ...s.value });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.put('/db-images', (req: Request, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const { enabled, hour } = body;
    const extra = Object.keys(body).filter(k => k !== 'enabled' && k !== 'hour');
    if (extra.length > 0 || (enabled === undefined && hour === undefined)
      || (enabled !== undefined && typeof enabled !== 'boolean')
      || (hour !== undefined && !(Number.isInteger(hour) && (hour as number) >= 0 && (hour as number) <= 23))) {
      res.status(400).json({ success: false, error: 'Send { enabled: true or false, hour: a whole hour from 0 to 23 }, one or both; nothing was changed' });
      return;
    }
    let saved;
    try {
      saved = saveDbImageSetting({ enabled: enabled as boolean | undefined, hour: hour as number | undefined });
    } catch (err) {
      res.status(500).json({ success: false, error: `The setting was not saved: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    res.json({ success: true, enabled: saved.enabled, hour: saved.hour, running: isDbImageRunRunning() });
  });

  router.get('/terminal-options', (_req: Request, res: Response) => {
    try {
      const { values, problems } = readTerminalOptions();
      res.json({ success: true, values, options: TERMINAL_OPTIONS, problems });
    } catch (err) {
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.put('/terminal-options', (req: Request, res: Response) => {
    if (isShuttingDown()) {
      res.status(503).json({ success: false, error: SHUTDOWN_REFUSAL });
      return;
    }
    let saved;
    try {
      saved = saveTerminalOptions(req.body);
    } catch (err) {
      res.status(500).json({ success: false, error: `The options were not saved: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    if (!saved.ok) {
      res.status(400).json({ success: false, error: saved.error });
      return;
    }
    res.json({ success: true, values: saved.values });
  });

  router.post('/update', async (_req: Request, res: Response) => {
    if (await getDeploymentMode() !== 'docker') {
      res.status(400).json({ success: false, error: 'Updates are managed by the platform (Yundera/CasaOS).' });
      return;
    }
    if (await isUpdateInProgress()) {
      res.status(409).json({ success: false, inProgress: true, error: 'An update is already in progress.' });
      return;
    }
    const lane = updateLaneBlocker();
    if (lane) {
      res.status(409).json({ success: false, error: `The manager was not updated: ${lane}, and the update would cut it short. Update again once it ends.` });
      return;
    }
    const blocker = await updateBlocker();
    if (blocker) {
      res.status(400).json({ success: false, error: blocker });
      return;
    }
    // The checks above awaited docker; a second request may have started an update meanwhile.
    if (updateRunning()) {
      res.status(409).json({ success: false, inProgress: true, error: 'An update is already in progress.' });
      return;
    }
    const opId = randomUUID();
    res.json({ success: true, opId, message: 'Manager update started' });

    const emit = (msg: string, level: 'info' | 'warning' | 'error' | 'success' = 'info') => {
      console.log(`[ManagerUpdate] ${msg}`);
      broadcastToClients(wss, 'manager:log', { opId, line: msg, level });
    };

    broadcastToClients(wss, 'manager:update-started', { opId });
    runManagerUpdate(emit, (target) => broadcastToClients(wss, 'manager:restarting', { opId, target }), opId)
      // A restart replaces this process before the promise settles; the next
      // process answers the outcome on GET /version (lastUpdate).
      .then((outcome) => {
        if (outcome.state === 'pending') broadcastToClients(wss, 'manager:update-pending', { opId, message: outcome.message });
        else broadcastToClients(wss, 'manager:update-complete', { opId, state: outcome.state, message: outcome.message });
      })
      .catch((err) => {
        const error = String(err?.message || err);
        emit(error, 'error');
        broadcastToClients(wss, 'manager:update-failed', { opId, error });
      });
  });

  return router;
}
