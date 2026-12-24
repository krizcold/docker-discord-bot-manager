import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM72: the lanes that write a database service outside a build keep the pin: an adopted copy keeps its image and
// service key, a standby is written with its recorded or resolved digest, and an attached database with the resolved one.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm72-lanes-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), refuseSave: null as string | null };
});

vi.mock('../../src/config/storeFile', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/storeFile')>();
  return {
    ...real,
    writeFileAtomic: (file: string, data: string, mode?: number) => {
      if (h.refuseSave && file.endsWith('instances.json') && data.includes(h.refuseSave)) throw new Error('ENOSPC: no space left on device');
      return real.writeFileAtomic(file, data, mode);
    },
  };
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
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { REPLICATION_REASON, resolveCompanionImage, WRITTEN_REASON } from '../../src/instance/dbImagePin';
import { putBack, startOnNewDatabase } from '../../src/instance/keptData';
import { composeCalls, fake } from './nm72-fake';
import { botFiles, DB, D_REF, E_REF } from './nm72-bot';
import { COMPANION_URL, FLEET_DB, SMDB } from './migrate-fake';

const { registryPath, stored, composeFile, services, reset, runningBot } = botFiles(h);
const REPLICA = 'b1-fleet-postgres-replica';
const forced = (from: number) => composeCalls(from, 'up').filter(c => c.includes('--force-recreate'));

function editRecord(fn: (inst: any) => void): void {
  const reg = JSON.parse(fs.readFileSync(registryPath(), 'utf-8'));
  fn(reg.instances.b1);
  fs.writeFileSync(registryPath(), JSON.stringify(reg));
}

/** b1 built and started with no managed database: its Data Backend is files. */
async function fileBot(): Promise<void> {
  fs.mkdirSync(`${h.dir}/bots/b1/env`, { recursive: true });
  fs.writeFileSync(registryPath(), JSON.stringify({ instances: { b1: {
    id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: SMDB,
    envVars: {}, lastBuiltCommit: 'f'.repeat(40), updateToken: 'tok-b1-0123456789', createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
  } } }));
  envManager.setEnvVars('b1', { DATA_BACKEND: 'file' });
  expect((await containerManager.buildBot('b1')).success).toBe(true);
  expect((await containerManager.startBot('b1')).success).toBe(true);
  expect(Object.values(services()).some((s: any) => String(s.image ?? '').startsWith('postgres'))).toBe(false);
}

const moveTagToE = () => { fake.images['postgres:16-alpine'] = { id: 'sha256:new', digests: [E_REF] }; };

beforeEach(() => { h.refuseSave = null; reset(); });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM72 an adopted copy keeps its pin', () => {
  it('the new main record holds the copy image and owes the replication settings; the rebuild keeps D under the copy key and the restart recreates on D', async () => {
    await runningBot();
    editRecord(inst => {
      inst.fleetDbReplica = { containerName: DB, volume: FLEET_DB.volume, user: FLEET_DB.user, db: FLEET_DB.db, slot: 's1', primaryHost: 'main.invalid', primaryPort: 5432, certHost: DB, image: D_REF, definitionVersion: 1 };
      delete inst.fleetDb;
    });
    const c = YAML.parse(fs.readFileSync(composeFile(), 'utf-8'));
    c.services['fleet-postgres-replica'] = c.services['fleet-postgres'];
    delete c.services['fleet-postgres'];
    for (const s of Object.values(c.services) as any[]) if (Array.isArray(s.depends_on)) s.depends_on = s.depends_on.map((x: string) => (x === 'fleet-postgres' ? 'fleet-postgres-replica' : x));
    fs.writeFileSync(composeFile(), YAML.stringify(c));
    fake.containers[DB].service = 'fleet-postgres-replica';
    moveTagToE();
    expect(containerManager.adoptFleetDbReplicaAsPrimary('b1')).toEqual({ success: true });
    expect(stored().fleetDbReplica).toBeUndefined();
    expect(stored().fleetDb).toMatchObject({ containerName: DB, image: D_REF, definitionVersion: 1 });
    expect(stored().fleetDb.restartOwed.split(' and ')).toContain(REPLICATION_REASON);
    const from = fake.calls.length;
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(true);
    expect(services()['fleet-postgres-replica'].image).toBe(D_REF);
    expect(services()['fleet-postgres']).toBeUndefined();
    expect(forced(from)).toEqual(['up -d --no-deps --force-recreate fleet-postgres-replica']);
    expect(fake.containers[DB]).toMatchObject({ imageId: 'sha256:old', state: 'running', service: 'fleet-postgres-replica' });
    expect(stored().fleetDb.restartOwed).toBeUndefined();
  }, 30_000);
});

