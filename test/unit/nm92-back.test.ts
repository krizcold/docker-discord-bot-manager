import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM92: a new version that was started and does not say that it is online is replaced by the version that ran before,
// built again from its commit.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm92-back-'));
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
import * as envManager from '../../src/env/manager';
import * as botReport from '../../src/instance/botReport';
import { updateStatus } from '../../src/instance/updateOutcome';
import * as sourceManager from '../../src/source/sourceManager';
import { updateCheck } from '../../src/webui/routes/hooks';
import { fake } from './nm72-fake';
import { D_REF, DB } from './nm72-bot';
import { git, goingBackBench, Says, schedulerTick } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, services, botCompose, commits, makeOrigin, moveOrigin, onlineBot, cloneHead, cloneBranch, app, runs, upsOfApp, builtCommits, builtImages, patchRecord, reachOrigin, botSays, quiet, checking } = bench;

const CRASHED = 'it crashed 3 times in 5 minutes. Last error: boom.';
const LINE = "src/index.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";
const PUSH = 'Push a fix, then press Update.';
const RUNS = "The bot's container runs.";
const UNKNOWN = "Can't confirm whether the bot runs: docker did not answer.";
const CHECK = containerManager.UPDATE_CHECK;
const LONG = 60_000;
const short = (commit: string) => commit.slice(0, 7);
const notOnline = (reason = 'it crashed 3 times in 5 minutes. Last error: boom') => `The new version ${short(commits.to)} did not come online (${reason}).`;
const before = () => `The version from before, ${short(commits.from)},`;
const wentBack = (reason?: string) => `${notOnline(reason)} ${before()} was built again and is online.`;
/** What NM86 says of a new version that stays in place. */
const stays = () => `The new version ${short(commits.to)} was started but did not come online (it crashed 3 times in 5 minutes. Last error: boom). ${RUNS} ${PUSH}`;
const press = () => containerManager.pullAndRebuild('b1');
const logged = () => containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);
const goesBack = () => stored().lane?.step === 'back';
const failOldBuild = () => { fake.buildFail = (_name, args) => (args.includes(`dbm.commit=${commits.from}`) ? LINE : null); };

const NOT_CONFIRMED = 'the bot was not confirmed online then';
const WENT_BACK = 'the bot went back to the version from before';
async function expectOwnerTold(text: string, lead = NOT_CONFIRMED): Promise<void> {
  await vi.waitFor(() => expect(h.sent).toHaveLength(1), { timeout: 15_000, interval: 5 });
  const { result, finishedAt } = stored().lastUpdate;
  const ended = `${finishedAt.slice(0, 10)} ${finishedAt.slice(11, 16)} UTC`;
  expect(h.sent[0]).toEqual({ text: `An update of B1 ended on ${ended}, and ${lead}. ${text}`, key: `b1:update:${result}:${commits.to}` });
}

beforeAll(makeOrigin, 60_000);
beforeEach(() => {
  bench.reset();
  h.sent = [];
  botReport.forgetReport('b1');
  Object.assign(CHECK, { boundMs: LONG, waitingMs: LONG });
});
afterEach(() => { quiet(); vi.restoreAllMocks(); });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe.each(['docker', 'casaos'] as const)('NM92 1. the new version says that it stopped trying (%s mode)', (mode) => {
  beforeEach(() => { h.mode = mode; });

  it('the commit that ran before is built with the clone at that commit, started with one up, and its image is the only one left', async () => {
    await onlineBot(true);
    const database = fake.containers[DB];
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const seen: Array<{ clone: string; version: string; leftover: boolean; phase?: string }> = [];
    const leftover = path.join(h.repo, 'made-by-the-build.txt');
    fake.onBuild = () => {
      seen.push({ clone: cloneHead(), version: fs.readFileSync(path.join(h.repo, 'version.txt'), 'utf-8'), leftover: fs.existsSync(leftover), phase: updateStatus('b1').running?.phase });
      fs.writeFileSync(leftover, '');
    };
    const upPhases: Array<string | undefined> = [];
    fake.onUp = () => { upPhases.push(updateStatus('b1').running?.phase); };
    const from = fake.calls.length;
    const r = await press();

    expect(stored().lastUpdate.result).toBe('went-back');
    expect(seen).toEqual([
      { clone: commits.to, version: 'to', leftover: false, phase: 'building' },
      { clone: commits.from, version: 'from', leftover: false, phase: 'going-back' },
    ]);
    expect(new Set(upPhases)).toEqual(new Set(['starting', 'going-back']));
    expect(builtCommits(from)).toEqual([commits.to, commits.from]);
    expect(upsOfApp(from)).toHaveLength(2);
    expect(runs()).toBe(commits.from);
    expect(app()).toMatchObject({ image: services().app.image, state: 'running' });
    expect(services().app.command).toBe('run-from');
    expect(fake.containers[DB]).toBe(database);
    expect(builtImages()).toEqual([services().app.image]);
    expect(r).toMatchObject({ success: false, error: wentBack() });
  }, 60_000);

  it('the clone stands at the newest commit of its branch afterwards', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(stored().lastUpdate.result).toBe('went-back');
    expect(cloneHead()).toBe(commits.to);
    expect(cloneHead()).toBe(git(h.repo, 'rev-parse', 'origin/main'));
    expect(cloneBranch()).toBe('main');
  }, 60_000);

  it('the clone stands at the newest commit of its branch also when the build of the old commit threw', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    failOldBuild();
    const from = fake.calls.length;
    await press();
    expect(builtCommits(from)).toEqual([commits.to, commits.from]);
    expect(cloneHead()).toBe(commits.to);
    expect(cloneBranch()).toBe('main');
  }, 60_000);
});

