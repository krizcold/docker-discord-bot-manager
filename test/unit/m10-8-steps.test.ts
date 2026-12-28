import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8: the steps of a running operation as data, in the log collector, in the operations and in the build-logs stream.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-steps-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm72-fake')).childProcessMock(await importOriginal()));
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => h.mode,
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
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import { LogCollector, logCollectors } from '../../src/build/logCollector';
import { buildFrameLine } from '../../src/cli/tui/api';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import { forgetReport } from '../../src/instance/botReport';
import type { WorkStep } from '../../src/types';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { fake } from './nm72-fake';
import { cutBench } from './nm86-cut';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, writeBot, runningBot, onlineBot, makeOrigin, reachOrigin, botSays, quiet } = bench;
const { takeCut, putBack, forgetCut, removeCut, boot, idle } = cutBench(h);

const short = (steps: WorkStep[]) => steps.map(s => `${s.id}:${s.state}`).join(' ');
const labels = (steps: WorkStep[]) => steps.map(s => s.label);
const steps = () => logCollectors.get('b1').getSteps();
/** Every list that b1's operations show from now on. */
function follow(): string[] {
  const seen: string[] = [];
  const log = logCollectors.get('b1');
  log.removeAllListeners('steps');
  log.on('steps', () => seen.push(short(log.getSteps())));
  return seen;
}

const router = createBotRoutes({ clients: new Set() } as any);
function openStream(id = 'b1'): { frames: any[]; ended: () => boolean } {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/build-logs' && l.route.methods.get);
  const frames: any[] = [];
  let ended = false;
  const res: any = {
    writable: true, writeHead: () => res, status: () => res, json: () => res, end: () => { ended = true; },
    write: (chunk: string) => { if (chunk.startsWith('data: ')) frames.push(JSON.parse(chunk.slice(6))); return true; },
  };
  layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, query: {}, on: () => {} }, res);
  return { frames, ended: () => ended };
}

beforeAll(makeOrigin, 60_000);
beforeEach(() => {
  bench.reset();
  fs.rmSync(path.join(h.dir, 'active-ops.json'), { force: true });
  forgetCut();
  forgetReport('b1');
  Object.assign(containerManager.UPDATE_CHECK, { boundMs: 60_000, waitingMs: 60_000 });
});
afterEach(() => {
  quiet();
  vi.useRealTimers();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  removeCut();
});

