import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm56-l5-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir,
    volumes: new Map<string, 'exists' | 'unknown'>(),
    inspectAs: new Map<string, 'exists' | 'absent' | 'unknown'>(),
    rmFails: new Set<string>(),
    removedVolumes: [] as string[],
    probedVolumes: [] as string[],
    inRecovery: 't' as 't' | 'f' | 'error',
    running: 'true' as 'true' | 'false',
    spawns: [] as string[][],
    applyFails: false,
    markClearedFails: false,
  };
});

const volState = (name: string): 'exists' | 'absent' | 'unknown' => h.volumes.get(name) ?? 'absent';

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const execFile = (_cmd: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const name = args[args.length - 1];
      h.probedVolumes.push(name);
      const state = h.inspectAs.get(name) ?? volState(name);
      if (state === 'exists') return done(null, '2026-10-01T00:00:00Z\n', '');
      return done(new Error('fail'), '', state === 'absent' ? 'Error: No such volume' : 'Cannot connect to the Docker daemon');
    }
    if (args[0] === 'inspect') return done(null, `${h.running}\n`, '');
    if (args[0] === 'exec') {
      if (h.inRecovery === 'error') return done(new Error('fail'), '', 'psql: error: connection refused (fake)');
      return done(null, `${h.inRecovery}|streaming|t|0\n`, '');
    }
    done(null, '', '');
  };
  const exec = (cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (cmd.startsWith('docker inspect')) done(new Error('Error: No such object'));
    else if (cmd.startsWith('docker rm')) done(new Error('Error: No such container'));
    else done(null, { stdout: '', stderr: '' });
  };
  const spawn = (_cmd: string, args: string[]) => {
    h.spawns.push(args);
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.end(args.includes('SELECT pg_is_in_recovery()') ? 'f\n' : args.some(a => a.includes('smdb_manager.receive_mark')) ? '0\n' : '');
      child.stderr.end('');
      setTimeout(() => child.emit('close', 0), 1);
    }, 1);
    return child;
  };
  const mod = { ...real, execFile, exec, spawn };
  return { ...mod, default: mod };
});
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  composeDown: async () => {},
  imageState: async () => 'absent',
  removeImage: async () => true,
  imagesByLabel: async () => [],
  listProjectVolumes: () => [],
  removeVolume: (name: string) => {
    h.removedVolumes.push(name);
    if (h.rmFails.has(name)) return false;
    h.volumes.delete(name);
    return true;
  },
  checkDockerConnection: async () => true,
  listContainersByBotId: async () => [],
  volumeState: (name: string) => {
    h.probedVolumes.push(name);
    return volState(name);
  },
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    markInstanceFleetDbReplicaKeptCleared: (botId: string, volume: string, clearedAt: string) => {
      if (h.markClearedFails) throw new Error('the registry could not be written (fake)');
      real.markInstanceFleetDbReplicaKeptCleared(botId, volume, clearedAt);
    },
    deployedComposeExists: () => true,
    applyFleetDbReplicaService: async () => (h.applyFails ? { success: false, error: 'the compose could not be written (fake)' } : { success: true }),
    markPendingApplyIfRunning: async () => {},
    removeFleetDbReplicaService: async () => ({ success: true }),
  };
});
vi.mock('../../src/instance/fleetReplication', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetReplication')>()),
  generateCertPair: async (dir: string) => {
    const nodeFs = await import('fs');
    const nodePath = await import('path');
    for (const file of ['server.key', 'server.crt']) nodeFs.writeFileSync(nodePath.join(dir, file), 'fake');
    return { ok: true };
  },
}));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetReplica from '../../src/instance/fleetReplica';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { certSource } from '../../src/instance/fleetJoin';
import { removeQuestion } from '../../src/cli/tui/actions';
import { fixtureCert, joinRecordFor } from './join-fake';

