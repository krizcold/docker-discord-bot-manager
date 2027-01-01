import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM246: how often docker restarted the app of a bot that never reports since a work, where docker's count begins again
// at 0 with a start by hand. First the rule alone, then works of the real containerManager on nm72-fake.ts's docker.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm246-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, pushed: [] as Array<{ type: string; data: any }> };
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
vi.mock('../../src/instance/backupCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/backupCheck')>()),
  notifyOwner: async () => ({ dm: 'sent' }),
}));

import * as fs from 'fs';
import * as path from 'path';
import { logCollectors } from '../../src/build/logCollector';
import * as containerManager from '../../src/docker/containerManager';
import type { LaneResult } from '../../src/docker/containerManager';
import { forgetReport } from '../../src/instance/botReport';
import { AppLook, endUnseen, restartsSince } from '../../src/instance/work';
import { answer, fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const UNSEEN = "The manager can't see whether it answers in Discord.";

describe('the restarts since a work, from the looks before and after it', () => {
  type State = 'runs' | 'restarting' | 'ended';
  const look = (id: string, state: State, count: number, startedAt: string): AppLook & { run: NonNullable<AppLook['run']> } =>
    ({ id, run: { restarting: state === 'restarting', running: state !== 'ended', count, startedAt } });
  const BEFORE = 'T1';
  const LATER = 'T2';

  it.each<[string, AppLook | null | undefined, AppLook & { run: NonNullable<AppLook['run']> }, ReturnType<typeof restartsSince>]>([
    ['1 no container before, never restarted', null, look('a', 'runs', 0, LATER), { count: 0 }],
    ['1 no container before, restarted twice', null, look('a', 'runs', 2, LATER), { count: 2 }],
    ['2 another container, with fewer restarts than the one before', look('a', 'runs', 3, BEFORE), look('b', 'runs', 1, LATER), { count: 1 }],
    ['2 another container, with more restarts than the one before', look('a', 'runs', 1, BEFORE), look('b', 'runs', 3, LATER), { count: 3 }],
    ['2 another container, and docker did not say how the one before ran', { id: 'a', run: null }, look('b', 'runs', 2, LATER), { count: 2 }],
    ['3 docker did not answer before, never restarted', undefined, look('a', 'runs', 0, LATER), { count: 0 }],
    ['3 docker did not say how it ran before, never restarted', { id: 'a', run: null }, look('a', 'runs', 0, LATER), { count: 0 }],
    ['4 docker did not answer before, restarted', undefined, look('a', 'runs', 3, LATER), null],
    ['4 docker did not say how it ran before, restarted', { id: 'a', run: null }, look('a', 'restarting', 3, LATER), null],
    ['5 ended and started, no restart', look('a', 'ended', 2, BEFORE), look('a', 'runs', 0, LATER), { count: 0 }],
    ['5 ended and started, fewer restarts than before', look('a', 'ended', 3, BEFORE), look('a', 'runs', 1, LATER), { count: 1 }],
    ['5 ended and started, as many restarts as before', look('a', 'ended', 1, BEFORE), look('a', 'runs', 1, LATER), { count: 1 }],
    ['5 ended and started, more restarts than before', look('a', 'ended', 1, BEFORE), look('a', 'runs', 4, LATER), { count: 4 }],
    ['6 runs on, never restarted', look('a', 'runs', 0, BEFORE), look('a', 'runs', 0, BEFORE), { count: 0 }],
    ['6 runs on, with restarts from before', look('a', 'runs', 3, BEFORE), look('a', 'runs', 3, BEFORE), { count: 0 }],
    ['7 ended since, and docker is about to restart it', look('a', 'runs', 3, BEFORE), look('a', 'restarting', 4, BEFORE), { count: 1 }],
    ['8 ran and was started by hand, no restart', look('a', 'runs', 3, BEFORE), look('a', 'runs', 0, LATER), { count: 0 }],
    ['8 ran and was started by hand, fewer restarts than before', look('a', 'runs', 3, BEFORE), look('a', 'runs', 2, LATER), { count: 2 }],
    ['8 was restarting and was started by hand, fewer restarts than before', look('a', 'restarting', 3, BEFORE), look('a', 'runs', 1, LATER), { count: 1 }],
    ['9 ran and was started by hand, no restart ever', look('a', 'runs', 0, BEFORE), look('a', 'runs', 0, LATER), { count: 0 }],
    ['9 ran and was started by hand, as many restarts as before', look('a', 'runs', 2, BEFORE), look('a', 'runs', 2, LATER), { count: 2 }],
    ['10 was restarting, and that restart came', look('a', 'restarting', 4, BEFORE), look('a', 'runs', 4, LATER), { count: 1, least: true }],
    ['11 ran, more restarts than before', look('a', 'runs', 1, BEFORE), look('a', 'runs', 3, LATER), { count: 2, least: true }],
    ['11 was restarting, more restarts than before', look('a', 'restarting', 1, BEFORE), look('a', 'restarting', 4, LATER), { count: 3, least: true }],
    ['a 0 while docker restarts it: runs on', look('a', 'restarting', 3, BEFORE), look('a', 'restarting', 3, BEFORE), { count: 1 }],
    ['a 0 while docker restarts it: no container before', null, look('a', 'restarting', 0, LATER), { count: 1 }],
  ])('%s', (_name, before, after, told) => {
    expect(restartsSince(before, after)).toEqual(told);
  });

  it.each([
    [{ count: 0 }, 0, 'good', UNSEEN],
    [{ count: 1 }, 1, 'unsure', 'Docker has restarted it once since.'],
    [{ count: 3 }, 3, 'unsure', 'Docker has restarted it 3 times since.'],
    [{ count: 1, least: true as const }, 4, 'unsure', 'Docker has restarted it at least once since.'],
    [{ count: 2, least: true as const }, 3, 'unsure', 'Docker has restarted it at least 2 times since.'],
    [null, 3, 'unsure', "Docker has restarted its container 3 times. Can't confirm whether that was since: docker did not give the count from before."],
    [null, 0, 'unsure', "Can't confirm that it still runs: docker did not answer."],
  ])('%j of %i in all is told as %s', (restarts, total, outcome, text) => {
    expect(endUnseen('B1 was started.', restarts, total)).toEqual({ outcome, text: `B1 was started. ${text}` });
  });
});

describe('the end of a work whose bot never reports', () => {
  const bench = goingBackBench(h);
  const APP = 'b1-app-1';
  const LONG = 90_000;
  const app = () => fake.containers[APP];
  const told = () => {
    const { outcome, text } = JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).instances.b1.lastWork;
    return { outcome, text };
  };

  const realTimeout = globalThis.setTimeout;
  async function run(work: Promise<LaneResult>): Promise<void> {
    let over = false;
    const end = work.finally(() => { over = true; });
    end.catch(() => {});
    while (!over) {
      await vi.advanceTimersByTimeAsync(10);
      await new Promise<void>(resolve => { realTimeout(resolve, 1); });
    }
    expect(await end).toMatchObject({ success: true });
  }
  const start = () => run(containerManager.startBot('b1'));

  /** Docker's restart policy restarts the app this often. */
  const policyRestarts = (times: number) => { Object.assign(app(), { restarts: (app().restarts ?? 0) + times, startedAt: ++fake.starts }); };
  /** Runs once the containers of a start are up, while it still holds the lock. */
  const onceStarted = (then: () => void) => {
    logCollectors.get('b1').on('log', (entry: { message: string }) => { if (entry.message === '[Success] B1 is now running!') then(); });
  };
  /** Compose keeps the container of an app that did not change, as it does for an image the manager did not build. */
  function composeKeepsApp(): void {
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker' || !args.includes('--renew-anon-volumes')) return undefined;
      return { code: 0, out: answer(args.filter(a => a !== '--renew-anon-volumes')), err: '' };
    };
  }
  /** A bot whose app has these restarts, and a change that waits, so that the next start applies it. */
  async function botWith(restarts: number, state: 'running' | 'restarting' | 'exited'): Promise<{ created: number; startedAt?: number }> {
    bench.writeBot(false, { sourceUrl: 'https://github.com/x/plain-bot' });
    await run(bench.runningBot(false).then(() => ({ success: true })));
    bench.patchRecord({ pendingApply: true });
    Object.assign(app(), { restarts, state });
    const { created, startedAt } = app();
    return { created, startedAt };
  }

  beforeAll(() => bench.makeOrigin(), LONG);
  beforeEach(() => {
    bench.reset();
    for (const left of ['active-ops.json', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
    containerManager.loadOpRecords();
    forgetReport('b1');
    for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
    vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    logCollectors.remove('b1');
  });
  afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

  it('had ended after 1 restart, is started and restarted once: that one is told', async () => {
    const { created } = await botWith(1, 'exited');
    composeKeepsApp();
    onceStarted(() => policyRestarts(1));
    await start();
    expect(app()).toMatchObject({ created, restarts: 1 });
    expect(told()).toEqual({ outcome: 'unsure', text: 'B1 was started. Docker has restarted it once since.' });
  }, LONG);

  it('had ended after 2 restarts and is started: good', async () => {
    const { created } = await botWith(2, 'exited');
    composeKeepsApp();
    await start();
    expect(app()).toMatchObject({ created, restarts: 0 });
    expect(told()).toEqual({ outcome: 'good', text: `B1 was started. ${UNSEEN}` });
  }, LONG);

  it('runs after 3 restarts, and the work does not start it: good', async () => {
    const { created, startedAt } = await botWith(3, 'running');
    composeKeepsApp();
    await start();
    expect(app()).toMatchObject({ created, startedAt, restarts: 3 });
    expect(told()).toEqual({ outcome: 'good', text: `The waiting change was applied to B1. ${UNSEEN}` });
  }, LONG);

  it('runs after 1 restart, is restarted by the work and then twice by docker: two are told', async () => {
    const { created } = await botWith(1, 'running');
    onceStarted(() => policyRestarts(2));
    await run(containerManager.restartBot('b1'));
    expect(app().created).not.toBe(created);
    expect(told()).toEqual({ outcome: 'unsure', text: 'B1 was restarted. Docker has restarted it 2 times since.' });
  }, LONG);

  it('runs after 1 restart, is kept by the work and restarted twice: at least two, since docker does not say whether it was started by hand too', async () => {
    const { created } = await botWith(1, 'running');
    composeKeepsApp();
    onceStarted(() => policyRestarts(2));
    await start();
    expect(app()).toMatchObject({ created, restarts: 3 });
    expect(told()).toEqual({ outcome: 'unsure', text: 'The waiting change was applied to B1. Docker has restarted it at least 2 times since.' });
  }, LONG);

  it('was between two restarts when the work began, and that restart came: at least one', async () => {
    const { created } = await botWith(4, 'restarting');
    composeKeepsApp();
    await start();
    expect(app()).toMatchObject({ created, state: 'running', restarts: 4 });
    expect(told()).toEqual({ outcome: 'unsure', text: 'The waiting change was applied to B1. Docker has restarted it at least once since.' });
  }, LONG);
});
