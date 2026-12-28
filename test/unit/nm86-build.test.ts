import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM86: a build makes its images under names of its own and writes the compose last, so a build that fails leaves the
// bot, its compose files and its records as they were. docker is nm72-fake.ts with its image store on.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm86-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, keepFile: null as string | null, closedFile: null as string | null, url: 'https://reader:s3cret-token@github.com/x/fully-modular-discord-bot' };
});

// The one file named by h.keepFile cannot be removed, and the one named by h.closedFile cannot be looked at.
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const rmSync: typeof real.rmSync = (p, options) => {
    if (h.keepFile !== null && p === h.keepFile) throw new Error('EBUSY');
    real.rmSync(p, options);
  };
  const lstatSync = ((p: any, options: any) => {
    if (h.closedFile !== null && p === h.closedFile) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return real.lstatSync(p, options);
  }) as typeof real.lstatSync;
  return { ...real, rmSync, lstatSync, default: { ...real, rmSync, lstatSync } };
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
    if (h.fetchError) throw new Error(h.fetchError);
    return { hasUpdates: false, behindBy: 0 };
  };
  return {
    ...real,
    getSource: (id: string) => ({ id, url: h.url, branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';
import * as configFileManager from '../../src/config/configFileManager';
import * as atomicFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import * as envManager from '../../src/env/manager';
import * as sourceManager from '../../src/source/sourceManager';
import * as pcs from '../../src/templates/pcsProcessing';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { createSourceRoutes } from '../../src/webui/routes/sources';
import { FLEET_DB } from './migrate-fake';
import { answer, composeCalls, fake } from './nm72-fake';
import { DB } from './nm72-bot';
import { buildBench, refuseComposeWrites, STAMP, tagOf } from './nm86-bot';

const { stored, services, botCompose, deployedCompose, mountsFile, configHostFile, repoFile, reset, writeBot, runningBot, state, touched, builtImages } = buildBench(h);

const TS_LINE = "src/index.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.";
const failure = (line: string) => [
  '#9 [4/5] RUN npx tsc', `#9 4.211 ${line}`, '#9 ERROR: process "/bin/sh -c npx tsc" did not complete successfully: exit code: 2',
  '------', ' > [4/5] RUN npx tsc:', `4.211 ${line}`, '------', 'Dockerfile:9', '--------------------', '   7 |     COPY --chown=node:node package.json package-lock.json tsconfig.json ./', '   8 |     RUN npm ci --no-audit --no-fund --prefer-offline && npm cache clean --force', '   9 | >>> RUN npx tsc',
  '  10 |     CMD ["node", "--enable-source-maps", "--max-old-space-size=512", "dist/index.js"]', '--------------------', 'ERROR: failed to solve: process "/bin/sh -c npx tsc" did not complete successfully: exit code: 2',
].join('\n');
const compose = (extra = '') => `services:\n  app:\n    image: ghcr.io/x/app:1\n    build: .\n${extra}x-casaos:\n  main: app\n  build: app\n`;
const builds = (from: number) => fake.calls.slice(from).filter(c => c.startsWith('build '));
const logged = () => containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);

beforeEach(() => { h.keepFile = null; h.closedFile = null; reset(); });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each(['docker', 'casaos'] as const)('NM86 a build that fails changes nothing (%s mode)', (mode) => {
  const start = async () => {
    h.mode = mode;
    repoFile('docker-compose.yml', compose());
    await runningBot();
    repoFile('docker-compose.yml', compose('    environment:\n      NEW_VERSION: "1"\n'));
  };

  it.each(['Update', 'Build'] as const)('%s: the bot runs on, both compose files, the records and the old image stay, and the error holds the compiler line', async (op) => {
    await start();
    const before = state();
    const image = services().app.image;
    fake.buildFail = () => failure(TS_LINE);
    const from = fake.calls.length;
    const r = op === 'Update' ? await containerManager.pullAndRebuild('b1') : await containerManager.buildBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain(TS_LINE);
    expect(touched(from)).toEqual([]);
    expect(fake.calls.slice(from).filter(c => c.startsWith('rmi '))).toEqual([]);
    expect(state()).toEqual(before);
    expect(before).toMatchObject({ commit: 'a'.repeat(40), status: 'running' });
    fake.buildFail = null;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(builds(from)).toHaveLength(1);
    expect(services().app).toMatchObject({ image });
    expect(services().app.environment?.NEW_VERSION).toBeUndefined();
    expect(Object.values(fake.containers).find(c => c.service === 'app')).toMatchObject({ image, state: 'running' });
  }, 40_000);

  it('a value saved while the failing build runs is still pending, and the next start applies it', async () => {
    await start();
    let marked: Promise<void> | undefined;
    fake.onBuild = () => {
      marked = containerManager.updateBot('b1', { envVars: { SAVED_DURING: 'yes' } }).then(() => containerManager.markPendingApplyIfRunning('b1'));
    };
    fake.buildFail = () => failure(TS_LINE);
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(false);
    await marked;
    expect(stored().pendingApply).toBe(true);
    expect(services().app.environment.SAVED_DURING).toBeUndefined();
    Object.assign(fake, { onBuild: null, buildFail: null });
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(services().app.environment.SAVED_DURING).toBe('yes');
  }, 40_000);

  it('a config file that cannot be delivered: both compose files and the mounts record stay', async () => {
    h.mode = mode;
    writeBot();
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: '{}' }]);
    await runningBot();
    expect(configFileManager.getBuiltMounts('b1')).toEqual(['/app/first.json:default']);
    const before = state();
    const second = configHostFile('/app/second.json');
    fs.mkdirSync(path.dirname(second), { recursive: true });
    fs.writeFileSync(second, 'written by someone else');
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: '{}' }, { path: '/app/second.json', body: '{"a":1}' }]);
    const from = fake.calls.length;
    const r = await containerManager.buildBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('/app/second.json');
    expect(builds(from)).toHaveLength(1);
    expect(state()).toEqual(before);
    fs.rmSync(second);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(configFileManager.getBuiltMounts('b1')).toEqual(['/app/first.json:default', '/app/second.json:default']);
  }, 40_000);

  it('a failing image build delivers no config file', async () => {
    h.mode = mode;
    writeBot();
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: 'old' }]);
    await runningBot();
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: 'new' }]);
    fake.buildFail = () => failure(TS_LINE);
    expect((await containerManager.buildBot('b1')).success).toBe(false);
    expect(fs.readFileSync(configHostFile('/app/first.json'), 'utf-8')).toBe('old');
  }, 40_000);

  it('two built services, the second failing: both compose files name the old images, and a Restart runs them', async () => {
    h.mode = mode;
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n  worker:\n    build: .\n');
    await runningBot();
    const before = state();
    const old = { app: services().app.image, worker: services().worker.image };
    fake.buildFail = name => (name.startsWith('b1-b1-worker:') ? failure(TS_LINE) : null);
    const from = fake.calls.length;
    expect((await containerManager.pullAndRebuild('b1')).success).toBe(false);
    expect(builds(from)).toHaveLength(2);
    expect(state()).toEqual(before);
    expect(Object.keys(fake.images)).toEqual(expect.arrayContaining([old.app, old.worker]));
    fake.buildFail = null;
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    for (const [service, image] of Object.entries(old)) {
      expect(Object.values(fake.containers).find(c => c.service === service)).toMatchObject({ image, imageId: before.containers[`b1-${service}-1`].imageId, state: 'running' });
    }
    expect(builtImages().sort()).toEqual([old.app, old.worker].sort());
  }, 40_000);
});

describe('NM86 the deployed compose is the last step that can fail', () => {
  it('casaos: a status page that cannot be written leaves both compose files as they were', async () => {
    h.mode = 'casaos';
    await runningBot();
    const before = state();
    const page = path.join(h.dir, 'DATA', 'AppData', 'b1', 'status-page', 'index.html');
    fs.rmSync(page);
    fs.mkdirSync(page);
    expect((await containerManager.buildBot('b1')).success).toBe(false);
    expect(state()).toEqual(before);
  }, 40_000);

  it('a mounts record that cannot be written leaves no record of the earlier compose behind', async () => {
    writeBot();
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: '{}' }]);
    await runningBot();
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: '{}', readOnly: true }]);
    const refused = vi.spyOn(configFileManager, 'setBuiltMounts').mockImplementation(() => { throw new Error('ENOSPC'); });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    } finally {
      refused.mockRestore();
    }
    expect(fs.existsSync(mountsFile())).toBe(false);
  }, 40_000);

  it('the log says that the compose file was written', async () => {
    writeBot(false);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(logged()).toContain('[Done] Compose file written');
  }, 40_000);

  it('casaos: the log names the compose and the .env file that were written for the platform', async () => {
    h.mode = 'casaos';
    writeBot(false);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    const envFile = path.join(path.dirname(deployedCompose()), '.env');
    const count = fs.readFileSync(envFile, 'utf-8').trimEnd().split('\n').length;
    expect(logged()).toEqual(expect.arrayContaining([
      '[PCS] Saving CasaOS metadata...',
      `[PCS] Saved CasaOS metadata compose to ${deployedCompose()}`,
      `[PCS] Wrote ${count} env var(s) to ${envFile}`,
    ]));
  }, 40_000);
});