const DB = 'bot1-fleet-postgres-data';
const REPLICA_VOL = 'bot1-fleet-postgres-replica-data';
const LEFT1 = `${REPLICA_VOL}-2026-12-05T00-00-00-000Z`;
const LEFT2 = `${REPLICA_VOL}-2026-12-06T00-00-00-000Z`;
const FLEET_URL = 'https://example.invalid/fake/super-modular-discord-bot';
const UPDATED = '2026-10-24T00:00:00.000Z';
const fleetDb = { containerName: 'bot1-fleet-postgres', user: 'smdb', db: 'smdb', volume: DB };
const REPLICA = {
  containerName: 'bot1-fleet-postgres-replica', volume: REPLICA_VOL, slot: 'fleet_standby_b1',
  primaryHost: 'primary.invalid', primaryPort: 5433, publicHost: 'standby.invalid', hostPort: 5440, certHost: 'standby.invalid',
  user: 'smdb', db: 'smdb',
};
const worker = { sourceType: 'git', sourceUrl: FLEET_URL, envVars: {}, fleetJoin: joinRecordFor('postgresql://replicator:fakepass@primary.invalid:5433/smdb') };
const left = (volume: string, held = 'standby', removedAt = '2026-12-05T00:00:00.000Z') => ({ volume, removedAt, held });
const keeper = (...volumes: string[]) => ({
  k: {
    id: 'k', sanitizedName: 'botk', displayName: 'Bot K', titleName: 'Bot K', status: 'stopped', sourceType: 'docker-image', envVars: {},
    createdAt: UPDATED, updatedAt: UPDATED,
    keptSets: volumes.map((volume, i) => ({ id: `s${i}`, copy: { volume } })),
  },
});

const registryPath = path.join(h.dir, 'instances.json');
const writeRegistry = (over: Record<string, unknown> = {}, others: Record<string, unknown> = {}): void => {
  fs.writeFileSync(registryPath, JSON.stringify({
    instances: {
      b1: {
        id: 'b1', sanitizedName: 'bot1', displayName: 'Bot 1', titleName: 'Bot 1', status: 'stopped',
        sourceType: 'docker-image', envVars: {}, createdAt: UPDATED, updatedAt: UPDATED,
        ...over,
      },
      ...others,
    },
  }));
};
const registered = (): boolean => 'b1' in JSON.parse(fs.readFileSync(registryPath, 'utf-8')).instances;
const stored = (): any => JSON.parse(fs.readFileSync(registryPath, 'utf-8')).instances.b1;
const bot = () => containerManager.getBot('b1')!;
const waitFor = async (cond: () => boolean): Promise<void> => {
  await pollUntil(cond, 10);
};
const deleteError = (keepData: boolean, confirmPromoted = false): Promise<string | null> =>
  containerManager.deleteBot('b1', keepData, false, false, confirmPromoted).then(() => null, (e: Error) => e.message);

const router = createBotRoutes({ clients: new Set() } as any);
const callDelete = async (keepData: boolean): Promise<{ status: number; body: any }> => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id' && l.route.methods.delete);
  const out = { status: 200, body: undefined as any };
  const res = { status(code: number) { out.status = code; return res; }, json(body: any) { out.body = body; return res; } };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: { keepData: String(keepData), keepEnv: 'false' }, body: {} }, res);
  return out;
};

beforeEach(async () => {
  certSource.fetch = fixtureCert;
  await waitFor(() => containerManager.isBotBusy('b1') === null);
  h.volumes = new Map();
  h.inspectAs = new Map();
  h.rmFails = new Set();
  h.removedVolumes = [];
  h.probedVolumes = [];
  h.inRecovery = 't';
  h.running = 'true';
  h.spawns = [];
  h.applyFails = false;
  h.markClearedFails = false;
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
});

afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('NM56 L5: dropping the record of a left volume', () => {
  it('dropping the only left volume removes the record from the registry entry', () => {
    writeRegistry({ fleetDbReplicaKept: [left(LEFT1)] });
    containerManager.dropInstanceFleetDbReplicaKept('b1', LEFT1);
    expect('fleetDbReplicaKept' in stored()).toBe(false);
    expect(stored().updatedAt).not.toBe(UPDATED);
  });

  it('dropping a volume that has no record leaves the registry entry as it was', () => {
    writeRegistry({ fleetDbReplicaKept: [left(LEFT1)] });
    containerManager.dropInstanceFleetDbReplicaKept('b1', LEFT2);
    expect(stored().fleetDbReplicaKept).toEqual([left(LEFT1)]);
    expect(stored().updatedAt).toBe(UPDATED);
  });

  it('refuses while the registry cannot be read', () => {
    fs.writeFileSync(registryPath, '{ torn');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => containerManager.dropInstanceFleetDbReplicaKept('b1', LEFT1)).toThrow(/cannot be read/);
    } finally {
      err.mockRestore();
      writeRegistry();
    }
  });
});

