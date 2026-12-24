import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM72: a change the manager means to make reaches a running database container through a recorded reason, applied
// once by the next start: Enable's restart-only settings, a newer definition version, a rewritten database service.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm72-owed-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), fenced: false };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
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
    volumeState: (v: string) => (h.fenced ? 'exists' : real.volumeState(v)),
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
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/fleetJoin', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetJoin')>()), sendAddresses: async () => ({ state: 'applied' }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => {
  const real = await o<typeof import('../../src/instance/fleetBackup')>();
  const layers = { readOnly: true, hba: true, readOnlyOwner: 'lane', ownerFile: 'lane', hbaOwner: 'lane' };
  return {
    ...real,
    fenceStartWarning: async () => null,
    writeStartFence: async (...a: Parameters<typeof real.writeStartFence>) => (h.fenced ? null : real.writeStartFence(...a)),
    fenceLayers: async (...a: Parameters<typeof real.fenceLayers>) => (h.fenced ? layers : real.fenceLayers(...a)),
  };
});

import * as fs from 'fs';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import { enableFleetReplication } from '../../src/instance/fleetReplication';
import { restartLine } from '../../src/instance/dbImagePin';
import { composeCalls, fake } from './nm72-fake';
import { botFiles, DB, D_REF, E_REF } from './nm72-bot';
import { rolesReadAnswer } from './roles-fake';
import { FIXTURE_KEY, FIXTURE_PEM } from './join-fake';

const ID = 'aaaaaaaa-0000-4000-8000-0000000000b1';
const { stored, services, composeFile, setRecord, reset, runningBot } = botFiles(h, ID);

/** The psql and openssl answers of nm5-l5-j-enable.test.ts's fake: a set-up database that takes Enable. */
function databaseAnswers(): void {
  fake.extra = (cmd, args, stdin) => {
    if (cmd === 'openssl') {
      fs.writeFileSync(args[args.indexOf('-keyout') + 1], FIXTURE_KEY);
      fs.writeFileSync(args[args.indexOf('-out') + 1], FIXTURE_PEM);
      return { code: 0, out: '', err: '' };
    }
    if (cmd !== 'docker' || args[0] !== 'exec' || args.includes('pg_isready')) return undefined;
    const text = `${args.join(' ')} ${stdin}`;
    const read = rolesReadAnswer(text);
    if (read !== null) return { code: 0, out: read, err: '' };
    if (text.includes('cat /var/lib/postgresql/data/server.crt')) return { code: 0, out: FIXTURE_PEM, err: '' };
    if (text.includes("WHERE line LIKE '%")) return { code: 0, out: '0\n', err: '' };
    if (text.includes('FROM pg_roles WHERE rolname')) return { code: 0, out: '1\n', err: '' };
    if (text.includes("current_setting('ssl')")) return { code: 0, out: 'on|||4096MB\n', err: '' };
    if (text.includes("to_regclass('smdb_manager.addresses') IS NULL")) return { code: 0, out: '[]\n', err: '' };
    return { code: 0, out: '', err: '' };
  };
}

const logged = () => vi.spyOn(containerManager.getBotLogCollector(ID), 'addLog');
const restartLines = (spy: ReturnType<typeof logged>) => spy.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Database] Restarting the database container'));

