import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM133: a change to one bot's record fails the same way whether instances.json cannot be read or cannot be written;
// a bot that a readable file no longer lists stays silent.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm133-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: vi.fn(async () => 'docker'),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import * as detector from '../../src/casaos/detector';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { FLEET_DB } from './migrate-fake';
import { fake, resetFake } from './nm72-fake';

const REGISTRY = path.join(h.dir, 'instances.json');
const BOT_DIR = path.join(h.dir, 'bots', 'b1');
const COMPOSE = path.join(BOT_DIR, 'docker-compose.yml');
const BROKEN = /^The instance registry \(instances\.json\) cannot be read, so nothing was saved/;
const NOT_JSON = '{ not json';
const breakRegistry = () => fs.writeFileSync(REGISTRY, NOT_JSON);
const REPLICA = { containerName: 'b1-copy', volume: 'b1-copy-data', slot: 's', primaryHost: 'main.invalid', primaryPort: 1, user: 'smdb', db: 'smdb' };

function writeBot(over: Record<string, unknown> = {}): void {
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { b1: {
    id: 'b1', sanitizedName: 'b1', displayName: 'B1', titleName: 'B1', status: 'stopped', sourceType: 'git', sourceId: 'src1', sourceUrl: null,
    envVars: {}, lastBuiltCommit: null, createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', ...over,
  } } }));
}

beforeEach(() => {
  resetFake();
  vi.mocked(detector.getDeploymentMode).mockImplementation(async () => 'docker');
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(BOT_DIR, 'env'), { recursive: true });
  writeBot();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM133 each change to one bot\'s record', () => {
  const cm = containerManager;
  const changes: Array<[string, () => unknown, unknown]> = [
    ['the auto-update setting', () => cm.updateInstanceAutoUpdate('b1', true), null],
    ['the module repositories of the install', () => cm.setFirstRepos('b1', []), null],
    ['the state of a module repository', () => cm.patchFirstRepo('b1', 'r1', { error: null }), false],
    ['a module repository taken off', () => cm.dropFirstRepo('b1', 'r1'), null],
    ['the backup schedule', () => cm.updateInstanceFleetBackup('b1', { enabled: false }), { instance: null }],
    ['the replication record', () => cm.updateInstanceFleetDbReplication('b1', null), null],
    ['the image of the database', () => cm.updateCompanionRecord('b1', 'fleetDb', { image: 'x' }), false],
    ['the restart the database is owed', () => cm.markRestartOwed('b1', 'fleetDb', 'x'), undefined],
    ['the password of the database', () => cm.updateInstanceFleetDbPassword('b1', 'pw'), null],
    ['the copy', () => cm.updateInstanceFleetDbReplica('b1', null), null],
    ['the seed of the copy', () => cm.updateInstanceFleetDbReplicaSeed('b1', null), null],
    ['the warning about env values', () => cm.updateInstanceFleetDbPinsWarning('b1', null), undefined],
    ['a test restore', () => cm.updateInstanceFleetBackupTest('b1', 'postgres' as any, {}), undefined],
    ['the start of the backups', () => cm.updateInstanceFleetBackupStart('b1', 'postgres' as any, 1), undefined],
    ['a backup alert', () => cm.updateInstanceFleetBackupAlert('b1', 'postgres:dumps', null), undefined],
    ['the mark of a sent message', () => cm.markOwnerMessageSent('b1', 'k'), undefined],
    ['the login in front of the web address', () => cm.updateInstanceWebAuth('b1', 'public'), null],
    ['removed env keys', () => cm.removeBotEnvVars('b1', ['K']), null],
    ['another source', () => cm.reassignSource('b1', 'src2'), null],
    ['the ready mark of the web UI', () => cm.setWebUiReady('b1', true), undefined],
    ['the mark of a lane\'s stop', () => cm.clearLaneStop('b1'), undefined],
    ['a copy taken as the main', () => cm.adoptFleetDbReplicaAsPrimary('b1'), { success: false, error: 'Bot not found' }],
  ];

  it.each(changes)('%s: refused while instances.json does not read, and the file stays as it is', (_name, change) => {
    breakRegistry();
    expect(change).toThrow(BROKEN);
    expect(fs.readFileSync(REGISTRY, 'utf-8')).toBe(NOT_JSON);
  });

  it.each(changes)('%s: nothing is raised for a bot that is not listed', (_name, change, answer) => {
    const none = JSON.stringify({ instances: {} });
    fs.writeFileSync(REGISTRY, none);
    expect(change()).toEqual(answer);
    expect(fs.readFileSync(REGISTRY, 'utf-8')).toBe(none);
  });
});

