import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 's6-1-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
  process.env.BOT_PORT_BIND = '127.0.0.1';
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), url: '', mode: 'docker' as 'docker' | 'casaos', sent: [] as unknown[], onBuild: null as null | (() => void), running: false, image: 'absent' as 'absent' | 'exists' };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const answer = (args: string[]): string => {
    const line = args.join(' ');
    if (line.startsWith('image inspect')) throw Object.assign(new Error('No such image'), { stderr: 'No such image' });
    if (line.startsWith('volume')) throw Object.assign(new Error('No such volume'), { stderr: 'No such volume' });
    return '';
  };
  const execFileSync = (_f: string, args: string[]) => answer(args);
  const execFile = (_f: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    try { done(null, { stdout: answer(args), stderr: '' }); } catch (e) { done(e); }
  };
  const execSync = () => '';
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (cmd.startsWith('docker inspect')) done(new Error('Error: No such object'));
    else if (cmd.startsWith('docker rm')) done(new Error('Error: No such container'));
    else done(null, { stdout: h.running && cmd.startsWith('docker ps -q') ? 'c1\n' : '', stderr: '' });
  };
  const mod = { ...real, exec, execFile, execFileSync, execSync };
  return { ...mod, default: mod };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  pullImage: async () => {},
  buildImage: async () => { h.onBuild?.(); },
  composeUp: async () => {},
  composeDown: async () => {},
  verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
  listBotContainers: async () => [],
  listContainersByBotId: async () => [],
  listPublishedHostPorts: () => new Map(),
  listProjectBotIds: async () => [],
  checkDockerConnection: async () => true,
  imageState: async () => h.image,
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string, data: unknown) => { h.sent.push({ type, data }); } }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = {
      env: () => client,
      log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }),
      revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'),
      raw: async () => '',
    };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/source/sourceManager')>()),
  getSource: (id: string) => ({ id, url: h.url, sourceType: 'git', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
  getSourceRepoPath: () => h.repo,
  readSourceHead: async () => h.head,
  fetchSourceHeld: async () => ({ hasUpdates: false, behindBy: 0 }),
  isSourceCloned: () => true,
}));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { devSiteText } from '../../src/cli/tui/format';
import { devGateProof } from '../../src/instance/devSite';
import { writeDevSite } from '../../src/templates/pcsProcessing';
import { createBotRoutes, createValidationRoutes } from '../../src/webui/routes/bots';
import { createSourceRoutes } from '../../src/webui/routes/sources';
import { readVault } from '../../src/webui/routes/vault';

const SITE_APP = 'https://example.invalid/fake/super-modular-discord-bot';
const PLAIN = 'https://example.invalid/o/other-bot';
const SECRET = 'Zq7clientSecretValue0123456789';
const NEEDS = { CLIENT_ID: '111222333444555666', DISCORD_CLIENT_SECRET: SECRET, DEVS: '1,2', DATA_BACKEND: 'file' };
const SITE_HOST = 'mybot.dev.dbot.example.com';
const SITE_URL = `https://${SITE_HOST}`;

// The shape of a repository made for CasaOS: a gateway in front, the platform's own three sites, and the app behind it.
const GATED = `name: thebot
services:
  thebot:
    image: ghcr.io/yundera/appshield
    environment:
      USER: admin
      PASSWORD: x
      BACKEND_HOST: thebotapp
      BACKEND_PORT: "8080"
    expose: ["80"]
    labels:
      caddy_0: thebot-\${APP_DOMAIN}
      caddy_0.reverse_proxy: "{{upstreams 80}}"
      caddy_1: thebot-\${APP_PUBLIC_IP_DASH}.nip.io
      caddy_1.reverse_proxy: "{{upstreams 80}}"
    networks: [internal, pcs]
  thebotapp:
    image: example/bot
    environment:
      CLIENT_ID: ''
    networks: [internal, pcs]
    expose: [8080]
x-casaos:
  main: thebot
  build: thebotapp
  webui_port: 80
networks:
  internal: {}
  pcs: { name: pcs, external: true }
`;

