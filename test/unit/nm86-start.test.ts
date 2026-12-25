import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM86: the start that applies a build recreates the services the manager built with fresh anonymous volumes, leaves
// the database container as it is, and then removes the images no compose names. Delete removes every image of the bot.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm86-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, realCheck: false };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    verifyComposeProjectRunning: async (name: string, _limit?: number, _settle?: number, ...more: any[]) => (h.realCheck ? (real.verifyComposeProjectRunning as any)(name, 1100, 50, ...more) : { allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => {
    if (h.fetchError) throw new Error(h.fetchError);
    return { hasUpdates: false, behindBy: 0 };
  };
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://reader:s3cret-token@github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as casaosApi from '../../src/casaos/api';
import * as configFileManager from '../../src/config/configFileManager';
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import { composeCalls, fake } from './nm72-fake';
import { DB } from './nm72-bot';
import { buildBench } from './nm86-bot';

const { stored, services, botCompose, deployedCompose, repoFile, reset, writeBot, runningBot, touched, builtImages } = buildBench(h);
const removed = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('rmi '));
const upsOf = (from: number, service: string) => composeCalls(from, 'up').filter(c => c.split(' ').includes(service));
const other = { id: 'sha256:other', digests: [], labels: { 'dbm.bot': 'b2', 'dbm.commit': 'a'.repeat(40) } };

beforeEach(() => { reset(); h.realCheck = false; });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each(['docker', 'casaos'] as const)('NM86 an Update that builds (%s mode)', (mode) => {
  it('one up of the app with fresh anonymous volumes, none of the database, whose container stays; the old image goes after it', async () => {
    h.mode = mode;
    await runningBot();
    fake.images['b2-b2-app:2026-12-01T00-00-00-000Z'] = other;
    fake.images['b1-b1:latest'] = { id: 'sha256:before', digests: [] };
    const db = fake.containers[DB];
    const app = fake.containers['b1-app-1'];
    const old = services().app.image;
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    const calls = fake.calls.slice(from);
    expect(['rm', 'stop', 'down'].flatMap(s => composeCalls(from, s))).toEqual([]);
    expect(upsOf(from, 'app')).toEqual(['up -d --no-deps --renew-anon-volumes --remove-orphans app']);
    expect(composeCalls(from, 'up').filter(c => c.includes('--renew-anon-volumes') && !c.endsWith(' app'))).toEqual([]);
    expect(fake.containers[DB]).toBe(db);
    expect(db.state).toBe('running');
    expect(fake.containers['b1-app-1']).toMatchObject({ image: services().app.image, state: 'running' });
    expect(fake.containers['b1-app-1'].anon).not.toBe(app.anon);
    expect(services().app.image).not.toBe(old);
    expect(removed(from).sort()).toEqual(['rmi b1-b1:latest', `rmi ${old}`].sort());
    expect(calls.findIndex(c => c === `rmi ${old}`)).toBeGreaterThan(calls.findIndex(c => c.includes('--renew-anon-volumes')));
    expect(builtImages()).toEqual([services().app.image]);
    expect(fake.images['b2-b2-app:2026-12-01T00-00-00-000Z']).toBe(other);
    expect(stored()).toMatchObject({ status: 'running', lastBuiltCommit: 'b'.repeat(40) });
    expect(stored().pendingApply).toBeUndefined();
  }, 40_000);

  it('an app without a database: the built services come up with the flag, after the service one of them needs and before the others, which come up without it', async () => {
    h.mode = mode;
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    depends_on:\n      - cache\n  worker:\n    build: .\n  cache:\n    image: redis:7\n  other:\n    image: redis:7\n');
    await runningBot(false);
    const before = structuredClone(fake.containers);
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    const ups = composeCalls(from, 'up');
    expect(ups.slice(0, 2)).toEqual(['up -d --no-deps --remove-orphans cache', 'up -d --no-deps --renew-anon-volumes --remove-orphans app worker']);
    expect(ups).toHaveLength(3);
    expect(ups[2]).toMatch(/^up -d --remove-orphans /);
    expect(ups[2].split(' ')).toContain('other');
    for (const n of ['app', 'worker', 'cache']) expect(ups[2].split(' ')).not.toContain(n);
    expect(fake.containers['b1-cache-1'].anon).toBe(before['b1-cache-1'].anon);
    for (const n of ['b1-app-1', 'b1-worker-1']) expect(fake.containers[n].anon).not.toBe(before[n].anon);
  }, 40_000);
});

