import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM219: no piece of a request's body, headers or query reaches the manager's log or an error answer, on either app.

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm219-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  delete process.env.MANAGER_SOCKET;
  nodeFs.writeFileSync(nodePath.join(dir, 'instances.json'), JSON.stringify({ instances: {
    a: { id: 'a', displayName: 'a', sanitizedName: 'bot-a', status: 'stopped', sourceType: 'docker-image', updateToken: 'tok-a' },
  } }, null, 2));
  return { dir, getBot: null as null | (() => never), record: null as null | (() => never) };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const exec = (_cmd: string, opts: any, cb?: any) => { (typeof opts === 'function' ? opts : cb)(null, { stdout: '', stderr: '' }); };
  const execFile = (_c: string, _a: string[], opts: any, cb?: any) => { (typeof opts === 'function' ? opts : cb)(null, '', ''); };
  return { ...real, exec, execFile, default: { ...real, exec, execFile } };
});

vi.mock('../../src/docker/containerManager', async (orig) => {
  const real = await orig<any>();
  return {
    ...real,
    getBot: (id: string) => (h.getBot ? h.getBot() : real.getBot(id)),
    withoutRecordSecrets: (bot: unknown) => (h.record ? h.record() : real.withoutRecordSecrets(bot)),
  };
});

import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { format, inspect } from 'util';
import { createServers } from '../../src/webui/server';

const SECRET = 'q7Zk4Wx9Jv2Rb8Ty';
const FAILED = 'The manager failed while answering this request';

type Reply = { status: number; body: any; text: string };
type Where = { port: number } | { socketPath: string };

function call(where: Where, method: string, url: string, body?: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const all: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${SECRET}`, ...headers };
    if (body !== undefined) all['content-length'] = String(Buffer.byteLength(body));
    const req = http.request({ ...where, ...('port' in where ? { host: '127.0.0.1' } : {}), method, path: url, agent: false, headers: all }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let parsed: any;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        resolve({ status: res.statusCode || 0, body: parsed, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The 6 character pieces of the secret that a text holds, whatever their case. */
function pieces(text: string): string[] {
  const low = text.toLowerCase();
  const out: string[] = [];
  for (let i = 0; i + 6 <= SECRET.length; i++) {
    const piece = SECRET.slice(i, i + 6);
    if (low.includes(piece.toLowerCase())) out.push(piece);
  }
  return out;
}

const closeServer = (s: http.Server) => new Promise<void>((r) => { if (!s.listening) return r(); s.close(() => r()); s.closeAllConnections?.(); });

let servers: ReturnType<typeof createServers>;
let hook: Where;
const sock = process.platform === 'win32' ? `\\\\.\\pipe\\nm219-${process.pid}` : path.join(h.dir, 'manager.sock');
const local: Where = { socketPath: sock };
let errors: string[] = [];
let others: string[] = [];

beforeAll(async () => {
  servers = createServers();
  await new Promise<void>((r) => servers.hooks.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>((r) => servers.local.listen(sock, () => r()));
  hook = { port: (servers.hooks.address() as net.AddressInfo).port };
});

beforeEach(() => {
  errors = [];
  others = [];
  const printed = (args: unknown[]) => format(...args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: null }))));
  vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(printed(args)); });
  for (const level of ['log', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation((...args) => { others.push(printed(args)); });
});

afterEach(() => {
  h.getBot = null;
  h.record = null;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeServer(servers.hooks);
  await closeServer(servers.local);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const noSecret = (r: Reply) => expect([pieces(r.text), pieces(errors.join('\n')), pieces(others.join('\n'))]).toEqual([[], [], []]);

const refusedLine = (type: string, status: number) => `[Server] POST /api/vault/standalone refused: the request body could not be taken (${type}, status ${status})`;

/** An error as an HTTP client or a parser throws it, with the request in its own properties. */
const loaded = () => Object.assign(new Error('the disk read failed'), {
  body: `{"token":"${SECRET}"}`, config: { headers: { authorization: SECRET } }, request: { data: SECRET },
});

describe('NM219: a body the parser refuses, on the local socket', () => {
  it('1. cut JSON answers 400 with a fixed sentence, and neither the answer nor the log holds a piece of it', async () => {
    const quoted = `[${SECRET}]`;
    let said = '';
    try { JSON.parse(quoted); } catch (err) { said = (err as Error).message; }
    expect(pieces(said)).not.toEqual([]);

    for (const body of [`{"key":"TOKEN","value":"${SECRET}`, quoted, SECRET, `{"key":"TOKEN","value":${SECRET}}`]) {
      errors = [];
      const r = await call(local, 'POST', `/api/vault/standalone?token=${SECRET}`, body);
      expect([r.status, r.body]).toEqual([400, { success: false, error: 'The request body is not valid JSON. Nothing was changed.' }]);
      expect(errors).toEqual([refusedLine('entity.parse.failed', 400)]);
      noSecret(r);
    }
  });

  it('2. a body over the limit answers 413 and names the limit; one of exactly 100 KB is taken', async () => {
    const sized = (bytes: number) => {
      const empty = JSON.stringify({ value: SECRET, pad: '' });
      return JSON.stringify({ value: SECRET, pad: 'x'.repeat(bytes - empty.length) });
    };
    const over = await call(local, 'POST', '/api/vault/standalone', sized(100 * 1024 + 1));
    expect([over.status, over.body]).toEqual([413, { success: false, error: 'The request body is over 100 KB. Nothing was changed.' }]);
    expect(errors).toEqual([refusedLine('entity.too.large', 413)]);
    noSecret(over);

    const full = await call(local, 'POST', '/api/vault/standalone', sized(100 * 1024));
    expect([full.status, full.body]).toEqual([400, { success: false, error: 'key is required' }]);
  });

  it('3. an unknown character set or compression answers 415, and a damaged compressed body 400, without quoting a header', async () => {
    const unsupported = 'The character set or the compression of the request body is not supported. Nothing was changed.';
    const cases: Array<[Record<string, string>, string, number, string]> = [
      [{ 'content-type': `application/json; charset=${SECRET}` }, 'charset.unsupported', 415, unsupported],
      [{ 'content-encoding': SECRET }, 'encoding.unsupported', 415, unsupported],
      [{ 'content-encoding': 'gzip' }, 'Z_DATA_ERROR', 400, 'The request body could not be read. Nothing was changed.'],
    ];
    for (const [headers, type, status, error] of cases) {
      errors = [];
      const r = await call(local, 'POST', '/api/vault/standalone', JSON.stringify({ key: 'TOKEN', value: SECRET }), headers);
      expect([type, r.status, r.body]).toEqual([type, status, { success: false, error }]);
      expect(errors).toEqual([refusedLine(type, status)]);
      noSecret(r);
    }
  });
});