describe.each(['git', 'docker-image'] as const)('NM140 casaos: a build that fails while it writes its two compose files (%s bot)', (sourceType) => {
  const service = sourceType === 'git' ? 'app' : 'bot';
  const imageNow = () => Object.values(fake.containers).find(c => c.service === service && c.state === 'running')?.image;
  const bot = () => {
    h.mode = 'casaos';
    for (const tag of ['1', '2']) fake.images[`example/bot:${tag}`] = { id: `sha256:example${tag}`, digests: [] };
    writeBot(false, sourceType === 'git' ? {} : { sourceType, sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
  };
  /** The bot runs its first version, and the next build makes another one. */
  const running = async () => {
    bot();
    await runningBot(false);
    if (sourceType === 'git') return;
    const file = path.join(h.dir, 'instances.json');
    const reg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    reg.instances.b1.imageRef = 'example/bot:2';
    fs.writeFileSync(file, JSON.stringify(reg));
  };
  /** What docker did since `from` to make the bot's image: a build, or the pull of an image bot. */
  const built = (from: number) => (sourceType === 'git' ? builds(from) : fake.calls.slice(from).filter(c => c.startsWith('pull ')));
  const leftTemps = () => [botCompose(), deployedCompose()].filter(p => fs.existsSync(`${p}.tmp`));
  const buildRefused = async (refusal: Parameters<typeof refuseComposeWrites>[0]) => {
    const lift = refuseComposeWrites(refusal);
    try {
      return await containerManager.buildBot('b1');
    } finally {
      lift();
    }
  };
  /** The disk has room for this many more compose files. */
  const room = (files: number) => () => files-- <= 0;

  it("the platform's save fails on a first build: neither file is there, and a Start builds first and names the reason", async () => {
    bot();
    expect(await buildRefused({ noSpace: f => f === deployedCompose() })).toMatchObject({ success: false, error: 'Error: ENOSPC' });
    expect(state()).toMatchObject({ bot: null, deployed: null, mounts: null });
    expect(leftTemps()).toEqual([]);
    const lift = refuseComposeWrites({ noSpace: f => f === deployedCompose() });
    try {
      expect(await containerManager.startBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('Build failed: Error: ENOSPC') });
    } finally {
      lift();
    }
    expect(logged()).toContain('[Build] No compose file found, running build first...');
    expect(imageNow()).toBeUndefined();
  }, 40_000);

  it("the platform's save fails on a later build: both files are as before, and a Restart runs the version from before", async () => {
    await running();
    const before = state();
    const image = imageNow();
    expect(await buildRefused({ noSpace: f => f === deployedCompose() })).toMatchObject({ success: false, error: 'Error: ENOSPC' });
    expect(state()).toEqual(before);
    expect(leftTemps()).toEqual([]);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(services()[service].image).toBe(image);
    expect(imageNow()).toBe(image);
  }, 40_000);

  it.each([0, 1])('the disk is full after %i of the two files on a later build: the deployed one is not replaced, and both are as before', async (files) => {
    await running();
    const before = state();
    const image = imageNow();
    const r = await buildRefused({ noSpace: room(files) });
    expect(r).toMatchObject({ success: false, error: 'Error: ENOSPC' });
    expect(r).not.toHaveProperty('composeChanged');
    expect(logged()).not.toContain(`[PCS] Saved CasaOS metadata compose to ${deployedCompose()}`);
    expect(state()).toEqual(before);
    expect(leftTemps()).toEqual([]);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(imageNow()).toBe(image);
  }, 40_000);

  it('the disk has room for exactly the two files on a later build: the build is good', async () => {
    await running();
    expect(await buildRefused({ noSpace: room(2) })).toMatchObject({ success: true });
    expect(state().bot).toBe(state().deployed);
  }, 40_000);

  it("the bot's own file fails on a first build, after the platform's was written: neither file is there", async () => {
    bot();
    expect(await buildRefused({ stuck: botCompose() })).toMatchObject({ success: false, error: 'Error: EPERM' });
    expect(logged()).toContain(`[PCS] Saved CasaOS metadata compose to ${deployedCompose()}`);
    expect(logged()).toContain("[PCS] Removed the CasaOS metadata compose, because the bot's own compose file could not be written");
    expect(logged()).not.toContain('[Done] Compose file written');
    expect(state()).toMatchObject({ bot: null, deployed: null, mounts: null });
    expect(leftTemps()).toEqual([]);
  }, 40_000);

  it("the bot's own file fails on a first build, and the platform's new file has gone by then: the error does not say that this file has the version of the build", async () => {
    bot();
    expect(await buildRefused({ stuck: botCompose(), atStuck: () => fs.rmSync(deployedCompose()) })).toMatchObject({ success: false, error: 'Error: EPERM' });
    expect(state()).toMatchObject({ bot: null, deployed: null, mounts: null });
  }, 40_000);

  it("the bot's own file fails on a later build, after the platform's was written: both files are as before, and a Restart runs the version from before", async () => {
    await running();
    const before = state();
    const image = imageNow();
    expect(await buildRefused({ stuck: botCompose() })).toMatchObject({ success: false, error: 'Error: EPERM' });
    expect(logged()).toContain(`[PCS] Saved CasaOS metadata compose to ${deployedCompose()}`);
    expect(logged()).toContain("[PCS] Put back the CasaOS metadata compose, because the bot's own compose file could not be written");
    expect(state()).toEqual(before);
    expect(leftTemps()).toEqual([]);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(imageNow()).toBe(image);
  }, 40_000);

  it("the platform's file cannot be put back: the answer names it, and the next Start runs the version of the build, as it says", async () => {
    await running();
    const { bot: own } = state();
    const image = imageNow();
    expect(await buildRefused({ stuck: botCompose(), noSpace: room(2) })).toMatchObject({ success: false, error: `Error: EPERM; ${deployedCompose()} already has the version of this build and could not be put back as it was (ENOSPC), so the next Start runs the version of this build` });
    expect(state().bot).toBe(own);
    const built = services()[service].image;
    expect(built).not.toBe(image);
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(imageNow()).toBe(built);
  }, 40_000);

  it("NM162: the platform's file cannot be put back while the bot runs: the built commit follows that file, and the bot is marked as not applied until an Apply runs the version of the build", async () => {
    await running();
    const image = imageNow();
    expect(stored().pendingApply).toBeUndefined();
    expect((await buildRefused({ stuck: botCompose(), noSpace: room(2) })).success).toBe(false);
    expect(stored()).toMatchObject({ status: 'running', pendingApply: true, lastBuiltCommit: sourceType === 'git' ? 'b'.repeat(40) : null });
    expect(imageNow()).toBe(image);
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(builds(from)).toEqual([]);
    expect(imageNow()).toBe(services()[service].image);
    expect(imageNow()).not.toBe(image);
    expect(stored().pendingApply).toBeUndefined();
  }, 40_000);

  it("NM162: the same for a stopped bot: it is not marked", async () => {
    await running();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    expect((await buildRefused({ stuck: botCompose(), noSpace: room(2) })).success).toBe(false);
    expect(stored().pendingApply).toBeUndefined();
  }, 40_000);

  it.each([['is put back', () => ({ stuck: botCompose() }), false], ['cannot be put back', () => ({ stuck: botCompose(), noSpace: room(2) }), true]] as const)("NM162: the platform's file %s: the record of the config file mounts and the mark follow the file that is there", async (_name, refusal, follows) => {
    bot();
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: '{}' }]);
    await running();
    configFileManager.setConfigFiles('b1', [{ path: '/app/first.json', body: '{}' }, { path: '/app/second.json', body: '{}' }]);
    expect((await buildRefused(refusal())).success).toBe(false);
    const mounted = services()[service].volumes.map((v: any) => v.target).filter((t: string) => t?.endsWith('.json'));
    expect(mounted).toEqual(follows ? ['/app/first.json', '/app/second.json'] : ['/app/first.json']);
    expect(configFileManager.getBuiltMounts('b1')).toEqual(mounted.map((t: string) => `${t}:default`));
    expect(stored().pendingApply).toBe(follows ? true : undefined);
    const r = await containerManager.restartBot('b1');
    expect(r).toMatchObject({ success: true });
    if (follows) expect(r.warning).toBeUndefined();
    else expect(r.warning).toContain('config file mounts changed since the last build (press Build, then Restart)');
  }, 40_000);

  it('NM162: the mark for Apply cannot be saved after the file could not be put back: the log says that Apply may not be offered, and the error stays the one of the build', async () => {
    await running();
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && JSON.parse(String(data)).instances.b1.pendingApply) throw new Error('EROFS');
      return write(file, data, ...rest);
    });
    try {
      expect(await buildRefused({ stuck: botCompose(), noSpace: room(2) })).toMatchObject({ success: false, error: expect.stringMatching(/^Error: EPERM; .* so the next Start runs the version of this build$/) });
    } finally {
      refused.mockRestore();
    }
    expect(logged()).toContain('[Build] The deployed compose file has the version of this build, but this could not be recorded: the mark for Apply, so Apply may not be offered: EROFS');
  }, 40_000);

  it("the platform's new file cannot be removed: the answer names it, and the next Start runs the version of the build, as it says", async () => {
    bot();
    h.keepFile = deployedCompose();
    expect(await buildRefused({ stuck: botCompose() })).toMatchObject({ success: false, error: `Error: EPERM; ${deployedCompose()} already has the version of this build and could not be removed (EBUSY), so the next Start runs the version of this build` });
    expect(state().bot).toBeNull();
    const image = services()[service].image;
    expect(stored().pendingApply).toBeUndefined();
    expect(configFileManager.getBuiltMounts('b1')).toEqual([]);
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toEqual({ success: true });
    expect(built(from)).toEqual([]);
    expect(logged().filter(l => l.includes('running build first'))).toEqual([]);
    expect(imageNow()).toBe(image);
    expect(services()[service].image).toBe(image);
  }, 40_000);

  it.each([true, false])("NM166: a Start deploys the platform's file when it is whole, whether the bot's own is there (%s) or not", async (own) => {
    await running();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    const image = services()[service].image;
    if (!own) fs.rmSync(botCompose());
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(built(from)).toEqual([]);
    expect(imageNow()).toBe(image);
    expect(fs.existsSync(botCompose())).toBe(own);
  }, 40_000);

  it("NM166: a platform's file without the bot's label is deployed while the bot's own is there", async () => {
    await running();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    fs.writeFileSync(deployedCompose(), fs.readFileSync(deployedCompose(), 'utf-8').replace(/ +bot-id: b1\n/g, ''));
    expect(services()[service].labels['bot-id']).toBeUndefined();
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(built(from)).toEqual([]);
  }, 40_000);

  it("NM166: a Start deploys the bot's own file when the platform's is gone", async () => {
    await running();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    const image = services()[service].image;
    fs.rmSync(deployedCompose());
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(built(from)).toEqual([]);
    expect(imageNow()).toBe(image);
  }, 40_000);

  it.each([
    ['is empty', true, () => '', 'is not a whole compose file'],
    ['is empty', false, () => '', 'is not a whole compose file'],
    ['names no service', true, () => 'name: b1\nservices: {}\n', 'is not a whole compose file'],
    ['cannot be parsed', true, (text: string) => `${text}\n  : [`, 'is not a whole compose file'],
    ['is of a deleted bot of the same name', false, (text: string) => text.replace(/bot-id: b1/g, 'bot-id: old'), 'is not of this bot'],
  ] as const)("NM166: the platform's file %s (the bot's own is there: %s): a Start builds first, and the log says why", async (_name, own, spoil, why) => {
    await running();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    const text = fs.readFileSync(deployedCompose(), 'utf-8');
    expect(spoil(text)).not.toBe(text);
    fs.writeFileSync(deployedCompose(), spoil(text));
    if (!own) fs.rmSync(botCompose());
    const from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(built(from)).toHaveLength(1);
    expect(logged()).toContain(`[Build] ${deployedCompose()} ${why}, running build first...`);
    expect(state().bot).not.toBeNull();
    expect(imageNow()).toBe(services()[service].image);
  }, 40_000);

  it.each([true, false])("NM166: the platform's file cannot be read (the bot's own is there: %s): a Start neither builds nor starts, and says so", async (own) => {
    await running();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    fs.rmSync(deployedCompose());
    fs.mkdirSync(deployedCompose());
    if (!own) fs.rmSync(botCompose());
    const from = fake.calls.length;
    const r = await containerManager.startBot('b1');
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/docker-compose\.yml cannot be read \(EISDIR.*\), so nothing was started$/) });
    expect(built(from)).toEqual([]);
    expect(composeCalls(from, 'up')).toEqual([]);
  }, 40_000);

  it.each([[true, 'casaos'], [false, null]] as const)("NM166: the bot's own file is gone and the manager is in docker mode: a build is refused only when the platform's file is of this bot (%s)", async (mine, refusedFor) => {
    if (sourceType === 'git') repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    volumes:\n      - /DATA/AppData/$AppID/data:/data\n');
    await running();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    fs.rmSync(botCompose());
    if (!mine) fs.writeFileSync(deployedCompose(), fs.readFileSync(deployedCompose(), 'utf-8').replace(/bot-id: b1/g, 'bot-id: old'));
    h.mode = 'docker';
    const r = await containerManager.buildBot('b1');
    expect(r.success).toBe(refusedFor === null);
    if (refusedFor) expect(r.error).toContain('This instance was deployed under casaos mode, but the manager auto-detected docker mode.');
  }, 40_000);

  it('a good build writes the same text to both files, and the log names them in the order they are written', async () => {
    await running();
    const { deployed } = state();
    const log = containerManager.getBotLogCollector('b1');
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(state().deployed).not.toBe(deployed);
    expect(state().bot).toBe(state().deployed);
    expect(log.getLogs().map(e => e.message).filter(l => /^\[PCS\] Sav|^\[Done\] Compose/.test(l))).toEqual([
      '[PCS] Saving CasaOS metadata...', `[PCS] Saved CasaOS metadata compose to ${deployedCompose()}`, '[Done] Compose file written',
    ]);
  }, 40_000);
});

it("NM140 casaos: a platform's compose that cannot be read is not replaced, and the build says so", async () => {
  h.mode = 'casaos';
  fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
  writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
  fs.mkdirSync(deployedCompose(), { recursive: true });
  const r = await containerManager.buildBot('b1');
  expect(r.success).toBe(false);
  expect(r.error).toMatch(/docker-compose\.yml cannot be read \(EISDIR.*\), so it was not replaced$/);
  expect(fs.existsSync(botCompose())).toBe(false);
}, 40_000);

describe.each(['docker', 'casaos'] as const)('NM86 a failed build that would have added the managed database (%s mode)', (mode) => {
  const urlNow = () => envManager.getEnvVars('b1').DATA_BACKEND_URL;
  const switched = async () => {
    h.mode = mode;
    await runningBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: '' });
  };

  it('puts the blank URL and the absent database record back, and a later good build adds both', async () => {
    await switched();
    fake.buildFail = () => failure(TS_LINE);
    let during = '';
    fake.onBuild = () => { during = urlNow(); };
    expect((await containerManager.buildBot('b1')).success).toBe(false);
    expect(during).toMatch(/^postgresql:/);
    expect(urlNow()).toBe('');
    expect(stored().fleetDb).toBeUndefined();
    Object.assign(fake, { onBuild: null, buildFail: null });
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(urlNow()).toMatch(/^postgresql:/);
    expect(stored().fleetDb).toMatchObject({ containerName: DB });
    expect(Object.values(services()).map(s => s.container_name)).toContain(DB);
  }, 40_000);

  it('a URL saved while the build ran stays', async () => {
    await switched();
    fake.buildFail = () => failure(TS_LINE);
    fake.onBuild = () => envManager.setEnvVars('b1', { DATA_BACKEND_URL: 'postgresql://u:mine-1234@db.example:5432/x' });
    expect((await containerManager.buildBot('b1')).success).toBe(false);
    expect(urlNow()).toBe('postgresql://u:mine-1234@db.example:5432/x');
    expect(stored().fleetDb).toBeUndefined();
  }, 40_000);

  it('a database record that cannot be written leaves no URL behind', async () => {
    await switched();
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && String(data).includes(DB)) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('ENOSPC') });
    } finally {
      refused.mockRestore();
    }
    expect(urlNow()).toBe('');
    expect(stored().fleetDb).toBeUndefined();
  }, 40_000);
});

describe('NM134 what a failed build takes back of a database', () => {
  const registryFile = path.join(h.dir, 'instances.json');
  const urlNow = () => envManager.getEnvVars('b1').DATA_BACKEND_URL;
  const recordNow = () => containerManager.getBot('b1')!.fleetDb;
  const switched = async () => {
    await runningBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: '' });
  };
  const failsOnCompiler = async () => expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: expect.stringContaining(TS_LINE) });

  it('a URL that names another database than the record stays, and so does the record', async () => {
    const mine = 'postgresql://u:mine-1234@db.example:5432/x';
    writeBot();
    envManager.setEnvVars('b1', { DATA_BACKEND_URL: mine });
    fake.buildFail = () => failure(TS_LINE);
    await failsOnCompiler();
    expect(urlNow()).toBe(mine);
    expect(recordNow()).toMatchObject({ containerName: DB, password: 'pw' });
  }, 40_000);

  it.each(['platform', 'own'] as const)('casaos: a build whose %s compose cannot be written takes the URL and the record of its new database back', async (which) => {
    h.mode = 'casaos';
    writeBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: '' });
    const lift = refuseComposeWrites(which === 'own' ? { stuck: botCompose() } : { noSpace: f => f === deployedCompose() });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: which === 'own' ? 'Error: EPERM' : 'Error: ENOSPC' });
    } finally {
      lift();
    }
    expect(recordNow()).toBeUndefined();
    expect(urlNow()).toBe('');
  }, 40_000);

  it('casaos: a failed build whose platform compose has the new database and cannot be put back keeps its URL and record', async () => {
    h.mode = 'casaos';
    writeBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: '' });
    h.keepFile = deployedCompose();
    const lift = refuseComposeWrites({ stuck: botCompose() });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('EPERM') });
    } finally {
      lift();
    }
    expect(recordNow()).toBeDefined();
    const { password } = recordNow()!;
    expect(password).toEqual(expect.stringMatching(/.{8}/));
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toContain(password);
    expect(urlNow()).toContain(`:${password}@${DB}:`);
  }, 40_000);

  it('another database record written while the build ran stays', async () => {
    await switched();
    fake.buildFail = () => failure(TS_LINE);
    fake.onBuild = () => {
      const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
      reg.instances.b1.fleetDb = { ...FLEET_DB, password: 'other-1234' };
      fs.writeFileSync(registryFile, JSON.stringify(reg));
    };
    await failsOnCompiler();
    expect(recordNow()).toMatchObject({ containerName: DB, password: 'other-1234' });
  }, 40_000);

  it('a bot whose record went away while the build ran: the URL is blank again and the log has no warning', async () => {
    await switched();
    fake.buildFail = () => {
      fs.writeFileSync(registryFile, JSON.stringify({ instances: {} }));
      return failure(TS_LINE);
    };
    await failsOnCompiler();
    expect(urlNow()).toBe('');
    expect(logged().filter(l => l.includes('could not all be taken back'))).toEqual([]);
  }, 40_000);

  it('the database record from before the build is put back', async () => {
    writeBot();
    envManager.setEnvVars('b1', { DATA_BACKEND_URL: '' });
    fake.buildFail = () => failure(TS_LINE);
    let during = '';
    fake.onBuild = () => { during = urlNow(); };
    await failsOnCompiler();
    expect(during).toMatch(new RegExp(`^postgresql://smdb:.+@${DB}:5432/smdb$`));
    expect(urlNow()).toBe('');
    expect(recordNow()).toMatchObject({ ...FLEET_DB, password: 'pw' });
  }, 40_000);

  it('the log says that the URL and the record could not be taken back and what to do', async () => {
    await switched();
    let failed = false;
    fake.buildFail = () => { failed = true; return failure(TS_LINE); };
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (failed && String(file).endsWith('instances.json') && !JSON.parse(String(data)).instances.b1.fleetDb) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    try {
      await failsOnCompiler();
    } finally {
      refused.mockRestore();
    }
    expect(logged()).toContain('[Fleet] The build failed before its new database was added, and the database URL and record it had saved could not all be taken back (ENOSPC). Build again before the next Restart: until a build succeeds, DATA_BACKEND_URL can name a database that does not exist');
  }, 40_000);
});