describe('NM92 1. what sends the manager back', () => {
  it('a waiting report that still stands: the text has its detail', async () => {
    await onlineBot();
    CHECK.waitingMs = 60;
    botSays({ from: ['online'], to: ['waiting', 'the database does not answer'] });
    await press();
    expect(stored().lastUpdate).toMatchObject({ result: 'went-back', text: wentBack('the database does not answer') });
    expect(runs()).toBe(commits.from);
  }, 60_000);

  it('silence at the bound: the text says that it did not report', async () => {
    await onlineBot();
    CHECK.boundMs = 1500;
    botSays({ from: ['online'], to: null });
    await press();
    const { result, text } = stored().lastUpdate;
    expect(result).toBe('went-back');
    expect(text).toMatch(/^The new version \w{7} did not come online \(it did not report that it is online within \d+ minutes\)\. /);
    expect(text.endsWith(` ${before()} was built again and is online.`), text).toBe(true);
  }, 60_000);

  it('silence at a bound of 10 minutes: the text says 10 minutes', async () => {
    await onlineBot();
    CHECK.boundMs = 600_000;
    const wait = botReport.waitForReport;
    let checks = 0;
    vi.spyOn(botReport, 'waitForReport').mockImplementation((id, since, bound, waiting) => wait(id, since, ++checks === 1 ? 60 : bound, waiting));
    botSays({ from: ['online'], to: null });
    await press();
    expect(stored().lastUpdate).toMatchObject({ result: 'went-back', text: wentBack('it did not report that it is online within 10 minutes') });
  }, 60_000);

  it('the lane says so before the old commit is built, and one that cannot be saved leaves the new version in place', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const write = atomicFile.writeFileAtomic;
    let tried = 0;
    vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      if (String(file).endsWith('instances.json') && JSON.parse(String(data)).instances.b1.lane?.step === 'back') {
        tried++;
        throw new Error('ENOSPC');
      }
      return write(file, data, ...rest);
    });
    const from = fake.calls.length;
    await press();
    expect(tried).toBeGreaterThan(0);
    expect(builtCommits(from)).toEqual([commits.to]);
    expect(runs()).toBe(commits.to);
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', text: stays() });
    expect(stored().lane).toBeUndefined();
    expect(logged()).toContain('[Update] The version from before is not built again, because that step could not be recorded: ENOSPC');
    await expectOwnerTold(stays());
  }, 60_000);
});

