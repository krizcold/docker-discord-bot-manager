import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NM86: an Update builds beside the running bot, applies the build in place, waits for the bot's own report when the
// version before it had said "online", and records how it ended together with the lane.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm86-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40) as string | null, mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, listed: true, held: [] as string[], fetches: 0, onVerify: null as null | (() => string[] | void) };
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
    verifyComposeProjectRunning: async () => { const problems = h.onVerify?.() || []; return { allRunning: problems.length === 0, problems }; },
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
    h.fetches++;
    if (h.fetchError) throw new Error(h.fetchError);
    return { hasUpdates: false, behindBy: 0 };
  };
  return {
    ...real,
    getSource: (id: string) => (h.listed ? { id, url: 'https://reader:s3cret-token@github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 } : null),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
    sourceHoldsCommit: async (_id: string, commit: string) => h.held.includes(commit),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createElement } from 'react';
import * as configFileManager from '../../src/config/configFileManager';
import * as atomicFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as sourceManager from '../../src/source/sourceManager';
import { canApply, createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { UPDATE_TEXT } from '../../src/instance/updateOutcome';
import { bot, fakeClient, listBody, ok, refused, script } from './m1-fake';
import { composeCalls, fake } from './nm72-fake';
import { DB, D_REF } from './nm72-bot';
import { buildBench, refuseComposeWrites } from './nm86-bot';

const { stored, services, botCompose, deployedCompose, configHostFile, repoFile, reset, writeBot, runningBot, state, touched } = buildBench(h);

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const TS_LINE = "src/index.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";
const AT = String.raw`\d{4}-\d\d-\d\d \d\d:\d\d UTC`;
const RUNS_BEFORE = 'The bot still runs the version from before.';
const UNKNOWN = "Can't confirm whether the bot runs: docker did not answer.";
const APPLY = "Press A Apply on the bot's screen to try the start again; the bot is not stopped first. If it fails again, push a fix, then press Update.";
const APPLY_SWAPPED = "Press A Apply on the bot's screen to try the start again; the bot goes offline while its container is replaced. If it fails again, push a fix, then press Update.";
const RESTART = 'Restart tries the start again; if it fails again, push a fix, then press Update.';
const DOCKER_RESTARTING = "The bot's container had stopped, and docker was restarting it when the update ended.";
const RETRY_UPDATE = "Press U Update on the bot's screen to build the new version and try its start again; the bot is offline while its container is replaced. If the bot has stopped by then and the Update only builds it, press R Restart after it. If the start fails again, push a fix, then press Update.";
const LONG = 60_000;
const CHECK = containerManager.UPDATE_CHECK;
const app = () => fake.containers['b1-app-1'];
const ups = (from: number) => composeCalls(from, 'up').filter(c => c.split(' ').includes('app'));
const patchRecord = (patch: Record<string, unknown>) => {
  const file = path.join(h.dir, 'instances.json');
  const reg = JSON.parse(fs.readFileSync(file, 'utf-8'));
  Object.assign(reg.instances.b1, patch);
  fs.writeFileSync(file, JSON.stringify(reg));
};
const logged = () => containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(() => {
  reset();
  Object.assign(h, { listed: true, held: [A], fetches: 0, onVerify: null });
  forgetReport('b1');
  Object.assign(CHECK, { boundMs: LONG, waitingMs: LONG });
});
afterEach(() => { allowBack?.(); allowBack = undefined; });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

let allowBack: (() => void) | undefined;
/** Until the test ends, step back cannot be saved, so a new version that is not online stays in place (NM92 has the cases of going back). */
function refuseBack(): void {
  const write = atomicFile.writeFileAtomic;
  const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    if (/"step":\s*"back"/.test(String(data))) throw new Error('ENOSPC');
    return write(file, data, ...rest);
  });
  allowBack = () => refused.mockRestore();
}

/** b1 runs commit A and said "online"; the source stands at B. */
async function onlineBot(): Promise<void> {
  await runningBot(false);
  recordReport('b1', 'online');
}

/** Resolves once the running Update waits for the bot's report. */
async function checking(): Promise<void> {
  await vi.waitFor(() => {
    expect(containerManager.getBotLogCollector('b1').getLogs().some(e => e.message.includes('until the bot reports'))).toBe(true);
  }, { timeout: 8000, interval: 5 });
  await pause(5);
}

describe('NM86 an Update refuses before it changes anything', () => {
  const RETIRING = '2026-12-01T00:00:00.000Z';
  const cases: Array<[string, () => void, RegExp]> = [
    ['an env store that cannot be read', () => fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'storage.json'), '{broken'), /env store for this instance cannot be read/],
    ['a bot with no source', () => patchRecord({ sourceId: null }), /has no source/],
    ['a source that is not in the source list', () => { h.listed = false; }, /not in the source list/],
    ['another deployment mode', () => { h.mode = 'casaos'; }, /deployed under docker mode/],
    ['a database whose retirement did not finish', () => patchRecord({ fleetDb: { ...stored().fleetDb, retiringAt: RETIRING } }), /./],
    ['a main that was handed over', () => patchRecord({ fleetDb: { ...stored().fleetDb, handover: { mode: 'stream', phase: 'waiting', machine: 'copy.example', at: 1 } } }), /hand-over of its main database to copy\.example did not finish/],
    ['a Delete that did not finish', () => patchRecord({ lane: { op: 'delete', wasRunning: true, startedAt: RETIRING } }), /Delete of this instance/],
  ];
  it.each(cases)('%s: no lane, no fetch, no build, no outcome, and no wait for the source lock', async (_name, spoil, text) => {
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    volumes:\n      - ./data:/data\n');
    await runningBot();
    spoil();
    const lane = stored().lane;
    const fetches = h.fetches;
    const from = fake.calls.length;
    const admitted = vi.fn();
    let free!: () => void;
    const holder = sourceManager.withSourceLock('src1', () => new Promise<void>(resolve => { free = resolve; }));
    const r = await containerManager.pullAndRebuild('b1', { onAdmitted: admitted });
    free();
    await holder;
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(text) });
    expect(admitted).not.toHaveBeenCalled();
    expect(h.fetches).toBe(fetches);
    expect(touched(from)).toEqual([]);
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
    expect(stored().lane).toEqual(lane);
    expect(stored().lastUpdate).toBeUndefined();
    expect(app().state).toBe('running');
  }, 40_000);

  it('a lane that cannot be written: nothing is built', async () => {
    await runningBot(false);
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"op":\s*"update"/.test(String(data)) && String(file).endsWith('instances.json')) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    const from = fake.calls.length;
    const admitted = vi.fn();
    try {
      expect(await containerManager.pullAndRebuild('b1', { onAdmitted: admitted })).toEqual({ success: false, error: 'The update did not start: the manager could not record it before changing anything (ENOSPC)' });
    } finally {
      refused.mockRestore();
    }
    expect(admitted).not.toHaveBeenCalled();
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
  }, 40_000);

  it('a Restart whose lane cannot be written: the answer names the Restart, and the bot is not touched', async () => {
    await runningBot(false);
    const old = app();
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"op":\s*"restart"/.test(String(data)) && String(file).endsWith('instances.json')) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    const from = fake.calls.length;
    try {
      expect(await containerManager.restartBot('b1')).toEqual({ success: false, error: 'The restart did not start: the manager could not record it before changing anything (ENOSPC)' });
    } finally {
      refused.mockRestore();
    }
    expect(touched(from)).toEqual([]);
    expect(app()).toBe(old);
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a Build whose lane cannot be written: the answer names the Build, and nothing is built', async () => {
    await runningBot(false);
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"op":\s*"build"/.test(String(data)) && String(file).endsWith('instances.json')) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    const from = fake.calls.length;
    try {
      expect(await containerManager.buildBot('b1')).toEqual({ success: false, error: 'The build did not start: the manager could not record it before changing anything (ENOSPC)' });
    } finally {
      refused.mockRestore();
    }
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a resume of a bot without a cut Update is refused with the reason', async () => {
    writeBot(false);
    expect(await containerManager.pullAndRebuild('b1', { resume: true })).toEqual({ success: false, error: 'No cut update stands on this instance' });
    expect(stored().lastUpdate).toBeUndefined();
  }, 40_000);

  it('an admitted Update has its lane while another build holds the source', async () => {
    await onlineBot();
    let free!: () => void;
    const holder = sourceManager.withSourceLock('src1', () => new Promise<void>(resolve => { free = resolve; }));
    CHECK.boundMs = 50;
    const admitted = vi.fn();
    const update = containerManager.pullAndRebuild('b1', { onAdmitted: admitted });
    try {
      await vi.waitFor(() => expect(admitted).toHaveBeenCalledTimes(1), { timeout: 8000 });
      expect(stored().lane).toMatchObject({ op: 'update', step: 'build', wasRunning: true, from: A, id: admitted.mock.calls[0][0] });
      expect(stored().lane.to).toBeUndefined();
    } finally {
      free();
      await holder;
      await update;
    }
    expect(stored().lastUpdate).toMatchObject({ id: admitted.mock.calls[0][0], from: A, to: B });
  }, 40_000);
});

