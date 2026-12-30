import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-14, cases 1 to 11 and 84: the text of a settings file that a running bot does not have yet. The real
// containerManager, routes and stores run over nm72-fake.ts, whose compose up leaves the unchanged container of an
// app that the manager did not build.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-14-files-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null };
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
  const fetchSourceHeld = async () => ({ hasUpdates: false, behindBy: 0 });
  return {
    ...real,
    getSource: (id: string) => ({ id, url: 'https://github.com/x/fully-modular-discord-bot', branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    isSourceCloned: () => true, getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
  };
});
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-nosave')).capsWithoutSaveOrder(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./migrate-fake')).dbLoginMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import * as fs from 'fs';
import * as path from 'path';
import * as configFileManager from '../../src/config/configFileManager';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { DB } from './nm72-bot';
import { composeCalls, fake } from './nm72-fake';
import { buildBench } from './nm86-bot';
import { cutBench } from './nm86-cut';

const { stored, configHostFile, repoFile, reset, writeBot, runningBot, online, touched, builtImages } = buildBench(h);
const disk = cutBench(h);

const LONG = 60_000;
const P = '/app/settings.json';
const UNSEEN = "can't confirm that the changed settings files are in use: docker did not answer";
const UNANSWERED = "Can't confirm whether the bot runs with the old settings files: docker did not answer. If it runs, Apply or Restart it to use the new ones.";
const UNRECORDED = 'It could not be recorded that the changed settings files wait, so Apply may not be offered: ENOSPC';
const registryFile = path.join(h.dir, 'instances.json');

type Kind = 'ready image' | 'no build target' | 'built';
type Files = Array<{ path: string; body: string; readOnly?: boolean; enabled?: boolean }>;
const text = (body: string): Files => [{ path: P, body }];
const store = (files: Files) => configFileManager.setConfigFiles('b1', files);
const print = () => configFileManager.filesFingerprint('b1');
const printOf = (body: string) => configFileManager.fingerprintOf(text(body) as configFileManager.BotConfigFile[]);
/** The app's container: its name and the number of its making. */
const app = () => {
  const [name, c] = Object.entries(fake.containers).find(([n, v]) => n !== DB && v.state === 'running') ?? [];
  return c ? `${name}-id${c.created}` : null;
};
const hostText = (p = P) => fs.readFileSync(configHostFile(p), 'utf-8');
const ups = (from: number) => composeCalls(from, 'up').length;
const stops = (from: number) => touched(from).filter(c => !c.startsWith('up')).length;
const noRecord = () => expect(stored()).not.toHaveProperty('filesInUse');
const isStale = (container: string | null) => expect(stored().filesInUse).toEqual({ stale: true, container });
const outcome = () => ({ outcome: stored().lastWork.outcome, text: stored().lastWork.text as string });

const router: any = createBotRoutes({ clients: new Set() } as any);
async function put(files: Files): Promise<any> {
  const layer = router.stack.find((l: any) => l.route?.path === '/:id/config' && l.route.methods.put);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ params: { id: 'b1' }, query: {}, body: { files } }, res);
  expect(res.statusCode).toBe(200);
  return res.body;
}
const apply = () => containerManager.startBot('b1', { apply: true });
const logged = () => containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);
/** Runs once a start has begun and looked for the app, before it writes the settings files. */
function beforeDelivery(run: () => void): void {
  const log = containerManager.getBotLogCollector('b1');
  const add = log.addLog.bind(log);
  vi.spyOn(log, 'addLog').mockImplementation((message, type, key) => {
    add(message, type, key);
    if (message === '[Start] Starting B1...') run();
  });
}
/** The image the manager built is gone, so that the next start builds; `builds` are the builds since. */
function loseBuiltImage(): { builds: number } {
  const seen = { builds: 0 };
  for (const name of builtImages()) delete fake.images[name];
  fake.onBuild = () => { seen.builds++; };
  return seen;
}

/** b1 built, started and online with these settings files; without a build target it has a managed database. */
async function running(kind: Kind, files: Files = text('A')): Promise<void> {
  if (kind === 'ready image') writeBot(false, { sourceType: 'docker-image', sourceId: null, sourceUrl: null, imageRef: 'example/bot:1' });
  else {
    if (kind === 'no build target') repoFile('docker-compose.yml', 'services:\n  app:\n    image: example/bot:1\n');
    writeBot(kind === 'no build target');
  }
  store(files);
  await runningBot(kind === 'no build target');
  expect(app()).not.toBeNull();
}

/** Every lane the registry was given, once each. */
let lanes: string[] = [];
let refuse: null | ((b1: any) => boolean) = null;

beforeEach(() => {
  reset();
  fake.images['example/bot:1'] = { id: 'sha256:example', digests: [] };
  for (const left of ['work-logs', 'active-ops.json']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  disk.forgetCut();
  lanes = [];
  refuse = null;
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
  const write = storeFile.writeFileAtomic;
  vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    if (String(file) === registryFile) {
      const b1 = JSON.parse(String(data)).instances.b1;
      if (refuse?.(b1)) throw new Error('ENOSPC');
      const lane = b1?.lane && `${b1.lane.op} ${b1.lane.id}`;
      if (lane && !lanes.includes(lane)) lanes.push(lane);
    }
    return write(file, data, ...rest);
  });
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
  disk.removeCut();
});

