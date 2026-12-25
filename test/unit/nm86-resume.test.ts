import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NM86: an Update, Restart or Build that a restart of the manager cut is run again, once, when the manager starts.
// A cut is taken as a copy of the disk and of docker at one point of the operation; the operation then runs out, the
// copy is put back, and the manager's start-up calls run over it.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm86-resume-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, onFetch: null as null | (() => void) };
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
vi.mock('simple-git', () => {
  const make = () => {
    const client: any = { env: () => client, log: async () => ({ latest: { hash: h.head, message: 'm', date: 'd' } }), revparse: async (args: string[]) => (args[0] === 'HEAD' ? h.head : 'main'), raw: async () => '' };
    return client;
  };
  return { default: make, simpleGit: make };
});
vi.mock('../../src/source/sourceManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/source/sourceManager')>();
  const fetchSourceHeld = async () => {
    h.onFetch?.();
    if (h.fetchError) throw new Error(h.fetchError);
    return { hasUpdates: false, behindBy: 0 };
  };
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
    sourceHoldsCommit: async () => true,
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));
vi.mock('../../src/instance/appHookClient', async (o) => ({ ...(await o<typeof import('../../src/instance/appHookClient')>()), callAppHook: async () => ({ ok: true, status: 200, body: { success: true } }) }));

import * as fs from 'fs';
import * as path from 'path';
import { canApply } from '../../src/cli/tui/app';
import * as atomicFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as composeFile from '../../src/templates/compose';
import * as pcs from '../../src/templates/pcsProcessing';
import * as sourceManager from '../../src/source/sourceManager';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { MAINTENANCE_TIMING, reconcileMaintenance, resetMaintenanceState } from '../../src/instance/maintenance';
import { updateStatus } from '../../src/instance/updateOutcome';
import { composeCalls, fake } from './nm72-fake';
import { buildBench } from './nm86-bot';

const { stored, services, repoFile, reset, writeBot, runningBot, touched } = buildBench(h);

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const TS_LINE = "src/index.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";
const CHECK = containerManager.UPDATE_CHECK;
const registryFile = path.join(h.dir, 'instances.json');
const app = (bot = 'b1') => fake.containers[`${bot}-app-1`];
const runs = () => fake.images[app()?.image]?.labels?.['dbm.commit'];
const ups = (from: number) => composeCalls(from, 'up').filter(c => c.split(' ').includes('app'));
const builds = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('build '));
const patchRecord = (patch: Record<string, unknown>, bot = 'b1') => {
  const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
  Object.assign(reg.instances[bot], patch);
  fs.writeFileSync(registryFile, JSON.stringify(reg));
};

// ─── The cut and the start after it ───

const CUT_DIR = `${h.dir}-cut`;
const ON_DISK = ['instances.json', 'active-ops.json', 'bots', 'DATA'];
let cut: { containers: typeof fake.containers; images: typeof fake.images } | null = null;

function takeCut(): void {
  if (cut) return;
  fs.rmSync(CUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(CUT_DIR);
  for (const name of ON_DISK) if (fs.existsSync(path.join(h.dir, name))) fs.cpSync(path.join(h.dir, name), path.join(CUT_DIR, name), { recursive: true });
  cut = { containers: structuredClone(fake.containers), images: structuredClone(fake.images) };
}

/** Puts the disk and docker back to the cut. */
function putBack(): void {
  expect(cut, 'the operation never reached the cut').not.toBeNull();
  for (const name of ON_DISK) {
    fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
    if (fs.existsSync(path.join(CUT_DIR, name))) fs.cpSync(path.join(CUT_DIR, name), path.join(h.dir, name), { recursive: true });
  }
  Object.assign(fake, { containers: cut!.containers, images: cut!.images, onBuild: null, onUp: null });
  h.onFetch = null;
  cut = null;
}

/** The manager's start: what index.ts runs, in its order. */
async function boot(): Promise<void> {
  for (const id of ['b1', 'b2']) forgetReport(id);
  resetMaintenanceState();
  containerManager.loadOpRecords();
  containerManager.resetTransientStatuses();
  await containerManager.syncContainerStates();
  containerManager.resumeLanes();
}

const idle = (bot = 'b1') => vi.waitFor(() => expect(containerManager.isBotBusy(bot)).toBeNull(), { timeout: 15_000, interval: 5 });
async function waitsForReport(bot: string): Promise<void> {
  await vi.waitFor(() => {
    expect(containerManager.getBotLogCollector(bot).getLogs().some(e => e.message.includes('until the bot reports'))).toBe(true);
  }, { timeout: 15_000, interval: 5 });
  await new Promise(resolve => setTimeout(resolve, 5));
}

/** Cuts before the first registry write whose b1 record matches. */
function beforeRecord(match: (record: any) => boolean): () => void {
  const write = atomicFile.writeFileAtomic;
  const spy = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    if (String(file).endsWith('instances.json') && match(JSON.parse(String(data)).instances.b1)) takeCut();
    return write(file, data, ...rest);
  });
  return () => spy.mockRestore();
}
function beforeCall(mod: any, name: string): () => void {
  const real = mod[name];
  const spy = vi.spyOn(mod, name).mockImplementation((...args: any[]) => { takeCut(); return real(...args); });
  return () => spy.mockRestore();
}