describe.each(['docker', 'casaos'] as const)('NM86 an Update whose build fails (%s mode)', (mode) => {
  beforeEach(() => { h.mode = mode; });

  it('the compiler fails: the text names the commit and says what runs, the lane is gone', async () => {
    await onlineBot();
    const before = state();
    fake.buildFail = () => TS_LINE;
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(new RegExp(`^The update to bbbbbbb failed while it was built; the deployed compose file was not changed\\. ${RUNS_BEFORE.replace('.', '\\.')} `));
    expect(r.error).toContain(TS_LINE);
    expect(r.error).not.toContain('Error: Docker');
    expect(touched(from)).toEqual([]);
    expect(state()).toEqual(before);
    expect(stored().lane).toBeUndefined();
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', from: A, to: B, text: r.error });
    expect(Date.parse(stored().lastUpdate.finishedAt)).toBeGreaterThanOrEqual(Date.parse(stored().lastUpdate.startedAt));
  }, 40_000);

  it('NM177: nothing to build with docker, and a config file cannot be delivered: the text does not say that nothing was changed', async () => {
    await onlineBot();
    repoFile('docker-compose.yml', 'services:\n  app:\n    image: redis:7\n');
    configFileManager.setConfigFiles('b1', [{ path: '/etc/app.yml', body: 'mine' }]);
    fs.mkdirSync(path.dirname(configHostFile('/etc/app.yml')), { recursive: true });
    fs.writeFileSync(configHostFile('/etc/app.yml'), 'written by someone else');
    const before = state();
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.startsWith(`The update to bbbbbbb failed while it was built; the deployed compose file was not changed. ${RUNS_BEFORE} 1 file(s) not delivered: /etc/app.yml.`), r.error).toBe(true);
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
    expect(state()).toEqual(before);
  }, 40_000);

  it('the source cannot be fetched: no commit is named and the credential is not in the text', async () => {
    await onlineBot();
    h.fetchError = "fatal: unable to access 'https://reader:s3cret-token@github.com/x/': Could not resolve host";
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toMatch(/^The update did not start: the source could not be fetched \(.*Could not resolve host\)\. Nothing was changed\.$/);
    expect(r.error).not.toContain('s3cret-token');
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', text: r.error });
    expect(stored().lastUpdate.to).toBeUndefined();
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('the container went down meanwhile: the version from before is started', async () => {
    await onlineBot();
    const image = services().app.image;
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => TS_LINE;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('The bot had stopped, so it was started again with aaaaaaa, the version in place.');
    expect(app()).toMatchObject({ image, state: 'running' });
    expect(stored().lane).toBeUndefined();
    expect(stored().lastUpdate.result).toBe('failed');
    expect(logged()).toContain('[Update] The build failed and the bot does not run; starting the version in place');
  }, 40_000);

  it('a Build that was never applied stands in between: the text names the version that was started', async () => {
    await onlineBot();
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    h.head = 'c'.repeat(40);
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => TS_LINE;
    const r = await containerManager.pullAndRebuild('b1');
    expect(fake.images[app().image].labels!['dbm.commit']).toBe(B);
    expect(r.error).toContain('The bot had stopped, so it was started again with bbbbbbb, the version in place.');
    expect(r.error).not.toContain('from before');
  }, 40_000);

  it('and that start fails too: the text says the bot does not run, and the lane stays, ended', async () => {
    await onlineBot();
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => TS_LINE;
    fake.upFail = /./;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toMatch(/The bot does not run: its start failed \(.*compose up failed.*\)\./s);
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
  }, 40_000);
});

describe.each(['docker', 'casaos'] as const)('NM166 an Update of a source whose commit cannot be read (%s mode)', (mode) => {
  beforeEach(async () => {
    h.mode = mode;
    await onlineBot();
    h.head = null;
  });

  it.each([
    ['the build target', 'services:\n  app:\n    image: ghcr.io/x/app:1\n    build: .\nx-casaos:\n  main: app\n  build: app\n'],
    ['another service', 'services:\n  app:\n    image: redis:7\n  worker:\n    build: .\n'],
  ])('the docker build of %s fails: the text says that the update failed while it was built, and names no commit', async (_name, compose) => {
    repoFile('docker-compose.yml', compose);
    const before = state();
    fake.buildFail = () => TS_LINE;
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error!.startsWith(`The update failed while it was built; the deployed compose file was not changed. ${RUNS_BEFORE} `)).toBe(true);
    expect(r.error).toContain(TS_LINE);
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toHaveLength(1);
    expect(state()).toEqual(before);
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', from: A, text: r.error });
    expect(stored().lastUpdate.to).toBeUndefined();
  }, 40_000);

  it('the failure comes before any docker build: the text says that the update did not start', async () => {
    fs.rmSync(h.repo, { recursive: true });
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r).toMatchObject({ success: false, error: 'The update did not start: Source repository not found.' });
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
  }, 40_000);
});

describe('NM140 an Update on CasaOS whose compose files cannot be written', () => {
  const update = async (refusal: Parameters<typeof refuseComposeWrites>[0]) => {
    const lift = refuseComposeWrites(refusal);
    try {
      return await containerManager.pullAndRebuild('b1');
    } finally {
      lift();
    }
  };
  /** The bot's own file cannot be renamed into place, and the disk has no room for the put-back of the platform's. */
  const notPutBack = () => {
    let written = 0;
    return { stuck: botCompose(), noSpace: () => written++ >= 2 };
  };
  const AS_IT_SAYS = () => `EPERM; ${deployedCompose()} already has the version of this build and could not be put back as it was (ENOSPC), so the next Start runs the version of this build`;
  beforeEach(async () => {
    h.mode = 'casaos';
    await onlineBot();
  });

  it.each(['platform', 'own'] as const)('the %s file: both are as before, the text says that nothing was changed, and a Restart runs the version from before', async (which) => {
    const before = state();
    const image = app().image;
    const from = fake.calls.length;
    const text = `The update to bbbbbbb failed while it was built; the deployed compose file was not changed. ${RUNS_BEFORE} ${which === 'own' ? 'EPERM' : 'ENOSPC'}`;
    expect(await update(which === 'own' ? { stuck: botCompose() } : { noSpace: f => f === deployedCompose() })).toMatchObject({ success: false, error: text });
    expect(state()).toEqual(before);
    expect(touched(from)).toEqual([]);
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', from: A, to: B, text });
    expect(stored().lane).toBeUndefined();
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(app()).toMatchObject({ image, state: 'running' });
  }, 40_000);

  it("the bot's own, and the platform's cannot be put back: the text names the file and does not say that nothing was changed, and a Restart runs the new version", async () => {
    const r = await update(notPutBack());
    expect(r).toMatchObject({ success: false, error: `The update to bbbbbbb failed while it was built. ${RUNS_BEFORE} ${AS_IT_SAYS()}` });
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', text: r.error });
    expect(fake.images[app().image].labels!['dbm.commit']).toBe(A);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(fake.images[app().image].labels!['dbm.commit']).toBe(B);
  }, 40_000);

  /** A bot from an image runs its first version, and the next Update takes the second. */
  const imageBot = async (mode: 'docker' | 'casaos' = 'casaos') => {
    reset();
    h.mode = mode;
    for (const tag of ['1', '2']) fake.images[`example/bot:${tag}`] = { id: `sha256:example${tag}`, digests: [] };
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
    await onlineBot();
    patchRecord({ imageRef: 'example/bot:2' });
  };

  it("NM162: the platform's file cannot be put back: Apply is offered, and it runs the new version", async () => {
    expect((await update(notPutBack())).success).toBe(false);
    expect(stored()).toMatchObject({ pendingApply: true, lastBuiltCommit: B });
    expect(canApply(stored(), false)).toBe(true);
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(fake.images[app().image].labels!['dbm.commit']).toBe(B);
    expect(canApply(stored(), false)).toBe(false);
  }, 40_000);

  it('NM166: a bot from an image whose compose cannot be written after the pull: the text says that the image was pulled and that the deployed compose file was not changed', async () => {
    await imageBot();
    const before = state();
    const r = await update({ stuck: botCompose() });
    expect(r).toMatchObject({ success: false, error: `The update failed while it was built, after the image was pulled; the deployed compose file was not changed. ${RUNS_BEFORE} EPERM` });
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', text: r.error });
    expect(fake.calls).toContain('pull example/bot:2');
    expect(state()).toEqual(before);
    expect(canApply(stored(), false)).toBe(false);
  }, 40_000);

  it('an update that failed after its commit was read and before docker built anything says that no build began', () => {
    expect(UPDATE_TEXT.buildFailed(`${'b'.repeat(40)}`, 'Name substitution refused', RUNS_BEFORE)).toBe(`The update to bbbbbbb failed before its build began, so nothing was changed. ${RUNS_BEFORE} Name substitution refused`);
    expect(UPDATE_TEXT.buildFailed(`${'b'.repeat(40)}`, 'TS2322', RUNS_BEFORE, { buildRan: true })).toBe(`The update to bbbbbbb failed while it was built; the deployed compose file was not changed. ${RUNS_BEFORE} TS2322`);
  });

  it('NM166: a bot from an image whose pull fails: the text says that the update did not start', async () => {
    await imageBot();
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'pull' ? { code: 1, out: '', err: 'no route' } : undefined);
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^The update did not start: .*pull/i);
    expect(r.error).not.toContain('was pulled');
  }, 40_000);

  it.each([
    ['the pull worked', {}, 'The update failed while it was built, after the image was pulled; the deployed compose file was not changed.'],
    ['the pull failed', { code: 1, out: '', err: 'no route' }, 'The update did not start: '],
  ] as const)('NM166: a bot from an image on a server without CasaOS whose Update fails: %s', async (_name, pull, says) => {
    await imageBot('docker');
    const before = state();
    if ('code' in pull) fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'pull' ? pull : undefined);
    const r = await update({ noSpace: () => true });
    expect(r.success).toBe(false);
    expect(r.error!.startsWith(says)).toBe(true);
    if (!('code' in pull)) expect(r.error).toBe(`${says} ${RUNS_BEFORE} ENOSPC`);
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', text: r.error });
    expect(state()).toEqual(before);
  }, 40_000);

  it.each([
    ['the built commit', false, 'the built commit: EROFS'],
    ['the built commit and the mark for Apply', true, 'the built commit: EROFS; the mark for Apply, so Apply may not be offered'],
  ] as const)('NM162: %s cannot be recorded after the file could not be put back: each save is tried, and the log names what is missing', async (_name, both, missing) => {
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      const saved = String(file).endsWith('instances.json') ? JSON.parse(String(data)).instances.b1 : {};
      if (saved.lastBuiltCommit === B || (both && saved.pendingApply)) throw new Error('EROFS');
      return write(file, data, ...rest);
    });
    try {
      expect((await update(notPutBack())).success).toBe(false);
    } finally {
      refused.mockRestore();
    }
    expect(stored().lastBuiltCommit).toBe(A);
    expect(stored().pendingApply).toBe(both ? undefined : true);
    expect(canApply(stored(), false)).toBe(!both);
    expect(logged()).toContain(`[Build] The deployed compose file has the version of this build, but this could not be recorded: ${missing}`);
  }, 40_000);

  it("the same for a bot from an image: the text says that the update failed while it was built, not that it did not start", async () => {
    await imageBot();
    const r = await update(notPutBack());
    expect(r).toMatchObject({ success: false, error: `The update failed while it was built, after the image was pulled. ${RUNS_BEFORE} ${AS_IT_SAYS()}` });
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', text: r.error });
    const runs = () => Object.values(fake.containers).find(c => c.service === 'bot' && c.state === 'running')?.image;
    expect(runs()).toBe('example/bot:1');
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(runs()).toBe('example/bot:2');
  }, 40_000);
});

