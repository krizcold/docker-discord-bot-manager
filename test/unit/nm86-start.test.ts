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
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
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
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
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
import * as containerManager from '../../src/docker/containerManager';
import { composeCalls, fake } from './nm72-fake';
import { DB } from './nm72-bot';
import { buildBench } from './nm86-bot';

const { stored, services, botCompose, repoFile, reset, runningBot, builtImages } = buildBench(h);
const removed = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('rmi '));
const upsOf = (from: number, service: string) => composeCalls(from, 'up').filter(c => c.split(' ').includes(service));
const other = { id: 'sha256:other', digests: [], labels: { 'dbm.bot': 'b2', 'dbm.commit': 'a'.repeat(40) } };

beforeEach(reset);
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
});