describe('M10-8 the list of steps in the log collector', () => {
  const begun = (...ids: string[]) => {
    const log = new LogCollector('x');
    log.beginOp('build');
    log.steps(ids);
    return log;
  };

  it('1. step in order: the one before is done, the next waits, each with its times; the end closes all', () => {
    vi.useFakeTimers({ now: 1000 });
    const log = begun('fetch', 'build', 'start');
    let events = 0;
    log.on('steps', () => { events++; });
    log.step('fetch');
    vi.setSystemTime(2000);
    log.step('build');
    expect(log.getSteps()).toEqual([
      { id: 'fetch', label: 'Getting the code', state: 'done', startedAt: 1000, endedAt: 2000 },
      { id: 'build', label: 'Building', state: 'working', startedAt: 2000 },
      { id: 'start', label: 'Starting', state: 'waiting' },
    ]);
    vi.setSystemTime(3000);
    log.step('start');
    vi.setSystemTime(4000);
    log.endOp('done');
    expect(log.getSteps()).toEqual([
      { id: 'fetch', label: 'Getting the code', state: 'done', startedAt: 1000, endedAt: 2000 },
      { id: 'build', label: 'Building', state: 'done', startedAt: 2000, endedAt: 3000 },
      { id: 'start', label: 'Starting', state: 'done', startedAt: 3000, endedAt: 4000 },
    ]);
    expect(events).toBe(4);
  });

  it('2. a step that is passed over was not needed; a failed end leaves the working one failed and the rest not reached', () => {
    const log = begun('fetch', 'build', 'start', 'online');
    log.step('fetch');
    log.step('start');
    expect(short(log.getSteps())).toBe('fetch:done build:not-needed start:working online:waiting');
    log.endOp('failed', 'boom');
    expect(short(log.getSteps())).toBe('fetch:done build:not-needed start:failed online:not-reached');
    expect(log.getSteps()[1]).toEqual({ id: 'build', label: 'Building', state: 'not-needed' });
    expect(log.getSteps()[3]).toEqual({ id: 'online', label: 'Waiting until it is online', state: 'not-reached' });
  });

  it('2. a good end with one waiting: it was not needed', () => {
    const log = begun('fetch', 'build');
    log.step('fetch');
    log.endOp('done');
    expect(short(log.getSteps())).toBe('fetch:done build:not-needed');
  });

  it('3. a step that is not listed goes behind the working one, or before the first waiting one', () => {
    const log = begun('stop', 'start', 'online');
    log.step('stop');
    log.step('fetch', 'Getting the image');
    expect(short(log.getSteps())).toBe('stop:done fetch:working start:waiting online:waiting');
    expect(log.getSteps()[1].label).toBe('Getting the image');

    log.closeStep('done');
    log.step('build');
    expect(short(log.getSteps())).toBe('stop:done fetch:done build:working start:waiting online:waiting');

    log.step('start');
    log.step('online');
    log.closeStep('failed');
    log.step('back');
    expect(short(log.getSteps())).toBe('stop:done fetch:done build:done start:done online:failed back:working');
  });

  it('3. a step that already began, and one that is listed again, are left alone', () => {
    const log = begun('fetch', 'build');
    log.step('fetch');
    log.step('build');
    const before = log.getSteps();
    let events = 0;
    log.on('steps', () => { events++; });
    log.step('fetch');
    log.step('build');
    log.steps(['fetch', 'build']);
    log.steps(['build'], 'done');
    expect(log.getSteps()).toEqual(before);
    expect(events).toBe(0);
  });

  it('steps that an earlier run passed are listed with their state and without times', () => {
    const log = begun();
    log.steps(['fetch', 'build'], 'done');
    log.steps(['online'], 'failed');
    expect(log.getSteps()).toEqual([
      { id: 'fetch', label: 'Getting the code', state: 'done' },
      { id: 'build', label: 'Building', state: 'done' },
      { id: 'online', label: 'Waiting until it is online', state: 'failed' },
    ]);
  });

  it('4. without a running session nothing is listed and nothing is told; a new session begins with an empty list', () => {
    const log = new LogCollector('x');
    let events = 0;
    log.on('steps', () => { events++; });
    const all = () => { log.steps(['fetch']); log.step('build'); log.closeStep('failed'); };
    all();
    expect(log.getSteps()).toEqual([]);
    expect(events).toBe(0);

    log.beginOp('build');
    log.closeStep('done');
    expect(events).toBe(0);
    log.step('fetch');
    log.endOp('done');
    expect(events).toBe(2);
    const ended = log.getSteps();
    all();
    expect(log.getSteps()).toEqual(ended);
    expect(events).toBe(2);

    log.beginOp('start');
    expect(log.getSteps()).toEqual([]);
    expect(events).toBe(2);
  });

  it('while going back works, nothing else is listed or begun, and closing it ends it', () => {
    const log = begun('fetch', 'start');
    log.step('start');
    log.closeStep('failed');
    log.step('back');
    log.steps(['online']);
    log.step('fetch');
    log.step('build');
    expect(short(log.getSteps())).toBe('fetch:not-needed start:failed back:working');
    log.closeStep('done');
    log.endOp('failed');
    expect(short(log.getSteps())).toBe('fetch:not-needed start:failed back:done');
  });

  it('closing a step by its name leaves another one that works alone', () => {
    const log = begun('fetch', 'build', 'start');
    log.step('build');
    let events = 0;
    log.on('steps', () => { events++; });
    log.closeStep('failed', 'fetch');
    expect(short(log.getSteps())).toBe('fetch:not-needed build:working start:waiting');
    expect(events).toBe(0);
    log.closeStep('done', 'build');
    expect(short(log.getSteps())).toBe('fetch:not-needed build:done start:waiting');
    log.step('back');
    log.closeStep('done', 'build');
    expect(short(log.getSteps())).toBe('fetch:not-needed build:done back:working start:waiting');
    expect(events).toBe(2);
  });

  it('a listener that throws reaches none of the calls, and the end is still told', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = new LogCollector('x');
    let told = 0;
    log.beginOp('build');
    log.on('steps', () => { throw new Error('the window is gone'); });
    log.on('op', () => { told++; });
    log.steps(['fetch', 'build']);
    log.step('fetch');
    log.closeStep('done');
    log.step('build');
    log.endOp('done');
    expect(short(log.getSteps())).toBe('fetch:done build:done');
    expect(log.opState).toBe('done');
    expect(told).toBe(1);
    expect(String(errors.mock.calls[0][0])).toBe('[Error] x: the steps of its build could not be sent: the window is gone');
  });
});

