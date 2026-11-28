import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// M8 lane 2 rows 8 and 9 [linux]: the local socket as a Unix socket file. Computer 1 runs them on Linux.

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm8-2l-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  nodeFs.writeFileSync(nodePath.join(dir, 'instances.json'), JSON.stringify({ instances: {} }, null, 2));
  return { dir };
});

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { startLocalSocket } from '../../src/webui/server';
import { MANAGER_SOCKET_DEFAULT } from '../../src/config/socketPath';

const LINUX = process.platform === 'linux';
const savedDefault = MANAGER_SOCKET_DEFAULT.path;
const servers: http.Server[] = [];

const closeServer = (s: http.Server) => new Promise<void>((r) => { if (!s.listening) return r(); s.close(() => r()); s.closeAllConnections?.(); });

function answer(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/', agent: false }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve(t)); });
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  vi.useRealTimers();
  MANAGER_SOCKET_DEFAULT.path = savedDefault;
  for (const s of servers.splice(0)) await closeServer(s);
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('M8 lane 2: the local socket on Linux', () => {
  it.skipIf(!LINUX)('8. with MANAGER_SOCKET unset the socket opens at the default path, mode 0600', async () => {
    const p = path.join(h.dir, 'default', 'manager.sock');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    MANAGER_SOCKET_DEFAULT.path = p;
    const lines: string[] = [];
    const server = http.createServer((_q, res) => res.end('socket'));
    servers.push(server);
    const ok = await startLocalSocket(server, {}, { log: (l) => lines.push(l) });
    expect(ok).toBe(true);
    expect(fs.lstatSync(p).isSocket()).toBe(true);
    expect(fs.lstatSync(p).mode & 0o777).toBe(0o600);
    expect(await answer(p)).toBe('socket');
    expect(lines).toEqual([`[Server] The local socket ${p} is open for this process's own user`]);
  });

  it.skipIf(!LINUX)('9. a socket that cannot open is tried again every 30 s and opens once it can; one failure line, one open line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const folder = path.join(h.dir, 'later');
    const p = path.join(folder, 'manager.sock');
    const lines: string[] = [];
    const server = http.createServer((_q, res) => res.end('later'));
    servers.push(server);
    const ok = await startLocalSocket(server, { MANAGER_SOCKET: p }, { log: (l) => lines.push(l) });
    expect(ok).toBe(false);
    expect(server.listening).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith(`[Server] The local socket was not opened: listening at ${p} failed (`)).toBe(true);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(server.listening).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise((r) => setImmediate(r));
    expect(server.listening).toBe(false);
    expect(lines).toHaveLength(1);

    fs.mkdirSync(folder);
    await vi.advanceTimersByTimeAsync(30_000);
    for (let i = 0; i < 50 && !server.listening; i++) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 50 && lines.length < 2; i++) await new Promise((r) => setImmediate(r));
    expect(server.listening).toBe(true);
    expect(await answer(p)).toBe('later');
    expect(lines).toEqual([lines[0], `[Server] The local socket ${p} is open for this process's own user`]);
  });
});