describe('NM86 the up of a start', () => {
  const THREE = 'services:\n  app:\n    build: .\n    depends_on:\n      - cache\n  cache:\n    image: redis:7\n';

  it('a bot with a database and a service the manager did not build: only the built one gets the flag', async () => {
    repoFile('docker-compose.yml', THREE);
    await runningBot();
    const cache = fake.containers['b1-cache-1'];
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual([
      'up -d --no-deps --no-recreate fleet-postgres', 'up -d --no-deps --remove-orphans cache', 'up -d --no-deps --renew-anon-volumes --remove-orphans app',
    ]);
    expect(fake.containers['b1-cache-1']).toBe(cache);
  }, 40_000);

  it('a project with no container yet comes up whole, so its services start in their own order', async () => {
    repoFile('docker-compose.yml', THREE);
    await runningBot(false);
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up -d --remove-orphans']);
  }, 40_000);

  const SIBLING = `${THREE}  other:\n    image: redis:7\n`;
  const stopAll = () => { for (const c of Object.values(fake.containers)) c.state = 'exited'; };
  const edit = (change: (services: Record<string, any>) => void) => {
    const doc = YAML.parse(fs.readFileSync(deployedCompose(), 'utf-8'));
    change(doc.services);
    fs.writeFileSync(deployedCompose(), YAML.stringify(doc));
  };

  it('NM137: a service with no body that the app needs is asked of compose, whose answer is the error of the start', async () => {
    await runningBot(false);
    stopAll();
    edit((s) => { s.app.depends_on = ['ghost']; s.ghost = null; });
    const from = fake.calls.length;
    const r = await containerManager.startBot('b1');
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-deps --remove-orphans ghost']);
    expect(r).toMatchObject({ success: false, error: expect.stringContaining('Docker compose up failed') });
  }, 40_000);

  it('NM137: a depends_on entry with no body still brings that service up before the app', async () => {
    repoFile('docker-compose.yml', THREE);
    await runningBot(false);
    stopAll();
    edit((s) => { s.app.depends_on = { cache: null }; });
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-deps --remove-orphans cache', 'up -d --no-deps --renew-anon-volumes --remove-orphans app']);
  }, 40_000);

  it('NM137: an empty deployed compose is left to compose to answer for', async () => {
    await runningBot(false);
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    fs.writeFileSync(deployedCompose(), '');
    const from = fake.calls.length;
    await containerManager.startBot('b1');
    expect(composeCalls(from, 'up')).toEqual(['up -d --remove-orphans']);
  }, 40_000);

  it('NM137: the start of a bot with no built service does not list the containers of the project', async () => {
    const listings = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('ps -a ') && c.includes('{{.Names}}\t{{.State}}'));
    await runningBot(false);
    stopAll();
    const control = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(listings(control)).toHaveLength(1);
    reset();
    writeBot(false);
    fs.writeFileSync(botCompose(), 'services:\n  app:\n    image: redis:7\n');
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up -d --remove-orphans']);
    expect(listings(from)).toEqual([]);
  }, 40_000);

  it('NM137: a first start that brings the app up in one call leaves every pull to that call', async () => {
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n  other:\n    image: redis:7\n    pull_policy: always\n');
    await runningBot();
    expect(composeCalls(0, 'pull')).toEqual([]);
    expect(composeCalls(0, 'up')).toEqual(['up -d --no-deps --no-recreate fleet-postgres', 'up -d --no-deps --remove-orphans app other']);
  }, 40_000);

  it('NM137: when docker answers for no image, the image the manager built is not asked of a registry', async () => {
    repoFile('docker-compose.yml', SIBLING);
    await runningBot(false);
    stopAll();
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect' ? { code: 1, out: '', err: 'no answer' } : undefined);
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'pull')).toEqual(['pull --policy missing cache other']);
  }, 40_000);

  it('NM137: compose is asked for the resolved image names only when an image has a variable', async () => {
    repoFile('docker-compose.yml', THREE);
    await runningBot(false);
    stopAll();
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'config')).toEqual([]);
    stopAll();
    edit((s) => { s.cache.image = 'redis:${TAG:-7}'; });
    const again = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(composeCalls(again, 'config')).toHaveLength(1);
  }, 40_000);

  it('NM137: on CasaOS only the last of several calls checks the project', async () => {
    h.mode = 'casaos';
    repoFile('docker-compose.yml', SIBLING);
    await runningBot(false);
    stopAll();
    const deploy = vi.spyOn(casaosApi, 'deployApp');
    try {
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
      expect(deploy.mock.calls.map(c => [c[4]?.services, c[4]?.verify])).toEqual([[['cache'], false], [['app'], false], [['other', 'status-page'], true]]);
    } finally {
      deploy.mockRestore();
    }
  }, 40_000);

  it('NM144: a Start of a running bot with nothing to apply is refused and touches no container', async () => {
    await runningBot(false);
    const app = fake.containers['b1-app-1'];
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toEqual({ success: false, error: 'Bot is already running' });
    expect(touched(from)).toEqual([]);
    expect(fake.containers['b1-app-1']).toBe(app);
    expect(stored().status).toBe('running');
  }, 40_000);

  const PAIR = 'services:\n  app:\n    build: .\n  cache:\n    image: redis:7\n';

  it.each([
    ['ipc', 'service:cache'], ['pid', 'service:cache'], ['links', ['cache:db']], ['volumes_from', ['cache:ro']],
  ])('NM144: a service the app needs by %s comes up before the app', async (key, value) => {
    repoFile('docker-compose.yml', PAIR);
    await runningBot(false);
    stopAll();
    edit((s) => { s.app[key] = value; });
    const from = fake.calls.length;
    const r = await containerManager.startBot('b1');
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-deps --remove-orphans cache', 'up -d --no-deps --renew-anon-volumes --remove-orphans app']);
    expect(r).toMatchObject({ success: true });
  }, 40_000);

  it.each([
    ['a container whose name holds service:', 'container:service:cache'],
    ['a value with a line break at its end', 'service:cache\n'],
  ])('NM144: an ipc that names no service leaves the app first: %s', async (_name, value) => {
    repoFile('docker-compose.yml', PAIR);
    await runningBot(false);
    stopAll();
    edit((s) => { s.app.ipc = value; });
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-deps --renew-anon-volumes --remove-orphans app', 'up -d --remove-orphans cache']);
  }, 40_000);
});