describe('M10-8 the steps in the build-logs stream', () => {
  it('5. a stream opened late gets one steps frame for all that passed, after the lines and before status or the end', () => {
    writeBot(false);
    const log = logCollectors.get('b1');
    log.beginOp('restart', 'op-1');
    log.steps(['stop', 'start']);
    log.step('stop');
    log.addLog('line one');
    log.step('start');

    const live = openStream();
    expect(live.frames.map(f => f.type)).toEqual(['info', 'steps', 'status']);
    expect(live.frames[1]).toEqual({
      type: 'steps', op: 'restart', opId: 'op-1', timestamp: expect.any(Number), bootId: expect.any(String),
      steps: [
        { id: 'stop', label: 'Stopping', state: 'done', startedAt: expect.any(Number), endedAt: expect.any(Number) },
        { id: 'start', label: 'Starting', state: 'working', startedAt: expect.any(Number) },
      ],
    });

    log.endOp('done', undefined, 'running');
    expect(live.frames.map(f => f.type)).toEqual(['info', 'steps', 'status', 'steps', 'done']);
    expect(live.ended()).toBe(true);

    const late = openStream();
    expect(late.frames.map(f => f.type)).toEqual(['info', 'steps', 'done']);
    expect(short(late.frames[1].steps)).toBe('stop:done start:done');

    log.beginOp('build');
    log.step('fetch');
    log.endOp('failed', 'boom');
    const failed = openStream();
    expect(failed.frames.map(f => f.type)).toEqual(['steps', 'failed']);
    expect(failed.frames[0]).not.toHaveProperty('opId');
  });

  it('5. no steps frame for an operation without steps, and none in the idle answer', () => {
    writeBot(false);
    expect(openStream().frames.map(f => f.type)).toEqual(['idle']);
    const log = logCollectors.get('b1');
    expect(openStream().frames.map(f => f.type)).toEqual(['idle']);
    log.beginOp('db-image');
    const live = openStream();
    log.endOp('done');
    expect(live.frames.map(f => f.type)).toEqual(['status', 'done']);
    expect(openStream().frames.map(f => f.type)).toEqual(['done']);
  });

  it('6. a live stream over a whole restart: a frame at each change, the last one before the end frame, and no line of the present program', async () => {
    await runningBot(false);
    const running = containerManager.restartBot('b1', { opId: 'op-7' });
    const { frames, ended } = openStream();
    expect(await running).toMatchObject({ success: true });
    const sent = frames.filter(f => f.type === 'steps');
    expect(sent.map(f => short(f.steps))).toEqual(['stop:working start:waiting', 'stop:done start:waiting', 'stop:done start:working', 'stop:done start:done']);
    for (const f of sent) {
      expect(f).toMatchObject({ op: 'restart', opId: 'op-7' });
      expect(buildFrameLine({ event: 'message', data: f } as any)).toEqual({});
    }
    expect(frames.slice(-2).map(f => f.type)).toEqual(['steps', 'done']);
    expect(ended()).toBe(true);
    expect(logCollectors.get('b1').listenerCount('steps')).toBe(0);
  }, 40_000);
});

