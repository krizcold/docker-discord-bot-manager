import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b15-1-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir,
    volumes: new Map<string, 'exists' | 'unknown'>(),
    inspectAs: new Map<string, 'exists' | 'absent' | 'unknown'>(),
    removedVolumes: [] as string[],
    inRecovery: 't' as 't' | 'f' | 'error',
    running: 'true' as 'true' | 'false',
    replicaRemoved: [] as string[],
    spawns: [] as string[][],
    applyFails: false,
    dropFails: false,
  };
});

const volState = (name: string): 'exists' | 'absent' | 'unknown' => h.volumes.get(name) ?? 'absent';

// A fake docker: volumes answer from h.volumes, a psql exec answers h.inRecovery,
// an inspect answers h.running, and every docker run exits 0 (the primary probe
// says the source is out of recovery).
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const execFile = (_cmd: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const name = args[args.length - 1];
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
  removeVolume: (name: string) => { h.removedVolumes.push(name); h.volumes.delete(name); return true; },
  checkDockerConnection: async () => true,
  listContainersByBotId: async () => [],
  volumeState: (name: string) => volState(name),
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    dropInstanceFleetDbReplicaKept: (botId: string, volume: string) => {
      if (h.dropFails) throw new Error('the registry could not be written (fake)');
      real.dropInstanceFleetDbReplicaKept(botId, volume);
    },
    deployedComposeExists: () => true,
    applyFleetDbReplicaService: async () => (h.applyFails ? { success: false, error: 'the compose could not be written (fake)' } : { success: true }),
    markPendingApplyIfRunning: async () => {},
    removeFleetDbReplicaService: async (_id: string, name: string) => { h.replicaRemoved.push(name); return { success: true }; },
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
import * as envManager from '../../src/env/manager';
import * as fleetReplica from '../../src/instance/fleetReplica';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { dispatch } from '../../src/cli/commands';
import { certSource } from '../../src/instance/fleetJoin';
import { fixtureCert, joinRecordFor } from './join-fake';

beforeEach(() => { certSource.fetch = fixtureCert; });

const DB = 'bot1-fleet-postgres-data';
const REPLICA_VOL = 'bot1-fleet-postgres-replica-data';
const FLEET_URL = 'https://example.invalid/fake/super-modular-discord-bot';
const fleetDb = { containerName: 'bot1-fleet-postgres', user: 'smdb', db: 'smdb', volume: DB };
const REPLICA = {
  containerName: 'bot1-fleet-postgres-replica', volume: REPLICA_VOL, slot: 'fleet_standby_b1',
  primaryHost: 'primary.invalid', primaryPort: 5433, publicHost: 'standby.invalid', hostPort: 5440, certHost: 'standby.invalid',
  user: 'smdb', db: 'smdb',
};

const registryPath = path.join(h.dir, 'instances.json');
const writeRegistry = (over: Record<string, unknown> = {}, others: Record<string, unknown> = {}): void => {
  fs.writeFileSync(registryPath, JSON.stringify({
    instances: {
      b1: {
        id: 'b1', sanitizedName: 'bot1', displayName: 'Bot 1', titleName: 'Bot 1', status: 'stopped',
        sourceType: 'docker-image', envVars: {},
        createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z',
        ...over,
      },
      ...others,
    },
  }));
};
const registered = (): boolean => 'b1' in JSON.parse(fs.readFileSync(registryPath, 'utf-8')).instances;
const dataDir = path.join(h.dir, 'bots', 'b1', 'data');
const bot = () => containerManager.getBot('b1')!;
const waitFor = async (cond: () => boolean): Promise<void> => {
  await pollUntil(cond, 10);
};
const wiped = () => h.spawns.some((a) => a.some((s) => s.includes('rm -rf')));

const router = createBotRoutes({ clients: new Set() } as any);
const handler = (method: string, routePath: string) => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
};
const call = async (method: string, routePath: string, req: any): Promise<{ status: number; body: any }> => {
  const out = { status: 200, body: undefined as any };
  const res = { status(code: number) { out.status = code; return res; }, json(body: any) { out.body = body; return res; } };
  await handler(method, routePath)({ query: {}, body: {}, ...req }, res);
  return out;
};

beforeEach(async () => {
  await waitFor(() => containerManager.isBotBusy('b1') === null);
  h.volumes = new Map();
  h.inspectAs = new Map();
  h.removedVolumes = [];
  h.inRecovery = 't';
  h.running = 'true';
  h.replicaRemoved = [];
  h.spawns = [];
  h.applyFails = false;
  h.dropFails = false;
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', 'b1', 'env'), { recursive: true });
});

afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('a data-deleting Remove of an instance holding the fleet database', () => {
  it('refuses while the database volume exists, and removes nothing', async () => {
    writeRegistry({ fleetDb });
    h.volumes.set(DB, 'exists');
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(/hosts the fleet database in volume bot1-fleet-postgres-data\. Decommission it/);
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
    expect(fs.existsSync(path.join(h.dir, 'bots', 'b1'))).toBe(true);
  });

  it('refuses when docker does not say whether the volume exists', async () => {
    writeRegistry({ fleetDb });
    h.volumes.set(DB, 'unknown');
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(/bot1-fleet-postgres-data exists, so the manager can't confirm/);
    expect(registered()).toBe(true);
  });

  it('goes ahead once the volume is proven gone', async () => {
    writeRegistry({ fleetDb });
    await expect(containerManager.deleteBot('b1', false, false)).resolves.toBe(true);
    expect(registered()).toBe(false);
  });

  it('refuses while the standby copy volume exists', async () => {
    writeRegistry({ fleetDbReplica: REPLICA });
    h.volumes.set(REPLICA_VOL, 'exists');
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(/copy of the fleet database in volume bot1-fleet-postgres-replica-data/);
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
  });

  it('the route answers 409 before the vault is touched', async () => {
    writeRegistry({ fleetDb });
    h.volumes.set(DB, 'exists');
    const res = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'false', keepEnv: 'false' } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Decommission it/);
    expect(registered()).toBe(true);
  });

  it('the answer names the dumps a data-deleting Remove leaves, and the replica volume Remove replica left is deleted', async () => {
    writeRegistry({ fleetDbReplicaKept: [{ volume: REPLICA_VOL, removedAt: '2026-10-20T00:00:00.000Z', held: 'standby' }] });
    h.volumes.set(REPLICA_VOL, 'exists');
    const dumps = path.join(h.dir, 'backups', 'b1', 'fleet-postgres');
    fs.mkdirSync(dumps, { recursive: true });
    fs.writeFileSync(path.join(dumps, 'pre-decommission-1.dump'), 'x');
    const res = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'false', keepEnv: 'false' } });
    expect(res.body).toMatchObject({ success: true, dbDumpsKept: { count: 1, folder: 'backups/b1/fleet-postgres' } });
    expect(res.body.keptReplicaVolume).toBeUndefined();
    expect(h.removedVolumes).toEqual([REPLICA_VOL]);
    expect(fs.existsSync(path.join(dumps, 'pre-decommission-1.dump'))).toBe(true);
  });

  it('the route keeps the data when keepData is not given', async () => {
    writeRegistry({ fleetDb });
    h.volumes.set(DB, 'exists');
    const res = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepEnv: 'false' } });
    expect(res.body).toMatchObject({ success: true });
    expect(h.removedVolumes).toEqual([]);
    expect(h.volumes.get(DB)).toBe('exists');
  });
});

describe('a data-deleting Remove of a fleet node', () => {
  it('asks before deleting a data folder that holds entries, and deletes it once confirmed', async () => {
    writeRegistry({ sourceType: 'git', sourceUrl: FLEET_URL });
    fs.mkdirSync(path.join(dataDir, 'guilds', 'g1'), { recursive: true });
    const res = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'false', keepEnv: 'false' } });
    expect(res.status).toBe(409);
    expect(res.body.needsConfirm).toBe(true);
    expect(res.body.error).toMatch(/can be a fleet node.*holds 1 entry/);
    expect(fs.existsSync(path.join(dataDir, 'guilds', 'g1'))).toBe(true);
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(/fleet node/);
    expect(fs.existsSync(path.join(dataDir, 'guilds', 'g1'))).toBe(true);
    const confirmed = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'false', keepEnv: 'false', confirmFleetData: 'true' } });
    expect(confirmed.body).toMatchObject({ success: true });
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it('goes ahead without asking when the data folder is empty', async () => {
    writeRegistry({ sourceType: 'git', sourceUrl: FLEET_URL });
    fs.mkdirSync(dataDir, { recursive: true });
    await expect(containerManager.deleteBot('b1', false, false)).resolves.toBe(true);
  });
});