describe.each(['docker', 'casaos'] as const)('NM86 a built service that needs another service (%s mode)', (mode) => {
  const VPN = 'services:\n  app:\n    build: .\n    network_mode: service:vpn\n  vpn:\n    image: redis:7\n  other:\n    image: redis:7\n';
  const stopAll = () => { for (const c of Object.values(fake.containers)) c.state = 'exited'; };
  const flagged = (up: string) => up.includes('--renew-anon-volumes');
  const position = (from: number, service: string) => composeCalls(from, 'up').findIndex(c => c.split(' ').includes(service));

  it.each([false, true])('after a reboot left every container exited, Start brings up the service whose network it joins first (database: %s)', async (database) => {
    h.mode = mode;
    repoFile('docker-compose.yml', VPN);
    await runningBot(database);
    stopAll();
    const vpn = fake.containers['b1-vpn-1'].anon;
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    const ups = composeCalls(from, 'up');
    expect(position(from, 'vpn')).toBeGreaterThanOrEqual(0);
    expect(position(from, 'vpn')).toBeLessThan(position(from, 'app'));
    expect(position(from, 'app')).toBeLessThan(position(from, 'other'));
    expect(ups.filter(flagged)).toEqual(['up -d --no-deps --renew-anon-volumes --remove-orphans app']);
    expect(fake.containers['b1-vpn-1'].anon).toBe(vpn);
    expect(Object.values(fake.containers).map(c => c.state)).not.toContain('exited');
  }, 40_000);

  it('a chain through another built service comes up in the order of its needs', async () => {
    h.mode = mode;
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    depends_on:\n      vpn:\n        condition: service_started\n  vpn:\n    image: redis:7\n    network_mode: service:base\n  base:\n    build: .\n');
    await runningBot(false);
    stopAll();
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    const ups = composeCalls(from, 'up');
    const order = ['base', 'vpn', 'app'].map(s => position(from, s));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(3);
    expect(order.map(i => flagged(ups[i]))).toEqual([true, false, true]);
  }, 40_000);

  it('an Update that adds a service the app joins starts it before the app', async () => {
    h.mode = mode;
    await runningBot(false);
    repoFile('docker-compose.yml', VPN);
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(position(from, 'vpn')).toBeLessThan(position(from, 'app'));
    expect(fake.containers['b1-app-1']).toMatchObject({ image: services().app.image, state: 'running' });
  }, 40_000);
});

describe.each(['docker', 'casaos'] as const)('NM86 a built service that waits for a condition (%s mode)', (mode) => {
  const stopAll = () => { for (const c of Object.values(fake.containers)) c.state = 'exited'; };
  const compose = (condition: string, cacheEnv = 'a') => `services:
  app:
    build: .
    depends_on:
      cache:
        condition: ${condition}
  cache:
    image: redis:7
    environment:
      MODE: ${cacheEnv}
  other:
    image: redis:7
`;
  /** What each start must have done: nothing early, the app on fresh volumes, no other volume renewed. */
  const checkStarted = (before: typeof fake.containers) => {
    expect(fake.early).toEqual([]);
    expect(fake.containers['b1-app-1']).toMatchObject({ image: services().app.image, state: 'running' });
    expect(fake.containers['b1-app-1'].anon).not.toBe(before['b1-app-1'].anon);
    for (const n of Object.keys(before).filter(k => k !== 'b1-app-1')) expect([n, fake.containers[n]?.anon]).toEqual([n, before[n].anon]);
  };
  const begin = () => { fake.started = []; fake.early = []; return structuredClone(fake.containers); };

  it.each([false, true])('service_healthy: after a reboot the app starts once the service is healthy (database: %s)', async (database) => {
    h.mode = mode;
    fake.health.cache = 'late';
    repoFile('docker-compose.yml', compose('service_healthy'));
    await runningBot(database);
    stopAll();
    const before = begin();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    checkStarted(before);
    expect(fake.started.filter(s => s === 'cache' || s === 'app')).toEqual(['cache', 'app']);
  }, 40_000);

  it('service_healthy: an Update that changes the service too waits for the new one, which keeps its anonymous volume; a database that differs from its file is not recreated', async () => {
    h.mode = mode;
    fake.health.cache = 'late';
    repoFile('docker-compose.yml', compose('service_healthy'));
    await runningBot();
    repoFile('docker-compose.yml', compose('service_healthy', 'b'));
    const db = fake.containers[DB];
    db.def = JSON.stringify({ ...JSON.parse(db.def), mem_limit: '1g' });
    const before = begin();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    checkStarted(before);
    expect(fake.containers['b1-cache-1'].created).not.toBe(before['b1-cache-1'].created);
    expect(fake.containers[DB]).toBe(db);
    expect(db.state).toBe('running');
  }, 40_000);

  it.each([false, true])('service_healthy: a service that never becomes healthy fails the start with compose\'s reason, and the app is not started (database: %s)', async (database) => {
    h.mode = mode;
    fake.health.cache = 'late';
    repoFile('docker-compose.yml', compose('service_healthy'));
    await runningBot(database);
    stopAll();
    fake.health.cache = 'never';
    begin();
    const r = await containerManager.startBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('dependency failed to start: container b1-cache-1 is unhealthy');
    expect(fake.started).not.toContain('app');
    expect(fake.early).toEqual([]);
  }, 40_000);

  it.each([false, true])('service_completed_successfully: the app starts after the service ended, which runs once (database: %s)', async (database) => {
    h.mode = mode;
    fake.oneShot.cache = 0;
    repoFile('docker-compose.yml', compose('service_completed_successfully'));
    await runningBot(database);
    const before = begin();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    checkStarted(before);
    expect(fake.started.filter(s => s === 'cache' || s === 'app')).toEqual(['cache', 'app']);
  }, 40_000);

  it('service_completed_successfully: a service that ends with an error fails the start with its exit code', async () => {
    h.mode = mode;
    fake.oneShot.cache = 0;
    repoFile('docker-compose.yml', compose('service_completed_successfully'));
    await runningBot(false);
    fake.oneShot.cache = 3;
    begin();
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('service "cache" didn\'t complete successfully: exit 3');
    expect(fake.started).not.toContain('app');
  }, 40_000);

  it.each([
    ['a built service waits for a built one, which waits for a pulled one', 'worker', '    build: .', 'cache', '    image: redis:7'],
    ['a built service waits for a pulled one, which waits for a built one', 'cache', '    image: redis:7', 'worker', '    build: .'],
  ] as const)('a chain: %s', async (_name, mid, midImage, last, lastImage) => {
    h.mode = mode;
    fake.health = { cache: 'late', worker: 'late' };
    const waits = (s: string) => `    depends_on:\n      ${s}:\n        condition: service_healthy\n`;
    repoFile('docker-compose.yml', `services:\n  app:\n    build: .\n${waits(mid)}  ${mid}:\n${midImage}\n${waits(last)}  ${last}:\n${lastImage}\n`);
    await runningBot();
    stopAll();
    const before = begin();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(fake.early).toEqual([]);
    expect(fake.started.filter(s => ['app', 'worker', 'cache'].includes(s))).toEqual([last, mid, 'app']);
    for (const n of ['b1-app-1', 'b1-worker-1']) expect(fake.containers[n].anon).not.toBe(before[n].anon);
    expect(fake.containers['b1-cache-1'].anon).toBe(before['b1-cache-1'].anon);
  }, 40_000);

  it('a condition on the database itself is waited for as well, and the database is not recreated', async () => {
    h.mode = mode;
    fake.health['fleet-postgres'] = 'late';
    await runningBot();
    const doc = YAML.parse(fs.readFileSync(deployedCompose(), 'utf-8'));
    doc.services.app.depends_on = { 'fleet-postgres': { condition: 'service_healthy' } };
    fs.writeFileSync(deployedCompose(), YAML.stringify(doc));
    const db = fake.containers[DB];
    begin();
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(fake.early).toEqual([]);
    expect(fake.containers['b1-app-1'].state).toBe('running');
    expect(fake.containers[DB]).toBe(db);
  }, 40_000);
});