describe('NM134 a build of a bot from an image', () => {
  const built = async (mode: 'docker' | 'casaos', over: Record<string, unknown> = {}) => {
    h.mode = mode;
    fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1', ...over });
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  };

  it('docker: the folder of the bot has the marker of the manager', async () => {
    await built('docker');
    const marker = path.join(h.dir, 'bots', 'b1', '.botmanager');
    expect(fs.existsSync(marker)).toBe(true);
    expect(JSON.parse(fs.readFileSync(marker, 'utf-8'))).toMatchObject({ managedBy: 'docker-discord-bot-manager', instanceId: 'b1', sourceType: 'docker-image', imageRef: 'example/bot:1' });
  }, 40_000);

  it('docker: the compose is in the folder of the bot, and none is written for the platform', async () => {
    await built('docker');
    expect(fs.existsSync(botCompose())).toBe(true);
    expect(services().bot.image).toBe('example/bot:1');
    expect(fs.existsSync(path.join(h.dir, 'DATA', 'AppData', 'casaos', 'apps', 'b1', 'docker-compose.yml'))).toBe(false);
  }, 40_000);

  it('docker: the log says that the compose file was written', async () => {
    await built('docker');
    expect(logged()).toContain('[Done] Compose file written');
    expect(logged().filter(l => l.startsWith('[PCS] Sav'))).toEqual([]);
  }, 40_000);

  it('docker: a web address in the record from before is removed, since the image has no web port', async () => {
    await built('docker', { hostPort: 40123, webContainerPort: 3000, publicUrl: 'https://old.example.test', webUiPath: '/old' });
    const { hostPort, webContainerPort, publicUrl, webUiPath } = stored();
    expect([hostPort, webContainerPort, publicUrl, webUiPath]).toEqual([undefined, undefined, undefined, undefined]);
  }, 40_000);

  it('casaos: no host port is published for the status page, and none is recorded', async () => {
    await built('casaos');
    expect([stored().hostPort, stored().webContainerPort]).toEqual([undefined, undefined]);
    expect(Object.values(services()).map(s => s.ports)).toEqual([undefined, undefined]);
  }, 40_000);

  it('casaos: the platform has the same compose as the folder of the bot', async () => {
    await built('casaos');
    expect(fs.existsSync(deployedCompose())).toBe(true);
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toBe(fs.readFileSync(botCompose(), 'utf-8'));
  }, 40_000);

  it('casaos: the log says that the platform compose is saved and where', async () => {
    await built('casaos');
    expect(logged().filter(l => l.startsWith('[PCS] Sav'))).toEqual(['[PCS] Saving CasaOS metadata...', `[PCS] Saved CasaOS metadata compose to ${deployedCompose()}`]);
  }, 40_000);
});

describe('NM86 the generated Dockerfile', () => {
  const app = () => {
    repoFile('docker-compose.yml', null);
    repoFile('package.json', JSON.stringify({ name: 'g', main: 'index.js', dependencies: { 'discord.js': '14.0.0' } }));
    writeBot(false, { sourceUrl: 'https://github.com/x/generated-bot' });
  };
  const ownFails = (_name: string, args: string[]) => (args.includes('-f') ? null : failure('npm test: 1 failing'));

  it('is tried for a bot that has no built version', async () => {
    app();
    fake.buildFail = ownFails;
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    const made = builds(0);
    expect(made).toHaveLength(2);
    expect(made[1]).toContain('Dockerfile.botmgr');
    expect(made.every(c => c.includes('--label dbm.bot=b1'))).toBe(true);
  }, 40_000);

  it('is not tried once a version is in place: the error is the one of the repository Dockerfile', async () => {
    app();
    await runningBot(false);
    const before = state();
    fake.buildFail = ownFails;
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('npm test: 1 failing');
    expect(builds(from)).toHaveLength(1);
    expect(state()).toEqual(before);
  }, 40_000);

  it('NM162 casaos: is not tried when a Start ran the version of the platform\'s file alone: that file and the running image stay', async () => {
    h.mode = 'casaos';
    app();
    h.keepFile = deployedCompose();
    const lift = refuseComposeWrites({ stuck: botCompose() });
    try {
      expect((await containerManager.buildBot('b1')).success).toBe(false);
    } finally {
      lift();
    }
    h.keepFile = null;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    const before = state();
    expect(before.bot).toBeNull();
    const running = () => Object.values(fake.containers).find(c => c.service === 'bot' && c.state === 'running')?.image;
    const image = services().bot.image;
    expect(running()).toBe(image);
    fake.buildFail = ownFails;
    const from = fake.calls.length;
    const r = await containerManager.pullAndRebuild('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain('npm test: 1 failing');
    expect(builds(from)).toHaveLength(1);
    expect(state()).toEqual(before);
    expect(running()).toBe(image);
  }, 40_000);

  it.each([
    ['cannot be read', 1, () => { fs.rmSync(deployedCompose()); fs.mkdirSync(deployedCompose()); }],
    ['is not whole', 2, () => fs.writeFileSync(deployedCompose(), '')],
    ['is of a deleted bot of the same name', 2, () => fs.writeFileSync(deployedCompose(), fs.readFileSync(deployedCompose(), 'utf-8').replace(/bot-id: b1/g, 'bot-id: old'))],
  ] as const)("NM162 casaos: the bot's own file is gone and the platform's %s: %i build(s)", async (_name, count, spoil) => {
    h.mode = 'casaos';
    app();
    await runningBot(false);
    fs.rmSync(botCompose());
    spoil();
    fake.buildFail = ownFails;
    const from = fake.calls.length;
    const r = await containerManager.buildBot('b1');
    expect(r.success).toBe(count === 2);
    if (count === 1) expect(r.error).toContain('npm test: 1 failing');
    expect(builds(from)).toHaveLength(count);
  }, 40_000);

  it("NM162: in docker mode a file in the platform's folder does not hold the retry back", async () => {
    h.mode = 'casaos';
    app();
    await runningBot(false);
    fs.rmSync(botCompose());
    fs.writeFileSync(deployedCompose(), 'services:\n  bot:\n    image: b1-b1:old\n    labels:\n      bot-id: b1\n');
    h.mode = 'docker';
    fake.buildFail = ownFails;
    const from = fake.calls.length;
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(builds(from)).toHaveLength(2);
  }, 40_000);

  it('is not tried for a repository whose language is not known: the error is the one of its own Dockerfile', async () => {
    app();
    repoFile('package.json', null);
    fake.buildFail = ownFails;
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('npm test: 1 failing') });
    expect(builds(0)).toHaveLength(1);
  }, 40_000);
});

describe('NM86 the names, the labels and the answer of a build', () => {
  it('one stamp names every image of a build, and each carries the bot and the commit', async () => {
    repoFile('docker-compose.yml', `services:\n  app:\n    image: ghcr.io/x/app:1\n    build: .\n  worker:\n    build: .\nx-casaos:\n  main: app\n  build: app\n`);
    writeBot(false);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true, commit: 'a'.repeat(40) });
    const { app, worker } = services();
    expect(app.image).toMatch(/^b1-b1:/);
    expect(worker.image).toMatch(/^b1-b1-worker:/);
    expect(tagOf(app.image)).toMatch(STAMP);
    expect(tagOf(worker.image)).toBe(tagOf(app.image));
    for (const image of [app.image, worker.image]) expect(fake.images[image].labels).toEqual({ 'dbm.bot': 'b1', 'dbm.commit': 'a'.repeat(40) });
    const first = app.image;
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(services().app.image).not.toBe(first);
  }, 40_000);

  it.each(['docker', 'casaos'] as const)('dbm labels of the bot\'s own compose are not in the compose the build writes, in either label form (%s mode)', async (mode) => {
    h.mode = mode;
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    labels:\n      dbm.commit: fake\n      own.label: kept\n  worker:\n    build: .\n    labels:\n      - dbm.bot=other\n      - own.label=kept\n');
    writeBot();
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    for (const key of ['app', 'worker']) {
      expect(Object.keys(services()[key].labels).filter(k => k.startsWith('dbm.'))).toEqual([]);
      expect(services()[key].labels['own.label']).toBe('kept');
    }
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(await dockerClient.containerLabel('b1-app-1', 'dbm.commit')).toEqual({ ok: true, value: 'a'.repeat(40) });
    expect(await dockerClient.containerLabel(DB, 'dbm.commit')).toEqual({ ok: true, value: null });
    expect(await dockerClient.containerLabel('no-such', 'dbm.commit')).toEqual({ gone: true });
  }, 40_000);

  it.each(['docker', 'casaos'] as const)('the web port of a bot is published on a host port in docker mode alone (%s mode)', async (mode) => {
    h.mode = mode;
    repoFile('docker-compose.yml', 'services:\n  app:\n    build: .\n    expose:\n      - "3000"\n');
    writeBot(false);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    const { hostPort, webContainerPort } = stored();
    const { ports } = services().app;
    if (mode === 'docker') {
      expect(hostPort).toEqual(expect.any(Number));
      expect({ webContainerPort, ports }).toEqual({ webContainerPort: 3000, ports: [`127.0.0.1:${hostPort}:3000`] });
    } else {
      expect({ hostPort, webContainerPort, ports }).toEqual({ hostPort: undefined, webContainerPort: undefined, ports: undefined });
    }
  }, 40_000);

  it('what docker prints while a service of the compose is built reaches the log', async () => {
    writeBot(false);
    fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'build' ? (answer(args), { code: 0, out: '#5 [2/3] RUN npm ci\n', err: '' }) : undefined);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(containerManager.getBotLogCollector('b1').getLogs()).toContainEqual(expect.objectContaining({ message: '[Docker] #5 [2/3] RUN npm ci', type: 'progress', key: 'bk:5:step' }));
  }, 40_000);

  it('the error is at most 400 characters of output and holds no stored secret', async () => {
    writeBot();
    envManager.setEnvVars('b1', { DISCORD_TOKEN: 'very-secret-value-1234567890' });
    fake.buildFail = () => `${'x'.repeat(900)}\n${'y'.repeat(50)}\nnpm login very-secret-value-1234567890 refused`;
    const r = await containerManager.buildBot('b1');
    expect(r.success).toBe(false);
    const lines = r.error!.slice(r.error!.indexOf('exit code 1') + 'exit code 1'.length).replace(/^: /, '');
    expect(lines).toBe(`${'y'.repeat(50)}\nnpm login *** refused`);
    fake.buildFail = () => `${'z'.repeat(900)}`;
    expect((await containerManager.buildBot('b1')).error!.match(/z+/)![0]).toHaveLength(400);
  }, 40_000);

  it.each(['app', 'worker'])('the error holds no credential a build arg carries, though the env store does not know it (%s)', async (service) => {
    const args = { NPM_TOKEN: 'npm-literal-0123456789', GIT_URL: 'https://me:url-pass-987@git.example/x', ADMIN_PW: '$APP_DEFAULT_PASSWORD', FLAVOUR: 'slim-variant' };
    const lines = Object.entries(args).map(([k, v]) => `        ${k}: "${v}"\n`).join('');
    const built = (name: string) => `  ${name}:\n    build:\n      context: .\n${name === service ? `      args:\n${lines}` : ''}`;
    repoFile('docker-compose.yml', `services:\n${built('app')}${built('worker')}x-casaos:\n  main: app\n  build: app\n`);
    writeBot(false);
    vi.stubEnv('APP_DEFAULT_PASSWORD', 'platform-pass-55');
    try {
      fake.buildFail = (_name, argv) => (argv.some(a => a.startsWith('NPM_TOKEN=')) ? 'login npm-literal-0123456789\nclone https://me:url-pass-987@git.example/x\nauth url-pass-987\nadmin platform-pass-55\nslim-variant failed' : null);
      const r = await containerManager.buildBot('b1');
      expect(r.success).toBe(false);
      expect(r.error).toContain('login ***\nclone ***\nauth ***\nadmin ***\nslim-variant failed');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 40_000);

  it.each(['BuildKit', 'the legacy builder'])('a long RUN command does not push the compiler line out of the error (%s)', async (builder) => {
    writeBot();
    const run = `apt-get update && ${'apt-get install -y some-package && '.repeat(15)}npm run build`;
    fake.buildFail = () => (builder === 'BuildKit'
      ? failure(TS_LINE).split('npx tsc').join(run)
      : `Step 4/5 : RUN ${run}\n${TS_LINE}\nThe command '/bin/sh -c ${run}' returned a non-zero code: 2`);
    const r = await containerManager.buildBot('b1');
    expect(r.error).toContain(TS_LINE);
    expect(r.error).toMatch(/apt-get update .*\.\.\."? ?.*(did not complete successfully: exit code: 2|returned a non-zero code: 2)$/);
  }, 40_000);

  it('NM113: a build whose database keeps its recorded image does not save the record for it', async () => {
    repoFile('docker-compose.yml', compose());
    await runningBot();
    const recorded = stored().fleetDb.image;
    // Between the pin's read of the container's key and the image build, only the pin could save the registry.
    let open = false;
    let opened = false;
    let saves = 0;
    fake.extra = (_cmd, args) => {
      if (args[0] === 'container' && args.some(a => a.includes('com.docker.compose.service'))) open = opened = true;
      return undefined;
    };
    fake.onBuild = () => { open = false; };
    const write = atomicFile.writeFileAtomic;
    const counted = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, ...rest) => {
      if (open && String(file).endsWith('instances.json')) saves++;
      return write(file, ...rest);
    });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    } finally {
      counted.mockRestore();
    }
    expect({ opened, open, saves }).toEqual({ opened: true, open: false, saves: 0 });
    expect(stored().fleetDb.image).toBe(recorded);
  }, 40_000);

  it('a build that fails after its commit was pinned still answers that commit', async () => {
    await runningBot();
    fake.buildFail = () => failure(TS_LINE);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, commit: 'b'.repeat(40) });
  }, 40_000);

  it('a failed fetch ends the build when the caller requires it, with the reason, no credential and no commit', async () => {
    await runningBot();
    const before = state();
    h.fetchError = 'unable to access https://reader:s3cret-token@github.com/x/fully-modular-discord-bot/: 503';
    const from = fake.calls.length;
    const r = await containerManager.buildBot('b1', { requireFetch: true });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^the source could not be fetched \(unable to access .*503\)$/);
    expect(r.error).not.toContain('s3cret-token');
    expect(r.commit).toBeUndefined();
    expect(logged()).toContain('[Error] Build failed: the source could not be fetched (unable to access https://***@github.com/x/fully-modular-discord-bot/: 503)');
    expect(builds(from)).toEqual([]);
    expect(state()).toEqual(before);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true, commit: 'b'.repeat(40) });
    expect(builds(from)).toHaveLength(1);
  }, 40_000);

  it('a casaos start builds when the image the deployed compose names is gone, and only then', async () => {
    h.mode = 'casaos';
    await runningBot();
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    let from = fake.calls.length;
    const image = services().app.image;
    fs.writeFileSync(botCompose(), fs.readFileSync(botCompose(), 'utf-8').split(tagOf(image)).join('never-deployed'));
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(builds(from)).toEqual([]);
    expect((await containerManager.stopBot('b1')).success).toBe(true);
    delete fake.images[image];
    from = fake.calls.length;
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(builds(from)).toHaveLength(1);
    expect(services().app.image).not.toBe(image);
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toContain(services().app.image);
    expect(composeCalls(from, 'up').length).toBeGreaterThan(0);
  }, 60_000);
});