describe('NM86 4. the check of the new version', () => {
  it('held ends it at once, with the reason, and the new version stays', async () => {
    await onlineBot();
    refuseBack();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    expect(stored().lane).toMatchObject({ op: 'update', step: 'start', from: A, to: B, expect: true });
    recordReport('b1', 'starting');
    recordReport('b1', 'held', 'it crashed 3 times in 5 minutes. Last error: boom.');
    const r = await update;
    const text = "The new version bbbbbbb was started but did not come online (it crashed 3 times in 5 minutes. Last error: boom). The bot's container runs. Push a fix, then press Update.";
    expect(r).toMatchObject({ success: false, error: text });
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', from: A, to: B, text });
    expect(stored().lane).toBeUndefined();
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
  }, 40_000);

  it.each([
    ['white space at its ends', ' it crashed 3 times. ', 'it crashed 3 times'],
    ['the name of an error in its middle', 'it crashed 3 times. TypeError: x is undefined', 'it crashed 3 times. TypeError: x is undefined'],
    ['several lines', 'it crashed 3 times.\n  Last error: boom\nsee the log', 'it crashed 3 times. Last error: boom see the log'],
  ])('a detail with %s stands in the sentence as one clean line', async (_name, detail, shown) => {
    await onlineBot();
    refuseBack();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    recordReport('b1', 'held', detail);
    expect((await update).error).toBe(`The new version bbbbbbb was started but did not come online (${shown}). The bot's container runs. Push a fix, then press Update.`);
  }, 40_000);

  it('a waiting report that still stands ends it with its detail', async () => {
    await onlineBot();
    CHECK.waitingMs = 60;
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    recordReport('b1', 'waiting', 'the database does not answer');
    expect((await update).error).toContain('did not come online (the database does not answer).');
    expect(stored().lastUpdate.result).toBe('not-online');
  }, 40_000);

  it('a waiting report that turns online does not, and the detail of the online report is in the text', async () => {
    await onlineBot();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    recordReport('b1', 'waiting', 'the database does not answer');
    await pause(5);
    recordReport('b1', 'online', 'Left out: poll');
    expect(await update).toMatchObject({ success: true });
    expect(stored().lastUpdate).toMatchObject({ result: 'updated', from: A, to: B });
    expect(stored().lastUpdate.text).toMatch(new RegExp(`^Updated to bbbbbbb on ${AT}\\. Left out: poll\\.$`));
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('silence ends it at the bound, and an online from before the start returned is not counted', async () => {
    await onlineBot();
    refuseBack();
    CHECK.boundMs = 80;
    fake.onUp = () => recordReport('b1', 'online');
    expect((await containerManager.pullAndRebuild('b1')).error).toMatch(/did not come online \(it did not report that it is online within .+\)\. The bot's container runs\. Push a fix/);
    expect(stored().lastUpdate.result).toBe('not-online');
  }, 40_000);

  it('the start fails before the swap: failed, and the text does not say that the new version was started', async () => {
    await onlineBot();
    fake.upFail = /./;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toMatch(/^The new version bbbbbbb was built, but its start failed \(.*compose up failed.*\)\. The bot still runs the version from before\. /s);
    expect(r.error!.endsWith(APPLY), r.error).toBe(true);
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', to: B });
    expect(stored().lane).toBeUndefined();
    expect(stored().pendingApply).toBe(true);
  }, 40_000);

  it('the bot went down during the build and the start fails: it is recorded as failed, not as running, and no build waits for Apply', async () => {
    await onlineBot();
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.upFail = /./;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.endsWith(`). The bot does not run. ${RESTART}`), r.error).toBe(true);
    expect(stored().status).toBe('error');
    expect(stored().pendingApply).toBeUndefined();
  }, 40_000);

  it('a start that throws ends the Update as failed, with the error', async () => {
    await runningBot(false);
    const log = containerManager.getBotLogCollector('b1');
    const add = log.addLog.bind(log);
    const closed = vi.spyOn(log, 'addLog').mockImplementation((message, type, key) => {
      if (message.startsWith('[Start] Applying the last build')) throw new Error('the log is closed');
      add(message, type, key);
    });
    try {
      expect(await containerManager.pullAndRebuild('b1')).toEqual({ success: false, error: `The new version bbbbbbb was built, but its start failed (the log is closed). ${RUNS_BEFORE} ${APPLY}` });
    } finally {
      closed.mockRestore();
    }
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', to: B });
  }, 40_000);

  it('docker does not answer the question before the start: failed, the bot runs on', async () => {
    await onlineBot();
    const old = app();
    let asks = 0;
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'ps' && stored().lane?.step === 'start' && ++asks === 1 ? { code: 1, out: '', err: 'no answer' } : undefined);
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toBe('The new version bbbbbbb was built, but its start failed (Docker could not confirm whether the bot is running; retry in a moment). The bot still runs the version from before. ' + APPLY);
    expect(stored().lastUpdate.result).toBe('failed');
    expect(app()).toBe(old);
  }, 40_000);

  it('docker answers neither at the end of the build nor at the start: failed, the bot runs on, and Apply is offered', async () => {
    await onlineBot();
    const old = app();
    let built = false;
    let asksOfStart = 0;
    fake.onBuild = () => { built = true; };
    fake.extra = (cmd, args) => {
      if (!built || cmd !== 'docker' || args[0] !== 'ps') return undefined;
      if (stored().lane?.step === 'start' && ++asksOfStart > 1) return undefined;
      return { code: 1, out: '', err: 'no answer' };
    };
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toContain(`${RUNS_BEFORE} ${APPLY}`);
    expect(stored().lastUpdate.result).toBe('failed');
    expect(app()).toBe(old);
    expect(canApply(stored(), false)).toBe(true);
    fake.extra = null;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
  }, 40_000);

  it('docker answers only once the build runs, and the start fails before the swap: the version from before still runs', async () => {
    await runningBot(false);
    const old = app();
    fake.silent = ['ps'];
    fake.onBuild = () => { fake.silent = []; };
    fake.upFail = /./;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.endsWith(`${RUNS_BEFORE} ${APPLY}`), r.error).toBe(true);
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', to: B });
    expect(app()).toBe(old);
  }, 40_000);

  it('the key the text names, pressed while the cause stands, leaves the bot running', async () => {
    const compose = (tag: string) => `services:\n  app:\n    build: .\n  other:\n    image: redis:${tag}\n`;
    repoFile('docker-compose.yml', compose('7'));
    await onlineBot();
    const old = app();
    repoFile('docker-compose.yml', compose('nosuch'));
    expect((await containerManager.pullAndRebuild('b1')).error).toContain(`${RUNS_BEFORE} ${APPLY}`);
    expect(canApply(stored(), false)).toBe(true);
    expect((await containerManager.startBot('b1')).success).toBe(false);
    expect(app()).toBe(old);
    expect(old.state).toBe('running');
  }, 40_000);

  it('the app is swapped and another service fails to start: not-online, and nothing says that a report was waited for', async () => {
    const compose = (tag: string) => `services:\n  app:\n    build: .\n  other:\n    image: redis:${tag}\n`;
    fake.images['redis:8'] = { id: 'sha256:redis8', digests: [] };
    repoFile('docker-compose.yml', compose('7'));
    await onlineBot();
    repoFile('docker-compose.yml', compose('8'));
    fake.upFail = / other$/;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toMatch(/^The new version bbbbbbb was built, but its start failed \(.*compose up failed.*\)\. The bot's container runs\. /s);
    expect(r.error!.endsWith(APPLY_SWAPPED), r.error).toBe(true);
    expect(canApply(stored(), false)).toBe(true);
    expect(stored().lastUpdate.result).toBe('not-online');
    expect(stored().lane).toBeUndefined();
    const swapped = app();
    expect((await containerManager.startBot('b1')).success).toBe(false);
    expect(app()).not.toBe(swapped);
    expect(containerManager.getBotLogCollector('b1').getLogs().map(e => e.message)).toContain("[Start] Applying the last build to the running project; the containers of the services the manager built are recreated, and any other container of the app whose definition changed");
  }, 40_000);

  it.each([
    ['restarting', 6, DOCKER_RESTARTING],
    ['running', 1, "The bot's container ran when the update ended; docker had restarted it once since its start."],
    ['running', 3, "The bot's container ran when the update ended; docker had restarted it 3 times since its start."],
  ] as const)('the start fails and docker shows the new version %s with %i restarts: the text says what docker showed, which stays true whether the container then crashes again or stays up', async (shown, restarts, sentence) => {
    await onlineBot();
    h.onVerify = () => {
      Object.assign(app(), { state: shown, restarts });
      return ['b1-app-1: restarting (Restarting (1) 2 seconds ago)'];
    };
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toMatch(/^The new version bbbbbbb was built, but its start failed \(.*restarting.*\)\. /s);
    expect(r.error!.endsWith(`${sentence} ${RETRY_UPDATE}`), r.error).toBe(true);
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', text: r.error });
    expect(stored().ownerMessage.text).toContain(r.error);
    app().state = 'restarting';
    await containerManager.syncContainerStates();
    expect(canApply(stored(), false)).toBe(false);
    h.onVerify = null;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
  }, 40_000);

  it.each([
    ['restarting', "The bot's container still had the version from before; it had stopped, and docker was restarting it when the update ended."],
    ['running', "The bot's container still had the version from before and ran when the update ended; docker had restarted it 4 times since its start."],
  ] as const)('the start fails before the swap and docker shows the version from before %s after earlier restarts: failed, and the text says what docker showed', async (shown, sentence) => {
    await onlineBot();
    Object.assign(app(), { state: shown, restarts: 4 });
    await containerManager.syncContainerStates();
    fake.upFail = /./;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.endsWith(`${sentence} ${RETRY_UPDATE}`), r.error).toBe(true);
    expect(stored().lastUpdate.result).toBe('failed');
  }, 40_000);

  it('a bot from a pulled image is swapped and the start then fails: the text does not say that the version from before runs', async () => {
    const compose = (tag: string) => `services:\n  app:\n    image: redis:${tag}\n`;
    fake.images['redis:8'] = { id: 'sha256:redis8', digests: [] };
    repoFile('docker-compose.yml', compose('7'));
    await runningBot(false);
    repoFile('docker-compose.yml', compose('8'));
    h.onVerify = () => ['b1-other-1: restarting (Restarting (1))'];
    const r = await containerManager.pullAndRebuild('b1');
    expect(app()).toMatchObject({ image: 'redis:8', state: 'running' });
    expect(r.error).toContain("b1-other-1: restarting (Restarting (1))). The bot's container runs. ");
    expect(r.error).not.toContain('from before');
    expect(stored().lastUpdate.result).toBe('not-online');
  }, 40_000);

  it.each([false, true])('the container goes down after a good start: not-online (the version before had said online: %s)', async (online) => {
    await runningBot(false);
    if (online) recordReport('b1', 'online');
    h.onVerify = () => { if (!online) delete fake.containers['b1-app-1']; };
    const update = containerManager.pullAndRebuild('b1');
    if (online) {
      await checking();
      delete fake.containers['b1-app-1'];
      recordReport('b1', 'online');
    }
    const text = 'The new version bbbbbbb was started, but its container did not stay up. The bot does not run. Push a fix, then press Update.';
    expect(await update).toMatchObject({ success: false, error: text });
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', text });
    expect(stored().lane).toMatchObject({ ended: true, wasRunning: true });
  }, 40_000);

  it('docker does not answer at the end of the build: the start still applies it', async () => {
    await runningBot(false);
    const old = app().image;
    fake.onBuild = () => { fake.silent = ['ps']; };
    const write = atomicFile.writeFileAtomic;
    const seen = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"step":\s*"start"/.test(String(data))) {
        expect(JSON.parse(String(data)).instances.b1.pendingApply).toBe(true);
        fake.silent = [];
      }
      return write(file, data, ...rest);
    });
    try {
      expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    } finally {
      seen.mockRestore();
    }
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
    expect(app().image).not.toBe(old);
  }, 40_000);

  it('the outcome and the end of the lane are one write', async () => {
    await runningBot(false);
    const saved: any[] = [];
    const write = atomicFile.writeFileAtomic;
    const seen = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json')) saved.push(JSON.parse(String(data)).instances.b1);
      return write(file, data, ...rest);
    });
    try {
      await containerManager.pullAndRebuild('b1');
    } finally {
      seen.mockRestore();
    }
    const steps = saved.map(s => (s.lastUpdate ? 'outcome' : s.lane ? s.lane.step : 'none'));
    expect(steps.filter((s, i) => s !== steps[i - 1])).toEqual(['build', 'start', 'outcome']);
    expect(saved.filter(s => s.lastUpdate && s.lane)).toEqual([]);
  }, 40_000);

  it('the step before the start cannot be saved: nothing is started', async () => {
    await onlineBot();
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"step":\s*"start"/.test(String(data))) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    const from = fake.calls.length;
    try {
      const r = await containerManager.pullAndRebuild('b1');
      expect(r).toEqual({ success: false, error: `Built bbbbbbb, but it was not started: ENOSPC. ${RUNS_BEFORE} Restart applies the new version.` });
    } finally {
      refused.mockRestore();
    }
    expect(touched(from)).toEqual([]);
    expect(stored().lastUpdate).toMatchObject({ result: 'failed', to: B });
    expect(stored().lane).toBeUndefined();
    expect(stored().pendingApply).toBe(true);
  }, 40_000);

  it('the outcome cannot be saved: the answer says so, and the lane still stands', async () => {
    await runningBot(false);
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"lastUpdate"/.test(String(data))) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    try {
      expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true, warning: 'The manager could not record how the update ended: ENOSPC' });
    } finally {
      refused.mockRestore();
    }
    expect(stored().lastUpdate).toBeUndefined();
    expect(stored().lane).toMatchObject({ op: 'update', step: 'start', to: B });
    expect(stored().lane.ended).toBeUndefined();
    expect(logged()).toContain('[Warning] The manager could not record how the update ended: ENOSPC');
  }, 40_000);

  it('the bounds are 10 minutes and 60 seconds', async () => {
    vi.resetModules();
    const fresh = await import('../../src/docker/containerManager');
    expect(fresh.UPDATE_CHECK).toEqual({ boundMs: 600_000, waitingMs: 60_000 });
  }, 40_000);
});