describe('M10-8 7. the steps of each operation', () => {
  const START = ['start:waiting', 'start:working', 'start:done'];
  const START_BUILDS = ['start:waiting', 'fetch:working start:waiting', 'fetch:done build:working start:waiting', 'fetch:done build:done start:waiting', 'fetch:done build:done start:working', 'fetch:done build:done start:done'];
  const BUILD = ['fetch:waiting build:waiting', 'fetch:working build:waiting', 'fetch:done build:working', 'fetch:done build:done'];
  const image = () => writeBot(false, { sourceType: 'docker-image', imageRef: 'redis:7', sourceId: undefined, sourceUrl: undefined });

  it.each(['docker', 'casaos'] as const)('a start that builds first, and one that does not (%s mode)', async (mode) => {
    h.mode = mode;
    writeBot(false);
    let seen = follow();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual(START_BUILDS);
    expect(labels(steps())).toEqual(['Getting the code', 'Building', 'Starting']);

    await containerManager.stopBot('b1');
    seen = follow();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual(START);
  }, 60_000);

  it.each(['docker', 'casaos'] as const)('a start of a bot from an image that builds first (%s mode)', async (mode) => {
    h.mode = mode;
    image();
    const seen = follow();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual(START_BUILDS);
    expect(labels(steps())).toEqual(['Getting the image', 'Building', 'Starting']);
  }, 60_000);

  it('a restart', async () => {
    await runningBot(false);
    const seen = follow();
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual(['stop:waiting start:waiting', 'stop:working start:waiting', 'stop:done start:waiting', 'stop:done start:working', 'stop:done start:done']);
    expect(labels(steps())).toEqual(['Stopping', 'Starting']);
  }, 40_000);

  it('a restart whose start builds first', async () => {
    writeBot(false);
    const seen = follow();
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual([
      'stop:waiting start:waiting', 'stop:working start:waiting', 'stop:not-needed start:waiting', 'stop:not-needed fetch:working start:waiting',
      'stop:not-needed fetch:done build:working start:waiting', 'stop:not-needed fetch:done build:done start:waiting', 'stop:not-needed fetch:done build:done start:working', 'stop:not-needed fetch:done build:done start:done',
    ]);
    expect(labels(steps())).toEqual(['Stopping', 'Getting the code', 'Building', 'Starting']);
  }, 40_000);

  it('a restart whose stop fails: the start is not reached', async () => {
    await runningBot(false);
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && args.includes('down') ? { code: 1, out: '', err: 'down failed' } : undefined);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: false });
    expect(short(steps())).toBe('stop:failed start:not-reached');
  }, 40_000);

  it('a build', async () => {
    writeBot(false);
    const seen = follow();
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual(BUILD);
    expect(labels(steps())).toEqual(['Getting the code', 'Building']);
  }, 40_000);

  it('a build of a bot from an image names the image from the first frame on', async () => {
    image();
    const seen = follow();
    let first: string[] = [];
    logCollectors.get('b1').once('steps', () => { first = labels(steps()); });
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual(BUILD);
    expect(first).toEqual(['Getting the image', 'Building']);
    expect(labels(steps())).toEqual(['Getting the image', 'Building']);
  }, 40_000);

  it('an update of a bot that runs', async () => {
    await runningBot(false);
    const seen = follow();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(seen).toEqual([
      'fetch:waiting build:waiting start:waiting', 'fetch:working build:waiting start:waiting', 'fetch:done build:working start:waiting',
      'fetch:done build:done start:waiting', 'fetch:done build:done start:working', 'fetch:done build:done start:done',
    ]);
    expect(labels(steps())).toEqual(['Getting the code', 'Building', 'Starting']);
  }, 40_000);

  it('an update of a bot that is stopped', async () => {
    writeBot(false);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    const seen = follow();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(seen).toEqual(BUILD);
  }, 40_000);

  it('an update of a bot that was online waits until it is online again', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['online'] });
    const seen = follow();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(seen).toEqual([
      'fetch:waiting build:waiting start:waiting', 'fetch:working build:waiting start:waiting', 'fetch:done build:working start:waiting',
      'fetch:done build:done start:waiting', 'fetch:done build:done start:waiting online:waiting', 'fetch:done build:done start:working online:waiting',
      'fetch:done build:done start:done online:working', 'fetch:done build:done start:done online:done',
    ]);
    expect(labels(steps())).toEqual(['Getting the code', 'Building', 'Starting', 'Waiting until it is online']);
  }, 40_000);

  it('an operation that is refused before it begins has no steps', async () => {
    await runningBot(false);
    const seen = follow();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: false, error: 'Bot is already running' });
    expect(steps()).toEqual([]);
    containerManager.holdForDatabaseLane(['b1'], 'A restore');
    try {
      for (const run of [containerManager.startBot, containerManager.restartBot, containerManager.buildBot, containerManager.pullAndRebuild]) {
        expect((await run('b1')).error).toContain('A restore is running');
        expect(steps()).toEqual([]);
      }
    } finally {
      containerManager.releaseDatabaseLane(['b1']);
    }
    expect(seen).toEqual([]);
  }, 40_000);
});

