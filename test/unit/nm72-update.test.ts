import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM72: an Update or Restart of a bot that hosts a managed database leaves that database's container running, and the
// build pins its image by digest. The real containerManager, dockerClient and casaos/api run; docker is nm72-fake.ts.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm72-update-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos' };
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
    buildImage: async () => {},
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
    imageState: async () => 'present',
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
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
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo,
    readSourceHead: async () => h.head,
    fetchSourceHeld,
    fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { answer, composeCalls, DIGEST_D, DIGEST_E, fake, resetFake } from './nm72-fake';
import { COMPANION_URL, FLEET_DB, SMDB } from './migrate-fake';

const DB = FLEET_DB.containerName;
const registryPath = () => path.join(h.dir, 'instances.json');
const stored = (): any => JSON.parse(fs.readFileSync(registryPath(), 'utf-8')).instances.b1;
const composeFile = () => (h.mode === 'casaos'
  ? path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml')
  : path.join(h.dir, 'bots', 'b1', 'docker-compose.yml'));
const services = (): Record<string, any> => YAML.parse(fs.readFileSync(composeFile(), 'utf-8')).services;

function writeBot(over: Record<string, unknown> = {}): void {
  fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
  fs.writeFileSync(registryPath(), JSON.stringify({ instances: { b1: {
    id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
    envVars: { DATA_BACKEND: 'postgres' }, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
    fleetDb: { ...FLEET_DB, password: 'pw' }, ...over,
  } } }));
  envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: COMPANION_URL });
}

/** The bot built and started with the tag unpinned, its database service moved to the key an adopted copy keeps. */
async function runningBot(key = 'fleet-postgres-replica'): Promise<void> {
  fake.images['postgres:16-alpine'] = { id: 'sha256:old', digests: [] };
  writeBot();
  expect((await containerManager.buildBot('b1')).success).toBe(true);
  const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
  expect(c.services['fleet-postgres'].image).toBe('postgres:16-alpine');
  if (key !== 'fleet-postgres') {
    c.services[key] = c.services['fleet-postgres'];
    delete c.services['fleet-postgres'];
    for (const s of Object.values(c.services) as any[]) if (Array.isArray(s.depends_on)) s.depends_on = s.depends_on.map((x: string) => (x === 'fleet-postgres' ? key : x));
    fs.writeFileSync(composeFile(), YAML.stringify(c));
  }
  expect((await containerManager.startBot('b1')).success).toBe(true);
  expect(fake.containers[DB]).toMatchObject({ service: key, imageId: 'sha256:old', state: 'running' });
  // The image the database runs gains its registry digest; the tag then moves to another build.
  fake.images.old = { id: 'sha256:old', digests: [`postgres@sha256:${DIGEST_D}`] };
  fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [`postgres@sha256:${DIGEST_E}`] };
}

/** The app's services, the database's left out: the app service, and on CasaOS its status page too. */
const appKey = () => {
  const keys = Object.keys(services()).filter(k => services()[k].container_name !== DB);
  expect(keys[0]).toBe('app');
  return keys.join(' ');
};

