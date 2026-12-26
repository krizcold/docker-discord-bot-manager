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
    containerMounts: (...a: Parameters<typeof real.containerMounts>) => (h.fenced ? { ok: true as const, mounts: ['volume b1-fleet-postgres-data'] } : real.containerMounts(...a)),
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
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import { enableFleetReplication } from '../../src/instance/fleetReplication';
import { restartLine, WRITTEN_REASON } from '../../src/instance/dbImagePin';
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
    expect(stored().fleetDb.restartOwed).toBeUndefined();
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

describe('NM111 what a rewritten database service holds, and what a database start pins, applies and logs', () => {
  const TAG = 'postgres:16-alpine';
  const REASON = 'the replication settings';
  const FENCED = { fence: 'lane', retireRetry: true, handedOver: true };
  const editServices = (fn: (services: Record<string, any>) => Record<string, any> | void) => {
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services = fn(c.services) ?? c.services;
    fs.writeFileSync(composeFile(), YAML.stringify(c));
  };
  const setImage = (image: unknown) => editServices(s => { s['fleet-postgres'].image = image; });
  const record = () => containerManager.getBot(ID)!.fleetDb!;
  /** The compose and the record name no digest, and the tag names a newer build than the one the container runs. */
  const onTag = () => {
    setImage(TAG);
    setRecord({ image: undefined });
    fake.images[TAG] = { id: 'sha256:new', digests: [E_REF] };
  };
  /** Docker shows the database container on its recorded volume, which the answer names. */
  const showVolume = (): string => {
    const volume = stored().fleetDb.volume;
    const base = fake.extra;
    fake.extra = (cmd, args, stdin) => {
      if (cmd === 'docker' && args[0] === 'container' && args[1] === 'inspect' && args.some(a => a.includes('.Mounts'))) return { code: 0, out: `volume ${volume}\n`, err: '' };
      return base?.(cmd, args, stdin);
    };
    return volume;
  };

  it.each([
    ['the digest the file names when the record has none', D_REF, undefined],
    ['the digest of the record when the file names the tag', TAG, D_REF],
  ])('a rewritten database service gets %s', async (_name, inFile, inRecord) => {
    await runningBot();
    setImage(inFile);
    expect(await containerManager.writeFleetDbService(ID, { ...record(), image: inRecord })).toEqual({ success: true });
    expect(services()['fleet-postgres'].image).toBe(D_REF);
  }, 30_000);

  it('a rewritten database service whose image is not text gets the tag', async () => {
    await runningBot();
    setImage(16);
    expect(await containerManager.writeFleetDbService(ID, { ...record(), image: undefined })).toEqual({ success: true });
    expect(services()['fleet-postgres'].image).toBe(TAG);
  }, 30_000);

  it('the rewrite of the database service passes over a service with no body before it', async () => {
    await runningBot();
    editServices(({ 'fleet-postgres': db, ...rest }) => ({ ...rest, side: null, 'fleet-postgres': db }));
    expect(await containerManager.writeFleetDbService(ID, record())).toEqual({ success: true });
    expect(services()['fleet-postgres'].container_name).toBe(DB);
    expect(services().side).toBeNull();
  }, 30_000);

  it("a database started on its tag for want of a digest is named in the manager's log and in the bot's log", async () => {
    await runningBot();
    onTag();
    fake.images['sha256:old'] = { id: 'sha256:old', digests: [] };
    fake.images[TAG] = { id: 'sha256:old', digests: [] };
    fake.containers[DB].state = 'exited';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = logged();
    expect(await containerManager.startFleetDbSidecar(ID)).toMatchObject({ success: true });
    const line = `[Database] The image of ${DB} has no registry digest on this machine, so its database container is written with ${TAG} and is not pinned`;
    expect(warn.mock.calls.map(c => c[0])).toContain(line);
    expect(log).toHaveBeenCalledWith(line, 'warning');
  }, 30_000);

  it('a running database on its tag is left as it is by a start under a fence: nothing is pinned', async () => {
    h.fenced = true;
    await runningBot();
    onTag();
    const from = fake.calls.length;
    expect(await containerManager.startFleetDbSidecar(ID, FENCED)).toEqual({ success: true, fence: 'files' });
    expect(composeCalls(from, 'up')).toEqual(['up -d --no-recreate fleet-postgres']);
    expect(services()['fleet-postgres'].image).toBe(TAG);
    expect(stored().fleetDb.image).toBeUndefined();
  }, 30_000);

  it('a running database on its tag is pinned before a start under a fence that also creates it on its volume, and is not recreated', async () => {
    h.fenced = true;
    await runningBot();
    onTag();
    const dataVolume = showVolume();
    const { created } = fake.containers[DB];
    const from = fake.calls.length;
    expect(await containerManager.startFleetDbSidecar(ID, { ...FENCED, dataVolume })).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up --no-start fleet-postgres', 'up -d --no-recreate fleet-postgres']);
    expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running', created });
    expect(services()['fleet-postgres'].image).toBe(D_REF);
    expect(stored().fleetDb.image).toBe(D_REF);
  }, 30_000);

  it.each([
    ['stays owed when the database was running', 'running', 'up -d --no-recreate fleet-postgres', REASON],
    ['is met when the database was stopped', 'exited', 'up -d fleet-postgres', undefined],
  ] as const)('an owed restart after a start under a fence %s', async (_name, state, up, left) => {
    h.fenced = true;
    await runningBot();
    setRecord({ restartOwed: REASON });
    fake.containers[DB].state = state;
    const { created } = fake.containers[DB];
    const from = fake.calls.length;
    expect(await containerManager.startFleetDbSidecar(ID, FENCED)).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual([up]);
    expect(fake.containers[DB]).toMatchObject({ state: 'running', created });
    expect(stored().fleetDb.restartOwed).toBe(left);
  }, 30_000);

  it('an owed restart stays owed after a kept-data start of a database that was running', async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    const dataVolume = showVolume();
    const { created } = fake.containers[DB];
    expect(await containerManager.startFleetDbSidecar(ID, { dataVolume })).toMatchObject({ success: true });
    expect(fake.containers[DB]).toMatchObject({ state: 'running', created });
    expect(stored().fleetDb.restartOwed).toBe(REASON);
  }, 30_000);

  it('an owed restart recreates a stopped database container and says so in the bot log', async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    fake.containers[DB].state = 'exited';
    const { created } = fake.containers[DB];
    const log = logged();
    const from = fake.calls.length;
    expect(await containerManager.startFleetDbSidecar(ID)).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up -d --force-recreate fleet-postgres']);
    expect(restartLines(log)).toEqual([restartLine(DB, REASON)]);
    expect(fake.containers[DB].state).toBe('running');
    expect(fake.containers[DB].created).toBeGreaterThan(created);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);

  it('an owed restart of a database container that is gone creates it with the plain up and speaks of no restart', async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    delete fake.containers[DB];
    const log = logged();
    const from = fake.calls.length;
    expect(await containerManager.startFleetDbSidecar(ID)).toMatchObject({ success: true });
    expect(composeCalls(from, 'up')).toEqual(['up -d fleet-postgres']);
    expect(restartLines(log)).toEqual([]);
    expect(fake.containers[DB].state).toBe('running');
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);

  it("the restart line of a database start is in the manager's own log too", async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await containerManager.startFleetDbSidecar(ID)).toMatchObject({ success: true });
    expect(out.mock.calls.map(c => c[0])).toContain(`[Database] Restarting the database container ${DB} to apply ${REASON}; the bots that use it lose their connection until it answers`);
  }, 30_000);

  it('NM113: writing the service of another container leaves the database of the bot owing nothing', async () => {
    await runningBot();
    fake.containers['b1-other'] = { ...fake.containers[DB] };
    expect(await containerManager.writeFleetDbService(ID, { ...record(), containerName: 'b1-other' })).toEqual({ success: true });
    expect(Object.values(services()).map(s => s.container_name)).toContain('b1-other');
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);

  it('NM113: a database that is stopped while its service is rewritten owes the restart too', async () => {
    await runningBot();
    fake.containers[DB].state = 'exited';
    expect(await containerManager.writeFleetDbService(ID, { ...record(), password: 'another-pw' })).toEqual({ success: true });
    expect(stored().fleetDb.restartOwed).toBe('the database service written for its volume');
  }, 30_000);

  it('NM113: the sync of a changed environment passes over a service with no body before the database', async () => {
    await runningBot();
    editServices(({ 'fleet-postgres': db, ...rest }) => ({ ...rest, side: null, 'fleet-postgres': db }));
    expect(containerManager.syncComposeEnvVars(containerManager.getBot(ID)!, composeFile())).toBeNull();
    expect(services()['fleet-postgres'].container_name).toBe(DB);
  }, 30_000);

  it('NM113: a build passes over a service with no body before the database in the deployed compose', async () => {
    await runningBot();
    editServices(({ 'fleet-postgres': db, ...rest }) => ({ ...rest, side: null, 'fleet-postgres': db }));
    expect(await containerManager.buildBot(ID)).toMatchObject({ success: true });
    expect(services()['fleet-postgres'].container_name).toBe(DB);
  }, 30_000);
});

