import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The join's reply when the running bot took the list, and a join called inside a lock the caller holds.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm5-l5-i-join-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, app: false as boolean | null, hook: null as Record<string, unknown> | null, place: undefined as 'json' | 'outside' | null | undefined };
});

vi.mock('child_process', async (o) => (await import('./join-fake')).childProcessMock(await o<typeof import('child_process')>()));
vi.mock('../../src/casaos/detector', async (o) => ({
  ...(await o<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => h.hook ?? ({ ok: true, status: 200, body: { success: true, applied: true } }),
}));
vi.mock('../../src/instance/dataPlace', async (o) => {
  const real = await o<typeof import('../../src/instance/dataPlace')>();
  return { ...real, dataPlace: (i: any) => (h.place === undefined ? real.dataPlace(i) : h.place) };
});
vi.mock('../../src/docker/containerManager', async (o) => ({
  ...(await o<typeof import('../../src/docker/containerManager')>()),
  markPendingApplyIfRunning: async () => undefined,
  appContainerRunning: async () => h.app,
}));

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import { addressesText, certSource, joinFleet, sendAddresses } from '../../src/instance/fleetJoin';
import { breakAtLookup, breakRegistry, fault, mendRegistry, reason, thenBreak } from './nm165-registry';
import { fakeJoinCode, FIXTURE_FP, FIXTURE_PEM, resetDocker } from './join-fake';

const SMDB = 'https://example.invalid/fake/super-modular-discord-bot';
const REGISTRY = path.join(h.dir, 'instances.json');
const NEXT = 'Joined the main at main.invalid:15432. The bot uses the 1 database address(es) from its next start (Apply or Restart on the bot screen).';
const realFetch = certSource.fetch;
const bot = () => containerManager.getBot('b')!;

beforeEach(() => {
  resetDocker();
  h.app = false;
  h.hook = null;
  h.place = undefined;
  certSource.fetch = async () => ({ ok: true, pem: FIXTURE_PEM, fp: FIXTURE_FP });
  fs.rmSync(path.join(h.dir, 'bots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(h.dir, 'bots', 'b', 'env'), { recursive: true });
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: { b: {
    id: 'b', sanitizedName: 'b', displayName: 'B', titleName: 'B', status: 'running', sourceType: 'git', sourceUrl: SMDB,
    envVars: { DATA_BACKEND: 'postgres' }, createdAt: '2026-10-24T00:00:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z',
  } } }, null, 2));
});
afterAll(() => {
  certSource.fetch = realFetch;
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('joinFleet', () => {
  it('the running bot took the list: the reply says it uses the addresses now', async () => {
    h.app = true;
    expect(await joinFleet(bot(), fakeJoinCode())).toEqual({
      success: true, addressCount: 1,
      message: 'Joined the main at main.invalid:15432. The bot uses the 1 database address(es) now. The running bot took the new database list.',
    });
  });
  it.each([
    ['json', ' The bot keeps its data in files, and its settings keep it on files, so it does not use the new database list.'],
    [null, " The running bot keeps its data in files, and the manager can't read the bot's settings, so it can't confirm whether the bot's next start uses the new database list."],
  ] as const)('the running bot answers 409 and the stored mode reads %s: the reply has only the join line and the files text', async (place, tail) => {
    h.app = true;
    h.hook = { ok: false, status: 409, error: 'e1' };
    h.place = place;
    expect(await joinFleet(bot(), fakeJoinCode())).toEqual({ success: true, addressCount: 1, message: 'Joined the main at main.invalid:15432.' + tail });
  });
  it('the running bot answers 409 and the stored mode is Postgres: the reply keeps the next start lead', async () => {
    h.app = true;
    h.hook = { ok: false, status: 409, error: 'e1' };
    expect(await joinFleet(bot(), fakeJoinCode())).toEqual({
      success: true, addressCount: 1,
      message: NEXT + ' The running bot keeps its data in files, so it uses the new database list from its next start (Apply or Restart on the bot screen).',
    });
  });
  it('inside a lock the caller holds, the join runs', async () => {
    const r = await containerManager.withExternalBotOp('b', 'test-op', () => joinFleet(bot(), fakeJoinCode(), { inLock: true }));
    expect(r).toEqual({ success: true, message: NEXT, addressCount: 1 });
  });
  it('inside a lock, an instance no longer in the registry is not found', async () => {
    const gone = { ...bot(), id: 'zz' };
    expect(await joinFleet(gone, fakeJoinCode(), { inLock: true })).toEqual({ success: false, error: 'Bot not found' });
  });
});

describe('NM165 a join whose instances.json stops reading', () => {
  const pending = () => {
    const reg = JSON.parse(fs.readFileSync(REGISTRY, 'utf-8'));
    reg.instances.b.fleetJoin = { code: '', host: 'main.invalid', port: 15432, db: 'smdb', fp: 'x', machine: 'main', joinedAt: 'x', addresses: [], pending: { since: 'x' } };
    fs.writeFileSync(REGISTRY, JSON.stringify(reg));
  };
  const breakAfterJoinSave = () => {
    const real = containerManager.updateInstanceFleetJoin;
    vi.spyOn(containerManager, 'updateInstanceFleetJoin').mockImplementation(thenBreak(real));
  };
  afterEach(() => { mendRegistry(); vi.restoreAllMocks(); });

  it('inside a lock the caller holds: the file is named, not a missing bot', async () => {
    const b = bot();
    breakRegistry();
    expect(await joinFleet(b, fakeJoinCode(), { inLock: true })).toEqual({ success: false, error: fault() });
  });

  it('under its own lock: the same, and nothing was changed', async () => {
    const b = bot();
    breakAtLookup(() => containerManager.isBotBusy('b') === 'fleet-join');
    expect(await joinFleet(b, fakeJoinCode())).toEqual({ success: false, error: `${fault()} Nothing was changed.` });
  });

  it('after the join code was saved: the database list that was not written is told, not a finished join', async () => {
    breakAfterJoinSave();
    const r = await joinFleet(bot(), fakeJoinCode());
    expect(r).toEqual({ success: false, error: `The join code is saved, but the Database URL could not be written (${reason()}). The manager writes it again within 5 minutes; press Join again to try now.` });
    mendRegistry();
    expect(bot().fleetJoin?.host).toBe('main.invalid');
    expect(envManager.getEnvVars('b').DATA_BACKEND_URL).toBeUndefined();
  });

  it('an owed join: the setting that could not be written is told', async () => {
    pending();
    breakAfterJoinSave();
    const r = await joinFleet(bot(), fakeJoinCode());
    expect((r as { error: string }).error).toBe(`The join code is saved, but DATA_BACKEND could not be set to postgres (${reason()}), so the bot's database list was not written. The manager tries again within 5 minutes; Join with the current main's join code tries now.`);
  });

  it('an owed join whose list was written: its record is not called gone', async () => {
    pending();
    envManager.setEnvVars('b', { DATA_BACKEND: 'postgres' });
    const real = envManager.setEnvVars;
    vi.spyOn(envManager, 'setEnvVars').mockImplementation(thenBreak(real));
    const r = await joinFleet(bot(), fakeJoinCode());
    expect((r as { error: string }).error).toBe(`The join code is saved, but the manager could not record that the join finished (${reason()}), so the bot does not start yet. The manager tries again within 5 minutes; Join with the current main's join code tries now.`);
  });

  it('the offer of the database list: not sent is told, not a bot that does not run', async () => {
    breakRegistry();
    const o = await sendAddresses('b');
    expect(o).toEqual({ state: 'pending', error: reason(), unsent: true });
    expect(addressesText(o)).toBe(` The new database list was not sent to the bot (${reason()}); a bot that runs uses it from its next start (Apply or Restart on the bot screen).`);
  });
});