describe('M10-14 1 to 4: Apply of a changed text', () => {
  it.each([['ready image', 'docker'], ['ready image', 'casaos'], ['no build target', 'docker']] as const)('an app the manager did not build is restarted (%s, %s mode)', async (kind, mode) => {
    h.mode = mode;
    await running(kind);
    const before = app();
    const database = fake.containers[DB]?.created;
    expect(stored().filesInUse).toEqual({ container: before, print: print() });
    expect(await put(text('B'))).toEqual({ success: true, needsUpdate: false, mountsUnknown: false, notApplied: true });
    expect(stored().pendingApply).toBe(true);
    lanes = [];
    const from = fake.calls.length;
    const r = await apply();
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    for (const inner of ['applied', 'stopped', 'filesUnseen']) expect(r).not.toHaveProperty(inner);
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(before);
    expect(hostText()).toBe('B');
    expect(fake.containers[DB]?.created).toBe(database);
    expect(database === undefined).toBe(kind === 'ready image');
    expect(ups(from)).toBeGreaterThan(1);
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
    expect(lanes).toEqual([expect.stringMatching(/^restart /)]);
    expect(stored().lane).toBeUndefined();
    expect(outcome().text).toMatch(/^The waiting change was applied to B1\./);
    expect(stored().lastWork.steps.filter((s: any) => s.id !== 'online').map((s: any) => `${s.id}:${s.state}`)).toEqual(['start:done']);
  }, LONG);

  it('a built app is replaced by the one up, and nothing is stopped', async () => {
    await running('built');
    const before = app();
    await put(text('B'));
    lanes = [];
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    expect({ ups: ups(from), stops: stops(from), lanes }).toEqual({ ups: 1, stops: 0, lanes: [] });
    expect(app()).not.toBe(before);
    expect(hostText()).toBe('B');
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);

  it('docker silent after the up: nothing is stopped, the mark stays and the text claims nothing', async () => {
    await running('ready image');
    const before = app();
    await put(text('B'));
    const from = fake.calls.length;
    fake.onUp = () => { fake.silent = ['ps']; };
    const r = await apply();
    fake.silent = [];
    expect(r).toMatchObject({ success: true, warning: UNSEEN });
    expect({ ups: ups(from), stops: stops(from) }).toEqual({ ups: 1, stops: 0 });
    expect(app()).toBe(before);
    expect(stored().pendingApply).toBe(true);
    isStale(before);
    expect(outcome().text).toContain("Can't confirm that the changed settings files are in use: docker did not answer.");
    expect(outcome().text).not.toContain('was applied');
  }, LONG);

  it('docker silent after the restart for the text: the mark stays and the outcome claims no applied change', async () => {
    await running('ready image');
    const before = app();
    await put(text('B'));
    let seen = 0;
    fake.onUp = () => { if (++seen === 2) fake.silent = ['ps']; };
    const r = await apply();
    fake.silent = [];
    expect(seen).toBe(2);
    expect(r).toEqual({ success: true, warning: UNSEEN, fenceRead: r.fenceRead });
    expect(app()).not.toBe(before);
    expect(stored().pendingApply).toBe(true);
    isStale(before);
    expect(outcome().text).toContain("Can't confirm that the changed settings files are in use: docker did not answer.");
    expect(outcome().text).not.toContain('was applied');
  }, LONG);

  it.each([['a mark stays', true], ['no mark is set', undefined]] as const)('docker silent before the up alone: whether the container is the one from before is not known, and %s', async (_what, mark) => {
    await running('ready image');
    const before = app();
    if (mark) await put(text('B'));
    await containerManager.stopBot('b1');
    if (!mark) store(text('B'));
    expect(stored().pendingApply).toBe(mark);
    fake.silent = ['ps'];
    fake.onUp = () => { fake.silent = []; };
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true, warning: UNSEEN });
    isStale(before);
    expect(stored().pendingApply).toBe(mark);
  }, LONG);

  it('a build inside a restart leaves the mark, and docker is silent after the up: the mark stands', async () => {
    await running('built');
    const before = app();
    await put(text('B'));
    const seen = loseBuiltImage();
    const marks: unknown[] = [];
    fake.onUp = () => { marks.push(stored().pendingApply); fake.silent = ['ps']; };
    const r = await containerManager.restartBot('b1');
    fake.silent = [];
    expect(r).toMatchObject({ success: true, warning: expect.stringContaining(UNSEEN) });
    expect({ builds: seen.builds, marks }).toEqual({ builds: 1, marks: [true] });
    expect(stored().pendingApply).toBe(true);
    isStale(before);
  }, LONG);

  it('a build inside a restart that docker answers: the start ends the mark', async () => {
    await running('built');
    await put(text('B'));
    const seen = loseBuiltImage();
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    expect(seen.builds).toBe(1);
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);

  it('a build that no start follows ends the mark of a bot that is down', async () => {
    await running('built');
    await put(text('B'));
    for (const [name, c] of Object.entries(fake.containers)) if (c.state === 'running') delete fake.containers[name];
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it.each([
    ['the build before the start of an order', () => containerManager.withExternalBotOp('b1', 'restart', () => containerManager.buildForStartInOp('b1', 'restart')), () => fs.rmSync(path.join(h.dir, 'bots', 'b1', 'docker-compose.yml'))],
    ['the build of an Update, whose start docker does not answer for,', () => containerManager.pullAndRebuild('b1'), () => { fake.onUp = () => { fake.silent = ['ps']; }; }],
  ] as Array<[string, () => Promise<any>, () => void]>)('%s leaves the mark of an app that went down', async (_what, run, prepare) => {
    await running('built');
    await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'debug' } });
    await containerManager.markPendingApplyIfRunning('b1');
    for (const [name, c] of Object.entries(fake.containers)) if (c.state === 'running') delete fake.containers[name];
    const seen = { builds: 0 };
    fake.onBuild = () => { seen.builds++; };
    prepare();
    await run();
    fake.silent = [];
    expect(seen.builds).toBe(1);
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('the same with a mark that a setting set, while the texts are those the app had: the mark stands', async () => {
    await running('built');
    await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'debug' } });
    await containerManager.markPendingApplyIfRunning('b1');
    const seen = loseBuiltImage();
    const marks: unknown[] = [];
    fake.onUp = () => { marks.push(stored().pendingApply); fake.silent = ['ps']; };
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    fake.silent = [];
    expect({ builds: seen.builds, marks }).toEqual({ builds: 1, marks: [true] });
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it.each([
    ['another text than the start delivered', 'A', 'B', true],
    ['the text the app had, after another one was delivered', 'B', 'A', true],
    ['nothing new, after another text than the app had was delivered,', 'B', 'B', undefined],
    ['nothing new', 'A', 'A', undefined],
  ] as const)('a stopped bot without a mark, docker silent after the up: %s saved during it', async (_what, delivered, saved, mark) => {
    await running('ready image');
    await containerManager.stopBot('b1');
    store(text(delivered));
    expect(stored().pendingApply).toBeUndefined();
    fake.onUp = () => { store(text(saved)); fake.silent = ['ps']; };
    const r = await containerManager.startBot('b1');
    fake.silent = [];
    expect(r).toMatchObject({ success: true, warning: UNSEEN });
    expect(hostText()).toBe(delivered);
    expect(stored().pendingApply).toBe(mark);
  }, LONG);

  it.each([['answers', []], ['is silent', ['ps']]] as Array<[string, string[]]>)('a text that is saved before the delivery and set back after it: the app has the delivered one and is marked (docker %s after the up)', async (what, silent) => {
    await running('ready image');
    await containerManager.stopBot('b1');
    const { filesInUse } = stored();
    beforeDelivery(() => store(text('B')));
    fake.onUp = () => { store(text('A')); fake.silent = silent; };
    const r = await containerManager.startBot('b1');
    fake.silent = [];
    expect(r).toMatchObject({ success: true });
    expect(hostText()).toBe('B');
    expect(stored().pendingApply).toBe(true);
    expect(stored().filesInUse).toEqual(what === 'answers' ? { container: app(), print: printOf('B') } : { stale: true, container: filesInUse.container });
    expect(printOf('B')).not.toBe(filesInUse.print);
  }, LONG);

  it('the first file of a bot whose app runs under the status error, saved before the delivery: the app that docker left is restarted for it', async () => {
    await running('ready image', []);
    await containerManager.buildBot('b1');
    const before = app();
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    reg.instances.b1.status = 'error';
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    beforeDelivery(() => store(text('A')));
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(configFileManager.getConfigFiles('b1')).toHaveLength(1);
    expect(app()).not.toBe(before);
  }, LONG);

  it('a start that fails after its up with the delivered text in the new container marks nothing', async () => {
    await running('ready image');
    await containerManager.stopBot('b1');
    store(text('B'));
    vi.spyOn(dockerClient, 'verifyComposeProjectRunning').mockImplementationOnce(async () => ({ allRunning: false, problems: ['another container ended'] }));
    expect(await containerManager.startBot('b1')).toMatchObject({ success: false });
    expect(app()).not.toBeNull();
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('a start that fails after its up keeps the mark, also when the new container has the text', async () => {
    await running('ready image');
    await put(text('B'));
    vi.spyOn(dockerClient, 'verifyComposeProjectRunning').mockImplementationOnce(async () => ({ allRunning: false, problems: ['another container ended'] }));
    await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'debug' } });
    expect(await apply()).toMatchObject({ success: false });
    expect(app()).not.toBeNull();
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it.each(['the start succeeds', 'the start fails'])('a mark that cannot be saved while a text waits is told (%s)', async (how) => {
    await running('ready image');
    await containerManager.stopBot('b1');
    fake.onUp = () => store(text('B'));
    refuse = b1 => b1.pendingApply === true;
    const fails = how === 'the start fails';
    if (fails) vi.spyOn(dockerClient, 'verifyComposeProjectRunning').mockImplementationOnce(async () => ({ allRunning: false, problems: ['another container ended'] }));
    const r = await containerManager.startBot('b1');
    expect(r.success).toBe(!fails);
    if (!fails) expect(r.warning).toBe(UNRECORDED);
    expect(logged()).toContain(`[Start] ${UNRECORDED}`);
    expect(logged().join(' ')).not.toContain('The deployed build is applied');
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it.each([
    ['ready image', 'text', 'files'], ['built', 'text', 'files'], ['built', 'setting', 'build'], ['ready image', 'setting', 'settings'], ['no build target', 'setting', 'settings'],
  ] as const)('the first line of an Apply says what is applied (%s, a changed %s)', async (kind, change, says) => {
    await running(kind);
    if (change === 'text') await put(text('B'));
    else {
      await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'debug' } });
      await containerManager.markPendingApplyIfRunning('b1');
    }
    expect(await apply()).toMatchObject({ success: true });
    expect(logged().filter(line => line.startsWith('[Start] Applying'))).toEqual([{
      files: '[Start] Applying the changed settings files, and anything else that waits, to the running project; the app reads them when it starts again',
      build: '[Start] Applying the last build to the running project; the containers of the services the manager built are recreated, and any other container of the app whose definition changed',
      settings: '[Start] Applying the saved settings, and the image that the compose file names, to the running project; the containers whose definition or image changed are recreated',
    }[says]]);
  }, LONG);

  it.each([['answers', []], ['is silent', ['ps']]] as Array<[string, string[]]>)('a start that fails after its up, with a file saved during it: the app runs without the text and is marked (docker %s)', async (_what, silent) => {
    await running('ready image');
    await containerManager.stopBot('b1');
    fake.onUp = () => store(text('B'));
    vi.spyOn(dockerClient, 'verifyComposeProjectRunning').mockImplementationOnce(async () => {
      fake.silent = silent;
      return { allRunning: false, problems: ['another container ended'] };
    });
    const r = await containerManager.startBot('b1');
    fake.silent = [];
    expect(r).toMatchObject({ success: false, error: expect.stringContaining('another container ended') });
    expect(app()).not.toBeNull();
    expect(hostText()).toBe('A');
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('a bot without settings files is not asked for them, also when docker is silent', async () => {
    await running('ready image', []);
    await containerManager.stopBot('b1');
    fake.onUp = () => { fake.silent = ['ps']; };
    const r = await containerManager.startBot('b1');
    expect(r).toMatchObject({ success: true });
    expect(r.warning).toBeUndefined();
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toBeUndefined();
  }, LONG);

  it('a changed setting beside the text: the up replaces the container, and no restart follows', async () => {
    await running('ready image');
    const before = app();
    await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'debug' } });
    await put(text('B'));
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    expect({ ups: ups(from), stops: stops(from) }).toEqual({ ups: 1, stops: 0 });
    expect(app()).not.toBe(before);
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);

  it('an app that runs while its status reads error is restarted by a Start too', async () => {
    await running('ready image');
    const before = app();
    store(text('B'));
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    reg.instances.b1.status = 'error';
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(app()).not.toBe(before);
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);
});

describe('M10-14 5 to 7: what waits', () => {
  it('a file saved while the start runs, after the delivery, still waits', async () => {
    await running('built');
    await put(text('B'));
    fake.onUp = () => store(text('C'));
    expect(await apply()).toMatchObject({ success: true });
    expect(hostText()).toBe('B');
    expect(stored().pendingApply).toBe(true);
    expect(stored().filesInUse.container).toBe(app());
    expect(stored().filesInUse.print).not.toBe(print());
  }, LONG);

  it('the first file of a bot, saved while its start runs, waits', async () => {
    await running('built', []);
    await containerManager.stopBot('b1');
    fake.onUp = () => store(text('A'));
    const r = await containerManager.startBot('b1');
    expect(r.warning ?? '').not.toContain('docker did not answer');
    expect(stored().pendingApply).toBe(true);
    expect(stored().filesInUse).toBeUndefined();
  }, LONG);

  it.each([
    ['the same text', text('A')],
    ['another mode', [{ path: P, body: 'A', readOnly: false }]],
    ['a file that is off', [...text('A'), { path: '/app/off.json', body: 'x', enabled: false }]],
  ] as Array<[string, Files]>)('a save of %s marks nothing', async (_what, files) => {
    await running('ready image');
    expect(await put(files)).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
  }, LONG);

  it('a save of the same text marks nothing on a bot whose record does not say what it started with, and another text does', async () => {
    await running('ready image');
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    delete reg.instances.b1.filesInUse;
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    expect(await put(text('A'))).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
    expect(await put(text('B'))).toMatchObject({ notApplied: true });
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('a save on a stopped bot marks nothing, and its next start uses the text', async () => {
    await running('ready image');
    await containerManager.stopBot('b1');
    expect(await put(text('B'))).not.toHaveProperty('notApplied');
    expect(stored().pendingApply).toBeUndefined();
    expect(await containerManager.startBot('b1')).toMatchObject({ success: true });
    expect(hostText()).toBe('B');
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);

  it('a text that is changed and changed back does not wait: Apply restarts nothing and ends the mark', async () => {
    await running('ready image');
    const before = app();
    expect(await put(text('B'))).toMatchObject({ notApplied: true });
    expect(await put(text('A'))).not.toHaveProperty('notApplied');
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    expect({ ups: ups(from), stops: stops(from) }).toEqual({ ups: 1, stops: 0 });
    expect(app()).toBe(before);
    expect(stored().pendingApply).toBeUndefined();
    expect(outcome().text).toMatch(/^The waiting change was applied to B1\./);
  }, LONG);

  it('docker silent at the save marks the text', async () => {
    await running('ready image');
    fake.silent = ['ps'];
    expect(await put(text('B'))).toEqual({ success: true, needsUpdate: false, mountsUnknown: false, notApplied: true, warning: UNANSWERED });
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  it('a mark that cannot be saved is told, and the file is stored', async () => {
    await running('ready image');
    refuse = b1 => b1.pendingApply === true;
    const body = await put(text('B'));
    expect(body).toMatchObject({ success: true, warning: 'Saved, but could not record that the running bot needs Apply or Restart to apply it: ENOSPC' });
    expect(body).not.toHaveProperty('notApplied');
    expect(configFileManager.getConfigFiles('b1')[0].body).toBe('B');
  }, LONG);

  it('docker silent at the save, and a mark that cannot be saved: the answer claims neither that the bot runs nor that Apply is offered', async () => {
    await running('ready image');
    fake.silent = ['ps'];
    refuse = b1 => b1.pendingApply === true;
    expect(await put(text('B'))).toEqual({
      success: true, needsUpdate: false, mountsUnknown: false,
      warning: "Can't confirm whether the bot runs with the old settings files: docker did not answer. It could not be recorded that the new ones may wait, so Apply may not be offered: ENOSPC. If the bot runs, Restart it to use them.",
    });
    expect(stored().pendingApply).toBeUndefined();
    expect(configFileManager.getConfigFiles('b1')[0].body).toBe('B');
  }, LONG);

  it.each(['built', 'ready image'] as const)('a file that is not delivered keeps the mark, and the record is stale (%s)', async (kind) => {
    await running(kind);
    const before = app();
    fs.writeFileSync(configHostFile(P), 'written by the bot');
    await put(text('B'));
    const r = await apply();
    expect(r).toMatchObject({ success: true, warning: expect.stringContaining(`config files (1 not delivered: ${P})`) });
    expect(app()).not.toBe(before);
    expect(stored().pendingApply).toBe(true);
    isStale(before);
    expect(outcome().text).toMatch(/^B1 was started\./);
    expect(outcome().text).not.toContain('was applied');
  }, LONG);

  it('a file without a mount is not in use either', async () => {
    await running('built');
    const before = app();
    await put([...text('A'), { path: '/app/new.json', body: 'x' }]);
    expect(await apply()).toMatchObject({ success: true, warning: expect.stringContaining('config files not mounted yet') });
    expect(stored().pendingApply).toBe(true);
    isStale(before);
  }, LONG);

  it('what the bot started with is in no answer', async () => {
    await running('ready image');
    expect(stored().filesInUse).toBeDefined();
    expect(containerManager.withoutRecordSecrets(containerManager.getBot('b1'))).not.toHaveProperty('filesInUse');
  }, LONG);
});

describe('M10-14 8 to 11: the restart for a text', () => {
  /** Docker refuses to remove or stop a container; `silent`: it answers no question from then on either. */
  const refuseStops = (silent = false) => {
    fake.extra = (_cmd, args) => {
      if (args[0] !== 'stop' && !(args[0] === 'compose' && ['down', 'rm', 'stop'].some(sub => args.includes(sub)))) return undefined;
      if (silent) fake.silent = ['ps'];
      return { code: 1, out: '', err: 'cannot stop' };
    };
  };

  it('its stop fails: the bot runs on, the lane is gone and the mark stays', async () => {
    await running('ready image');
    const before = app();
    await put(text('B'));
    refuseStops();
    const from = fake.calls.length;
    const r = await apply();
    expect(r).toEqual({ success: false, error: expect.stringContaining('The stop failed: 1 container of the project still run') });
    expect(ups(from)).toBe(1);
    expect(app()).toBe(before);
    expect(stored()).toMatchObject({ status: 'running', pendingApply: true });
    isStale(before);
    expect(stored().lane).toBeUndefined();
    expect(outcome()).toMatchObject({ outcome: 'bad', text: expect.stringMatching(/^The waiting change could not be applied to B1: The stop failed/) });
    expect(logged()).toContain("[Start] The apply failed; the bot's containers were left as they were, and the change still waits");
  }, LONG);

  it('docker does not say how its stop ended: the outcome claims neither', async () => {
    await running('ready image');
    await put(text('B'));
    refuseStops(true);
    expect((await apply()).success).toBe(false);
    fake.silent = [];
    expect(outcome()).toEqual({ outcome: 'unsure', text: "Can't confirm whether B1 still runs: docker did not answer while it was stopped to use its changed settings files." });
    expect(stored().pendingApply).toBe(true);
    const failed = logged().filter(line => line.startsWith('[Start] The apply failed'));
    expect(failed).toEqual(["[Start] The apply failed, and docker could not say whether the bot's containers still run"]);
  }, LONG);

  it('docker shows the same container after it: it is not tried a second time, and the outcome claims no restart', async () => {
    await running('ready image');
    const before = app();
    await put(text('B'));
    let asked = -1;
    // The removal does nothing, and the look after it gets no answer.
    fake.extra = (_cmd, args) => {
      if (args[0] === 'compose' && args.includes('down')) { asked = 0; return { code: 0, out: '', err: '' }; }
      return args[0] === 'ps' && asked >= 0 && asked++ === 0 ? { code: 1, out: '', err: 'no answer' } : undefined;
    };
    let seen = 0;
    fake.onUp = () => { if (++seen === 4) fake.upFail = /./; };
    expect(await apply()).toMatchObject({ success: false, error: expect.stringContaining('docker still shows the container from before') });
    expect(seen).toBe(2);
    expect(app()).toBe(before);
    expect(stored().pendingApply).toBe(true);
    expect(stored().lane).toBeUndefined();
    expect(outcome()).toMatchObject({ outcome: 'unsure', text: "Can't confirm that B1 was restarted: docker still shows the container from before." });
  }, LONG);

  it('its start fails: the lane is ended, the mark stays, and the next start of the manager does not restart the bot', async () => {
    await running('ready image');
    const before = app();
    await put(text('B'));
    let seen = 0;
    fake.onUp = () => { if (++seen === 2) fake.upFail = /./; };
    const r = await apply();
    expect(r).toMatchObject({ success: false, error: expect.stringContaining('compose up failed') });
    expect(app()).toBeNull();
    expect(stored()).toMatchObject({ pendingApply: true, lane: { op: 'restart', wasRunning: true, ended: true } });
    isStale(before);
    expect(outcome()).toMatchObject({ outcome: 'bad', text: expect.stringMatching(/^The waiting change could not be applied to B1: /) });
    Object.assign(fake, { onUp: null, upFail: null });
    const from = fake.calls.length;
    await disk.boot();
    await disk.idle();
    expect(ups(from)).toBe(0);
  }, LONG);

  it('a manager that stops between its stop and its start brings the bot back with the new text, once', async () => {
    await running('ready image');
    await put(text('B'));
    // The bench of the cut spies on the same function.
    vi.mocked(storeFile.writeFileAtomic).mockRestore();
    const lift = disk.beforeRecord(b1 => b1.lane?.op === 'restart' && b1.status === 'stopped');
    await apply();
    lift();
    disk.putBack();
    expect(app()).toBeNull();
    expect(stored()).toMatchObject({ pendingApply: true, lane: { op: 'restart', by: 'person' } });
    const from = fake.calls.length;
    await disk.boot();
    await disk.idle();
    expect(ups(from)).toBe(1);
    expect(app()).not.toBeNull();
    expect(hostText()).toBe('B');
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().lane).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
    expect(stored().lastWork).toMatchObject({ kind: 'restart', text: expect.stringMatching(/^B1 was restarted\./) });
  }, LONG);

  it('its lane is refused: nothing is stopped, the text is named as not applied and the mark stays', async () => {
    await running('ready image');
    const before = app();
    await put(text('B'));
    refuse = b1 => b1.lane?.op === 'restart';
    const from = fake.calls.length;
    const r = await apply();
    expect(r).toEqual({
      success: true, notApplied: ['the changed settings files (the bot has to restart to use them)'],
      warning: 'The bot is running, but these changes were not applied: the changed settings files (the bot has to restart to use them). That restart did not begin, because the manager could not record it: ENOSPC. Apply or Restart to retry',
    });
    expect({ ups: ups(from), stops: stops(from) }).toEqual({ ups: 1, stops: 0 });
    expect(app()).toBe(before);
    expect(stored().pendingApply).toBe(true);
    isStale(before);
    expect(outcome().text).not.toContain('was applied');
  }, LONG);

  it.each(['ready image', 'no build target'] as const)('an Update brings the text in under its own lane (%s)', async (kind) => {
    await running(kind);
    const before = app();
    await put(text('B'));
    lanes = [];
    const r = await containerManager.pullAndRebuild('b1');
    expect(r).toMatchObject({ success: true });
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(before);
    expect(hostText()).toBe('B');
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
    expect(lanes).toEqual([expect.stringMatching(/^update /)]);
    expect(stored().lastUpdate.result).toBe('updated');
    await online();
  }, LONG);
});

const REFUSED = 'config files (not written, because the manager could not record that they change: ENOSPC)';

describe('the record of the texts in use is stale before others are written to the host', () => {
  it.each([
    ['docker is silent after the up', () => { fake.onUp = () => { fake.silent = ['ps']; }; }],
    ['the lane of its restart is refused', () => { refuse = b1 => b1.lane?.op === 'restart'; }],
    ['the stop of its restart fails', () => {
      fake.extra = (_cmd, args) => (args[0] === 'stop' || (args[0] === 'compose' && ['down', 'rm', 'stop'].some(sub => args.includes(sub))) ? { code: 1, out: '', err: 'cannot stop' } : undefined);
    }],
  ] as Array<[string, () => void]>)('an Apply of a text whose end is no new container (%s): the text from before waits when it is saved again, and Apply restarts the app for it', async (_what, prepare) => {
    await running('ready image');
    const before = app();
    await put(text('B'));
    prepare();
    await apply();
    Object.assign(fake, { silent: [], onUp: null, extra: null });
    refuse = null;
    expect({ app: app(), host: hostText() }).toEqual({ app: before, host: 'B' });
    expect(await put(text('A'))).toMatchObject({ notApplied: true });
    expect(stored().pendingApply).toBe(true);
    expect(await apply()).toMatchObject({ success: true });
    expect(app()).not.toBe(before);
    expect(hostText()).toBe('A');
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);

  it.each(['docker', 'casaos'] as const)('the save that makes it stale is refused at a start: nothing is written, nothing is restarted for it, and the files are named as not applied (%s mode)', async (mode) => {
    h.mode = mode;
    await running('ready image');
    const before = app();
    const { filesInUse } = stored();
    await put(text('B'));
    refuse = b1 => b1.filesInUse?.stale;
    const from = fake.calls.length;
    const r = await apply();
    expect(r).toMatchObject({ success: true, notApplied: [REFUSED] });
    expect(outcome()).toEqual({ outcome: 'good', text: expect.stringMatching(/^B1 was started\./) });
    expect(outcome().text).not.toContain('was applied');
    expect({ app: app(), host: hostText(), stops: stops(from) }).toEqual({ app: before, host: 'A', stops: 0 });
    expect(stored()).toMatchObject({ pendingApply: true, filesInUse });
    refuse = null;
    expect(await apply()).toMatchObject({ success: true });
    expect(hostText()).toBe('B');
    expect(app()).not.toBe(before);
  }, LONG);

  const builds = [['ready image', 'docker'], ['ready image', 'casaos'], ['built', 'docker'], ['built', 'casaos']] as const;
  it.each(builds)('a build whose save of it is refused ends there, with the host as it was (%s, %s mode)', async (kind, mode) => {
    h.mode = mode;
    await running(kind);
    const { filesInUse } = stored();
    await put(text('B'));
    refuse = b1 => b1.filesInUse?.stale;
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: 'Error: The settings files were not written, because the manager could not record that they change: ENOSPC' });
    expect(hostText()).toBe('A');
    expect(stored().filesInUse).toEqual(filesInUse);
  }, LONG);

  it.each(builds)('a build with an unchanged text makes it stale as well, and the Apply after it ends with another container (%s, %s mode)', async (kind, mode) => {
    h.mode = mode;
    await running(kind);
    const before = app();
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    isStale(before);
    expect(app()).toBe(before);
    expect(stored().pendingApply).toBe(true);
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    expect(app()).not.toBe(before);
    expect(stops(from) > 0).toBe(kind === 'ready image');
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);
});

describe('every settings file is turned off while the record of the texts in use stands', () => {
  const off: Files = [{ path: P, body: 'A', enabled: false }];

  /** An app that started with the text, from a compose that binds the file itself and whose last build had every file off. */
  async function offAfterStart(): Promise<string | null> {
    repoFile('settings.json', 'template');
    repoFile('docker-compose.yml', 'services:\n  app:\n    image: example/bot:1\n    volumes:\n      - ./settings.json:/app/settings.json\n');
    writeBot();
    store(off);
    await runningBot();
    await put(text('A'));
    expect(await apply()).toMatchObject({ success: true });
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
    await put(off);
    expect(stored().pendingApply).toBe(true);
    return app();
  }

  it('docker silent after the restart: the mark stays and the outcome claims no applied change', async () => {
    await offAfterStart();
    let removed = false;
    fake.extra = (_cmd, args) => { removed ||= args[0] === 'compose' && args.includes('rm'); return undefined; };
    fake.onUp = () => { if (removed) fake.silent = ['ps']; };
    const r = await apply();
    fake.silent = [];
    expect(removed).toBe(true);
    expect(r).toMatchObject({ success: true, warning: expect.stringContaining(UNSEEN) });
    expect(stored().pendingApply).toBe(true);
    expect(stored().filesInUse).toMatchObject({ stale: true });
    expect(outcome().text).not.toContain('was applied');
  }, LONG);

  it('no build since the file was turned off: Apply restarts the app, and the mark stays for the mount that a build has to take away', async () => {
    await running('no build target');
    const before = app();
    await put(off);
    await containerManager.markPendingApplyIfRunning('b1');
    expect(await apply()).toMatchObject({ success: true, notApplied: ['config file mounts changed since the last build (press Build, then Restart)'] });
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(before);
    expect(stored().pendingApply).toBe(true);
    noRecord();
  }, LONG);
});

describe('the life of the record filesInUse (the table of fix6.md)', () => {
  const off: Files = [{ path: P, body: 'A', enabled: false }];
  const bound = () => fs.readFileSync(path.join(h.dir, h.mode === 'casaos' ? path.join('DATA', 'AppData', 'b1') : path.join('bots', 'b1'), 'settings.json'), 'utf-8');
  const loseApp = () => { for (const [name, c] of Object.entries(fake.containers)) if (c.state === 'running') delete fake.containers[name]; };
  const verified = (run: () => void, problems: string[] = []) => vi.spyOn(dockerClient, 'verifyComposeProjectRunning')
    .mockImplementationOnce(async () => { run(); return { allRunning: problems.length === 0, problems }; });
  const silentApply = async () => {
    fake.onUp = () => { fake.silent = ['ps']; };
    await apply();
    Object.assign(fake, { onUp: null, silent: [] });
  };
  /** The record and the mark as stored now; the app's container and the host's text beside them. */
  const now = () => {
    const { filesInUse: record, pendingApply } = stored();
    if (record?.print) expect(record).toEqual({ container: app(), print: printOf(bound()) });
    return { record: record === undefined ? 'absent' : record.stale ? 'stale' : 'valid', marked: pendingApply === true };
  };

  /** An app from a ready image whose compose binds the settings file itself, so that no change of a file replaces its container. */
  async function start(files: Files): Promise<void> {
    repoFile('settings.json', 'template');
    repoFile('docker-compose.yml', 'services:\n  app:\n    image: example/bot:1\n    volumes:\n      - ./settings.json:/app/settings.json\n');
    writeBot(false);
    store(files);
    await runningBot(false);
  }
  /** The app has A, the last build had the file off, and the file is off again. */
  async function startedThenOff(): Promise<void> {
    await start(off);
    await put(text('A'));
    expect(await apply()).toMatchObject({ success: true });
    await put(off);
  }

  type State = 'absent, no file on' | 'absent, a first text' | 'absent, another template' | 'valid, the same text' | 'valid, another text' | 'valid, every file off' | 'stale, a text' | 'stale, every file off';
  const states: Record<State, () => Promise<unknown>> = {
    'absent, no file on': () => start([]),
    'absent, a first text': async () => { await start([]); await put(text('A')); },
    'absent, another template': async () => { await start([]); repoFile('settings.json', 'template 2'); },
    'valid, the same text': () => start(text('A')),
    'valid, another text': async () => { await start(text('A')); await put(text('B')); },
    'valid, every file off': startedThenOff,
    'stale, a text': async () => { await start(text('A')); await put(text('B')); await silentApply(); },
    'stale, every file off': async () => { await startedThenOff(); await silentApply(); },
  };
  const all = Object.keys(states) as State[];
  /** The bot in this state and marked, with its app running. */
  async function reach(state: State): Promise<string> {
    await states[state]();
    await containerManager.markPendingApplyIfRunning('b1');
    expect(now()).toEqual({ record: state.split(',')[0], marked: true });
    return app()!;
  }
  /** What the delivery of a start leaves in each state. */
  const delivered: Record<State, string> = {
    'absent, no file on': 'absent', 'absent, a first text': 'stale', 'absent, another template': 'absent',
    'valid, the same text': 'valid', 'valid, another text': 'stale', 'valid, every file off': 'stale', 'stale, a text': 'stale', 'stale, every file off': 'stale',
  };
  /** The record after a start that delivered every file and saw a new container. */
  const inUse = (state: State) => (/no file|template|off/.test(state) ? 'absent' : 'valid');
  const unasked = (state: State) => delivered[state] === 'absent';
  const APPLIED = /^The waiting change was applied to B1\./;
  const LEFT = 'Not every waiting change was applied to B1. The bot is running, but these changes were not applied: ';
  const REPO_TEXT = `${LEFT}the repository's own text of ${P} (press Build, then Restart).`;
  /** Only a build mounts the first text of a bot, and only one puts the repository's text back over a file that was turned off: a start names that, and the mark stays. */
  const toBuild = (state: State) => (state === 'absent, a first text' ? LEFT : state.endsWith('off') ? REPO_TEXT : null);
  const toldAfter = (state: State) => {
    const left = toBuild(state);
    if (left) expect(outcome().text.startsWith(left), outcome().text).toBe(true);
    else expect(outcome().text).toMatch(APPLIED);
  };

  it.each(all)('%s: a start whose up brings a new container', async (state) => {
    const before = await reach(state);
    await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'debug' } });
    let atUp = null as string | null;
    fake.onUp = () => { const { filesInUse: r } = stored(); atUp = r === undefined ? 'absent' : r.stale ? 'stale' : 'valid'; };
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    expect({ atUp, stops: stops(from) }).toEqual({ atUp: delivered[state], stops: 0 });
    expect(app()).not.toBe(before);
    expect(now()).toEqual({ record: inUse(state), marked: toBuild(state) !== null });
    toldAfter(state);
  }, LONG);

  const sameContainer = async (state: State) => {
    const before = await reach(state);
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    const restarts = delivered[state] === 'stale';
    expect({ restarted: stops(from) > 0, another: app() !== before }).toEqual({ restarted: restarts, another: restarts });
    expect(now()).toEqual({ record: inUse(state), marked: toBuild(state) !== null });
    toldAfter(state);
  };
  it.each(all)('%s: a start whose up leaves the container goes on to the real restart for a stale record, and for no other', sameContainer, LONG);
  it.each(['valid, every file off', 'stale, every file off'] as State[])('%s: the same in CasaOS mode', async (state) => { h.mode = 'casaos'; await sameContainer(state); }, LONG);

  it.each(all)('%s: a start after which no app runs', async (state) => {
    await reach(state);
    verified(loseApp);
    expect(await apply()).toMatchObject({ success: true });
    const { filesInUse: record, pendingApply } = stored();
    expect(record === undefined ? 'absent' : record.stale ? 'stale' : 'valid').toBe(delivered[state]);
    expect(pendingApply === true).toBe(!unasked(state));
    expect(APPLIED.test(outcome().text)).toBe(unasked(state));
  }, LONG);

  it.each(all)('%s: a start for whose end docker is silent', async (state) => {
    const before = await reach(state);
    const from = fake.calls.length;
    fake.onUp = () => { fake.silent = ['ps']; };
    const r = await apply();
    fake.silent = [];
    expect(r.success).toBe(true);
    expect((r.warning ?? '').includes(UNSEEN)).toBe(!unasked(state));
    expect({ app: app(), stops: stops(from) }).toEqual({ app: before, stops: 0 });
    expect(now()).toEqual({ record: delivered[state], marked: !unasked(state) });
    expect(APPLIED.test(outcome().text)).toBe(unasked(state));
  }, LONG);

  it.each(all)('%s: a start that fails after its up', async (state) => {
    await reach(state);
    verified(() => {}, ['another container ended']);
    expect(await apply()).toMatchObject({ success: false });
    expect(now()).toEqual({ record: delivered[state], marked: true });
    expect(outcome().text).toMatch(/^The waiting change could not be applied to B1: /);
  }, LONG);

  const buildThenApply = async (state: State) => {
    const before = await reach(state);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    const stale = state !== 'absent, no file on';
    expect(app()).toBe(before);
    expect(now()).toEqual({ record: stale ? 'stale' : 'absent', marked: true });
    if (state === 'absent, another template') expect(bound()).toBe('template 2');
    if (state.endsWith('off')) expect(bound()).toBe('template');
    expect(await apply()).toMatchObject({ success: true });
    expect(app() !== before).toBe(stale);
    expect(now()).toEqual({ record: inUse(state), marked: false });
    expect(outcome().text).toMatch(APPLIED);
  };
  it.each(all)('%s: a build beside the running app, and the Apply after it', buildThenApply, LONG);
  it.each(['absent, another template', 'valid, every file off'] as State[])('%s: the same build in CasaOS mode', async (state) => { h.mode = 'casaos'; await buildThenApply(state); }, LONG);

  it('absent: a build that restores the text of a file that was turned off without a build', async () => {
    await startedThenOff();
    expect(await apply()).toMatchObject({ success: true });
    expect(now()).toEqual({ record: 'absent', marked: true });
    expect(outcome().text.startsWith(REPO_TEXT), outcome().text).toBe(true);
    expect(bound()).toBe('A');
    const before = app();
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(bound()).toBe('template');
    expect(now()).toEqual({ record: 'stale', marked: true });
    expect(await apply()).toMatchObject({ success: true });
    expect(app()).not.toBe(before);
    expect(now()).toEqual({ record: 'absent', marked: false });
  }, LONG);

  it.each(all)('%s: an Update', async (state) => {
    const before = await reach(state);
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    expect(app() !== before).toBe(state !== 'absent, no file on');
    expect(now()).toEqual({ record: inUse(state), marked: false });
    await online();
  }, LONG);

  it.each(['absent, a first text', 'valid, another text', 'valid, every file off'] as State[])('%s: the save that makes the record stale is refused at a start', async (state) => {
    const before = await reach(state);
    const host = bound();
    const { filesInUse: record } = stored();
    refuse = b1 => b1.filesInUse?.stale;
    const from = fake.calls.length;
    const r = await apply();
    expect(r).toMatchObject({ success: true, notApplied: expect.arrayContaining([REFUSED]) });
    expect({ app: app(), host: bound(), stops: stops(from) }).toEqual({ app: before, host, stops: 0 });
    expect(stored().filesInUse).toEqual(record);
    expect(stored().pendingApply).toBe(true);
    expect(outcome().text).not.toContain('was applied');
  }, LONG);

  it.each(['absent, a first text', 'absent, another template', 'valid, the same text', 'valid, another text', 'valid, every file off'] as State[])('%s: the save that makes the record stale is refused at a build', async (state) => {
    const before = await reach(state);
    const host = bound();
    const { filesInUse: record } = stored();
    refuse = b1 => b1.filesInUse?.stale;
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: false, error: expect.stringContaining('the manager could not record that they change: ENOSPC') });
    expect({ app: app(), host: bound() }).toEqual({ app: before, host });
    expect(stored().filesInUse).toEqual(record);
  }, LONG);

  it.each(['valid, the same text', 'valid, another text', 'valid, every file off', 'stale, a text', 'stale, every file off'] as State[])('%s: the save at the end of a start is refused', async (state) => {
    await reach(state);
    await containerManager.updateBot('b1', { envVars: { LOG_LEVEL: 'debug' } });
    const { filesInUse: record } = stored();
    refuse = b1 => !b1.filesInUse || (!b1.filesInUse.stale && b1.filesInUse.container !== record.container);
    expect(await apply()).toMatchObject({ success: true, warning: expect.stringContaining('ENOSPC') });
    expect(stored().filesInUse).toEqual(delivered[state] === 'valid' ? record : { stale: true, container: record.container });
    expect(stored().pendingApply).toBe(true);
  }, LONG);

  // The mark is taken off before the save, so that the save alone sets it.
  it.each([
    ['absent, no file on', 'a first text', text('A'), 'absent', true],
    ['absent, no file on', 'a file that is off', off, 'absent', false],
    ['valid, the same text', 'another text', text('B'), 'valid', true],
    ['valid, the same text', 'the same text', text('A'), 'valid', false],
    ['valid, the same text', 'every file off', off, 'valid', false],
    ['stale, a text', 'another text', text('C'), 'stale', true],
    ['stale, a text', 'the text the app had', text('A'), 'stale', true],
    ['stale, a text', 'the same text', text('B'), 'stale', true],
    ['stale, a text', 'every file off', off, 'stale', true],
    ['stale, every file off', 'the same', off, 'stale', true],
  ] as Array<[State, string, Files, string, boolean]>)('%s: a save of %s', async (state, _what, files, record, marks) => {
    await reach(state);
    const reg = JSON.parse(fs.readFileSync(registryFile, 'utf-8'));
    delete reg.instances.b1.pendingApply;
    fs.writeFileSync(registryFile, JSON.stringify(reg));
    expect((await put(files)).notApplied).toBe(marks ? true : undefined);
    expect(now()).toEqual({ record, marked: marks });
  }, LONG);

  it('stale, every file off: docker is silent at a save', async () => {
    await reach('stale, every file off');
    fake.silent = ['ps'];
    expect(await put(off)).toMatchObject({ notApplied: true, warning: UNANSWERED });
  }, LONG);

  it('stale, a text: a save while no app runs waits for nothing', async () => {
    await reach('stale, a text');
    loseApp();
    expect(await put(text('C'))).not.toHaveProperty('notApplied');
  }, LONG);

  it.each([['absent, no file on', false], ['stale, a text', true]] as Array<[State, boolean]>)('%s: a start that cannot read the stored files asks docker, and restarts the app only for a stale record', async (state, restarts) => {
    const before = await reach(state);
    fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'configFiles.json'), '{');
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true, notApplied: expect.arrayContaining(['config files (the config-file store cannot be read)']) });
    expect({ restarted: stops(from) > 0, another: app() !== before }).toEqual({ restarted: restarts, another: restarts });
    expect(stored().filesInUse?.stale).toBe(restarts ? true : undefined);
    expect(stored().pendingApply).toBe(true);
    expect(outcome().text).not.toContain('was applied');
  }, LONG);

  it('absent: a start that cannot read the stored files, docker silent after its up, claims no file in use', async () => {
    await reach('absent, no file on');
    fs.writeFileSync(path.join(h.dir, 'bots', 'b1', 'env', 'configFiles.json'), '{');
    fake.onUp = () => { fake.silent = ['ps']; };
    const r = await apply();
    fake.silent = [];
    expect(r).toMatchObject({ success: true, warning: expect.stringContaining(UNSEEN) });
  }, LONG);

  it('valid: a build that has no file to write makes the record stale (a ready image, its file turned off)', async () => {
    await running('ready image');
    const before = app();
    await put(off);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect(app()).toBe(before);
    isStale(before);
  }, LONG);

  const noThrough: Array<[string, () => void]> = [
    ['docker is silent after the up', () => { fake.onUp = () => { fake.silent = ['ps']; }; }],
    ['the lane of its restart is refused', () => { refuse = b1 => b1.lane?.op === 'restart'; }],
    ['the stop of its restart fails', () => {
      fake.extra = (_cmd, args) => (args[0] === 'stop' || (args[0] === 'compose' && ['down', 'rm', 'stop'].some(sub => args.includes(sub))) ? { code: 1, out: '', err: 'cannot stop' } : undefined);
    }],
    ['the up fails', () => { fake.upFail = /./; }],
  ];
  it.each(noThrough)('every settings file turned off, an Apply that does not get through (%s), then an Apply: the app is restarted', async (_what, prepare) => {
    await startedThenOff();
    const before = app();
    prepare();
    await apply();
    Object.assign(fake, { silent: [], onUp: null, extra: null, upFail: null });
    refuse = null;
    expect(app()).toBe(before);
    expect(now()).toEqual({ record: 'stale', marked: true });
    expect(outcome().text).not.toContain('was applied');
    expect(await apply()).toMatchObject({ success: true });
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(before);
    expect(now()).toEqual({ record: 'absent', marked: true });
    expect(outcome().text.startsWith(REPO_TEXT), outcome().text).toBe(true);
  }, LONG);

  it('every settings file turned off, a Build, then an Apply: the app is restarted', async () => {
    await start(text('A'));
    const before = app();
    await put(off);
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    expect({ app: app(), host: bound(), ...now() }).toEqual({ app: before, host: 'template', record: 'stale', marked: true });
    const from = fake.calls.length;
    expect(await apply()).toMatchObject({ success: true });
    expect(stops(from)).toBeGreaterThan(0);
    expect(app()).not.toBeNull();
    expect(app()).not.toBe(before);
    expect(now()).toEqual({ record: 'absent', marked: false });
    expect(outcome().text).toMatch(APPLIED);
  }, LONG);
});