/** Cuts once the bot's own text is on the disk and the platform's file is in place, before the own file is. */
function beforeOwnPut(): () => void {
  const real = composeFile.stageComposeFile;
  const spy = vi.spyOn(composeFile, 'stageComposeFile').mockImplementation((...args) => {
    const staged = real(...args);
    return { ...staged, put: () => { takeCut(); staged.put(); } };
  });
  return () => spy.mockRestore();
}

const CUTS: Record<string, () => (() => void)> = {
  'before the fetch': () => { h.onFetch = takeCut; return () => {}; },
  'while the image is built': () => { fake.onBuild = takeCut; return () => {}; },
  'between the image and the compose': () => (h.mode === 'casaos' ? beforeCall(pcs, 'saveToCasaOSMetadata') : beforeCall(composeFile, 'writeComposeFile')),
  "between the CasaOS compose and the bot's own": beforeOwnPut,
  'between the compose and the commit': () => beforeRecord(r => r.lastBuiltCommit === B),
  'between the commit and the pending flag': () => beforeRecord(r => r.pendingApply === true),
  'between the pending flag and the step start': () => beforeRecord(r => r.lane?.step === 'start'),
  'between the step start and the up': () => { fake.onUp = takeCut; return () => {}; },
  'between the up and the outcome': () => beforeRecord(r => !!r.lastUpdate),
};
const AFTER_BUILD = ['between the step start and the up', 'between the up and the outcome'];

/** Runs an operation, cuts it at the named point, and leaves disk and docker as they were there. */
async function cutAt(point: string, run: () => Promise<unknown>): Promise<void> {
  const lift = CUTS[point]();
  try { await run(); } finally { lift(); }
  putBack();
}

const update = () => containerManager.pullAndRebuild('b1');

beforeEach(() => {
  reset();
  fs.rmSync(path.join(h.dir, 'active-ops.json'), { force: true });
  h.onFetch = null;
  cut = null;
  for (const id of ['b1', 'b2']) forgetReport(id);
  Object.assign(CHECK, { boundMs: 60_000, waitingMs: 60_000 });
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  fs.rmSync(CUT_DIR, { recursive: true, force: true });
});

describe.each(['docker', 'casaos'] as const)('NM86 7. a cut Update is run again (%s mode)', (mode) => {
  beforeEach(() => { h.mode = mode; });
  // A CasaOS start takes seconds here, so that mode takes the points around its two compose writes, the up and the end.
  const points = Object.keys(CUTS).filter(p => (mode === 'casaos' ? /compose|up/.test(p) : !p.includes('CasaOS')));

  it.each(points)('cut %s: the bot runs the new version, with one outcome', async (point) => {
    await runningBot(false);
    await cutAt(point, update);
    const lane = stored().lane;
    expect(lane).toMatchObject({ op: 'update', wasRunning: true, from: A, step: AFTER_BUILD.includes(point) ? 'start' : 'build' });
    expect(stored().lastUpdate).toBeUndefined();

    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBe('update');
    expect(updateStatus('b1').running).toMatchObject({ id: lane.id, phase: AFTER_BUILD.includes(point) ? 'starting' : 'building', startedAt: lane.startedAt });
    expect(stored().lane).toMatchObject({ ...lane, interrupted: true });
    expect(stored().lastBuiltCommit).toBe(AFTER_BUILD.includes(point) ? B : null);
    await idle();

    expect(runs()).toBe(B);
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
    expect(builds(from)).toHaveLength(AFTER_BUILD.includes(point) ? 0 : 1);
    expect(ups(from)).toHaveLength(1);
    expect(stored()).toMatchObject({ status: 'running', lastBuiltCommit: B, lastUpdate: { id: lane.id, result: 'updated', from: A, to: B, startedAt: lane.startedAt } });
    expect(stored().lastUpdate.text).toMatch(/^Updated to bbbbbbb on /);
    expect(stored().lane).toBeUndefined();
    expect(stored().pendingApply).toBeUndefined();
    expect(updateStatus('b1').running).toBeNull();

    const outcome = stored().lastUpdate;
    const again = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(touched(again)).toEqual([]);
    expect(builds(again)).toEqual([]);
    expect(stored().lastUpdate).toEqual(outcome);
  }, 60_000);

  it.each(points.filter(p => !AFTER_BUILD.includes(p)))('cut %s, and the build fails when run again: the outcome names the version in place', async (point) => {
    await runningBot(false);
    await cutAt(point, update);
    const container = structuredClone(app());
    const inPlace = fake.images[services().app.image].labels!['dbm.commit'];
    const switched = /^between the (CasaOS|compose and the commit|commit|pending)/.test(point);
    expect(inPlace).toBe(switched ? B : A);
    fake.buildFail = () => TS_LINE;
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(touched(from)).toEqual([]);
    expect(app()).toEqual(container);
    expect(stored().lastBuiltCommit).toBeNull();
    expect(stored().lane).toBeUndefined();
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', from: A, to: B });
    const text: string = stored().lastUpdate.text;
    expect(text).toContain(switched
      ? 'The update to bbbbbbb was cut by a restart of the manager and failed when it was run again. The version in place is bbbbbbb. The bot still runs the version from before. Restart applies the version in place. '
      : "The update to bbbbbbb was cut by a restart of the manager and failed when it was run again. The version in place is aaaaaaa. The bot's container runs. ");
    expect(text).toContain(TS_LINE);
    expect(text).not.toContain('nothing was changed');

    fake.buildFail = null;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(runs()).toBe(inPlace);
  }, 60_000);

  it('the build fails when run again and the container is down: the version in place is started', async () => {
    await runningBot(false);
    await cutAt('between the compose and the commit', update);
    delete fake.containers['b1-app-1'];
    fake.buildFail = () => TS_LINE;
    await boot();
    await idle();
    expect(runs()).toBe(B);
    expect(stored().lastUpdate.text).toContain('The version in place is bbbbbbb. The bot had stopped, so it was started again. ');
    expect(stored().lane).toBeUndefined();
  }, 60_000);
});

