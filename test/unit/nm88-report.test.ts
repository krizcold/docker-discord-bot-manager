import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm88-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  const rec = (id: string, over = {}) => ({ id, displayName: id, sanitizedName: `bot-${id}`, titleName: id, status: 'stopped', sourceType: 'docker-image', envVars: {}, updateToken: `tok-${id}`, ...over });
  nodeFs.writeFileSync(nodePath.join(dir, 'instances.json'), JSON.stringify({ instances: {
    a: rec('a'), b: rec('b'), gone: rec('gone'), late: rec('late'), up: rec('up', { imageRef: 'x/y:1' }), down: rec('down', { imageRef: 'x/y:1' }),
    re: rec('re', { imageRef: 'x/y:1', status: 'running' }), n: rec('n', { updateToken: undefined }),
  } }, null, 2));
  return { dir, upFails: false, onUp: () => {} };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const fail = (stderr: string): Error => Object.assign(new Error(stderr), { stderr });
  const answer = (args: string[]): string => {
    const line = args.join(' ');
    if (line.startsWith('image inspect')) throw fail('Error: No such image: x');
    if (line.startsWith('volume ')) throw fail('Error: No such volume: x');
    return '';
  };
  const execFileSync = (_f: string, args: string[]) => answer(args);
  const execFile = (_f: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    try { done(null, { stdout: answer(args), stderr: '' }); } catch (e) { done(e); }
  };
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (cmd.startsWith('docker inspect')) done(new Error('Error: No such object'));
    else if (cmd.startsWith('docker rm')) done(new Error('Error: No such container'));
    else done(null, { stdout: '', stderr: '' });
  };
  const mod = { ...real, exec, execFile, execFileSync, execSync: () => '' };
  return { ...mod, default: mod };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  composeUp: async () => { h.onUp(); if (h.upFails) throw new Error('the image does not run here'); },
  pullImage: async () => { throw new Error('no such image'); },
  verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
}));

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { createServers } from '../../src/webui/server';
import * as containerManager from '../../src/docker/containerManager';
import { current, recordReport, waitForReport } from '../../src/instance/botReport';

const NOT_FOUND = { success: false, error: 'Not found' };
const INVALID = { success: false, error: 'Invalid token' };
const REQUIRED = { success: false, error: 'X-Bot-Token header required' };
const MIN = 60_000;

type Reply = { status: number; body: any };
type Where = { port: number } | { socketPath: string };

function call(where: Where, method: string, url: string, body?: string, token?: string, chunked = false): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const to = 'port' in where ? { host: '127.0.0.1', port: where.port } : { socketPath: where.socketPath };
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(token === undefined ? {} : { 'x-bot-token': token }) };
    if (body !== undefined && !chunked) headers['content-length'] = String(Buffer.byteLength(body));
    const req = http.request({ ...to, method, path: url, agent: false, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let parsed: any;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.on('error', reject);
    if (chunked && body) req.write(body);
    req.end(chunked ? undefined : body);
  });
}

const closeServer = (s: http.Server) => new Promise<void>((r) => { if (!s.listening) return r(); s.close(() => r()); s.closeAllConnections?.(); });

let servers: ReturnType<typeof createServers>;
let hook: Where;
const sock = process.platform === 'win32' ? `\\\\.\\pipe\\nm88-${process.pid}` : path.join(h.dir, 'manager.sock');
const local: Where = { socketPath: sock };