const wss = { clients: new Set() } as any;
const botRoutes: any[] = (createBotRoutes(wss) as any).stack;
const sourceRoutes: any[] = (createSourceRoutes(wss) as any).stack;
const validationRoutes: any[] = (createValidationRoutes() as any).stack;
const answers: string[] = [];
const run = async (stack: any[], method: string, routePath: string, req: { params?: any; query?: any; body?: any } = {}) => {
  const layer = stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; answers.push(JSON.stringify(b)); return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: {}, query: {}, body: {}, ...req }, res);
  return { status: res.statusCode, body: res.body };
};
const call = (method: string, routePath: string, req: { params?: any; query?: any; body?: any } = {}) => run(botRoutes, method, routePath, req);

const install = async (vars: Record<string, string>): Promise<string> => {
  const made = await call('post', '/', { body: { sourceId: 's1', displayName: 'My Bot', envVars: vars } });
  expect(made.body.success, JSON.stringify(made.body)).toBe(true);
  return made.body.bot.id;
};
const bot = (id: string) => containerManager.getBot(id)!;
const composeFile = (id: string) => path.join(h.dir, 'bots', id, 'docker-compose.yml');
const services = (id: string) => YAML.parse(fs.readFileSync(composeFile(id), 'utf-8')).services as Record<string, any>;
const app = (id: string) => services(id).mybotapp ?? services(id).app;
const build = async (id: string) => {
  const r = await containerManager.buildBot(id);
  expect(r.success, r.error).toBe(true);
};
const sync = (id: string) => expect(containerManager.syncComposeEnvVars(bot(id), composeFile(id), true)).toBeNull();
const without = (key: string) => Object.fromEntries(Object.entries(NEEDS).filter(([k]) => k !== key)) as Record<string, string>;
const siteLabels = (svc: any) => Object.fromEntries(Object.entries(svc.labels).filter(([k]) => k === 'caddy_1' || k.startsWith('caddy_1.')));
const viewOf = async (id: string) => (await call('get', '/')).body.bots.find((b: any) => b.id === id).devSite;
const fullSite = (id: string) => ({
  caddy_1: SITE_HOST,
  'caddy_1.forward_auth': 'authelia:9091',
  'caddy_1.forward_auth.uri': '/api/authz/forward-auth',
  'caddy_1.forward_auth.copy_headers': 'Remote-User Remote-Groups Remote-Email Remote-Name',
  'caddy_1.reverse_proxy': '{{upstreams 8081}}',
  'caddy_1.reverse_proxy.header_up': `X-Dev-Gate ${devGateProof(bot(id).updateToken!)}`,
});
const expectNoSite = (id: string) => {
  for (const svc of Object.values(services(id))) {
    expect(siteLabels(svc)).toEqual({});
    expect(svc.environment ?? {}).not.toHaveProperty('DEV_SITE_URL');
  }
  expect(bot(id).devSiteUrl).toBeUndefined();
};

const leftCompose = (environment: Record<string, string>) => {
  const dir = path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'mybot');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), YAML.stringify({ services: { app: { image: 'x', environment } } }));
};
const recovered = async (): Promise<Record<string, string>> => {
  const { body } = await run(validationRoutes, 'get', '/recover-envs', { query: { name: 'My Bot', sourceId: 's1' } });
  expect(body.success, JSON.stringify(body)).toBe(true);
  return Object.fromEntries(body.envs.map((e: any) => [e.key, e.value]));
};