describe("NM86 7. docker's one answer after a cut Update whose build fails when run again", () => {
  const CUT = 'The update to bbbbbbb was cut by a restart of the manager and failed when it was run again. The version in place is bbbbbbb. ';
  const restarts = (out: string | null) => {
    fake.extra = (_cmd, args) => (!args.some(a => a.includes('.State.Restarting')) ? undefined : out === null ? { code: 1, out: '', err: 'no answer' } : { code: 0, out, err: '' });
  };
  it.each([
    ['runs after 3 restarts', 'false true 3', "The bot's container still had the version from before and ran when the update ended; docker had restarted it 3 times since its start.", false],
    ['is being restarted', 'true true 3', "The bot's container still had the version from before; it had stopped, and docker was restarting it when the update ended.", true],
    ['is listed and the question gets no answer', null, "The bot's container still had the version from before; docker listed it when the update ended, but did not say whether it was restarting it.", true],
    ['is listed and the question gets an answer that cannot be read', '', "The bot's container still had the version from before; docker listed it when the update ended, but did not say whether it was restarting it.", true],
  ])('the container %s', async (_name, out, says, unsure) => {
    await runningBot(false);
    await cutAt('between the compose and the commit', update);
    fake.buildFail = () => TS_LINE;
    restarts(out);
    await boot();
    await idle();
    expect(stored().lastUpdate.text.startsWith(`${CUT}${says} Restart applies the version in place. `), stored().lastUpdate.text).toBe(true);
    expect(stored().lane?.ended).toBe(unsure ? true : undefined);
    expect(!!stored().ownerMessage).toBe(unsure);
  }, 60_000);

  it.each([
    ['runs after 3 restarts', 'false true 3', "The bot's container ran when the update ended; docker had restarted it 3 times since its start.", false],
    ['is being restarted', 'true true 3', "The bot's container had stopped, and docker was restarting it when the update ended.", true],
    ['is listed and the question gets no answer', null, "Docker listed the bot's container when the update ended, but did not say whether it was restarting it.", true],
  ])('the container already has the version in place and %s', async (_name, out, says, unsure) => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    fake.buildFail = () => TS_LINE;
    restarts(out);
    await boot();
    await idle();
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('failed');
    expect(text.startsWith(`${CUT.replace('in place is bbbbbbb', 'in place is aaaaaaa')}${says} Docker build failed`), text).toBe(true);
    if (unsure) {
      expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
      expect(stored().ownerMessage.text).toContain(text);
    } else {
      expect(stored().lane).toBeUndefined();
      expect(stored().ownerMessage).toBeUndefined();
    }
  }, 60_000);

  it('the container was down, was started again, and docker is restarting it', async () => {
    await runningBot(false);
    await cutAt('between the compose and the commit', update);
    delete fake.containers['b1-app-1'];
    fake.buildFail = () => TS_LINE;
    restarts('true true 1');
    await boot();
    await idle();
    expect(stored().lastUpdate.text.startsWith(`${CUT}The bot had stopped, so it was started again. The bot's container had stopped, and docker was restarting it when the update ended. `), stored().lastUpdate.text).toBe(true);
    expect(stored().lane).toMatchObject({ ended: true });
    expect(stored().ownerMessage.text).toContain('docker was restarting it');
  }, 60_000);

  it('the container goes between the listing and the question for its version: the version in place is started', async () => {
    await runningBot(false);
    await cutAt('between the compose and the commit', update);
    let failed = false;
    fake.buildFail = () => { failed = true; return TS_LINE; };
    fake.extra = (_cmd, args) => {
      if (failed && args[0] === 'container' && args.some(a => a.includes('dbm.commit'))) {
        failed = false;
        delete fake.containers['b1-app-1'];
      }
      if (!app() && args.some(a => a.includes('.State.Restarting'))) return { code: 1, out: '', err: 'no answer' };
      return undefined;
    };
    await boot();
    await idle();
    expect(stored().lastUpdate.text).toBe(`${CUT}The bot had stopped, so it was started again. Docker build failed with exit code 1: ${TS_LINE}`);
    expect(runs()).toBe(B);
    expect(app()?.state).toBe('running');
  }, 60_000);

  it('the container was down and its start fails too: the text says why the start failed, and the lane stays, ended', async () => {
    await runningBot(false);
    await cutAt('between the compose and the commit', update);
    delete fake.containers['b1-app-1'];
    fake.buildFail = () => TS_LINE;
    fake.upFail = /./;
    await boot();
    await idle();
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('failed');
    expect(text.startsWith(`${CUT}The bot does not run: its start failed (`), text).toBe(true);
    expect(text).toMatch(/its start failed \(.*compose up failed.*\)\. Docker build failed/s);
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
  }, 60_000);
});