describe('NM92 2. a database that changed between the build of the new version and going back', () => {
  /** An Update whose new version is judged only after `change` was made to the bot's records. */
  async function changedMeanwhile(change: () => void): Promise<void> {
    await onlineBot(true);
    const update = press();
    await checking();
    change();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await update;
    expect(services().app.command).toBe('run-from');
    expect(fake.images[services().app.image].labels!['dbm.commit']).toBe(commits.from);
  }

  it('a copy attached: the compose has the copy', async () => {
    await changedMeanwhile(() => patchRecord({ fleetDbReplica: { containerName: 'b1-fleet-postgres-replica', volume: 'b1-fleet-postgres-replica-data', user: 'smdb', db: 'smdb', slot: 's1', primaryHost: 'main.invalid', primaryPort: 5432, certHost: 'b1-fleet-postgres-replica', image: D_REF, definitionVersion: 1 } }));
    expect(services()['fleet-postgres-replica']).toMatchObject({ container_name: 'b1-fleet-postgres-replica', image: D_REF });
    expect(services()['fleet-postgres']).toBeDefined();
  }, 60_000);

  it('the database moved to another volume: the compose names that volume', async () => {
    await changedMeanwhile(() => patchRecord({ fleetDb: { ...stored().fleetDb, volume: 'b1-fleet-postgres-data-2' } }));
    const compose = fs.readFileSync(botCompose(), 'utf-8');
    expect(compose).toContain('b1-fleet-postgres-data-2');
    expect(compose).not.toMatch(/b1-fleet-postgres-data(?!-2)/);
  }, 60_000);

  it('the database taken out: the compose has none', async () => {
    await changedMeanwhile(() => {
      patchRecord({ fleetDb: undefined });
      envManager.deleteEnvVar('b1', 'DATA_BACKEND_URL');
      envManager.setEnvVars('b1', { DATA_BACKEND: 'file' });
    });
    expect(Object.keys(services())).toEqual(['app']);
  }, 60_000);
});

