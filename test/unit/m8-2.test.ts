import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';

// M8 lane 2: the network port answers only the bots' six hooks, each with the bot's own token; the local socket
// carries the rest. Rows 1 to 7, 10, 11, 13 and 14 of the sheet's section 5.

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm8-2-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  nodeFs.writeFileSync(nodePath.join(dir, 'instances.json'), JSON.stringify({ instances: {
    a: { id: 'a', displayName: 'a', sanitizedName: 'bot-a', status: 'stopped', sourceType: 'docker-image', updateToken: 'tok-a' },
    g: { id: 'g', displayName: 'g', sanitizedName: 'bot-g', status: 'stopped', sourceType: 'git', sourceId: 's1', updateToken: 'tok-g' },
    n: { id: 'n', displayName: 'n', sanitizedName: 'bot-n', status: 'stopped', sourceType: 'docker-image' },
  } }, null, 2));
  return { dir, shutting: false, rebuilds: [] as string[] };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const exec = (_cmd: string, opts: any, cb?: any) => { (typeof opts === 'function' ? opts : cb)(null, { stdout: '', stderr: '' }); };
  const execFile = (_c: string, _a: string[], opts: any, cb?: any) => { (typeof opts === 'function' ? opts : cb)(null, '', ''); };
  return { ...real, exec, execFile, default: { ...real, exec, execFile } };
});

vi.mock('../../src/docker/containerManager', async (orig) => ({
  ...(await orig<any>()),
  isShuttingDown: () => h.shutting,
  pullAndRebuild: async (id: string, opts?: { onAdmitted?: (updateId: string) => void }) => { h.rebuilds.push(id); opts?.onAdmitted?.('u1'); return { success: true }; },
}));

import crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import WebSocket from 'ws';
import { createServers } from '../../src/webui/server';
import { getBot } from '../../src/docker/containerManager';
import { resolveTarget, UsageError } from '../../src/cli/client';
import { shellWay } from '../../src/cli/tui/run';
import { EXIT_USAGE } from '../../src/cli/output';

const WIN = process.platform === 'win32';
const UPDATES_BODY = { success: true, checked: false, hasUpdates: false, message: 'This bot runs a ready image and is not built from a source, so there is nothing to check for updates.' };
const NOT_FOUND = { success: false, error: 'Not found' };
const INVALID = { success: false, error: 'Invalid token' };
const REQUIRED = { success: false, error: 'X-Bot-Token header required' };

type Reply = { status: number; body: any; type: string };
type Where = { port: number } | { socketPath: string };

