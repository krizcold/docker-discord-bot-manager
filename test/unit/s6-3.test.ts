import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

type Repo = { id: string; name: string; url: string; branch: string; githubToken: string | null };
type Mode = 'store' | 'refuse' | 'store-lost' | 'lost' | 'outdated';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 's6-3-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir,
    repo: nodePath.join(dir, 'repo'),
    head: 'a'.repeat(40),
    url: '',
    container: 'c1' as string | null | undefined,
    startedAt: '2026-12-22T10:00:00.000Z' as string | null,
    calls: [] as Array<{ cmd: string; args: string[]; input: string }>,
    sent: [] as unknown[],
    bot: { repos: [] as Repo[], mode: 'store' as Mode, reads: true, hold: null as null | Promise<void> },
  };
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
    else done(null, { stdout: '', stderr: '' });
  };
  const mod = { ...real, exec, execFile, execFileSync, execSync };
  return { ...mod, default: mod };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  pullImage: async () => {},
  buildImage: async () => {},
  composeUp: async () => {},
  composeDown: async () => {},
  verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
  listBotContainers: async () => [],
  listContainersByBotId: async () => [],
  listPublishedHostPorts: () => new Map(),
  listProjectBotIds: async () => [],
  checkDockerConnection: async () => true,
  imageState: async () => 'absent',
  containerStartedAt: async () => h.startedAt,
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  runningAppContainer: async () => h.container,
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
  isSourceCloned: () => true,
}));

// The bot's console: `appstore repos --json` prints the route's body, `appstore repo-add --stdin` one envelope line.
vi.mock('../../src/docker/processStart', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/processStart')>()),
  startProcess: (cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const stdin = new PassThrough();
    let input = '';
    stdin.on('data', (d: Buffer) => { input += d.toString(); });
    stdin.on('finish', async () => {
      h.calls.push({ cmd, args: [...args], input });
      const end = (code: number | null, stdout = '', stderr = '') => setImmediate(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.emit('close', code);
      });
      if (args.includes('repos')) {
        if (!h.bot.reads) return end(1, '', 'smdb: the bot did not answer on its socket\n');
        return end(0, JSON.stringify({ success: true, repositories: h.bot.repos.map(r => ({ ...r, githubToken: r.githubToken ? '***' : null })) }));
      }
      if (h.bot.hold) await h.bot.hold;
      const body = JSON.parse(input);
      const store = () => h.bot.repos.push({ id: `r${h.bot.repos.length + 1}`, name: body.name, url: body.url.replace(/\.git$/, ''), branch: body.branch, githubToken: body.githubToken ?? null });
      switch (h.bot.mode) {
        case 'store': store(); return end(0, `${JSON.stringify({ status: 200, body: { success: true, modules: [] } })}\n`);
        case 'refuse': return end(1, `${JSON.stringify({ status: 400, body: { success: false, error: `fatal: no access with ${body.githubToken}` } })}\n`);
        case 'store-lost': store(); return end(null);
        case 'lost': return end(null);
        case 'outdated': return end(2, '', "smdb: unknown command: appstore repo-add (try 'smdb --help')\n");
      }
    });
    child.stdin = stdin;
    return { child };
  },
}));

import * as fs from 'fs';
import * as path from 'path';
import { TEST_WAIT_MS } from './wait';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { createSourceRoutes } from '../../src/webui/routes/sources';
import { getConfigFiles } from '../../src/config/configFileManager';
import type { Client } from '../../src/cli/client';
import { installBot, newInstall } from '../../src/cli/tui/api';
import { FIRST_REPOS_TIMING, runFirstReposTick, startFirstRepos, stopFirstRepos } from '../../src/instance/firstRepos';

const MARKED = 'https://example.invalid/fake/super-modular-discord-bot';
const PLAIN = 'https://example.invalid/o/other-bot';
const TOKEN = 'ghp_Sekret0123456789abcdef';
const PUBLIC = { name: 'Community', url: 'https://github.com/acme/modules', branch: 'main' };
const PRIVATE = { name: 'Private', url: 'https://github.com/acme/private.git', branch: 'dev', githubToken: TOKEN };