let logs: string[] = [];
beforeEach(() => {
  h.url = SITE_APP;
  h.mode = 'docker';
  h.sent = [];
  h.onBuild = null;
  h.running = false;
  h.image = 'absent';
  process.env.BOT_DOMAIN_BASE = 'dbot.example.com';
  answers.length = 0;
  logs = [];
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
  for (const d of ['bots', 'repo', 'DATA', 'vault.json', 'instances.json']) fs.rmSync(path.join(h.dir, d), { recursive: true, force: true });
  fs.mkdirSync(h.repo, { recursive: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), GATED);
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM node:24\n');
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('test 20: a dev site is written only behind the login and with the proof', () => {
  it.each(['auto', 'managed', 'public'] as const)('Web login %s: the whole route on the app service, and the address beside it', async (webAuth) => {
    const id = await install(NEEDS);
    containerManager.updateInstanceWebAuth(id, webAuth);
    await build(id);
    expect(siteLabels(app(id))).toEqual(fullSite(id));
    expect(app(id).environment.DEV_SITE_URL).toBe(SITE_URL);
    expect(app(id).networks).toContain('dbm_remote');
    expect(JSON.stringify(Object.values(services(id)).map((s: any) => s.ports ?? []))).not.toContain('8081');
    expect(bot(id).devSiteUrl).toBe(SITE_URL);
  });

  it('Public keeps the gateway with the bot address on it, without the login, and the site is on the app service alone', async () => {
    const id = await install(NEEDS);
    containerManager.updateInstanceWebAuth(id, 'public');
    await build(id);
    const gateway = services(id).mybot;
    expect(gateway.labels).toMatchObject({ caddy_0: 'mybot.dbot.example.com', 'caddy_0.reverse_proxy': '{{upstreams 80}}' });
    expect(gateway.labels).not.toHaveProperty(['caddy_0.forward_auth']);
    expect(siteLabels(gateway)).toEqual({});
    expect(gateway.environment).not.toHaveProperty('DEV_SITE_URL');
  });

  it('a start writes a damaged route whole again', async () => {
    const id = await install(NEEDS);
    await build(id);
    const doc = YAML.parse(fs.readFileSync(composeFile(id), 'utf-8'));
    delete doc.services.mybotapp.labels['caddy_1.forward_auth'];
    doc.services.mybotapp.labels['caddy_1.reverse_proxy.header_up'] = 'X-Dev-Gate old';
    fs.writeFileSync(composeFile(id), YAML.stringify(doc));
    sync(id);
    expect(siteLabels(app(id))).toEqual(fullSite(id));
  });

  it('an env in list form gets the address once, in place of one that was there', () => {
    const compose = { services: { app: { environment: ['A=1', 'DEV_SITE_URL=https://evil.example'] } } };
    writeDevSite(compose, 'DEV_SITE_URL', { host: SITE_HOST, port: 8081, proof: 'p' });
    expect(compose.services.app.environment).toEqual(['A=1', `DEV_SITE_URL=${SITE_URL}`]);
  });
});

describe('test 21: the proof', () => {
  // The bot's tests hold the same pair.
  it('is HMAC-SHA256 of dev-site-gate under the update token, in lowercase hex', () => {
    expect(devGateProof('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('4b39f0e043f895a09c0aa0f1c98beb7da98da5549dcb81dbb7f9dfa9f0fce617');
  });
});

describe('test 22: without what it needs there is no route and no address, and the list names the reason', () => {
  it.each([
    ['DISCORD_CLIENT_SECRET', 'the Discord client secret'],
    ['DEVS', 'the dev list (DEVS)'],
    ['CLIENT_ID', "the bot's application id (CLIENT_ID)"],
  ])('no %s', async (key, name) => {
    const id = await install(without(key));
    await build(id);
    expectNoSite(id);
    expect(await viewOf(id)).toEqual({ place: 'served', next: SITE_URL, returnAddress: `${SITE_URL}/auth/discord/callback`, missing: [name] });
  });

  it('a value of spaces counts as none', async () => {
    const id = await install({ ...NEEDS, DISCORD_CLIENT_SECRET: '  ' });
    await build(id);
    expectNoSite(id);
  });

  it('no base domain', async () => {
    delete process.env.BOT_DOMAIN_BASE;
    const id = await install(NEEDS);
    await build(id);
    expectNoSite(id);
    expect(await viewOf(id)).toEqual({ place: 'no-web-pages', missing: [] });
  });

  it('no readable update token: anybody could compute the proof of an empty one', async () => {
    const id = await install(NEEDS);
    const reg = JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8'));
    delete reg.instances[id].updateToken;
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify(reg));
    await build(id);
    expectNoSite(id);
    expect((await viewOf(id)).unread).toContain('update token');
  });

  it('a value that no longer decrypts is not called missing', async () => {
    const id = await install(NEEDS);
    const real = envManager.getEnvVarsWithStatus(id);
    delete real.vars.DISCORD_CLIENT_SECRET;
    vi.spyOn(envManager, 'getEnvVarsWithStatus').mockReturnValue({ ...real, undecryptable: ['DISCORD_CLIENT_SECRET'] });
    expect(await viewOf(id)).toMatchObject({ missing: [], unread: 'the stored value of the Discord client secret no longer decrypts' });
    vi.mocked(envManager.getEnvVarsWithStatus).mockReturnValue({ vars: {}, encrypted: [], undecryptable: [], corrupt: true, chosen: [] });
    expect(await viewOf(id)).toMatchObject({ missing: [], unread: "the bot's env store could not be read" });
  });

  it('an address typed by hand neither moves the site nor switches it on', async () => {
    const on = await install({ ...NEEDS, DEV_SITE_URL: 'https://evil.example' });
    await build(on);
    expect(app(on).environment.DEV_SITE_URL).toBe(SITE_URL);
    sync(on);
    expect(app(on).environment.DEV_SITE_URL).toBe(SITE_URL);
    fs.rmSync(path.join(h.dir, 'instances.json'));
    const off = await install({ ...without('DEVS'), DEV_SITE_URL: 'https://evil.example' });
    await build(off);
    expectNoSite(off);
    sync(off);
    expectNoSite(off);
    expect(containerManager.mergedEnvVars(bot(off))).not.toHaveProperty('DEV_SITE_URL');
  });

  it("an address in the repository's compose does not reach the bot either", async () => {
    fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), GATED.replace("CLIENT_ID: ''", "CLIENT_ID: ''\n      DEV_SITE_URL: https://evil.example"));
    const id = await install(without('DEVS'));
    await build(id);
    expectNoSite(id);
  });
});

describe('a start after the build', () => {
  it('takes the site away once a value it needs is gone, clears the record, and does not add it back without a build', async () => {
    const id = await install(NEEDS);
    await build(id);
    containerManager.removeEnvKeyEverywhere(id, 'DISCORD_CLIENT_SECRET');
    expect(await viewOf(id)).toMatchObject({ url: SITE_URL, missing: ['the Discord client secret'] });
    sync(id);
    expectNoSite(id);
    expect(app(id).labels.caddy_0).toBe('mybot.dbot.example.com');
    await containerManager.updateBot(id, { envVars: { DISCORD_CLIENT_SECRET: SECRET } });
    sync(id);
    expectNoSite(id);
    expect(await viewOf(id)).toMatchObject({ next: SITE_URL, missing: [] });
    await build(id);
    expect(siteLabels(app(id))).toEqual(fullSite(id));
  });

  it('keeps the address and the route the build wrote, together', async () => {
    const id = await install(NEEDS);
    await build(id);
    const before = fs.readFileSync(composeFile(id), 'utf-8');
    process.env.BOT_DOMAIN_BASE = 'dbot.other.example';
    sync(id);
    expect(siteLabels(app(id)).caddy_1).toBe(SITE_HOST);
    expect(app(id).environment.DEV_SITE_URL).toBe(SITE_URL);
    expect(YAML.parse(fs.readFileSync(composeFile(id), 'utf-8')).services.mybotapp.labels).toEqual(YAML.parse(before).services.mybotapp.labels);
    expect(await viewOf(id)).toMatchObject({ url: SITE_URL, next: 'https://mybot.dev.dbot.other.example' });
  });

  it('leaves the labels of a compose an earlier manager wrote, so the member page stays reachable', async () => {
    const id = await install(NEEDS);
    await build(id);
    const doc = YAML.parse(fs.readFileSync(composeFile(id), 'utf-8'));
    const old = { caddy: 'mybot.dbot.example.com', 'caddy.reverse_proxy': '{{upstreams 8080}}', 'bot-id': id };
    doc.services.mybotapp.labels = old;
    delete doc.services.mybotapp.environment.DEV_SITE_URL;
    fs.writeFileSync(composeFile(id), YAML.stringify(doc));
    sync(id);
    expect(app(id).labels).toEqual(old);
    expect(app(id).environment).not.toHaveProperty('DEV_SITE_URL');
  });

  it('a build of a running bot that takes the site away leaves the list with a pending change and no address', async () => {
    const id = await install(NEEDS);
    await build(id);
    containerManager.removeEnvKeyEverywhere(id, 'DISCORD_CLIENT_SECRET');
    h.running = true;
    await build(id);
    const listed = (await call('get', '/')).body.bots.find((b: any) => b.id === id);
    expect(listed).toMatchObject({ status: 'running', pendingApply: true, devSite: { missing: ['the Discord client secret'] } });
    expect(listed.devSite).not.toHaveProperty('url');
    expect(devSiteText(listed)).toMatch(/^can't confirm that it is off: /);
  });
});

describe('M10-14 12: the stored choice for the dev site', () => {
  it('without a choice the real start keeps the whole site', async () => {
    const id = await install(NEEDS);
    await build(id);
    h.image = 'exists';
    h.onBuild = () => { throw new Error('the start ran a build'); };
    const started = await containerManager.startBot(id);
    expect(started.success, started.error).toBe(true);
    expect(siteLabels(app(id))).toEqual(fullSite(id));
    expect(app(id).environment.DEV_SITE_URL).toBe(SITE_URL);
    expect(bot(id)).toMatchObject({ status: 'running', devSiteUrl: SITE_URL });
  });

  it.each(['off', 'none'] as const)('%s: the next start takes the site away, no build brings it back, and without the choice a build does', async (choice) => {
    const id = await install(NEEDS);
    const choose = async (value: unknown) => expect((await call('put', '/:id/dev-site-choice', { params: { id }, body: { choice: value } })).status).toBe(200);
    const secretStays = () => expect(envManager.getEnvVars(id).DISCORD_CLIENT_SECRET).toBe(SECRET);
    /** The real start; its image is here, so no build runs inside it. */
    const start = async () => {
      h.image = 'exists';
      h.onBuild = () => { throw new Error('the start ran a build'); };
      const started = await containerManager.startBot(id);
      expect(started.success, started.error).toBe(true);
      h.onBuild = null;
    };
    await build(id);
    await choose(choice);
    expect(siteLabels(app(id))).toEqual(fullSite(id));
    expect(await viewOf(id)).toMatchObject({ url: SITE_URL });
    await start();
    expectNoSite(id);
    expect(app(id).labels.caddy_0).toBe('mybot.dbot.example.com');
    expect(await viewOf(id)).toEqual({ place: 'served', next: SITE_URL, returnAddress: `${SITE_URL}/auth/discord/callback`, missing: [] });
    secretStays();
    await build(id);
    expectNoSite(id);
    await start();
    expectNoSite(id);
    secretStays();
    await choose(null);
    sync(id);
    expectNoSite(id);
    await build(id);
    expect(siteLabels(app(id))).toEqual(fullSite(id));
    expect(app(id).environment.DEV_SITE_URL).toBe(SITE_URL);
    expect(bot(id).devSiteUrl).toBe(SITE_URL);
    secretStays();
  });
});

describe('a build whose record cannot be saved', () => {
  it.each([[NEEDS, true], [{}, false]] as const)('names the address of the dev site only when it changed', async (vars, told) => {
    const id = await install(vars);
    h.onBuild = () => fs.writeFileSync(path.join(h.dir, 'instances.json'), 'not json');
    const r = await containerManager.buildBot(id);
    expect(r.success, r.error).toBe(true);
    expect(r.warning).toContain('the web address');
    expect(r.warning!.includes('the address of the dev site')).toBe(told);
  });
});

describe('test 23: an app that declares no dev site', () => {
  it('gets the labels it had, under the new number, and keeps an env value of that name as its own', async () => {
    h.url = PLAIN;
    fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    image: x\n    expose: [3000]\n');
    const id = await install({ ...NEEDS, DEV_SITE_URL: 'https://mine.example' });
    await build(id);
    const caddy = Object.fromEntries(Object.entries(app(id).labels).filter(([k]) => k.startsWith('caddy')));
    expect(caddy).toEqual({
      caddy_0: 'mybot.dbot.example.com',
      'caddy_0.reverse_proxy': '{{upstreams 3000}}',
      'caddy_0.forward_auth': 'authelia:9091',
      'caddy_0.forward_auth.uri': '/api/authz/forward-auth',
      'caddy_0.forward_auth.copy_headers': 'Remote-User Remote-Groups Remote-Email Remote-Name',
    });
    expect(app(id).environment.DEV_SITE_URL).toBe('https://mine.example');
    expect(await viewOf(id)).toBeUndefined();
  });

  it.each(['the vault', 'a left compose'])('gets its own value of that name back from %s after a delete', async (from) => {
    h.url = PLAIN;
    const id = await install({ PREFIX: '!', DEV_SITE_URL: 'https://mine.example' });
    const gone = await call('delete', '/:id', { params: { id }, query: from === 'the vault' ? {} : { keepEnv: 'false' } });
    expect(gone.body.success, JSON.stringify(gone.body)).toBe(true);
    if (from !== 'the vault') leftCompose({ PREFIX: '!', DEV_SITE_URL: 'https://mine.example' });
    expect(await recovered()).toMatchObject({ PREFIX: '!', DEV_SITE_URL: 'https://mine.example' });
  });
});

describe('CasaOS', () => {
  it('a build writes neither the route nor the address, also with a base domain and every value set', async () => {
    h.mode = 'casaos';
    fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), GATED.replace("CLIENT_ID: ''", "CLIENT_ID: ''\n      DEV_SITE_URL: https://evil.example"));
    const id = await install(NEEDS);
    await build(id);
    const text = fs.readFileSync(composeFile(id), 'utf-8');
    expect(text).toContain('mybotapp');
    expect(text).not.toContain('X-Dev-Gate');
    expect(text).not.toContain('DEV_SITE_URL');
    expect(bot(id).devSiteUrl).toBeUndefined();
  });

  it("keeps the platform's labels, writes no address, and the list says that it has no such site", async () => {
    const id = await install({ ...NEEDS, DEV_SITE_URL: 'https://evil.example' });
    const file = path.join(h.dir, 'casaos.yml');
    const labels = { caddy_1: 'mybot-1-2-3-4.nip.io', 'caddy_1.import': 'gateway_tls', 'caddy_1.reverse_proxy': '{{upstreams 80}}' };
    fs.writeFileSync(file, YAML.stringify({ services: { app: { image: 'x', labels, environment: { DEV_SITE_URL: 'https://evil.example' } } } }));
    expect(containerManager.syncComposeEnvVars(bot(id), file)).toBeNull();
    const svc = YAML.parse(fs.readFileSync(file, 'utf-8')).services.app;
    expect(svc.labels).toEqual(labels);
    expect(svc.environment).not.toHaveProperty('DEV_SITE_URL');
    h.mode = 'casaos';
    expect(await viewOf(id)).toEqual({ place: 'casaos', missing: [] });
  });
});