describe('NM219: another error', () => {
  it("4. on the local socket it answers 500 with its message and logs the message and the stack, not the error's other properties", async () => {
    h.getBot = () => { throw loaded(); };
    const r = await call(local, 'GET', `/api/bots/a/settings/backups/download?token=${SECRET}`);
    expect([r.status, r.body]).toEqual([500, { success: false, error: 'the disk read failed' }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^\[Server\] GET \/api\/bots\/a\/settings\/backups\/download failed \(status 500\): Error: the disk read failed\n\s+at /);
    expect(errors[0]).toContain('nm219-request-errors.test.ts');
    noSecret(r);
  });

  it('5. a thrown value that is not an error answers a fixed sentence, and its properties are not logged', async () => {
    h.getBot = () => { throw { message: SECRET, body: SECRET }; };
    const r = await call(local, 'GET', '/api/bots/a/settings/backups/download');
    expect([r.status, r.body]).toEqual([500, { success: false, error: FAILED }]);
    expect(errors).toEqual(['[Server] GET /api/bots/a/settings/backups/download failed (status 500): a thrown value that is not an error']);
    noSecret(r);
  });

  it('6. an address Express cannot decode answers 500 without quoting it; the log names the error and its message', async () => {
    const r = await call(local, 'GET', `/api/bots/%E0${SECRET}`);
    expect([r.status, r.body]).toEqual([500, { success: false, error: 'The address of the request could not be decoded. Nothing was changed.' }]);
    expect(errors).toHaveLength(1);
    expect(errors[0].startsWith(`[Server] GET /api/bots/%E0${SECRET} failed (status 500): URIError: Failed to decode param`)).toBe(true);
    expect(errors[0]).toMatch(/\n\s+at /);
  });

  it('7. a message set after the stack was made is logged beside the stack', async () => {
    h.getBot = () => {
      const err = new Error('first text');
      void err.stack;
      err.message = 'the text set later';
      throw err;
    };
    const r = await call(local, 'GET', '/api/bots/a/settings/backups/download');
    expect([r.status, r.body]).toEqual([500, { success: false, error: 'the text set later' }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/ failed \(status 500\): Error: the text set later\nError: first text\n\s+at /);
  });

  it("8. on the hook port it answers the fixed 500 and logs the message and the stack, not the error's other properties", async () => {
    // Each hook answers String(error) itself, so only an error thrown by that reaches the app's handler.
    h.record = () => { throw { toString() { throw loaded(); } }; };
    const r = await call(hook, 'POST', `/api/bots/a/webui-ready?token=${SECRET}`, undefined, { 'x-bot-token': 'tok-a' });
    expect([r.status, r.body]).toEqual([500, { success: false, error: FAILED }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^\[Hooks\] POST \/api\/bots\/a\/webui-ready failed \(status 500\): Error: the disk read failed\n\s+at /);
    noSecret(r);
  });

  it('9. on the hook port a cut body and one over 4 KB answer 400 and log nothing of it', async () => {
    for (const body of [`{"state":"online","detail":"${SECRET}`, `[${SECRET}]`, JSON.stringify({ state: 'online', detail: SECRET, pad: 'x'.repeat(5000) })]) {
      const r = await call(hook, 'POST', '/api/bots/a/status', body, { 'x-bot-token': 'tok-a' });
      expect(r.status).toBe(400);
      expect(errors).toEqual([]);
      noSecret(r);
    }
  });
});