describe('NM113 what the record of a database says is owed', () => {
  const REASON = 'the replication settings';

  it('a change to a record that is gone is refused and makes no record; one to a record that is there is saved', async () => {
    await runningBot();
    expect(containerManager.updateCompanionRecord('nobody', 'fleetDb', { image: E_REF })).toBe(false);
    expect(containerManager.updateCompanionRecord(ID, 'fleetDbReplica', { image: E_REF })).toBe(false);
    expect(stored().fleetDbReplica).toBeUndefined();
    expect(containerManager.updateCompanionRecord(ID, 'fleetDb', { image: E_REF })).toBe(true);
    expect(stored().fleetDb.image).toBe(E_REF);
  }, 30_000);

  it('a value given as undefined keeps the one the record holds', async () => {
    await runningBot();
    containerManager.updateCompanionRecord(ID, 'fleetDb', { image: undefined, restartOwed: REASON });
    expect(stored().fleetDb).toMatchObject({ image: D_REF, restartOwed: REASON });
  }, 30_000);

  it('a second reason is kept beside the first, and one that is owed already is not named twice', async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    for (const time of ['first', 'second']) {
      containerManager.markRestartOwed(ID, 'fleetDb', WRITTEN_REASON);
      expect(stored().fleetDb.restartOwed, time).toBe('the replication settings and the database service written for its volume');
    }
  }, 30_000);

  it('the reasons a recreate did not apply stay owed', async () => {
    await runningBot();
    setRecord({ restartOwed: "the replication settings and the manager's 4 reserved connections and the database service written for its volume" });
    containerManager.clearOwedRestart(ID, 'fleetDb', REASON);
    expect(stored().fleetDb.restartOwed).toBe("the manager's 4 reserved connections and the database service written for its volume");
  }, 30_000);

  it("a recreate that cannot be recorded stays owed, and the manager's own log says that the next start recreates the database again", async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, ...rest) => {
      if (file.endsWith('instances.json')) throw new Error('ENOSPC');
      return write(file, ...rest);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => containerManager.clearOwedRestart(ID, 'fleetDb', REASON)).not.toThrow();
    expect(stored().fleetDb.restartOwed).toBe(REASON);
    expect(warn.mock.calls.map(c => c[0])).toEqual([`[Database] ${ID}: the database container was recreated, but that could not be recorded, so the next start recreates it again: ENOSPC`]);
  }, 30_000);
});