describe.each(['docker', 'casaos'] as const)('NM86 an image the start has to pull (%s mode)', (mode) => {
  const compose = (condition: string, image: string, policy = '') => `services:
  app:
    build: .
    depends_on:
      cache:
        condition: ${condition}
  cache:
    image: redis:7
  other:
    image: ${image}
${policy ? `    pull_policy: ${policy}\n` : ''}`;
  const served = { id: 'sha256:redis8', digests: [] };

  it.each(['service_healthy', 'service_started'])('%s: one that cannot be pulled fails the start before the app is touched', async (condition) => {
    h.mode = mode;
    fake.health.cache = 'late';
    repoFile('docker-compose.yml', compose(condition, 'redis:7'));
    await runningBot(false);
    repoFile('docker-compose.yml', compose(condition, 'redis:8'));
    const app = fake.containers['b1-app-1'];
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('redis:8');
    expect(fake.containers['b1-app-1']).toBe(app);
    expect(app.state).toBe('running');
  }, 40_000);

  it('one the registry has is pulled before the first up, and an image that is here is not asked for', async () => {
    h.mode = mode;
    repoFile('docker-compose.yml', compose('service_started', 'redis:7'));
    await runningBot(false);
    repoFile('docker-compose.yml', compose('service_started', 'redis:8'));
    fake.registry['redis:8'] = served;
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'pull')).toEqual(['pull --policy missing other']);
    const calls = fake.calls.slice(from).filter(c => c.startsWith('compose ')).map(c => (/ (pull|up) /.exec(c) ?? [])[1]);
    expect(calls.indexOf('pull')).toBeLessThan(calls.indexOf('up'));
    expect(fake.containers['b1-other-1']).toMatchObject({ image: 'redis:8', state: 'running' });
    fake.offline = true;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
  }, 40_000);

  it('a service with a pull policy of its own is pulled by that policy', async () => {
    h.mode = mode;
    fake.registry['redis:7'] = served;
    repoFile('docker-compose.yml', compose('service_started', 'redis:7', 'always'));
    await runningBot(false);
    fake.offline = true;
    const app = fake.containers['b1-app-1'];
    const from = fake.calls.length;
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(false);
    expect(composeCalls(from, 'pull')).toEqual(['pull other']);
    expect(fake.containers['b1-app-1']).toBe(app);
  }, 40_000);

  it.each([['redis', ''], ['redis:latest', ''], ['redis', 'missing'], ['redis:latest', 'if_not_present'], ['redis:${TAG:-latest}', '']])('%s that is here is not asked for, and its container stays (pull_policy: "%s")', async (image, policy) => {
    h.mode = mode;
    const name = image.replace('${TAG:-latest}', 'latest');
    fake.images[name] = { id: 'sha256:here', digests: [] };
    repoFile('docker-compose.yml', compose('service_started', image, policy));
    await runningBot(false);
    const sibling = fake.containers['b1-other-1'];
    fake.registry[name] = served;
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(fake.containers['b1-other-1']).toBe(sibling);
    fake.offline = true;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(fake.containers['b1-other-1']).toBe(sibling);
    expect(composeCalls(from, 'pull')).toEqual([]);
  }, 40_000);

  it('an image docker gives no answer for is left to compose to look for', async () => {
    h.mode = mode;
    repoFile('docker-compose.yml', compose('service_started', 'redis:7'));
    await runningBot(false);
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'image' && args[args.length - 1] === 'redis:7' ? { code: 1, out: '', err: 'invalid reference format' } : undefined);
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'pull')).toEqual([expect.stringMatching(/^pull --policy missing cache other( |$)/)]);
  }, 40_000);

  it('when compose does not answer what a variable resolves to, the image is left to compose to look for', async () => {
    h.mode = mode;
    fake.images['redis:8'] = { id: 'sha256:here', digests: [] };
    repoFile('docker-compose.yml', compose('service_started', 'redis:${TAG:-8}'));
    await runningBot(false);
    fake.extra = (cmd, args) => (cmd === 'docker' && args.includes('config') ? { code: 1, out: '', err: 'no answer' } : undefined);
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'pull')).toEqual(['pull --policy missing other']);
  }, 40_000);

  it('NM137: a service with a pull policy of its own whose image is not here is pulled by that policy alone', async () => {
    h.mode = mode;
    fake.registry['redis:7'] = served;
    repoFile('docker-compose.yml', compose('service_started', 'redis:7', 'always'));
    await runningBot(false);
    repoFile('docker-compose.yml', compose('service_started', 'redis:8', 'always'));
    fake.registry['redis:8'] = served;
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'pull')).toEqual(['pull other']);
  }, 40_000);
});