const cutLane = (over: Record<string, unknown> = {}) => ({ op: 'update', id: 'u1', wasRunning: false, startedAt: '2026-12-22T00:00:00.000Z', step: 'build', ...over });
const initLines = (spy: { mock: { calls: any[][] } }) => spy.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Init]'));

describe('NM86 7. what a cut Update keeps to when it is run again', () => {
  it('a first Update with nothing deployed whose build fails: the text says that no version is in place', async () => {
    writeBot(false);
    patchRecord({ lane: { op: 'update', id: 'u1', wasRunning: false, startedAt: '2026-12-22T00:00:00.000Z', step: 'build' } });
    fake.buildFail = () => TS_LINE;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await boot();
    await idle();
    expect(stored().lastUpdate).toMatchObject({
      id: 'u1', result: 'failed', to: A,
      text: `The update to aaaaaaa was cut by a restart of the manager and failed when it was run again. No version is in place. The bot is stopped, as it was before. Docker build failed with exit code 1: ${TS_LINE}`,
    });
    expect(initLines(error)).toEqual([`[Init] b1: the cut update was run again and failed: ${stored().lastUpdate.text}`]);
  }, 40_000);

  it('the log says that a restart of the manager cut the update and that it is run again', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    writeBot(false);
    patchRecord({ lane: { op: 'update', id: 'u1', wasRunning: false, startedAt: '2026-12-22T00:00:00.000Z', step: 'build' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await boot();
    await idle();
    expect(containerManager.getBotLogCollector('b1').getLogs().map(e => e.message).filter(l => l.startsWith('[Resume]'))).toEqual(['[Resume] A restart of the manager cut this update, so it is run again']);
    expect(stored().lastUpdate).toMatchObject({ id: 'u1', result: 'updated' });
    expect(initLines(error)).toEqual([]);
    expect(log.mock.calls.map(c => String(c[0])).filter(l => l.includes('so it is run again'))).toEqual(['[ContainerManager] b1: A restart of the manager cut this update, so it is run again']);
  }, 40_000);

  it.each([
    ['names no image', 'build: .', 'the deployed compose file names no image for the bot'],
    ['names an image that is gone', 'image: b1-b1:2026-12-01T00-00-00-000Z', 'the image it names is gone'],
    ['names an image without a commit', 'image: redis:7', 'its image names no commit'],
  ])('the build fails when run again and the deployed compose %s: the text says why the version in place is not known', async (_name, service, reason) => {
    writeBot(false);
    patchRecord({ lane: { op: 'update', id: 'u1', wasRunning: false, startedAt: '2026-12-22T00:00:00.000Z', step: 'build' } });
    fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'docker-compose.yml'), `services:\n  app:\n    ${service}\n`);
    fake.buildFail = () => TS_LINE;
    await boot();
    await idle();
    expect(stored().lastUpdate).toMatchObject({
      id: 'u1', result: 'failed', to: A,
      text: `The update to aaaaaaa was cut by a restart of the manager and failed when it was run again. Can't confirm which version is in place: ${reason}. The bot is stopped, as it was before. Docker build failed with exit code 1: ${TS_LINE}`,
    });
  }, 40_000);

  it('a source that cannot be fetched: the clone is built as it is', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    h.fetchError = 'Could not resolve host';
    await boot();
    await idle();
    expect(stored().lastUpdate).toMatchObject({ result: 'updated', to: B });
    expect(runs()).toBe(B);
  }, 40_000);

  it('a source that cannot be fetched: the clone is put back to its commit before it is read, and one that cannot be is not built', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    h.fetchError = 'Could not resolve host';
    const order: string[] = [];
    const restore = vi.spyOn(sourceManager, 'restoreCheckout').mockImplementation(async () => { order.push('restore'); });
    const head = vi.spyOn(sourceManager, 'readSourceHead').mockImplementation(async () => { order.push('head'); return h.head; });
    await boot();
    await idle();
    expect(order.slice(0, 2)).toEqual(['restore', 'head']);
    expect(order.filter(o => o === 'restore')).toHaveLength(1);
    expect(stored().lastUpdate.result).toBe('updated');

    restore.mockRejectedValue(new Error('fatal: bad object HEAD'));
    head.mockRestore();
    const from = fake.calls.length;
    const r = await containerManager.buildBot('b1');
    expect(r).toMatchObject({ success: false, error: expect.stringContaining('bad object HEAD') });
    expect(containerManager.getBotLogCollector('b1').getLogs().map(e => e.message)).toContain('[Error] Build failed: the source could not be fetched, and its files here could not be put on the newest commit fetched before (fatal: bad object HEAD)');
    expect(builds(from)).toEqual([]);
  }, 40_000);

  it.each([
    ['between the step start and the up', 'failed', "The bot still runs the version from before. Press A Apply on the bot's screen to try the start again; the bot is not stopped first. If it fails again, push a fix, then press Update."],
    ['between the up and the outcome', 'not-online', "The bot's container runs. Press A Apply on the bot's screen to try the start again; the bot goes offline while its container is replaced. If it fails again, push a fix, then press Update."],
  ])('cut %s, and the start fails when run again: the text says which container runs', async (point, result, end) => {
    await runningBot(false);
    await cutAt(point, update);
    fake.upFail = /./;
    await boot();
    await idle();
    expect(stored().lastUpdate.result).toBe(result);
    expect(stored().lastUpdate.text.endsWith(end), stored().lastUpdate.text).toBe(true);
    expect(canApply(stored(), false)).toBe(true);
  }, 40_000);

  it('a second power cut before the operation was started again does not spend its run', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    containerManager.loadOpRecords();
    containerManager.resetTransientStatuses();
    expect(stored().lane).toMatchObject({ interrupted: true });
    await boot();
    expect(containerManager.isBotBusy('b1')).toBe('update');
    await idle();
    expect(runs()).toBe(B);
    expect(stored().lastUpdate).toMatchObject({ result: 'updated', to: B });
  }, 40_000);

  it.each(['Update', 'Build'])('a cut %s that had prepared a new database, and fails when run again: its URL and record are taken back', async (op) => {
    await runningBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres' });
    const url = () => envManager.getEnvVars('b1').DATA_BACKEND_URL;
    expect(url()).toBeUndefined();
    await cutAt('while the image is built', op === 'Update' ? update : () => containerManager.buildBot('b1'));
    expect(url()).toMatch(/^postgresql:/);
    expect(stored().fleetDb).toBeDefined();
    fake.buildFail = () => TS_LINE;
    await boot();
    await idle();
    expect(url()).toBeUndefined();
    expect(stored().fleetDb).toBeUndefined();
  }, 40_000);

  it('a failed build leaves a database whose volume exists, or that docker does not answer for', async () => {
    await runningBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres' });
    await cutAt('while the image is built', update);
    const url = envManager.getEnvVars('b1').DATA_BACKEND_URL;
    fake.buildFail = () => TS_LINE;
    fake.silent = ['volume'];
    await boot();
    await idle();
    expect(envManager.getEnvVars('b1').DATA_BACKEND_URL).toBe(url);
    expect(stored().fleetDb).toBeDefined();
  }, 40_000);

  it('a second cut: nothing is run a third time, and the lane stands', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    fake.onBuild = takeCut;
    await boot();
    await idle();
    putBack();
    const lane = stored().lane;
    expect(lane).toMatchObject({ op: 'update', interrupted: true });
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(builds(from)).toEqual([]);
    expect(touched(from)).toEqual([]);
    expect(stored().lane).toEqual(lane);
    expect(stored().lastUpdate).toBeUndefined();
    expect(runs()).toBe(A);
  }, 40_000);

  it('a cut during the check: the new version still has to report online', async () => {
    await runningBot(false);
    recordReport('b1', 'online');
    fake.onUp = () => { fake.onUp = null; takeCut(); };
    const first = update();
    await waitsForReport('b1');
    recordReport('b1', 'online');
    await first;
    putBack();
    expect(stored().lane).toMatchObject({ step: 'start', expect: true });
    containerManager.getBotLogCollector('b1').beginOp('start');
    await boot();
    await waitsForReport('b1');
    expect(updateStatus('b1').running).toMatchObject({ phase: 'checking' });
    recordReport('b1', 'held', 'it crashed 3 times in 5 minutes');
    await idle();
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', from: A, to: B });
  }, 40_000);

  it('a refusal ends it as failed, with the reason', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'storage.json'), '{broken');
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(builds(from)).toEqual([]);
    expect(stored().lastUpdate.result).toBe('failed');
    expect(stored().lastUpdate.text).toMatch(/^The update was cut by a restart of the manager and failed when it was run again\. The version in place is aaaaaaa\. The bot's container runs\. The env store for this instance cannot be read/);
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a bot whose state is Off is built and not started', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    delete fake.containers['b1-app-1'];
    patchRecord({ maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null } });
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(ups(from)).toEqual([]);
    expect(stored().lastUpdate).toMatchObject({ result: 'updated', to: B });
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a bot with an open data migration is left alone, and its lane stays marked', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    patchRecord({ migrate: { to: 'postgres', phase: 'waiting' } });
    const from = fake.calls.length;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(builds(from)).toEqual([]);
    expect(stored().lane).toMatchObject({ op: 'update', interrupted: true });
    expect(initLines(warn)).toContain('[Init] b1: its cut update is not run again, because a data migration of this bot is open');
  }, 40_000);

  it('a mark that cannot be saved: nothing is run again, since a second cut could not be told from the first', async () => {
    await runningBot(false);
    await cutAt('while the image is built', update);
    const write = atomicFile.writeFileAtomic;
    vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"interrupted"/.test(String(data))) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(builds(from)).toEqual([]);
    expect(initLines(error)).toEqual(['[Init] The interrupted lanes could not be marked, so none is run again: ENOSPC']);
  }, 40_000);

  it('a start without a cut lane writes no registry, and a second pass finds nothing left to run', () => {
    writeBot(false);
    const saved = vi.spyOn(atomicFile, 'writeFileAtomic');
    containerManager.resetTransientStatuses();
    containerManager.resumeLanes();
    expect(saved).not.toHaveBeenCalled();
    patchRecord({ lane: cutLane({ op: 'delete' }) });
    containerManager.resetTransientStatuses();
    containerManager.resumeLanes();
    expect(stored().lane).toMatchObject({ interrupted: true, resumed: true });
    saved.mockClear();
    containerManager.resumeLanes();
    expect(saved).not.toHaveBeenCalled();
  }, 40_000);

  it('a cut bot whose record is gone does not keep the other cut bot from being run again', async () => {
    writeBot(false);
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    reg.instances.b2 = { ...reg.instances.b1, id: 'b2', sanitizedName: 'b2', displayName: 'B2', titleName: 'B2', updateToken: 'tok-b2-0123456789' };
    fs.mkdirSync(path.join(h.dir, 'bots', 'b2', 'env'), { recursive: true });
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    envManager.setEnvVars('b2', { DATA_BACKEND: 'file' });
    for (const bot of ['b1', 'b2']) patchRecord({ lane: cutLane({ op: 'build', id: bot }) }, bot);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    containerManager.resetTransientStatuses();
    const left = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    delete left.instances.b1;
    fs.writeFileSync(registryFile, JSON.stringify(left));
    containerManager.resumeLanes();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(containerManager.isBotBusy('b2')).toBe('build');
    await idle('b2');
    expect(initLines(error)).toEqual([]);
  }, 40_000);

  it('when it cannot be saved that the lanes are run again, none is, and the log says why', async () => {
    writeBot(false);
    patchRecord({ lane: cutLane() });
    const write = atomicFile.writeFileAtomic;
    vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"resumed"/.test(String(data))) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(initLines(error)).toEqual(['[Init] It could not be recorded that the cut lanes are run again, so none is: ENOSPC']);
    expect(stored().lane).toMatchObject({ op: 'update', interrupted: true });
    expect(stored().lane.resumed).toBeUndefined();
  }, 40_000);

  it('a bot whose cut lane is gone by the time the lanes are run is not built', () => {
    writeBot(false);
    patchRecord({ lane: cutLane() });
    containerManager.resetTransientStatuses();
    patchRecord({ lane: undefined });
    containerManager.resumeLanes();
    expect(containerManager.isBotBusy('b1')).toBeNull();
  }, 40_000);

  it('a cut Delete is not run again, and its lane stays marked', async () => {
    writeBot(false);
    patchRecord({ lane: cutLane({ op: 'delete', id: 'd1', step: undefined }) });
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(stored().lane).toMatchObject({ op: 'delete', id: 'd1', interrupted: true });
  }, 40_000);

  it('a cut Update that cannot begin, since another operation holds the bot, is logged with that reason', async () => {
    writeBot(false);
    patchRecord({ lane: cutLane() });
    containerManager.resetTransientStatuses();
    let free!: () => void;
    const held = containerManager.withExternalBotOp('b1', 'stop', () => new Promise<void>(resolve => { free = resolve; }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      containerManager.resumeLanes();
      await vi.waitFor(() => expect(initLines(error)).toEqual(["[Init] b1: the cut update could not be run again: Operation 'stop' is already in progress for this bot"]));
    } finally {
      free();
      await held;
    }
  }, 40_000);
});