describe('NM111 what a start of the bot writes, applies and logs for its database', () => {
  const REASON = 'the replication settings';
  const editDatabase = (fn: (svc: Record<string, any>) => void) => {
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    fn(c.services['fleet-postgres']);
    fs.writeFileSync(composeFile(), YAML.stringify(c));
  };

  it('a Restart with nothing to change for the database succeeds while the compose cannot be written, and names what it did not apply', async () => {
    await runningBot();
    const write = storeFile.writeFileKeepingOwner;
    vi.spyOn(storeFile, 'writeFileKeepingOwner').mockImplementation((file, ...rest) => {
      if (file.endsWith('docker-compose.yml')) throw new Error('ENOSPC');
      return write(file, ...rest);
    });
    expect(await containerManager.restartBot(ID)).toMatchObject({ success: true, notApplied: ['environment variables (Error: ENOSPC)'] });
  }, 30_000);

  it("the restart line of a Restart is in the manager's own log too", async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect(out.mock.calls.map(c => c[0])).toContain(restartLine(DB, REASON));
  }, 30_000);

  it("a database that does not answer after its restart is named in the manager's own log with both reasons that stay owed", async () => {
    await runningBot();
    setRecord({ restartOwed: `${REASON} and the manager's 4 reserved connections` });
    fake.unready = [DB];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await containerManager.restartBot(ID);
    expect(warn.mock.calls.map(c => c[0])).toContain(`[Database] The database container ${DB} did not answer within 0 seconds of its start, so ${REASON} and the manager's 4 reserved connections stays owed and the next start restarts it again`);
  }, 30_000);

  it('an owed restart of a database service that is built and names no image is applied and cleared', async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    editDatabase(svc => { delete svc.image; svc.build = './db'; });
    const from = fake.calls.length;
    expect(await containerManager.restartBot(ID)).toMatchObject({ success: true });
    expect(composeCalls(from, 'up').filter(c => c.includes('--force-recreate'))).toEqual(['up -d --no-deps --force-recreate fleet-postgres']);
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);

  it('the readiness check after an owed restart names the user and the database of the record', async () => {
    await runningBot();
    setRecord({ restartOwed: REASON });
    const from = fake.calls.length;
    expect((await containerManager.restartBot(ID)).success).toBe(true);
    expect([...new Set(fake.calls.slice(from).filter(c => c.includes('pg_isready')))]).toEqual([`exec ${DB} pg_isready -h 127.0.0.1 -U smdb -d smdb`]);
  }, 30_000);

  it('a start that writes the digest of the record into the compose does not save the record again', async () => {
    await runningBot();
    editDatabase(svc => { svc.image = 'postgres:16-alpine'; });
    expect((await containerManager.stopBot(ID)).success).toBe(true);
    const write = storeFile.writeFileAtomic;
    let starting = 0;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (file.endsWith('instances.json') && JSON.parse(String(data)).instances[ID].status === 'starting' && ++starting > 1) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    expect(await containerManager.startBot(ID)).toMatchObject({ success: true });
    expect(starting).toBe(1);
    expect(services()['fleet-postgres'].image).toBe(D_REF);
  }, 30_000);
});