function call(where: Where, method: string, url: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const to = 'port' in where ? { host: '127.0.0.1', port: where.port } : { socketPath: where.socketPath };
    const req = http.request({ ...to, method, path: url, agent: false, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let body: any;
        try { body = JSON.parse(text); } catch { body = text; }
        resolve({ status: res.statusCode || 0, body, type: String(res.headers['content-type'] || '') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function wsOutcome(url: string, opts: Record<string, unknown> = {}): Promise<'open' | 'refused' | 'no answer'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, opts);
    const timer = setTimeout(() => { resolve('no answer'); ws.terminate(); }, 1500);
    const settle = (v: 'open' | 'refused') => { clearTimeout(timer); resolve(v); };
    ws.on('open', () => { ws.close(); settle('open'); });
    ws.on('error', () => settle('refused'));
    ws.on('close', () => settle('refused'));
  });
}

const closeServer = (s: http.Server) => new Promise<void>((r) => { if (!s.listening) return r(); s.close(() => r()); s.closeAllConnections?.(); });

let servers: ReturnType<typeof createServers>;
let port = 0;
const sock = WIN ? `\\\\.\\pipe\\m8-2-${process.pid}` : path.join(h.dir, 'manager.sock');
const hook = (): Where => ({ port });
const local = (): Where => ({ socketPath: sock });

beforeAll(async () => {
  servers = createServers();
  await new Promise<void>((r) => servers.hooks.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => servers.local.listen(sock, () => r()));
  port = (servers.hooks.address() as net.AddressInfo).port;
});

afterAll(async () => {
  servers.wss.clients.forEach((c: any) => c.terminate());
  await closeServer(servers.hooks);
  await closeServer(servers.local);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('M8 lane 2: the hook port', () => {
  it('1. the API, GET / and /index.html, and a write answer 404 JSON on the hook port', async () => {
    for (const [method, url] of [['GET', '/api/bots'], ['GET', '/'], ['GET', '/index.html'], ['PUT', '/api/bots/x/env']]) {
      const r = await call(hook(), method, url);
      expect([method, url, r.status, r.body]).toEqual([method, url, 404, NOT_FOUND]);
      expect(r.type).toContain('application/json');
    }
  });

  it('2. a request from 127.0.0.1 gets no pass: GET /api/bots is 404, also with a token', async () => {
    expect((await call(hook(), 'GET', '/api/bots')).status).toBe(404);
    expect((await call(hook(), 'GET', '/api/bots', { 'x-bot-token': 'tok-a', 'x-dbm-gateway': 'x' })).status).toBe(404);
    expect((await call(hook(), 'GET', '/api/health')).status).toBe(404);
  });

  it('3. an upgrade to /ws on the hook port is refused; on the socket it opens', async () => {
    expect(await wsOutcome(`ws://127.0.0.1:${port}/ws`)).toBe('refused');
    expect(await wsOutcome('ws://localhost/ws', { createConnection: () => net.connect(sock) })).toBe('open');
  });

  it('4. updates: no token 401, wrong 403, other length 403, unknown bot 403, a bot with no token 403, the right token 200', async () => {
    const url = '/api/bots/a/updates';
    expect(await call(hook(), 'GET', url)).toMatchObject({ status: 401, body: REQUIRED });
    expect(await call(hook(), 'GET', url, { 'x-bot-token': '' })).toMatchObject({ status: 401, body: REQUIRED });
    expect(await call(hook(), 'GET', url, { 'x-bot-token': 'tok-b' })).toMatchObject({ status: 403, body: INVALID });
    expect(await call(hook(), 'GET', url, { 'x-bot-token': 'tok-a-and-more-characters' })).toMatchObject({ status: 403, body: INVALID });
    expect(await call(hook(), 'GET', '/api/bots/zz/updates', { 'x-bot-token': 'tok-a' })).toMatchObject({ status: 403, body: INVALID });
    expect(await call(hook(), 'GET', '/api/bots/n/updates', { 'x-bot-token': 'undefined' })).toMatchObject({ status: 403, body: INVALID });
    expect(await call(hook(), 'GET', url, { 'x-bot-token': 'tok-a' })).toMatchObject({ status: 200, body: UPDATES_BODY });
  });

  it('5. webui-ready and request-update take the same token rule; during shutdown request-update is 503 and webui-ready 200', async () => {
    for (const hookPath of ['webui-ready', 'request-update']) {
      const url = `/api/bots/a/${hookPath}`;
      expect(await call(hook(), 'POST', url)).toMatchObject({ status: 401, body: REQUIRED });
      expect(await call(hook(), 'POST', url, { 'x-bot-token': 'tok-b' })).toMatchObject({ status: 403, body: INVALID });
      expect(await call(hook(), 'POST', url, { 'x-bot-token': 'x' })).toMatchObject({ status: 403, body: INVALID });
      expect(await call(hook(), 'POST', `/api/bots/zz/${hookPath}`, { 'x-bot-token': 'tok-a' })).toMatchObject({ status: 403, body: INVALID });
    }
    expect(await call(hook(), 'POST', '/api/bots/g/request-update', { 'x-bot-token': 'tok-g' })).toMatchObject({ status: 200, body: { success: true, message: 'Update started', updateId: 'u1' } });
    await vi.waitFor(() => { if (h.rebuilds.length === 0) throw new Error('no rebuild'); }, { timeout: TEST_WAIT_MS, interval: 20 });
    expect(h.rebuilds).toEqual(['g']);

    h.shutting = true;
    try {
      const refused = await call(hook(), 'POST', '/api/bots/g/request-update', { 'x-bot-token': 'tok-g' });
      const ready = await call(hook(), 'POST', '/api/bots/a/webui-ready', { 'x-bot-token': 'tok-a' });
      const updates = await call(hook(), 'GET', '/api/bots/a/updates', { 'x-bot-token': 'tok-a' });
      expect(refused.status).toBe(503);
      expect(refused.body.success).toBe(false);
      expect(ready).toMatchObject({ status: 200, body: { success: true } });
      expect(getBot('a')?.webUiReady).toBe(true);
      expect(updates).toMatchObject({ status: 200, body: UPDATES_BODY });
    } finally {
      h.shutting = false;
    }
    expect(h.rebuilds).toEqual(['g']);
  });

  it('6. each hook compares the token with crypto.timingSafeEqual', async () => {
    const spy = vi.spyOn(crypto, 'timingSafeEqual');
    try {
      const seen: number[] = [];
      for (const [method, url] of [['GET', '/api/bots/a/updates'], ['POST', '/api/bots/a/webui-ready'], ['POST', '/api/bots/a/request-update'], ['GET', '/api/bots/a/update-status'], ['POST', '/api/bots/a/status'], ['POST', '/api/bots/a/schema-backup']]) {
        const before = spy.mock.calls.length;
        await call(hook(), method, url, { 'x-bot-token': 'wrong' });
        seen.push(spy.mock.calls.length - before);
      }
      expect(seen).toEqual([1, 1, 1, 1, 1, 1]);
    } finally {
      spy.mockRestore();
    }
  });

  it("7. the hook app's routes are exactly the six hooks; the socket app has no bot-only hook", () => {
    const hookRoutes = (servers.hookApp as any)._router.stack
      .filter((l: any) => l.route)
      .map((l: any) => `${Object.keys(l.route.methods).join(',').toUpperCase()} ${l.route.path}`);
    expect(hookRoutes.sort()).toEqual([
      'GET /api/bots/:id/update-status',
      'GET /api/bots/:id/updates',
      'POST /api/bots/:id/request-update',
      'POST /api/bots/:id/schema-backup',
      'POST /api/bots/:id/status',
      'POST /api/bots/:id/webui-ready',
    ]);
    const socketPaths = socketRoutes().map((r) => r.path);
    expect(socketPaths.length).toBeGreaterThan(50);
    expect(socketPaths.filter((p) => /webui-ready|request-update|update-status|schema-backup|bots\/:id\/status$/.test(p))).toEqual([]);
    expect(socketPaths).toContain('/api/bots/:id/updates');
  });

  it('14. the dump download and upload answer 404 on the socket', async () => {
    expect(await call(local(), 'GET', '/api/bots/a/fleet-backups/x.dump/download')).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(await call(local(), 'POST', '/api/bots/a/fleet-backups/upload')).toMatchObject({ status: 404, body: NOT_FOUND });
    expect((await call(local(), 'GET', '/api/bots')).status).toBe(200);
    expect(await call(local(), 'GET', '/api/bots/a/updates')).toMatchObject({ status: 200, body: UPDATES_BODY });
  });
});

type Route = { method: string; path: string };

function mountOf(layer: any): string {
  const src: string = layer.regexp?.source ?? '';
  if (layer.regexp?.fast_slash || src === '^\\/?(?=\\/|$)') return '';
  return src.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\\\//g, '/');
}

function socketRoutes(): Route[] {
  const out: Route[] = [];
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: prefix + layer.route.path });
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack, prefix + mountOf(layer));
      }
    }
  };
  walk((servers.socketApp as any)._router.stack, '');
  return out;
}