describe('NM86 a service that has done its work', () => {
  const compose = 'services:\n  app:\n    build: .\n    depends_on:\n      schema:\n        condition: service_completed_successfully\n  schema:\n    image: redis:7\n';

  it.each(['docker', 'casaos'] as const)('the check after the start accepts one that another service awaits and that ended with 0, and the old image goes (%s mode)', async (mode) => {
    h.mode = mode;
    fake.oneShot.schema = 0;
    repoFile('docker-compose.yml', compose);
    await runningBot(false);
    h.realCheck = true;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(fake.containers['b1-schema-1'].state).toBe('exited');
    expect(stored().lastUpdate.result).toBe('updated');
    expect(builtImages()).toEqual([services().app.image]);
  }, 40_000);

  it('the check still counts one that ended with an error, and one that nothing awaits', async () => {
    fake.oneShot.schema = 0;
    repoFile('docker-compose.yml', compose);
    await runningBot(false);
    h.realCheck = true;
    const check = (awaited: string[]) => (dockerClient.verifyComposeProjectRunning as any)('b1', 0, 0, awaited);
    expect(await check([])).toMatchObject({ allRunning: false, problems: ['b1-schema-1: exited (Exited (0) 2 seconds ago)'] });
    fake.containers['b1-schema-1'].exitCode = 3;
    expect(await check(['schema'])).toMatchObject({ allRunning: false, problems: ['b1-schema-1: exited (Exited (3) 2 seconds ago)'] });
  }, 40_000);

  it.each(['docker', 'casaos'] as const)('NM137: the check after a start names a container that ended with 0 unless another service awaits its completion (%s mode)', async (mode) => {
    h.mode = mode;
    fake.oneShot.schema = 0;
    fake.health.cache = 'late';
    const waits = '    depends_on:\n      schema:\n        condition: service_completed_successfully\n      cache:\n        condition: service_healthy\n';
    repoFile('docker-compose.yml', `services:\n  app:\n    build: .\n${waits}  schema:\n    image: redis:7\n  cache:\n    image: redis:7\n  other:\n    image: redis:7\n`);
    await runningBot(false);
    h.realCheck = true;
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'ps' && args.some(a => a.startsWith('{{.Names}}|{{.State}}|{{.Status}}'))) {
        for (const n of ['b1-cache-1', 'b1-other-1']) Object.assign(fake.containers[n], { state: 'exited', exitCode: 0 });
      }
      return undefined;
    };
    const r = await containerManager.restartBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('b1-cache-1: exited (Exited (0) 2 seconds ago)');
    expect(r.error).toContain('b1-other-1: exited (Exited (0) 2 seconds ago)');
    expect(r.error).not.toContain('b1-schema-1');
  }, 40_000);
});

it('NM111: on CasaOS, a start after a reboot that also owes the database a restart checks the project only once the app is up', async () => {
  h.mode = 'casaos';
  await runningBot();
  const file = `${h.dir}/instances.json`;
  const registry = JSON.parse(fs.readFileSync(file, 'utf-8'));
  registry.instances.b1.fleetDb.restartOwed = 'the replication settings';
  fs.writeFileSync(file, JSON.stringify(registry));
  for (const c of Object.values(fake.containers)) c.state = 'exited';
  h.realCheck = true;
  const from = fake.calls.length;
  expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
  expect(composeCalls(from, 'up').filter(c => c.includes('--force-recreate'))).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
}, 40_000);