describe('NM131 the volumes and config files a build delivers', () => {
  const appData = () => `${process.env.DATA_ROOT}/AppData/b1`;
  const built = async () => expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  const VOLUMES = '    volumes:\n      - ./app.yml:/app/app.yml\n      - ./cache:/cache\n';
  const PRE_INSTALL = `${compose()}  pre-install-cmd: echo hello\n`;
  const overDeclaredBind = (over: { readOnly?: boolean } = {}) => {
    h.mode = 'casaos';
    repoFile('app.yml', 'template');
    repoFile('docker-compose.yml', compose(VOLUMES));
    writeBot(false);
    configFileManager.setConfigFiles('b1', [{ path: '/app/app.yml', body: 'mine', ...over }]);
  };
  const withNewFile = (mode: 'docker' | 'casaos') => {
    h.mode = mode;
    writeBot(false);
    configFileManager.setConfigFiles('b1', [{ path: '/app/new.json', body: '{}' }]);
  };

  it('a config file that is switched off is neither written nor mounted', async () => {
    writeBot(false);
    configFileManager.setConfigFiles('b1', [{ path: '/app/on.json', body: '{}' }, { path: '/app/off.json', body: '{}', enabled: false }]);
    await built();
    expect(services().app.volumes.map((v: any) => v.target)).toEqual(['/app/on.json']);
    expect(fs.existsSync(configHostFile('/app/on.json'))).toBe(true);
    expect(fs.existsSync(configHostFile('/app/off.json'))).toBe(false);
  }, 40_000);

  it('casaos: a config file the bind of the repository takes gets no second mount and no second copy', async () => {
    overDeclaredBind();
    await built();
    expect(services().app.volumes).toEqual([`${appData()}/app.yml:/app/app.yml`, `${appData()}/cache:/cache`]);
    expect(fs.readFileSync(`${appData()}/app.yml`, 'utf-8')).toBe('mine');
    expect(fs.existsSync(configHostFile('/app/app.yml'))).toBe(false);
  }, 40_000);

  it('casaos: the read-only choice of a config file is on the bind the repository declares', async () => {
    overDeclaredBind({ readOnly: true });
    await built();
    expect(services().app.volumes).toEqual([`${appData()}/app.yml:/app/app.yml:ro`, `${appData()}/cache:/cache`]);
  }, 40_000);

  it('casaos: the file of the user replaces a bind of the repository from outside the folder of the app, with the mode the user chose', async () => {
    h.mode = 'casaos';
    repoFile('docker-compose.yml', compose('    volumes:\n      - type: bind\n        source: /etc/shared/app.yml\n        target: /app/app.yml\n'));
    writeBot(false);
    configFileManager.setConfigFiles('b1', [{ path: '/app/app.yml', body: 'mine', readOnly: true }]);
    await built();
    expect(services().app.volumes).toEqual([{ type: 'bind', source: `${appData()}/.smdb-config/app/app.yml`, target: '/app/app.yml', read_only: true }]);
    expect(fs.readFileSync(configHostFile('/app/app.yml'), 'utf-8')).toBe('mine');
  }, 40_000);

  it('casaos: a config file no bind takes is mounted on the bot', async () => {
    withNewFile('casaos');
    await built();
    expect(services().app.volumes).toEqual([{ type: 'bind', source: `${appData()}/.smdb-config/app/new.json`, target: '/app/new.json', read_only: true }]);
    expect(fs.readFileSync(configHostFile('/app/new.json'), 'utf-8')).toBe('{}');
  }, 40_000);

  it('casaos: the log counts the config files that get a mount of their own and names each', async () => {
    withNewFile('casaos');
    await built();
    expect(logged().filter(l => /^\[Config\] Delivering|^\[PCS\] Bound/.test(l))).toEqual(['[Config] Delivering 1 config file(s)', '[PCS] Bound config /app/new.json on service app']);
  }, 40_000);

  it('casaos: a build without config files logs no delivery of any', async () => {
    h.mode = 'casaos';
    writeBot(false);
    await built();
    expect(logged()).toContain('[Done] Compose file written');
    expect(logged().filter(l => l.startsWith('[Config] Delivering'))).toEqual([]);
  }, 40_000);

  it('casaos: the log names the volume folder made and the config file delivered over a bind', async () => {
    overDeclaredBind();
    await built();
    expect(logged()).toEqual(expect.arrayContaining([
      '[PCS] Creating volume directories...',
      `[PCS] Created volume directory: ${appData()}/cache`,
      `[PCS] Delivered user config to ${appData()}/app.yml (bind /app/app.yml)`,
    ]));
  }, 40_000);

  it('docker: a repository file the compose binds is delivered for a bot without config files', async () => {
    repoFile('app.yml', 'template');
    repoFile('docker-compose.yml', compose(VOLUMES));
    writeBot(false);
    await built();
    expect(fs.readFileSync(path.join(h.dir, 'bots', 'b1', 'app.yml'), 'utf-8')).toBe('template');
    expect(fs.statSync(path.join(h.dir, 'bots', 'b1', 'cache')).isDirectory()).toBe(true);
  }, 40_000);

  it('docker: the log says that volumes and config files are prepared and names the file it bound', async () => {
    withNewFile('docker');
    await built();
    expect(logged()).toEqual(expect.arrayContaining(['[Docker] Preparing volumes and config files...', '[Docker] Bound config /app/new.json on service app']));
  }, 40_000);

  it('docker: a damaged record of the delivered files is reported once', async () => {
    writeBot(false);
    fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'deliveredConfig.json'), '{broken');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await built();
      expect(error.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[ConfigFiles] Could not read the delivered-file record'))).toHaveLength(1);
    } finally {
      error.mockRestore();
    }
  }, 40_000);

  it('docker: a compose with a pre-install command builds on a host without the casaos container', async () => {
    repoFile('docker-compose.yml', PRE_INSTALL);
    writeBot(false);
    await built();
  }, 40_000);

  it('casaos: the log holds what the pre-install command printed', async () => {
    h.mode = 'casaos';
    repoFile('docker-compose.yml', PRE_INSTALL);
    writeBot(false);
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker') return undefined;
      if (args[0] === 'ps' && args.includes('name=^casaos$')) return { code: 0, out: 'casaos\n', err: '' };
      if (args[0] === 'exec' && args[3] === 'casaos') return { code: 0, out: 'hello\n', err: '' };
      return undefined;
    };
    await built();
    expect(logged().filter(l => l.includes('pre-install'))).toEqual(['[PCS] Executing pre-install command...', '[PCS] pre-install stdout: hello', '[PCS] pre-install command completed']);
  }, 40_000);
});