describe('dbm bots delete', () => {
  const sent = async (flags: Record<string, string | boolean>): Promise<string> => {
    let seen = '';
    const client = { request: async (_m: string, p: string) => { seen = p; return { ok: true, status: 200, body: { success: true } }; } };
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as any);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as any);
    try {
      await dispatch(client as any, ['bots', 'delete', 'b1'], flags).catch(() => {});
    } finally {
      exit.mockRestore();
      out.mockRestore();
    }
    return seen;
  };

  it('keeps the data unless --delete-data is given', async () => {
    expect(await sent({})).toMatch(/keepData=true/);
    expect(await sent({ 'delete-data': true })).toMatch(/keepData=false/);
    expect(await sent({ 'delete-data': true, 'confirm-fleet-data': true })).toMatch(/confirmFleetData=true/);
  });
});

describe('minting a fleet database password', () => {
  const instance = (): any => ({ ...bot(), sourceType: 'git', sourceUrl: FLEET_URL, envVars: { DATA_BACKEND: 'postgres' } });

  it('refuses when the volume of that name already exists', () => {
    writeRegistry({ sourceType: 'git', sourceUrl: FLEET_URL, envVars: { DATA_BACKEND: 'postgres' } });
    h.volumes.set(DB, 'exists');
    expect(() => containerManager.ensureFleetDataBackend(instance())).toThrow(/bot1-fleet-postgres-data already exists/);
    expect(envManager.getEnvVars('b1').DATA_BACKEND_URL).toBeUndefined();
    expect(bot().fleetDb).toBeUndefined();
  });

  it('mints when the volume is proven absent', () => {
    writeRegistry({ sourceType: 'git', sourceUrl: FLEET_URL, envVars: { DATA_BACKEND: 'postgres' } });
    expect(containerManager.ensureFleetDataBackend(instance())).toMatchObject({ volume: DB });
    expect(bot().fleetDb?.volume).toBe(DB);
  });
});

describe('provisioning a standby over a kept volume', () => {
  const worker = { sourceType: 'git', sourceUrl: FLEET_URL, envVars: {}, fleetJoin: joinRecordFor('postgresql://replicator:fakepass@primary.invalid:5433/smdb') };

  it('asks, naming the volume, and clears nothing', async () => {
    writeRegistry(worker);
    h.volumes.set(REPLICA_VOL, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: false, needsConfirm: true, confirmVolume: REPLICA_VOL });
    expect(res.error).toMatch(/bot1-fleet-postgres-replica-data already exists/);
    await new Promise((r) => setTimeout(r, 30));
    expect(wiped()).toBe(false);
    expect(bot().fleetDbReplicaSeed).toBeUndefined();
  });

  it('a confirm for a different question does not clear it', async () => {
    writeRegistry(worker);
    h.volumes.set(REPLICA_VOL, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, true);
    expect(res).toMatchObject({ success: false, needsConfirm: true });
    expect(wiped()).toBe(false);
  });

  it('names what Remove replica recorded about the volume', () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ volume: REPLICA_VOL, removedAt: '2026-10-20T00:00:00.000Z', held: 'promoted' }] });
    h.volumes.set(REPLICA_VOL, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res.error).toMatch(/Remove replica left it on 2026-10-20.*promoted/);
  });

  it('refuses when docker does not say whether the volume exists', () => {
    writeRegistry(worker);
    h.volumes.set(REPLICA_VOL, 'unknown');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, false, { confirmVolume: REPLICA_VOL });
    expect(res.success).toBe(false);
    expect(res.needsConfirm).toBeUndefined();
    expect(res.error).toMatch(/can't confirm/);
  });

  it('clears it once the confirm names the volume', async () => {
    writeRegistry(worker);
    h.volumes.set(REPLICA_VOL, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, false, { confirmVolume: REPLICA_VOL });
    expect(res).toMatchObject({ success: true });
    await waitFor(() => !bot().fleetDbReplicaSeed);
    expect(wiped()).toBe(true);
    expect(bot().fleetDbReplica?.volume).toBe(REPLICA_VOL);
  });

  it('the run refuses a volume that appeared after the request was checked', async () => {
    writeRegistry(worker);
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: true });
    h.volumes.set(REPLICA_VOL, 'exists');
    await waitFor(() => bot().fleetDbReplicaSeed?.parked === true);
    expect(bot().fleetDbReplicaSeed?.lastError).toMatch(/bot1-fleet-postgres-replica-data already exists/);
    expect(wiped()).toBe(false);
  });
});