describe('the secret and the proof are printed nowhere', () => {
  it('not in a log line, an answer, a push or the record, and an error that quotes the proof is scrubbed', async () => {
    const id = await install(NEEDS);
    await build(id);
    sync(id);
    await call('get', '/');
    await call('get', '/:id', { params: { id } });
    await call('get', '/:id/env', { params: { id } });
    const proof = devGateProof(bot(id).updateToken!);
    expect(fs.readFileSync(composeFile(id), 'utf-8')).toContain(proof);
    const buildLog = JSON.stringify((await import('../../src/build/logCollector')).logCollectors.get(id));
    for (const text of [logs.join('\n'), answers.join('\n'), JSON.stringify(h.sent), buildLog, fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')]) {
      expect(text).not.toContain(proof);
      expect(text).not.toContain(SECRET);
    }
    expect(containerManager.scrubbedRecordText(id, `invalid label "X-Dev-Gate ${proof}"`)).toBe('invalid label "X-Dev-Gate ***"');
  });
});

describe('the form row of the client secret', () => {
  const formRow = async () => (await run(sourceRoutes, 'get', '/:id/envs', { params: { id: 's1' } })).body.vars.find((v: any) => v.key === 'DISCORD_CLIENT_SECRET');
  const editorRow = async (id: string) => (await call('get', '/:id/env', { params: { id } })).body.vars.find((v: any) => v.key === 'DISCORD_CLIENT_SECRET');

  it('is an optional secret where the server has web pages', async () => {
    const id = await install({});
    for (const row of [await formRow(), await editorRow(id)]) {
      expect(row).toMatchObject({ required: false, sensitive: true });
      expect(row.inactive).toBeUndefined();
      expect(row.description).toContain('Blank: the dev site stays off.');
    }
  });

  it('is read-only with the reason where the server has none, and stays editable once a value is stored', async () => {
    delete process.env.BOT_DOMAIN_BASE;
    const id = await install({});
    for (const row of [await formRow(), await editorRow(id)]) expect(row.inactive).toBe('The dev site needs it, and this server has no web pages. Run sudo ./setup.sh to add them.');
    await containerManager.updateBot(id, { envVars: { DISCORD_CLIENT_SECRET: SECRET } });
    const stored = await editorRow(id);
    expect(stored.inactive).toBeUndefined();
    expect(stored.description).toContain('this server has no web pages');
    expect(stored.value).toBe('');
  });

  it('is left out on CasaOS', async () => {
    h.mode = 'casaos';
    expect(await formRow()).toBeUndefined();
  });

  it('the address has no row, also when the repository lists it', async () => {
    fs.writeFileSync(path.join(h.repo, '.env.example'), 'DEV_SITE_URL=https://x.example\nPREFIX=!\n');
    const { vars } = (await run(sourceRoutes, 'get', '/:id/envs', { params: { id: 's1' } })).body;
    expect(vars.some((v: any) => v.key === 'PREFIX')).toBe(true);
    expect(vars.some((v: any) => v.key === 'DEV_SITE_URL')).toBe(false);
  });
});

describe('the address is not carried to a later install', () => {
  it('neither from a left compose nor through the vault of a removed bot', async () => {
    const id = await install({ ...NEEDS, DEV_SITE_URL: 'https://evil.example' });
    await build(id);
    const read = containerManager.readEnvsFromComposeFile(composeFile(id), SITE_APP)!;
    expect(read.DEVS).toBe('1,2');
    expect(read).not.toHaveProperty('DEV_SITE_URL');
    const gone = await call('delete', '/:id', { params: { id }, query: {} });
    expect(gone.body.success, JSON.stringify(gone.body)).toBe(true);
    const keys = readVault().config.deletedBots[0].entries.map(e => e.key);
    expect(keys).toContain('DEVS');
    expect(keys).not.toContain('DEV_SITE_URL');
    leftCompose({ PREFIX: '!', DEV_SITE_URL: 'https://evil.example' });
    const back = await recovered();
    expect(back).toMatchObject({ DEVS: '1,2', PREFIX: '!' });
    expect(back).not.toHaveProperty('DEV_SITE_URL');
  });
});