describe('M10-8 8. an update that does not end well', () => {
  const HELD = ['held', 'it crashed 3 times in 5 minutes'] as ['held', string];

  it('it goes back: the wait for online failed, and going back is done although the update ends as failed', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: HELD });
    const seen = follow();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false });
    expect(stored().lastUpdate.result).toBe('went-back');
    expect(seen.slice(-4)).toEqual([
      'fetch:done build:done start:done online:working', 'fetch:done build:done start:done online:failed',
      'fetch:done build:done start:done online:failed back:working', 'fetch:done build:done start:done online:failed back:done',
    ]);
    expect(labels(steps()).at(-1)).toBe('Going back to the version before');
    expect(logCollectors.get('b1').opState).toBe('failed');
  }, 40_000);

  it('it goes back and the version from before is not online either: going back failed', async () => {
    await onlineBot();
    botSays({ from: HELD, to: HELD });
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false });
    expect(stored().lastUpdate.result).toBe('not-online');
    expect(short(steps())).toBe('fetch:done build:done start:done online:failed back:failed');
  }, 40_000);

  it('its build fails with the bot down: the build failed, and the start of the version in place is done', async () => {
    await runningBot(false);
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => 'error TS2322';
    const seen = follow();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false });
    expect(seen.slice(-3)).toEqual(['fetch:done build:failed start:waiting', 'fetch:done build:failed start:working', 'fetch:done build:failed start:done']);
  }, 40_000);

  it('its build fails with the bot down, and the start of the version in place fails too', async () => {
    await runningBot(false);
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => 'error TS2322';
    fake.upFail = /./;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false });
    expect(short(steps())).toBe('fetch:done build:failed start:failed');
  }, 40_000);

  it('its source cannot be fetched and the bot runs on: nothing after the fetch is reached', async () => {
    await runningBot(false);
    reachOrigin(false);
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false });
    expect(short(steps())).toBe('fetch:failed build:not-reached start:not-reached');
  }, 40_000);
});

describe('M10-8 8. an update whose start is refused', () => {
  it('the build stays done, and the start failed', async () => {
    await runningBot(false);
    fake.onBuild = () => containerManager.holdForDatabaseLane(['b1'], 'A restore');
    try {
      expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false, error: expect.stringContaining('A restore is running') });
    } finally {
      containerManager.releaseDatabaseLane(['b1']);
    }
    expect(short(steps())).toBe('fetch:done build:done start:failed');
  }, 40_000);
});

describe('M10-8 a step that ended well stays done when the operation fails before the next one', () => {
  /** Runs `then` when b1's build has ended well, before anything after it. */
  function afterBuild(then: () => void): void {
    logCollectors.get('b1').on('log', (entry: { message: string }) => { if (entry.message.startsWith('[Success] Build completed')) then(); });
  }
  const breakEnvStore = () => fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'storage.json'), '{');

  it('a restart whose bot was stopped and whose build is refused before it fetches', async () => {
    await runningBot(false);
    bench.patchRecord({ sourceId: undefined });
    for (const name of bench.builtImages()) delete fake.images[name];
    const seen = follow();
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('Git instance has no sourceId') });
    expect(bench.app()).toBeUndefined();
    expect(seen).toEqual(['stop:waiting start:waiting', 'stop:working start:waiting', 'stop:done start:waiting', 'stop:done start:not-reached']);
  }, 40_000);

  it('an update that was built and whose start could not be recorded', async () => {
    await runningBot(false);
    const write = storeFile.writeFileAtomic;
    vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && JSON.parse(String(data)).instances.b1.lane?.step === 'start') throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false, error: expect.stringContaining('ENOSPC') });
    expect(short(steps())).toBe('fetch:done build:done start:not-reached');
  }, 40_000);

  it.each(['git', 'docker-image'])('a start that built first and fails before it starts containers (%s)', async (sourceType) => {
    writeBot(false, sourceType === 'git' ? {} : { sourceType, imageRef: 'redis:7', sourceId: undefined, sourceUrl: undefined });
    afterBuild(breakEnvStore);
    expect(await containerManager.startBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('cannot be read') });
    expect(short(steps())).toBe('fetch:done build:done start:not-reached');
  }, 40_000);
});