describe('Remove replica', () => {
  const worker = { sourceType: 'git', sourceUrl: FLEET_URL, envVars: {}, fleetJoin: joinRecordFor('postgresql://replicator:fakepass@primary.invalid:5433/smdb') };

  it('asks before removing a copy that was promoted, and records what it held', async () => {
    writeRegistry({ ...worker, fleetDbReplica: REPLICA });
    h.inRecovery = 'f';
    const asked = await fleetReplica.removeFleetReplica(bot());
    expect(asked).toMatchObject({ success: false, needsConfirm: true });
    expect(asked.error).toMatch(/promoted/);
    expect(h.replicaRemoved).toEqual([]);
    expect(bot().fleetDbReplica).toBeDefined();
    const done = await fleetReplica.removeFleetReplica(bot(), { confirmPromoted: true });
    expect(done.success).toBe(true);
    expect(h.replicaRemoved).toEqual([REPLICA.containerName]);
    expect(bot().fleetDbReplicaKept).toMatchObject([{ volume: REPLICA_VOL, held: 'promoted' }]);
  });

  it('refuses when the running copy cannot be read, naming the stop for a running instance', async () => {
    writeRegistry({ ...worker, status: 'running', fleetDbReplica: REPLICA });
    h.inRecovery = 'error';
    const res = await fleetReplica.removeFleetReplica(bot(), { confirmPromoted: true });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/can't confirm/);
    expect(res.error).toMatch(/stop the bot with "Also stop its database" ticked \(if it is stopped already, stop its database\), then Remove replica keeps the volume/);
    expect(h.replicaRemoved).toEqual([]);
  });

  it('names the stop of the database when the instance is stopped but its copy runs', async () => {
    writeRegistry({ ...worker, fleetDbReplica: REPLICA });
    h.inRecovery = 'error';
    const res = await fleetReplica.removeFleetReplica(bot(), { confirmPromoted: true });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/did not answer/);
    expect(res.error).toContain('If it keeps not answering, stop the bot with "Also stop its database" ticked (if it is stopped already, stop its database), then ');
    expect(res.error).not.toMatch(/docker stop/);
    expect(h.replicaRemoved).toEqual([]);
  });

  it('does not call an instance in error stopped when its copy runs unread', async () => {
    writeRegistry({ ...worker, status: 'error', fleetDbReplica: REPLICA });
    h.inRecovery = 'error';
    const res = await fleetReplica.removeFleetReplica(bot(), { confirmPromoted: true });
    expect(res.success).toBe(false);
    expect(res.error).toContain('stop the bot with "Also stop its database" ticked (if it is stopped already, stop its database)');
    expect(res.error).not.toMatch(/instance is stopped/);
    expect(h.replicaRemoved).toEqual([]);
  });

  it('says a running copy with no database identity on its record was not probed', async () => {
    const { user: _u, db: _d, ...bare } = REPLICA;
    writeRegistry({ ...worker, fleetDbReplica: bare });
    const res = await fleetReplica.removeFleetReplica(bot(), { confirmPromoted: true });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/no database identity/);
    expect(res.error).not.toMatch(/did not answer/);
    expect(res.error).toContain('To remove it, stop the bot with "Also stop its database" ticked (if it is stopped already, stop its database), then ');
    expect(h.replicaRemoved).toEqual([]);
  });

  it('records a standby copy, and an unread stopped one as unknown', async () => {
    writeRegistry({ ...worker, fleetDbReplica: REPLICA });
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(bot().fleetDbReplicaKept).toMatchObject([{ volume: REPLICA_VOL, held: 'standby' }]);
    writeRegistry({ ...worker, fleetDbReplica: REPLICA });
    h.running = 'false';
    h.inRecovery = 'error';
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(bot().fleetDbReplicaKept).toMatchObject([{ volume: REPLICA_VOL, held: 'unknown' }]);
  });
});