describe("NM86 docker's one answer at the end of an Update", () => {
  type Shown = 'running' | 'count' | 'restarting' | 'unsaid' | 'ended' | 'gone' | 'silent';
  const asksRestarts = (args: string[]) => args.some(a => a.includes('.State.Restarting'));

  /** What docker shows of the app container from now on; `ended` and `gone` happen between the listing and the question. */
  function show(shown: Shown): void {
    if (shown === 'count') app().restarts = 3;
    if (shown === 'restarting') Object.assign(app(), { state: 'restarting', restarts: 3 });
    if (shown === 'silent') fake.silent = ['ps'];
    if (shown !== 'unsaid' && shown !== 'ended' && shown !== 'gone') return;
    let asked = false;
    fake.extra = (_cmd, args) => {
      if (!asksRestarts(args)) return undefined;
      if (shown === 'unsaid') return { code: 1, out: '', err: 'context deadline exceeded' };
      if (asked) return undefined;
      asked = true;
      if (shown === 'ended') app().state = 'exited';
      else delete fake.containers['b1-app-1'];
      return undefined;
    };
  }

  /** The key line of the terminal's bot screen for the bot as it is recorded; the outcome text above it names keys too. */
  async function offered(): Promise<string> {
    const session = new Session(fakeClient(script({
      reply: (method, p) => (method === 'GET' && p === '/api/bots' ? ok(listBody([bot({ ...stored(), activeOp: null })])) : refused(404, { success: false, error: 'Bot not found' })),
    })), Date.now);
    await session.refresh();
    const view = render(createElement(createApp(ink), { machine: 'box1', session, onHandOff: vi.fn(), now: Date.now }));
    await pause(30);
    view.stdin.write('\r');
    await pause(30);
    const frame = view.lastFrame() ?? '';
    view.unmount();
    const lines = frame.split('\n').map(l => l.replace(/^\| ?|\s*\|$/g, ''));
    const keys = lines.slice(lines.map(l => l.includes('R Restart')).lastIndexOf(true)).join(' ').replace(/\s+/g, ' ');
    expect(keys).toMatch(/^(A Apply )?S (Start|Stop) R Restart .*Q Quit/);
    return keys.slice(0, keys.indexOf('Q Quit') + 'Q Quit'.length);
  }

  const DOWN = 'The bot does not run.';
  const BEFORE: Record<Exclude<Shown, 'ended' | 'gone'>, string> = {
    running: RUNS_BEFORE,
    count: "The bot's container still had the version from before and ran when the update ended; docker had restarted it 3 times since its start.",
    restarting: "The bot's container still had the version from before; it had stopped, and docker was restarting it when the update ended.",
    unsaid: "The bot's container still had the version from before; docker listed it when the update ended, but did not say whether it was restarting it.",
    silent: UNKNOWN,
  };
  const AFTER: Record<Shown, string> = {
    running: "The bot's container runs.",
    count: "The bot's container ran when the update ended; docker had restarted it 3 times since its start.",
    restarting: DOCKER_RESTARTING,
    unsaid: "Docker listed the bot's container when the update ended, but did not say whether it was restarting it.",
    ended: DOWN, gone: DOWN, silent: UNKNOWN,
  };
  /** The states in which docker did not confirm that the bot runs. */
  const UNCONFIRMED: Shown[] = ['restarting', 'unsaid', 'ended', 'gone', 'silent'];

  function expectEnd(result: string, text: string, lane: boolean, told: boolean): void {
    expect(stored().lastUpdate).toMatchObject({ result, text });
    if (lane) expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
    else expect(stored().lane).toBeUndefined();
    if (told) expect(stored().ownerMessage.text).toContain(text);
    else expect(stored().ownerMessage).toBeUndefined();
  }

  it.each(['running', 'count', 'restarting', 'unsaid', 'silent'] as const)('the build fails beside the bot (%s)', async (shown) => {
    await onlineBot();
    fake.buildFail = () => { show(shown); return TS_LINE; };
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.startsWith(`The update to bbbbbbb failed while it was built; the deployed compose file was not changed. ${BEFORE[shown]} `), r.error).toBe(true);
    const unsure = UNCONFIRMED.includes(shown);
    expectEnd('failed', r.error!, unsure, unsure);
  }, 40_000);

  it.each(['ended', 'gone'] as const)('the build fails and the container is %s at the one read: the version in place is started', async (shown) => {
    await onlineBot();
    fake.buildFail = () => { show(shown); return TS_LINE; };
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toContain('The bot had stopped, so it was started again with aaaaaaa, the version in place. Docker build failed');
    expect(app().state).toBe('running');
    expectEnd('failed', r.error!, false, false);
  }, 40_000);

  it('the record of the bot is gone when the Update ends: the answer is the text of the end alone', async () => {
    await onlineBot();
    let failed = false;
    fake.buildFail = () => { failed = true; return TS_LINE; };
    fake.extra = (_cmd, args) => {
      if (failed && asksRestarts(args)) fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: {} }));
      return undefined;
    };
    expect(await containerManager.pullAndRebuild('b1')).toEqual({ success: false, error: `The update to bbbbbbb failed while it was built; the deployed compose file was not changed. ${RUNS_BEFORE} Docker build failed with exit code 1: ${TS_LINE}` });
    expect(stored()).toBeUndefined();
    expect(logged().filter(l => l.includes('could not record'))).toEqual([]);
  }, 40_000);

  it('the build fails, the bot was down and its image names no commit: the text says that the version in place was started', async () => {
    await onlineBot();
    delete fake.images[app().image].labels!['dbm.commit'];
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => TS_LINE;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.startsWith('The update to bbbbbbb failed while it was built; the deployed compose file was not changed. The bot had stopped, so it was started again with the version in place. Docker build failed'), r.error).toBe(true);
    expect(app().state).toBe('running');
  }, 40_000);

  it.each(['running', 'count', 'restarting', 'unsaid', 'silent', 'ended'] as const)('the build fails, the bot was down and is started again (%s after it)', async (shown) => {
    await onlineBot();
    fake.onBuild = () => { delete fake.containers['b1-app-1']; };
    fake.buildFail = () => TS_LINE;
    h.onVerify = () => show(shown);
    const r = await containerManager.pullAndRebuild('b1');
    const again = 'The bot had stopped, so it was started again with aaaaaaa, the version in place.';
    const says = shown === 'running' ? again : shown === 'silent' || shown === 'ended' ? AFTER[shown] : `${again} ${AFTER[shown]}`;
    expect(r.error!.startsWith(`The update to bbbbbbb failed while it was built; the deployed compose file was not changed. ${says} Docker build failed`), r.error).toBe(true);
    const unsure = UNCONFIRMED.includes(shown);
    expectEnd('failed', r.error!, unsure, unsure);
  }, 40_000);

  it.each(['running', 'count', 'restarting', 'unsaid', 'silent'] as const)('the source is not fetched (%s): the bot is only named when docker did not confirm that it runs', async (shown) => {
    await onlineBot();
    h.fetchError = 'no route';
    if (shown !== 'silent') show(shown);
    else fake.extra = (cmd, args) => (h.fetches > 0 && cmd === 'docker' && args[0] === 'ps' ? { code: 1, out: '', err: 'no answer' } : undefined);
    h.fetches = 0;
    const r = await containerManager.pullAndRebuild('b1');
    const unsure = UNCONFIRMED.includes(shown);
    expectEnd('failed', `The update did not start: the source could not be fetched (no route). Nothing was changed.${unsure ? ` ${BEFORE[shown]}` : ''}`, unsure, unsure);
    expect(r.error).toBe(stored().lastUpdate.text);
  }, 40_000);

  it.each(['running', 'count', 'restarting', 'unsaid', 'silent', 'ended'] as const)('the source is not fetched, the bot went down meanwhile and is started again (%s after it)', async (shown) => {
    await onlineBot();
    h.fetchError = 'no route';
    h.fetches = 0;
    fake.extra = () => {
      if (h.fetches === 0) return undefined;
      fake.extra = null;
      delete fake.containers['b1-app-1'];
      return undefined;
    };
    h.onVerify = () => show(shown);
    const r = await containerManager.pullAndRebuild('b1');
    const again = 'The bot had stopped, so it was started again with aaaaaaa, the version in place.';
    const says = shown === 'running' ? again : shown === 'silent' || shown === 'ended' ? AFTER[shown] : `${again} ${AFTER[shown]}`;
    const unsure = UNCONFIRMED.includes(shown);
    expectEnd('failed', `The update did not start: the source could not be fetched (no route). Nothing was changed. ${says}`, unsure, unsure);
    expect(r.error).toBe(stored().lastUpdate.text);
  }, 40_000);

  const KEYS: Record<Shown, [string, string]> = {
    running: ['A Apply', ''], count: ['U Update', RETRY_UPDATE], restarting: ['U Update', RETRY_UPDATE], unsaid: ['U Update', RETRY_UPDATE],
    ended: ['R Restart', RESTART], gone: ['R Restart', RESTART], silent: ['U Update', RETRY_UPDATE],
  };
  const starts = [['before the swap', 'running'], ['before the swap', 'count'], ['before the swap', 'restarting'], ['before the swap', 'unsaid'], ['before the swap', 'silent'], ['before the swap', 'ended'],
    ['after the swap', 'running'], ['after the swap', 'count'], ['after the swap', 'restarting'], ['after the swap', 'unsaid'], ['after the swap', 'silent'], ['after the swap', 'ended'], ['after the swap', 'gone']] as const;
  it.each(starts)('the start fails %s (%s): the sentence, the key and what follows', async (when, shown) => {
    await onlineBot();
    if (when === 'before the swap') {
      fake.upFail = /./;
      fake.onUp = () => { fake.onUp = null; show(shown); };
    } else h.onVerify = () => { show(shown); return ['b1-app-1: not running']; };
    const r = await containerManager.pullAndRebuild('b1');
    const down = shown === 'ended' || shown === 'gone';
    const swapped = when === 'after the swap';
    const says = swapped || down ? AFTER[shown] : BEFORE[shown as keyof typeof BEFORE];
    const [key, retry] = KEYS[shown];
    expect(r.error!.endsWith(`). ${says} ${retry || (swapped ? APPLY_SWAPPED : APPLY)}`), r.error).toBe(true);
    const unsure = UNCONFIRMED.includes(shown);
    const result = swapped || down || shown === 'silent' ? 'not-online' : 'failed';
    expectEnd(result, r.error!, unsure, unsure || result === 'not-online');
    expect(await offered()).toContain(key);
    if (key === 'A Apply') {
      expect(canApply(stored(), false)).toBe(true);
      return;
    }
    fake.silent = [];
    await containerManager.syncContainerStates();
    expect(await offered()).toContain(key);
  }, 40_000);

  it('a bot recorded as "error" runs, and docker answers only the one read after the failed start: the key the text names is offered at once', async () => {
    await onlineBot();
    patchRecord({ status: 'error' });
    let built = false;
    let upTried = false;
    fake.onBuild = () => { built = true; };
    fake.onUp = () => { upTried = true; };
    fake.upFail = /./;
    fake.extra = (cmd, args) => {
      if (!built || cmd !== 'docker' || args[0] !== 'ps') return undefined;
      // The failed start records its status after its last question; the one read comes after that.
      return upTried && stored().status !== 'starting' ? undefined : { code: 1, out: '', err: 'no answer' };
    };
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.endsWith(`${RUNS_BEFORE} ${APPLY}`), r.error).toBe(true);
    expectEnd('failed', r.error!, false, false);
    expect(await offered()).toContain('A Apply');
    expect(canApply(stored(), false)).toBe(true);
  }, 40_000);

  it.each([
    ['the mark of the build', (b: any) => b.pendingApply === true, '[Update] It could not be recorded that the built version is not applied, so Apply may not be offered: ENOSPC'],
    ['the status', (b: any) => b.status === 'running', '[Update] It could not be recorded that the bot runs, so Apply may not be offered: ENOSPC'],
  ] as const)('the same, and %s cannot be saved after the failed start: the log has the one line that says so', async (_name, refusedRecord, line) => {
    await onlineBot();
    patchRecord({ status: 'error' });
    let built = false;
    let upTried = false;
    fake.onBuild = () => { built = true; };
    fake.onUp = () => { upTried = true; };
    fake.upFail = /./;
    fake.extra = (cmd, args) => {
      if (!built || cmd !== 'docker' || args[0] !== 'ps') return undefined;
      return upTried && stored().status !== 'starting' ? undefined : { code: 1, out: '', err: 'no answer' };
    };
    const write = atomicFile.writeFileAtomic;
    const refusedWrite = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && refusedRecord(JSON.parse(String(data)).instances.b1)) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    try {
      const r = await containerManager.pullAndRebuild('b1');
      expect(r.error!.endsWith(`${RUNS_BEFORE} ${APPLY}`), r.error).toBe(true);
    } finally {
      refusedWrite.mockRestore();
    }
    expect(logged().filter(l => l.includes('It could not be recorded') || l === '')).toEqual([line]);
  }, 40_000);

  it('the start fails, the record says "running" already and nothing can be saved after that: the log does not say that the status could not be recorded', async () => {
    await onlineBot();
    let upTried = false;
    fake.upFail = /./;
    fake.onUp = () => { upTried = true; };
    const write = atomicFile.writeFileAtomic;
    const refusedWrite = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && upTried && stored().status === 'running') throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    try {
      const r = await containerManager.pullAndRebuild('b1');
      expect(r.error!.endsWith('The manager could not record how the update ended: ENOSPC'), r.error).toBe(true);
    } finally {
      refusedWrite.mockRestore();
    }
    expect(stored().status).toBe('running');
    expect(logged().filter(l => l.includes('It could not be recorded'))).toEqual([]);
  }, 40_000);

  it.each(['running', 'count', 'restarting', 'unsaid', 'silent', 'ended', 'gone'] as const)('the new version does not come online (%s)', async (shown) => {
    await onlineBot();
    refuseBack();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    show(shown);
    recordReport('b1', 'held', 'it crashed 3 times');
    const r = await update;
    expect(r.error).toBe(`The new version bbbbbbb was started but did not come online (it crashed 3 times). ${AFTER[shown]} Push a fix, then press Update.`);
    expectEnd('not-online', r.error!, UNCONFIRMED.includes(shown), true);
    expect(await offered()).toContain('U Update');
  }, 40_000);

  it.each(['restarting', 'ended', 'gone'] as const)('a good start, after which the container did not stay up (%s)', async (shown) => {
    await runningBot(false);
    h.onVerify = () => show(shown);
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error).toBe(`The new version bbbbbbb was started, but its container did not stay up. ${AFTER[shown]} Push a fix, then press Update.`);
    expectEnd('not-online', r.error!, true, true);
    expect(await offered()).toContain('U Update');
  }, 40_000);

  it.each(['running', 'count', 'unsaid', 'silent'] as const)('a good start of a version that is not waited for (%s): updated, and told unless docker showed it running without a restart', async (shown) => {
    await runningBot(false);
    h.onVerify = () => show(shown);
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    const told = shown !== 'running';
    expect(stored().lastUpdate.text).toMatch(new RegExp(`^Updated to bbbbbbb on ${AT}\\.${told ? ` ${AFTER[shown]}` : ''}$`));
    expectEnd('updated', stored().lastUpdate.text, UNCONFIRMED.includes(shown), told);
  }, 40_000);

  it('a good start that kept the container, which docker had restarted before the Update: nobody is told', async () => {
    const compose = 'services:\n  app:\n    image: redis:7\n';
    repoFile('docker-compose.yml', compose);
    await runningBot(false);
    show('count');
    const old = app();
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(app()).toBe(old);
    expect(stored().lastUpdate.text).toMatch(new RegExp(`^Updated to bbbbbbb on ${AT}\\.$`));
    expectEnd('updated', stored().lastUpdate.text, false, false);
  }, 40_000);

  it.each(['running', 'count', 'unsaid'] as const)('the new version said that it is online (%s): updated, no lane and no message', async (shown) => {
    await onlineBot();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    show(shown);
    recordReport('b1', 'online');
    expect(await update).toMatchObject({ success: true });
    expect(stored().lastUpdate.text).toMatch(new RegExp(`^Updated to bbbbbbb on ${AT}\\.$`));
    expectEnd('updated', stored().lastUpdate.text, false, false);
  }, 40_000);

  it('the new version said that it is online and docker is restarting it: its container did not stay up', async () => {
    await onlineBot();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    show('restarting');
    recordReport('b1', 'online');
    await update;
    expectEnd('not-online', `The new version bbbbbbb was started, but its container did not stay up. ${DOCKER_RESTARTING} Push a fix, then press Update.`, true, true);
  }, 40_000);

  it.each(['count', 'restarting', 'unsaid', 'silent', 'ended'] as const)('the step before the start cannot be saved (%s)', async (shown) => {
    await onlineBot();
    const write = atomicFile.writeFileAtomic;
    const refusedWrite = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (/"step":\s*"start"/.test(String(data))) { show(shown); throw new Error('ENOSPC'); }
      return write(file, data, ...rest);
    });
    try { await containerManager.pullAndRebuild('b1'); } finally { refusedWrite.mockRestore(); }
    const unsure = UNCONFIRMED.includes(shown);
    expectEnd('failed', `Built bbbbbbb, but it was not started: ENOSPC. ${shown === 'ended' ? DOWN : BEFORE[shown]} Restart applies the new version.`, unsure, unsure);
    expect(await offered()).toContain('R Restart');
  }, 40_000);

  it('a bot whose state is Off while docker restarts its container: built, no lane and no message', async () => {
    await runningBot(false);
    show('restarting');
    patchRecord({ maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null } });
    await containerManager.pullAndRebuild('b1');
    expectEnd('updated', `Built bbbbbbb. ${BEFORE.restarting} The new version starts with the next Start.`, false, false);
  }, 40_000);

  it.each(['ended', 'unsaid', 'restarting', 'silent'] as const)('the start fails and the container ends for good (%s at the one read): the next Update starts the bot', async (shown) => {
    await onlineBot();
    h.onVerify = () => { show(shown); return ['b1-app-1: not running']; };
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(false);
    app().state = 'exited';
    Object.assign(fake, { extra: null, silent: [] });
    h.onVerify = null;
    await containerManager.syncContainerStates();
    expect(stored().status).toBe('stopped');
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it.each(['count', 'restarting', 'unsaid', 'silent'] as const)('the start fails (%s at the one read), the container is seen running and then ends for good: the keys the text names, pressed in turn, start the bot', async (shown) => {
    await onlineBot();
    h.onVerify = () => { show(shown); return ['b1-app-1: not running']; };
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.endsWith(RETRY_UPDATE), r.error).toBe(true);
    Object.assign(fake, { extra: null, silent: [] });
    h.onVerify = null;
    app().state = 'running';
    await containerManager.syncContainerStates();
    app().state = 'exited';
    await containerManager.syncContainerStates();
    expect(stored().status).toBe('stopped');
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(stored().lastUpdate.text).toBe('Built bbbbbbb. The bot is stopped, as it was before. The new version starts with the next Start.');
    expect(app().state).toBe('exited');
    expect(await offered()).toContain('R Restart');
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
  }, 40_000);

  it.each(['before the swap', 'after the swap'])('the start fails %s and docker does not answer the listing: the key the text names, pressed while the cause stands, leaves the bot running', async (when) => {
    await onlineBot();
    if (when === 'before the swap') {
      fake.upFail = /./;
      fake.onUp = () => { fake.onUp = null; show('silent'); };
    } else h.onVerify = () => { h.onVerify = () => ['b1-app-1: not running']; show('silent'); return ['b1-app-1: not running']; };
    expect((await containerManager.pullAndRebuild('b1')).error).toContain(`${UNKNOWN} ${RETRY_UPDATE}`);
    fake.silent = [];
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(false);
    expect(app().state).toBe('running');
  }, 40_000);

  it.each(['a start that fails', 'a version that does not come online'])('docker is asked once for the ending of %s: one listing, one question about the listed container, nothing after them', async (how) => {
    await onlineBot();
    let atEnd = 0;
    const write = atomicFile.writeFileAtomic;
    const seen = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && JSON.parse(String(data)).instances.b1.lastUpdate) atEnd ||= fake.calls.length;
      if (/"step":\s*"back"/.test(String(data))) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    let from = 0;
    try {
      if (how === 'a start that fails') {
        h.onVerify = () => ['b1-app-1: not running'];
        await containerManager.pullAndRebuild('b1');
        // The last thing a failed start in place asks is which containers of the project run.
        from = fake.calls.slice(0, atEnd).lastIndexOf('ps -q --filter label=com.docker.compose.project=b1') + 1;
      } else {
        const update = containerManager.pullAndRebuild('b1');
        await checking();
        from = fake.calls.length;
        recordReport('b1', 'held', 'x');
        await update;
      }
    } finally {
      seen.mockRestore();
    }
    const asked = fake.calls.slice(from, atEnd);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatch(/^ps -q .*service=app$/);
    expect(asksRestarts([asked[1]])).toBe(true);
  }, 40_000);
});

