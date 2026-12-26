import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm180-fleet-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, wipeError: false };
});

vi.mock('child_process', async (importOriginal) => {
  const base = (await import('./join-fake')).childProcessMock(await importOriginal<typeof import('child_process')>()) as any;
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const spawn = (cmd: string, args: string[], opts?: any) => {
    if (!h.wipeError || !args.join(' ').includes('-exec rm -rf')) return base.spawn(cmd, args, opts);
    const child: any = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => true;
    // Node may emit an error with no close after it.
    setTimeout(() => child.emit('error', new Error('spawn docker EAGAIN')), 1);
    return child;
  };
  const mock = { ...base, spawn };
  return { ...mock, default: mock };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async () => ({ dm: 'sent' }),
}));
vi.mock('../../src/instance/fleetBackup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/fleetBackup')>()),
  dumpCopyForRebuild: async () => ({ success: true, file: 'copy-pre-rebuild-x.dump' }),
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const { docker } = await import('./join-fake');
  return {
    ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
    deployedComposeExists: () => true,
    removeFleetDbReplicaService: async () => { docker.running = 'false'; return { success: true }; },
  };
});

import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { certSource } from '../../src/instance/fleetJoin';
import * as fleetReplica from '../../src/instance/fleetReplica';
// Imported after fleetReplica: the other way round the two import each other past the fake above.
import * as fleetBackup from '../../src/instance/fleetBackup';
import { docker, fakeJoinRecord, fixtureCert, resetDocker } from './join-fake';

const REPLICA = {
  containerName: 'b-fleet-postgres-replica', volume: 'b-fleet-postgres-replica-data', slot: 'fleet_standby_b',
  primaryHost: 'main.invalid', primaryPort: 15432, publicHost: 'copy.invalid', hostPort: 15433, certHost: 'copy.invalid',
  user: 'smdb', db: 'smdb', seededAt: 1,
};
const writeRegistry = (over: Record<string, unknown> = {}) => fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { b: {
  id: 'b', sanitizedName: 'b', displayName: 'B', titleName: 'B', status: 'running', sourceType: 'git', sourceUrl: 'https://example.invalid/fake/super-modular-discord-bot',
  envVars: { DATA_BACKEND: 'postgres' }, createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z',
  fleetLogin: { password: envManager.encrypt('Own-Machine-Secret-01') }, fleetJoin: fakeJoinRecord(), fleetDbReplica: REPLICA, ...over,
} } }));
const bot = () => containerManager.getBot('b')!;
const realFetch = certSource.fetch;

beforeEach(() => {
  resetDocker();
  docker.copy = 'true||7001|1|0/4000000';
  h.wipeError = false;
  certSource.fetch = fixtureCert;
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', 'b', 'env'), { recursive: true });
  writeRegistry();
});
afterEach(() => { vi.useRealTimers(); });
afterAll(() => {
  certSource.fetch = realFetch;
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('NM180 the claim floor', () => {
  it('a floor written while the second of two others is still being written waits for it, so each is kept on disk', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = fleetBackup.writeClaimFloor('b', 5);
    const second = fleetBackup.writeClaimFloor('b', 7);
    expect(await first).toBeNull();
    const third = fleetBackup.writeClaimFloor('b', 9);
    expect(await Promise.all([second, third])).toEqual([null, null]);
    expect(fleetBackup.readClaimFloor('b')).toEqual({ ok: true, claim: 9, disk: 9 });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('NM180 the helper container that clears the volume of a copy', () => {
  const helperRemovals = () => docker.calls.filter(a => a[0] === 'rm' && a[2] === `${REPLICA.volume}-helper`).length;
  const rebuild = async (): Promise<string | undefined> => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    expect(fleetReplica.startAutoRebuild(bot(), 'absent', async () => true)).toEqual({ started: true });
    for (let i = 0; i < 500 && !(bot().fleetDbReplicaSeed?.parked && containerManager.isBotBusy('b') === null); i++) await vi.advanceTimersByTimeAsync(10);
    return bot().fleetDbReplicaSeed?.lastError;
  };

  it('a docker client that ends with an error and no text of its own stops the rebuild, and says that docker run failed', async () => {
    h.wipeError = true;
    expect(await rebuild()).toBe('could not clear the replica volume: docker run failed');
    expect(docker.events).not.toContain('basebackup');
  });

  it.each([
    { name: 'its client ended with an error', wipeError: true },
    { name: 'it ended with an exit code', wipeError: false },
  ])('is not removed at its time limit once $name: a later helper of the same name keeps running', async ({ wipeError }) => {
    h.wipeError = wipeError;
    docker.wipeFail = 'rm: busy';
    expect(await rebuild()).toMatch(/^could not clear the replica volume: /);
    const before = helperRemovals();
    expect(before).toBe(1);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(helperRemovals()).toBe(before);
  });
});

describe('NM180 Finish retire', () => {
  it('names both compose files that could not be edited, apart', async () => {
    const own = path.join(h.dir, 'bots', 'b', 'docker-compose.yml');
    const casaos = path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b', 'docker-compose.yml');
    const url = 'postgresql://smdb:x@b-fleet-postgres:5432/smdb';
    writeRegistry({
      sourceUrl: 'https://example.invalid/other/app', envVars: {}, fleetJoin: undefined, fleetDbReplica: undefined,
      fleetDbReplicaSeed: {
        purpose: 'reseed-stale-primary', phase: 'preparing', startedAt: 5, updatedAt: 5, primaryHost: 'main.invalid', primaryPort: 15432, slot: 'fleet_standby_b',
        committed: true, parked: true, lastError: 'x', pinsUnretired: ['APP_DB_URL'],
      },
    });
    for (const file of [own, casaos]) {
      // The folder stands where the rewrite puts its temporary file, so the rewrite is refused.
      fs.mkdirSync(`${file}.tmp`, { recursive: true });
      fs.writeFileSync(file, YAML.stringify({ name: 'b', services: { bot: { image: 'bot:latest', environment: { APP_DB_URL: url } } } }));
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = await fleetReplica.finishPinsRetire(bot());
    warn.mockRestore();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^APP_DB_URL could still not be removed \(/);
    expect(r.error).toContain(`(${own}, ${casaos} could not be edited). `);
  });
});