describe.each(['docker', 'casaos'] as const)('NM135 a config file at a path the compose mounts from outside the folder of the bot (%s mode)', (mode) => {
  const TAG = mode === 'casaos' ? '[PCS]' : '[Docker]';
  const P = '/app/config/app.yml';
  const OBJECT = `    volumes:\n      - type: bind\n        source: /etc/shared/app.yml\n        target: ${P}\n        read_only: true\n`;
  const SHORT = `    volumes:\n      - /etc/shared/app.yml:${P}:ro\n`;
  const FOLDER = '    volumes:\n      - /etc/shared:/app/config\n';
  const worker = (volumes: string) => `  worker:\n    image: redis:7\n${volumes}`;
  /** The source of the bind as the compose holds it, for the file configHostFile(P) names. */
  const source = () => `${mode === 'casaos' ? `${process.env.DATA_ROOT}/AppData/b1` : containerManager.hostBotDirFor('b1')}/.smdb-config${P}`;
  const own = { type: 'bind', get source() { return source(); }, target: P, read_only: true };
  const store = (body: string, over: { readOnly?: boolean; offered?: string } = {}) => {
    const { offered, ...rest } = over;
    configFileManager.setConfigFiles('b1', [{ path: P, body, ...(offered === undefined ? {} : { defaultHash: configFileManager.textHash(offered) }), ...rest }]);
  };
  const call = async (router: unknown, method: 'get' | 'put', route: string, id: string, body: unknown = {}): Promise<any> => {
    const layer = (router as any).stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
    const res: any = {};
    res.status = () => res;
    res.json = (b: unknown) => { res.body = b; return res; };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, query: {}, body }, res);
    return res.body;
  };
  const put = (files: unknown[]) => call(createBotRoutes({ clients: new Set() } as any), 'put', '/:id/config', 'b1', { files });
  /** The bot's own folder, as the compose names it and on disk. */
  const base = () => source().slice(0, -`/.smdb-config${P}`.length);
  const hostBase = () => configHostFile(P).slice(0, -`/.smdb-config${P}`.length);
  const bot = (text: string, body = 'mine', over: { readOnly?: boolean; offered?: string } = {}) => {
    h.mode = mode;
    repoFile('docker-compose.yml', text);
    writeBot(false);
    store(body, over);
  };
  const build = () => containerManager.buildBot('b1');
  const refused = async (reason: string) => {
    const r = await build();
    expect(r.success).toBe(false);
    expect(r.error).toContain(`1 file(s) not delivered: ${P}.`);
    expect(logged()).toContain(`${TAG} Warning: config ${P} not bound: ${reason}`);
    expect(fs.existsSync(configHostFile(P))).toBe(false);
    expect(fs.existsSync(deployedCompose())).toBe(false);
  };

  it.each([
    ['the object form', OBJECT, () => ({ ...own })],
    ['the short form', SHORT, () => `${source()}:${P}:ro`],
  ] as const)('%s: the file of the user takes the place of the bind and keeps its read-only mode', async (_form, volumes, want) => {
    bot(compose(volumes));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([want()]);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
    expect(logged()).toContain(`${TAG} Bound config ${P} on service app in place of /etc/shared/app.yml`);
  }, 40_000);

  it.each([
    ['the object form', OBJECT.replace('        read_only: true\n', ''), () => ({ type: 'bind', source: source(), target: P })],
    ['the short form', SHORT.replace(':ro', ''), () => `${source()}:${P}`],
  ] as const)('%s: a writable bind stays writable', async (_form, volumes, want) => {
    bot(compose(volumes));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([want()]);
  }, 40_000);

  it('the mode the user chose wins over the one of the bind', async () => {
    bot(compose(OBJECT), 'mine', { readOnly: false });
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([{ ...own, read_only: false }]);
  }, 40_000);

  it('a Start after the build delivers a later edit and has no warning', async () => {
    bot(compose(SHORT));
    expect(await build()).toMatchObject({ success: true });
    store('edited');
    const r = await containerManager.startBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('edited');
    expect(logged().filter(l => l === '' || l.startsWith('[Config]'))).toEqual(['[Config] Re-applying 1 config file(s)']);
  }, 40_000);

  it('a file the bot changed since the build stays at a Start, and the log of the bot says so', async () => {
    bot(compose(SHORT));
    expect(await build()).toMatchObject({ success: true });
    fs.writeFileSync(configHostFile(P), 'written by the bot');
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('written by the bot');
    const kept = logged().filter(l => l.startsWith(`${TAG} Kept existing `));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain(` for config ${P}: it changed since the manager delivered it`);
  }, 40_000);

  it('a file that cannot be delivered refuses the build by name and leaves the compose as it was', async () => {
    bot(compose(OBJECT));
    fs.mkdirSync(path.dirname(configHostFile(P)), { recursive: true });
    fs.writeFileSync(configHostFile(P), 'written by someone else');
    const r = await build();
    expect(r.success).toBe(false);
    expect(r.error).toContain(`1 file(s) not delivered: ${P}.`);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('written by someone else');
    expect(fs.existsSync(deployedCompose())).toBe(false);
  }, 40_000);

  const KEPT = `[Config] Kept the mount of the compose for ${P}: the stored text is the repository's own`;
  const template = (text: string) => {
    fs.mkdirSync(path.join(h.repo, 'config'), { recursive: true });
    repoFile('config/app.example.yml', text);
  };

  it('a file that holds the text the wizard offered leaves the bind, also after the template in the repository changed', async () => {
    template('token: x\n');
    bot(compose(SHORT), 'token: x\n', { offered: 'token: x\n' });
    expect(await build()).toMatchObject({ success: true });
    template('token: y\n');
    for (let i = 0; i < 2; i++) {
      expect(services().app.volumes).toEqual([`/etc/shared/app.yml:${P}:ro`]);
      expect(fs.existsSync(configHostFile(P))).toBe(false);
      expect(logged()).toContain(KEPT);
      const r = await containerManager.startBot('b1');
      expect(r).toMatchObject({ success: true });
      expect(r.warning).toBeUndefined();
      expect(logged().filter(l => l.includes('Re-applying'))).toEqual([]);
      expect(await build()).toMatchObject({ success: true });
    }
    store('token: x\n', { readOnly: false });
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`/etc/shared/app.yml:${P}`]);
  }, 60_000);

  it('an edit of a file whose bind was left asks for a build, the build replaces the bind, and so does the way back', async () => {
    template('token: x\n');
    bot(compose(SHORT), 'token: x\n', { offered: 'token: x\n' });
    expect(await build()).toMatchObject({ success: true });
    expect(await put([{ path: P, body: 'token: x\n' }])).toMatchObject({ success: true, needsUpdate: false, mountsUnknown: false });
    expect(await put([{ path: P, body: 'token: mine\n' }])).toMatchObject({ success: true, needsUpdate: true });
    expect((await containerManager.startBot('b1')).warning).toContain(`config files not mounted yet (press Build, then Restart, to mount): ${P}`);
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`${source()}:${P}:ro`]);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('token: mine\n');
    expect(await put([{ path: P, body: 'token: again\n' }])).toMatchObject({ success: true, needsUpdate: false });
    expect(await put([{ path: P, body: 'token: x\n' }])).toMatchObject({ success: true, needsUpdate: true });
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`/etc/shared/app.yml:${P}:ro`]);
  }, 60_000);

  it.each([
    ['a changed default', 'lavamusic', 'application.yml', 'application.example.yml', 'plugins:\n  lavasrc:\n    sources:\n      spotify: true\n'],
    ['a dropped example row', 'open-ticket', 'general.jsonc', 'general.jsonc', '{\n  "token": "INSERT_BOT_TOKEN",\n  "globalAdmins": ["DISCORD_ROLE_ID"]\n}\n'],
  ])('a file the wizard offers with %s and the operator leaves as offered keeps the bind', async (_what, repo, name, shipped, raw) => {
    const url = h.url;
    h.url = `https://github.com/x/${repo}`;
    try {
      const target = `/app/config/${name}`;
      bot(compose(`    volumes:\n      - /etc/shared/own:${target}\n`));
      fs.mkdirSync(path.join(h.repo, 'config'), { recursive: true });
      repoFile(`config/${shipped}`, raw);
      const offered = (await call(createSourceRoutes({ clients: new Set() } as any), 'get', '/:id/envs', 'src1')).configFiles.find((f: any) => f.inContainerPath === target);
      expect(offered.rawBody).not.toBe(raw);
      const shown = (await call(createBotRoutes({ clients: new Set() } as any), 'get', '/:id/config', 'b1')).files.find((f: any) => f.path === target);
      expect(shown).toMatchObject({ body: offered.rawBody, defaultHash: offered.defaultHash });
      for (const defaultHash of [offered.defaultHash, undefined]) {
        configFileManager.setConfigFiles('b1', []);
        expect(await put([{ path: target, body: offered.rawBody, enabled: true, ...(defaultHash ? { defaultHash } : {}) }])).toMatchObject({ success: true });
        expect(await build()).toMatchObject({ success: true });
        expect(services().app.volumes).toEqual([`/etc/shared/own:${target}`]);
      }
    } finally { h.url = url; }
  }, 60_000);

  if (mode === 'docker') describe('the record of the text the repository offered, when config files are saved', () => {
    const hash = configFileManager.textHash;
    const OTHER = '/app/other.yml';
    const records = () => configFileManager.getConfigFiles('b1').map(f => [f.path, f.defaultHash]);
    beforeEach(() => {
      bot(compose(SHORT));
      configFileManager.setConfigFiles('b1', []);
      template('token: y\n');
    });

    it('a file saved with the record of an older text keeps it after the repository changed', async () => {
      expect(await put([{ path: P, body: 'mine', defaultHash: hash('token: x\n') }])).toMatchObject({ success: true });
      expect(records()).toEqual([[P, hash('token: x\n')]]);
    });

    it('a file saved without a record keeps the one stored for its path, also when the path is sent with spaces around it', async () => {
      store('token: x\n', { offered: 'token: x\n' });
      expect(await put([{ path: ` ${P} `, body: 'mine' }])).toMatchObject({ success: true });
      expect(records()).toEqual([[P, hash('token: x\n')]]);
    });

    it('a file with no record at all gets the text the repository has now, beside a file that has one', async () => {
      expect(await put([{ path: ` ${P} `, body: 'mine' }, { path: OTHER, body: 'b', defaultHash: hash('a') }])).toMatchObject({ success: true });
      expect(records()).toEqual([[P, hash('token: y\n')], [OTHER, hash('a')]]);
    });

    it.each([['an empty entry', null], ['an entry whose path is not text', { path: 5, body: 'x' }]])('%s is left out and the other file is saved', async (_what, entry) => {
      expect(await put([entry, { path: P, body: 'mine' }])).toMatchObject({ success: true });
      expect(records()).toEqual([[P, hash('token: y\n')]]);
    });

    it('a bot that runs a ready image gets no record from the repository of a source it was assigned', async () => {
      writeBot(false, { sourceType: 'docker-image', imageRef: 'x/y:1' });
      expect(await put([{ path: P, body: 'mine' }])).toMatchObject({ success: true });
      expect(records()).toEqual([[P, undefined]]);
    });
  });

  if (mode === 'docker') it('the wizard is told whether the compose mounts each config file read-only or writable', async () => {
    template('token: x\n');
    for (const name of ['rw', 'free']) repoFile(`config/${name}.example.yml`, 'a: 1\n');
    bot(compose(`    volumes:\n      - ./config/app.yml:${P}:ro\n      - ./config/rw.yml:/app/config/rw.yml\n`));
    const { configFiles } = await call(createSourceRoutes({ clients: new Set() } as any), 'get', '/:id/envs', 'src1');
    expect(Object.fromEntries(configFiles.map((f: any) => [f.inContainerPath, f.repoReadOnly]))).toEqual({ [P]: true, '/app/config/rw.yml': false, '/app/config/free.yml': undefined });
  }, 40_000);

  it('a bind on another service only: the bot gets the file and that bind is replaced', async () => {
    bot(compose(worker(SHORT)));
    expect(await build()).toMatchObject({ success: true });
    expect(services().worker.volumes).toEqual([`${source()}:${P}:ro`]);
    expect(services().app.volumes).toEqual([{ ...own }]);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
    expect(logged()).toEqual(expect.arrayContaining([
      `${TAG} Bound config ${P} on service app`, `${TAG} Bound config ${P} on service worker in place of /etc/shared/app.yml`,
    ]));
  }, 40_000);

  it('a bind on another service only, and the text the wizard offered: the bot gets the file, the bind stays, and an edit asks for a build', async () => {
    bot(compose(worker(SHORT)), 'token: x\n', { offered: 'token: x\n' });
    expect(await build()).toMatchObject({ success: true });
    expect(services().worker.volumes).toEqual([`/etc/shared/app.yml:${P}:ro`]);
    expect(services().app.volumes).toEqual([{ ...own }]);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('token: x\n');
    expect((await containerManager.startBot('b1')).warning).toBeUndefined();
    expect(await put([{ path: P, body: 'mine' }])).toMatchObject({ needsUpdate: true });
  }, 40_000);

  it('the bot binds the path from its own folder: its file is written, and the bind of another service from outside stays', async () => {
    bot(compose(`    volumes:\n      - ./app.yml:${P}\n${worker('    volumes:\n      - /etc/sidecar/app.yml:' + P + '\n')}`));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`${base()}/app.yml:${P}`]);
    expect(services().worker.volumes).toEqual([`/etc/sidecar/app.yml:${P}`]);
    expect(fs.readFileSync(path.join(hostBase(), 'app.yml'), 'utf-8')).toBe('mine');
    expect(logged()).toContain(`[Config] In the new compose, service worker still reads ${P} from /etc/sidecar/app.yml`);
    expect(await put([{ path: P, body: 'again' }])).toMatchObject({ needsUpdate: false });
  }, 40_000);

  it('the bot binds the path from outside and another service has another file from outside there: only the bind of the bot is replaced, and a Start writes the file of the bot', async () => {
    bot(compose(`${SHORT}${worker('    volumes:\n      - /etc/sidecar/app.yml:' + P + '\n')}`));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`${source()}:${P}:ro`]);
    expect(services().worker.volumes).toEqual([`/etc/sidecar/app.yml:${P}`]);
    expect(logged()).toContain(`[Config] In the new compose, service worker still reads ${P} from /etc/sidecar/app.yml`);
    store('edited');
    const r = await containerManager.startBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('edited');
  }, 40_000);

  const OWN_WORKER = worker(`    volumes:\n      - ./app.yml:${P}\n`);
  const workerFile = () => path.join(hostBase(), 'app.yml');

  it('the bot binds the path from outside and another service from the folder of the bot: a build and a Start write the text of the user for both', async () => {
    bot(compose(`${SHORT}${OWN_WORKER}`));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`${source()}:${P}:ro`]);
    expect(services().worker.volumes).toEqual([`${base()}/app.yml:${P}`]);
    expect([configHostFile(P), workerFile()].map(p => fs.readFileSync(p, 'utf-8'))).toEqual(['mine', 'mine']);
    expect(logged().filter(l => l.includes('still reads'))).toEqual([]);
    store('edited');
    const r = await containerManager.startBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    expect([configHostFile(P), workerFile()].map(p => fs.readFileSync(p, 'utf-8'))).toEqual(['edited', 'edited']);
  }, 40_000);

  it('the same two services and the text the wizard offered: the bind of the bot stays, and the file of the other service follows the stored text', async () => {
    bot(compose(`${SHORT}${OWN_WORKER}`), 'token: x\n', { offered: 'token: x\n' });
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`/etc/shared/app.yml:${P}:ro`]);
    expect(fs.existsSync(configHostFile(P))).toBe(false);
    expect(fs.readFileSync(workerFile(), 'utf-8')).toBe('token: x\n');
    expect((await containerManager.startBot('b1')).warning).toBeUndefined();
    expect(await build()).toMatchObject({ success: true });
    store('mine', { offered: 'token: x\n' });
    expect((await containerManager.startBot('b1')).warning).toContain(`config files not mounted yet (press Build, then Restart, to mount): ${P}`);
    expect(fs.readFileSync(workerFile(), 'utf-8')).toBe('mine');
  }, 40_000);

  it('the same two services and a file somebody else wrote for the other one: the build is refused by the name of the file', async () => {
    bot(compose(`${SHORT}${OWN_WORKER}`));
    repoFile('app.yml', 'template');
    fs.mkdirSync(hostBase(), { recursive: true });
    fs.writeFileSync(workerFile(), 'written by someone else');
    const r = await build();
    expect(r.success).toBe(false);
    expect(r.error).toContain(`1 file(s) not delivered: ${P}.`);
    expect(fs.readFileSync(workerFile(), 'utf-8')).toBe('written by someone else');
    expect(fs.existsSync(deployedCompose())).toBe(false);
  }, 40_000);

  it('the same two services, the text the wizard offered and a file somebody else wrote for the other one: the build and a Start keep that file and go on', async () => {
    bot(compose(`${SHORT}${OWN_WORKER}`), 'token: x\n', { offered: 'token: x\n' });
    fs.mkdirSync(hostBase(), { recursive: true });
    fs.writeFileSync(workerFile(), 'written by someone else');
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`/etc/shared/app.yml:${P}:ro`]);
    expect(services().worker.volumes).toEqual([`${base()}/app.yml:${P}`]);
    expect(logged().filter(l => l.startsWith(`${TAG} Kept existing`) && l.endsWith(`for config ${P}: it holds content the manager has no record of delivering`))).toHaveLength(1);
    const r = await containerManager.startBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    expect(fs.readFileSync(workerFile(), 'utf-8')).toBe('written by someone else');
  }, 40_000);

  describe('a source with .. in the middle', () => {
    const other = () => path.join(path.dirname(hostBase()), 'shared');
    const FORMS = [
      ['the object form', `    volumes:\n      - type: bind\n        source: $DATA_ROOT/AppData/b1/../shared/app.yml\n        target: ${P}\n`, (from: string) => ({ type: 'bind', source: from, target: P })],
      ['the short form', `    volumes:\n      - $DATA_ROOT/AppData/b1/../shared/app.yml:${P}\n`, (from: string) => `${from}:${P}`],
    ] as const;
    const otherFile = (there = true) => {
      fs.rmSync(other(), { recursive: true, force: true });
      if (!there) return;
      fs.mkdirSync(other(), { recursive: true });
      fs.writeFileSync(path.join(other(), 'app.yml'), 'of the other app');
    };
    const otherText = () => fs.readFileSync(path.join(other(), 'app.yml'), 'utf-8');

    it.each(FORMS)('%s: a source that leads to another folder is outside, an edited file replaces it, and the file there stays', async (_form, volumes, want) => {
      bot(compose(volumes));
      otherFile();
      expect(await build()).toMatchObject({ success: true });
      expect(services().app.volumes).toEqual([want(source())]);
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
      store('edited');
      expect((await containerManager.startBot('b1')).warning).toBeUndefined();
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('edited');
      expect(otherText()).toBe('of the other app');
    }, 40_000);

    it.each(FORMS)('%s: a file nobody edited keeps the bind while a file is there', async (_form, volumes, want) => {
      bot(compose(volumes), 'token: x\n', { offered: 'token: x\n' });
      otherFile();
      expect(await build()).toMatchObject({ success: true });
      expect(services().app.volumes).toEqual([want(`${base()}/../shared/app.yml`)]);
      expect((await containerManager.startBot('b1')).warning).toBeUndefined();
      expect(otherText()).toBe('of the other app');
      otherFile(false);
      expect(await build()).toMatchObject({ success: true });
      expect(services().app.volumes).toEqual([want(source())]);
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('token: x\n');
      expect(fs.existsSync(other())).toBe(false);
    }, 40_000);

    if (mode === 'docker') it('the manager has its data under another path than the host: a file nobody edited keeps the bind while the manager sees a file there', async () => {
      process.env.HOST_DATA_DIR = '/srv/smdb';
      try {
        bot(compose(`    volumes:\n      - ./conf/../../shared/app.yml:${P}\n`), 'token: x\n', { offered: 'token: x\n' });
        otherFile();
        expect(await build()).toMatchObject({ success: true });
        expect(services().app.volumes).toEqual([`/srv/smdb/bots/b1/conf/../../shared/app.yml:${P}`]);
        const r = await containerManager.startBot('b1');
        expect(r).toMatchObject({ success: true });
        expect(r.warning).toBeUndefined();
        otherFile(false);
        expect(await build()).toMatchObject({ success: true });
        expect(services().app.volumes).toEqual([`/srv/smdb/bots/b1/.smdb-config${P}:${P}`]);
        repoFile('docker-compose.yml', compose(worker(`    volumes:\n      - ./conf/../../shared/app.yml:${P}\n`)));
        otherFile();
        expect(await build()).toMatchObject({ success: true });
        expect(services().worker.volumes).toEqual([`/srv/smdb/bots/b1/conf/../../shared/app.yml:${P}`]);
      } finally { delete process.env.HOST_DATA_DIR; }
    }, 40_000);

    it('a source that leads back into the folder of the bot is its own, and the text is written there', async () => {
      bot(compose(`    volumes:\n      - $DATA_ROOT/AppData/b1/conf/../app.yml:${P}\n`));
      for (const body of ['mine', 'edited']) {
        store(body);
        expect(await build()).toMatchObject({ success: true });
        expect(services().app.volumes).toEqual([`${base()}/conf/../app.yml:${P}`]);
        expect(fs.readFileSync(path.join(hostBase(), 'app.yml'), 'utf-8')).toBe(body);
      }
    }, 40_000);
  });

  it.each([
    ['the object form', OBJECT.replace('/etc/shared/', '${CONFIG_DIR:-/etc/shared}/'), () => ({ ...own })],
    ['the short form', SHORT.replace('/etc/shared/', '${CONFIG_DIR:-/etc/shared}/'), () => `${source()}:${P}:ro`],
  ] as const)('%s: a source with a default for a variable is replaced and gets no second mount', async (_form, volumes, want) => {
    expect(volumes).toContain('${CONFIG_DIR:-/etc/shared}/app.yml');
    bot(compose(volumes));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([want()]);
    expect(logged()).toContain(`${TAG} Bound config ${P} on service app in place of \${CONFIG_DIR:-/etc/shared}/app.yml`);
  }, 40_000);

  it.each([
    ['the object form', OBJECT.replace('/etc/shared/', './${CONF_DIR:-conf}/'), () => ({ ...own }), () => ({ ...own, source: `${base()}/${'${CONF_DIR:-conf}'}/app.yml` })],
    ['the short form', SHORT.replace('/etc/shared/', './${CONF_DIR:-conf}/'), () => `${source()}:${P}:ro`, () => `${base()}/${'${CONF_DIR:-conf}'}/app.yml:${P}:ro`],
  ] as const)('%s: a source in the folder of the bot with a variable in it is replaced by an edited file and kept for one nobody edited, and nothing is made in a folder of the name of the variable', async (_form, volumes, want, kept) => {
    expect(volumes).toContain('./${CONF_DIR:-conf}/app.yml');
    bot(compose(volumes));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([want()]);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
    expect(logged()).toContain(`${TAG} Bound config ${P} on service app in place of ${base()}/${'${CONF_DIR:-conf}'}/app.yml`);
    const r = await containerManager.startBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    store('token: x\n', { offered: 'token: x\n' });
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([kept()]);
    expect(logged()).toContain(KEPT);
    expect(logged().filter(l => l.includes('No file is at'))).toEqual([]);
    expect(fs.readdirSync(hostBase()).filter(name => name.includes('$'))).toEqual([]);
  }, 40_000);

  it('a source with .. after a variable is one that only compose can tell: an edited file replaces it, and nothing is written where the text without the variable leads', async () => {
    bot(compose(`    volumes:\n      - ./${'${SUB:-}'}/../app.yml:${P}\n`));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`${source()}:${P}`]);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
    expect(fs.existsSync(path.join(hostBase(), 'app.yml'))).toBe(false);
  }, 40_000);

  it('a folder of the bot itself that holds the path: the log has no line on a folder from outside', async () => {
    bot(compose('    volumes:\n      - ./conf:/app/config\n'));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`${base()}/conf:/app/config`, { ...own }]);
    expect(logged().filter(l => l.includes('is mounted inside'))).toEqual([]);
  }, 40_000);

  // In docker mode such a source is moved into the bot's own folder before anything is delivered.
  if (mode === 'casaos') describe.each([['a file there', true], ['no file there', false]] as const)('the source is in the folder of another app, with %s', (_what, there) => {
    const shared = () => `${process.env.DATA_ROOT}/AppData/shared`;
    const VOLUMES = `    volumes:\n      - /DATA/AppData/shared/app.yml:${P}\n`;
    const otherApp = () => {
      fs.rmSync(shared(), { recursive: true, force: true });
      if (!there) return;
      fs.mkdirSync(shared(), { recursive: true });
      fs.writeFileSync(`${shared()}/app.yml`, 'of the other app');
    };
    const untouched = () => {
      expect(fs.existsSync(shared())).toBe(there);
      if (there) expect(fs.readFileSync(`${shared()}/app.yml`, 'utf-8')).toBe('of the other app');
    };
    const buildNamesMissing = async () => {
      expect(await build()).toMatchObject({ success: true });
      const line = `[PCS] No file is at ${shared()}/app.yml, which the compose mounts as the config file ${P}; nothing was created there`;
      expect(logged().includes(line)).toBe(!there);
    };

    it('an edited file replaces the bind, a Start delivers a later edit, and the other app keeps its folder', async () => {
      bot(compose(VOLUMES));
      otherApp();
      await buildNamesMissing();
      expect(services().app.volumes).toEqual([`${source()}:${P}`]);
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
      expect(logged()).toContain(`${TAG} Bound config ${P} on service app in place of ${shared()}/app.yml`);
      store('edited');
      const r = await containerManager.startBot('b1');
      expect(r).toMatchObject({ success: true });
      expect(r.warning).toBeUndefined();
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('edited');
      untouched();
    }, 40_000);

    if (!there) it('a file nobody edited is mounted from the folder of the bot, a Start delivers a later edit, and the bind is back once the other app has the file', async () => {
      bot(compose(VOLUMES), 'token: x\n', { offered: 'token: x\n' });
      otherApp();
      await buildNamesMissing();
      expect(services().app.volumes).toEqual([`${source()}:${P}`]);
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('token: x\n');
      expect(logged()).toContain(`${TAG} Bound config ${P} on service app in place of ${shared()}/app.yml`);
      expect(logged()).not.toContain(KEPT);
      expect((await containerManager.startBot('b1')).warning).toBeUndefined();
      expect(await put([{ path: P, body: 'mine' }])).toMatchObject({ success: true, needsUpdate: false });
      expect((await containerManager.stopBot('b1')).success).toBe(true);
      expect((await containerManager.startBot('b1')).warning).toBeUndefined();
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
      untouched();
      store('token: x\n', { offered: 'token: x\n' });
      fs.mkdirSync(shared(), { recursive: true });
      fs.writeFileSync(`${shared()}/app.yml`, 'of the other app');
      expect(await build()).toMatchObject({ success: true });
      expect(services().app.volumes).toEqual([`${shared()}/app.yml:${P}`]);
    }, 40_000);

    it('a file nobody edited and a bind on another service only: that bind stays while a file is there', async () => {
      bot(compose(worker(VOLUMES)), 'token: x\n', { offered: 'token: x\n' });
      otherApp();
      await buildNamesMissing();
      expect(services().worker.volumes).toEqual([`${there ? `${shared()}/app.yml` : source()}:${P}`]);
      expect(services().app.volumes).toEqual([{ ...own }]);
      expect(await put([{ path: P, body: 'mine' }])).toMatchObject({ success: true, needsUpdate: there });
      untouched();
    }, 40_000);

    it.each([
      ['turned off', () => configFileManager.setConfigFiles('b1', [{ path: P, body: 'mine', enabled: false }])],
      ['offered by the repository and never saved', () => { template('token: x\n'); configFileManager.setConfigFiles('b1', []); }],
    ])('a config file that is %s keeps the bind, and no folder is made in its place', async (_state, change) => {
      bot(compose(VOLUMES));
      change();
      otherApp();
      await buildNamesMissing();
      expect(services().app.volumes).toEqual([`${shared()}/app.yml:${P}`]);
      untouched();
    }, 40_000);

    if (there) it('a file nobody edited keeps the bind at a build and at a Start, and an edit is not written into the other app', async () => {
      bot(compose(VOLUMES), 'token: x\n', { offered: 'token: x\n' });
      otherApp();
      await buildNamesMissing();
      expect(services().app.volumes).toEqual([`${shared()}/app.yml:${P}`]);
      expect(fs.existsSync(configHostFile(P))).toBe(false);
      expect(logged()).toContain(KEPT);
      expect((await containerManager.startBot('b1')).warning).toBeUndefined();
      expect(await build()).toMatchObject({ success: true });
      store('mine', { offered: 'token: x\n' });
      expect((await containerManager.startBot('b1')).warning).toContain(`config files not mounted yet (press Build, then Restart, to mount): ${P}`);
      untouched();
    }, 40_000);

    it('the bot binds its whole folder too: a file nobody edited keeps the bind at a build and at a Start, and an edited one refuses the build by its name', async () => {
      bot(compose(`${VOLUMES}      - /DATA/AppData/$AppID:/app/data\n`), 'token: x\n', { offered: 'token: x\n' });
      otherApp();
      await buildNamesMissing();
      expect(services().app.volumes[0]).toBe(`${shared()}/app.yml:${P}`);
      expect(services().app.volumes).toHaveLength(2);
      expect(logged()).toContain(KEPT);
      expect((await containerManager.startBot('b1')).warning).toBeUndefined();
      expect(await put([{ path: P, body: 'mine' }])).toMatchObject({ success: true, needsUpdate: true });
      const r = await build();
      expect(r.success).toBe(false);
      expect(r.error).toContain(`1 file(s) not delivered: ${P}.`);
      expect(logged()).toContain(`[PCS] Warning: config ${P} not bound: its host file would sit inside a directory the compose already binds (the whole bot folder)`);
      untouched();
    }, 40_000);

    if (!there) it('a second stored file whose path holds the first one, on another service from the folder of the bot: the file nobody edited is still mounted from there', async () => {
      const D = '/app/config';
      bot(compose(`${VOLUMES}${worker(`    volumes:\n      - ./worker.yml:${D}\n`)}`));
      configFileManager.setConfigFiles('b1', [
        { path: P, body: 'token: x\n', defaultHash: configFileManager.textHash('token: x\n') },
        { path: D, body: 'of the worker' },
      ]);
      otherApp();
      await buildNamesMissing();
      expect(services().app.volumes).toEqual([`${source()}:${P}`]);
      expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('token: x\n');
      expect(fs.readFileSync(path.join(hostBase(), 'worker.yml'), 'utf-8')).toBe('of the worker');
      untouched();
    }, 40_000);

    it('a bind of another service is outside too: it stays, and the log names it', async () => {
      bot(compose(`    volumes:\n      - ./app.yml:${P}\n${worker(VOLUMES)}`));
      otherApp();
      await buildNamesMissing();
      expect(services().worker.volumes).toEqual([`${shared()}/app.yml:${P}`]);
      expect(fs.readFileSync(path.join(hostBase(), 'app.yml'), 'utf-8')).toBe('mine');
      expect(logged()).toContain(`[Config] In the new compose, service worker still reads ${P} from ${shared()}/app.yml`);
      untouched();
    }, 40_000);
  });

  it('two services with the same bind from outside: both get the file of the user', async () => {
    bot(compose(`${SHORT}${worker(OBJECT)}`));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([`${source()}:${P}:ro`]);
    expect(services().worker.volumes).toEqual([{ ...own }]);
    expect(logged()).toContain(`${TAG} Bound config ${P} on service app, worker in place of /etc/shared/app.yml`);
  }, 40_000);

  it('a folder that holds the path stays, the file is mounted over it, and the log says so', async () => {
    bot(compose(FOLDER));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual(['/etc/shared:/app/config', { ...own }]);
    expect(fs.readFileSync(configHostFile(P), 'utf-8')).toBe('mine');
    expect(logged()).toEqual(expect.arrayContaining([
      `${TAG} Bound config ${P} on service app`,
      `${TAG} Config ${P} is mounted inside /app/config, which the compose mounts from /etc/shared: a file of that name there is not read`,
    ]));
  }, 40_000);

  it('a named volume nearer to the path than the folder: the log has no such line', async () => {
    bot(compose('    volumes:\n      - /etc/shared:/app\n      - conf:/app/config\n').replace('x-casaos:', 'volumes:\n  conf: {}\nx-casaos:'));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual(['/etc/shared:/app', 'conf:/app/config', { ...own }]);
    expect(logged().filter(l => l.includes('is mounted inside'))).toEqual([]);
  }, 40_000);

  it('a folder that holds the path on another service: the log says that the service does not get the file', async () => {
    bot(compose(worker(FOLDER)));
    expect(await build()).toMatchObject({ success: true });
    expect(services().app.volumes).toEqual([{ ...own }]);
    expect(services().worker.volumes).toEqual(['/etc/shared:/app/config']);
    expect(logged()).toContain(`${TAG} Warning: service worker does not get config ${P}: it has /etc/shared mounted at /app/config, and the file is mounted on service app`);
  }, 40_000);

  it.each([
    ['the object form', `    volumes:\n      - type: volume\n        source: conf\n        target: ${P}\n`],
    ['the short form', `    volumes:\n      - conf:${P}\n`],
  ])('%s: a volume at the path itself refuses the build by the name of the file', async (_form, volumes) => {
    bot(compose(volumes).replace('x-casaos:', 'volumes:\n  conf: {}\nx-casaos:'));
    await refused('the compose already mounts a volume there');
  }, 40_000);

  it('a volume at the path on the bot refuses the build also when another service binds the path from outside', async () => {
    bot(compose(`    volumes:\n      - conf:${P}\n${worker(SHORT)}`).replace('x-casaos:', 'volumes:\n  conf: {}\nx-casaos:'));
    await refused('the compose already mounts a volume there');
  }, 40_000);

  it.each([['/etc/shared/', P], ['/etc/shared', `${P}/`]])('a folder at the path itself (%s:%s) refuses the build by the name of the file', async (from, to) => {
    bot(compose(`    volumes:\n      - ${from}:${to}\n`));
    await refused(`the compose already mounts ${from} there`);
  }, 40_000);

  it('a mount below the path refuses the build by the name of the file', async () => {
    bot(compose(`    volumes:\n      - /etc/shared:${P}/parts\n`));
    await refused(`the compose mounts ${P}/parts, and a file cannot hold that path`);
  }, 40_000);
});