const CLI = path.resolve(__dirname, '../../src/cli');

function cliSources(): string {
  const tui = path.join(CLI, 'tui');
  return [path.join(CLI, 'commands.ts'), ...fs.readdirSync(tui).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(tui, f))]
    .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
}

// The commands' Bot settings base, `${settingsPath(c)}` or `${base}` beside it (commands.ts settingsPath).
const SETTINGS_BASE = '/api/bots/*/settings';

/**
 * Each '/api/...' string or template literal in the CLI, with every ${...} as '*', cut at its query and split into
 * segments. A template that starts with the commands' settings base gets that base.
 */
function callerPaths(text: string): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < text.length; i++) {
    const q = text[i];
    if (q !== "'" && q !== '"' && q !== '`') continue;
    const rest = text.slice(i + 1, i + 40);
    if (!rest.startsWith('/api/') && !(q === '`' && /^\$\{(settingsPath\(|base\})/.test(rest))) continue;
    let s = '';
    let j = i + 1;
    while (j < text.length && text[j] !== q) {
      if (q === '`' && text[j] === '$' && text[j + 1] === '{') {
        let depth = 1;
        let k = j + 2;
        while (k < text.length && depth > 0) {
          if (text[k] === '{') depth += 1;
          else if (text[k] === '}') depth -= 1;
          k += 1;
        }
        const expr = text.slice(j + 2, k - 1);
        s += s === '' && /^(settingsPath\(|base$)/.test(expr) ? SETTINGS_BASE : '*';
        j = k;
        continue;
      }
      s += text[j];
      j += 1;
    }
    out.push(s.split('?')[0].replace(/\/$/, '').split('/').map((seg) => (seg.length > 1 ? seg.replace(/\*$/, '') : seg)));
    i = j;
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A path tail (params as any segment) written as its own string, as the settings calls pass it. */
function tailWritten(tail: string[], text: string): boolean {
  const body = tail.map((seg) => (seg.startsWith(':') ? '[^\'"`/]+' : escape(seg))).join('/');
  return new RegExp(`['"\`]${body}['"\`?]`).test(text);
}

function matches(want: string[], got: string[], text: string): boolean {
  if (got.length === 0) return want.length === 0;
  if (want.length === 0) return false;
  const [g, ...gRest] = got;
  const [w, ...wRest] = want;
  if (g === '*') {
    if (gRest.length === 0) return (want.length === 1 && w.startsWith(':')) || tailWritten(want, text);
    if (w.startsWith(':') || tailWritten([w], text)) return matches(wRest, gRest, text);
    return false;
  }
  if (g === w || (w.startsWith(':') && g.length > 0)) return matches(wRest, gRest, text);
  return false;
}

function called(route: Route, callers: string[][], text: string): boolean {
  const want = route.path.replace(/\/$/, '').split('/');
  return callers.some((got) => matches(want, got, text));
}

// Routes with no caller in src/cli, each with its reason.
const UNCALLED: Record<string, string> = {
  'GET /api/health': 'the readiness read of the live tools (nx2 manager.sh)',
  'GET /api/manager/lanes': 'the lane probe of setup.sh, update.sh and update.ps1, through dbm api',
  'GET /api/manager/terminal-options': 'read by the Options of the one screen, which is not in the program yet',
  'PUT /api/manager/terminal-options': 'written by the Options of the one screen, which is not in the program yet',
  'PUT /api/bots/:id/dev-site-choice': 'set from the dev site part of the one screen, which is not in the program yet',
};

describe('M8 lane 2: who calls the socket', () => {
  it('13. every route on the socket app is called from src/cli, except the listed ones', () => {
    const text = cliSources();
    const callers = callerPaths(text);
    const missing = socketRoutes()
      .filter((r) => !called(r, callers, text))
      .map((r) => `${r.method} ${r.path}`)
      .filter((key) => !(key in UNCALLED));
    expect(missing).toEqual([]);
  });
});

describe('M8 lane 2: dbm reaches only the socket', () => {
  it('10. resolveTarget with no environment names the default socket; --port and --url are usage errors', async () => {
    expect(resolveTarget({}, {})).toEqual({ socketPath: '/run/dbm/manager.sock' });
    expect(resolveTarget({}, { MANAGER_SOCKET: '/tmp/x.sock', PORT: '8080' })).toEqual({ socketPath: '/tmp/x.sock' });
    expect(() => resolveTarget({ port: '8080' }, {})).toThrow(UsageError);
    expect(() => resolveTarget({ url: 'http://127.0.0.1:8080' }, {})).toThrow(UsageError);

    const exits: number[] = [];
    const errors: string[] = [];
    const argv = process.argv;
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { exits.push(code ?? 0); }) as never);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { errors.push(String(s)); return true; }) as never);
    try {
      process.argv = ['node', 'dbm', '--port', '8080', 'bots', 'list'];
      vi.resetModules();
      await import('../../src/cli/dbm');
      await vi.waitFor(() => { if (exits.length === 0) throw new Error('no exit'); }, { timeout: TEST_WAIT_MS, interval: 20 });
    } finally {
      process.argv = argv;
      exit.mockRestore();
      write.mockRestore();
    }
    expect(exits[0]).toBe(EXIT_USAGE);
    expect(errors[0]).toContain('--port is not an option');
  });

  it('11. shellWay is docker exec where the Docker socket exists and the console route where it does not', () => {
    const env = { DOCKER_HOST: 'unix:///var/run/docker.sock' };
    const asked: string[] = [];
    expect(shellWay({ env, exists: (p) => { asked.push(p); return true; } })).toBe('docker');
    expect(shellWay({ env, exists: () => false })).toBe('route');
    expect(shellWay({ env: {}, exists: (p) => p === '/var/run/docker.sock' || p === '//./pipe/docker_engine' })).toBe('docker');
    expect(shellWay({ env: { DOCKER_HOST: 'tcp://10.0.0.1:2375' }, exists: () => true })).toBe('route');
    expect(asked).toEqual(['/var/run/docker.sock']);
  });
});