const wss = { clients: new Set() } as any;
const botRoutes: any[] = (createBotRoutes(wss) as any).stack;
const sourceRoutes: any[] = (createSourceRoutes(wss) as any).stack;
const answers: string[] = [];
const run = async (stack: any[], method: string, routePath: string, req: { params?: any; query?: any; body?: any } = {}) => {
  const layer = stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  if (!layer) throw new Error(`no route ${method} ${routePath}`);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; answers.push(JSON.stringify(b)); return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: {}, query: {}, body: {}, ...req }, res);
  return { status: res.statusCode, body: res.body };
};
const call = (method: string, routePath: string, req: { params?: any; query?: any; body?: any } = {}) => run(botRoutes, method, routePath, req);
const install = async (repositories: unknown[]): Promise<string> => {
  const made = await call('post', '/', { body: { sourceId: 's1', displayName: 'My Bot' } });
  expect(made.body.success, JSON.stringify(made.body)).toBe(true);
  const id = made.body.bot.id as string;
  const put = await call('put', '/:id/first-repos', { params: { id }, body: { repositories } });
  expect(put.body, JSON.stringify(put.body)).toMatchObject({ success: true });
  return id;
};
const adds = () => h.calls.filter(c => c.args.includes('repo-add'));
const reads = () => h.calls.filter(c => c.args.includes('repos'));
const waiting = (id: string) => containerManager.getBot(id)?.firstRepos ?? [];
const served = async (id: string) => (await call('get', '/')).body.bots.find((b: any) => b.id === id).firstRepos;
const registryText = () => fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8');
let t = 1_000_000_000;
const tick = (after = 30_000) => { t += after; const at = t; return runFirstReposTick(() => at); };

