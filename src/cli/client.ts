/**
 * HTTP/SSE/WS client for the dbm CLI, over the manager's local socket only. Nothing here reaches across a network.
 */

import http from 'http';
import net from 'net';
import { WebSocket } from 'ws';
import { managerSocketPath } from '../config/socketPath';

export const WS_HANDSHAKE_MS = 45000;

export type Target = { socketPath: string };

export interface CliResponse {
  status: number;
  ok: boolean;
  body: unknown;
}

export class UsageError extends Error {}

/** A connection to the socket that failed or broke, with the line dbm prints for it. */
export class SocketError extends Error {}

/** The manager's local socket: MANAGER_SOCKET, else the default path. --port and --url are refused. */
export function resolveTarget(flags: Record<string, string | boolean> = {}, env: NodeJS.ProcessEnv = process.env): Target {
  for (const gone of ['port', 'url']) {
    if (gone in flags) {
      throw new UsageError(`--${gone} is not an option: dbm reaches the manager only over its local socket; set MANAGER_SOCKET to name another path`);
    }
  }
  return { socketPath: managerSocketPath(env) };
}

export class Client {
  constructor(private target: Target) {}

  private where(): Target {
    return { socketPath: this.target.socketPath };
  }

  private unanswered(err: Error): SocketError {
    return new SocketError(`The manager's local socket ${this.target.socketPath} did not answer (${err.message}). Run dbm inside the manager's container (dbm.sh, dbm.ps1) or set MANAGER_SOCKET.`);
  }

  request(
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<CliResponse> {
    return new Promise((resolve, reject) => {
      const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const req = http.request(
        {
          ...this.where(),
          method,
          path,
          headers: {
            Accept: 'application/json',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...opts.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = text;
            if (text) {
              try {
                body = JSON.parse(text);
              } catch {
                /* keep raw text */
              }
            }
            const status = res.statusCode || 0;
            resolve({ status, ok: status >= 200 && status < 300, body });
          });
          res.on('close', () => { if (!res.complete) reject(new SocketError("The connection to the manager closed before its whole answer came, so what it did can't be confirmed.")); });
        },
      );
      req.on('error', (err) => reject(this.unanswered(err)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  /** Stream a Server-Sent Events endpoint, invoking onFrame per parsed `data:` block. */
  sse(
    path: string,
    onFrame: (frame: { event: string; data: unknown }) => void,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<'end' | 'timeout'> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { ...this.where(), method: 'GET', path, headers: { Accept: 'text/event-stream' }, signal: opts.signal },
        (res) => {
          if ((res.statusCode || 0) >= 400) {
            reject(new Error(`SSE ${path} returned ${res.statusCode}`));
            res.resume();
            return;
          }
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buf += chunk;
            let sep: number;
            while ((sep = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, sep);
              buf = buf.slice(sep + 2);
              let event = 'message';
              const dataLines: string[] = [];
              for (const line of block.split('\n')) {
                if (line.startsWith('event:')) event = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length === 0) continue;
              const raw = dataLines.join('\n');
              let data: unknown = raw;
              try {
                data = JSON.parse(raw);
              } catch {
                /* keep raw */
              }
              onFrame({ event, data });
            }
          });
          res.on('end', () => resolve('end'));
          res.on('close', () => resolve('end'));
        },
      );
      req.on('error', (err) => reject(err.name === 'AbortError' ? err : this.unanswered(err)));
      if (opts.timeoutMs) {
        req.setTimeout(opts.timeoutMs, () => {
          resolve('timeout');
          req.destroy();
        });
      }
      req.end();
    });
  }

  /**
   * Open the /ws broadcast channel; onMessage fires per decoded frame. onClose fires
   * once when the channel fails or closes without the caller closing it. Returns a closer and
   * send, which answers false when the channel is not open. A manager that accepts the connection and does not
   * answer the handshake within handshakeMs counts as a failed channel.
   */
  openWs(
    onMessage: (msg: { type: string; data: unknown }) => void,
    onOpen?: () => void,
    onClose?: (reason: string) => void,
    handshakeMs: number = WS_HANDSHAKE_MS,
  ): { close: () => void; send: (msg: unknown) => boolean } {
    const socketPath = this.target.socketPath;
    // ws drops a socketPath option, and its ws+unix: URL splits the path at a colon. ws leaves the handshake timer
    // to whoever makes the socket, so the socket made here takes the timeout ws hands over.
    const ws = new WebSocket('ws://localhost/ws', {
      handshakeTimeout: handshakeMs,
      createConnection: (o: { timeout?: number }) => net.connect({ path: socketPath, timeout: o.timeout }),
    });
    let closing = false;
    const lost = (reason: string) => {
      if (closing) return;
      closing = true;
      onClose?.(reason);
    };
    ws.on('open', () => onOpen?.());
    ws.on('error', (err) => lost(err.message));
    ws.on('close', (code) => lost(`closed (code ${code})`));
    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString());
        if (parsed && typeof parsed.type === 'string') onMessage(parsed);
      } catch {
        /* ignore non-JSON frames */
      }
    });
    return {
      close: () => {
        closing = true;
        ws.close();
      },
      send: (msg) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(JSON.stringify(msg));
        return true;
      },
    };
  }
}
