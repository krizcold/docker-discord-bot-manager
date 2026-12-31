import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-try-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
  return { dir, app: 'runs' as 'runs' | 'none' | 'fails' | 'silent', dockerMs: 0, docker: [] as string[], sent: [] as unknown[] };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    h.docker.push(cmd);
    if (h.app === 'silent') return;
    setTimeout(() => (h.app === 'fails' ? done(new Error('Cannot connect to the Docker daemon')) : done(null, { stdout: h.app === 'runs' ? 'c1\n' : '', stderr: '' })), h.dockerMs);
  };
  const mod = { ...real, exec };
  return { ...mod, default: mod };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string) => { h.sent.push(type); } }));

import dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import * as tls from 'tls';
import YAML from 'yaml';
import { findAppCapabilities } from '../../src/config/appCapabilities';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { devGateProof, devSiteRoute } from '../../src/instance/devSite';
import { ENTRANCE } from '../../src/instance/devSiteTry';
import { writeDevSite } from '../../src/templates/pcsProcessing';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { authority, issue } from './cert-fake';

// M10-14, cases 71 to 75: one try of a dev site, through the route, against a web entrance of the test's own.
const HOST = 'mybot.dev.dbot.example.com';
const URL_ = `https://${HOST}`;
const LOGIN = 'https://auth.dbot.example.com';
const TOKEN = 'tok-b1-0123456789';
const SECRET = 'Zq7clientSecretValue0123456789';
const NEEDS: Record<string, string> = { CLIENT_ID: '111222333444555666', DISCORD_CLIENT_SECRET: SECRET, DEVS: '1,2' };
const spec = findAppCapabilities('https://example.invalid/fake/super-modular-discord-bot')!.devSite!;
const PRODUCTION = { ...ENTRANCE };

const loginAnswer = { status: 200, body: { success: true, state: 'login', text: `The address ${URL_} answers and asks for the server's login. What My Bot shows behind the login was not tried.` } };
const unsure = (why: string) => ({ status: 200, body: { success: true, state: 'unsure', text: `Can't confirm that the dev site of My Bot opens: ${why}.` } });
const STOPPED = unsure('My Bot does not run');
const NO_CERTIFICATE = unsure('the server has no valid certificate for its address yet');
const UNREACHED = unsure("the manager could not reach the server's web entrance");
const answered = (status: number) => unsure(`the server's web entrance answered ${status} and did not ask for the login`);
const off = (missing: string[] = []) => ({ status: 409, body: { success: false, error: 'The dev site of My Bot is off, so there is no address to try.', missing } });

const router = createBotRoutes({ clients: new Set() } as any) as any;
/** A request that passes the whole router. */
const send = (method: string, url: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { resolve({ status: res.statusCode, body: JSON.parse(JSON.stringify(b)) }); return res; };
  router({ method, url, query: {}, headers: {} }, res, (err: unknown) => reject(err ?? new Error(`no route answered ${method} ${url}`)));
});
const tryIt = (id = 'b1') => send('GET', `/${id}/dev-site/try`);

const composeFile = path.join(h.dir, 'bots', 'b1', 'docker-compose.yml');
/** The bot b1 as a build left it. */
function write({ vars = NEEDS, site = true, compose = true, ...over }: { vars?: Record<string, string>; site?: boolean; compose?: boolean; [field: string]: unknown } = {}): void {
  const record = {
    id: 'b1', sanitizedName: 'mybot', displayName: 'My Bot', titleName: 'My Bot', status: 'running', sourceType: 'git', sourceId: 's1',
    sourceUrl: 'https://example.invalid/fake/super-modular-discord-bot', envVars: Object.fromEntries(Object.entries(vars).filter(([key]) => key !== 'DISCORD_CLIENT_SECRET')), lastBuiltCommit: 'a'.repeat(40), updateToken: TOKEN,
    createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z', ...over,
  };
  fs.rmSync(path.dirname(composeFile), { recursive: true, force: true });
  fs.mkdirSync(path.join(path.dirname(composeFile), 'env'), { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { b1: record } }));
  envManager.setEnvVars('b1', vars);
  if (!compose) return;
  const doc = { services: { mybotapp: { image: 'mybot:1', container_name: 'mybot', environment: {}, labels: { 'bot-id': 'b1' } } } };
  if (site) writeDevSite(doc, spec.urlKey, devSiteRoute(spec, { sanitizedName: 'mybot', updateToken: TOKEN }, NEEDS));
  fs.writeFileSync(composeFile, YAML.stringify(doc));
}