describe('NM56: the volumes Remove replica leaves', () => {
  const worker = { sourceType: 'git', sourceUrl: FLEET_URL, envVars: {}, fleetJoin: joinRecordFor('postgresql://replicator:fakepass@primary.invalid:5433/smdb') };
  const LEFT1 = `${REPLICA_VOL}-2026-12-05T00-00-00-000Z`;
  const LEFT2 = `${REPLICA_VOL}-2026-12-06T00-00-00-000Z`;
  const keeper = (...volumes: string[]) => ({
    k: {
      id: 'k', sanitizedName: 'botk', displayName: 'Bot K', titleName: 'Bot K', status: 'stopped', sourceType: 'docker-image', envVars: {},
      createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z',
      keptSets: volumes.map((volume, i) => ({ id: `s${i}`, copy: { volume } })),
    },
  });
  const left = (volume: string) => ({ volume, removedAt: '2026-12-05T00:00:00.000Z', held: 'standby' });
  const wipedVolumes = () => h.spawns.filter((a) => a.some((s) => s.includes('rm -rf'))).map((a) => a[a.indexOf('-v') + 1].split(':')[0]);

  it('a new copy after Remove replica, with the plain name kept, takes the volume the removal left and asks before clearing it', async () => {
    writeRegistry({ ...worker, fleetDbReplica: { ...REPLICA, volume: LEFT1 } }, keeper(REPLICA_VOL));
    h.volumes.set(LEFT1, 'exists');
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: false, needsConfirm: true, confirmVolume: LEFT1 });
    expect(res.error).toContain(`The replica volume ${LEFT1} already exists`);
    expect(res.error).toMatch(/Remove replica left it on \d{4}-\d{2}-\d{2}, when it held a standby copy/);
    await new Promise((r) => setTimeout(r, 30));
    expect(wiped()).toBe(false);
  });

  it('a left volume that is itself kept data is never reused: the copy takes a stamped name and the left volume stays untouched and recorded', async () => {
    writeRegistry({ ...worker, fleetDbReplica: { ...REPLICA, volume: LEFT1 } }, keeper(REPLICA_VOL, LEFT1));
    h.volumes.set(LEFT1, 'exists');
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: true });
    await waitFor(() => !bot().fleetDbReplicaSeed);
    const volume = bot().fleetDbReplica?.volume;
    expect(volume).toMatch(new RegExp(`^${REPLICA_VOL}-\\d{4}-`));
    expect(volume).not.toBe(LEFT1);
    expect(wipedVolumes()).toEqual([volume]);
    expect(h.volumes.get(LEFT1)).toBe('exists');
    expect(bot().fleetDbReplicaKept).toMatchObject([{ volume: LEFT1, held: 'standby' }]);
  });

  it('a left volume removed by hand is not reused: the old rule names the volume, and the record stays', async () => {
    writeRegistry({ ...worker, fleetDbReplica: { ...REPLICA, volume: LEFT1 } });
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: true });
    await waitFor(() => !bot().fleetDbReplicaSeed);
    expect(bot().fleetDbReplica?.volume).toBe(REPLICA_VOL);
    expect(bot().fleetDbReplicaKept).toMatchObject([{ volume: LEFT1 }]);
  });

  it('two removals with no provision between them keep both volumes recorded, and a data-deleting Remove of the bot deletes both', async () => {
    writeRegistry({ ...worker, fleetDbReplica: { ...REPLICA, volume: LEFT1 } });
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    containerManager.updateInstanceFleetDbReplica('b1', { ...REPLICA, volume: LEFT2 });
    expect((await fleetReplica.removeFleetReplica(bot())).success).toBe(true);
    expect(bot().fleetDbReplicaKept).toMatchObject([{ volume: LEFT1 }, { volume: LEFT2 }]);
    await expect(containerManager.deleteBot('b1', false, false)).resolves.toBe(true);
    expect([...h.removedVolumes].sort()).toEqual([LEFT1, LEFT2]);
    expect(registered()).toBe(false);
  });

  it('a keep-data Remove of the bot deletes neither left volume', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1), left(LEFT2)] });
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    const res = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'true', keepEnv: 'false' } });
    expect(res.body).toMatchObject({ success: true });
    expect(h.removedVolumes).toEqual([]);
    expect(h.volumes.get(LEFT1)).toBe('exists');
    expect(h.volumes.get(LEFT2)).toBe('exists');
  });

  it('a data-deleting Remove of the bot leaves a left volume that is kept data, and its answer names it', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1), left(LEFT2)] }, keeper(LEFT1));
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    const res = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'false', keepEnv: 'false' } });
    expect(res.body).toMatchObject({ success: true });
    expect(h.removedVolumes).toEqual([LEFT2]);
    expect(h.volumes.get(LEFT1)).toBe('exists');
    expect(res.body.warning).toContain(`The replica volume ${LEFT1} that Remove replica left was not deleted: it is kept by Bot K's Kept data.`);
  });

  it('the seed that reuses a left volume clears that volume\'s record and only that one', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1), left(LEFT2)] });
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    const asked = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(asked).toMatchObject({ success: false, needsConfirm: true, confirmVolume: LEFT2 });
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, false, { confirmVolume: LEFT2 });
    expect(res).toMatchObject({ success: true });
    await waitFor(() => !bot().fleetDbReplicaSeed);
    expect(bot().fleetDbReplica?.volume).toBe(LEFT2);
    expect(wipedVolumes()).toEqual([LEFT2]);
    expect(bot().fleetDbReplicaKept).toEqual([left(LEFT1)]);
  });

  it('a first provision on a left volume whose service fails to start keeps that volume recorded', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'exists');
    h.applyFails = true;
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, false, { confirmVolume: LEFT1 });
    expect(res).toMatchObject({ success: true });
    await waitFor(() => bot().fleetDbReplicaSeed?.parked === true);
    expect(bot().fleetDbReplicaSeed?.lastError).toMatch(/standby service start failed/);
    expect(wipedVolumes()).toEqual([LEFT1]);
    expect(bot().fleetDbReplica).toBeUndefined();
    expect(bot().fleetDbReplicaKept).toEqual([{ ...left(LEFT1), held: 'cleared', clearedAt: expect.any(String) }]);
  });

  it('a seed that fails after clearing a promoted left volume records the volume as cleared', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'promoted' }, left(LEFT2)] });
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    h.applyFails = true;
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, false, { confirmVolume: LEFT2 });
    expect(res).toMatchObject({ success: true });
    await waitFor(() => bot().fleetDbReplicaSeed?.parked === true);
    expect(wipedVolumes()).toEqual([LEFT2]);
    expect(bot().fleetDbReplicaKept).toEqual([{ ...left(LEFT1), held: 'promoted' }, { ...left(LEFT2), held: 'cleared', clearedAt: expect.any(String) }]);
  });

  it('a data-deleting Remove deletes a cleared left volume without asking the promoted question', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'cleared', clearedAt: '2026-12-06T00:00:00.000Z' }] });
    h.volumes.set(LEFT1, 'exists');
    expect(await fleetReplica.instanceRemovalRefusal(bot(), false, false)).toBeNull();
    await expect(containerManager.deleteBot('b1', false, false)).resolves.toBe(true);
    expect(h.removedVolumes).toEqual([LEFT1]);
    expect(registered()).toBe(false);
  });

  it('the next provision over a cleared left volume says a provision cleared it and its seed did not finish', () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'cleared', clearedAt: '2026-12-06T00:00:00.000Z' }] });
    h.volumes.set(LEFT1, 'exists');
    const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440);
    expect(res).toMatchObject({ success: false, needsConfirm: true, confirmVolume: LEFT1 });
    expect(res.error).toContain('A provision cleared it on 2026-12-06, and that provision\'s seed did not finish');
    expect(res.error).not.toMatch(/promoted|writes no other database has/);
  });

  it('a provision whose left-volume record cannot be dropped after its service started still succeeds, and warns', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'exists');
    h.dropFails = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = fleetReplica.provisionFleetReplica(bot(), 'standby.invalid', 5440, false, { confirmVolume: LEFT1 });
      expect(res).toMatchObject({ success: true });
      await waitFor(() => !bot().fleetDbReplicaSeed);
      expect(bot().fleetDbReplicaSeed).toBeUndefined();
      expect(bot().fleetDbReplica?.volume).toBe(LEFT1);
      expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(new RegExp(`^\\[FleetReplica\\] b1: .*${LEFT1}.*could not be cleared \\(the registry could not be written \\(fake\\)\\)`)));
    } finally {
      warn.mockRestore();
    }
  });

  it('a keep-data Remove of the bot names each left volume that stays and removes none', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    h.volumes.set(LEFT1, 'exists');
    const res = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'true', keepEnv: 'false' } });
    expect(res.body).toMatchObject({ success: true });
    expect(res.body.warning).toContain(`The replica volume ${LEFT1} that Remove replica left stays; nothing records it after this delete.`);
    expect(h.removedVolumes).toEqual([]);
    expect(h.volumes.get(LEFT1)).toBe('exists');
  });

  it('a data-deleting Remove asks before deleting a left volume that held a promoted copy, and deletes nothing until confirmed', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'promoted' }] });
    h.volumes.set(LEFT1, 'exists');
    const asked = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'false', keepEnv: 'false' } });
    expect(asked.body).toMatchObject({ success: false, needsConfirm: true, confirmFlag: 'confirmPromoted' });
    expect(asked.body.error).toContain(`Remove replica left volume ${LEFT1} (left on 2026-12-05, held a promoted copy)`);
    expect(asked.body.error).toContain('deletes that volume');
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(/held a promoted copy/);
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
    await expect(containerManager.deleteBot('b1', false, false, false, true)).resolves.toBe(true);
    expect(h.removedVolumes).toEqual([LEFT1]);
  });

  it('an unknown left volume asks too; a standby one, or a promoted one kept with the data, does not', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'unknown' }] });
    h.volumes.set(LEFT1, 'exists');
    expect(await fleetReplica.instanceRemovalRefusal(bot(), false, false)).toMatchObject({ needsConfirm: true, confirmFlag: 'confirmPromoted' });
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] });
    expect(await fleetReplica.instanceRemovalRefusal(bot(), false, false)).toBeNull();
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'promoted' }] });
    expect(await fleetReplica.instanceRemovalRefusal(bot(), true, false)).toBeNull();
  });

  it('one question names every left volume that needs it', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'promoted' }, { ...left(LEFT2), removedAt: '2026-12-06T00:00:00.000Z', held: 'unknown' }] });
    h.volumes.set(LEFT1, 'exists');
    h.volumes.set(LEFT2, 'exists');
    const asked = await fleetReplica.instanceRemovalRefusal(bot(), false, false);
    expect(asked).toMatchObject({ needsConfirm: true, confirmFlag: 'confirmPromoted' });
    expect(asked!.error).toContain(`Remove replica left volumes ${LEFT1} (left on 2026-12-05, held a promoted copy) and ${LEFT2} (left on 2026-12-06,`);
    expect(asked!.error).toContain('deletes those volumes');
  });

  it('a promoted left volume docker did not answer for refuses the Remove, and the delete does not remove it when docker answers later', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'promoted' }] });
    h.volumes.set(LEFT1, 'exists');
    h.inspectAs.set(LEFT1, 'unknown');
    const refusal = await fleetReplica.instanceRemovalRefusal(bot(), false, false);
    expect(refusal?.needsConfirm).toBeUndefined();
    expect(refusal?.error).toMatch(new RegExp(`replica volume ${LEFT1} exists, so the manager can't confirm`));
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(/can't confirm/);
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
  });

  it('a promoted left volume whose other users cannot be confirmed refuses instead of skipping the question', async () => {
    const other = { o: { id: 'o', sanitizedName: 'boto', displayName: 'Bot O', status: 'stopped', sourceType: 'docker-image', envVars: {}, createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z' } };
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'promoted' }] }, other);
    fs.mkdirSync(path.join(h.dir, 'bots', 'o'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'bots', 'o', 'docker-compose.yml'), 'volumes: [data]\n');
    h.volumes.set(LEFT1, 'exists');
    const refusal = await fleetReplica.instanceRemovalRefusal(bot(), false, false);
    expect(refusal?.needsConfirm).toBeUndefined();
    expect(refusal?.error).toMatch(/the manager can't confirm no other bot uses it \(the compose of instance o cannot be read\); nothing was removed/);
  });

  it('the delete keeps a promoted left volume it was not confirmed for, even when the refusal saw it absent', async () => {
    writeRegistry({ ...worker, fleetDbReplicaKept: [{ ...left(LEFT1), held: 'promoted' }] });
    h.volumes.set(LEFT1, 'exists');
    h.inspectAs.set(LEFT1, 'absent');
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(new RegExp(`replica volume ${LEFT1} kept: it may hold a promoted copy`));
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
    expect(bot().fleetDbReplicaKept).toMatchObject([{ volume: LEFT1, held: 'promoted' }]);
  });

  it('a left volume whose other users cannot be confirmed is kept, and the instance and its record stay for a retry', async () => {
    const other = { o: { id: 'o', sanitizedName: 'boto', displayName: 'Bot O', status: 'stopped', sourceType: 'docker-image', envVars: {}, createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z' } };
    writeRegistry({ ...worker, fleetDbReplicaKept: [left(LEFT1)] }, other);
    fs.mkdirSync(path.join(h.dir, 'bots', 'o'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'bots', 'o', 'docker-compose.yml'), 'volumes: [data]\n');
    h.volumes.set(LEFT1, 'exists');
    await expect(containerManager.deleteBot('b1', false, false)).rejects.toThrow(new RegExp(`replica volume ${LEFT1} kept: the manager can't confirm no other bot uses it \\(the compose of instance o cannot be read\\)`));
    expect(h.removedVolumes).toEqual([]);
    expect(registered()).toBe(true);
    expect(bot().fleetDbReplicaKept).toEqual([left(LEFT1)]);
  });
});