describe('NM56 L5: recording a left volume', () => {
  it('a volume recorded twice has one entry, the newer one, at the end of the list', () => {
    writeRegistry({ fleetDbReplicaKept: [left(LEFT1), left(LEFT2)] });
    const newer = left(LEFT1, 'promoted', '2026-12-07T00:00:00.000Z');
    containerManager.updateInstanceFleetDbReplicaKept('b1', newer as any);
    expect(stored().fleetDbReplicaKept).toEqual([left(LEFT2), newer]);
  });

  it('refuses while the registry cannot be read, and writes nothing', () => {
    fs.writeFileSync(registryPath, '{ torn');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => containerManager.updateInstanceFleetDbReplicaKept('b1', left(LEFT1) as any)).toThrow(/cannot be read/);
      expect(fs.readFileSync(registryPath, 'utf-8')).toBe('{ torn');
    } finally {
      err.mockRestore();
      writeRegistry();
    }
  });
});

describe('NM56 L5: marking a left volume cleared', () => {
  it('a volume with no entry stays unrecorded, and the entry list is unchanged', () => {
    writeRegistry({ fleetDbReplicaKept: [left(LEFT1)] });
    containerManager.markInstanceFleetDbReplicaKeptCleared('b1', LEFT2, '2026-12-07T00:00:00.000Z');
    expect(stored().fleetDbReplicaKept).toEqual([left(LEFT1)]);
    expect(stored().updatedAt).toBe(UPDATED);
  });

  it('refuses while the registry cannot be read, and writes nothing', () => {
    fs.writeFileSync(registryPath, '{ torn');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => containerManager.markInstanceFleetDbReplicaKeptCleared('b1', LEFT1, '2026-12-07T00:00:00.000Z')).toThrow(/cannot be read/);
      expect(fs.readFileSync(registryPath, 'utf-8')).toBe('{ torn');
    } finally {
      err.mockRestore();
      writeRegistry();
    }
  });

  it('a provision that cleared a left volume and could not record it warns with the volume\'s name, and the record stays as it was', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'exists');
    h.applyFails = true;
    h.markClearedFails = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, false, { confirmVolume: LEFT1 });
      expect(res).toMatchObject({ success: true });
      await waitFor(() => bot().fleetDbReplicaSeed?.parked === true);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toContainEqual(expect.stringContaining(`[FleetReplica] b1: the replica volume ${LEFT1} was cleared, and its record as left by Remove replica could not be updated to say so (the registry could not be written (fake))`));
      expect(bot().fleetDbReplicaKept).toEqual([left(LEFT1)]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('NM56 L5: a data-deleting Remove and the left volumes it skips', () => {
  it('a left volume that is also the current copy\'s volume is asked to be removed once', async () => {
    writeRegistry({ ...worker, fleetDbReplica: { ...REPLICA, volume: LEFT1 }, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'exists');
    h.inspectAs.set(LEFT1, 'absent');
    h.rmFails.add(LEFT1);
    await deleteError(false);
    expect(h.removedVolumes).toEqual([LEFT1]);
  });

  it('a left volume that is also the fleet database\'s volume is asked to be removed once, by the database\'s own step', async () => {
    writeRegistry({ ...worker, fleetDb, fleetDbReplicaKept: [left(DB)] });
    h.volumes.set(DB, 'exists');
    h.inspectAs.set(DB, 'absent');
    h.rmFails.add(DB);
    const err = await deleteError(false);
    expect(h.removedVolumes).toEqual([DB]);
    expect(err).toContain(`database volume ${DB}: docker volume rm reported failure`);
    expect(err).not.toContain(`replica volume ${DB}`);
  });

  it('a left volume another bot keeps as Kept data is not asked to be removed, and a note names the volume and that bot', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] }, keeper(LEFT1));
    h.volumes.set(LEFT1, 'exists');
    const notes: string[] = [];
    await expect(containerManager.deleteBot('b1', false, false, false, false, notes)).resolves.toBe(true);
    expect(notes).toContain(`The replica volume ${LEFT1} that Remove replica left was not deleted: it is kept by Bot K's Kept data.`);
    expect(h.removedVolumes).toEqual([]);
    expect(h.volumes.get(LEFT1)).toBe('exists');
  });

  it('an instance with no left volumes has its leftover check probe only the volumes its records name, and the delete completes', async () => {
    writeRegistry({ ...worker, fleetDbReplica: REPLICA });
    h.rmFails.add(REPLICA_VOL);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await deleteError(false)).toBeNull();
    } finally {
      warn.mockRestore();
    }
    expect(h.removedVolumes).toEqual([REPLICA_VOL]);
    expect([...new Set(h.probedVolumes)]).toEqual([REPLICA_VOL]);
    expect(registered()).toBe(false);
  });

  it('an absent left volume is not asked to be removed, and the delete completes', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    expect(await deleteError(false)).toBeNull();
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(false);
  });

  it('a left volume docker does not answer for is kept, the failure says so, and the instance stays', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'unknown');
    const err = await deleteError(false);
    expect(err).toContain(`replica volume ${LEFT1}: docker did not say whether it exists`);
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
    expect(bot().fleetDbReplicaKept).toEqual([left(LEFT1)]);
  });

  it('a left volume docker fails to remove is named in the failure, and the instance and its record stay', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'exists');
    h.rmFails.add(LEFT1);
    const err = await deleteError(false);
    expect(err).toContain(`replica volume ${LEFT1}: docker volume rm reported failure`);
    expect(h.removedVolumes).toEqual([LEFT1]);
    expect(registered()).toBe(true);
    expect(bot().fleetDbReplicaKept).toEqual([left(LEFT1)]);
  });
});