describe('NM86 5. a version accepted when its start succeeded', () => {
  const cases: Array<[string, () => void, string | undefined]> = [
    ['a bot that never reported', () => {}, A],
    ['a bot whose last report said waiting', () => recordReport('b1', 'waiting', 'x'), A],
    ['a bot whose last report is older than 3 minutes', () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3 * 60_000 - 5000);
      recordReport('b1', 'online');
      now.mockRestore();
    }, A],
    ['a container with no commit label', () => { recordReport('b1', 'online'); fake.images[app().image].labels = {}; }, undefined],
    ['a commit the clone does not hold', () => { recordReport('b1', 'online'); h.held = []; }, undefined],
  ];
  it.each(cases)('%s', async (_name, prepare, from) => {
    await runningBot(false);
    prepare();
    let expected: unknown = 'not saved';
    fake.onUp = () => { expected = stored().lane?.expect; };
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(expected).toBe(false);
    expect(stored().lastUpdate).toMatchObject({ result: 'updated', to: B });
    expect(stored().lastUpdate.from).toBe(from);
    expect(stored().lastUpdate.text).toMatch(new RegExp(`^Updated to bbbbbbb on ${AT}\\.$`));
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a bot in Maintenance: the text says its normal start was not checked', async () => {
    await runningBot(false);
    patchRecord({ maintenance: { state: 'maintenance', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'not-managed', savedByBot: 'maintenance' } });
    recordReport('b1', 'waiting', 'in maintenance');
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(stored().lastUpdate.text).toMatch(/\. The bot is in Maintenance: the new version was started in maintenance, and its normal start was not checked\.$/);
  }, 40_000);
});

