/**
 * The manager's two listeners: the network port answers only the bots' hooks, and the local socket carries the
 * whole API and /ws for dbm. A route a listener does not mount cannot be reached through it.
 */

import express, { Express, Request, Response, NextFunction } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import http from 'http';
import type { Duplex } from 'stream';
import { createBotRoutes, createSystemRoutes, createValidationRoutes } from './routes/bots';
import { createBotSettingsRoutes } from './routes/botSettings';
import { createSourceRoutes } from './routes/sources';
import { createVaultRoutes } from './routes/vault';
import { createConfigRoutes } from './routes/config';
import { createDiscordRoutes } from './routes/discord';
import { createManagerRoutes } from './routes/manager';
import { createHookApp } from './routes/hooks';
import { setSourceBroadcast } from '../source/sourceUpdater';
import { setInstanceBroadcast } from '../instance/instanceUpdater';
import { setContainerBroadcast } from '../docker/containerManager';
import { reconcileNow } from '../docker/stateReconciler';
import { handleTerminalMessage, closeTerminal } from './terminal';
import { jsonBodies } from './fsWriteBody';
import { errorTrace, failureAnswer, RequestBodyError } from './requestErrors';
import { keepLocalSocket, socketOwner, type KeepDeps } from './localSocket';
import { managerSocketPath } from '../config/socketPath';

const PORT = parseInt(process.env.PORT || '8080', 10);

export type Servers = { hookApp: Express; socketApp: Express; hooks: http.Server; local: http.Server; wss: WebSocketServer };

function createSocketApp(wss: WebSocketServer): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(jsonBodies());

  app.use('/api/sources', createSourceRoutes(wss));
  app.use('/api/bots', createBotRoutes(wss));
  app.use('/api/bots', createBotSettingsRoutes());
  app.use('/api', createValidationRoutes());
  app.use('/api/vault', createVaultRoutes());
  app.use('/api/system', createSystemRoutes());
  app.use('/api/config', createConfigRoutes());
  app.use('/api/discord', createDiscordRoutes());
  app.use('/api/manager', createManagerRoutes(wss));

  app.get('/api/health', (req: Request, res: Response) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  app.use((req: Request, res: Response) => {
    res.status(404).json({ success: false, error: 'Not found' });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof RequestBodyError) {
      console.error(`[Server] ${req.method} ${req.path} refused: the request body could not be taken (${err.type}, status ${err.status})`);
      res.status(err.status).json({ success: false, error: err.message });
      return;
    }
    console.error(`[Server] ${req.method} ${req.path} failed (status 500): ${errorTrace(err)}`);
    res.status(500).json({ success: false, error: failureAnswer(err) });
  });

  return app;
}

export function createServers(): Servers {
  const wss = new WebSocketServer({ noServer: true });
  const hookApp = createHookApp(wss);
  const socketApp = createSocketApp(wss);
  const hooks = http.createServer(hookApp);
  const local = http.createServer(socketApp);

  hooks.on('upgrade', (_req: http.IncomingMessage, socket: Duplex) => socket.destroy());
  local.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((req.url || '').split('?')[0] !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  setSourceBroadcast((type, data) => broadcastToClients(wss, type, data));
  setInstanceBroadcast((type, data) => broadcastToClients(wss, type, data));
  setContainerBroadcast((type, data) => broadcastToClients(wss, type, data));

  wss.on('connection', (ws: WebSocket) => {
    const wasEmpty = wss.clients.size === 1;
    console.log(`[WebSocket] Client connected (${wss.clients.size} total)`);
    if (wasEmpty) reconcileNow();

    ws.on('message', (raw) => {
      // Terminal control messages are multiplexed on this socket; broadcasts are
      // server -> client only, so any other inbound message is ignored.
      try { handleTerminalMessage(ws, raw.toString()); } catch (err) { console.error('[WebSocket] terminal message error:', err); }
    });

    ws.on('close', () => {
      closeTerminal(ws);
      console.log(`[WebSocket] Client disconnected (${wss.clients.size} remaining)`);
    });

    ws.on('error', (error) => {
      console.error('[WebSocket] Error:', error);
    });
  });

  return { hookApp, socketApp, hooks, local, wss };
}

/** Opens the local socket at MANAGER_SOCKET, else the default path, and keeps trying while it cannot. */
export async function startLocalSocket(local: http.Server, env: NodeJS.ProcessEnv = process.env, deps: KeepDeps = {}): Promise<boolean> {
  const socketPath = managerSocketPath(env);
  const rawOwner = env.MANAGER_SOCKET_OWNER || '';
  const owner = socketOwner(rawOwner);
  if (rawOwner && !owner) {
    (deps.log || ((line: string) => console.log(line)))(`[Server] The local socket ${socketPath} was not opened: MANAGER_SOCKET_OWNER is not <uid>:<gid>`);
    return false;
  }
  return keepLocalSocket(local, socketPath, owner, deps).first;
}

export function startServer(deps: KeepDeps = {}): { wss: WebSocketServer; hooks: http.Server; local: http.Server } {
  const { hooks, local, wss } = createServers();

  hooks.listen(PORT, () => {
    console.log(`[Server] The bots' hooks answer on port ${PORT}`);
  });
  startLocalSocket(local, process.env, deps).catch((err) => {
    console.log(`[Server] The local socket was not opened: ${err instanceof Error ? err.message : String(err)}`);
  });

  return { wss, hooks, local };
}

/**
 * Broadcast message to all connected WebSocket clients
 */
export function broadcastToClients(wss: WebSocketServer, type: string, data: unknown): void {
  const message = JSON.stringify({ type, data, timestamp: new Date().toISOString() });

  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}