it('NM111: an up of named services with no flags asks docker for those services alone', async () => {
  await runningBot(false);
  const from = fake.calls.length;
  const r = await casaosApi.deployApp('b1', botCompose(), undefined, undefined, { services: ['app'] });
  expect(composeCalls(from, 'up')).toEqual(['up -d app']);
  expect(r).toEqual({ success: true });
}, 40_000);

it('NM113: in docker mode, an up of named services with no flags asks docker for those services alone', async () => {
  await runningBot(false);
  const from = fake.calls.length;
  await dockerClient.composeUp(botCompose(), 'b1', undefined, { services: ['app'] });
  expect(composeCalls(from, 'up')).toEqual(['up -d app']);
}, 40_000);

describe('NM86 the limit on a CasaOS start', () => {
  it.each([['service_started', undefined], ['service_healthy', 30 * 60_000]] as const)('with %s every call has the limit %s', async (condition, limit) => {
    h.mode = 'casaos';
    fake.health.cache = 'late';
    repoFile('docker-compose.yml', `services:\n  app:\n    build: .\n    depends_on:\n      cache:\n        condition: ${condition}\n  cache:\n    image: redis:7\n`);
    const deploy = vi.spyOn(casaosApi, 'deployApp');
    await runningBot(false);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(deploy.mock.calls.length).toBeGreaterThan(1);
    expect([...new Set(deploy.mock.calls.map(c => c[3]))]).toEqual([limit]);
    deploy.mockRestore();
  }, 40_000);
});

describe('NM86 the image pass', () => {
  const extra = (name: string) => { fake.images[name] = { id: `sha256:${name}`, digests: [], labels: { 'dbm.bot': 'b1' } }; };

  it('an image a container still uses stays, is logged, and does not fail the start; the next start removes it', async () => {
    await runningBot();
    extra('b1-b1-app:2026-01-01T00-00-00-000Z');
    fake.containers.stray = { ...fake.containers['b1-app-1'], project: 'elsewhere', image: 'b1-b1-app:2026-01-01T00-00-00-000Z', imageId: 'sha256:b1-b1-app:2026-01-01T00-00-00-000Z' };
    const log = vi.spyOn(containerManager.getBotLogCollector('b1'), 'addLog');
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(fake.images['b1-b1-app:2026-01-01T00-00-00-000Z']).toBeDefined();
    expect(log.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Images]') && l.includes('stray is using its referenced image'))).toHaveLength(1);
    log.mockRestore();
    delete fake.containers.stray;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(builtImages()).toEqual([services().app.image]);
    expect(fake.calls.filter(c => /^rmi .*(-f|--force)\b/.test(c))).toEqual([]);
  }, 40_000);

  it('an image someone else named stays, though it has the label, after an Update and after Delete', async () => {
    await runningBot();
    const old = services().app.image;
    const theirs = ['keep/custom:1', 'mybot-custom:1', 'keep/b1-b1:good', 'b1-b1:good'];
    for (const name of theirs) extra(name);
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(fake.images[old]).toBeUndefined();
    expect(Object.keys(fake.images)).toEqual(expect.arrayContaining(theirs));
    const last = services().app.image;
    expect(await containerManager.deleteBot('b1', true, true)).toBe(true);
    expect(fake.images[last]).toBeUndefined();
    expect(Object.keys(fake.images)).toEqual(expect.arrayContaining(theirs));
  }, 40_000);

  it.each(['docker does not list the images', 'a compose file cannot be read', 'a compose file names no services'] as const)('removes nothing when %s', async (why) => {
    await runningBot();
    extra('b1-b1-app:2026-01-01T00-00-00-000Z');
    if (why === 'docker does not list the images') fake.silent = ['images'];
    else {
      h.mode = 'casaos';
      await containerManager.buildBot('b1');
      fs.writeFileSync(botCompose(), why === 'a compose file cannot be read' ? 'services: [unclosed' : 'name: b1\n');
    }
    const from = fake.calls.length;
    const log = vi.spyOn(containerManager.getBotLogCollector('b1'), 'addLog');
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(removed(from)).toEqual([]);
    expect(log.mock.calls.filter(c => String(c[0]).startsWith('[Images] The images of earlier builds were not checked ('))).toHaveLength(1);
    log.mockRestore();
  }, 40_000);

  const STAMPED = '2026-01-01T00-00-00-000Z';
  const OLD = `b1-b1-app:${STAMPED}`;
  /** A restart that succeeds: where its docker calls begin, and what it wrote about images in the bot's log. */
  const restartLogged = async () => {
    const log = vi.spyOn(containerManager.getBotLogCollector('b1'), 'addLog');
    const from = fake.calls.length;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    const lines = log.mock.calls.filter(c => String(c[0]).startsWith('[Images]')).map(c => [c[0], c[1]]);
    log.mockRestore();
    return { from, lines };
  };

  it.each([`keep/b1-b1-app:${STAMPED}`, `registry.local:5000/b1-b1-app:${STAMPED}`, `b1-b1-app:${STAMPED}-good`, `mybot-custom:${STAMPED}`])('an image with a build\'s stamp in a name the manager did not give stays: %s', async (name) => {
    await runningBot(false);
    extra(name);
    const { from, lines } = await restartLogged();
    expect(fake.images[name]).toBeDefined();
    expect(removed(from)).toEqual([]);
    expect(lines).toEqual([]);
  }, 40_000);

  it('a removed image is named in the console and in the bot\'s log', async () => {
    await runningBot(false);
    extra(OLD);
    const out = vi.spyOn(console, 'log');
    const { lines } = await restartLogged();
    const printed = out.mock.calls.map(c => c[0]);
    out.mockRestore();
    expect(lines).toEqual([[`[Images] Removed the image ${OLD} of an earlier build`, 'info']]);
    expect(printed).toContain(`[ContainerManager] b1: Removed the image ${OLD} of an earlier build`);
  }, 40_000);

  it.each([
    ['the list of the images', () => { fake.silent = ['images']; }],
    ['the image without a stamp', () => { fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'image' && args[args.length - 1] === 'b1-b1:latest' ? { code: 1, out: '', err: 'Cannot connect to the Docker daemon' } : undefined); }],
  ])('removes nothing and says docker did not list them when docker gives no answer about %s', async (_what, arrange) => {
    await runningBot(false);
    extra(OLD);
    arrange();
    const { from, lines } = await restartLogged();
    expect(removed(from)).toEqual([]);
    expect(lines).toEqual([['[Images] The images of earlier builds were not checked (docker did not list them); the next start tries again', 'warning']]);
  }, 40_000);

  it.each([['is empty', ''], ['has services without a value', 'services:\n'], ['has a text as its services', 'services: none\n']])('removes nothing and names the compose file that %s', async (_what, body) => {
    h.mode = 'casaos';
    await runningBot(false);
    extra(OLD);
    fs.writeFileSync(botCompose(), body);
    const { from, lines } = await restartLogged();
    expect(removed(from)).toEqual([]);
    expect(lines).toEqual([[`[Images] The images of earlier builds were not checked (${botCompose()} names no services); the next start tries again`, 'warning']]);
  }, 40_000);

  it('removes nothing and says nothing when no compose file is left at the end of the start', async () => {
    await runningBot(false);
    extra(OLD);
    fake.onUp = () => fs.rmSync(botCompose(), { force: true });
    const { from, lines } = await restartLogged();
    expect(fs.existsSync(botCompose())).toBe(false);
    expect(removed(from)).toEqual([]);
    expect(fake.images[OLD]).toBeDefined();
    expect(lines).toEqual([]);
  }, 40_000);

  it('a compose service without a body does not keep the image of an earlier build', async () => {
    h.mode = 'casaos';
    await runningBot(false);
    extra(OLD);
    fs.writeFileSync(botCompose(), 'services:\n  side:\n');
    const { from, lines } = await restartLogged();
    expect(removed(from)).toEqual([`rmi ${OLD}`]);
    expect(lines).toEqual([[`[Images] Removed the image ${OLD} of an earlier build`, 'info']]);
    expect(builtImages()).toEqual([services().app.image]);
  }, 40_000);

  it('an image docker refuses to remove without a text is logged with no reason given', async () => {
    await runningBot(false);
    extra(OLD);
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'rmi' ? { code: 1, out: '', err: '\n' } : undefined);
    const { lines } = await restartLogged();
    expect(lines).toEqual([[`[Images] Docker did not remove the image ${OLD} of an earlier build (no reason given); the next start tries again`, 'warning']]);
  }, 40_000);
});