describe('NM86 6. an Update of a bot that is down', () => {
  const owed = (over = {}) => ({ op: 'update', id: 'old', wasRunning: true, ended: true, startedAt: '2026-12-22T00:00:00.000Z', ...over });

  it('a stopped bot is built and not started', async () => {
    await runningBot(false);
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(ups(from)).toEqual([]);
    expect(stored().lastUpdate).toMatchObject({ result: 'updated', to: B, text: 'Built bbbbbbb. The bot is stopped, as it was before. The new version starts with the next Start.' });
    expect(stored().lastUpdate.from).toBeUndefined();
    expect(stored().lane).toBeUndefined();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
  }, 40_000);

  it('a start owed by an earlier operation: the log says why the bot is started after the build', async () => {
    await runningBot(false);
    await containerManager.stopBot('b1');
    patchRecord({ lane: owed() });
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(logged()).toContain('[Update] An earlier operation left this bot without the start it was owed; it is started again after this build');
    expect(app().state).toBe('running');
  }, 40_000);

  it("the manager's own log has the lines of an Update with the bot's id", async () => {
    writeBot(false);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await containerManager.pullAndRebuild('b1');
      expect(log.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Update b1]'))).toEqual([
        '[Update b1] [Update] Updating B1...',
        '[Update b1] [Update] Built aaaaaaa. The bot is stopped, as it was before. The new version starts with the next Start.',
      ]);
    } finally {
      log.mockRestore();
    }
  }, 40_000);

  it('docker does not say whether it runs: the text says so', async () => {
    writeBot(false);
    fake.silent = ['ps'];
    h.head = B;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(stored().lastUpdate.text).toBe(`Built bbbbbbb. ${UNKNOWN} The new version starts with the next Start.`);
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('one whose state is Off, with a start owed: built, not started, the Off ending', async () => {
    await runningBot(false);
    await containerManager.stopBot('b1');
    patchRecord({ lane: owed(), maintenance: { state: 'off', message: '', orderedAt: '2026-12-22T00:00:00.000Z', settled: true, hook: 'none', login: 'not-managed', savedByBot: null } });
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(ups(from)).toEqual([]);
    expect(stored().lastUpdate.text).toBe('Built bbbbbbb. The bot is stopped, as it was before. The new version starts with the next Start.');
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it.each([['down', `The bot does not run. ${RESTART}`], ['silent', `${UNKNOWN} ${RETRY_UPDATE}`]])('a start that fails with the container %s: the lane stands, ended, and a good Update starts the bot', async (how, says) => {
    await onlineBot();
    fake.upFail = /./;
    fake.onUp = () => {
      if (how === 'down') delete fake.containers['b1-app-1'];
      else fake.silent = ['ps'];
    };
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.error!.endsWith(`). ${says}`), r.error).toBe(true);
    expect(stored().lane).toMatchObject({ op: 'update', step: 'start', wasRunning: true, ended: true, to: B });
    Object.assign(fake, { upFail: null, onUp: null, silent: [] });
    patchRecord({ status: 'error' });
    delete fake.containers['b1-app-1'];
    h.head = 'c'.repeat(40);
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a Stop in between, answered "Bot is not running", clears the lane, and the next Update does not start the bot', async () => {
    await runningBot(false);
    await containerManager.stopBot('b1');
    patchRecord({ lane: owed() });
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: false, error: 'Bot is not running' });
    expect(stored().lane).toBeUndefined();
    const from = fake.calls.length;
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(ups(from)).toEqual([]);
  }, 40_000);

  it('a Stop that docker does not answer keeps the lane', async () => {
    await runningBot(false);
    await containerManager.stopBot('b1');
    patchRecord({ lane: owed() });
    const dockerClient = await import('../../src/docker/dockerClient');
    const silent = vi.spyOn(dockerClient, 'listBotContainersAsync').mockResolvedValue(null);
    try {
      expect(await containerManager.stopBot('b1')).toMatchObject({ success: false, error: containerManager.STOP_UNSEEN });
    } finally {
      silent.mockRestore();
    }
    expect(stored().lane).toMatchObject({ ended: true });
  }, 40_000);

  it('a container docker runs under a record that says stopped counts as running', async () => {
    await onlineBot();
    patchRecord({ status: 'error' });
    const from = fake.calls.length;
    CHECK.boundMs = 50;
    await containerManager.pullAndRebuild('b1');
    expect(ups(from)).toHaveLength(1);
    expect(stored().lastUpdate).toMatchObject({ from: A, to: B });
  }, 40_000);
});

it('NM111: on CasaOS, a start whose app waits for a condition fails when the app ends right after it', async () => {
  h.mode = 'casaos';
  fake.health.cache = 'late';
  repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    depends_on:\n      cache:\n        condition: service_healthy\n  cache:\n    image: redis:7\n');
  await runningBot(false);
  for (const c of Object.values(fake.containers)) c.state = 'exited';
  h.onVerify = () => ['b1-app-1: exited (Exited (1) 1 second ago)'];
  expect(await containerManager.startBot('b1')).toMatchObject({
    success: false,
    error: "Error: Failed to deploy via docker compose: docker compose up exited 0 but containers aren't running: b1-app-1: exited (Exited (1) 1 second ago)",
  });
}, 40_000);

it('NM111: on CasaOS, a Restart whose app ends right after its start fails and names the container', async () => {
  h.mode = 'casaos';
  await runningBot(false);
  h.onVerify = () => ['b1-app-1: exited (Exited (1) 2 seconds ago)'];
  expect(await containerManager.restartBot('b1')).toMatchObject({
    success: false,
    error: expect.stringContaining("Failed to deploy via docker compose: docker compose up exited 0 but containers aren't running: b1-app-1: exited (Exited (1) 2 seconds ago)"),
  });
}, 40_000);

describe('NM86 Stop during an Update', () => {
  const BUSY = /Operation 'update' is already in progress/;
  it.each(['build', 'start', 'check'] as const)('during the %s: Stop is refused, and the Update ends as it would have', async (step) => {
    await onlineBot();
    let stop: Promise<unknown> | undefined;
    const press = () => { stop = containerManager.stopBot('b1').then(() => 'stopped', e => String(e)); };
    if (step === 'build') fake.onBuild = press;
    if (step === 'start') fake.onUp = () => { fake.onUp = null; press(); };
    const from = fake.calls.length;
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    if (step === 'check') press();
    expect(await stop).toMatch(BUSY);
    expect(stored().lane).toMatchObject({ op: 'update', step: 'start', wasRunning: true });
    recordReport('b1', 'online');
    expect(await update).toMatchObject({ success: true });
    expect(composeCalls(from, 'down')).toEqual([]);
    expect(app().state).toBe('running');
    expect(stored().lastUpdate.result).toBe('updated');
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
  }, 40_000);
});