describe('NM133 an edit of a bot', () => {
  it('env values are refused while instances.json does not read, and none reaches the env store', async () => {
    breakRegistry();
    await expect(containerManager.updateBot('b1', { envVars: { K: 'v' } })).rejects.toThrow(BROKEN);
    expect(envManager.getEnvVars('b1').K).toBeUndefined();
  });

  it('a new name is refused when instances.json stops reading while docker lists the names in use', async () => {
    let listed = false;
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'ps') { listed = true; breakRegistry(); }
      return undefined;
    };
    await expect(containerManager.updateBot('b1', { displayName: 'Other' })).rejects.toThrow(BROKEN);
    expect(listed).toBe(true);
  });

  it('a bot that is not listed answers null', async () => {
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {} }));
    expect(await containerManager.updateBot('b1', { envVars: { K: 'v' } })).toBeNull();
  });

  it('a removed env key goes back into the env store, and the error says that it was not removed', () => {
    envManager.setEnvVars('b1', { K: 'v' });
    breakRegistry();
    expect(() => containerManager.removeEnvKeyEverywhere('b1', 'K')).toThrow(/^The instance record could not be written \(The instance registry \(instances\.json\) cannot be read.*\), so K was not removed; retry the removal$/);
    expect(envManager.getEnvVars('b1').K).toBe('v');
  });

  it('the mark that a saved change waits for Apply is refused when instances.json stops reading while docker is asked', async () => {
    fs.writeFileSync(COMPOSE, 'services:\n  app:\n    image: img:1\n');
    fake.containers['b1-app-1'] = { project: 'b1', service: 'app', image: 'img:1', imageId: 'x', state: 'running', created: 1, def: '{}' };
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'ps') breakRegistry();
      return undefined;
    };
    await expect(containerManager.markPendingApplyIfRunning('b1')).rejects.toThrow(BROKEN);
  });
});