describe('NM92 3. the old commit cannot be built again', () => {
  it('its build fails: nothing is started, the new version keeps its container, and the text has the compiler line', async () => {
    await onlineBot();
    failOldBuild();
    const update = press();
    await checking();
    const container = app();
    const asItWas = structuredClone(container);
    const from = fake.calls.length;
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const r = await update;
    expect(builtCommits(from)).toEqual([commits.from]);
    expect(upsOfApp(from)).toEqual([]);
    expect(app()).toBe(container);
    expect(app()).toEqual(asItWas);
    expect(services().app.image).toBe(app().image);
    const outcome = stored().lastUpdate;
    expect(outcome).toMatchObject({ result: 'not-online', from: commits.from, to: commits.to });
    expect(outcome.text.startsWith(`${notOnline()} ${before()} could not be built again (`), outcome.text).toBe(true);
    expect(outcome.text).toContain(LINE.replace(/\.$/, ''));
    expect(outcome.text.endsWith(`), so the new version is still in place. ${RUNS} ${PUSH}`), outcome.text).toBe(true);
    expect(r).toMatchObject({ success: false, error: outcome.text });
    expect(stored().lane).toBeUndefined();
    await expectOwnerTold(outcome.text);
  }, 60_000);

  it('the commit is no longer in the clone: nothing is built or started, and the text has the reason git gave', async () => {
    await onlineBot();
    const update = press();
    await checking();
    const container = app();
    const from = fake.calls.length;
    const object = path.join(h.repo, '.git', 'objects', commits.from.slice(0, 2), commits.from.slice(2));
    fs.chmodSync(object, 0o666);
    fs.rmSync(object);
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await update;
    expect(builtCommits(from)).toEqual([]);
    expect(upsOfApp(from)).toEqual([]);
    expect(app()).toBe(container);
    const outcome = stored().lastUpdate;
    expect(outcome.result).toBe('not-online');
    expect(outcome.text.startsWith(`${notOnline()} ${before()} could not be built again (`), outcome.text).toBe(true);
    expect(outcome.text).toMatch(new RegExp(`could not be built again \\([^)]*${commits.from}`));
    expect(outcome.text.endsWith(`), so the new version is still in place. ${RUNS} ${PUSH}`), outcome.text).toBe(true);
    expect(cloneHead()).toBe(commits.to);
  }, 60_000);

  it('the source was taken off the list meanwhile: nothing is built, the new version stays, and the text says why', async () => {
    await onlineBot();
    const update = press();
    await checking();
    const from = fake.calls.length;
    fs.writeFileSync(path.join(h.dir, 'sources.json'), JSON.stringify({ sources: {} }));
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await update;
    expect(builtCommits(from)).toEqual([]);
    expect(runs()).toBe(commits.to);
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', text: `${notOnline()} ${before()} could not be built again (The source of this instance is not in the source list, so there is nothing to update it from), so the new version is still in place. ${RUNS} ${PUSH}` });
  }, 60_000);

  it('the clone cannot be set to the old commit: the log and the text have the last line git gave, without the spaces before it', async () => {
    await onlineBot();
    vi.spyOn(sourceManager, 'resetSourceTo').mockRejectedValue(new Error('error: unable to write file version.txt\n  hint: the disk is full'));
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(logged()).toContain('[Error] Build failed: the source could not be set to that commit: hint: the disk is full');
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', text: `${notOnline()} ${before()} could not be built again (the source could not be set to that commit: hint: the disk is full), so the new version is still in place. ${RUNS} ${PUSH}` });
  }, 60_000);

  it('NM133 instances.json stops reading while the old commit is built: the error says what is in place and that the end was not recorded', async () => {
    await onlineBot();
    fake.buildFail = (_name, args) => {
      if (!args.includes(`dbm.commit=${commits.from}`)) return null;
      fs.writeFileSync(path.join(h.dir, 'instances.json'), '{ not json');
      return LINE;
    };
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const r = await press();
    expect(r.success).toBe(false);
    expect(r.error!.startsWith(`${notOnline()} ${before()} could not be built again (`), r.error).toBe(true);
    expect(r.error).toContain(`), so the new version is still in place. ${RUNS} ${PUSH} The manager could not record how the update ended: The instance registry (instances.json) cannot be read`);
    expect(app()).toMatchObject({ state: 'running' });
  }, 60_000);

  it('NM165 instances.json stops reading before the old commit is built: the text names the file, not a missing bot', async () => {
    await onlineBot();
    const write = atomicFile.writeFileAtomic;
    vi.spyOn(atomicFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
      write(file, data, ...rest);
      if (String(file).endsWith('instances.json') && JSON.parse(String(data)).instances.b1.lane?.step === 'back') fs.writeFileSync(file, '{ not json');
    });
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const r = await press();
    expect(r.success).toBe(false);
    expect(r.error!.startsWith(`${notOnline()} ${before()} could not be built again (The instance registry (instances.json) cannot be read, `), r.error).toBe(true);
    expect(r.error).not.toContain('Bot not found');
    expect(app()).toMatchObject({ state: 'running' });
  }, 60_000);

  it('docker does not say which version the compose names: the text says that', async () => {
    await onlineBot();
    fake.buildFail = (_name, args) => {
      if (!args.includes(`dbm.commit=${commits.from}`)) return null;
      fake.silent = ['image'];
      return LINE;
    };
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    const outcome = stored().lastUpdate;
    expect(outcome.result).toBe('not-online');
    expect(outcome.text.endsWith(`). Can't confirm which version is in place: docker did not answer. ${RUNS} ${PUSH}`), outcome.text).toBe(true);
    expect(outcome.text).not.toContain('still in place');
  }, 60_000);

  it('the new version is down by then: the text says that the bot does not run, and the lane stays as the reminder of the start', async () => {
    await onlineBot();
    fake.buildFail = (_name, args) => {
      if (!args.includes(`dbm.commit=${commits.from}`)) return null;
      app().state = 'exited';
      return LINE;
    };
    fake.onUp = () => { expect(goesBack()).toBe(false); };
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    const outcome = stored().lastUpdate;
    expect(outcome.result).toBe('not-online');
    expect(app().state).toBe('exited');
    expect(outcome.text.endsWith(`), so the new version is still in place. The bot does not run. ${PUSH}`), outcome.text).toBe(true);
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
    await expectOwnerTold(outcome.text);
  }, 60_000);
});