const ours = authority('test authority');
const PAIRS = {
  good: issue(HOST, 90, ours),
  'an unknown authority': issue(HOST, 90, authority('another authority')),
  'no authority': issue(HOST, 90),
  'another name': issue('auth.dbot.example.com', 90, ours),
  'one that ran out': issue(HOST, -1, ours),
};

const open: net.Server[] = [];
const sockets = new Set<net.Socket>();
const entrance = { connects: 0, names: [] as string[], requests: [] as Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }> };
let siteConnects = 0;
let lookups: string[] = [];

async function listen(server: net.Server): Promise<number> {
  open.push(server);
  server.on('connection', (s: net.Socket) => { sockets.add(s); s.on('error', () => {}); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return (server.address() as net.AddressInfo).port;
}
async function stands(server: net.Server): Promise<void> {
  server.on('connection', () => { entrance.connects += 1; });
  ENTRANCE.port = await listen(server);
}
/** The web entrance, with this certificate and this answer to every request. */
const entranceWith = (answer: http.RequestListener, pair: keyof typeof PAIRS = 'good') => stands(https.createServer(PAIRS[pair], (req, res) => {
  entrance.requests.push({ method: req.method, url: req.url, headers: req.headers });
  entrance.names.push(String((req.socket as any).servername));
  answer(req, res);
}).on('tlsClientError', () => {}));
const says = (status: number, headers: Record<string, string> = {}): http.RequestListener => (_req, res) => { res.writeHead(status, headers); res.end('the page'); };
const toLogin = says(401, { location: `${LOGIN}/?rd=${encodeURIComponent(`${URL_}/`)}` });
const stop = async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(open.splice(0).map(server => new Promise(done => server.close(done))));
};

beforeAll(() => {
  // The authorities of the system, for this process alone (Node 24; the types here are older).
  (tls as unknown as { setDefaultCACertificates(certs: string[]): void }).setDefaultCACertificates([ours.cert]);
});
beforeEach(async () => {
  Object.assign(h, { app: 'runs', dockerMs: 0, docker: [], sent: [] });
  Object.assign(entrance, { connects: 0, names: [], requests: [] });
  siteConnects = 0;
  lookups = [];
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  // Every name is this machine, so a request to another host than the entrance is seen here and reaches no network.
  vi.spyOn(dns, 'lookup').mockImplementation(((name: string, opts: any, cb: any) => {
    if (!net.isIP(name)) lookups.push(name);
    setImmediate(() => (opts.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)));
  }) as any);
  spec.port = await listen(net.createServer(() => { siteConnects += 1; }));
  write();
});
afterEach(async () => {
  Object.assign(ENTRANCE, PRODUCTION);
  await stop();
  vi.restoreAllMocks();
});
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('M10-14 71: what a try answers', () => {
  it('the answer of the live try: 401 and a location on another host', async () => {
    await entranceWith(toLogin);
    expect(await tryIt()).toEqual(loginAnswer);
  });

  it.each([302, 303, 200, 503])('a location on another host with the status %i', async (status) => {
    await entranceWith(says(status, { location: `${LOGIN}/` }));
    expect(await tryIt()).toEqual(loginAnswer);
  });

  it('the address is the one in the deployed compose file, after the base domain changed', async () => {
    process.env.BOT_DOMAIN_BASE = 'dbot.other.example';
    try {
      await entranceWith(toLogin);
      expect(await tryIt()).toEqual(loginAnswer);
      expect(entrance.names).toEqual([HOST]);
    } finally {
      process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
    }
  });

  it('no running app: the entrance is not asked', async () => {
    h.app = 'none';
    await entranceWith(toLogin);
    expect(await tryIt()).toEqual(STOPPED);
    expect(entrance.connects).toBe(0);
  });

  it.each([
    ['turned off for the bot', { devSiteChoice: 'off' }, []],
    ['not needed by the bot', { devSiteChoice: 'none' }, []],
    ['turned off, with a value missing too', { devSiteChoice: 'off', vars: { ...NEEDS, DEVS: '' } }, ['the dev list (DEVS)']],
    ['one value missing while the site still stands', { vars: { ...NEEDS, DISCORD_CLIENT_SECRET: '' } }, ['the Discord client secret']],
    ['two values missing', { vars: { DEVS: '1' }, site: false }, ["the bot's application id (CLIENT_ID)", 'the Discord client secret']],
    ['no site in the deployed compose file', { site: false }, []],
    ['a bot that was never built', { compose: false }, []],
    ['an app that declares no such site', { sourceUrl: 'https://example.invalid/o/other-bot', site: false }, []],
  ])('a site that is off, %s: 409, and neither docker nor the entrance is asked', async (_what, setup, missing) => {
    write(setup);
    await entranceWith(toLogin);
    const got = await tryIt();
    expect({ ...got, body: { ...got.body, missing: [...got.body.missing].sort() } }).toEqual(off([...missing].sort()));
    expect(entrance.connects).toBe(0);
    expect(h.docker).toEqual([]);
  });

  it('a compose file that does not read: the address is not known, and the site is not called off', async () => {
    fs.writeFileSync(composeFile, 'services: [}');
    await entranceWith(toLogin);
    expect(await tryIt()).toEqual(unsure("the bot's compose file does not read, so its address is not known"));
    expect(entrance.connects).toBe(0);
  });

  it('no such bot', async () => {
    expect(await tryIt('b9')).toEqual({ status: 404, body: { success: false, error: 'Bot not found' } });
  });
});