describe('NM135 the source and the target of a volume in the short form', () => {
  it.each([
    ['/a:/b', '/a', '/b'], ['/a:/b:ro', '/a', '/b'], ['data:/b:rw,z', 'data', '/b'], ['C:/a:/b:ro', 'C:/a', '/b'], ['C:\\a:/b', 'C:\\a', '/b'], ['C:/a', 'C', '/a'],
    ['/a$$:/b}:ro', '/a$$', '/b}'],
    ['/a$${x:/b:ro', '/a$${x', '/b'],
    ['${A:-/x}/f:/b:ro', '${A:-/x}/f', '/b'], ['${A:-${B:-/x}}/f:/b', '${A:-${B:-/x}}/f', '/b'], ['/a:${T:-/b}/f:ro', '/a', '${T:-/b}/f'], ['C:/${A:-x}/f:/b', 'C:/${A:-x}/f', '/b'],
  ])('%s', (volume, source, dest) => {
    expect(pcs.splitDockerVolume(volume)).toEqual({ source, dest });
  });

  it.each(['/b', ':/b', '${A:-/b}'])('%s has no source', (volume) => {
    expect(pcs.splitDockerVolume(volume)).toBeNull();
  });
});

describe('NM135 the record of the mounts of a build', () => {
  const file = (body: string, over = {}) => ({ path: '/app/a.yml', body, defaultHash: configFileManager.textHash('x'), ...over });
  const built = configFileManager.mountKeys([file('x')], ['/app/a.yml']);

  it('an edit at a path bound from outside changes it, and a body that no longer decrypts is compared by its mode', () => {
    expect(configFileManager.mountsMatch(built, [file('x')])).toBe(true);
    expect(configFileManager.mountsMatch(built, [file('y')])).toBe(false);
    expect(configFileManager.mountsMatch(built, [file('')], ['/app/a.yml'])).toBe(true);
    expect(configFileManager.mountsMatch(built, [file('', { readOnly: true })], ['/app/a.yml'])).toBe(false);
    expect(configFileManager.mountsMatch(configFileManager.mountKeys([file('x')]), [file('y')])).toBe(true);
  });
});