describe('NM92 4. the old version was built again', () => {
  it('it says online: went-back, with its text, no lane, the owner is told that the bot went back, and the record names the old commit', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const r = await press();
    expect(stored().lastUpdate).toMatchObject({ result: 'went-back', from: commits.from, to: commits.to, text: wentBack() });
    expect(r).toMatchObject({ success: false, error: wentBack() });
    expect(stored()).toMatchObject({ status: 'running', lastBuiltCommit: commits.from });
    expect(stored().lane).toBeUndefined();
    expect(stored().pendingApply).toBeUndefined();
    expect(updateStatus('b1')).toMatchObject({ running: null, last: { result: 'went-back', text: wentBack() } });
    await expectOwnerTold(wentBack(), WENT_BACK);
  }, 60_000);

  it('the log says which version is waited for and for how long, and that the version from before is built again', async () => {
    await onlineBot();
    CHECK.boundMs = 600_000;
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(logged().filter(l => l.startsWith('[Update]'))).toEqual([
      '[Update] Updating B1...',
      '[Update] The new version was started; the update waits until the bot reports that it is online, 10 minutes at most',
      `[Update] The new version did not come online; the version from before, ${short(commits.from)}, is built again`,
      '[Update] The version from before was started; the update waits until the bot reports that it is online, 10 minutes at most',
    ]);
  }, 60_000);

  it('the log says that the first build fetches the source and that the second builds the old commit without a fetch', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(logged().filter(l => /^\[Fetch\] (Pulling|Building)/.test(l))).toEqual([
      '[Fetch] Pulling latest commits from origin...',
      `[Fetch] Building commit ${short(commits.from)} of the source; nothing is fetched`,
    ]);
  }, 60_000);

  it('the clone cannot be put back on its newest commit: the log warns once, for the build of the old commit alone', async () => {
    await onlineBot();
    vi.spyOn(sourceManager, 'resetSourceToOrigin').mockRejectedValue(new Error('fatal: Unable to write new index file'));
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(stored().lastUpdate.result).toBe('went-back');
    expect(logged().filter(l => l.includes('could not be put back') || l === '')).toEqual(['[Fetch] Warning: the source could not be put back on its newest commit (fatal: Unable to write new index file); its next fetch tries again']);
  }, 60_000);

  it('the same commit goes back a second time after that message was sent: the owner is not told again', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    const first = stored().lastUpdate;
    await expectOwnerTold(wentBack(), WENT_BACK);
    await vi.waitFor(() => expect(stored().ownerMessage.sent).toBe(true), { timeout: 15_000, interval: 5 });
    const told = stored().ownerMessage;
    await press();
    expect(stored().lastUpdate).toMatchObject({ result: 'went-back', to: commits.to, text: wentBack() });
    expect(stored().lastUpdate.id).not.toBe(first.id);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(stored().ownerMessage).toEqual(told);
    expect(h.sent).toHaveLength(1);
  }, 60_000);

  it('the detail of its online report is in the text', async () => {
    await onlineBot();
    botSays({ from: ['online', 'Left out: poll'], to: ['held', CRASHED] });
    await press();
    expect(stored().lastUpdate).toMatchObject({ result: 'went-back', text: `${wentBack()} Left out: poll.` });
  }, 60_000);

  it('the bot is offered the update again, and the next scheduled update skips that commit and takes the one after it', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(stored().lastUpdate.result).toBe('went-back');
    expect(await updateCheck(containerManager.getBot('b1')!)).toEqual({ success: true, checked: true, hasUpdates: true, behindBy: 1 });

    const scheduled = { autoUpdate: true, autoUpdateInterval: 1 };
    patchRecord(scheduled);
    patchRecord({ ...stored(), id: 'b2', sanitizedName: 'b2', displayName: 'B2', lastBuiltCommit: commits.older, lastUpdate: undefined, skipCommit: undefined, ...scheduled }, 'b2');
    expect(await schedulerTick('b2')).toEqual(['b2']);
    moveOrigin(commits.next);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await schedulerTick('b2')).toEqual(['b1', 'b2']);
  }, 60_000);

  it('an Update that could not fetch the source comes in between: the next scheduled update still skips that commit', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(stored().lastUpdate.result).toBe('went-back');
    reachOrigin(false);
    await press();
    expect(stored().lastUpdate).toMatchObject({ result: 'failed' });
    expect(stored().lastUpdate.to).toBeUndefined();
    reachOrigin(true);

    const scheduled = { autoUpdate: true, autoUpdateInterval: 1 };
    patchRecord(scheduled);
    patchRecord({ ...stored(), id: 'b2', sanitizedName: 'b2', displayName: 'B2', lastBuiltCommit: commits.older, lastUpdate: undefined, skipCommit: undefined, ...scheduled }, 'b2');
    expect(await schedulerTick('b2')).toEqual(['b2']);
    moveOrigin(commits.next);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await schedulerTick('b2')).toEqual(['b1', 'b2']);
  }, 60_000);

  it('its start fails: not-online, with the error and the sentence about the container that is there', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    fake.onUp = () => { if (goesBack()) fake.upFail = /./; };
    await press();
    const outcome = stored().lastUpdate;
    expect(outcome.result).toBe('not-online');
    expect(outcome.text.startsWith(`${notOnline()} ${before()} was built again, but its start failed: `), outcome.text).toBe(true);
    expect(outcome.text).toContain('compose up failed');
    expect(outcome.text.endsWith(`. ${RUNS}`), outcome.text).toBe(true);
    expect(stored().lane).toBeUndefined();
    await expectOwnerTold(outcome.text);
  }, 60_000);

  it('its start fails and no container is left: the text says that the bot does not run, and the lane stays', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    fake.onUp = () => { if (goesBack()) { fake.upFail = /./; delete fake.containers['b1-app-1']; } };
    await press();
    const outcome = stored().lastUpdate;
    expect(outcome.result).toBe('not-online');
    expect(outcome.text).toContain(`${before()} was built again, but its start failed: `);
    expect(outcome.text.endsWith('. The bot does not run.'), outcome.text).toBe(true);
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
    await expectOwnerTold(outcome.text);
  }, 60_000);

  /** Removes the bot's images once, when the old version is built and not started yet, and runs `then`. */
  function dropBuiltImage(then: () => void): void {
    let dropped = false;
    containerManager.getBotLogCollector('b1').on('log', (entry: { message: string }) => {
      if (dropped || !goesBack() || !entry.message.startsWith('[Success] Build completed')) return;
      dropped = true;
      for (const name of builtImages()) delete fake.images[name];
      then();
    });
  }

  it('NM203 its image is gone before its start: the same commit is built once more, never the newest, and that one runs', async () => {
    await onlineBot();
    const says: { from: Says; to: Says } = { from: ['online'], to: ['held', CRASHED] };
    botSays(says);
    dropBuiltImage(() => { says.to = ['online']; });
    const clones: string[] = [];
    fake.onBuild = () => { clones.push(cloneHead()); };
    const from = fake.calls.length;
    const r = await press();
    expect({ runs: runs(), text: stored().lastUpdate.text }).toEqual({ runs: commits.from, text: wentBack() });
    expect(builtCommits(from)).toEqual([commits.to, commits.from, commits.from]);
    expect(clones).toEqual([commits.to, commits.from, commits.from]);
    expect(upsOfApp(from)).toHaveLength(2);
    expect(services().app.command).toBe('run-from');
    expect(stored()).toMatchObject({ status: 'running', lastBuiltCommit: commits.from });
    expect(stored().lastUpdate).toMatchObject({ result: 'went-back', from: commits.from, to: commits.to, text: wentBack() });
    expect(r).toMatchObject({ success: false, error: wentBack() });
    expect(cloneHead()).toBe(commits.to);
  }, 60_000);

  it('NM203 its image is gone before its start and the same commit cannot be built once more: nothing else is built or started', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    dropBuiltImage(failOldBuild);
    const from = fake.calls.length;
    await press();
    expect(builtCommits(from)).toEqual([commits.to, commits.from, commits.from]);
    expect(upsOfApp(from)).toHaveLength(1);
    const outcome = stored().lastUpdate;
    expect(outcome).toMatchObject({ result: 'not-online', from: commits.from, to: commits.to });
    expect(outcome.text.startsWith(`${notOnline()} ${before()} was built again, but its start failed: Build failed: `), outcome.text).toBe(true);
    expect(outcome.text).toContain(LINE.replace(/\.$/, ''));
    expect(outcome.text.endsWith(`. ${RUNS}`), outcome.text).toBe(true);
    await expectOwnerTold(outcome.text);
  }, 60_000);

  it.each([
    ['held', 'it crashed 3 times in 5 minutes. Last error: old.', 'but it says: it crashed 3 times in 5 minutes. Last error: old.'],
    ['waiting', 'the database does not answer', 'but it says: the database does not answer.'],
    ['held', undefined, 'but it stopped trying and gave no reason.'],
    ['waiting', undefined, 'but it waits for something and did not say what.'],
  ] as const)('it reports %s (%s): not-online, with what it says, and the old version stays', async (state, detail, end) => {
    await onlineBot();
    CHECK.waitingMs = 60;
    botSays({ from: [state, detail], to: ['held', CRASHED] });
    await press();
    const text = `${notOnline()} ${before()} was built again and started, ${end}`;
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', from: commits.from, to: commits.to, text });
    expect(runs()).toBe(commits.from);
    expect(stored().lastBuiltCommit).toBe(commits.from);
    expect(stored().lane).toBeUndefined();
    await expectOwnerTold(text);
  }, 60_000);

  it('it stays silent: not-online, and the text says that this cannot be confirmed', async () => {
    await onlineBot();
    botSays({ from: null, to: ['held', CRASHED] });
    fake.onUp = () => { if (goesBack()) CHECK.boundMs = 80; };
    await press().finally(() => { CHECK.boundMs = LONG; });
    const text = `${notOnline()} ${before()} was built again and started, but it has not reported that it is online, so this can't be confirmed.`;
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', text });
    expect(runs()).toBe(commits.from);
    await expectOwnerTold(text);
  }, 60_000);
});