beforeAll(async () => {
  servers = createServers();
  await new Promise<void>((r) => servers.hooks.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => servers.local.listen(sock, () => r()));
  hook = { port: (servers.hooks.address() as net.AddressInfo).port };
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

afterAll(async () => {
  await closeServer(servers.hooks);
  await closeServer(servers.local);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const send = (body: string, token?: string, chunked = false, id = 'a') => call(hook, 'POST', `/api/bots/${id}/status`, body, token, chunked);
const json = (v: unknown) => JSON.stringify(v);

const WRONG: Array<[string, string]> = [
  ['a wrong state', json({ state: 'ready' })],
  ['no state', json({ detail: 'x' })],
  ['an inherited name as the state', json({ state: 'constructor' })],
  ['a detail of 501 characters', json({ state: 'online', detail: 'x'.repeat(501) })],
  ['a detail that is not text', json({ state: 'online', detail: { a: 1 } })],
  ['broken JSON', '{"state":'],
  ['a list', '["online"]'],
  ['an empty body', ''],
  ['a body over 4 KB', json({ state: 'online', pad: 'x'.repeat(5000) })],
];

describe('NM88: the status hook', () => {
  it('1. takes the token rule of the other hooks, also for a body it would refuse', async () => {
    for (const body of [json({ state: 'online' }), ...WRONG.map(([, b]) => b)]) {
      expect(await send(body)).toEqual({ status: 401, body: REQUIRED });
      expect(await send(body, '')).toEqual({ status: 401, body: REQUIRED });
      expect(await send(body, 'tok-b')).toEqual({ status: 403, body: INVALID });
      expect(await send(body, 'tok-a', false, 'zz')).toEqual({ status: 403, body: INVALID });
      expect(await send(body, 'undefined', false, 'n')).toEqual({ status: 403, body: INVALID });
    }
    expect(current('a')).toBeNull();
    expect(await call(hook, 'GET', '/api/bots/a/status', undefined, 'tok-a')).toEqual({ status: 404, body: NOT_FOUND });
    expect((await call(local, 'POST', '/api/bots/a/status', json({ state: 'online' }), 'tok-a')).status).toBe(404);
  });

  it('1. answers 400 for a wrong body and keeps nothing of it', async () => {
    for (const [what, body] of WRONG) {
      for (const chunked of [false, true]) {
        const r = await send(body, 'tok-a', chunked);
        expect([what, chunked, r.status, r.body.success, typeof r.body.error]).toEqual([what, chunked, 400, false, 'string']);
      }
    }
    expect(current('a')).toBeNull();
  });

  it('1. stores each state, with a detail of 500 characters, for that bot only', async () => {
    for (const state of ['starting', 'online', 'waiting', 'held']) {
      const detail = '\u00e9'.repeat(500);
      const before = Date.now();
      expect(await send(json({ state, detail }), 'tok-a')).toEqual({ status: 200, body: { success: true } });
      expect(current('a')).toMatchObject({ state, detail });
      expect(current('a')!.at).toBeGreaterThanOrEqual(before);
    }
    expect(await send(json({ state: 'online' }), 'tok-a')).toEqual({ status: 200, body: { success: true } });
    expect(current('a')).not.toHaveProperty('detail');
    expect(current('b')).toBeNull();
  });

  it('1. the other hooks still read no body', async () => {
    for (const body of ['{"state":', 'x'.repeat(200_000)]) {
      expect(await call(hook, 'POST', '/api/bots/b/webui-ready', body, 'tok-b')).toEqual({ status: 200, body: { success: true } });
      expect((await call(hook, 'GET', '/api/bots/b/updates', body, 'tok-b')).status).toBe(200);
    }
  });

  it('the list and the answer for one bot carry the report, without the secrets of the record', async () => {
    await send(json({ state: 'held', detail: 'refused tok-a today' }), 'tok-a');
    const report = { state: 'held', at: current('a')!.at };
    const bots = (await call(local, 'GET', '/api/bots')).body.bots as any[];
    const listed = bots.find((b) => b.id === 'a').report;
    expect(listed).toMatchObject(report);
    expect(listed.detail).toMatch(/^refused .+ today$/);
    expect(listed.detail).not.toContain('tok-a');
    expect((await call(local, 'GET', '/api/bots/a')).body.bot.report).toEqual(listed);
    expect(bots.find((b) => b.id === 'n')).not.toHaveProperty('report');
    expect((await call(local, 'GET', '/api/bots/n')).body.bot).not.toHaveProperty('report');
  });
});

describe('NM88: what the manager keeps', () => {
  it("2. a report older than 3 minutes reads as can't confirm with its time", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    recordReport('t', 'online', 'x');
    vi.setSystemTime(1_000_000 + 3 * MIN);
    expect(current('t')).toEqual({ state: 'online', detail: 'x', at: 1_000_000 });
    vi.setSystemTime(1_000_001 + 3 * MIN);
    expect(current('t')).toEqual({ state: null, at: 1_000_000 });
    recordReport('t', 'starting');
    expect(current('t')).toEqual({ state: 'starting', at: 1_000_001 + 3 * MIN });
  });

  it('2. a report writes no file', async () => {
    const files = () => (fs.readdirSync(h.dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(h.dir, f)).isFile()).sort()
      .map((f) => [f, fs.statSync(path.join(h.dir, f)).mtimeMs, fs.readFileSync(path.join(h.dir, f), 'utf8')]);
    const before = files();
    for (const state of ['starting', 'online', 'held']) expect((await send(json({ state, detail: 'kept nowhere' }), 'tok-a')).status).toBe(200);
    expect(files()).toEqual(before);
    expect(before.length).toBeGreaterThan(0);
  });

  it("2. a deleted bot's report is dropped, and one that arrives across the delete is refused", async () => {
    await send(json({ state: 'online' }), 'tok-gone', false, 'gone');
    expect(current('gone')).not.toBeNull();
    await expect(containerManager.deleteBot('gone', false, false)).resolves.toBe(true);
    expect(current('gone')).toBeNull();

    const reply = new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: (hook as { port: number }).port, method: 'POST', path: '/api/bots/late/status', agent: false, headers: { 'x-bot-token': 'tok-late' } }, (res) => { res.resume(); resolve(res.statusCode || 0); });
      req.on('error', reject);
      req.write('{"state":');
      servers.hooks.once('request', () => setTimeout(() => {
        containerManager.deleteBot('late', false, false).then(() => req.end('"online"}'), reject);
      }, 20));
    });
    expect(await reply).toBe(403);
    expect(current('late')).toBeNull();
  });

  it("2. a report from before a start is dropped, whether the start works or fails, and the next one is kept", async () => {
    const compose = 'services:\n  app:\n    image: x/y:1\n';
    for (const [id, fails] of [['up', false], ['down', true]] as const) {
      const dir = path.join(h.dir, 'bots', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'docker-compose.yml'), compose);
      h.upFails = fails;
      for (const state of ['held', 'online'] as const) {
        containerManager.updateBot(id, { status: 'stopped' } as never);
        recordReport(id, state, 'from before');
        const r = await containerManager.startBot(id);
        expect([id, r.success, containerManager.getBot(id)!.status]).toEqual([id, !fails, fails ? 'error' : 'running']);
        expect([id, state, current(id)]).toEqual([id, state, null]);
      }
      expect(await send(json({ state: 'starting' }), `tok-${id}`, false, id)).toEqual({ status: 200, body: { success: true } });
      expect(current(id)).toMatchObject({ state: 'starting' });
    }
  });

  it('2. a report that arrives while a start is under way is dropped when that start fails', async () => {
    const dir = path.join(h.dir, 'bots', 'down');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    image: x/y:1\n');
    containerManager.updateBot('down', { status: 'stopped' } as never);
    let during: unknown = null;
    h.upFails = true;
    h.onUp = () => { recordReport('down', 'online'); during = current('down'); };
    try { expect((await containerManager.startBot('down')).success).toBe(false); } finally { h.onUp = () => {}; }
    expect(during).toMatchObject({ state: 'online' });
    expect(containerManager.getBot('down')!.status).toBe('error');
    expect(current('down')).toBeNull();
  });

  it('2. a restart that stops the bot and fails before it starts a container drops the report', async () => {
    recordReport('re', 'online');
    const r = await containerManager.restartBot('re');
    expect([r.success, r.error]).toEqual([false, expect.stringContaining('no such image')]);
    expect(containerManager.getBot('re')!.status).toBe('error');
    expect(current('re')).toBeNull();
  });

  it('2. a Stop drops the report, and the answer for the bot carries none', async () => {
    const file = path.join(h.dir, 'instances.json');
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    registry.instances.re.status = 'running';
    fs.writeFileSync(file, JSON.stringify(registry, null, 2));
    recordReport('re', 'online');
    expect(current('re')).toMatchObject({ state: 'online' });
    expect(await containerManager.stopBot('re')).toMatchObject({ success: true });
    expect(containerManager.getBot('re')!.status).toBe('stopped');
    expect(current('re')).toBeNull();
    expect((await call(local, 'GET', '/api/bots/re')).body.bot).not.toHaveProperty('report');
  });
});