describe('M10-14 72: an answer that is not the login', () => {
  it.each([
    ['a redirect to its own host', 308, { location: `${URL_}/home` }],
    ['the same without the host', 302, { location: '/home' }],
    ['the same at another port and in capitals', 302, { location: `http://${HOST.toUpperCase()}:8080/` }],
    ['a location that is no address of a web page', 302, { location: 'mailto:x@auth.dbot.example.com' }],
    ['a location that does not parse', 302, { location: 'https://' }],
    ['200', 200, {}],
    ['401 without a location', 401, {}],
    ['502, the bot behind it does not answer', 502, {}],
  ])('%s', async (_what, status, headers) => {
    await entranceWith(says(status, headers as Record<string, string>));
    expect(await tryIt()).toEqual(answered(status));
    expect(entrance.requests).toHaveLength(1);
  });
});

describe('M10-14 73: no valid certificate for the name', () => {
  it.each(['an unknown authority', 'no authority', 'another name', 'one that ran out'] as const)('%s: told, and no request is sent', async (pair) => {
    await entranceWith(toLogin, pair);
    expect(await tryIt()).toEqual(NO_CERTIFICATE);
    expect(entrance.connects).toBe(1);
    expect(entrance.requests).toEqual([]);
  });

  it('the check stays on when the process turned it off', async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      await entranceWith(toLogin, 'an unknown authority');
      expect(await tryIt()).toEqual(NO_CERTIFICATE);
    } finally {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    }
  });

  it.each([['internal error', 80], ['unrecognized name', 112]])('an entrance that has none yet and ends the handshake with the alert %s', async (_what, alert) => {
    await stands(net.createServer(s => { s.once('data', () => s.end(Buffer.from([0x15, 3, 3, 0, 2, 2, alert]))); }));
    expect(await tryIt()).toEqual(NO_CERTIFICATE);
  });
});