let logs: string[] = [];
beforeEach(() => {
  h.url = MARKED;
  h.container = 'c1';
  h.startedAt = '2026-12-22T10:00:00.000Z';
  h.calls = [];
  h.sent = [];
  h.bot = { repos: [], mode: 'store', reads: true, hold: null };
  answers.length = 0;
  logs = [];
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
  for (const d of ['bots', 'repo', 'backups', 'vault.json', 'instances.json']) fs.rmSync(path.join(h.dir, d), { recursive: true, force: true });
  fs.mkdirSync(h.repo, { recursive: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM node:20\n');
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('test 26: the repositories of the install form reach the bot once it runs', () => {
  it('one repo-add each, the body on stdin, and the record is empty after', async () => {
    const id = await install([PUBLIC, PRIVATE]);
    await tick();
    expect(adds().map(c => JSON.parse(c.input))).toEqual([PUBLIC, PRIVATE]);
    for (const c of adds()) expect([c.cmd, ...c.args]).toEqual(['docker', 'exec', '-i', 'c1', 'node', '/app/dist/cli/smdb.js', 'appstore', 'repo-add', '--stdin']);
    expect(waiting(id)).toEqual([]);
    await tick();
    expect(adds()).toHaveLength(2);
  });

  it('the token is encrypted in the record and in no argv, env value, compose file, log line, answer or push', async () => {
    const id = await install([PRIVATE]);
    expect(registryText()).not.toContain(TOKEN);
    expect(JSON.parse(registryText()).instances[id].firstRepos[0].token).toMatch(/^v2:/);
    expect(waiting(id)[0].token).toBe(TOKEN);
    const built = await containerManager.buildBot(id);
    expect(built.success, built.error).toBe(true);
    h.bot.mode = 'refuse';
    await tick();
    await call('get', '/');
    await call('get', '/:id', { params: { id } });
    expect(await served(id)).toEqual([expect.objectContaining({ name: 'Private', hasToken: true })]);
    expect((await served(id))[0]).not.toHaveProperty('token');
    h.bot.mode = 'store';
    h.startedAt = '2026-12-22T11:00:00.000Z';
    await tick();
    expect(adds()).toHaveLength(2);
    for (const c of h.calls) expect(c.args.join(' ')).not.toContain(TOKEN);
    expect(JSON.stringify(envManager.getEnvVars(id))).not.toContain(TOKEN);
    const files = (fs.readdirSync(h.dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter(f => f.isFile()).map(f => path.join(f.parentPath, f.name));
    expect(files.some(f => f.endsWith('docker-compose.yml') && f.includes(id))).toBe(true);
    for (const f of files) expect(fs.readFileSync(f, 'utf-8').includes(TOKEN), f).toBe(false);
    expect(logs.join('\n')).not.toContain(TOKEN);
    expect(logs.filter(l => l.startsWith('[Repos]'))).toHaveLength(2);
    expect(answers.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify(h.sent)).not.toContain(TOKEN);
  });

  it('nothing is sent while the bot is stopped, docker does not answer, or the start time is not read', async () => {
    const id = await install([PUBLIC]);
    h.container = null;
    await tick();
    h.container = undefined;
    await tick();
    h.container = 'c1';
    h.startedAt = null;
    await tick();
    expect(h.calls).toEqual([]);
    expect(waiting(id)).toHaveLength(1);
  });

  it('a bot with no waiting entry is not asked for its list', async () => {
    await install([]);
    await tick();
    expect(h.calls).toEqual([]);
  });

  it('a token whose key was lost is not left out of the add: nothing is sent and the ciphertext stays', async () => {
    const id = await install([PRIVATE]);
    const reg = JSON.parse(registryText());
    const lost = `v2:${Buffer.from('not a value of this key, at all, really').toString('base64')}`;
    reg.instances[id].firstRepos[0].token = lost;
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify(reg));
    await tick();
    expect(adds()).toEqual([]);
    expect(waiting(id)[0].error).toContain("can't be decrypted");
    expect(JSON.parse(registryText()).instances[id].firstRepos[0].token).toBe(lost);
  });

  it('a second pass does not start beside a running one', async () => {
    await install([PUBLIC]);
    let release!: () => void;
    h.bot.hold = new Promise<void>(r => { release = r; });
    const first = tick();
    await vi.waitFor(() => expect(adds()).toHaveLength(1), TEST_WAIT_MS);
    await tick(600_000);
    release();
    await first;
    expect(reads()).toHaveLength(1);
    expect(adds()).toHaveLength(1);
  });

  it('once started the pass runs every 30 seconds, until it is stopped', async () => {
    await install([PUBLIC]);
    h.bot.reads = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const pass = async (ms: number) => {
      vi.advanceTimersByTime(ms);
      for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
      return reads().length;
    };
    try {
      startFirstRepos();
      expect(await pass(29_999)).toBe(0);
      expect(await pass(1)).toBe(1);
      expect(await pass(29_999)).toBe(1);
      expect(await pass(1)).toBe(2);
      stopFirstRepos();
      expect(await pass(120_000)).toBe(2);
    } finally {
      stopFirstRepos();
      vi.useRealTimers();
    }
  });
});

describe('test 27: an entry is never added twice and never lost', () => {
  it('an entry the bot already has, by address and branch, is done without an add', async () => {
    h.bot.repos = [{ id: 'r1', name: 'Other name', url: 'https://github.com/acme/private', branch: 'dev', githubToken: null }];
    const id = await install([PRIVATE]);
    await tick();
    expect(adds()).toEqual([]);
    expect(waiting(id)).toEqual([]);
  });

  it('the same address on another branch is another repository', async () => {
    h.bot.repos = [{ id: 'r1', name: 'Private', url: 'https://github.com/acme/private', branch: 'main', githubToken: null }];
    await install([PRIVATE]);
    await tick();
    expect(adds()).toHaveLength(1);
  });

  it('an answer lost after the bot stored the entry adds no second one', async () => {
    const id = await install([PUBLIC]);
    h.bot.mode = 'store-lost';
    await tick();
    expect(waiting(id)).toHaveLength(1);
    expect(waiting(id)[0].error).toMatch(/^can't confirm whether the bot added it/);
    await tick();
    expect(adds()).toHaveLength(1);
    expect(h.bot.repos).toHaveLength(1);
    expect(waiting(id)).toEqual([]);
  });

  it('an unanswered add may still run in the bot: the list is read each pass, the next add waits for its limit or a restart', async () => {
    const id = await install([PUBLIC]);
    h.bot.mode = 'lost';
    await tick();
    await tick();
    await tick();
    expect(reads()).toHaveLength(3);
    expect(adds()).toHaveLength(1);
    await tick(FIRST_REPOS_TIMING.addMs);
    expect(adds()).toHaveLength(2);
    h.startedAt = '2026-12-22T11:00:00.000Z';
    h.bot.mode = 'store';
    await tick();
    expect(adds()).toHaveLength(3);
    expect(waiting(id)).toEqual([]);
  });

  it('the add is on the record before it is sent, so a manager restart during it reads that it was', async () => {
    const id = await install([PUBLIC]);
    let release!: () => void;
    h.bot.hold = new Promise<void>(r => { release = r; });
    const pass = tick();
    await vi.waitFor(() => expect(adds()).toHaveLength(1), TEST_WAIT_MS);
    expect(JSON.parse(registryText()).instances[id].firstRepos[0].sent).toEqual({ at: t, start: `c1@${h.startedAt}` });
    release();
    await pass;
  });

  it('a list that cannot be read sends nothing and keeps the entry with the cause', async () => {
    const id = await install([PUBLIC]);
    h.bot.reads = false;
    await tick();
    expect(adds()).toEqual([]);
    expect(waiting(id)[0].error).toContain('the bot did not answer on its socket');
    h.bot.reads = true;
    await tick();
    expect(waiting(id)).toEqual([]);
  });

  it("a refused entry stays with the bot's reason, its token out of it, and is tried again at the next start", async () => {
    const id = await install([PRIVATE]);
    h.bot.mode = 'refuse';
    await tick();
    expect(waiting(id)[0].error).toBe('fatal: no access with ***');
    await tick();
    await tick(600_000);
    expect(adds()).toHaveLength(1);
    h.startedAt = '2026-12-22T11:00:00.000Z';
    await tick();
    expect(adds()).toHaveLength(2);
    expect(waiting(id)).toHaveLength(1);
    h.startedAt = '2026-12-22T12:00:00.000Z';
    h.bot.mode = 'store';
    await tick();
    expect(JSON.parse(adds()[2].input).githubToken).toBe(TOKEN);
    expect(waiting(id)).toEqual([]);
  });

  it('a refused entry does not hold back the others', async () => {
    const id = await install([PRIVATE, PUBLIC]);
    h.bot.mode = 'refuse';
    await tick();
    expect(adds()).toHaveLength(2);
    expect(waiting(id).map(r => r.name)).toEqual(['Private', 'Community']);
  });

  it.each([
    ['the list cannot be read', () => { h.bot.reads = false; }, 'could not be read'],
    ['the add gets no answer', () => { h.bot.mode = 'lost'; }, "can't confirm whether the bot added it"],
  ])('a refusal of an earlier start is off the entry when %s in this one', async (_what, set, text) => {
    const id = await install([PUBLIC]);
    h.bot.mode = 'refuse';
    await tick();
    expect(waiting(id)[0].refused).toBe(`c1@${h.startedAt}`);
    h.startedAt = '2026-12-22T11:00:00.000Z';
    set();
    await tick();
    expect(waiting(id)[0].error).toContain(text);
    expect(waiting(id)[0].refused).toBeUndefined();
  });

  it('a refusal of an earlier start is off the entry while the bot works on the next add', async () => {
    const id = await install([PUBLIC]);
    h.bot.mode = 'refuse';
    await tick();
    h.startedAt = '2026-12-22T11:00:00.000Z';
    let release!: () => void;
    h.bot.hold = new Promise<void>(r => { release = r; });
    const pass = tick();
    await vi.waitFor(() => expect(adds()).toHaveLength(2), TEST_WAIT_MS);
    const during = waiting(id)[0].refused;
    release();
    await pass;
    expect(during).toBeUndefined();
    expect(waiting(id)[0].refused).toBe(`c1@${h.startedAt}`);
  });

  it('a bot whose version has no such command keeps the entry until its next start', async () => {
    const id = await install([PUBLIC]);
    h.bot.mode = 'outdated';
    await tick();
    await tick(600_000);
    expect(adds()).toHaveLength(1);
    expect(waiting(id)[0].error).toContain("bot's version");
  });

  it('F: the retry route has a refused entry tried again in the same start', async () => {
    const id = await install([PUBLIC]);
    h.bot.mode = 'refuse';
    await tick();
    const entry = waiting(id)[0].id;
    expect((await call('post', '/:id/first-repos/:entry/retry', { params: { id, entry } })).body).toEqual({ success: true });
    expect(waiting(id)[0].error).toBeUndefined();
    h.bot.mode = 'store';
    await tick();
    expect(adds()).toHaveLength(2);
    expect(waiting(id)).toEqual([]);
  });

  it('X: the drop route forgets one entry, says when an earlier try may still add it, and 404s for one that is gone', async () => {
    const id = await install([PUBLIC, PRIVATE]);
    h.bot.mode = 'lost';
    await tick();
    const [first, second] = waiting(id);
    expect((await call('delete', '/:id/first-repos/:entry', { params: { id, entry: first.id } })).body).toEqual({ success: true, maybeSent: true });
    expect(waiting(id).map(r => r.id)).toEqual([second.id]);
    expect((await call('delete', '/:id/first-repos/:entry', { params: { id, entry: first.id } })).status).toBe(404);
    expect((await call('post', '/:id/first-repos/:entry/retry', { params: { id, entry: first.id } })).status).toBe(404);
    h.bot.mode = 'refuse';
    h.startedAt = '2026-12-22T11:00:00.000Z';
    await tick();
    expect((await call('delete', '/:id/first-repos/:entry', { params: { id, entry: second.id } })).body).toEqual({ success: true, maybeSent: false });
    expect(waiting(id)).toEqual([]);
  });

  it('an entry dropped while another one is sent is not sent, and the one after it is', async () => {
    const third = { name: 'Third', url: 'https://github.com/acme/third', branch: 'main' };
    const id = await install([PUBLIC, PRIVATE, third]);
    let release!: () => void;
    h.bot.hold = new Promise<void>(r => { release = r; });
    const pass = tick();
    await vi.waitFor(() => expect(adds()).toHaveLength(1), TEST_WAIT_MS);
    await call('delete', '/:id/first-repos/:entry', { params: { id, entry: waiting(id)[1].id } });
    release();
    await pass;
    expect(adds().map(c => JSON.parse(c.input).name)).toEqual(['Community', 'Third']);
    expect(waiting(id)).toEqual([]);
  });

  it('an entry dropped during its add does not come back with its answer', async () => {
    const id = await install([PUBLIC]);
    h.bot.mode = 'refuse';
    let release!: () => void;
    h.bot.hold = new Promise<void>(r => { release = r; });
    const pass = tick();
    await vi.waitFor(() => expect(adds()).toHaveLength(1), TEST_WAIT_MS);
    await call('delete', '/:id/first-repos/:entry', { params: { id, entry: waiting(id)[0].id } });
    release();
    await pass;
    expect(waiting(id)).toEqual([]);
  });
});

describe('the install step the form sends', () => {
  it.each([
    ['no name', { ...PUBLIC, name: ' ' }, 'A module repository needs a name and an address.'],
    ['no address', { ...PUBLIC, url: '' }, 'A module repository needs a name and an address.'],
    ['a /tree/ address', { ...PUBLIC, url: 'https://github.com/acme/modules/tree/dev' }, 'has its own field'],
    ['a /blob/ address', { ...PUBLIC, url: 'https://github.com/acme/modules/blob/main/README.md' }, 'has its own field'],
    ['a login in the address', { ...PUBLIC, url: `https://${TOKEN}@github.com/acme/modules` }, 'Token field'],
  ])('%s is refused and nothing is saved', async (_what, bad, text) => {
    const id = await install([]);
    const r = await call('put', '/:id/first-repos', { params: { id }, body: { repositories: [PRIVATE, bad] } });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain(text);
    expect(r.body.error).toContain('Nothing was saved.');
    expect(r.body.error).not.toContain(TOKEN);
    expect(waiting(id)).toEqual([]);
  });

  it('the same address and branch twice is refused; a body that is no list is refused', async () => {
    const id = await install([]);
    const put = (body: unknown) => call('put', '/:id/first-repos', { params: { id }, body });
    expect((await put({ repositories: [PUBLIC, { ...PUBLIC, name: 'Again', url: `${PUBLIC.url}.git` }] })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    expect((await put({ repositories: ['x'] })).status).toBe(400);
    expect(waiting(id)).toEqual([]);
  });

  it('a retried step replaces the entries and a blank branch is main', async () => {
    const id = await install([PUBLIC]);
    await call('put', '/:id/first-repos', { params: { id }, body: { repositories: [{ ...PUBLIC, branch: '' }] } });
    expect(waiting(id)).toEqual([expect.objectContaining(PUBLIC)]);
  });

  it('an app without the mark: no mark on its form and the step is refused', async () => {
    const marked = await run(sourceRoutes, 'get', '/:id/envs', { params: { id: 's1' } });
    expect(marked.body.moduleRepos).toBe(true);
    h.url = PLAIN;
    const plain = await run(sourceRoutes, 'get', '/:id/envs', { params: { id: 's1' } });
    expect(plain.body.success).toBe(true);
    expect(plain.body).not.toHaveProperty('moduleRepos');
    const made = await call('post', '/', { body: { sourceId: 's1', displayName: 'Other' } });
    const r = await call('put', '/:id/first-repos', { params: { id: made.body.bot.id }, body: { repositories: [PUBLIC] } });
    expect(r.status).toBe(409);
    expect(waiting(made.body.bot.id)).toEqual([]);
  });
});

describe('NM93: a second try of the install form against the routes', () => {
  it('the bot holds what the second try sends, and the backend the manager set at the create', async () => {
    let configFails = true;
    const client = {
      async request(method: string, p: string, opts: { body?: any } = {}) {
        const m = /^\/api\/bots(?:\/([^/]+)\/(.+))?$/.exec(p)!;
        if (m[2] === 'config' && configFails) return { status: 500, ok: false, body: { success: false, error: 'Error: EROFS' } };
        const r = await call(method.toLowerCase(), m[2] ? `/:id/${m[2]}` : '/', { params: m[1] ? { id: m[1] } : {}, body: opts.body });
        return { status: r.status, ok: r.status < 400, body: r.body };
      },
    } as unknown as Client;
    const progress = newInstall();
    const plan = { sourceId: 's1', name: 'My Bot', configFiles: [{ path: '/app/a.json', body: '{}', enabled: true }] };
    const first = await installBot(client, { ...plan, vars: { DISCORD_TOKEN: 'tok', PREFIX: '!', OWNER: '1', DATA_BACKEND: 'file' } }, progress, () => {});
    expect(first).toMatchObject({ ok: false });
    const id = first.botId!;
    expect(envManager.getEnvVars(id)).toEqual({ DISCORD_TOKEN: 'tok', PREFIX: '!', OWNER: '1', DATA_BACKEND: 'file' });

    configFails = false;
    const repos = [{ ...PUBLIC, url: '' }];
    expect(await installBot(client, { ...plan, vars: { PREFIX: '?' }, repos }, progress, () => {})).toMatchObject({ ok: false, botId: id });
    expect(envManager.getEnvVars(id)).toEqual({ PREFIX: '?', DATA_BACKEND: 'postgres' });
    expect(containerManager.getBot(id)!.envVars).toEqual({ PREFIX: '?', DATA_BACKEND: 'postgres' });
    expect(getConfigFiles(id).map(f => f.path)).toEqual(['/app/a.json']);

    expect(await installBot(client, { ...plan, configFiles: [], vars: {} }, progress, () => {})).toMatchObject({ ok: true, botId: id });
    expect(envManager.getEnvVars(id)).toEqual({ DATA_BACKEND: 'postgres' });
    expect(getConfigFiles(id)).toEqual([]);
  });

  const direct = {
    async request(method: string, p: string, opts: { body?: any } = {}) {
      const m = /^\/api\/bots(?:\/([^/]+)\/(.+))?$/.exec(p)!;
      const r = await call(method.toLowerCase(), m[2] ? `/:id/${m[2]}` : '/', { params: m[1] ? { id: m[1] } : {}, body: opts.body });
      return { status: r.status, ok: r.status < 400, body: r.body };
    },
  } as unknown as Client;
  const file = (p: string, body = '{}') => ({ path: p, body, enabled: true });
  // A folder where the atomic write puts its .tmp file makes that write fail.
  const failWrites = (target: string) => {
    fs.mkdirSync(path.join(`${target}.tmp`, 'x'), { recursive: true });
    return () => fs.rmSync(`${target}.tmp`, { recursive: true, force: true });
  };
  const configStore = (id: string) => path.join(h.dir, 'bots', id, 'env', 'configFiles.json');

  it('a config file stored by hand between the tries stays, also at the path of a refused save', async () => {
    const plan = { sourceId: 's1', name: 'My Bot', vars: {} };
    const repos = [{ ...PUBLIC, url: '' }];
    const progress = newInstall();
    const first = await installBot(direct, { ...plan, configFiles: [file('/app/a.json')], repos }, progress, () => {});
    const id = first.botId!;
    await call('put', '/:id/config', { params: { id }, body: { files: [file('/app/a.json'), file('/app/hand.json', '{"h":1}')] } });
    expect(await installBot(direct, { ...plan, configFiles: [] }, progress, () => {})).toMatchObject({ ok: true });
    expect(getConfigFiles(id).map(f => [f.path, f.body])).toEqual([['/app/hand.json', '{"h":1}']]);

    const other = newInstall();
    other.botId = id;
    const heal = failWrites(configStore(id));
    expect(await installBot(direct, { ...plan, configFiles: [file('/app/b.json')] }, other, () => {})).toMatchObject({ ok: false });
    heal();
    await call('put', '/:id/config', { params: { id }, body: { files: [file('/app/b.json', '{"h":2}')] } });
    expect(await installBot(direct, { ...plan, configFiles: [] }, other, () => {})).toMatchObject({ ok: true });
    expect(getConfigFiles(id).map(f => [f.path, f.body])).toEqual([['/app/b.json', '{"h":2}']]);
  });

  it('a key counts as stored after a refusal only when the env store kept it', async () => {
    const plan = { sourceId: 's1', name: 'My Bot', configFiles: [] };
    const progress = newInstall();
    const id = (await installBot(direct, { ...plan, vars: {}, repos: [{ ...PUBLIC, url: '' }] }, progress, () => {})).botId!;
    let heal = failWrites(path.join(h.dir, 'instances.json'));
    expect((await installBot(direct, { ...plan, vars: { PREFIX: '!' } }, progress, () => {})).text).toContain('so nothing was saved; the env store was put back as it was');
    heal();
    await call('put', '/:id/env', { params: { id }, body: { vars: { PREFIX: 'hand' } } });
    expect(await installBot(direct, { ...plan, vars: {} }, progress, () => {})).toMatchObject({ ok: true });
    expect(envManager.getEnvVars(id)).toMatchObject({ PREFIX: 'hand' });

    heal = failWrites(path.join(h.dir, 'instances.json'));
    const restore = vi.spyOn(envManager, 'restoreStoredKeys').mockImplementation(() => { throw new Error('EROFS'); });
    expect((await installBot(direct, { ...plan, vars: { OWNER: '1' } }, progress, () => {})).text).toContain('The env save is incomplete');
    expect(envManager.getEnvVars(id)).toMatchObject({ OWNER: '1' });
    restore.mockRestore();
    heal();
    expect(await installBot(direct, { ...plan, vars: {} }, progress, () => {})).toMatchObject({ ok: true });
    expect(envManager.getEnvVars(id)).not.toHaveProperty('OWNER');
  });
});