describe('NM56 L5: a keep-data Remove names only the left volumes that stay', () => {
  const STAYS = (volume: string) => `The replica volume ${volume} that Remove replica left stays`;

  it('a left volume that is the current copy\'s volume is not named as left behind', async () => {
    writeRegistry({ ...worker, fleetDbReplica: { ...REPLICA, volume: LEFT1 }, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'exists');
    const res = await callDelete(true);
    expect(res.body).toMatchObject({ success: true });
    expect(String(res.body.warning ?? '')).not.toContain(STAYS(LEFT1));
    expect(h.removedVolumes).toEqual([]);
  });

  it('a left volume that is the fleet database\'s volume is not named as left behind', async () => {
    writeRegistry({ ...worker, fleetDb, fleetDbReplicaKept: [left(DB)] });
    h.volumes.set(DB, 'exists');
    const res = await callDelete(true);
    expect(res.body).toMatchObject({ success: true });
    expect(String(res.body.warning ?? '')).not.toContain(STAYS(DB));
  });

  it('a left volume that no longer exists is not named, while one that exists is', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1), left(LEFT2)] });
    h.volumes.set(LEFT2, 'exists');
    const res = await callDelete(true);
    expect(res.body).toMatchObject({ success: true });
    expect(res.body.warning).toContain(STAYS(LEFT2));
    expect(res.body.warning).not.toContain(STAYS(LEFT1));
  });
});

describe('NM56 L5: the question before a provision clears a left volume', () => {
  it('names what Remove replica recorded about the volume being reused, not about an older one', () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1, 'promoted'), left(LEFT2, 'standby', '2026-12-06T00:00:00.000Z')] });
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: false, needsConfirm: true, confirmVolume: LEFT2 });
    expect(res.error).toContain('Remove replica left it on 2026-12-06, when it held a standby copy that was still following its primary');
    expect(res.error).not.toMatch(/promoted/);
  });

  it('says what it held is unknown, with the date, for a copy that was not running when removed', () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1, 'unknown')] });
    h.volumes.set(LEFT1, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: false, needsConfirm: true, confirmVolume: LEFT1 });
    expect(res.error).toContain('Remove replica left it on 2026-12-05, while its container was not running, so what it held then is unknown');
  });

  it('names only the date, with no time, for a copy that had been promoted', () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1, 'promoted', '2026-12-05T13:45:30.000Z')] });
    h.volumes.set(LEFT1, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: false, needsConfirm: true, confirmVolume: LEFT1 });
    expect(res.error).toContain('Remove replica left it on 2026-12-05, and the copy in it had been promoted, so it may hold writes no other database has');
    expect(res.error).not.toContain('13:45');
  });
});