describe("NM92 5. docker's one answer after the old version said online", () => {
  /** An Update that goes back; `spoil` changes docker once the old version's online report ended the check. */
  async function backThen(spoil: () => void): Promise<any> {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const wait = botReport.waitForReport;
    vi.spyOn(botReport, 'waitForReport').mockImplementation(async (...args) => {
      const report = await wait(...args);
      if (report?.state === 'online') spoil();
      return report;
    });
    await press();
    return stored().lastUpdate;
  }

  it.each([
    ['is down', () => { app().state = 'exited'; }, 'The bot does not run.'],
    ['is being restarted by docker', () => { Object.assign(app(), { state: 'restarting', restarts: 1 }); }, "The bot's container had stopped, and docker was restarting it when the update ended."],
  ])('its container %s: not-online, the lane stays and the owner is told', async (_name, spoil, sentence) => {
    const outcome = await backThen(spoil);
    const text = `${notOnline()} ${before()} was built again and started, but its container did not stay up. ${sentence} ${PUSH}`;
    expect(outcome).toMatchObject({ result: 'not-online', text });
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
    await expectOwnerTold(text);
  }, 60_000);

  it('docker does not answer: went-back, with the sentence, the lane stays and the owner is told that the bot went back', async () => {
    const outcome = await backThen(() => { fake.silent = ['ps']; });
    expect(outcome).toMatchObject({ result: 'went-back', text: `${wentBack()} ${UNKNOWN}` });
    expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
    await expectOwnerTold(`${wentBack()} ${UNKNOWN}`, WENT_BACK);
  }, 60_000);
});