describe('M10-8 a build whose source cannot be reached', () => {
  it('getting the code failed, and the commit fetched before is built', async () => {
    writeBot(false);
    reachOrigin(false);
    const seen = follow();
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(seen).toEqual([
      'fetch:waiting build:waiting', 'fetch:working build:waiting', 'fetch:failed build:waiting', 'fetch:failed build:working', 'fetch:failed build:done',
    ]);
  }, 40_000);

  it('a start inside going back that builds once more fetches nothing and does not end going back', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', 'it crashed 3 times in 5 minutes'] });
    const log = logCollectors.get('b1');
    let builds = 0;
    log.on('log', (entry: { message: string }) => {
      if (stored().lane?.step !== 'back' || !entry.message.startsWith('[Success] Build completed') || ++builds > 1) return;
      reachOrigin(false);
      for (const name of bench.builtImages()) delete fake.images[name];
    });
    const during: string[] = [];
    fake.onBuild = fake.onUp = () => { if (stored().lane?.step === 'back') during.push(short(steps())); };
    await containerManager.pullAndRebuild('b1');
    expect(builds).toBe(2);
    expect(log.getLogs().filter(e => e.message.includes('could not fetch from origin'))).toEqual([]);
    expect(stored().lastUpdate.result).toBe('went-back');
    const working = 'fetch:done build:done start:done online:failed back:working';
    expect(during).toEqual([working, working, working]);
  }, 60_000);
});

describe('M10-8 9. an update that a restart of the manager cut', () => {
  const PASSED = 'fetch:done build:done start:done online:failed';

  /** An update whose new version is held, cut where `at` first calls takeCut; the disk and docker stand as they were there. */
  async function cutUpdate(at: () => void): Promise<void> {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', 'it crashed 3 times in 5 minutes'] });
    at();
    await containerManager.pullAndRebuild('b1');
    await vi.waitFor(() => expect(stored().ownerMessage?.sent).not.toBe(false), { timeout: 15_000, interval: 5 });
    putBack();
  }

  it('cut while it went back: the passed steps are listed, and going back stays the last one through its build and start', async () => {
    await cutUpdate(() => { fake.onBuild = () => { if (stored().lane?.step === 'back') takeCut(); }; });
    expect(stored().lane).toMatchObject({ step: 'back' });
    const during: string[] = [];
    fake.onBuild = () => { during.push(short(steps())); };
    fake.onUp = () => { during.push(short(steps())); };
    const seen = follow();
    await boot();
    await idle();
    expect(stored().lastUpdate.result).toBe('went-back');
    expect(during).toEqual([`${PASSED} back:working`, `${PASSED} back:working`]);
    expect(seen).toEqual(['fetch:done build:done start:done', PASSED, `${PASSED} back:working`, `${PASSED} back:done`]);
    expect(steps().map(s => s.startedAt === undefined)).toEqual([true, true, true, true, false]);
    expect(labels(steps())).toEqual(['Getting the code', 'Building', 'Starting', 'Waiting until it is online', 'Going back to the version before']);
  }, 90_000);

  it('cut at its start, taken up, and then it goes back', async () => {
    await cutUpdate(() => { fake.onUp = () => { if (stored().lane?.step === 'start') takeCut(); }; });
    expect(stored().lane).toMatchObject({ step: 'start', expect: true });
    const during: string[] = [];
    fake.onBuild = () => { during.push(short(steps())); };
    const seen = follow();
    await boot();
    await idle();
    expect(stored().lastUpdate.result).toBe('went-back');
    expect(during).toEqual([`${PASSED} back:working`]);
    expect(seen).toEqual([
      'fetch:done build:done', 'fetch:done build:done start:waiting online:waiting', 'fetch:done build:done start:working online:waiting',
      'fetch:done build:done start:done online:working', PASSED, `${PASSED} back:working`, `${PASSED} back:done`,
    ]);
  }, 90_000);

  it('cut at its start with no word of online awaited: online is not listed', async () => {
    await runningBot(false);
    fake.onUp = () => { if (stored().lane?.step === 'start') takeCut(); };
    await containerManager.pullAndRebuild('b1');
    putBack();
    await boot();
    await idle();
    expect(stored().lastUpdate.result).toBe('updated');
    expect(short(steps())).toBe('fetch:done build:done start:done');
  }, 40_000);

  it('cut during its build, or a cut build or restart: the list is the one of a first run', async () => {
    await runningBot(false);
    for (const [run, list] of [
      [containerManager.buildBot, 'fetch:done build:done'],
      [containerManager.restartBot, 'stop:not-needed start:done'],
      [containerManager.pullAndRebuild, 'fetch:done build:done start:done'],
    ] as const) {
      if (run === containerManager.restartBot) fake.onUp = takeCut;
      else fake.onBuild = takeCut;
      await run('b1');
      putBack();
      await boot();
      await idle();
      expect(short(steps())).toBe(list);
    }
  }, 60_000);
});
