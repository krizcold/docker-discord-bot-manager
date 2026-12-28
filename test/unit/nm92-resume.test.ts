import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM92 6: going back that a restart of the manager cut is run again, once, when the manager starts.
// A cut is taken as nm86-resume.test.ts takes it: a copy of the disk, the source's clone included, and of docker.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm92-resume-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, sent: [] as Array<{ text: string; key: string }> };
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
  notifyOwner: async (_bot: unknown, text: string, key: string) => { h.sent.push({ text, key }); return { dm: 'sent' }; },
}));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import * as atomicFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as composeFile from '../../src/templates/compose';
import * as sourceManager from '../../src/source/sourceManager';
import { forgetReport } from '../../src/instance/botReport';
import { resetMaintenanceState } from '../../src/instance/maintenance';
import { updateStatus } from '../../src/instance/updateOutcome';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, services, commits, makeOrigin, onlineBot, cloneHead, cloneBranch, app, runs, upsOfApp, builtCommits, touched, patchRecord, reachOrigin, botSays, quiet } = bench;

const LINE = "src/index.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";
const CHECK = containerManager.UPDATE_CHECK;
const short = (commit: string) => commit.slice(0, 7);
const cameNotOnline = () => `The new version ${short(commits.to)} did not come online (it crashed 3 times in 5 minutes). The version from before, ${short(commits.from)},`;
const goesBack = () => stored().lane?.step === 'back';

const CUT_DIR = `${h.dir}-cut`;
const ON_DISK = ['instances.json', 'active-ops.json', 'bots', 'DATA', 'sources', 'sources.json'];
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
  expect(cut, 'the update never reached the cut').not.toBeNull();
  for (const name of ON_DISK) {
    fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
    if (fs.existsSync(path.join(CUT_DIR, name))) fs.cpSync(path.join(CUT_DIR, name), path.join(h.dir, name), { recursive: true });
  }
  Object.assign(fake, { containers: cut!.containers, images: cut!.images, onBuild: null, onUp: null });
  cut = null;
}

/** The manager's start: what index.ts runs, in its order. */
async function boot(): Promise<void> {
  forgetReport('b1');
  resetMaintenanceState();
  containerManager.loadOpRecords();
  containerManager.resetTransientStatuses();
  await containerManager.syncContainerStates();
  sourceManager.removeLeftGitLocks();
  containerManager.resumeLanes();
}
const idle = (id = 'b1') => vi.waitFor(() => expect(containerManager.isBotBusy(id)).toBeNull(), { timeout: 30_000, interval: 5 });

/** Cuts at the first registry write whose b1 record matches, before it or once it is on the disk. */
function atRecord(when: 'before' | 'after', match: (record: any) => boolean): () => void {
  const write = atomicFile.writeFileAtomic;
  const spy = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const hit = String(file).endsWith('instances.json') && match(JSON.parse(String(data)).instances.b1);
    if (hit && when === 'before') takeCut();
    write(file, data, ...rest);
    if (hit) takeCut();
  });
  return () => spy.mockRestore();
}
function atCompose(): () => void {
  const write = composeFile.writeComposeFile;
  const spy = vi.spyOn(composeFile, 'writeComposeFile').mockImplementation((...args) => {
    if (goesBack()) takeCut();
    return write(...args);
  });
  return () => spy.mockRestore();
}
const isBack = (r: any) => r.lane?.step === 'back';
const none = () => {};

const CUTS: Record<string, () => () => void> = {
  'before the lane says that the update goes back': () => atRecord('before', isBack),
  'between that record and the reset of the clone': () => atRecord('after', isBack),
  'inside the reset of the clone': () => atRecord('after', isBack),
  'between the reset and the end of the build': () => { fake.onBuild = () => { if (goesBack()) takeCut(); }; return none; },
  'between the image and the compose': atCompose,
  'between the compose and the record of its commit': () => atRecord('before', r => isBack(r) && r.lastBuiltCommit === commits.from),
  'between that commit and the pending flag': () => atRecord('before', r => isBack(r) && r.lastBuiltCommit === commits.from && r.pendingApply === true),
  'between the build and the up': () => { fake.onUp = () => { if (goesBack()) takeCut(); }; return none; },
  'between the up and the outcome': () => atRecord('before', r => !!r.lastUpdate),
};