describe("NM92 5. docker's one answer after the old version did not say online", () => {
  const SILENT = "but it has not reported that it is online, so this can't be confirmed.";
  const HELD = 'but it says: it crashed 3 times in 5 minutes. Last error: old.';
  const DOWN = 'but its container did not stay up. The bot does not run.';
  const RESTARTING = "The bot's container had stopped, and docker was restarting it when the update ended.";
  const down = () => { app().state = 'exited'; };
  const restarting = () => { Object.assign(app(), { state: 'restarting', restarts: 1 }); };
  const restarted = () => { app().restarts = 3; };
  const noListing = () => { fake.silent = ['ps']; };
  it.each([
    ['silent', 'is down', down, `${DOWN} ${PUSH}`, true],
    ['silent', 'is being restarted by docker', restarting, `but its container did not stay up. ${RESTARTING} ${PUSH}`, true],
    ['silent', 'runs and was restarted before', restarted, `${SILENT} The bot's container ran when the update ended; docker had restarted it 3 times since its start.`, false],
    ['silent', 'is not listed, because docker does not answer', noListing, `${SILENT} ${UNKNOWN}`, true],
    ['held', 'is down', down, `${HELD} The bot does not run.`, true],
    ['held', 'is being restarted by docker', restarting, `${HELD} ${RESTARTING}`, true],
    ['held', 'is not listed, because docker does not answer', noListing, `${HELD} ${UNKNOWN}`, true],
  ] as const)('it is %s and its container %s: the text says so, the lane follows and the owner is told', async (says, _name, spoil, end, laneStays) => {
    await onlineBot();
    botSays({ from: says === 'held' ? ['held', 'it crashed 3 times in 5 minutes. Last error: old.'] : null, to: ['held', CRASHED] });
    const wait = botReport.waitForReport;
    let checks = 0;
    vi.spyOn(botReport, 'waitForReport').mockImplementation(async (...args) => {
      const old = ++checks === 2;
      if (old && says === 'silent') args[2] = 60;
      const report = await wait(...args);
      if (old) spoil();
      return report;
    });
    await press();
    const text = `${notOnline()} ${before()} was built again and started, ${end}`;
    expect(checks).toBe(2);
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', text });
    if (laneStays) expect(stored().lane).toMatchObject({ op: 'update', wasRunning: true, ended: true });
    else expect(stored().lane).toBeUndefined();
    await expectOwnerTold(text);
  }, 60_000);
});