describe('database dumps after the record is removed', () => {
  it('the dump listing and the removed-instance listing still answer after deleteBot', async () => {
    writeRegistry();
    const dumps = path.join(h.dir, 'backups', 'b1', 'fleet-postgres');
    fs.mkdirSync(dumps, { recursive: true });
    fs.writeFileSync(path.join(dumps, 'pre-decommission-1.dump'), 'x');
    await expect(containerManager.deleteBot('b1', false, false)).resolves.toBe(true);
    expect(registered()).toBe(false);
    const listed = await call('get', '/:id/fleet-backups', { params: { id: 'b1' } });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ success: true, removed: true, backups: [{ file: 'pre-decommission-1.dump' }] });
    const folders = await call('get', '/fleet/orphan-backups', {});
    expect(folders.body).toMatchObject({ success: true, folders: [{ id: 'b1', dumps: 1, folder: 'backups/b1/fleet-postgres' }] });
    fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
  });

  it('answers 404 for an id with no record and no dumps, and for a path-like id', async () => {
    writeRegistry();
    expect((await call('get', '/:id/fleet-backups', { params: { id: 'nobody' } })).status).toBe(404);
    expect((await call('get', '/:id/fleet-backups', { params: { id: '..' } })).status).toBe(404);
    expect((await call('get', '/fleet/orphan-backups', {})).body).toMatchObject({ success: true, folders: [] });
  });

  it('lists nothing as removed while the registry cannot be read', async () => {
    const dumps = path.join(h.dir, 'backups', 'b1', 'fleet-postgres');
    fs.mkdirSync(dumps, { recursive: true });
    fs.writeFileSync(path.join(dumps, 'pre-decommission-1.dump'), 'x');
    fs.writeFileSync(registryPath, '{ torn');
    try {
      expect((await call('get', '/fleet/orphan-backups', {})).status).toBe(503);
      expect((await call('get', '/:id/fleet-backups', { params: { id: 'b1' } })).status).toBe(503);
    } finally {
      writeRegistry();
      fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
    }
  });
});