/** An Update whose new version is held, cut at the named point; disk and docker are left as they were there. */
async function cutAt(point: string): Promise<void> {
  await onlineBot();
  botSays({ from: ['online'], to: ['held', 'it crashed 3 times in 5 minutes'] });
  const lift = CUTS[point]();
  try { await containerManager.pullAndRebuild('b1'); } finally { lift(); }
  await vi.waitFor(() => expect(stored().ownerMessage?.sent).not.toBe(false), { timeout: 15_000, interval: 5 });
  putBack();
  h.sent = [];
  if (point === 'inside the reset of the clone') {
    fs.writeFileSync(path.join(h.repo, '.git', 'index.lock'), '');
    fs.writeFileSync(path.join(h.repo, 'version.txt'), 'from');
  }
}

beforeAll(makeOrigin, 60_000);
beforeEach(() => {
  bench.reset();
  fs.rmSync(path.join(h.dir, 'active-ops.json'), { force: true });
  h.sent = [];
  cut = null;
  forgetReport('b1');
  Object.assign(CHECK, { boundMs: 60_000, waitingMs: 60_000 });
});
afterEach(() => { quiet(); vi.restoreAllMocks(); });
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  fs.rmSync(CUT_DIR, { recursive: true, force: true });
});

describe('NM92 6. going back is cut by a restart of the manager', () => {
  it.each(Object.keys(CUTS))('cut %s: the bot runs the version from before, with one outcome', async (point) => {
    await cutAt(point);
    const { lane } = stored();
    const undecided = point === 'before the lane says that the update goes back';
    expect(lane).toMatchObject({ op: 'update', wasRunning: true, from: commits.from, to: commits.to, step: undecided ? 'start' : 'back' });
    expect(stored().lastUpdate).toBeUndefined();

    const from = fake.calls.length;
    let clone = '';
    let version = '';
    fake.onBuild = () => { clone = cloneHead(); version = fs.readFileSync(path.join(h.repo, 'version.txt'), 'utf-8'); };
    await boot();
    expect(containerManager.isBotBusy('b1')).toBe('update');
    expect(updateStatus('b1').running).toMatchObject({ id: lane.id, phase: undecided ? 'starting' : 'going-back', startedAt: lane.startedAt });
    await idle();

    expect(stored().lastUpdate).toMatchObject({ id: lane.id, result: 'went-back', from: commits.from, to: commits.to, startedAt: lane.startedAt, text: `${cameNotOnline()} was built again and is online.` });
    expect(builtCommits(from)).toEqual([commits.from]);
    expect({ clone, version }).toEqual({ clone: commits.from, version: 'from' });
    expect(runs()).toBe(commits.from);
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
    expect(stored()).toMatchObject({ status: 'running', lastBuiltCommit: commits.from });
    expect(stored().lane).toBeUndefined();
    const { finishedAt } = stored().lastUpdate;
    const message = { key: `b1:update:went-back:${commits.to}`, text: `An update of B1 ended on ${finishedAt.slice(0, 10)} ${finishedAt.slice(11, 16)} UTC, and the bot went back to the version from before. ${cameNotOnline()} was built again and is online.` };
    await vi.waitFor(() => expect(stored().ownerMessage).toEqual({ ...message, sent: true }), { timeout: 15_000, interval: 5 });
    expect(h.sent).toEqual([message]);
    expect(cloneHead()).toBe(commits.to);
    expect(cloneBranch()).toBe('main');

    const outcome = stored().lastUpdate;
    const again = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(touched(again)).toEqual([]);
    expect(builtCommits(again)).toEqual([]);
    expect(stored().lastUpdate).toEqual(outcome);
    expect(h.sent).toHaveLength(1);
  }, 90_000);

  it('a second cut: nothing more is run, the lane stands, and the next fetch puts the clone on its branch head', async () => {
    await cutAt('between the reset and the end of the build');
    fake.onBuild = takeCut;
    await boot();
    await idle();
    putBack();
    const { lane } = stored();
    expect(lane).toMatchObject({ op: 'update', step: 'back', interrupted: true, resumed: true });
    const from = fake.calls.length;
    await boot();
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(builtCommits(from)).toEqual([]);
    expect(touched(from)).toEqual([]);
    expect(stored().lane).toEqual(lane);
    expect(stored().lastUpdate).toBeUndefined();
    expect(runs()).toBe(commits.to);
    expect(cloneHead()).toBe(commits.from);
    await sourceManager.fetchSource('src1');
    expect(cloneHead()).toBe(commits.to);
  }, 90_000);

  it('a cut between the reset and the end of the build: the next fetch puts the clone on its branch head', async () => {
    await cutAt('between the reset and the end of the build');
    expect(cloneHead()).toBe(commits.from);
    await sourceManager.fetchSource('src1');
    expect(cloneHead()).toBe(commits.to);
    expect(cloneBranch()).toBe('main');
    expect(fs.readFileSync(path.join(h.repo, 'version.txt'), 'utf-8')).toBe('to');
    expect(fs.existsSync(path.join(h.repo, '.build-meta.json'))).toBe(false);
  }, 90_000);
});