describe('NM86 the lanes that stay', () => {
  it('a Restart whose stop failed while the bot runs on owes no start, so its lane goes', async () => {
    await runningBot(false);
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && args.includes('down') ? { code: 1, out: '', err: 'down failed' } : undefined);
    expect((await containerManager.restartBot('b1')).success).toBe(false);
    expect(app().state).toBe('running');
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('an Update after which docker did not answer: its lane goes once a state check finds the bot running, not before', async () => {
    await runningBot(false);
    h.onVerify = () => { fake.silent = ['ps']; };
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(stored().lastUpdate).toMatchObject({ result: 'updated', text: expect.stringContaining(UNKNOWN) });
    expect(stored().lane).toMatchObject({ ended: true });
    fake.silent = [];
    app().state = 'exited';
    await containerManager.syncContainerStates();
    expect(stored().lane).toMatchObject({ ended: true });
    app().state = 'running';
    const sent: any[] = [];
    containerManager.setContainerBroadcast((type, data) => { if (type === 'bot:updated') sent.push(data); });
    try { await containerManager.syncContainerStates(); } finally { containerManager.setContainerBroadcast(() => {}); }
    expect(stored().lane).toBeUndefined();
    expect(sent).toMatchObject([{ id: 'b1', lane: null }]);
  }, 40_000);

  it.each([false, true])('a Build carries the owed start in a lane of its own, and starts nothing (it fails: %s)', async (fails) => {
    await runningBot(false);
    await containerManager.stopBot('b1');
    patchRecord({ lane: { op: 'restart', id: 'old', wasRunning: true, ended: true, startedAt: '2026-12-22T00:00:00.000Z' } });
    let during: any;
    fake.onBuild = () => { during = stored().lane; };
    if (fails) fake.buildFail = () => TS_LINE;
    const from = fake.calls.length;
    expect((await containerManager.buildBot('b1')).success).toBe(!fails);
    expect(during).toMatchObject({ op: 'build', step: 'build', wasRunning: true, id: expect.any(String) });
    expect(during.id).not.toBe('old');
    expect(during.ended).toBeUndefined();
    expect(ups(from)).toEqual([]);
    expect(stored().lane).toEqual({ ...during, ended: true });
    expect(stored().lastUpdate).toBeUndefined();
    Object.assign(fake, { onBuild: null, buildFail: null });
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a Build that owes no start leaves no lane when it fails', async () => {
    await runningBot(false);
    fake.buildFail = () => TS_LINE;
    expect((await containerManager.buildBot('b1')).success).toBe(false);
    expect(stored().lane).toBeUndefined();
  }, 40_000);

  it('a Restart whose start failed leaves its lane, ended; a good one leaves none', async () => {
    await runningBot(false);
    fake.upFail = /./;
    expect((await containerManager.restartBot('b1')).success).toBe(false);
    expect(stored().lane).toMatchObject({ op: 'restart', wasRunning: true, ended: true, id: expect.any(String) });
    fake.upFail = null;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(stored().lane).toBeUndefined();
  }, 40_000);
});

describe('NM133 instances.json stops reading while an operation runs', () => {
  const registryFile = path.join(h.dir, 'instances.json');
  /** The refusal of a change to instances.json while it does not read; the name of the kept copy differs per run. */
  const UNREAD = String.raw`The instance registry \(instances\.json\) cannot be read, so nothing was saved: a save would erase every bot it lists\. Repair or replace instances\.json \(the damaged bytes are kept beside it as instances\.json\.corrupt-[\w-]+\)\.`;
  const UNLISTED = String.raw`The instance registry \(instances\.json\) cannot be read, so the bot list is unknown and every change is refused\. Repair or replace instances\.json \(the damaged bytes are kept beside it as instances\.json\.corrupt-[\w-]+\)`;
  const breakRegistry = () => fs.writeFileSync(registryFile, '{ not json');
  const asksRestarts = (args: string[]) => args.some(a => a.includes('.State.Restarting'));
  const listsProject = (args: string[]) => args[0] === 'ps' && args.includes('-q');

  /** instances.json is no JSON from the docker call on that `when` picks; answers how it read just before. */
  function breaksAt(when: (args: string[]) => boolean): { before: () => string } {
    let before = '';
    fake.extra = (cmd, args) => {
      if (before === '' && cmd === 'docker' && when(args)) {
        before = fs.readFileSync(registryFile, 'utf-8');
        breakRegistry();
      }
      return undefined;
    };
    return { before: () => before };
  }

  it('before a good Update ends: the answer and the log say once that its end could not be recorded, and its lane still stands', async () => {
    await runningBot(false);
    const broken = breaksAt(asksRestarts);
    const r = await containerManager.pullAndRebuild('b1');
    expect(r).toEqual({ success: true, warning: expect.stringMatching(new RegExp(`^The manager could not record how the update ended: ${UNREAD}$`)) });
    expect(logged().filter(l => l.includes('could not record'))).toEqual([`[Warning] ${r.warning}`]);
    expect(app()).toMatchObject({ state: 'running' });
    fs.writeFileSync(registryFile, broken.before());
    expect(stored().lane).toMatchObject({ op: 'update', step: 'start', to: B });
    expect(stored().lastUpdate).toBeUndefined();
  }, 40_000);

  it('before a failed Update ends: its error says both, each once', async () => {
    await onlineBot();
    let failed = false;
    fake.buildFail = () => { failed = true; return TS_LINE; };
    breaksAt(args => failed && asksRestarts(args));
    const r = await containerManager.pullAndRebuild('b1');
    const text = `The update to bbbbbbb failed while it was built; the deployed compose file was not changed. ${RUNS_BEFORE} Docker build failed with exit code 1: ${TS_LINE}`;
    expect(r.success).toBe(false);
    expect(r.error!.startsWith(`${text} The manager could not record how the update ended: `), r.error).toBe(true);
    expect(r.error!.slice(text.length + 1)).toMatch(new RegExp(`^The manager could not record how the update ended: ${UNREAD}$`));
    expect(logged().filter(l => l.includes('could not record how') && l.startsWith('[Warning]'))).toHaveLength(1);
  }, 40_000);

  it('before the lane of an Update is written: the Update does not start and nothing is built', async () => {
    await runningBot(false);
    breaksAt(args => args.some(a => a.includes('"dbm.commit"')));
    const from = fake.calls.length;
    const admitted = vi.fn();
    const r = await containerManager.pullAndRebuild('b1', { onAdmitted: admitted });
    expect(r).toEqual({ success: false, error: expect.stringMatching(new RegExp(`^The update did not start: the manager could not record it before changing anything \\(${UNREAD}\\)$`)) });
    expect(admitted).not.toHaveBeenCalled();
    expect(fake.calls.slice(from).filter(c => c.startsWith('build '))).toEqual([]);
  }, 40_000);

  it('while an Update waits for the report of the new version: a good end is told as good, with what was not recorded', async () => {
    await onlineBot();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    breakRegistry();
    recordReport('b1', 'online');
    expect(await update).toEqual({ success: true, warning: expect.stringMatching(new RegExp(`^The manager could not record how the update ended: ${UNREAD}$`)) });
    expect(logged()).toContainEqual(expect.stringMatching(new RegExp(`^\\[Update\\] Updated to bbbbbbb on ${AT}\\.$`)));
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
  }, 40_000);

  it('while an Update waits, and the new version gives up: the error says that and what was not recorded', async () => {
    await onlineBot();
    const update = containerManager.pullAndRebuild('b1');
    await checking();
    breakRegistry();
    recordReport('b1', 'held', 'it crashed 3 times');
    const r = await update;
    expect(r.success).toBe(false);
    expect(r.error).toMatch(new RegExp(`^The new version bbbbbbb was started but did not come online \\(it crashed 3 times\\)\\. The bot's container runs\\. Push a fix, then press Update\\. The manager could not record how the update ended: ${UNREAD}$`));
  }, 40_000);

  it.each(['docker', 'casaos'] as const)('while an Update builds (%s mode): the error says how the Update ended and that it was not recorded, with the reason once', async (mode) => {
    h.mode = mode;
    await onlineBot();
    const old = app();
    fake.onBuild = breakRegistry;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    // CasaOS keeps the bot's folders under the data root on Linux, so its storage is checked against the bots of the list.
    const storage = mode === 'casaos' && process.platform !== 'win32';
    expect(r.error).toMatch(new RegExp(storage
      ? `^The update to bbbbbbb failed while it was built; the deployed compose file was not changed\\. ${RUNS_BEFORE} Storage shared with another bot: the storage of the compose about to be written could not be checked against other bots \\(${UNLISTED}\\)\\. The manager could not record how the update ended\\.$`
      : `^Built bbbbbbb, but it was not started: ${UNREAD} ${RUNS_BEFORE} .* The manager could not record how the update ended\\.$`));
    expect(r.error!.split('cannot be read')).toHaveLength(2);
    expect(app()).toBe(old);
  }, 40_000);

  it('the unreadable registry is told once, whichever sentence told it', () => {
    breakRegistry();
    const said = `Its storage could not be checked (${containerManager.unlistedReason()})`;
    const lost = containerManager.unsavedBy('The end could not be recorded', new Error('The instance registry (instances.json) cannot be read, so nothing was saved.'));
    expect(containerManager.joinTexts(said, lost)).toBe(`${said}; The end could not be recorded`);
    expect(containerManager.joinTexts('The disk is full', lost)).toBe(`The disk is full; ${lost.text}`);
  });

  it('at the one moment the built commit of an Update is saved, and again from its up on: the answer names all that was not saved, with the reason once', async () => {
    await runningBot(false);
    let good = '';
    let reads = 0;
    const head = vi.spyOn(sourceManager, 'readSourceHead').mockImplementation(async () => {
      if (++reads === 2) {
        good = fs.readFileSync(registryFile, 'utf-8');
        breakRegistry();
      }
      return h.head;
    });
    // The file reads again once its damaged bytes are kept, until the up.
    const keep = atomicFile.preserveCorruptCopy;
    const kept = vi.spyOn(atomicFile, 'preserveCorruptCopy').mockImplementation((file) => {
      const copy = keep(file);
      if (good) fs.writeFileSync(registryFile, good);
      return copy;
    });
    fake.onUp = () => { good = ''; breakRegistry(); };
    let r: Awaited<ReturnType<typeof containerManager.pullAndRebuild>>;
    try {
      r = await containerManager.pullAndRebuild('b1');
    } finally {
      head.mockRestore();
      kept.mockRestore();
    }
    expect(r).toEqual({ success: true, warning: expect.stringMatching(new RegExp(`^The bot is running, but its status could not be recorded: ${UNREAD}; can't confirm that every saved change is in use; It could not be recorded whether a change still waits, so Apply may be offered or missing wrongly; The build completed, but its outcome could not be recorded: the built commit; The manager could not record how the update ended$`)) });
  }, 40_000);

  it.each([
    ['a mark that a lane stopped the bot', { laneStoppedAt: '2026-12-22T00:00:00.000Z' }, 1],
    ['no such mark', {}, 0],
  ] as const)('during the up of a Start with %s: the console tells of the mark only when there is one', async (_name, record, lines) => {
    await runningBot(false);
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    patchRecord(record);
    fake.onUp = breakRegistry;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await containerManager.startBot('b1')).success).toBe(true);
      expect(error.mock.calls.filter(c => String(c[0]).includes('the mark that a lane stopped the bot could not be removed'))).toHaveLength(lines);
    } finally {
      error.mockRestore();
    }
  }, 40_000);

  it('while a Stop takes the containers down: the answer says that the status could not be recorded, and names no lane', async () => {
    await runningBot(false);
    breaksAt(listsProject);
    const r = await containerManager.stopBot('b1');
    expect(r).toEqual({ success: true, warning: expect.stringMatching(new RegExp(`^The containers were stopped, but the status could not be recorded: ${UNREAD}$`)) });
    expect(app()).toBeUndefined();
  }, 40_000);

  it('while a Stop takes down a bot with an earlier lane: the answer says that the lane could not be cleared either', async () => {
    await runningBot(false);
    patchRecord({ lane: { op: 'restart', id: 'old', wasRunning: true, startedAt: '2026-12-22T00:00:00.000Z', ended: true } });
    breaksAt(listsProject);
    const r = await containerManager.stopBot('b1');
    expect(r).toEqual({ success: true, warning: expect.stringMatching(new RegExp(`^The containers were stopped, but the status could not be recorded: ${UNREAD}; the record of the earlier lane could not be cleared$`)) });
  }, 40_000);

  it.each([
    ['docker', false], ['docker', true], ['casaos', false], ['casaos', true],
  ] as const)('between the stop and the start of a Restart (%s mode, database: %s): the bot is started, and the answer says what was not recorded', async (mode, database) => {
    h.mode = mode;
    await runningBot(database);
    const old = app().created;
    const broken = breaksAt(args => !app() && args[0] === 'image' && args[1] === 'inspect');
    const r = await containerManager.restartBot('b1');
    expect(broken.before()).not.toBe('');
    expect(app()).toMatchObject({ state: 'running' });
    expect(app().created).toBeGreaterThan(old);
    expect(r.success, r.error).toBe(true);
    expect(r.warning).toMatch(new RegExp(`^The bot is running, but its status could not be recorded: ${UNREAD}; .*; the end of the restart could not be recorded$`));
    expect(r.warning).not.toContain('earlier lane');
  }, 40_000);

  it('during an Apply whose up fails: the answer is the failure of the up, and the bot runs on', async () => {
    await runningBot(false);
    patchRecord({ pendingApply: true });
    const old = app();
    fake.onUp = breakRegistry;
    fake.upFail = /./;
    expect(await containerManager.startBot('b1')).toEqual({ success: false, error: expect.stringMatching(/compose up failed$/) });
    expect(app()).toBe(old);
  }, 40_000);

  it('during the up of a Start: the records of the database container are not saved, the log says so, and the bot is started', async () => {
    await runningBot();
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    const { image: _image, definitionVersion: _version, ...fleetDb } = stored().fleetDb;
    patchRecord({ fleetDb });
    fs.writeFileSync(botCompose(), fs.readFileSync(botCompose(), 'utf-8').replace(D_REF, 'postgres:16-alpine'));
    const broken = breaksAt(args => args[0] === 'ps' && stored().status === 'starting');
    const r = await containerManager.startBot('b1');
    expect(broken.before()).not.toBe('');
    expect(app()).toMatchObject({ state: 'running' });
    expect(r.success, r.error).toBe(true);
    const line = expect.stringMatching(new RegExp(`^\\[Database\\] The record of the database container ${DB} could not be updated: ${UNREAD}$`));
    expect(logged().filter(l => l.includes('The record of the database container'))).toEqual([line, line]);
  }, 40_000);

  it('after a Restart cleared its lane: the Restart is good, and nothing is told about the lane', async () => {
    await runningBot(false);
    const broken = breaksAt(args => args[0] === 'images');
    expect(await containerManager.restartBot('b1')).toEqual({ success: true });
    expect(JSON.parse(broken.before()).instances.b1.lane).toBeUndefined();
  }, 40_000);

  it('at the end of an Apply that recreated nothing: the console says that the web UI readiness was not put back', async () => {
    repoFile('docker-compose.yml', 'services:\n  app:\n    image: redis:7\n');
    await runningBot(false);
    patchRecord({ pendingApply: true, webUiReady: true });
    let imagesListed = false;
    breaksAt(args => { imagesListed ||= args[0] === 'images'; return imagesListed && listsProject(args); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let lines: string[];
    try {
      expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
      lines = error.mock.calls.map(c => String(c[0]));
    } finally {
      error.mockRestore();
    }
    expect(lines.filter(l => l.includes('web UI readiness'))).toEqual([expect.stringMatching(new RegExp(`^\\[ContainerManager\\] b1: web UI readiness could not be restored: ${UNREAD}$`))]);
  }, 40_000);

  it('at the end of an Apply that recreated nothing, for a bot the file no longer lists: the console says nothing of the web UI readiness', async () => {
    repoFile('docker-compose.yml', 'services:\n  app:\n    image: redis:7\n');
    await runningBot(false);
    patchRecord({ pendingApply: true, webUiReady: true });
    let imagesListed = false;
    let emptied = false;
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker') return undefined;
      imagesListed ||= args[0] === 'images';
      if (imagesListed && !emptied && listsProject(args)) {
        emptied = true;
        fs.writeFileSync(registryFile, JSON.stringify({ instances: {} }));
      }
      return undefined;
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let lines: string[];
    try {
      expect(await containerManager.startBot('b1')).toEqual({ success: true });
      lines = error.mock.calls.map(c => String(c[0]));
    } finally {
      error.mockRestore();
    }
    expect(emptied).toBe(true);
    expect(lines.filter(l => l.includes('web UI readiness'))).toEqual([]);
  }, 40_000);

  it('a failed Restart whose lane cannot be ended names that in its error, once', async () => {
    await runningBot(false);
    fake.upFail = /./;
    const write = atomicFile.writeFileAtomic;
    const refusedWrite = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && JSON.parse(String(data)).instances.b1.lane?.ended) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    let r: Awaited<ReturnType<typeof containerManager.restartBot>>;
    try {
      r = await containerManager.restartBot('b1');
    } finally {
      refusedWrite.mockRestore();
    }
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Error: .*compose up failed.*; the end of the restart could not be recorded: ENOSPC$/s);
    expect(r.error!.split('could not be recorded')).toHaveLength(2);
    expect(r.warning).toBeUndefined();
    expect(stored().lane.ended).toBeUndefined();
  }, 40_000);

  it('a failed Restart whose lane is ended has the reason of the failure alone', async () => {
    await runningBot(false);
    fake.upFail = /./;
    expect((await containerManager.restartBot('b1')).error).toMatch(/compose up failed$/);
  }, 40_000);
});