describe('NM135 which mounts at the path of a config file belong to the bot', () => {
  const P = '/app/config/app.yml';
  const FOLDER = '/srv/b1';
  const text = (volumes: Record<string, unknown>) => JSON.stringify({ services: Object.fromEntries(Object.entries(volumes).map(([name, v]) => [name, { image: 'x', volumes: v }])) });
  const outside = (volumes: Record<string, unknown>, local = FOLDER) => [...pcs.outsideConfigBinds(text(volumes), [P], FOLDER, local)];
  const readers = (volumes: Record<string, unknown>, paths = [P]) => pcs.otherConfigReaders(text(volumes), paths, FOLDER);

  describe('the binds from outside that an edited file would replace', () => {
    it('two services with the same source, one of them the bot: the bot has the bind', () => {
      expect(outside({ app: [`/etc/a.yml:${P}`], worker: [`/etc/a.yml:${P}`] })).toEqual([[P, true]]);
    });

    it('another service has the path from the folder of the bot: none', () => {
      expect(outside({ app: [], worker: [`${FOLDER}/app.yml:${P}`], side: [`/etc/a.yml:${P}`] })).toEqual([]);
    });

    it('the bot has a volume at the path: none', () => {
      expect(outside({ app: [`conf:${P}`], worker: [`/etc/a.yml:${P}`] })).toEqual([]);
    });

    it('the bot has a volume with a dot in its name at the path: none', () => {
      expect(outside({ app: [`app.conf:${P}`] })).toEqual([]);
    });

    it('a file of a Windows folder is a bind from outside', () => {
      expect(outside({ app: [`C:/shared/app.yml:${P}`] })).toEqual([[P, true]]);
    });

    it('an entry in the object form without a type is a bind', () => {
      expect(outside({ app: [{ source: '/etc/a.yml', target: P }] })).toEqual([[P, true]]);
    });

    it('an entry in the object form without a source is no bind', () => {
      expect(outside({ app: [{ type: 'bind', target: P }] })).toEqual([]);
    });

    it('a $ in the name of the folder of the bot itself is no variable: a file in there is its own', () => {
      const folder = '/srv/a$b/b1';
      expect([...pcs.outsideConfigBinds(text({ app: [`${folder}/app.yml:${P}`] }), [P], folder)]).toEqual([]);
    });

    it('a source the manager may not look at is not called missing', () => {
      const local = path.join(h.dir, 'bots', 'b1');
      const volumes = { app: [`/srv/shared/app.yml:${P}`] };
      expect(outside(volumes, local)).toEqual([]);
      h.closedFile = path.join(h.dir, 'bots', 'shared', 'app.yml');
      expect(outside(volumes, local)).toEqual([[P, true]]);
    });
  });

  describe('the services that read another file at the path', () => {
    it('the bot and another service each have a file of their own in the folder of the bot: the other one is named', () => {
      expect(readers({ app: [`${FOLDER}/app.yml:${P}`], worker: [`${FOLDER}/worker.yml:${P}`] })).toEqual([`service worker still reads ${P} from ${FOLDER}/worker.yml`]);
    });

    it('another service has the file of the bot, written with a . in the path: no line', () => {
      expect(readers({ app: [`${FOLDER}/./app.yml:${P}`], worker: [`${FOLDER}/app.yml:${P}`] })).toEqual([]);
    });

    it('two other services have different files there and the bot has none: the one that does not get the text is named', () => {
      expect(readers({ app: [], worker: [`${FOLDER}/worker.yml:${P}`], side: [`${FOLDER}/side.yml:${P}`] })).toEqual([`service worker still reads ${P} from ${FOLDER}/worker.yml`]);
    });

    it('no config file: no line', () => {
      expect(readers({ app: [`/etc/a.yml:${P}`] }, [])).toEqual([]);
    });
  });

  describe('a build that mounts the file', () => {
    const source = () => `${process.env.DATA_ROOT}/AppData/b1/.smdb-config${P}`;
    const own = (read_only = true) => ({ type: 'bind', source: source(), target: P, read_only });
    const bind = (volumes: Record<string, unknown>, over: { readOnly?: boolean; repoText?: boolean } = {}) => {
      const lines: string[] = [];
      const report = pcs.newDeliveryReport();
      const built = JSON.parse(JSON.stringify(parse(pcs.addConfigFileBinds(text(volumes), 'b1', [{ path: P, ...over }], m => { lines.push(m); }, report))));
      expect(report.failed).toEqual([]);
      return { lines, volumes: Object.fromEntries(Object.entries<any>(built.services).map(([name, s]) => [name, s.volumes])) };
    };

    it('the bot has the path twice from outside: both entries take the file', () => {
      expect(bind({ app: [`/etc/a.yml:${P}`, `/etc/b.yml:${P}:ro`] })).toEqual({
        volumes: { app: [`${source()}:${P}`, `${source()}:${P}:ro`] },
        lines: [`[PCS] Bound config ${P} on service app in place of /etc/a.yml, /etc/b.yml`],
      });
    });

    it('a file with the text of the repository replaces the bind of the bot, and the one of another service stays', () => {
      expect(bind({ app: [`/etc/a.yml:${P}`], worker: [`/etc/a.yml:${P}`] }, { repoText: true })).toEqual({
        volumes: { app: [`${source()}:${P}`], worker: [`/etc/a.yml:${P}`] },
        lines: [`[PCS] Bound config ${P} on service app in place of /etc/a.yml`],
      });
    });

    it('a mount whose path only begins with the same text is no obstacle', () => {
      expect(bind({ app: [`/etc/a.yml:${P}.bak`] }).volumes).toEqual({ app: [`/etc/a.yml:${P}.bak`, own()] });
    });

    it('a volume written without a list stays beside the file', () => {
      expect(bind({ app: 'data:/data' }).volumes).toEqual({ app: ['data:/data', own()] });
    });

    it.each([[undefined, true], [true, true], [false, false]])('a new mount with read-only set to %s is read-only: %s', (readOnly, want) => {
      expect(bind({ app: [] }, { readOnly }).volumes).toEqual({ app: [own(want)] });
    });

    it('a service that has the folder around the path is told every service that gets the file', () => {
      expect(bind({ app: [], worker: [`/etc/a.yml:${P}`], side: ['/etc/shared:/app/config'] }).lines).toEqual([
        `[PCS] Bound config ${P} on service worker in place of /etc/a.yml`,
        `[PCS] Bound config ${P} on service app`,
        `[PCS] Warning: service side does not get config ${P}: it has /etc/shared mounted at /app/config, and the file is mounted on service app, worker`,
      ]);
    });

    it.each([
      ['/etc/shared/conf/..', '/etc/shared'], ['/etc/shared/.', '/etc/shared'], ['/etc/${SUB}/..', '/etc/${SUB}/..'],
    ])('the folder around the path is written %s: the line names %s', (written, named) => {
      expect(bind({ app: [`${written}:/app/config`] }).lines).toEqual([
        `[PCS] Bound config ${P} on service app`,
        `[PCS] Config ${P} is mounted inside /app/config, which the compose mounts from ${named}: a file of that name there is not read`,
      ]);
    });

    it('a service that has both the folder and the file mounted gets no line on the folder', () => {
      expect(bind({ app: ['/etc/shared:/app/config', `/etc/a.yml:${P}`] }).lines).toEqual([`[PCS] Bound config ${P} on service app in place of /etc/a.yml`]);
    });
  });

  describe('a Start that writes the text again', () => {
    const DELIVERED = `${FOLDER}/.smdb-config${P}:${P}`;
    const local = () => path.join(h.dir, 'nm135-start');
    const delivered = () => path.join(local(), '.smdb-config', P);
    const put = (file: string, body: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
    const start = (volumes: Record<string, unknown>, body: string) => {
      const lines: string[] = [];
      const report = pcs.redeliverDockerConfigFiles(text(volumes), local(), FOLDER, [{ path: P, body }], pcs.newDeliveryReport(), { [delivered()]: pcs.bodyHash('mine') }, m => { lines.push(m); });
      return { lines, failed: report.failed };
    };
    beforeEach(() => fs.rmSync(local(), { recursive: true, force: true }));

    it.each([
      ['once', [DELIVERED]],
      ['after a file of its own', [`${FOLDER}/app.yml:${P}`, DELIVERED]],
    ])('two services share the delivered file, which the bot has %s, and it was changed: the log says once that it stays', (_how, app) => {
      put(delivered(), 'written by the bot');
      expect(start({ app, worker: [DELIVERED] }, 'mine')).toEqual({ failed: [], lines: [`[Docker] Kept existing ${delivered()} for config ${P}: it changed since the manager delivered it`] });
      expect(fs.existsSync(path.join(local(), 'app.yml'))).toBe(false);
    });

    it('two files of one config path cannot be written: the path is reported once', () => {
      put(delivered(), 'written by the bot');
      put(path.join(local(), 'app.yml'), 'written by someone else');
      const r = start({ app: [DELIVERED], worker: [`${FOLDER}/app.yml:${P}`] }, 'edited');
      expect(r.failed).toEqual([P]);
      expect(r.lines).toHaveLength(2);
    });
  });
});

describe('NM86 the text of a build error', () => {
  const FAILED = 'Docker build failed with exit code 1: ';
  const buildError = (lines: string[]) => {
    fake.buildFail = () => lines.join('\n');
    return dockerClient.buildImage(h.repo, 'img:1').then(() => 'built', (e: Error) => e.message);
  };

  it('holds a command of up to 60 characters whole and cuts a longer one', async () => {
    const line = (command: string) => `process "${command}" did not complete successfully: exit code: 2`;
    expect(await buildError([line('/bin/sh -c npx tsc'), line('c'.repeat(60)), line('d'.repeat(61))]))
      .toBe(FAILED + [line('/bin/sh -c npx tsc'), line('c'.repeat(60)), line(`${'d'.repeat(60)}...`)].join('\n'));
  });

  it('leaves the Dockerfile excerpt out', async () => {
    expect(await buildError(['npm error one', '------', 'Dockerfile:9', 'docker/Dockerfile:9', 'Dockerfile.botmgr:12', '--------------------', '10 | CMD ["node"]', 'npm error two']))
      .toBe(`${FAILED}npm error one\nnpm error two`);
  });

  it('keeps the lines that only look like the Dockerfile excerpt', async () => {
    const kept = ['npm notice -----', '-----> Installing dependencies', 'failed to read docker/Dockerfile:9', 'Dockerfile:9: unknown instruction: RUNN', 'src/index.ts 12 | const x'];
    expect(await buildError(kept)).toBe(FAILED + kept.join('\n'));
  });

  it('is not cut at exactly 400 characters', async () => {
    const text = `${'a'.repeat(100)}\n${'b'.repeat(299)}`;
    expect(await buildError(text.split('\n'))).toBe(FAILED + text);
  });

  it('keeps the first line of the last 400 characters when they begin at a line start', async () => {
    const tail = ['b'.repeat(200), 'c'.repeat(199)];
    expect(await buildError(['a', ...tail])).toBe(FAILED + tail.join('\n'));
  });

  it('does not begin with an empty line when the last 400 characters begin at a line break', async () => {
    expect(await buildError(['a'.repeat(5), 'b'.repeat(399)])).toBe(FAILED + 'b'.repeat(399));
  });

  it('holds the last 60 lines of a build that printed more', async () => {
    const lines = Array.from({ length: 61 }, (_, i) => `l${i}`);
    expect(await buildError(lines)).toBe(FAILED + lines.slice(1).join('\n'));
  });

  it('is the exit code alone when the build printed nothing', async () => {
    expect(await buildError([])).toBe('Docker build failed with exit code 1');
  });
});

describe('NM133 instances.json cannot be saved or read while a Build runs', () => {
  const registryFile = path.join(h.dir, 'instances.json');
  /** The refusal of a change to instances.json while it does not read; the name of the kept copy differs per run. */
  const UNREAD = String.raw`The instance registry \(instances\.json\) cannot be read, so nothing was saved: a save would erase every bot it lists\. Repair or replace instances\.json \(the damaged bytes are kept beside it as instances\.json\.corrupt-[\w-]+\)\.`;
  /** The end of the error of a Build that this refusal stopped. */
  const ONCE = `${UNREAD}; the end of the build could not be recorded`;
  /** What the end of a Build cannot save then, after an entry that has the reason. */
  const UNSTAMPED = 'whether the build waits for Apply; the status';
  const breakRegistry = () => fs.writeFileSync(registryFile, '{ not json');
  /** Every save of instances.json that `when` picks is refused with ENOSPC. */
  const refuseSaves = (when: (b1: any) => boolean) => {
    const write = atomicFile.writeFileAtomic;
    return vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && when(JSON.parse(String(data)).instances.b1)) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
  };
  const urlNow = () => envManager.getEnvVars('b1').DATA_BACKEND_URL;
  const switched = async () => {
    await runningBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: '' });
  };

  it('a failed Build whose lane cannot be ended names that in its error', async () => {
    writeBot(false, { status: 'error', lane: { op: 'restart', id: 'old', wasRunning: true, startedAt: '2026-12-22T00:00:00.000Z', ended: true } });
    fake.buildFail = () => failure(TS_LINE);
    const write = atomicFile.writeFileAtomic;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && JSON.parse(String(data)).instances.b1.lane?.ended) throw new Error('ENOSPC');
      return write(file, data, ...rest);
    });
    let r: Awaited<ReturnType<typeof containerManager.buildBot>>;
    try {
      r = await containerManager.buildBot('b1');
    } finally {
      refused.mockRestore();
    }
    expect(r.success).toBe(false);
    expect(r.error).toContain(TS_LINE);
    expect(r.error!.endsWith('; the end of the build could not be recorded: ENOSPC'), r.error).toBe(true);
    expect(r.error!.split('could not be recorded')).toHaveLength(2);
  }, 40_000);

  it('a failed Build that added a database: the URL is blank again, the log says that the record could not be taken back, and the error that the end of the build could not be recorded', async () => {
    await switched();
    fake.buildFail = () => { breakRegistry(); return failure(TS_LINE); };
    const r = await containerManager.buildBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toContain(TS_LINE);
    expect(r.error).toMatch(new RegExp(`; the end of the build could not be recorded: ${UNREAD}$`));
    expect(urlNow()).toBe('');
    expect(logged().filter(l => l.includes('taken back'))).toEqual([expect.stringMatching(new RegExp(
      `^\\[Fleet\\] The build failed before its new database was added, and the database URL and record it had saved could not all be taken back \\(${UNREAD}\\)\\. Build again before the next Restart: until a build succeeds, DATA_BACKEND_URL can name a database that does not exist$`))]);
  }, 40_000);

  it('the record of a new database cannot be saved: the Build stops before it builds, and no URL stays', async () => {
    await switched();
    fake.extra = (_cmd, args) => {
      if (args[0] === 'volume' && args[1] === 'inspect') breakRegistry();
      return undefined;
    };
    const from = fake.calls.length;
    const r = await containerManager.buildBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(new RegExp(`^Error: ${ONCE}$`));
    expect(builds(from)).toEqual([]);
    expect(urlNow()).toBe('');
    expect(logged().filter(l => l.includes('taken back'))).toEqual([]);
  }, 40_000);

  it('neither the record of a new database can be saved nor its URL be put back: the log names the URL alone', async () => {
    await switched();
    fake.extra = (_cmd, args) => {
      if (args[0] === 'volume' && args[1] === 'inspect') breakRegistry();
      return undefined;
    };
    const refused = vi.spyOn(envManager, 'restoreStoredKeys').mockImplementation(() => { throw new Error('ENOSPC'); });
    try {
      expect((await containerManager.buildBot('b1')).success).toBe(false);
    } finally {
      refused.mockRestore();
    }
    expect(logged().filter(l => l.includes('taken back'))).toEqual(['[Fleet] The build failed before its new database was added, and the database URL it had saved could not be taken back (ENOSPC). Build again before the next Restart: until a build succeeds, DATA_BACKEND_URL can name a database that does not exist']);
  }, 40_000);

  it('casaos: the file stops reading while the image of a bot with a new database is built: the Build is good, and the compose and the URL name that database', async () => {
    h.mode = 'casaos';
    repoFile('docker-compose.yml', compose());
    await switched();
    fake.onBuild = breakRegistry;
    const r = await containerManager.buildBot('b1');
    expect(r).toEqual({ success: true, commit: h.head, warning: expect.stringMatching(new RegExp(`^The build completed, but its outcome could not be recorded: the built commit: ${UNREAD}; ${UNSTAMPED}; the end of the build could not be recorded$`)) });
    expect(urlNow()).toMatch(/^postgresql:/);
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toContain(new URL(urlNow()).password);
    expect(logged().filter(l => l.includes('taken back'))).toEqual([]);
  }, 40_000);

  it.each(['docker', 'casaos'] as const)('NM183 %s: the file stops reading before the storage of the other bots is checked: the Build fails for the file, the compose files stay, and no URL of the new database stays', async (mode) => {
    h.mode = mode;
    await switched();
    const files = () => [botCompose(), deployedCompose()].map(f => fs.readFileSync(f, 'utf-8'));
    const before = files();
    fake.onBuild = breakRegistry;
    const r = await containerManager.buildBot('b1');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Error: Storage shared with another bot: the storage of the compose about to be written could not be checked against other bots \(The instance registry \(instances\.json\) cannot be read, /);
    expect(files()).toEqual(before);
    expect(urlNow()).toBe('');
  }, 40_000);

  it("casaos: the Build fails, and the platform's compose has the new database and cannot be put back: its URL stays", async () => {
    h.mode = 'casaos';
    repoFile('docker-compose.yml', compose());
    writeBot(false);
    envManager.setEnvVars('b1', { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: '' });
    fake.onBuild = breakRegistry;
    h.keepFile = deployedCompose();
    const lift = refuseComposeWrites({ stuck: botCompose() });
    try {
      expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('EPERM') });
    } finally {
      lift();
    }
    expect(urlNow()).toMatch(/^postgresql:/);
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toContain(new URL(urlNow()).password);
    expect(logged().filter(l => l.includes('taken back'))).toEqual([]);
  }, 40_000);

  it.each(['docker', 'casaos'] as const)('a bot from an image (%s mode): the file stops reading just before the up of its Start, and the bot is started', async (mode) => {
    h.mode = mode;
    fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    const log = containerManager.getBotLogCollector('b1');
    const add = log.addLog.bind(log);
    const line = vi.spyOn(log, 'addLog').mockImplementation((message, type, key) => {
      if (message.startsWith('[Start] Starting containers')) breakRegistry();
      add(message, type, key);
    });
    let r: Awaited<ReturnType<typeof containerManager.startBot>>;
    try {
      r = await containerManager.startBot('b1');
    } finally {
      line.mockRestore();
    }
    expect(r.success, r.error).toBe(true);
    expect(r.warning).toMatch(new RegExp(`^The bot is running, but its status could not be recorded: ${UNREAD}`));
    expect(Object.values(fake.containers).find(c => c.service === 'bot')).toMatchObject({ image: 'example/bot:1', state: 'running' });
  }, 40_000);

  it('the file does not read from the status "building" on: the Build is made, and its answer names all that was not saved, with the reason once', async () => {
    writeBot(false);
    const log = containerManager.getBotLogCollector('b1');
    const add = log.addLog.bind(log);
    const line = vi.spyOn(log, 'addLog').mockImplementation((message, type, key) => {
      if (message.startsWith('[Build] Build process started')) breakRegistry();
      add(message, type, key);
    });
    const from = fake.calls.length;
    let r: Awaited<ReturnType<typeof containerManager.buildBot>>;
    try {
      r = await containerManager.buildBot('b1');
    } finally {
      line.mockRestore();
    }
    expect(r).toEqual({ success: true, commit: h.head, warning: expect.stringMatching(new RegExp(`^The build completed, but its outcome could not be recorded: what the build detected: ${UNREAD}; the web address; the built commit; ${UNSTAMPED}; the end of the build could not be recorded$`)) });
    expect(builds(from)).toHaveLength(1);
    expect(services().app.image).toMatch(/^b1-b1/);
  }, 40_000);

  it('the file no longer lists the bot from the status "building" on: the Build is made, and its answer has no warning', async () => {
    writeBot(false);
    const none = JSON.stringify({ instances: {} });
    const log = containerManager.getBotLogCollector('b1');
    const add = log.addLog.bind(log);
    const line = vi.spyOn(log, 'addLog').mockImplementation((message, type, key) => {
      if (message.startsWith('[Build] Build process started')) fs.writeFileSync(registryFile, none);
      add(message, type, key);
    });
    const from = fake.calls.length;
    let r: Awaited<ReturnType<typeof containerManager.buildBot>>;
    try {
      r = await containerManager.buildBot('b1');
    } finally {
      line.mockRestore();
    }
    expect(r).toEqual({ success: true, commit: h.head });
    expect(builds(from)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(registryFile, 'utf-8'))).toEqual({ instances: {}, goneWork: [{ botId: 'b1', name: 'B1', work: expect.objectContaining({ kind: 'build', outcome: 'good' }) }] });
  }, 40_000);

  it('the file does not read right after the lane is written, and the end cannot be saved: the answer calls it the end of the operation', async () => {
    writeBot(false);
    let laned = false;
    let blind = false;
    const { writeFileAtomic: write, storeFileState: read } = atomicFile;
    const refused = vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (!String(file).endsWith('instances.json')) return write(file, data, ...rest);
      const { lane } = JSON.parse(String(data)).instances.b1;
      if (laned && !lane) throw new Error('ENOSPC');
      write(file, data, ...rest);
      if (lane && !laned) laned = blind = true;
    });
    const unread = vi.spyOn(atomicFile, 'storeFileState').mockImplementation(file => {
      if (!blind || file !== registryFile) return read(file);
      blind = false;
      return { kind: 'broken', error: 'EIO' };
    });
    try {
      expect(await containerManager.buildBot('b1')).toEqual({ success: true, commit: h.head, warning: 'the end of the operation could not be recorded: ENOSPC' });
    } finally {
      refused.mockRestore();
      unread.mockRestore();
    }
  }, 40_000);

  it('the web address cannot be saved: the Build replaces the compose file, and its answer names the web address', async () => {
    await runningBot(false);
    const before = services().app.image;
    fake.onBuild = breakRegistry;
    expect(await containerManager.buildBot('b1')).toEqual({ success: true, commit: h.head, warning: expect.stringMatching(new RegExp(`^The build completed, but its outcome could not be recorded: the web address: ${UNREAD}; the built commit; ${UNSTAMPED}; the end of the build could not be recorded$`)) });
    expect(services().app.image).not.toBe(before);
  }, 40_000);

  it('the image of the database cannot be saved: the log says so, and the Build is good', async () => {
    writeBot();
    const refused = refuseSaves(b1 => b1.fleetDb?.image !== undefined);
    try {
      expect(await containerManager.buildBot('b1')).toEqual({ success: true, commit: h.head });
    } finally {
      refused.mockRestore();
    }
    expect(logged()).toContain(`[Database] The record of the database container ${DB} could not be updated: ENOSPC`);
    expect(Object.values(services()).find((s: any) => s.container_name === DB).image).toContain('@sha256:');
  }, 40_000);

  it('a bot from an image without its image name: the error stays when the status cannot be saved', async () => {
    writeBot(false, { status: 'error', sourceType: 'docker-image', sourceId: null, sourceUrl: null });
    const refused = refuseSaves(b1 => b1.status !== 'error');
    try {
      expect(await containerManager.buildBot('b1')).toEqual({ success: false, error: 'imageRef is required' });
    } finally {
      refused.mockRestore();
    }
  }, 40_000);

  it.each([
    ['git', 'docker'], ['git', 'casaos'], ['docker-image', 'docker'], ['docker-image', 'casaos'],
  ] as const)('a Start (%s bot, %s mode) whose status "starting" alone is refused: its answer says what was not recorded', async (sourceType, mode) => {
    h.mode = mode;
    fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
    writeBot(false, sourceType === 'git' ? {} : { sourceType, sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    const refused = refuseSaves(b1 => b1.status === 'starting');
    try {
      expect(await containerManager.startBot('b1')).toEqual({ success: true, warning: 'The bot is running, but the time of its start and the volumes of its compose could not be recorded: ENOSPC' });
    } finally {
      refused.mockRestore();
    }
    expect(stored().status).toBe('running');
  }, 40_000);

  it('the file does not read at the one moment the built commit is saved: the answer says that the commit is not recorded', async () => {
    writeBot(false);
    let good = '';
    let reads = 0;
    const head = vi.spyOn(sourceManager, 'readSourceHead').mockImplementation(async () => {
      if (++reads === 2) {
        good = fs.readFileSync(registryFile, 'utf-8');
        breakRegistry();
      }
      return h.head;
    });
    // The first failed read is logged once, and the file reads again from there.
    const error = vi.spyOn(console, 'error').mockImplementation((line) => {
      if (good && String(line).includes('Failed to load registry')) fs.writeFileSync(registryFile, good);
    });
    let r: Awaited<ReturnType<typeof containerManager.buildBot>>;
    try {
      r = await containerManager.buildBot('b1');
    } finally {
      head.mockRestore();
      error.mockRestore();
    }
    expect(r).toMatchObject({ success: true, warning: expect.stringMatching(/^The build completed, but its outcome could not be recorded: the built commit: The instance registry \(instances\.json\) cannot be read, so nothing was saved/) });
    expect(stored().lastBuiltCommit).toBeNull();
  }, 40_000);
});
