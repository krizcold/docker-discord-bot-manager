import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM92 8: what the hook, the two routes of the terminal and the scheduled update answer for other bots of a source
// while its clone stands at the commit that another bot goes back to.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm92-readers-'));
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
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as sourceManager from '../../src/source/sourceManager';
import * as hooks from '../../src/webui/routes/hooks';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { fake } from './nm72-fake';
import { git, goingBackBench, schedulerTick } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, commits, makeOrigin, moveOrigin, cloneHead, patchRecord } = bench;
const BOUND = hooks.UPDATE_FETCH.boundMs;

const router = createBotRoutes({ clients: new Set() } as any);
/** The answer of one GET route of the terminal. */
async function get(route: string, params: Record<string, string> = {}): Promise<any> {
  const layer = (router as any).stack.find((l: any) => l.route?.path === route && l.route.methods.get);
  return new Promise((resolve, reject) => {
    const res: any = { status: (code: number) => { res.statusCode = code; return res; }, json: (body: any) => resolve({ status: res.statusCode ?? 200, ...body }) };
    Promise.resolve(layer.route.stack.at(-1).handle({ params, query: {}, headers: {}, on: () => {} }, res, reject)).catch(reject);
  });
}
const inList = async (id: string) => (await get('/')).bots.find((b: any) => b.id === id);
const hook = (id: string) => hooks.updateCheck(containerManager.getBot(id)!);
const toFrom = () => { git(h.repo, 'reset', '-q', '--hard', commits.from); };

/** b1 was built from the source's newest commit, b2 from one two commits older; the clone stands at the one between. */
beforeEach(() => {
  bench.reset();
  bench.writeBot(false, { status: 'running', lastBuiltCommit: commits.to });
  patchRecord({ ...stored(), id: 'b2', sanitizedName: 'b2', displayName: 'B2', titleName: 'B2', lastBuiltCommit: commits.older }, 'b2');
  fs.mkdirSync(path.join(h.dir, 'bots', 'b2', 'env'), { recursive: true });
  envManager.setEnvVars('b2', { DATA_BACKEND: 'file' });
  moveOrigin(commits.to);
  git(h.repo, 'fetch', '-q');
  expect(cloneHead()).toBe(commits.from);
  expect(git(h.repo, 'rev-parse', 'origin/main')).toBe(commits.to);
  hooks.UPDATE_FETCH.boundMs = BOUND;
});
beforeAll(makeOrigin, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  // A fetch a check did not wait for still runs in the clone, which the next reset removes.
  await sourceManager.withSourceLock('src1', async () => {});
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

/** Going back takes the source as soon as a reader's fetch is over, before the reader looks at the clone. */
function goingBackAfterEachFetch(): void {
  const fetch = sourceManager.fetchSource;
  vi.spyOn(sourceManager, 'fetchSource').mockImplementation(async (id) => {
    const answer = await fetch(id);
    toFrom();
    return answer;
  });
}

describe('NM92 8. while the clone stands at the commit a bot goes back to', () => {
  it('the hook: a bot of the newest commit reads up to date', async () => {
    goingBackAfterEachFetch();
    expect(await hook('b1')).toEqual({ success: true, checked: true, hasUpdates: false, behindBy: 0 });
    expect(cloneHead()).toBe(commits.from);
  }, 40_000);

  it('the hook: a bot of an older commit reads its true count', async () => {
    goingBackAfterEachFetch();
    expect(await hook('b2')).toEqual({ success: true, checked: true, hasUpdates: true, behindBy: 2 });
  }, 40_000);

  it('the hook, when the build of the old commit holds the source for longer than the check waits: no update is named for a bot of the newest commit', async () => {
    hooks.UPDATE_FETCH.boundMs = 40;
    await sourceManager.withSourceLock('src1', async () => {
      expect(await hook('b1')).toMatchObject({ checked: false, hasUpdates: false, behindBy: 0, cantConfirm: expect.stringMatching(/could not be fetched/) });
      expect(await hook('b2')).toMatchObject({ checked: false, hasUpdates: true, behindBy: 2 });
    });
  }, 40_000);

  it('the list of bots: up to date for the newest commit, the true count for the older one', async () => {
    const newest = await inList('b1');
    expect(newest).toMatchObject({ updateAvailable: false, behindBy: 0 });
    expect(newest.updateCantConfirm).toBeUndefined();
    expect(await inList('b2')).toMatchObject({ updateAvailable: true, behindBy: 2 });
  }, 40_000);

  it('the list of bots reads the head of a source once and gives it to both of its bots', async () => {
    const read = vi.spyOn(sourceManager, 'readSourceHead').mockResolvedValueOnce(commits.to).mockResolvedValueOnce(commits.from);
    const { bots } = await get('/');
    expect(bots.map((b: any) => b.sourceHead)).toEqual([commits.to, commits.to]);
    expect(read.mock.calls).toEqual([['src1', 'origin']]);
  }, 40_000);

  it('the answer for one bot: up to date for the newest commit, an update for the older one', async () => {
    const newest = await get('/:id', { id: 'b1' });
    expect(newest).toMatchObject({ status: 200, updateAvailable: false });
    expect(newest.updateCantConfirm).toBeUndefined();
    expect(await get('/:id', { id: 'b2' })).toMatchObject({ status: 200, updateAvailable: true });
  }, 40_000);

  it('the scheduled update: leaves the bot of the newest commit alone and updates the older one', async () => {
    goingBackAfterEachFetch();
    for (const id of ['b1', 'b2']) patchRecord({ autoUpdate: true, autoUpdateInterval: 1 }, id);
    expect(await schedulerTick('b2')).toEqual(['b2']);
    expect(fake.calls.filter(c => c.startsWith('build '))).toEqual([]);
  }, 40_000);

  it('the count of commits behind is read from the branch of the origin', async () => {
    expect(await sourceManager.getCommitsBehind('src1', commits.older)).toBe(2);
    expect(await sourceManager.getCommitsBehind('src1', commits.from)).toBe(1);
    expect(await sourceManager.getCommitsBehind('src1', commits.to)).toBe(0);
  }, 40_000);

  it('without a commit to count from, the count of commits behind is 0', async () => {
    expect(await sourceManager.getCommitsBehind('src1', '')).toBe(0);
  }, 40_000);

  it('for a source folder without a clone in it, the count of commits behind is 0, also when the folder above it is a repository with the commits', async () => {
    fs.renameSync(path.join(h.repo, '.git'), path.join(h.dir, 'sources', 'src1', '.git'));
    expect(git(h.repo, 'rev-list', '--count', `${commits.older}..refs/remotes/origin/main`)).toBe('2');
    expect(await sourceManager.getCommitsBehind('src1', commits.older)).toBe(0);
  }, 40_000);
});