describe('NM133 a Delete whose instances.json stops reading before its first step', () => {
  it.each([
    ['with its data', false, BROKEN],
    ['keeping its data', true, /^The delete did not start: the manager could not record it before changing anything \(The instance registry \(instances\.json\) cannot be read/],
  ])('%s: refused, and nothing is removed', async (_name, keepData, text) => {
    fs.writeFileSync(COMPOSE, 'services:\n  app:\n    image: img:1\n');
    // Once the mode is known the file is read for the bot's name, and does not read from then on.
    let reads = -1;
    vi.mocked(detector.getDeploymentMode).mockImplementation(async () => { reads = 0; return 'docker'; });
    const state = storeFile.storeFileState;
    const broken = vi.spyOn(storeFile, 'storeFileState').mockImplementation(file => {
      if (reads >= 0 && file === REGISTRY && ++reads > 1) return { kind: 'broken', error: 'EIO' };
      return state(file);
    });
    try {
      await expect(containerManager.deleteBot('b1', keepData)).rejects.toThrow(text);
    } finally {
      broken.mockRestore();
    }
    expect(fs.existsSync(COMPOSE)).toBe(true);
    expect(fake.calls.filter(c => /^(rm|rmi|compose|volume rm)\b/.test(c))).toEqual([]);
  });
});

describe('NM133 a Stop whose instances.json does not read', () => {
  it('is refused before it begins, and docker gets no call', async () => {
    breakRegistry();
    expect(await containerManager.stopBot('b1')).toEqual({ success: false, error: expect.stringMatching(/^The instance registry \(instances\.json\) cannot be read.* Nothing was changed\.$/) });
    expect(fake.calls).toEqual([]);
  });

  it('says that the stop could not be recorded when the file stops reading once the stop began, and docker gets no call', async () => {
    writeBot({ laneStoppedAt: '2026-12-25T00:00:00.000Z' });
    const state = storeFile.storeFileState;
    let reads = 0;
    const broken = vi.spyOn(storeFile, 'storeFileState').mockImplementation(file => (
      file === REGISTRY && ++reads > 1 ? { kind: 'broken', error: 'EIO' } : state(file)));
    try {
      expect(await containerManager.stopBot('b1')).toEqual({ success: false, error: expect.stringMatching(/^The stop could not be recorded, so nothing was stopped: The instance registry \(instances\.json\) cannot be read/) });
    } finally {
      broken.mockRestore();
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('NM133 the removal of the main database', () => {
  beforeEach(() => writeBot({ fleetDb: { ...FLEET_DB, password: 'pw' } }));
  const breaksAt = (call: string, answer?: { code: number; out: string; err: string }) => {
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || !args.join(' ').startsWith(call)) return undefined;
      breakRegistry();
      return answer;
    };
  };

  it('instances.json stops reading while the volume is removed: the answer says that the record was not updated', async () => {
    breaksAt('volume rm');
    expect(await containerManager.retireFleetDbSidecar('b1')).toEqual({
      success: false, volumeRemoved: true,
      error: expect.stringMatching(new RegExp(`^the database volume ${FLEET_DB.volume} was removed, but its compose or record could not be updated: The instance registry \\(instances\\.json\\) cannot be read`)),
    });
  });

  it('instances.json stops reading while the container is not removed: the answer says why the mark stays', async () => {
    breaksAt('rm -f', { code: 1, out: '', err: 'device busy' });
    const r = await containerManager.retireFleetDbSidecar('b1');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/\(device busy\); its volume and record were kept; the record still marks the database as being removed \(The instance registry \(instances\.json\) cannot be read/);
  });
});

describe('NM173 a bot that a readable instances.json no longer lists', () => {
  const NONE = JSON.stringify({ instances: {} });

  it('the image of a database service is not written, and the refusal names the bot', () => {
    expect(() => containerManager.setDeployedServiceImage('zz', 'db', 'img:2')).toThrow(/^the bot zz is not in the instance registry, so nothing was saved$/);
  });

  it('gone while its database container is not removed: the answer says that the record no longer names the database', async () => {
    writeBot({ fleetDb: { ...FLEET_DB, password: 'pw' } });
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || !args.join(' ').startsWith('rm -f')) return undefined;
      fs.writeFileSync(REGISTRY, NONE);
      return { code: 1, out: '', err: 'device busy' };
    };
    expect(await containerManager.retireFleetDbSidecar('b1')).toEqual({
      success: false,
      error: `could not remove the database container ${FLEET_DB.containerName} (device busy); its volume and record were kept; the record still marks the database as being removed (the instance record no longer names this database), so Start refuses until a retry finishes`,
    });
  });

  it('gone while docker lists the names in use: a new name answers null', async () => {
    let listed = false;
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'ps') { listed = true; fs.writeFileSync(REGISTRY, NONE); }
      return undefined;
    };
    expect(await containerManager.updateBot('b1', { displayName: 'Other' })).toBeNull();
    expect(listed).toBe(true);
    expect(fs.readFileSync(REGISTRY, 'utf-8')).toBe(NONE);
  });

  it('gone before the first step of its Delete: the Delete still removes its containers and its folder', async () => {
    fs.writeFileSync(COMPOSE, 'services:\n  app:\n    image: img:1\n');
    // Once the mode is known the file is read for the bot's name, and lists no bot from then on.
    let reads = -1;
    vi.mocked(detector.getDeploymentMode).mockImplementation(async () => { reads = 0; return 'docker'; });
    const state = storeFile.storeFileState;
    const emptied = vi.spyOn(storeFile, 'storeFileState').mockImplementation(file => {
      if (reads >= 0 && file === REGISTRY && ++reads === 2) fs.writeFileSync(REGISTRY, NONE);
      return state(file);
    });
    try {
      expect(await containerManager.deleteBot('b1', false)).toBe(true);
    } finally {
      emptied.mockRestore();
    }
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(BOT_DIR)).toBe(false);
    expect(fake.calls.some(c => c.startsWith('compose ') && / down\b/.test(c))).toBe(true);
  });
});

describe('NM133 the restart a database is owed', () => {
  it('an instances.json that does not read: the console says that the clear could not be recorded', () => {
    breakRegistry();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let lines: string[];
    try {
      containerManager.clearOwedRestart('b1', 'fleetDb', 'x');
      lines = warn.mock.calls.map(c => String(c[0]));
    } finally {
      warn.mockRestore();
    }
    expect(lines).toEqual([expect.stringMatching(/^\[Database\] b1: the database container was recreated, but that could not be recorded, so the next start recreates it again: The instance registry/)]);
  });
});
