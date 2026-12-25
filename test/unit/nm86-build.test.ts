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
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null, keepFile: null as string | null };
});

// The one file named by h.keepFile cannot be removed.
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const rmSync: typeof real.rmSync = (p, options) => {
    if (h.keepFile !== null && p === h.keepFile) throw new Error('EBUSY');
    real.rmSync(p, options);
  };
  return { ...real, rmSync, default: { ...real, rmSync } };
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
    getSource: (id: string) => ({ id, url: 'https://reader:s3cret-token@github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import * as configFileManager from '../../src/config/configFileManager';
import * as atomicFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import * as envManager from '../../src/env/manager';
import * as sourceManager from '../../src/source/sourceManager';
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

beforeEach(() => { h.keepFile = null; reset(); });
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

  it("the platform's new file cannot be removed: the answer names it, and the next Start builds first, as it says", async () => {
    bot();
    h.keepFile = deployedCompose();
    expect(await buildRefused({ stuck: botCompose() })).toMatchObject({ success: false, error: `Error: EPERM; ${deployedCompose()} already has the version of this build and could not be removed (EBUSY), so the next Start builds the bot again first` });
    expect(state().bot).toBeNull();
    const image = services()[service].image;
    expect(logged()).not.toContain('[Build] No compose file found, running build first...');
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(logged()).toContain('[Build] No compose file found, running build first...');
    if (sourceType === 'git') expect(imageNow()).not.toBe(image);
    expect(imageNow()).toBe(services()[service].image);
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
  const built = async (mode: 'docker' | 'casaos') => {
    h.mode = mode;
    fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
    writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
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

  it('casaos: a bind of the repository from outside the folder of the app keeps its mode', async () => {
    h.mode = 'casaos';
    repoFile('docker-compose.yml', compose('    volumes:\n      - type: bind\n        source: /etc/shared/app.yml\n        target: /app/app.yml\n'));
    writeBot(false);
    configFileManager.setConfigFiles('b1', [{ path: '/app/app.yml', body: 'mine', readOnly: true }]);
    await built();
    expect(services().app.volumes).toEqual([{ type: 'bind', source: '/etc/shared/app.yml', target: '/app/app.yml' }]);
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
    await switched();
    fake.onBuild = breakRegistry;
    const r = await containerManager.buildBot('b1');
    expect(r).toEqual({ success: true, commit: h.head, warning: expect.stringMatching(new RegExp(`^The build completed, but its outcome could not be recorded: the built commit: ${UNREAD}; ${UNSTAMPED}; the end of the build could not be recorded$`)) });
    expect(urlNow()).toMatch(/^postgresql:/);
    expect(fs.readFileSync(deployedCompose(), 'utf-8')).toContain(new URL(urlNow()).password);
    expect(logged().filter(l => l.includes('taken back'))).toEqual([]);
  }, 40_000);

  it("casaos: the Build fails, and the platform's compose has the new database and cannot be put back: its URL stays", async () => {
    h.mode = 'casaos';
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