describe('NM72 a kept set stores the data and its image, not the container state', () => {
  it('a put-back of a database whose record owes a restart sets it aside without restartOwed and definitionVersion, with its image', async () => {
    await runningBot();
    const KEPT = '20261201-000000';
    const ASIDE = '20261218-000000';
    editRecord(inst => {
      inst.fleetDb.restartOwed = WRITTEN_REASON;
      inst.maintenance = { state: 'off', message: '', orderedAt: '2026-12-18T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null };
      inst.keptSets = [{ id: KEPT, keptAt: '2026-12-01T00:00:00.000Z', by: 'new-start', folder: null, db: { ...FLEET_DB, volume: 'b1-kept-data', password: 'pw' } }];
      inst.keptOp = {
        op: 'put-back', set: KEPT, asideSet: ASIDE, stamp: ASIDE, startedAt: '2026-12-18T00:00:00.000Z', parts: ['db'],
        dataDir: `${h.dir}/DATA/b1/data`, outDir: `${h.dir}/DATA/b1/data.kept-${ASIDE}`, inDir: '', offMessage: '', sharers: [], step: 'db-out',
      };
    });
    const live = stored().fleetDb;
    expect(live).toMatchObject({ image: D_REF, definitionVersion: 1, restartOwed: WRITTEN_REASON });
    const realSwap = containerManager.swapKeptData;
    const app = vi.spyOn(containerManager, 'appContainerRunning').mockResolvedValue(false);
    const swap = vi.spyOn(containerManager, 'swapKeptData').mockImplementation((...a) => {
      realSwap(...a);
      throw new Error('stopped after the swap');
    });
    try {
      expect(await putBack('b1', KEPT)).toMatchObject({ success: false, open: true });
    } finally {
      swap.mockRestore();
      app.mockRestore();
    }
    const aside = (stored().keptSets as any[]).find(s => s.id === ASIDE);
    const { restartOwed: _owed, definitionVersion: _version, password: _pw, ...kept } = live;
    expect(Object.keys(aside.db).sort()).toEqual([...Object.keys(kept), 'password'].sort());
    expect(aside.db).toMatchObject({ ...kept, image: D_REF });
    expect(containerManager.getBot('b1')!.keptSets!.find(s => s.id === ASIDE)!.db!.password).toBe('pw');
    expect(stored().fleetDb.volume).toBe('b1-kept-data');
  }, 30_000);

  const OFF = { state: 'off', message: '', orderedAt: '2026-12-18T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null };
  const STAMP = '20261218-000000';
  const COPY = { containerName: REPLICA, volume: 'b1-fleet-postgres-replica-data', user: 'smdb', db: 'smdb', slot: 's1', primaryHost: 'main.invalid', primaryPort: 5432, certHost: REPLICA, image: D_REF, definitionVersion: 1, restartOwed: WRITTEN_REASON };
  const newStartOp = (parts: string[]) => ({
    op: 'new-start', set: STAMP, stamp: STAMP, startedAt: '2026-12-18T00:00:00.000Z', parts,
    dataDir: `${h.dir}/DATA/b1/data`, outDir: `${h.dir}/DATA/b1/data.kept-${STAMP}`, inDir: `${h.dir}/DATA/b1/data.new-${STAMP}`,
    ...(parts.includes('db') ? { newVolume: `b1-fleet-postgres-data-${STAMP}`, keptSsl: false } : {}),
    offMessage: '', sharers: [], step: 'db-out',
  });

  /** Runs `run` with the bot read as stopped and swapKeptData stopping the run right after its real swap. */
  async function stopAfterSwap(run: () => Promise<unknown>): Promise<unknown> {
    const realSwap = containerManager.swapKeptData;
    const app = vi.spyOn(containerManager, 'appContainerRunning').mockResolvedValue(false);
    const swap = vi.spyOn(containerManager, 'swapKeptData').mockImplementation((...a) => {
      realSwap(...a);
      throw new Error('stopped after the swap');
    });
    try {
      return await run();
    } finally {
      swap.mockRestore();
      app.mockRestore();
    }
  }

  it('a new start sets the live database aside without restartOwed and definitionVersion, with its image, volume and password', async () => {
    await runningBot();
    editRecord(inst => {
      inst.fleetDb.restartOwed = WRITTEN_REASON;
      inst.maintenance = OFF;
      inst.keptOp = newStartOp(['db', 'folder']);
    });
    fake.containers[DB].state = 'exited';
    expect(stored().fleetDb).toMatchObject({ image: D_REF, definitionVersion: 1, restartOwed: WRITTEN_REASON });
    expect(await stopAfterSwap(() => startOnNewDatabase('b1'))).toMatchObject({ success: false, open: true });
    const set = (stored().keptSets as any[]).find(s => s.id === STAMP);
    expect(set.db).not.toHaveProperty('restartOwed');
    expect(set.db).not.toHaveProperty('definitionVersion');
    expect(set.db).toMatchObject({ ...FLEET_DB, image: D_REF });
    expect(containerManager.getBot('b1')!.keptSets!.find(s => s.id === STAMP)!.db!.password).toBe('pw');
    expect(stored().fleetDb.volume).toBe(`b1-fleet-postgres-data-${STAMP}`);
  }, 30_000);

  it('a new start on a live copy sets the copy aside without restartOwed and definitionVersion, with its image and volume', async () => {
    await runningBot();
    editRecord(inst => {
      delete inst.fleetDb;
      inst.fleetDbReplica = { ...COPY };
      inst.maintenance = OFF;
      inst.keptOp = newStartOp(['copy', 'folder']);
    });
    expect(await stopAfterSwap(() => startOnNewDatabase('b1'))).toMatchObject({ success: false, open: true });
    const set = (stored().keptSets as any[]).find(s => s.id === STAMP);
    const { restartOwed: _owed, definitionVersion: _version, ...kept } = COPY;
    expect(set.copy).toEqual(kept);
    expect(stored().fleetDbReplica).toBeUndefined();
  }, 30_000);

  it('a put-back of a live copy sets the copy in use aside without restartOwed and definitionVersion, with its image and volume', async () => {
    await runningBot();
    const KEPT = '20261201-000000';
    editRecord(inst => {
      delete inst.fleetDb;
      inst.fleetDbReplica = { ...COPY };
      inst.maintenance = OFF;
      inst.keptSets = [{ id: KEPT, keptAt: '2026-12-01T00:00:00.000Z', by: 'new-start', folder: null, copy: { ...COPY, volume: 'b1-kept-copy', restartOwed: undefined, definitionVersion: undefined } }];
      inst.keptOp = {
        op: 'put-back', set: KEPT, asideSet: STAMP, stamp: STAMP, startedAt: '2026-12-18T00:00:00.000Z', parts: ['copy'],
        dataDir: `${h.dir}/DATA/b1/data`, outDir: `${h.dir}/DATA/b1/data.kept-${STAMP}`, inDir: '', offMessage: '', sharers: [], step: 'db-out',
      };
    });
    expect(await stopAfterSwap(() => putBack('b1', KEPT))).toMatchObject({ success: false, open: true });
    const aside = (stored().keptSets as any[]).find(s => s.id === STAMP);
    const { restartOwed: _owed, definitionVersion: _version, ...kept } = COPY;
    expect(aside.copy).toEqual(kept);
    expect(stored().fleetDbReplica.volume).toBe('b1-kept-copy');
  }, 30_000);

  it('a new start whose swap cannot be saved leaves the live record with restartOwed and definitionVersion, and keeps nothing aside', async () => {
    await runningBot();
    editRecord(inst => {
      inst.fleetDb.restartOwed = WRITTEN_REASON;
      inst.maintenance = OFF;
      inst.keptOp = newStartOp(['db', 'folder']);
    });
    fake.containers[DB].state = 'exited';
    const { password: _pw, ...live } = stored().fleetDb;
    h.refuseSave = '"by": "new-start"';
    const app = vi.spyOn(containerManager, 'appContainerRunning').mockResolvedValue(false);
    let answer: unknown;
    try {
      answer = await startOnNewDatabase('b1');
    } finally {
      app.mockRestore();
      h.refuseSave = null;
    }
    expect(answer).toMatchObject({ success: false, status: 500, open: true });
    expect(stored().keptSets).toBeUndefined();
    expect(stored().keptOp).toMatchObject({ step: 'db-out', lastError: expect.stringContaining('ENOSPC') });
    expect(stored().fleetDb).toEqual({ ...live, password: expect.any(String) });
    expect(containerManager.getBot('b1')!.fleetDb).toMatchObject({ restartOwed: WRITTEN_REASON, definitionVersion: 1, image: D_REF, password: 'pw' });
  }, 30_000);
});

describe('NM72 the standby and attach lanes write a digest', () => {
  const replica = { containerName: REPLICA, volume: 'b1-fleet-postgres-replica-data', user: 'smdb', db: 'smdb', slot: 's1', primaryHost: 'main.invalid', primaryPort: 5432, certHost: REPLICA };

  it('a standby with no recorded image is written with the digest the tag names, and the record holds it', async () => {
    await fileBot();
    editRecord(inst => { inst.fleetDbReplica = { ...replica }; });
    moveTagToE();
    const from = fake.calls.length;
    expect(await containerManager.applyFleetDbReplicaService('b1')).toEqual({ success: true });
    expect(services()['fleet-postgres-replica'].image).toBe(E_REF);
    expect(services()['fleet-postgres-replica'].networks).toEqual(['default', 'dbm_internal']);
    expect(stored().fleetDbReplica.image).toBe(E_REF);
    expect(composeCalls(from, 'up')).toEqual(['up -d fleet-postgres-replica']);
    expect(fake.containers[REPLICA].imageId).toBe('sha256:new');
  }, 30_000);

  it('a standby whose record holds D is written with D while the tag names E', async () => {
    await fileBot();
    editRecord(inst => { inst.fleetDbReplica = { ...replica, image: D_REF }; });
    moveTagToE();
    expect(await containerManager.applyFleetDbReplicaService('b1')).toEqual({ success: true });
    expect(services()['fleet-postgres-replica'].image).toBe(D_REF);
    expect(stored().fleetDbReplica.image).toBe(D_REF);
  }, 30_000);

  it('NM110: a standby with no digest to be had is written with the tag, and the manager\'s own log says so with the reason', async () => {
    await fileBot();
    editRecord(inst => { inst.fleetDbReplica = { ...replica }; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await containerManager.applyFleetDbReplicaService('b1')).toEqual({ success: true });
      expect(warn.mock.calls.map(c => c[0])).toContain(`[Database] The registry digest for ${REPLICA} could not be read (could not pull postgres:16-alpine: Error: pull access denied for postgres:16-alpine), so its database container is written with postgres:16-alpine and is not pinned`);
    } finally {
      warn.mockRestore();
    }
    expect(services()['fleet-postgres-replica'].image).toBe('postgres:16-alpine');
    expect(stored().fleetDbReplica.image).toBeUndefined();
  }, 30_000);

  it.each([
    ['nothing', undefined, REPLICATION_REASON],
    ['another reason', WRITTEN_REASON, `${WRITTEN_REASON} and ${REPLICATION_REASON}`],
    ['another reason and the replication settings', `${WRITTEN_REASON} and ${REPLICATION_REASON}`, `${WRITTEN_REASON} and ${REPLICATION_REASON}`],
  ])('NM111: the main made of a copy that owed %s owes the replication settings once, after what the copy owed', async (_name, owed, expected) => {
    await fileBot();
    editRecord(inst => { inst.fleetDbReplica = { ...replica, ...(owed ? { restartOwed: owed } : {}) }; });
    expect(containerManager.adoptFleetDbReplicaAsPrimary('b1')).toEqual({ success: true });
    expect(stored().fleetDb.restartOwed).toBe(expected);
  }, 30_000);

  it('an attached database is written with the digest the tag names, and the new record holds it', async () => {
    await fileBot();
    moveTagToE();
    const from = fake.calls.length;
    expect(await containerManager.attachFleetDbService('b1')).toEqual({ success: true });
    const svc = Object.values(services()).find((s: any) => s.container_name === stored().fleetDb.containerName) as any;
    expect(svc.image).toBe(E_REF);
    expect(stored().fleetDb.image).toBe(E_REF);
    expect(composeCalls(from, 'up')).toEqual(['up -d fleet-postgres']);
  }, 30_000);

  it('NM113: an attached database whose record holds D is written with D while the tag names E', async () => {
    await fileBot();
    editRecord(inst => { inst.fleetDb = { ...FLEET_DB, password: 'pw', image: D_REF }; });
    envManager.setEnvVars('b1', { DATA_BACKEND: 'file', DATA_BACKEND_URL: COMPANION_URL });
    moveTagToE();
    expect(await containerManager.attachFleetDbService('b1')).toEqual({ success: true });
    expect(services()['fleet-postgres'].image).toBe(D_REF);
    expect(stored().fleetDb.image).toBe(D_REF);
  }, 30_000);

  it("NM113: an attached database with no digest to be had is written with the tag, and the manager's own log says so with the reason", async () => {
    await fileBot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await containerManager.attachFleetDbService('b1')).toEqual({ success: true });
      expect(warn.mock.calls.map(c => c[0])).toContain(`[Database] The registry digest for ${DB} could not be read (could not pull postgres:16-alpine: Error: pull access denied for postgres:16-alpine), so its database container is written with postgres:16-alpine and is not pinned`);
    } finally {
      warn.mockRestore();
    }
    expect(services()['fleet-postgres'].image).toBe('postgres:16-alpine');
    expect(stored().fleetDb.image).toBeUndefined();
  }, 30_000);
});

