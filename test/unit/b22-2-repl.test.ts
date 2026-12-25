import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { trackLanes } from './lanes';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b22-2-repl-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, refuseEnv: false, refuseDelete: '', refuseFlip: false, exec: 'f|||\n', conninfo: '' };
});

// A fake docker: inspect says running, exec answers h.exec, and every psql
// through spawn answers an empty result with exit 0.
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const { roleVerifierAnswer } = await import('./join-fake');
  const execFile = (_cmd: string, args: string[], opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    if (args[0] === 'inspect') setImmediate(() => done(null, 'true\n', ''));
    else if (args[0] === 'exec' && args.join(' ').includes('pg_authid')) setImmediate(() => done(null, roleVerifierAnswer('Db-Secret-0123456789'), ''));
    else if (args[0] === 'exec' && h.conninfo && args.join(' ').includes("grep '^primary_conninfo'")) setImmediate(() => done(null, h.conninfo, ''));
    else if (args[0] === 'exec') setImmediate(() => done(null, h.exec, ''));
    else setImmediate(() => done(null, '', ''));
    const child: any = new EventEmitter();
    child.stdin = new PassThrough();
    return child;
  };
  const spawn = () => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    setTimeout(() => { child.stdout.end(''); child.stderr.end(''); setTimeout(() => child.emit('close', 0), 1); }, 1);
    return child;
  };
  const routed = (await import('./roles-fake')).rolesExecFile(execFile as any, spawn as any, /pg_authid/);
  return { ...real, execFile: routed, spawn, default: { ...real, execFile: routed, spawn } };
});
vi.mock('../../src/env/manager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/env/manager')>();
  return {
    ...real,
    setEnvVars: (id: string, vars: Record<string, string>) => {
      if (h.refuseEnv) throw new Error('ENOSPC: no space left on device');
      return real.setEnvVars(id, vars);
    },
    deleteEnvVar: (id: string, key: string) => {
      if (h.refuseDelete === key) throw new Error('ENOSPC: no space left on device');
      return real.deleteEnvVar(id, key);
    },
  };
});
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    adoptFleetDbReplicaAsPrimary: (...args: Parameters<typeof real.adoptFleetDbReplicaAsPrimary>) => {
      if (h.refuseFlip) throw new Error('ENOSPC: no space left on device');
      return real.adoptFleetDbReplicaAsPrimary(...args);
    },
  };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { disableFleetReplication as disableInLane, enableFleetReplication as enableInLane } from '../../src/instance/fleetReplication';
import * as fleetReplica from '../../src/instance/fleetReplica';
const lanes = trackLanes();
const disableFleetReplication = lanes.wrap(disableInLane);
const enableFleetReplication = lanes.wrap(enableInLane);
const adoptPromotedReplica = lanes.wrap(fleetReplica.adoptPromotedReplica);
lanes.settleAfterEach(['b1b1b1b1-0000-4000-8000-000000000001']);

const dbUrl = 'postgresql://smdb:Db-Secret-0123456789@bot1-fleet-postgres:5432/smdb';
const fleetDb = { containerName: 'bot1-fleet-postgres', user: 'smdb', db: 'smdb', volume: 'bot1-fleet-postgres-data', password: 'Db-Secret-0123456789' };
const replication = { role: 'replicator', password: 'Repl-Secret-0123456789', hostPort: 15432, publicHost: 'primary.invalid', certHost: 'primary.invalid', slotWalKeepMb: 4096 };
const REPLICA = {
  containerName: 'bot1-fleet-postgres-replica', volume: 'bot1-fleet-postgres-replica-data', slot: 'fleet_standby_b1',
  primaryHost: 'primary.invalid', primaryPort: 5433, publicHost: 'standby.invalid', hostPort: 5440, certHost: 'standby.invalid',
  user: 'smdb', db: 'smdb',
};

