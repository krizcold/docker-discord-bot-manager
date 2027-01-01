import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The wait for "online" beside the operations of other modules, what is told of a bot that never reports, and the lock
// of a removal. docker is nm72-fake.ts and git is real.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nmm-online-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    /** Runs when the wait asks for the end of a schema backup; null when there was none. */
    onAsk: null as null | (() => void),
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
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async () => ({ dm: 'sent' }),
}));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => ({ ok: true, status: 200, body: { success: true, saved: true, restarting: true } }),
}));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));
vi.mock('../../src/instance/schemaBackup', async (o) => ({
  ...(await o<typeof import('../../src/instance/schemaBackup')>()),
  firstEndAfter: async () => {
    if (!h.onAsk) return null;
    h.onAsk();
    return Date.now();
  },
}));

import * as fs from 'fs';
import * as path from 'path';
import { logCollectors } from '../../src/build/logCollector';
import * as containerManager from '../../src/docker/containerManager';
import { forgetReport } from '../../src/instance/botReport';
import '../../src/instance/changeChain';
import type { ChainRecord } from '../../src/types';
import { resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, runningBot, onlineBot, makeOrigin, botSays, quiet, patchRecord } = bench;

const APP = 'b1-app-1';
const LONG = 90_000;
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const CHECK = { ...containerManager.UPDATE_CHECK };

async function waitedStart(): Promise<void> {
  await runningBot(false);
  expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
  expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
  expect(stored()).toMatchObject({ lastWork: { kind: 'start', text: `B1 was started. ${WAITS}`, waits: true }, onlineWait: { kind: 'start' } });
}

beforeAll(() => makeOrigin(), LONG);
beforeEach(() => {
  bench.reset();
  resetMigrate();
  for (const left of ['active-ops.json', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  forgetReport('b1');
  h.onAsk = null;
  Object.assign(containerManager.UPDATE_CHECK, CHECK);
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterEach(async () => {
  quiet();
  await vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 15_000, interval: 5 });
  containerManager.endOnlineWait('b1', 'next case');
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe("another module's operation during the wait for \"online\"", () => {
  it('that leaves the bot alone does not end the wait', async () => {
    await waitedStart();
    const { lastWork, onlineWait } = stored();
    await containerManager.withLoggedExternalBotOp('b1', 'db-image', async () => ({ success: true }));
    expect(stored()).toMatchObject({ lastWork, onlineWait });
  }, LONG);

  it('that stops the bot ends the wait, and the outcome names the stop', async () => {
    await waitedStart();
    await containerManager.withLoggedExternalBotOp('b1', 'db-image', () => containerManager.stopBotInOp('b1', 'db-image'));
    expect(stored().lastWork).toMatchObject({ kind: 'start', outcome: 'unsure', text: "B1 was started. Can't confirm that it is online: its stop began before it said so." });
    expect(stored()).not.toHaveProperty('onlineWait');
  }, LONG);
});

it('a start of a bot that never reports, whose ended container docker starts again: the restarts from before are not told as new ones', async () => {
  bench.writeBot(false, { sourceUrl: 'https://github.com/x/plain-bot' });
  await runningBot(false);
  Object.assign(fake.containers[APP], { state: 'exited', restarts: 3 });
  patchRecord({ status: 'stopped' });
  const { created } = fake.containers[APP];
  fake.extra = (cmd, args) => {
    if (cmd !== 'docker' || args[0] !== 'compose' || !args.includes('up')) return undefined;
    Object.assign(fake.containers[APP], { state: 'running', restarts: 0, startedAt: ++fake.starts });
    return { code: 0, out: '', err: '' };
  };
  expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
  expect(fake.containers[APP].created).toBe(created);
  expect(stored().lastWork).toMatchObject({ outcome: 'good', text: "B1 was started. The manager can't see whether it answers in Discord." });
}, LONG);

it('an update whose bot asks for a backup first: its log says from when the 10 minutes count', async () => {
  await onlineBot();
  containerManager.UPDATE_CHECK.waitingMs = 300;
  h.onAsk = () => botSays({ to: ['online'] });
  const line = '[Update] The bot asked for a backup of its database first; the 10 minutes count from the end of that backup';
  botSays({ to: ['waiting', 'it waits for a backup'] });
  expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
  expect(logCollectors.get('b1').getLogs().map(l => l.message).filter(m => m.startsWith('[Update] The bot asked'))).toEqual([line]);
}, LONG);

it('while a bot is removed its lock names the removal, and a start is refused with that', async () => {
  await runningBot(false);
  const during: unknown[] = [];
  fake.extra = (cmd, args) => {
    if (cmd === 'docker' && args[0] === 'compose' && args.includes('down') && during.length === 0) during.push(containerManager.isBotBusy('b1'), containerManager.startBot('b1').catch(String));
    return undefined;
  };
  expect(await containerManager.deleteBot('b1', false, false)).toBe(true);
  expect(await Promise.all(during)).toEqual(['delete', "Error: Operation 'delete' is already in progress for this bot"]);
}, LONG);

it('a save that fails on an error ending in a secret with dots: the outcome shows no part of the secret', async () => {
  await runningBot(false);
  const secret = 'dotted-secret-value..';
  patchRecord({ updateToken: secret });
  const rec: ChainRecord = { id: '00000000-0000-4000-8000-000000000001', kind: 'changes', step: 'save', startedAt: new Date().toISOString(), before: { state: 'running', ran: true } };
  expect(containerManager.openChainIf('b1', rec)).toBeNull();
  await containerManager.runChain('b1', rec, 'person', async () => ({ success: false, error: `the store refused ${secret}` }));
  expect(stored().lastWork.text).toBe("Can't confirm which of your last changes to B1 are saved: the store refused ***. Open its settings and save again what is missing.");
}, LONG);