describe('NM173 a Stop of a bot with an earlier lane', () => {
  it('the record of an unfinished Delete stands, and a Start is still refused', async () => {
    await runningBot(false);
    const lane = { op: 'delete', id: 'd1', wasRunning: true, keepData: true, startedAt: '2026-12-22T00:00:00.000Z' };
    patchRecord({ lane });
    expect(await containerManager.stopBot('b1')).toEqual({ success: true });
    expect(stored().lane).toEqual(lane);
    expect((await containerManager.startBot('b1')).error).toMatch(/Start is refused until Delete is run again$/);
    expect(app()).toBeUndefined();
  }, 40_000);

  it('a lane that cannot be cleared: the console names the bot and the reason', async () => {
    await runningBot(false);
    patchRecord({ lane: { op: 'restart', id: 'old', wasRunning: true, startedAt: '2026-12-22T00:00:00.000Z', ended: true } });
    const write = atomicFile.writeFileAtomic;
    const refusedWrite = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && !JSON.parse(String(data)).instances.b1.lane) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let lines: string[];
    try {
      expect(await containerManager.stopBot('b1')).toEqual({ success: true, warning: 'the record of the earlier lane could not be cleared: ENOSPC' });
      lines = error.mock.calls.map(c => String(c[0]));
    } finally {
      refusedWrite.mockRestore();
      error.mockRestore();
    }
    expect(lines.filter(l => l.startsWith('[ContainerManager] b1:'))).toEqual(['[ContainerManager] b1: the record of the earlier lane could not be cleared: ENOSPC']);
  }, 40_000);
});

describe('NM173 the container ids in the record after an operation that failed', () => {
  it('a Start whose up is refused, with the app down: the ids from before stay', async () => {
    await runningBot(false);
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    patchRecord({ containerIds: ['kept-id'] });
    fake.upFail = /./;
    expect((await containerManager.startBot('b1')).error).toMatch(/compose up failed$/);
    expect(stored()).toMatchObject({ status: 'error', containerIds: ['kept-id'] });
  }, 40_000);

  it('a Build beside the running bot: the ids are those of the running containers', async () => {
    await runningBot(false);
    patchRecord({ containerIds: ['stale-id'] });
    fake.buildFail = () => TS_LINE;
    expect((await containerManager.buildBot('b1')).success).toBe(false);
    expect(stored()).toMatchObject({ status: 'running', containerIds: ['b1-app-1-id'] });
  }, 40_000);

  it('an Apply refused before its up: the ids are those of the running containers', async () => {
    await runningBot(false);
    patchRecord({ sourceType: 'docker-image', pendingApply: true, containerIds: ['stale-id'] });
    expect(await containerManager.startBot('b1')).toEqual({ success: false, error: 'imageRef is required for docker-image source type' });
    expect(stored()).toMatchObject({ status: 'running', containerIds: ['b1-app-1-id'] });
  }, 40_000);

  it('a Stop that left the app running: the ids are those of the running containers', async () => {
    await runningBot(false);
    patchRecord({ containerIds: ['stale-id'] });
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && args.includes('down') ? { code: 0, out: '', err: '' } : undefined);
    expect(await containerManager.stopBot('b1')).toEqual({ success: false, error: 'The stop failed: 1 container of the project still run' });
    expect(stored()).toMatchObject({ status: 'running', containerIds: ['b1-app-1-id'] });
  }, 40_000);
});