const writeRegistry = (extra: Record<string, unknown> = {}): void => {
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({
    instances: {
      'b1b1b1b1-0000-4000-8000-000000000001': {
        id: 'b1b1b1b1-0000-4000-8000-000000000001', sanitizedName: 'bot1', displayName: 'Bot 1', titleName: 'Bot 1', status: 'running',
        sourceType: 'git', sourceUrl: 'https://example.invalid/fake/super-modular-discord-bot',
        envVars: { DATA_BACKEND: 'postgres' },
        createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z',
        ...extra,
      },
    },
  }));
};
const bot = () => containerManager.getBot('b1b1b1b1-0000-4000-8000-000000000001')!;

beforeEach(() => {
  h.refuseEnv = false;
  h.refuseDelete = '';
  h.refuseFlip = false;
  h.exec = 'f|||\n';
  h.conninfo = '';
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', 'b1b1b1b1-0000-4000-8000-000000000001', 'env'), { recursive: true });
});

afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('R42-J3: a Disable whose closing writes are refused names what changed and Disable again', () => {
  it('answers success:false with the real state', async () => {
    writeRegistry({ fleetDb: { ...fleetDb, replication } });
    envManager.setEnvVars('b1b1b1b1-0000-4000-8000-000000000001', { DATA_BACKEND_URL: dbUrl });
    h.refuseEnv = true;
    const res = await disableFleetReplication(bot());
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/slots are dropped and the join login and the machines' logins are closed/);
    expect(res.error).toMatch(/ENOSPC/);
    expect(res.error).toMatch(/press Disable replication again to finish it/);
    expect(bot().fleetDb?.replication?.disablingSince).toBeTypeOf('string');
  });
});

describe('R42-J3: an adopt whose env or record write is refused changes nothing', () => {
  for (const [label, conninfo] of [['without', ''], ['with', "primary_conninfo = 'host=primary.invalid port=5433 user=replicator password=Repl-Secret-0123456789 sslmode=verify-full'\n"]] as const) {
    it(`a refused env write leaves the standby a standby, ${label} the replicator credential in the copy`, async () => {
      writeRegistry({ fleetDbReplica: { ...REPLICA } });
      envManager.setEnvVars('b1b1b1b1-0000-4000-8000-000000000001', { DATA_BACKEND_URL: dbUrl });
      h.conninfo = conninfo;
      h.refuseEnv = true;
      const res = await adoptPromotedReplica(bot());
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/ENOSPC/);
      expect(res.error).toMatch(/not adopted; nothing was changed/);
      expect(res.error).not.toMatch(/Enable replication/);
      expect(bot().fleetDb).toBeUndefined();
      expect(bot().fleetDbReplica?.containerName).toBe(REPLICA.containerName);
    });
  }

  it('a refused record flip puts the env store back, with the replicator credential in the copy', async () => {
    writeRegistry({ fleetDbReplica: { ...REPLICA } });
    envManager.setEnvVars('b1b1b1b1-0000-4000-8000-000000000001', { DATA_BACKEND_URL: dbUrl });
    h.conninfo = "primary_conninfo = 'host=primary.invalid port=5433 user=replicator password=Repl-Secret-0123456789 sslmode=verify-full'\n";
    h.refuseFlip = true;
    const res = await adoptPromotedReplica(bot());
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/record could not be written \(ENOSPC.*not adopted; nothing was changed/);
    expect(bot().fleetDb).toBeUndefined();
    expect(envManager.getEnvVars('b1b1b1b1-0000-4000-8000-000000000001').DATA_BACKEND_URL).toBe(dbUrl);
  });

  it('lets Enable recover the password from a fallback when the manager env holds no URL', async () => {
    writeRegistry({ fleetDb: { ...fleetDb } });
    // Past the password the fake docker has no openssl, so the cert step fails; only the password refusal matters here.
    const res = await enableFleetReplication(bot(), 'primary.invalid', 15432, undefined, { dbPassword: 'Db-Secret-0123456789' } as any).catch((e: unknown) => ({ success: false, error: String(e) }));
    expect(res.error ?? '').not.toMatch(/Could not recover the database password/);
  });
});