describe('NM56 L5: the question before Remove replica', () => {
  it('with no slot on record, the second line goes straight from "replication slot" to the comma', () => {
    expect(removeQuestion(null)[1]).toContain("the MAIN keeps this copy's replication slot, which retains WAL");
  });

  it('with a slot on record, the second line names it in parentheses after "replication slot"', () => {
    expect(removeQuestion('fleet_standby_b1')[1]).toContain("the MAIN keeps this copy's replication slot (fleet_standby_b1), which retains WAL");
  });
});

describe('NM56 L5: the question before a data-deleting Remove', () => {
  it('a promoted left volume that another bot keeps as Kept data asks nothing, and the delete leaves it', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1, 'promoted')] }, keeper(LEFT1));
    h.volumes.set(LEFT1, 'exists');
    expect(await fleetReplica.instanceRemovalRefusal(bot(), false, false)).toBeNull();
    expect(await deleteError(false)).toBeNull();
    expect(h.removedVolumes).toEqual([]);
    expect(h.volumes.get(LEFT1)).toBe('exists');
  });

  it('a left volume whose copy nobody read names that in the question', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1, 'unknown')] });
    h.volumes.set(LEFT1, 'exists');
    const asked = await fleetReplica.instanceRemovalRefusal(bot(), false, false);
    expect(asked).toMatchObject({ needsConfirm: true, confirmFlag: 'confirmPromoted' });
    expect(asked!.error).toBe(`Remove replica left volume ${LEFT1} (left on 2026-12-05, held a copy that nothing on record says was or was not promoted), so it may hold writes no other database has. Removing the instance without keeping its data deletes that volume`);
  });

  it('a left volume whose copy was promoted names that in the question', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1, 'promoted')] });
    h.volumes.set(LEFT1, 'exists');
    const asked = await fleetReplica.instanceRemovalRefusal(bot(), false, false);
    expect(asked).toMatchObject({ needsConfirm: true, confirmFlag: 'confirmPromoted' });
    expect(asked!.error).toBe(`Remove replica left volume ${LEFT1} (left on 2026-12-05, held a promoted copy), so it may hold writes no other database has. Removing the instance without keeping its data deletes that volume`);
  });

  it('three left volumes that each need the question are named in one sentence, separated by commas and a final "and", and nothing is removed', async () => {
    const LEFT3 = `${REPLICA_VOL}-2026-12-07T00-00-00-000Z`;
    writeRegistry({ ...worker, fleetDbReplicaKept: [
      left(LEFT1, 'promoted'),
      left(LEFT2, 'unknown', '2026-12-06T00:00:00.000Z'),
      left(LEFT3, 'unknown', '2026-12-07T00:00:00.000Z'),
    ] });
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    h.volumes.set(LEFT3, 'exists');
    const unknown = 'held a copy that nothing on record says was or was not promoted';
    const expected = `Remove replica left volumes ${LEFT1} (left on 2026-12-05, held a promoted copy), ${LEFT2} (left on 2026-12-06, ${unknown}) and ${LEFT3} (left on 2026-12-07, ${unknown}), so they may hold writes no other database has. Removing the instance without keeping its data deletes those volumes`;
    const asked = await fleetReplica.instanceRemovalRefusal(bot(), false, false);
    expect(asked).toMatchObject({ needsConfirm: true, confirmFlag: 'confirmPromoted' });
    expect(asked!.error).toBe(expected);
    expect(await deleteError(false)).toBe(expected);
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
    expect([LEFT1, LEFT2, LEFT3].map((v) => h.volumes.get(v))).toEqual(['exists', 'exists', 'exists']);
  });
});