describe('a keep-data Remove of an instance whose copy was promoted', () => {
  const worker = { sourceType: 'git', sourceUrl: FLEET_URL, envVars: {}, fleetJoin: joinRecordFor('postgresql://replicator:fakepass@primary.invalid:5433/smdb'), fleetDbReplica: REPLICA };

  it('asks before removing over a promoted copy, and goes on once confirmed', async () => {
    writeRegistry(worker);
    h.inRecovery = 'f';
    const asked = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'true', keepEnv: 'true' } });
    expect(asked.status).toBe(409);
    expect(asked.body).toMatchObject({ success: false, needsConfirm: true, confirmFlag: 'confirmPromoted' });
    expect(asked.body.error).toMatch(/promoted/);
    expect(registered()).toBe(true);
    await expect(containerManager.deleteBot('b1', true, true)).rejects.toThrow(/promoted/);
    expect(registered()).toBe(true);
    const confirmed = await call('delete', '/:id', { params: { id: 'b1' }, query: { keepData: 'true', keepEnv: 'true', confirmPromoted: 'true' } });
    expect(confirmed.body).toMatchObject({ success: true });
    expect(registered()).toBe(false);
  });

  it('refuses when the running copy cannot be read, naming the stop that works on a stopped instance', async () => {
    writeRegistry(worker);
    h.inRecovery = 'error';
    const err = await containerManager.deleteBot('b1', true, true, false, true).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/can't confirm/);
    expect(err).toContain('stop the bot with "Also stop its database" ticked (if it is stopped already, stop its database)');
    expect(err).not.toMatch(/docker stop/);
    expect(registered()).toBe(true);
  });

  it('refuses a keep-data Remove over a running copy with no database identity, saying so', async () => {
    const { user: _u, db: _d, ...bare } = REPLICA;
    writeRegistry({ ...worker, fleetDbReplica: bare });
    const err = await containerManager.deleteBot('b1', true, true, false, true).then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/no database identity/);
    expect(err).not.toMatch(/did not answer/);
    expect(registered()).toBe(true);
  });

  it('dbm sends the promoted-copy confirm', async () => {
    let seen = '';
    const client = { request: async (_m: string, p: string) => { seen = p; return { ok: true, status: 200, body: { success: true } }; } };
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as any);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as any);
    try {
      await dispatch(client as any, ['bots', 'delete', 'b1'], { 'confirm-promoted': true }).catch(() => {});
    } finally {
      exit.mockRestore();
      out.mockRestore();
    }
    expect(seen).toMatch(/confirmPromoted=true/);
  });
});