describe('R43-J1: a re-seed whose pins retire was refused offers Finish retire', () => {
  const seed = (extra: Record<string, unknown> = {}) => ({
    purpose: 'reseed-stale-primary', phase: 'preparing', startedAt: 4000, updatedAt: 4000,
    publicHost: 'standby.invalid', hostPort: 5440, primaryHost: 'primary.invalid', primaryPort: 5433, slot: 'fleet_standby_b1',
    committed: true, parked: true, lastError: 'the env pins could not be removed', pinsUnretired: ['DATA_BACKEND_URL', 'DATA_BACKEND'],
    ...extra,
  });

  it('removes the URL pin, keeps the mode key and says what the node is now', async () => {
    writeRegistry({ fleetDbReplicaSeed: seed() });
    envManager.setEnvVars('b1b1b1b1-0000-4000-8000-000000000001', { DATA_BACKEND_URL: dbUrl, DATA_BACKEND: 'postgres', OTHER: 'kept' });
    const res = await fleetReplica.finishPinsRetire(bot());
    expect(res.success).toBe(true);
    const stored = envManager.getEnvVars('b1b1b1b1-0000-4000-8000-000000000001');
    expect(stored.DATA_BACKEND_URL).toBeUndefined();
    expect(stored.DATA_BACKEND).toBe('postgres');
    expect(stored.OTHER).toBe('kept');
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toBeUndefined();
    expect(bot().fleetDbReplicaSeed?.lastError).toMatch(/env pins are removed/);
  });

  it('names the pin it could not retire', async () => {
    writeRegistry({ fleetDbReplicaSeed: seed() });
    envManager.setEnvVars('b1b1b1b1-0000-4000-8000-000000000001', { DATA_BACKEND_URL: dbUrl, DATA_BACKEND: 'postgres' });
    h.refuseDelete = 'DATA_BACKEND_URL';
    const res = await fleetReplica.finishPinsRetire(bot());
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/DATA_BACKEND_URL/);
    expect(envManager.getEnvVars('b1b1b1b1-0000-4000-8000-000000000001').DATA_BACKEND).toBe('postgres');
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toEqual(['DATA_BACKEND_URL']);
  });

  const ID = 'b1b1b1b1-0000-4000-8000-000000000001';
  const COMPOSE = path.join(h.dir, 'bots', ID, 'docker-compose.yml');
  const OTHER_APP = 'https://example.invalid/other/app';
  const writeCompose = (environment: Record<string, string>) => fs.writeFileSync(COMPOSE, YAML.stringify({ name: 'bot1', services: { bot: { image: 'bot:latest', environment } } }));
  const composeEnv = () => YAML.parse(fs.readFileSync(COMPOSE, 'utf-8')).services.bot.environment;
  /** A folder where the rewrite puts its temporary file: the compose reads, and its rewrite is refused. */
  const refuseCompose = () => fs.mkdirSync(`${COMPOSE}.tmp`);
  const composeWarning = `The database env pins could not be removed from ${COMPOSE}, which still set them: every start passes them to the bot, pointing it at the retired database, until those files are edited or rewritten`;
  const twoPins = { APP_DB_URL: dbUrl, APP_DB_READ_URL: dbUrl, OTHER: 'kept' };
  const undeclared = (vars: Record<string, string> = twoPins) => {
    writeRegistry({ sourceUrl: OTHER_APP, envVars: { ...vars }, fleetDbReplicaSeed: seed({ pinsUnretired: ['APP_DB_URL', 'APP_DB_READ_URL'] }) });
    envManager.setEnvVars(ID, vars);
    writeCompose(vars);
  };

  it('removes both recorded keys of an app with no capability record from the env store, the record and the compose', async () => {
    undeclared();
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
    expect(envManager.getEnvVars(ID)).toEqual({ OTHER: 'kept' });
    expect(bot().envVars).toEqual({ OTHER: 'kept' });
    expect(composeEnv()).toEqual({ OTHER: 'kept' });
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toBeUndefined();
    expect(bot().fleetDbReplicaSeed?.lastError).toMatch(/its env pins are removed now/);
  });

  it('names the recorded key it could not remove when the app has no capability record, and removes the other', async () => {
    undeclared();
    h.refuseDelete = 'APP_DB_URL';
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({
      success: false, error: 'APP_DB_URL could still not be removed (ENOSPC: no space left on device); the others are removed. Finish retire again once the store can be written',
    });
    expect(envManager.getEnvVars(ID)).toEqual({ APP_DB_URL: dbUrl, OTHER: 'kept' });
    expect(composeEnv()).toEqual({ APP_DB_URL: dbUrl, OTHER: 'kept' });
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toEqual(['APP_DB_URL']);
  });

  it('answers no success while a compose still sets a recorded key, and finishes once the file can be edited', async () => {
    undeclared();
    refuseCompose();
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({
      success: false, error: `APP_DB_URL, APP_DB_READ_URL could still not be removed (${COMPOSE} could not be edited). ${composeWarning}. Finish retire again once those files can be edited`,
    });
    expect(composeEnv()).toEqual(twoPins);
    expect(bot().fleetDbPinsWarning).toBe(composeWarning);
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toEqual(['APP_DB_URL', 'APP_DB_READ_URL']);
    expect(bot().fleetDbReplicaSeed?.lastError).toContain(`the env pins APP_DB_URL, APP_DB_READ_URL could not be removed (${COMPOSE} could not be edited), so this node stays pinned`);
    fs.rmdirSync(`${COMPOSE}.tmp`);
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
    expect(composeEnv()).toEqual({ OTHER: 'kept' });
    expect(bot().fleetDbPinsWarning).toBeUndefined();
  });

  it('keeps the saved compose warning when the store then refuses the key', async () => {
    undeclared();
    refuseCompose();
    await fleetReplica.finishPinsRetire(bot());
    fs.rmdirSync(`${COMPOSE}.tmp`);
    h.refuseDelete = 'APP_DB_URL';
    expect(await fleetReplica.finishPinsRetire(bot())).toMatchObject({ success: false });
    expect(composeEnv()).toEqual({ APP_DB_URL: dbUrl, OTHER: 'kept' });
    expect(bot().fleetDbPinsWarning).toBe(composeWarning);
  });

  it('names both a key the store kept and a key the compose kept', async () => {
    undeclared();
    refuseCompose();
    h.refuseDelete = 'APP_DB_URL';
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({
      success: false, error: `APP_DB_URL, APP_DB_READ_URL could still not be removed (ENOSPC: no space left on device). ${composeWarning}. Finish retire again once the store can be written and those files can be edited`,
    });
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toEqual(['APP_DB_URL', 'APP_DB_READ_URL']);
  });

  it('removes the URL key of the capability record too when the re-seed did not record it', async () => {
    const vars = { DATA_BACKEND_URL: dbUrl, APP_DB_URL: dbUrl, DATA_BACKEND: 'postgres' };
    writeRegistry({ fleetDbReplicaSeed: seed({ pinsUnretired: ['APP_DB_URL'] }) });
    envManager.setEnvVars(ID, vars);
    writeCompose(vars);
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true });
    expect(envManager.getEnvVars(ID)).toEqual({ DATA_BACKEND: 'postgres' });
    expect(composeEnv()).toEqual({ DATA_BACKEND: 'postgres' });
  });

  it('a compose that keeps only a key the re-seed did not record is a success with its warning', async () => {
    writeRegistry({ fleetDbReplicaSeed: seed({ pinsUnretired: ['APP_DB_URL'] }) });
    envManager.setEnvVars(ID, { DATA_BACKEND_URL: dbUrl, APP_DB_URL: dbUrl });
    writeCompose({ DATA_BACKEND_URL: dbUrl });
    refuseCompose();
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: true, warning: composeWarning });
    expect(envManager.getEnvVars(ID)).toEqual({});
    expect(bot().fleetDbReplicaSeed?.pinsUnretired).toBeUndefined();
  });

  it('a stopped re-seed that names no key says nothing was changed and stays as it is', async () => {
    writeRegistry({ sourceUrl: OTHER_APP, fleetDbReplicaSeed: seed({ pinsUnretired: [] }) });
    envManager.setEnvVars(ID, twoPins);
    const before = fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8');
    expect(await fleetReplica.finishPinsRetire(bot())).toEqual({ success: false, error: 'No re-seed on this instance is waiting for its env pins to be removed (nothing was changed)' });
    expect(envManager.getEnvVars(ID)).toEqual(twoPins);
    expect(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).toBe(before);
  });
});
