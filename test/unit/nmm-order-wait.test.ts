import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

// The set-up is that of m10-12-online.test.ts, without its dumps and routes.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nmm-order-wait-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => 'docker',
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => listing(),
    listContainersByBotId: async () => [],
    listPublishedHostPorts: () => new Map(),
    checkDockerConnection: async () => true,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => ({ ok: true, status: 200, body: { success: true, saved: true, restarting: true } }),
}));

import * as fs from 'fs';
import * as path from 'path';
import { logCollectors } from '../../src/build/logCollector';
import * as containerManager from '../../src/docker/containerManager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { resetMaintenanceState, runOrderInOp } from '../../src/instance/maintenance';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const SEC = 1000;
const LONG = 90_000;

const realTimeout = globalThis.setTimeout;
const breath = (ms = 1) => new Promise<void>(resolve => { realTimeout(resolve, ms); });
/** Runs an operation to its end while the clock moves slowly. */
async function run<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const end = work.finally(() => { over = true; });
  end.catch(() => {});
  while (!over) {
    await vi.advanceTimersByTimeAsync(10);
    await breath();
  }
  return end;
}
async function moveTo(time: number): Promise<void> {
  while (Date.now() < time) {
    await vi.advanceTimersByTimeAsync(Math.min(5 * SEC, time - Date.now()));
    await breath();
  }
  await breath(15);
}
const stored = (): any => JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).instances.b1;

beforeAll(() => bench.makeOrigin(), LONG);
beforeEach(() => {
  bench.reset();
  containerManager.loadOpRecords();
  forgetReport('b1');
  resetMaintenanceState();
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(async () => {
  recordReport('b1', 'online');
  await breath(15);
  vi.useRealTimers();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

it('the Off that a Put back orders for a bot whose app has ended leaves the wait for its online, which docker then ends', async () => {
  await run(bench.runningBot(false));
  expect(await run(containerManager.restartBot('b1'))).toMatchObject({ success: true });
  const { lastWork } = stored();
  expect(lastWork).toMatchObject({ waits: true, text: 'B1 was restarted. The manager waits until it says that it is online, 10 minutes at most.' });
  delete fake.containers['b1-app-1'];

  const order = await run(containerManager.withExternalBotOp('b1', 'put-back', () => runOrderInOp('b1', 'off', 'Back soon', 'put-back')));
  expect(order).toMatchObject({ settled: true });
  expect(stored()).toMatchObject({ maintenance: { state: 'off' }, onlineWait: { id: lastWork.id }, lastWork });

  await moveTo(Date.parse(lastWork.endedAt) + 130 * SEC);
  expect(stored().lastWork).toMatchObject({ id: lastWork.id, outcome: 'bad', text: 'B1 was restarted. It does not run now: docker shows no running container of it.' });
  expect(stored()).not.toHaveProperty('onlineWait');
}, LONG);