describe('NM92 2. another bot of the source is built while the clone stands at the old commit and its repository cannot be reached', () => {
  const second = () => JSON.parse(fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8')).instances.b2;
  /** b2, of the same source, built from an older commit; it stands before b1 in the registry, so it takes the source first. */
  function addSecond(over: Record<string, unknown> = {}): void {
    patchRecord({ ...stored(), id: 'b2', sanitizedName: 'b2', displayName: 'B2', titleName: 'B2', status: 'stopped', containerIds: [], lane: undefined, lastBuiltCommit: commits.older, ...over }, 'b2');
    const file = path.join(h.dir, 'instances.json');
    const reg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    reg.instances = { b2: reg.instances.b2, b1: reg.instances.b1 };
    fs.writeFileSync(file, JSON.stringify(reg));
    fs.cpSync(path.join(h.dir, 'bots', 'b1', 'env'), path.join(h.dir, 'bots', 'b2', 'env'), { recursive: true });
  }

  it('its Build builds the newest commit the clone fetched', async () => {
    await cutAt('between the reset and the end of the build');
    addSecond();
    expect(cloneHead()).toBe(commits.from);
    reachOrigin(false);
    const from = fake.calls.length;
    expect(await containerManager.buildBot('b2')).toMatchObject({ success: true });
    expect(containerManager.getBotLogCollector('b2').getLogs().some(e => e.message.includes('could not fetch from origin'))).toBe(true);
    expect(builtCommits(from)).toEqual([commits.to]);
    expect(second().lastBuiltCommit).toBe(commits.to);
    expect(fs.readFileSync(path.join(h.repo, 'version.txt'), 'utf-8')).toBe('to');
  }, 90_000);

  it('its cut Update, resumed beside going back, builds and names the newest commit the clone fetched', async () => {
    await cutAt('between the reset and the end of the build');
    addSecond({ lane: { op: 'update', id: 'u2', wasRunning: false, step: 'build', startedAt: '2026-12-22T10:00:00.000Z' } });
    reachOrigin(false);
    const from = fake.calls.length;
    await boot();
    await idle('b2');
    await idle();
    expect(builtCommits(from)).toEqual([commits.to, commits.from]);
    expect(second().lastUpdate).toMatchObject({ id: 'u2', result: 'updated', to: commits.to });
    expect(second().lastBuiltCommit).toBe(commits.to);
    expect(stored().lastUpdate).toMatchObject({ result: 'went-back' });
    expect(runs()).toBe(commits.from);
  }, 90_000);
});

describe('NM92 3. the build of the old commit fails when it is run again', () => {
  /** Going back is cut inside its up, after compose stopped the new version's container. */
  async function cutInsideUp(): Promise<void> {
    await cutAt('between the build and the up');
    expect(fake.images[services().app.image].labels!['dbm.commit']).toBe(commits.from);
    expect(runs()).toBe(commits.to);
    app().state = 'exited';
    fake.buildFail = () => LINE;
  }

  it('the bot is down and the version from before is in place: it is started, and the text says so', async () => {
    await cutInsideUp();
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(upsOfApp(from)).toHaveLength(1);
    expect(runs()).toBe(commits.from);
    expect(app().state).toBe('running');
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('not-online');
    expect(text.startsWith(`${cameNotOnline()} could not be built again (`), text).toBe(true);
    expect(text.endsWith('); the version from before is in place. The bot had stopped, so it was started again. Push a fix, then press Update.'), text).toBe(true);
    expect(stored().lane).toBeUndefined();
    expect(containerManager.getBotLogCollector('b1').getLogs().map(e => e.message)).toContain('[Update] The build failed and the bot does not run; starting the version from before, which is in place');
  }, 90_000);

  it('NM203 the same, and its image is gone before that start: the start builds the same commit, never the newest', async () => {
    await cutInsideUp();
    const log = containerManager.getBotLogCollector('b1');
    log.on('log', function drop(entry: { message: string }) {
      if (!entry.message.includes('starting the version from before, which is in place')) return;
      log.off('log', drop);
      delete fake.images[services().app.image];
      fake.buildFail = null;
    });
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(builtCommits(from)).toEqual([commits.from, commits.from]);
    expect(upsOfApp(from)).toHaveLength(1);
    expect(runs()).toBe(commits.from);
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('not-online');
    expect(text.endsWith('); the version from before is in place. The bot had stopped, so it was started again. Push a fix, then press Update.'), text).toBe(true);
  }, 90_000);

  it('the same, and that start fails: the text has its error, and the lane stays', async () => {
    await cutInsideUp();
    fake.upFail = /./;
    await boot();
    await idle();
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('not-online');
    expect(text).toContain('); the version from before is in place. The bot does not run: its start failed (');
    expect(text).toContain('compose up failed');
    expect(text.endsWith('). Push a fix, then press Update.'), text).toBe(true);
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
  }, 90_000);

  it('the bot was set to Off meanwhile: it is not started, and the text says that the version from before starts with the next start', async () => {
    await cutAt('between the compose and the record of its commit');
    delete fake.containers['b1-app-1'];
    patchRecord({ maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null } });
    fake.buildFail = () => LINE;
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(upsOfApp(from)).toEqual([]);
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('not-online');
    expect(text.startsWith(`${cameNotOnline()} could not be built again (`), text).toBe(true);
    expect(text.endsWith('); the version from before is in place and starts with the next start. The bot does not run. Push a fix, then press Update.'), text).toBe(true);
    expect(stored().lane).toBeUndefined();
  }, 90_000);

  it.each([
    ['between the image and the compose', 'to', ', so the new version is still in place'],
    ['between the compose and the record of its commit', 'from', '; the version from before is in place and starts with the next start'],
    ['between the up and the outcome', 'from', '; the version from before is in place'],
  ] as const)('cut %s: the text says which version is in place, by the image the compose names', async (point, inPlace, says) => {
    await cutAt(point);
    expect(fake.images[services().app.image].labels!['dbm.commit']).toBe(commits[inPlace]);
    const container = structuredClone(app());
    fake.buildFail = () => LINE;
    const from = fake.calls.length;
    await boot();
    await idle();
    expect(upsOfApp(from)).toEqual([]);
    expect(app()).toEqual(container);
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('not-online');
    expect(text.startsWith(`${cameNotOnline()} could not be built again (`), text).toBe(true);
    expect(text).toContain(LINE.replace(/\.$/, ''));
    expect(text.endsWith(`)${says}. The bot's container runs. Push a fix, then press Update.`), text).toBe(true);
    expect(stored().lane).toBeUndefined();

    fake.buildFail = null;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(runs()).toBe(commits[inPlace]);
  }, 90_000);
});