describe('NM86 8. a cut Restart and a cut Build', () => {
  it.each([
    ['before the stop', () => beforeRecord(r => r.status === 'stopping')],
    ['between the stop and the start', () => CUTS['between the step start and the up']()],
  ])('a Restart cut %s runs again', async (_name, install) => {
    await runningBot(false);
    const lift = install();
    try { await containerManager.restartBot('b1'); } finally { lift(); }
    putBack();
    expect(stored().lane).toMatchObject({ op: 'restart', wasRunning: true });
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBe('restart');
    expect(stored().lane).toMatchObject({ op: 'restart', interrupted: true });
    await idle();
    expect(app().state).toBe('running');
    expect(composeCalls(from, 'up')).toHaveLength(1);
    expect(builds(from)).toEqual([]);
    expect(stored().lane).toBeUndefined();
    expect(stored()).toMatchObject({ status: 'running', lastBuiltCommit: A });
    expect(stored().lastUpdate).toBeUndefined();
  }, 40_000);

  it('a Restart run again that fails keeps its lane, ended, and is not run a third time', async () => {
    await runningBot(false);
    await cutAt('between the step start and the up', () => containerManager.restartBot('b1'));
    fake.upFail = /./;
    await boot();
    await idle();
    expect(stored().lane).toMatchObject({ op: 'restart', wasRunning: true, ended: true });
    fake.upFail = null;
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(touched(from)).toEqual([]);
  }, 40_000);

  it('a Build cut between the compose and the commit runs again and starts nothing', async () => {
    await runningBot(false);
    await cutAt('between the compose and the commit', () => containerManager.buildBot('b1'));
    expect(stored().lane).toMatchObject({ op: 'build', wasRunning: false });
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBe('build');
    expect(stored().lastBuiltCommit).toBeNull();
    await idle();
    expect(builds(from)).toHaveLength(1);
    expect(touched(from)).toEqual([]);
    expect(runs()).toBe(A);
    expect(stored()).toMatchObject({ lastBuiltCommit: B, pendingApply: true, status: 'running' });
    expect(stored().lane).toBeUndefined();
    expect(stored().lastUpdate).toBeUndefined();
  }, 40_000);

  it('a cut Build that is run again keeps its lane, marked as cut and run again', async () => {
    await runningBot(false);
    await cutAt('while the image is built', () => containerManager.buildBot('b1'));
    const lane = stored().lane;
    expect(lane).toMatchObject({ op: 'build', id: expect.any(String) });
    let during: any;
    fake.onBuild = () => { during = stored().lane; };
    await boot();
    await idle();
    expect(during).toEqual({ ...lane, interrupted: true, resumed: true });
  }, 40_000);

  it('the log says that a restart of the manager cut the build and that it is run again', async () => {
    await runningBot(false);
    await cutAt('while the image is built', () => containerManager.buildBot('b1'));
    await boot();
    await idle();
    expect(containerManager.getBotLogCollector('b1').getLogs().map(e => e.message).filter(l => l.startsWith('[Resume]'))).toEqual(['[Resume] A restart of the manager cut this build, so it is run again']);
  }, 40_000);

  it('a Build run again that fails ends its lane, and is not run a third time', async () => {
    await runningBot(false);
    await cutAt('while the image is built', () => containerManager.buildBot('b1'));
    fake.buildFail = () => TS_LINE;
    await boot();
    await idle();
    expect(stored().lane).toBeUndefined();
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(builds(from)).toEqual([]);
  }, 40_000);

  it('a Build pressed over an ended lane and cut: built again, nothing started, the owed start still stands', async () => {
    await runningBot(false);
    await containerManager.stopBot('b1');
    patchRecord({ lane: { op: 'restart', id: 'old', wasRunning: true, ended: true, startedAt: '2026-12-22T00:00:00.000Z' } });
    await cutAt('between the compose and the commit', () => containerManager.buildBot('b1'));
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(builds(from)).toHaveLength(1);
    expect(ups(from)).toEqual([]);
    expect(stored().lastBuiltCommit).toBe(B);
    expect(stored().lane).toMatchObject({ op: 'build', wasRunning: true, ended: true });
  }, 40_000);
});