describe('NM113 the labels and the key a build writes the managed database with', () => {
  it('the managed database gets no definition version label: its record holds the version', async () => {
    await runningBot();
    expect(services()['fleet-postgres'].labels).toEqual({ 'managed-by': 'discord-bot-manager', 'bot-id': 'b1', 'service-type': 'fleet-database' });
  }, 30_000);

  it('the key the container was made under wins over the key of the deployed compose', async () => {
    await runningBot();
    fake.containers[DB].service = 'fleet-postgres-replica';
    expect((await containerManager.buildBot('b1')).success).toBe(true);
    expect(services()['fleet-postgres-replica']?.container_name).toBe(DB);
    expect(services()['fleet-postgres']).toBeUndefined();
  }, 30_000);

  it.each(['fleet-postgres;id', '$(id)fleet-postgres'])('a container key with shell characters is not written into the compose (%s)', async (key) => {
    await runningBot();
    fake.containers[DB].service = key;
    expect((await containerManager.buildBot('b1')).success).toBe(true);
    expect(services()['fleet-postgres']?.container_name).toBe(DB);
    expect(services()[key]).toBeUndefined();
  }, 30_000);
});

describe('NM109 the image a database service is written with', () => {
  const where = { containerName: DB, tag: 'postgres:16-alpine' };

  it('the digest of the record is a pin, and docker is not asked', async () => {
    moveTagToE();
    expect(await resolveCompanionImage({ ...where, recorded: D_REF })).toEqual({ image: D_REF, pinned: true, source: 'record' });
    expect(fake.calls).toEqual([]);
  });

  it('the digest the deployed compose names is a pin when the record has none, and docker is not asked', async () => {
    moveTagToE();
    expect(await resolveCompanionImage({ ...where, deployed: D_REF })).toEqual({ image: D_REF, pinned: true, source: 'deployed' });
    expect(fake.calls).toEqual([]);
  });

  it('a digest of another repository in the deployed compose is not taken for the database', async () => {
    moveTagToE();
    expect(await resolveCompanionImage({ ...where, deployed: `mongo@sha256:${'d'.repeat(64)}` })).toEqual({ image: E_REF, pinned: true, source: 'tag' });
  });

  it('a container docker does not answer for leaves the database on its tag, with docker\'s error', async () => {
    fake.silent = ['container'];
    expect(await resolveCompanionImage(where)).toEqual({ image: where.tag, pinned: false, source: 'none', error: 'Cannot connect to the Docker daemon' });
  });

  it('a missing tag that cannot be pulled leaves the database on its tag, with the reason of the failed pull', async () => {
    expect(await resolveCompanionImage(where)).toEqual({
      image: where.tag, pinned: false, source: 'none',
      error: 'could not pull postgres:16-alpine: Error: pull access denied for postgres:16-alpine',
    });
  });
});