beforeEach(() => {
  reset();
  h.fenced = false;
  databaseAnswers();
  vi.restoreAllMocks();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM72 the owed restart', () => {
  it('Enable records it; the next Restart recreates the database once, logs why, and clears it; the one after does not', async () => {
    await runningBot();
    const r = await enableFleetReplication(containerManager.getBot(ID)!, 'main.invalid', 15432);
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ success: true, restartRequired: true });
    expect(stored().fleetDb.restartOwed).toBe('the replication settings');
    const before = fake.containers[DB].created;
    const log = logged();
    const from = fake.calls.length;
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect(composeCalls(from, 'up').filter(c => c.includes('--force-recreate'))).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(restartLines(log)).toEqual([restartLine(DB, 'the replication settings and the replication port 15432, opened')]);
    expect(fake.containers[DB].created).toBeGreaterThan(before);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
    const again = fake.containers[DB].created;
    const at = fake.calls.length;
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect(composeCalls(at, 'up').filter(c => c.includes('--force-recreate'))).toEqual([]);
    expect(fake.containers[DB].created).toBe(again);
  }, 30_000);

  it('a definition version older than this release recreates once; a record with none takes it with no restart', async () => {
    await runningBot();
    setRecord({ definitionVersion: undefined });
    const keep = fake.containers[DB].created;
    let from = fake.calls.length;
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect(composeCalls(from, 'up').filter(c => c.includes('--force-recreate'))).toEqual([]);
    expect(fake.containers[DB].created).toBe(keep);
    expect(stored().fleetDb.definitionVersion).toBe(1);
    setRecord({ definitionVersion: 0 });
    const log = logged();
    from = fake.calls.length;
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect(composeCalls(from, 'up').filter(c => c.includes('--force-recreate'))).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(restartLines(log)).toEqual([`[Database] Restarting the database container ${DB} to apply the manager's database settings changed in this release; the bots that use it lose their connection until it answers`]);
    expect(stored().fleetDb.definitionVersion).toBe(1);
    expect(fake.containers[DB].created).toBeGreaterThan(keep);
  }, 30_000);

  it('a rewritten database service is owed and applied by the database start alone, and a start with nothing owed leaves a running one', async () => {
    await runningBot();
    expect((await containerManager.stopBot(ID)).success).toBe(true);
    expect((await containerManager.startFleetDbSidecar(ID)).success).toBe(true);
    const created = fake.containers[DB].created;
    let from = fake.calls.length;
    expect((await containerManager.startFleetDbSidecar(ID)).success).toBe(true);
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-recreate fleet-postgres']);
    expect(fake.containers[DB].created).toBe(created);
    const db = containerManager.getBot(ID)!.fleetDb!;
    expect((await containerManager.writeFleetDbService(ID, { ...db, password: 'another-pw' })).success).toBe(true);
    expect(stored().fleetDb.restartOwed).toBe('the database service written for its volume');
    from = fake.calls.length;
    expect((await containerManager.startFleetDbSidecar(ID)).success).toBe(true);
    expect(composeCalls(from, 'up')).toEqual(['up -d --force-recreate fleet-postgres']);
    expect(fake.containers[DB].created).toBeGreaterThan(created);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);

  it('a compose still on the tag is pinned to the running image before an owed restart, so the recreate keeps D while the tag names E', async () => {
    await runningBot();
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services['fleet-postgres'].image = 'postgres:16-alpine';
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    setRecord({ image: undefined });
    fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [E_REF] };
    expect((await enableFleetReplication(containerManager.getBot(ID)!, 'main.invalid', 15432)).success).toBe(true);
    const before = fake.containers[DB].created;
    const from = fake.calls.length;
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect(composeCalls(from, 'up').filter(x => x.includes('--force-recreate'))).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(fake.containers[DB].created).toBeGreaterThan(before);
    expect(fake.containers[DB].imageId).toBe('sha256:old');
    expect(services()['fleet-postgres'].image).toBe(D_REF);
    expect(stored().fleetDb.image).toBe(D_REF);
  }, 30_000);

  it('the database start alone pins a compose still on the tag before it applies an owed restart', async () => {
    await runningBot();
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services['fleet-postgres'].image = 'postgres:16-alpine';
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    setRecord({ image: undefined, restartOwed: 'the replication settings' });
    fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [E_REF] };
    const from = fake.calls.length;
    expect((await containerManager.startFleetDbSidecar(ID)).success).toBe(true);
    expect(composeCalls(from, 'up')).toEqual(['up -d --force-recreate fleet-postgres']);
    expect(fake.containers[DB].imageId).toBe('sha256:old');
    expect(services()['fleet-postgres'].image).toBe(D_REF);
    expect(stored().fleetDb).toMatchObject({ image: D_REF });
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);

  it('the database start alone pins a compose still on the tag before it starts a stopped container that owes nothing, plain and under a fence', async () => {
    for (const fence of [undefined, 'lane']) {
      reset();
      h.fenced = fence !== undefined;
      databaseAnswers();
      await runningBot();
      const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
      c.services['fleet-postgres'].image = 'postgres:16-alpine';
      fs.writeFileSync(composeFile(), YAML.stringify(c));
      setRecord({ image: undefined });
      fake.containers[DB].state = 'exited';
      fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [E_REF] };
      const from = fake.calls.length;
      const r = await containerManager.startFleetDbSidecar(ID, fence ? { fence, retireRetry: true, handedOver: true } : {});
      expect(r).toMatchObject(fence ? { success: true, fence: 'held' } : { success: true });
      expect(composeCalls(from, 'up')).toEqual(['up -d fleet-postgres']);
      expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running' });
      expect(services()['fleet-postgres'].image).toBe(D_REF);
      expect(stored().fleetDb.image).toBe(D_REF);
    }
  }, 60_000);

  it('the kept-data start pins a compose still on the tag before it creates and starts a stopped container on the recorded volume', async () => {
    await runningBot();
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services['fleet-postgres'].image = 'postgres:16-alpine';
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    setRecord({ image: undefined });
    fake.containers[DB].state = 'exited';
    fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [E_REF] };
    const volume = stored().fleetDb.volume;
    const base = fake.extra;
    fake.extra = (cmd, args, stdin) => {
      if (cmd === 'docker' && args[0] === 'container' && args[1] === 'inspect' && args.some(a => a.includes('.Mounts'))) return { code: 0, out: `volume ${volume}\n`, err: '' };
      return base?.(cmd, args, stdin);
    };
    const from = fake.calls.length;
    expect(await containerManager.startFleetDbSidecar(ID, { dataVolume: volume })).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up --no-start fleet-postgres', 'up -d fleet-postgres']);
    expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running' });
    expect(services()['fleet-postgres'].image).toBe(D_REF);
    expect(stored().fleetDb.image).toBe(D_REF);
  }, 30_000);

  it('the database start refuses and starts nothing when docker does not say whether the database container runs, owed or not', async () => {
    for (const owed of ['the replication settings', undefined]) {
      reset();
      databaseAnswers();
      await runningBot();
      const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
      c.services['fleet-postgres'].image = 'postgres:16-alpine';
      fs.writeFileSync(composeFile(), YAML.stringify(c));
      setRecord({ image: undefined, restartOwed: owed });
      fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [E_REF] };
      const base = fake.extra;
      fake.extra = (cmd, args, stdin) => {
        if (cmd === 'docker' && args[0] === 'container' && args[1] === 'inspect' && args.includes('{{.State.Status}}')) return { code: 1, out: '', err: 'Cannot connect to the Docker daemon' };
        return base?.(cmd, args, stdin);
      };
      const from = fake.calls.length;
      expect(await containerManager.startFleetDbSidecar(ID)).toEqual({ success: false, error: 'docker did not say whether the database container runs, so nothing was started' });
      expect(composeCalls(from, 'up')).toEqual([]);
      expect(fake.calls.slice(from).filter(x => x.startsWith('image ') || x.includes(' image '))).toEqual([]);
      expect(services()['fleet-postgres'].image).toBe('postgres:16-alpine');
      expect(stored().fleetDb.image).toBeUndefined();
      expect(stored().fleetDb.restartOwed).toBe(owed);
    }
  }, 60_000);

  it('an owed restart stays owed when the recreated database does not answer, and the next start applies it again', async () => {
    await runningBot();
    expect((await enableFleetReplication(containerManager.getBot(ID)!, 'main.invalid', 15432)).success).toBe(true);
    fake.unready = [DB];
    const log = logged();
    let from = fake.calls.length;
    await containerManager.restartBot(ID);
    expect(composeCalls(from, 'up').filter(x => x.includes('--force-recreate'))).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(stored().fleetDb.restartOwed).toBe('the replication settings');
    expect(log.mock.calls.map(x => String(x[0])).filter(l => l.startsWith(`[Database] The database container ${DB} did not answer`))).toEqual([`[Database] The database container ${DB} did not answer within 0 seconds of its start, so the replication settings stays owed and the next start restarts it again`]);
    fake.unready = [];
    from = fake.calls.length;
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect(composeCalls(from, 'up').filter(x => x.includes('--force-recreate'))).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);

  it('NM100: a compose service key with shell characters never reaches the command line; the default key is used', async () => {
    for (const key of ['fleet-postgres;id', '$(id)fleet-postgres']) {
      reset();
      databaseAnswers();
      await runningBot();
      const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
      c.services[key] = c.services['fleet-postgres'];
      delete c.services['fleet-postgres'];
      fs.writeFileSync(composeFile(), YAML.stringify(c));
      const from = fake.calls.length;
      const r = await containerManager.startFleetDbSidecar(ID);
      expect(composeCalls(from, 'up'), key).toEqual(['up -d --no-recreate fleet-postgres']);
      expect(r, key).toMatchObject({ success: false, error: expect.stringContaining('no such service: fleet-postgres') });
    }
  }, 60_000);

  it('NM100: an image that is not text in the compose is left to docker, and the stopped database is still started', async () => {
    await runningBot();
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services['fleet-postgres'].image = 16;
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    fake.containers[DB].state = 'exited';
    const from = fake.calls.length;
    expect(await containerManager.startFleetDbSidecar(ID)).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up -d fleet-postgres']);
  }, 30_000);

  it('NM110: a service with no body in the compose does not hide the key of the database service after it', async () => {
    await runningBot();
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    const { 'fleet-postgres': db, ...rest } = c.services;
    c.services = { side: null, ...rest, 'fleet-postgres-replica': db };
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    const from = fake.calls.length;
    const r = await containerManager.startFleetDbSidecar(ID);
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-recreate fleet-postgres-replica']);
    expect(r).toMatchObject({ success: true });
  }, 30_000);

  it('a restart owed while the database container is gone is cleared by the start that creates it, with no second recreate', async () => {
    await runningBot();
    expect((await containerManager.stopBot(ID)).success).toBe(true);
    setRecord({ restartOwed: 'the replication settings' });
    const from = fake.calls.length;
    expect((await containerManager.startBot(ID)).success).toBe(true);
    expect(composeCalls(from, 'up').filter(c => c.includes('--force-recreate'))).toEqual([]);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);
});