describe('NM86 8. what the start leaves alone, and side by side', () => {
  async function failedRestart(step: 'stop' | 'start'): Promise<void> {
    if (step === 'start') fake.upFail = /./;
    else fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && args.includes('down') ? { code: 1, out: '', err: 'down failed' } : undefined);
    expect((await containerManager.restartBot('b1')).success).toBe(false);
    Object.assign(fake, { upFail: null, extra: null });
  }
  async function downAfterSwap(): Promise<void> {
    fake.upFail = /./;
    fake.onUp = () => { delete fake.containers['b1-app-1']; };
    expect((await update()).success).toBe(false);
    Object.assign(fake, { upFail: null, onUp: null });
    expect(stored().lastUpdate.result).toBe('not-online');
  }
  it.each([
    ['a Restart whose stop failed, so the bot runs on', () => failedRestart('stop'), undefined],
    ['a Restart whose start failed', () => failedRestart('start'), true],
    ['an Update that ended not-online with the container down', downAfterSwap, true],
  ])('%s: a restart of the manager runs nothing and keeps the built commit', async (_name, run, ended) => {
    await runningBot(false);
    await run();
    const { lane, lastBuiltCommit } = stored();
    expect(lane?.ended).toBe(ended);
    expect(lastBuiltCommit).toMatch(/^(a|b)+$/);
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(touched(from)).toEqual([]);
    expect(builds(from)).toEqual([]);
    expect(stored().lane).toEqual(lane);
    expect(stored().lastBuiltCommit).toBe(lastBuiltCommit);
  }, 40_000);

  it('two cut bots: the second does not wait for the check of the first', async () => {
    await runningBot(false);
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    reg.instances.b2 = { ...reg.instances.b1, id: 'b2', sanitizedName: 'b2', displayName: 'B2', titleName: 'B2', status: 'stopped', containerIds: [], updateToken: 'tok-b2-0123456789' };
    fs.mkdirSync(path.join(h.dir, 'bots', 'b2', 'env'), { recursive: true });
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    envManager.setEnvVars('b2', { DATA_BACKEND: 'file' });
    expect(await containerManager.buildBot('b2')).toMatchObject({ success: true });
    expect(await containerManager.startBot('b2')).toMatchObject({ success: true });
    for (const bot of ['b1', 'b2']) {
      patchRecord({ lane: { op: 'update', id: `u-${bot}`, wasRunning: true, startedAt: '2026-12-22T00:00:00.000Z', step: 'start', from: A, to: B, expect: true } }, bot);
    }
    await boot();
    expect([containerManager.isBotBusy('b1'), containerManager.isBotBusy('b2')]).toEqual(['update', 'update']);
    await Promise.all(['b1', 'b2'].map(waitsForReport));
    await new Promise(resolve => setTimeout(resolve, 5));
    recordReport('b2', 'online');
    await idle('b2');
    expect(containerManager.getBot('b2')?.lastUpdate).toMatchObject({ id: 'u-b2', result: 'updated' });
    expect(containerManager.isBotBusy('b1')).toBe('update');
    recordReport('b1', 'online');
    await idle('b1');
    expect(stored().lastUpdate).toMatchObject({ id: 'u-b1', result: 'updated' });
  }, 60_000);

  it('a cut Running order that owes a start, with a cut Update beside it: the bot runs afterwards', async () => {
    Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 20, hookWaitPauseMs: 1, hookWaitTryMs: 10 });
    writeBot(false);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    h.head = B;
    patchRecord({
      maintenance: { state: 'running', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: false, hook: 'unconfirmed', login: 'not-managed', savedByBot: null, prior: { state: 'off', message: '' } },
      lane: { op: 'update', id: 'u1', wasRunning: false, startedAt: '2026-12-22T00:00:00.000Z', step: 'build' },
    });
    await boot();
    await reconcileMaintenance();
    await idle();
    expect(stored().lastUpdate).toMatchObject({ id: 'u1', result: 'updated', to: B });
    expect(app()).toBeUndefined();
    await reconcileMaintenance();
    await idle();
    expect(app()?.state).toBe('running');
    expect(runs()).toBe(B);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true });
  }, 40_000);
});

// Stands last: after resetModules the modules a build imports while it runs would be second copies.
describe('NM86 7. the pass over the cut lanes in a manager that marked none', () => {
  it('a pass over the cut lanes before any lane was marked writes no registry', async () => {
    vi.resetModules();
    const fresh = await import('../../src/docker/containerManager');
    fresh.resumeLanes();
    expect(fs.existsSync(registryFile)).toBe(false);
  }, 40_000);
});