describe('M10-14 74: what the entrance and the bot get', () => {
  it('one request for the site by its name, with no proof and nothing of the bot; no redirect is followed and the bot is not asked', async () => {
    await entranceWith((req, res) => says(302, { location: `${LOGIN}:${ENTRANCE.port}/`, 'set-cookie': 'a=b' })(req, res));
    const got = await tryIt();
    expect(got).toEqual(loginAnswer);
    await new Promise(done => setTimeout(done, 200));
    expect(entrance.requests).toEqual([{ method: 'GET', url: '/', headers: { host: HOST, accept: 'text/html', connection: 'close' } }]);
    expect(entrance.names).toEqual([HOST]);
    expect(entrance.connects).toBe(1);
    expect(lookups).toEqual(['caddy']);
    expect(siteConnects).toBe(0);
    for (const secret of [devGateProof(TOKEN), TOKEN, SECRET]) expect(JSON.stringify([entrance.requests, got])).not.toContain(secret);
  });

  it('nothing is stored, logged or pushed, and work that holds the bot is neither waited for nor touched', async () => {
    const files = () => Object.fromEntries((fs.readdirSync(h.dir, { recursive: true }) as string[]).sort().map(f => path.join(h.dir, f)).filter(f => fs.statSync(f).isFile()).map(f => [f, fs.readFileSync(f, 'utf-8')]));
    let held: string | null = null;
    await entranceWith((req, res) => { held = containerManager.isBotBusy('b1'); toLogin(req, res); });
    for (const k of ['log', 'warn', 'error'] as const) vi.mocked(console[k]).mockClear();
    let before = files();
    expect(await tryIt()).toEqual(loginAnswer);
    expect(held).toBeNull();
    expect(files()).toEqual(before);
    await containerManager.withExternalBotOp('b1', 'update', async () => {
      before = files();
      expect(await tryIt()).toEqual(loginAnswer);
      expect(held).toBe('update');
      expect(files()).toEqual(before);
    });
    expect(h.sent).toEqual([]);
    for (const k of ['log', 'warn', 'error'] as const) expect(console[k]).not.toHaveBeenCalled();
  });
});

describe('M10-14 75: the entrance is not reached', () => {
  const LIMIT = 40_000;
  const timed = async (want: unknown, underMs: number) => {
    const from = performance.now();
    expect(await tryIt()).toEqual(want);
    expect(performance.now() - from).toBeLessThan(underMs);
  };

  it('the name caddy, which production asks at port 443, is not found', async () => {
    expect(PRODUCTION).toEqual({ host: 'caddy', port: 443 });
    vi.mocked(dns.lookup).mockImplementation(((name: string, _o: any, cb: any) => {
      lookups.push(name);
      cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: name }));
    }) as any);
    await timed(UNREACHED, 15_000);
    expect(lookups).toEqual(['caddy']);
  });

  it('no connection', async () => {
    ENTRANCE.port = await listen(net.createServer());
    await stop();
    await timed(UNREACHED, 15_000);
  });

  it.each([
    ['closes the connection', (s: net.Socket) => { s.destroy(); }],
    ['speaks no TLS', (s: net.Socket) => { s.once('data', () => s.end('HTTP/1.1 400 Bad Request\r\n\r\n')); }],
    ['ends the handshake for another reason', (s: net.Socket) => { s.once('data', () => s.end(Buffer.from([0x15, 3, 3, 0, 2, 2, 40]))); }],
  ])('an entrance that %s', async (_what, act) => {
    await stands(net.createServer(act));
    await timed(UNREACHED, 15_000);
  });

  it.each([
    ['closes after the request without an answer', (req: http.IncomingMessage) => { req.socket.destroy(); }],
    ['answers with a change of the protocol', (req: http.IncomingMessage) => { req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n'); }],
  ])('an entrance that %s', async (_what, act) => {
    await entranceWith(act);
    await timed(UNREACHED, 5_000);
    expect(entrance.requests).toHaveLength(1);
  });

  it('an entrance that takes the connection and stays silent', async () => {
    await stands(net.createServer(() => {}));
    await timed(UNREACHED, 15_000);
  }, LIMIT);

  it('an entrance that sends its answer a line at a time without an end, after a slow docker', async () => {
    h.dockerMs = 3_000;
    let drip: NodeJS.Timeout | undefined;
    await entranceWith(req => {
      req.socket.write('HTTP/1.1 200 OK\r\n');
      drip = setInterval(() => { if (!req.socket.destroyed) req.socket.write('x-more: 1\r\n'); }, 500);
    });
    try {
      await timed(UNREACHED, 15_000);
      expect(entrance.requests).toHaveLength(1);
    } finally {
      clearInterval(drip);
    }
  }, LIMIT);

  it.each(['fails', 'silent'] as const)('docker %s: not told as an app that does not run, and the entrance is not asked', async (app) => {
    h.app = app;
    await entranceWith(toLogin);
    await timed(UNREACHED, 9_000);
    expect(entrance.connects).toBe(0);
  }, LIMIT);
});