describe('NM92 5. what does not send the manager back', () => {
  async function pressedOnce(): Promise<any> {
    const from = fake.calls.length;
    await press();
    expect(builtCommits(from)).toHaveLength(1);
    expect(stored().lane).toBeUndefined();
    return stored().lastUpdate;
  }

  it('the bot did not run before', async () => {
    await onlineBot();
    expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
    botSays({ from: ['online'], to: ['held', CRASHED] });
    const outcome = await pressedOnce();
    expect(outcome).toMatchObject({ result: 'updated', to: commits.to });
    expect(app()).toBeUndefined();
  }, 60_000);

  it('the commit that ran before is not known', async () => {
    await onlineBot();
    delete fake.images[app().image].labels!['dbm.commit'];
    botSays({ to: ['held', CRASHED] });
    const outcome = await pressedOnce();
    expect(outcome).toMatchObject({ result: 'updated', to: commits.to });
    expect(outcome).not.toHaveProperty('from');
    expect(runs()).toBe(commits.to);
  }, 60_000);

  it('the commit that ran before is the one that was built', async () => {
    await onlineBot();
    moveOrigin(commits.from);
    const from = fake.calls.length;
    const update = press();
    await checking();
    botSays({ from: ['held', CRASHED] });
    await update;
    expect(builtCommits(from)).toEqual([commits.from]);
    expect(upsOfApp(from)).toHaveLength(1);
    expect(stored().lastUpdate).toMatchObject({ result: 'not-online', from: commits.from, to: commits.from, text: stays().replace(short(commits.to), short(commits.from)) });
    expect(stored().lane).toBeUndefined();
  }, 60_000);

  it.each([
    ['the version before had not said that it was online', () => { botReport.recordReport('b1', 'waiting', 'the database does not answer'); }],
    ['the version before never reported', () => { botReport.forgetReport('b1'); }],
  ])('%s: the new version is accepted as started', async (_name, spoil) => {
    await onlineBot();
    spoil();
    botSays({ to: ['held', CRASHED] });
    const outcome = await pressedOnce();
    expect(outcome).toMatchObject({ result: 'updated', from: commits.from, to: commits.to });
    expect(runs()).toBe(commits.to);
  }, 60_000);

  it('the start of the new version failed, so no version was checked', async () => {
    await onlineBot();
    botSays({ from: ['online'], to: ['held', CRASHED] });
    fake.upFail = /./;
    const outcome = await pressedOnce();
    expect(outcome.result).toBe('failed');
    expect(outcome.text).toContain(`The new version ${short(commits.to)} was built, but its start failed`);
    expect(runs()).toBe(commits.from);
  }, 60_000);
});

describe('NM92 7. an env key removed before the Update', () => {
  it('is not in the compose that going back writes', async () => {
    await onlineBot();
    patchRecord({ envVars: { GREETING: 'hello', KEPT: 'yes' } });
    expect(await containerManager.restartBot('b1')).toMatchObject({ success: true });
    botReport.recordReport('b1', 'online');
    expect(JSON.stringify(services().app)).toContain('GREETING');
    expect(containerManager.removeEnvKeyEverywhere('b1', 'GREETING')).toEqual([]);
    botSays({ from: ['online'], to: ['held', CRASHED] });
    await press();
    expect(runs()).toBe(commits.from);
    expect(services().app.command).toBe('run-from');
    expect(JSON.stringify(services().app)).toContain('KEPT');
    expect(JSON.stringify(services().app)).not.toContain('GREETING');
  }, 60_000);
});