beforeEach(() => {
  resetFake();
  h.mode = 'docker';
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.rmSync(path.join(h.dir, 'DATA'), { recursive: true, force: true });
  fs.rmSync(registryPath(), { force: true });
  fs.mkdirSync(path.join(h.repo, '.git'), { recursive: true });
  fs.rmSync(path.join(h.repo, 'package.json'), { force: true });
  fs.writeFileSync(path.join(h.repo, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n');
  fs.writeFileSync(path.join(h.repo, 'Dockerfile'), 'FROM node:20\n');
  containerManager.START_DB_READY.deadlineMs = 200;
  containerManager.START_DB_READY.pauseMs = 1;
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each(['docker', 'casaos'] as const)('NM72 Update of a running bot that hosts its database (%s mode)', (mode) => {
  it('removes no container, recreates only the app, keeps the database container, and pins the image the database runs', async () => {
    h.mode = mode;
    await runningBot();
    const db = { ...fake.containers[DB] };
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(true);
    const calls = fake.calls.slice(from).filter(c => c.startsWith('compose '));
    expect(calls.filter(c => / down( |$)/.test(c))).toEqual([]);
    const [app, ...notBuilt] = appKey().split(' ');
    expect(composeCalls(from, 'rm')).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([
      'up -d --no-deps --no-recreate fleet-postgres-replica', `up -d --no-deps --renew-anon-volumes --remove-orphans ${app}`,
      ...(notBuilt.length > 0 ? [`up -d --no-deps --remove-orphans ${notBuilt.join(' ')}`] : []),
    ]);
    expect(calls.some(c => c.includes('--force-recreate'))).toBe(false);
    expect(services()['fleet-postgres-replica'].image).toBe(`postgres@sha256:${DIGEST_D}`);
    expect(services()['fleet-postgres']).toBeUndefined();
    expect(stored().fleetDb.image).toBe(`postgres@sha256:${DIGEST_D}`);
    expect(fake.containers[DB]).toEqual(db);
    expect(fake.containers[DB].state).toBe('running');
  }, 30_000);

  it('Restart removes only the app and starts it again; the database container stays', async () => {
    h.mode = mode;
    await runningBot('fleet-postgres');
    const db = { ...fake.containers[DB] };
    const from = fake.calls.length;
    expect((await containerManager.restartBot('b1')).success).toBe(true);
    const app = appKey();
    expect(composeCalls(from, 'rm')).toEqual([`rm -s -f ${app}`]);
    expect(composeCalls(from, 'down')).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-deps --no-recreate fleet-postgres', `up -d --no-deps --remove-orphans ${app}`]);
    expect(fake.containers[DB]).toEqual(db);
  }, 30_000);
});

describe('NM72 the lanes that stay as they were', () => {
  it('Stop still takes the whole project down, database included, and Start brings the database up first', async () => {
    await runningBot('fleet-postgres');
    const from = fake.calls.length;
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    expect(composeCalls(from, 'down')).toEqual(['down']);
    expect(fake.containers[DB]).toBeUndefined();
    const at = fake.calls.length;
    expect((await containerManager.startBot('b1')).success).toBe(true);
    expect(composeCalls(at, 'up')).toEqual(['up -d --no-deps --no-recreate fleet-postgres', `up -d --no-deps --remove-orphans ${appKey()}`]);
    expect(fake.containers[DB].state).toBe('running');
  }, 30_000);

  it('a bot with no database the manager wrote keeps the whole-project up and down', async () => {
    writeBot({ fleetDb: undefined, envVars: {} });
    envManager.setEnvVars('b1', { DATA_BACKEND: 'file' });
    expect((await containerManager.buildBot('b1')).success).toBe(true);
    expect((await containerManager.startBot('b1')).success).toBe(true);
    const from = fake.calls.length;
    expect((await containerManager.restartBot('b1')).success).toBe(true);
    expect(composeCalls(from, 'down')).toEqual(['down']);
    expect(composeCalls(from, 'up')).toEqual(['up -d --remove-orphans']);
  }, 30_000);

  it('a database the generated compose holds (mongo here) is kept and pinned by its own repository', async () => {
    fs.rmSync(path.join(h.repo, 'docker-compose.yml'));
    fs.writeFileSync(path.join(h.repo, 'package.json'), JSON.stringify({ name: 'g', dependencies: { mongodb: '6.0.0' } }));
    writeBot({ fleetDb: undefined, envVars: {}, sourceUrl: 'https://github.com/x/generated-bot' });
    envManager.setEnvVars('b1', {});
    fake.images['mongo:7'] = { id: 'sha256:m1', digests: [] };
    expect((await containerManager.buildBot('b1')).success).toBe(true);
    expect(services().mongo).toMatchObject({ image: 'mongo:7', labels: { 'managed-by': 'discord-bot-manager', 'service-type': 'database', 'dbm.definition-version': '1' } });
    const name = services().mongo.container_name;
    expect((await containerManager.startBot('b1')).success).toBe(true);
    fake.images.m1 = { id: 'sha256:m1', digests: [`mongo@sha256:${DIGEST_D}`] };
    fake.images['mongo:7'] = { id: 'sha256:m2', digests: [`mongo@sha256:${DIGEST_E}`] };
    const db = { ...fake.containers[name] };
    expect(db.state).toBe('running');
    const from = fake.calls.length;
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(true);
    expect(composeCalls(from, 'rm')).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-deps --no-recreate mongo', 'up -d --no-deps --renew-anon-volumes --remove-orphans bot']);
    expect(services().mongo.image).toBe(`mongo@sha256:${DIGEST_D}`);
    expect(services().mongo.labels['dbm.definition-version']).toBe('1');
    expect(fake.containers[name]).toEqual(db);
  }, 30_000);

  it('a database whose image has no registry digest is written with the tag, logged, and still not recreated', async () => {
    await runningBot('fleet-postgres');
    fake.images.old = { id: 'sha256:old', digests: [] };
    fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [] };
    const db = { ...fake.containers[DB] };
    const log = vi.spyOn(containerManager.getBotLogCollector('b1'), 'addLog');
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(true);
    expect(services()['fleet-postgres'].image).toBe('postgres:16-alpine');
    expect(stored().fleetDb.image).toBeUndefined();
    expect(log.mock.calls.map(c => c[0])).toContain(`[Database] The image of ${DB} has no registry digest on this machine, so its database container is written with postgres:16-alpine and is not pinned`);
    expect(fake.containers[DB]).toEqual(db);
  }, 30_000);
});

describe('NM100 what the bot log says of a Restart', () => {
  const logged = () => {
    const log = vi.spyOn(containerManager.getBotLogCollector('b1'), 'addLog');
    return () => log.mock.calls.map(c => c[0]);
  };
  /** Docker compose prints `line` when it runs `sub`; the fake still does the work. */
  const prints = (sub: string, line: string) => {
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && args.includes(sub) ? (answer(args), { code: 0, out: `${line}\n`, err: '' }) : undefined);
  };

  it('one app service and one database: the line names both in the singular', async () => {
    await runningBot('fleet-postgres');
    const texts = logged();
    expect((await containerManager.restartBot('b1')).success).toBe(true);
    expect(texts()).toContain(`[Stop] Removing the bot's containers (app); the database container ${DB} keeps running`);
  }, 30_000);

  it('two app services and two databases: the line lists each with a comma, in the plural', async () => {
    await runningBot('fleet-postgres');
    fake.images['mongo:7'] = { id: 'sha256:m1', digests: [] };
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services.cache = { image: 'redis:7' };
    c.services.mongo = { image: 'mongo:7', container_name: 'b1-mongo', labels: { 'managed-by': 'discord-bot-manager', 'service-type': 'database' } };
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    const texts = logged();
    expect((await containerManager.restartBot('b1')).success).toBe(true);
    expect(texts()).toContain(`[Stop] Removing the bot's containers (app, cache); the database containers ${DB}, b1-mongo keep running`);
  }, 30_000);

  it('CasaOS: the output of the removal that keeps the database reaches the log', async () => {
    h.mode = 'casaos';
    await runningBot('fleet-postgres');
    prints('rm', 'Container b1-app Removed');
    const texts = logged();
    expect((await containerManager.restartBot('b1')).success).toBe(true);
    expect(texts()).toContain('[Compose] Container b1-app Removed');
  }, 30_000);

  it('CasaOS: the output of the whole-project down of a bot with no database reaches the log', async () => {
    h.mode = 'casaos';
    writeBot({ fleetDb: undefined, envVars: {} });
    envManager.setEnvVars('b1', { DATA_BACKEND: 'file' });
    expect((await containerManager.buildBot('b1')).success).toBe(true);
    expect((await containerManager.startBot('b1')).success).toBe(true);
    prints('down', 'Network b1_default Removed');
    const texts = logged();
    expect((await containerManager.restartBot('b1')).success).toBe(true);
    expect(texts()).toContain('[Compose] Network b1_default Removed');
  }, 30_000);
});

// A file mode says nothing on Windows.
it.skipIf(process.platform === 'win32')('NM100: a start of a docker-image bot makes its compose readable by the manager account only', async () => {
  writeBot({ sourceType: 'docker-image', imageRef: 'example/bot:1', fleetDb: undefined, envVars: {} });
  envManager.setEnvVars('b1', { DATA_BACKEND: 'file' });
  fs.writeFileSync(composeFile(), YAML.stringify({ services: { app: { image: 'example/bot:1' } } }));
  fs.chmodSync(composeFile(), 0o644);
  expect((await containerManager.startBot('b1')).success).toBe(true);
  expect(fs.statSync(composeFile()).mode & 0o777).toBe(0o600);
}, 30_000);
