import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm221-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('fs', async (importOriginal) => (await import('./nm221-steps')).stepsFsMock(await importOriginal<typeof import('fs')>()));
vi.mock('child_process', async (importOriginal) => (await import('./join-fake')).childProcessMock(await importOriginal<typeof import('child_process')>()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  volumeState: () => 'absent',
  listComposeContainers: async () => [],
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  deployedComposeExists: () => true,
  applyFleetDbReplicaService: async () => ({ success: true }),
  markPendingApplyIfRunning: async () => {},
}));

import * as fs from 'fs';
import * as path from 'path';
import { setConfigFiles } from '../../src/config/configFileManager';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { certDirOf, certSource, ensureProbeCert, writeCertFiles } from '../../src/instance/fleetJoin';
import { provisionFleetReplica } from '../../src/instance/fleetReplica';
import { fakeJoinRecord, FIXTURE_FP, FIXTURE_PEM, fixtureCert, resetDocker } from './join-fake';
import { disk, flushedWrite, onPlatform, platformBack, stepsOf } from './nm221-steps';

const bots = path.join(h.dir, 'bots');
const folder = (at: string) => `flush folder ${at}`;
const fp16 = FIXTURE_FP.slice(0, 16);
const realFetch = certSource.fetch;

beforeEach(() => {
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  resetDocker();
  certSource.fetch = fixtureCert;
  fs.rmSync(bots, { recursive: true, force: true });
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { b: {
    id: 'b', sanitizedName: 'b', displayName: 'B', titleName: 'B', status: 'running', sourceType: 'git',
    sourceUrl: 'https://example.invalid/fake/super-modular-discord-bot', envVars: { DATA_BACKEND: 'postgres' },
    createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z',
    fleetLogin: { password: envManager.encrypt('Own-Machine-Secret-01') }, fleetJoin: fakeJoinRecord(),
  } } }));
  fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: { s: { id: 's', url: 'https://example.invalid/o/r.git', branch: 'main', composeName: 'r' } } }));
  disk.steps.length = 0;
});
afterEach(() => {
  platformBack();
  expect([...disk.opened.values()]).toEqual([]);
  certSource.fetch = realFetch;
  vi.restoreAllMocks();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM221 the certificates the manager keeps are flushed', () => {
  it("a probe's certificate: each new folder in the folder above, then the file and its folder", () => {
    onPlatform('linux');
    const file = path.join(bots, 'b', 'fleet-join', `${fp16}.crt`);
    ensureProbeCert('b', FIXTURE_FP, FIXTURE_PEM);
    expect(disk.steps).toEqual([folder(h.dir), folder(bots), folder(path.join(bots, 'b')), ...flushedWrite(file)]);
    disk.steps.length = 0;
    ensureProbeCert('b', FIXTURE_FP, FIXTURE_PEM);
    expect(disk.steps).toEqual([]);
  });

  it('the certificate files the bot reads', async () => {
    onPlatform('linux');
    const bot = containerManager.getBot('b')!;
    expect(await writeCertFiles(bot, [FIXTURE_PEM])).toBeNull();
    const file = path.resolve(await certDirOf(bot), `${fp16}.crt`);
    expect(stepsOf(file)).toEqual(flushedWrite(file));
    expect(disk.steps).toContain(folder(path.dirname(path.dirname(file))));
  });

  it("the main's certificate a new copy is seeded with", async () => {
    onPlatform('linux');
    const file = path.join(bots, 'b', 'fleet-replica', 'primary-ca.crt');
    expect(provisionFleetReplica(containerManager.getBot('b')!, 'copy.invalid', 15433)).toEqual({ success: true, started: true });
    await vi.waitFor(() => {
      const seed = containerManager.getBot('b')!.fleetDbReplicaSeed;
      expect(!seed || seed.parked).toBeTruthy();
    }, { timeout: 20_000 });
    expect(fs.readFileSync(file, 'utf-8')).toBe(FIXTURE_PEM);
    expect(stepsOf(file)).toEqual(flushedWrite(file));
  });
});

describe("NM221 a new bot's folders are flushed in the folder above before a file in them is saved", () => {
  const before = (first: string, then: string) => {
    expect(disk.steps).toContain(first);
    expect(disk.steps.indexOf(first)).toBeLessThan(disk.steps.indexOf(then));
  };

  it('a bot made from a source: the bot folder and its env folder, before the env store and the record', async () => {
    onPlatform('linux');
    const made = await containerManager.createInstance({ sourceId: 's', displayName: 'New one', envVars: { DISCORD_TOKEN: 'x' } });
    const env = path.join(bots, made.id, 'env');
    const saved = `rename ${path.join(env, 'storage.json')}`;
    before(folder(bots), saved);
    before(folder(path.dirname(env)), saved);
    before(saved, `rename ${path.join(h.dir, 'instances.json')}`);
  });

  it('a bot made from an image: the bot folder and its data folder, before the record', async () => {
    onPlatform('linux');
    const made = await containerManager.createDockerImageInstance({ displayName: 'New two', imageRef: 'example/app:1' });
    const saved = `rename ${path.join(h.dir, 'instances.json')}`;
    before(folder(bots), saved);
    before(folder(path.join(bots, made.id)), saved);
  });

  it('the generated database passwords and the config files, saved in an env folder that is not there yet', () => {
    onPlatform('linux');
    const saves: Array<[string, string, () => void]> = [
      ['p', 'backingServices.json', () => envManager.addBackingPasswords('p', { db: 'pw' })],
      ['c', 'configFiles.json', () => setConfigFiles('c', [{ path: '/app/config.json', body: '{}' }])],
    ];
    for (const [id, name, save] of saves) {
      fs.rmSync(bots, { recursive: true, force: true });
      disk.steps.length = 0;
      save();
      const env = path.join(bots, id, 'env');
      expect(disk.steps).toEqual([folder(h.dir), folder(bots), folder(path.join(bots, id)), ...flushedWrite(path.join(env, name))]);
    }
  });

  it('on Windows no folder is opened', async () => {
    onPlatform('win32');
    await containerManager.createInstance({ sourceId: 's', displayName: 'New three', envVars: { DISCORD_TOKEN: 'x' } });
    ensureProbeCert('b', FIXTURE_FP, FIXTURE_PEM);
    expect(disk.steps.filter(s => s.startsWith('flush folder'))).toEqual([]);
    expect(disk.steps).toContain(`rename ${path.join(bots, 'b', 'fleet-join', `${fp16}.crt`)}`);
  });
});