describe('NM86 Delete', () => {
  it('removes every image labelled for the bot by its exact name, and no other bot\'s', async () => {
    await runningBot();
    await containerManager.buildBot('b1');
    fake.images['b2-b2-app:2026-12-01T00-00-00-000Z'] = other;
    const names = builtImages();
    expect(names).toHaveLength(2);
    const from = fake.calls.length;
    expect(await containerManager.deleteBot('b1', true, true)).toBe(true);
    expect(removed(from).sort()).toEqual(names.map(n => `rmi ${n}`).sort());
    expect(builtImages()).toEqual([]);
    expect(fake.images['b2-b2-app:2026-12-01T00-00-00-000Z']).toBe(other);
  }, 40_000);

  it('keeps the instance and names the image docker refused to remove', async () => {
    await runningBot();
    await containerManager.buildBot('b1');
    const image = services().app.image;
    fake.containers.stray = { ...fake.containers['b1-app-1'], project: 'elsewhere', image, imageId: fake.images[image].id };
    await expect(containerManager.deleteBot('b1', true, true)).rejects.toThrow(`image ${image}`);
    expect(stored()).toBeDefined();
    expect(builtImages()).toEqual([image]);
    delete fake.containers.stray;
    expect(await containerManager.deleteBot('b1', true, true)).toBe(true);
    expect(builtImages()).toEqual([]);
  }, 40_000);

  it('does not end while docker cannot list the images', async () => {
    await runningBot();
    fake.silent = ['images'];
    await expect(containerManager.deleteBot('b1', true, true)).rejects.toThrow('unverifiable, docker did not answer');
    expect(stored()).toBeDefined();
  }, 40_000);

  /** Docker's answer for the seed helpers Delete looks for by name: none is there. */
  const noHelpers = (args: string[]) => (args[0] === 'inspect' && args.length === 2 ? { code: 1, out: '', err: `Error: No such object: ${args[1]}` } : undefined);
  const refusal = () => containerManager.deleteBot('b1', true, true).then(() => null, (e: Error) => e.message);

  it('the console names each image Delete removes', async () => {
    await runningBot();
    await containerManager.buildBot('b1');
    const names = builtImages();
    expect(names).toHaveLength(2);
    const out = vi.spyOn(console, 'log');
    expect(await containerManager.deleteBot('b1', true, true)).toBe(true);
    const lines = out.mock.calls.map(c => String(c[0]));
    out.mockRestore();
    expect(lines.filter(l => l.startsWith('[ContainerManager] Removing image ')).sort()).toEqual(names.map(n => `[ContainerManager] Removing image ${n}...`).sort());
  }, 40_000);

  it('an image docker refused to remove is named as still present, with docker\'s reason as the step error', async () => {
    await runningBot();
    await containerManager.buildBot('b1');
    const image = services().app.image;
    fake.containers.stray = { ...fake.containers['b1-app-1'], project: 'elsewhere', image, imageId: fake.images[image].id };
    fake.extra = (_cmd, args) => noHelpers(args);
    expect(await refusal()).toBe(`Bot b1 uninstall incomplete - still present: image ${image}\nStep errors:\n  - image ${image}: Error response from daemon: conflict: unable to remove repository reference "${image}" (must force) - container stray is using its referenced image`);
  }, 40_000);

  it('an image docker refused to remove without a text has "docker rmi reported failure" as its step error', async () => {
    await runningBot();
    const image = services().app.image;
    fake.extra = (_cmd, args) => (args[0] === 'rmi' ? { code: 1, out: '', err: '\n' } : noHelpers(args));
    expect(await refusal()).toBe(`Bot b1 uninstall incomplete - still present: image ${image}\nStep errors:\n  - image ${image}: docker rmi reported failure`);
  }, 40_000);

  it('says docker did not list the images, and asks it to remove none, while docker cannot list them', async () => {
    await runningBot();
    fake.silent = ['images'];
    fake.extra = (_cmd, args) => noHelpers(args);
    const from = fake.calls.length;
    expect(await refusal()).toBe('Bot b1 uninstall incomplete - still present: the images built for this bot (unverifiable, docker did not answer)\nStep errors:\n  - images: docker did not list the images built for this bot');
    expect(removed(from)).toEqual([]);
  }, 40_000);
});