describe('NM88: waitForReport', () => {
  it('3. ignores a report from before since and a starting or waiting one, and answers the first online or held', async () => {
    for (const state of ['online', 'held'] as const) {
      vi.useFakeTimers({ now: 5_000_000 });
      const id = `w-${state}`;
      recordReport(id, 'online', 'old');
      const got = vi.fn();
      const since = Date.now();
      waitForReport(id, since, 10 * MIN).then(got);
      await vi.advanceTimersByTimeAsync(1000);
      recordReport(id, 'starting');
      recordReport(id, 'waiting', 'x');
      recordReport('another', 'online');
      await vi.advanceTimersByTimeAsync(1000);
      expect(got).not.toHaveBeenCalled();
      recordReport(id, state, 'new');
      recordReport(id, 'online', 'later');
      await vi.advanceTimersByTimeAsync(0);
      expect(got.mock.calls).toEqual([[{ state, detail: 'new', at: 5_002_000 }]]);
      vi.useRealTimers();
    }
  });

  it('NM86: a waiting report ends it once it stands 60 seconds after since, and one that comes later at once', async () => {
    vi.useFakeTimers({ now: 5_500_000 });
    const [stands, late, passed] = [vi.fn(), vi.fn(), vi.fn()];
    for (const [id, got] of [['s1', stands], ['s2', late], ['s3', passed]] as const) {
      recordReport(id, 'waiting', 'from before');
      waitForReport(id, Date.now(), 10 * MIN).then(got);
    }
    await vi.advanceTimersByTimeAsync(1000);
    recordReport('s1', 'waiting', 'no token');
    recordReport('s3', 'waiting', 'no token');
    await vi.advanceTimersByTimeAsync(1000);
    recordReport('s3', 'starting');
    await vi.advanceTimersByTimeAsync(MIN - 2001);
    expect(stands).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stands.mock.calls).toEqual([[{ state: 'waiting', detail: 'no token', at: 5_501_000 }]]);
    expect(late).not.toHaveBeenCalled();
    expect(passed).not.toHaveBeenCalled();
    recordReport('s2', 'waiting', 'later');
    recordReport('s3', 'online');
    await vi.advanceTimersByTimeAsync(0);
    expect(late.mock.calls).toEqual([[{ state: 'waiting', detail: 'later', at: 5_500_000 + MIN }]]);
    expect(passed.mock.calls).toEqual([[{ state: 'online', at: 5_500_000 + MIN }]]);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it('NM86: a starting report that comes 60 seconds after since does not end it', async () => {
    vi.useFakeTimers({ now: 9_000_000 });
    const got = vi.fn();
    waitForReport('w6', Date.now(), 10 * MIN).then(got);
    await vi.advanceTimersByTimeAsync(MIN);
    recordReport('w6', 'starting');
    await vi.advanceTimersByTimeAsync(0);
    expect(got).not.toHaveBeenCalled();
    recordReport('w6', 'online');
    await vi.advanceTimersByTimeAsync(0);
    expect(got.mock.calls).toEqual([[{ state: 'online', at: 9_000_000 + MIN }]]);
  });

  it('NM86: a report that ends it early leaves no timer for a waiting report', async () => {
    vi.useFakeTimers({ now: 9_500_000 });
    const ended = waitForReport('w7', Date.now(), 10 * MIN);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    recordReport('w7', 'online');
    await ended;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('3. answers a report that arrived between since and the call', async () => {
    vi.useFakeTimers({ now: 6_000_000 });
    recordReport('w2', 'held');
    await expect(waitForReport('w2', 5_999_999, MIN)).resolves.toEqual({ state: 'held', at: 6_000_000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('3. answers null at the bound, not before', async () => {
    vi.useFakeTimers({ now: 7_000_000 });
    const got = vi.fn();
    waitForReport('w3', Date.now(), MIN).then(got);
    await vi.advanceTimersByTimeAsync(MIN - 1);
    recordReport('w3', 'waiting');
    expect(got).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(got.mock.calls).toEqual([[null]]);
  });

  it('3. leaves no timer and no listener when it ends either way', async () => {
    vi.useFakeTimers({ now: 8_000_000 });
    const byReport = waitForReport('w4', Date.now(), MIN);
    const byBound = waitForReport('w5', Date.now(), MIN);
    await vi.advanceTimersByTimeAsync(1);
    recordReport('w4', 'online');
    await byReport;
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(MIN);
    await byBound;
    expect(vi.getTimerCount()).toBe(0);
    // A listener left behind would run its end again, which clears its timer.
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    recordReport('w4', 'online');
    recordReport('w5', 'online');
    expect(cleared).not.toHaveBeenCalled();
  });
});