describe('what a start says when its end could not be recorded, or no app runs', () => {
  const WAIT = 'It could not be recorded whether a change still waits, so Apply may be offered or missing wrongly';
  const APPLIED = 'The deployed build is applied, but that could not be recorded';
  const verify = (run: () => void, problems: string[] = []) => vi.spyOn(dockerClient, 'verifyComposeProjectRunning')
    .mockImplementationOnce(async () => { run(); return { allRunning: problems.length === 0, problems }; });
  const appGoes = () => { for (const [name, c] of Object.entries(fake.containers)) if (name !== DB && c.state === 'running') delete fake.containers[name]; };
  const breakRegistry = () => fs.writeFileSync(registryFile, '{');

  it('a failed start that could not write the .env file names that change, and no settings file', async () => {
    await running('ready image');
    await containerManager.stopBot('b1');
    const dotenv = path.join(h.dir, 'bots', 'b1', '.env');
    fs.rmSync(dotenv, { force: true });
    fs.mkdirSync(path.join(dotenv, 'full'), { recursive: true });
    refuse = b1 => b1.pendingApply === true;
    verify(() => {}, ['another container ended']);
    expect(await containerManager.startBot('b1')).toMatchObject({ success: false });
    const told = logged().filter(line => line.includes('could not be recorded'));
    expect(told).toEqual([expect.stringMatching(/^\[Start\] The changes listed as not applied could not be recorded as pending, so this instance may not offer to apply them: ENOSPC\. Not applied: the \.env file \(could not be written: /)]);
  }, LONG);

  it.each([
    ['a built app that docker shows', 'built', () => { refuse = b1 => !!b1.filesInUse?.print; }, APPLIED],
    ['a built app, docker silent', 'built', () => { verify(() => { breakRegistry(); fake.silent = ['ps']; }); }, WAIT],
    ['a built app that is gone', 'built', () => { verify(() => { breakRegistry(); appGoes(); }); }, WAIT],
    ['an app from a ready image', 'ready image', () => { refuse = b1 => !!b1.filesInUse?.print; }, WAIT],
  ] as Array<[string, Kind, () => void, string]>)('the save after a good start is refused: %s', async (_what, kind, prepare, says) => {
    await running(kind);
    await put(text('B'));
    await containerManager.stopBot('b1');
    prepare();
    const r = await containerManager.startBot('b1');
    fake.silent = [];
    expect(r.success).toBe(true);
    expect(r.warning).toContain(says);
    expect(r.warning).not.toContain(says === WAIT ? APPLIED : WAIT);
  }, LONG);

  it.each(['built', 'ready image'] as const)('docker shows no app after the good up of an Apply: the mark stands and the outcome claims no applied change (%s)', async (kind) => {
    await running(kind);
    await put(text('B'));
    // The app from a ready image is gone after the restart for its text.
    if (kind === 'ready image') verify(() => {});
    verify(appGoes);
    expect(await apply()).toMatchObject({ success: true });
    expect(app()).toBeNull();
    expect(stored().pendingApply).toBe(true);
    expect(outcome().text).not.toContain('was applied');
  }, LONG);
});

describe('the table of a start\'s end (fix6.md)', () => {
  type Any = '-';
  type Row = [app: containerManager.AppSeen, equal: boolean | Any, all: boolean | Any, left: boolean | Any, marked: boolean | Any, mark: boolean, waits: boolean, unseen: boolean];
  const apps: containerManager.AppSeen[] = ['another', 'same-in-use', 'same', 'none', 'silent', 'unasked'];
  // equal: the stored files have the fingerprint of the delivered ones. '-': either.
  const table: Row[] = [
    ['another', true, true, false, '-', false, false, false],
    ['another', true, true, true, '-', true, false, false],
    ['another', true, false, '-', '-', true, false, false],
    ['another', false, '-', '-', '-', true, true, false],
    ['same-in-use', true, true, false, '-', false, false, false],
    ['same-in-use', true, true, true, '-', true, false, false],
    ['same-in-use', true, false, '-', '-', true, false, false],
    ['same-in-use', false, '-', '-', '-', true, true, false],
    ['same', '-', '-', '-', '-', true, true, false],
    ['none', '-', true, false, false, false, false, false],
    ['none', '-', true, false, true, true, false, false],
    ['none', '-', true, true, '-', true, false, false],
    ['none', '-', false, '-', '-', true, false, false],
    ['silent', true, true, false, false, false, false, true],
    ['silent', true, true, false, true, true, false, true],
    ['silent', true, true, true, '-', true, false, true],
    ['silent', true, false, '-', '-', true, false, true],
    ['silent', false, '-', '-', '-', true, true, true],
    ['unasked', true, true, false, '-', false, false, false],
    ['unasked', true, true, true, '-', true, false, false],
  ];
  const both = [true, false];
  const every = apps.flatMap(app => both.flatMap(equal => both.flatMap(all => both.flatMap(left => both.map(marked => ({ app, equal, all, left, marked }))))))
    .filter(c => c.app !== 'unasked' || (c.equal && c.all));
  const fits = (row: Row, c: typeof every[number]) => row[0] === c.app && [c.equal, c.all, c.left, c.marked].every((v, i) => row[i + 1] === '-' || row[i + 1] === v);

  it.each(table)('%s: equal %s, all delivered %s, left out %s, marked %s', (...row) => {
    const covered = every.filter(c => fits(row, c));
    expect(covered.length).toBeGreaterThan(0);
    for (const { app: seen, equal, all, left, marked } of covered) {
      const delivered = seen === 'unasked' ? null : 'one';
      expect(containerManager.endOfStart({ app: seen, delivered, stored: equal ? delivered : 'other', all, left, marked })).toEqual({ mark: row[5], waits: row[6], unseen: row[7] });
    }
  });

  it('has one row for every combination', () => {
    expect(every.filter(c => table.filter(row => fits(row, c)).length !== 1)).toEqual([]);
    expect(every).toHaveLength(84);
  });
});

describe('M10-14 84: the save of what a container started with is refused', () => {
  it('a text that is set back to the one from before waits, and Apply brings it in', async () => {
    await running('ready image');
    const first = stored().filesInUse;
    await put(text('B'));
    refuse = b1 => !!b1.filesInUse?.print && b1.filesInUse.container !== first.container;
    expect(await apply()).toMatchObject({ success: true, warning: expect.stringContaining('ENOSPC') });
    refuse = null;
    const second = app();
    expect(second).not.toBe(first.container);
    expect(stored().pendingApply).toBe(true);
    isStale(first.container);
    expect(await put(text('A'))).toMatchObject({ notApplied: true });
    expect(await apply()).toMatchObject({ success: true });
    expect(app()).not.toBe(second);
    expect(hostText()).toBe('A');
    expect(stored().pendingApply).toBeUndefined();
    expect(stored().filesInUse).toEqual({ container: app(), print: print() });
  }, LONG);
});