describe('NM86 what a start, a build, a Stop and a Restart leave behind', () => {
  const logged = () => containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);
  const owedRestart = { op: 'restart', id: 'r1', wasRunning: true, startedAt: '2026-12-22T00:00:00.000Z' };
  const patchRecord = (patch: Record<string, unknown>) => {
    const file = path.join(h.dir, 'instances.json');
    const reg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    Object.assign(reg.instances.b1, patch);
    fs.writeFileSync(file, JSON.stringify(reg));
  };

  it('NM137: a docker mode start does not look at a CasaOS compose left from before', async () => {
    await runningBot(false);
    expect(await containerManager.stopBot('b1')).toEqual({ success: true });
    const image = services().app.image;
    const left = path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml');
    fs.mkdirSync(path.dirname(left), { recursive: true });
    fs.writeFileSync(left, fs.readFileSync(botCompose(), 'utf-8').split(image).join('b1-b1:2026-01-01T00-00-00-000Z'));
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
    expect(fake.containers['b1-app-1']).toMatchObject({ image, state: 'running' });
  }, 40_000);

  it('NM137: a build whose config file mounts cannot be recorded says so in the bot\'s log', async () => {
    writeBot(false);
    const record = vi.spyOn(configFileManager, 'setBuiltMounts').mockImplementation(() => { throw new Error('ENOSPC'); });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
      expect(logged().filter(l => l === '' || l.startsWith('[Config] Warning'))).toEqual(["[Config] Warning: could not record the config file mounts of this build (Error: ENOSPC); the next start can't confirm they are current"]);
    } finally {
      record.mockRestore();
    }
  }, 40_000);

  it('NM137: a build that cannot remove the mounts record of the build before says so in the bot\'s log', async () => {
    writeBot(false);
    const record = vi.spyOn(configFileManager, 'setBuiltMounts').mockImplementation(() => { throw new Error('ENOSPC'); });
    const clear = vi.spyOn(configFileManager, 'clearBuiltMounts').mockImplementation(() => { throw new Error('EACCES'); });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
      expect(logged()).toContain('[Config] Warning: the record of the build before could not be removed (Error: EACCES); the next start may compare the config file mounts with it');
    } finally {
      clear.mockRestore();
      record.mockRestore();
    }
  }, 40_000);

  it('NM137: a Stop that worked ends a start still owed, so the next Update does not start the bot', async () => {
    await runningBot(false);
    patchRecord({ lane: { ...owedRestart, ended: true } });
    expect(await containerManager.stopBot('b1')).toEqual({ success: true });
    expect(stored().lane).toBeUndefined();
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual([]);
  }, 40_000);

  it('NM137: the log says that a Restart the manager\'s own restart cut is run again', async () => {
    await runningBot(false);
    patchRecord({ lane: { ...owedRestart, interrupted: true, resumed: true } });
    expect(await containerManager.restartBot('b1', { resume: true })).toMatchObject({ success: true });
    expect(logged().filter(l => l.startsWith('[Resume]'))).toEqual(['[Resume] A restart of the manager cut this restart, so it is run again']);
  }, 40_000);

  it('NM137: a cut Restart that is refused when it is run again leaves the bot running', async () => {
    await runningBot(false);
    patchRecord({
      lane: { ...owedRestart, interrupted: true, resumed: true },
      maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null },
    });
    const from = fake.calls.length;
    expect(await containerManager.restartBot('b1', { resume: true })).toEqual({ success: false, error: containerManager.OFF_START_REFUSAL });
    expect(touched(from)).toEqual([]);
    expect(fake.containers['b1-app-1'].state).toBe('running');
  }, 40_000);
});
