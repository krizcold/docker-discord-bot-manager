import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8: every work that began leaves one stored outcome with its log file, and a refused write changes neither the
// registry nor the answer of the work.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-work-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    modeError: null as string | null, listError: null as string | null, held: null as Promise<void> | null, pgDump: null as null | (() => any),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const mod: any = (await import('./nm72-fake')).childProcessMock(await importOriginal());
  const { withDumpHolder } = await import('./dump-fake');
  const spawn = withDumpHolder((cmd, args, opts) => (args.includes('pg_dump') ? h.pgDump!() : mod.spawn(cmd, args, opts)));
  return { ...mod, spawn, default: { ...mod, spawn } };
});
vi.mock('../../src/casaos/detector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/casaos/detector')>()),
  getDeploymentMode: async () => {
    if (h.modeError) throw new Error(h.modeError);
    await h.held;
    return h.mode;
  },
}));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/dockerClient')>();
  const { fake } = await import('./nm72-fake');
  const listing = () => Object.entries(fake.containers).map(([name, c]) => ({ id: `${name}-id`, name, state: c.state, status: '', ports: [], project: c.project, service: c.service }));
  return {
    ...real,
    verifyComposeProjectRunning: async () => ({ allRunning: true, problems: [] }),
    listBotContainers: async () => listing(),
    listBotContainersAsync: async () => {
      if (h.listError) throw new Error(h.listError);
      return listing();
    },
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

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { PassThrough } from 'stream';
import { logCollectors } from '../../src/build/logCollector';
import * as storeFile from '../../src/config/storeFile';
import * as containerManager from '../../src/docker/containerManager';
import { forgetReport } from '../../src/instance/botReport';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as guards from '../../src/instance/fleetBackupGuards';
import * as instanceUpdater from '../../src/instance/instanceUpdater';
import type { WorkStep } from '../../src/types';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { createHookApp } from '../../src/webui/routes/hooks';
import { resetHolder } from './dump-fake';
import { resetMigrate } from './migrate-fake';
import { DB } from './nm72-bot';
import { fake } from './nm72-fake';
import { goingBackBench } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, writeBot, runningBot, online, onlineBot, makeOrigin, moveOrigin, commits, botSays, quiet, patchRecord } = bench;

const registryFile = path.join(h.dir, 'instances.json');
const noteFile = path.join(h.dir, 'active-ops.json');
const logFolder = path.join(h.dir, 'work-logs', 'b1');
const LONG = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const NOT_SAVED = ' (this result is not saved, and a restart of the manager drops it)';
/** Behind the text of a work that started the bot, until the bot says that it is online; this file waits a minute at most. */
const WAITS = ' The manager waits until it says that it is online, 1 minutes at most.';
const HELD = ['held', 'it crashed 3 times in 5 minutes'] as ['held', string];

const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const notes = (): any => (fs.existsSync(noteFile) ? JSON.parse(fs.readFileSync(noteFile, 'utf-8')) : {});
const logFiles = (): string[] => (fs.existsSync(logFolder) ? fs.readdirSync(logFolder).sort() : []);
const logOf = (id: string): any => JSON.parse(fs.readFileSync(path.join(logFolder, `${id}.json`), 'utf-8'));
const messages = (id: string): string[] => logOf(id).lines.map((l: any) => l.message);
const short = (steps: WorkStep[] | undefined) => steps?.map(s => `${s.id}:${s.state}`).join(' ');
const plain = (error: string | undefined) => String(error).replace(/^Error: /, '');

/** Compares a whole outcome; `steps` as "id:state" words. `waits`: the work went well and its bot is waited for, of which text and steps are given without the wait. */
function expectWork(work: any, want: { kind: string; outcome: string; text: string; by?: string; steps?: string; seen?: boolean; log?: boolean; waits?: boolean }): void {
  expect(work).toEqual({
    id: expect.stringMatching(UUID), kind: want.kind, by: want.by ?? 'person', outcome: want.waits ? 'unsure' : want.outcome, text: `${want.text}${want.waits ? WAITS : ''}`,
    startedAt: expect.stringMatching(ISO), endedAt: expect.stringMatching(ISO), seen: want.seen ?? false, steps: expect.any(Array), log: want.log ?? true,
    ...(want.waits ? { waits: true } : {}),
  });
  expect(Date.parse(work.startedAt)).toBeLessThanOrEqual(Date.parse(work.endedAt));
  if (want.steps !== undefined) expect(short(work.steps)).toBe(`${want.steps}${want.waits ? ' online:working' : ''}`);
}

/** What a caller must never see of a result. */
function expectNoInnerFields(answer: object): void {
  for (const key of ['applied', 'unsure', 'text']) expect(answer).not.toHaveProperty(key);
}

// ─── Refused writes ───

/** Refuses the writes that match; `before` is the registry as it stood at the first refusal, `outcomes` the last work of each registry write let through. */
function refuseWrites(match: (file: string, data: any) => boolean): { hits: number; before: string; outcomes: string[]; lift: () => void } {
  const write = storeFile.writeFileAtomic;
  const refused = { hits: 0, before: '', outcomes: [] as string[], lift: () => {} };
  const spy = vi.spyOn(storeFile, 'writeFileAtomic').mockImplementation((file, data, ...rest) => {
    const parsed = JSON.parse(String(data));
    if (match(String(file), parsed)) {
      if (refused.hits++ === 0) refused.before = registryText();
      throw new Error('ENOSPC');
    }
    if (String(file).endsWith('instances.json')) refused.outcomes.push(parsed.instances.b1?.lastWork?.id);
    return write(file, data, ...rest);
  });
  refused.lift = () => { spy.mockRestore(); };
  return refused;
}
const registryWhere = (match: (b1: any, registry: any) => boolean) => (file: string, data: any) => file.endsWith('instances.json') && match(data.instances.b1, data);
const newOutcome = () => { const before = stored().lastWork?.id; return registryWhere(b1 => !!b1?.lastWork && b1.lastWork.id !== before); };

// ─── The bot at the start of a case ───

/** b1 built, started once and stopped. */
async function stoppedBot(): Promise<void> {
  await runningBot(false);
  expect(await containerManager.stopBot('b1')).toMatchObject({ success: true });
}
/** b1 runs, and a newer build waits to be applied. */
async function pendingBot(database = false): Promise<void> {
  await runningBot(database);
  expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
  expect(stored()).toMatchObject({ status: 'running', pendingApply: true });
}
const onDocker = (sub: string, then: () => { code: number; out: string; err: string } | undefined) => {
  fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && args.includes(sub) ? then() : undefined);
};
const failDown = () => onDocker('down', () => ({ code: 1, out: '', err: 'down failed' }));
/** What docker says of restarts when an update ends; null is no answer. */
const restarts = (out: string | null) => {
  fake.extra = (_cmd, args) => (!args.some(a => a.includes('.State.Restarting')) ? undefined : out === null ? { code: 1, out: '', err: 'no answer' } : { code: 0, out: `${out} 2026-12-31T10:00:00.5Z`, err: '' });
};
const silentOnceStarted = () => {
  logCollectors.get('b1').on('log', (entry: { message: string }) => { if (entry.message === '[Success] B1 is now running!') fake.silent = ['ps']; });
};

// ─── The dumps ───

let dumpFails: string | null = null;
let holdDump = false;
let endDump: (() => void) | null = null;
h.pgDump = () => {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    child.stdout.end(dumpFails ? '' : 'PGDMP');
    child.stderr.end(dumpFails ? `${dumpFails}\n` : '');
    setImmediate(() => child.emit('close', dumpFails ? 1 : 0));
  };
  child.kill = () => { end(); return true; };
  endDump = end;
  if (!holdDump) setTimeout(end, 1);
  return child;
};
/** A backup that runs until endDump is called. */
async function runningBackup(): Promise<Promise<fleetBackup.BackupNow>[]> {
  holdDump = true;
  endDump = null;
  const backup = fleetBackup.backupNow('b1');
  await vi.waitFor(() => expect(endDump).not.toBeNull(), { timeout: 15_000, interval: 5 });
  return [backup];
}

// ─── The routes ───

const router: any = createBotRoutes({ clients: new Set() } as any);
async function call(method: 'get' | 'put' | 'post', route: string, { id = 'b1', body = {}, query = {} }: { id?: string; body?: unknown; query?: unknown } = {}): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === route && l.route.methods[method]);
  if (!layer) return { status: 0, body: `no route ${method} ${route}` };
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack.at(-1).handle({ params: { id }, query, body }, res);
  return { status: res.statusCode, body: res.body };
}
const list = async () => (await call('get', '/')).body;
const markSeen = (id: string) => call('put', '/:id/last-work/seen', { body: { id } });
const idle = () => vi.waitFor(() => expect(containerManager.isBotBusy('b1')).toBeNull(), { timeout: 30_000, interval: 5 });

let server: http.Server;
/** The bot's own request for an update, over its hook. */
function requestUpdate(): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: (server.address() as net.AddressInfo).port, method: 'POST', path: '/api/bots/b1/request-update', agent: false, headers: { 'x-bot-token': 'tok-b1-0123456789' } }, (res) => {
      let all = '';
      res.on('data', (c) => { all += c; });
      res.on('end', () => { try { resolve(JSON.parse(all)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
}
/** One tick of the scheduled updates. */
function updaterTick(): void {
  let run: () => void = () => {};
  const timer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { run = fn; return 0; }) as unknown as typeof setInterval);
  instanceUpdater.startInstanceUpdater();
  timer.mockRestore();
  run();
}

beforeAll(async () => {
  makeOrigin();
  server = http.createServer(createHookApp({ clients: new Set() } as any));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
}, LONG);
beforeEach(() => {
  bench.reset();
  resetMigrate();
  resetHolder();
  for (const left of ['active-ops.json', 'backups', 'work-logs']) fs.rmSync(path.join(h.dir, left), { recursive: true, force: true });
  containerManager.loadOpRecords();
  forgetReport('b1');
  Object.assign(h, { modeError: null, listError: null, held: null });
  dumpFails = null;
  holdDump = false;
  endDump = null;
  Object.assign(containerManager.UPDATE_CHECK, { boundMs: LONG, waitingMs: LONG });
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation(() => {});
});
afterEach(async () => {
  quiet();
  await vi.waitFor(() => expect(stored()?.ownerMessage?.sent).not.toBe(false), { timeout: 15_000, interval: 5 });
  vi.restoreAllMocks();
  logCollectors.remove('b1');
});
afterAll(async () => {
  await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const update = () => containerManager.pullAndRebuild('b1');
const start = () => containerManager.startBot('b1');
const stop = () => containerManager.stopBot('b1');
const restart = () => containerManager.restartBot('b1');
const build = () => containerManager.buildBot('b1');
const backup = () => fleetBackup.backupNow('b1');

describe('M10-8 10. a work that goes well', () => {
  it.each<[string, () => Promise<unknown>, () => Promise<any>, (answer: any) => string, string]>([
    ['start', stoppedBot, start, () => 'B1 was started.', 'start:done'],
    ['stop', () => runningBot(false), stop, () => 'B1 was stopped.', ''],
    ['restart', () => runningBot(false), restart, () => 'B1 was restarted.', 'stop:done start:done'],
    ['build', async () => writeBot(false), build, () => 'B1 was built. Its next start uses the new build.', 'fetch:done build:done'],
    ['update', () => runningBot(false), update, () => stored().lastUpdate.text, 'fetch:done build:done start:done'],
    ['backup', () => runningBot(true), backup, r => `The backup of B1 is made: ${r.file}`, ''],
  ])('%s', async (kind, before, run, text, steps) => {
    await before();
    const answer = await run();
    expect(answer).toMatchObject({ success: true });
    expect(answer).not.toHaveProperty('warning');
    expectNoInnerFields(answer);
    const { lastWork } = stored();
    expectWork(lastWork, { kind, outcome: 'good', text: text(answer), steps, waits: ['start', 'restart', 'update'].includes(kind) });
    expect(stored().failedWork).toBeUndefined();
    expect(logFiles()).toEqual([`${lastWork.id}.json`]);
    expect(logOf(lastWork.id).work).toEqual(lastWork);
  }, LONG);

  it('the file of a start has the lines of its log', async () => {
    await stoppedBot();
    await start();
    const logged = logCollectors.get('b1').getLogs().flatMap(e => e.message.split(/\r?\n/));
    expect(logged.length).toBeGreaterThan(0);
    expect(stored().lastWork).toBeDefined();
    expect(messages(stored().lastWork.id)).toEqual(logged);
    expect(Object.keys(logOf(stored().lastWork.id).lines[0]).sort()).toEqual(['message', 'timestamp', 'type']);
  }, LONG);

  it('a warning follows as a sentence of its own', async () => {
    await runningBot(false);
    patchRecord({ lane: { op: 'restart', id: 'l1', wasRunning: true, ended: true, startedAt: '2026-12-01T00:00:00.000Z' } });
    const refused = refuseWrites(registryWhere(b1 => b1.status === 'stopped' && !b1.lane));
    expect(await stop()).toEqual({ success: true, warning: 'the record of the earlier lane could not be cleared: ENOSPC' });
    expect(refused.hits).toBe(1);
    expectWork(stored().lastWork, { kind: 'stop', outcome: 'good', text: 'B1 was stopped. The record of the earlier lane could not be cleared: ENOSPC.' });
  }, LONG);

  it('the note of a work names it, who asked for it and the outcome that stood when it began', async () => {
    writeBot(false);
    const seen: any[] = [];
    fake.onBuild = () => { seen.push(notes().b1); };
    await build();
    const first = stored().lastWork;
    await build();
    const second = stored().lastWork;
    expect(first?.id).toBeDefined();
    expect(second.id).not.toBe(first.id);
    expect(seen).toEqual([
      { op: 'build', startedAt: expect.stringMatching(ISO), work: first.id, by: 'person' },
      { op: 'build', startedAt: expect.stringMatching(ISO), work: second.id, by: 'person', after: first.id },
    ]);
    expect(notes()).toEqual({});
  }, LONG);
});

describe('M10-8 11. a work that fails', () => {
  const upFails = () => { fake.upFail = /./; };
  const buildFails = () => { fake.buildFail = () => 'error TS2322'; };
  it.each<[string, () => Promise<unknown>, () => Promise<any>, (answer: any) => string]>([
    ['start', async () => { await stoppedBot(); upFails(); }, start, r => `B1 could not be started: ${plain(r.error)}`],
    ['stop', async () => { await runningBot(false); failDown(); }, stop, () => 'B1 could not be stopped: 1 container of the project still run (Docker command failed: down failed)'],
    ['restart', async () => { await runningBot(false); upFails(); }, restart, r => `B1 could not be restarted: ${plain(r.error)}`],
    ['build', async () => { writeBot(false); buildFails(); }, build, r => `B1 could not be built: ${plain(r.error)}`],
    ['update', async () => { await runningBot(false); buildFails(); }, update, () => stored().lastUpdate.text],
    ['backup', async () => { await runningBot(true); dumpFails = 'pg_dump: error: connection lost'; }, backup, () => 'The backup of B1 failed: pg_dump exited with code 1: pg_dump: error: connection lost'],
  ])('%s', async (kind, before, run, text) => {
    await before();
    const answer = await run();
    expect(answer).toMatchObject({ success: false, error: expect.any(String) });
    expectNoInnerFields(answer);
    const { lastWork, failedWork } = stored();
    const told = text(answer);
    expect(told).not.toMatch(/undefined|: Error: /);
    expectWork(lastWork, { kind, outcome: 'bad', text: told });
    expect(logOf(lastWork.id).work).toEqual(lastWork);
    expect(messages(lastWork.id).at(-1)).toBe(told);
    // A backup has no log of its own, so its failure has no lines to keep.
    expect(failedWork).toEqual(kind === 'backup' ? undefined : { id: lastWork.id, kind, endedAt: lastWork.endedAt });
  }, LONG);
});

describe('M10-8 12. an operation that throws', () => {
  it('update: the outcome has the reason, and the error reaches the caller', async () => {
    await runningBot(false);
    h.modeError = 'the mode file is locked';
    await expect(update()).rejects.toThrow('the mode file is locked');
    expectWork(stored().lastWork, { kind: 'update', outcome: 'bad', text: 'B1 could not be updated: the mode file is locked' });
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(notes()).toEqual({});
  }, LONG);

  it('stop: the same', async () => {
    writeBot(false);
    h.listError = 'the listing broke';
    await expect(stop()).rejects.toThrow('the listing broke');
    expectWork(stored().lastWork, { kind: 'stop', outcome: 'bad', text: 'B1 could not be stopped: the listing broke' });
    expect(notes()).toEqual({});
  }, LONG);

  it('backup: the same, and it no longer counts as running', async () => {
    await runningBot(true);
    // The folder is read before the dump begins; from the first look at the database on it cannot be made.
    fake.extra = (cmd, args) => {
      if (cmd === 'docker' && args.includes(DB)) fs.writeFileSync(path.join(h.dir, 'backups'), 'x');
      return undefined;
    };
    const err: any = await backup().then(() => null, e => e);
    expect(err).toBeInstanceOf(Error);
    expectWork(stored().lastWork, { kind: 'backup', outcome: 'bad', text: `The backup of B1 failed: ${err.message}` });
    expect(stored().backupRunning).toBeUndefined();
    expect(guards.isFleetBackupBusy('b1')).toBe(false);
  }, LONG);
});

describe('M10-8 13. a start on a running bot with a waiting change', () => {
  it('good', async () => {
    await pendingBot();
    const answer = await start();
    expect(answer).toMatchObject({ success: true });
    expectNoInnerFields(answer);
    expectWork(stored().lastWork, { kind: 'start', outcome: 'good', text: 'The waiting change was applied to B1.', waits: true });
  }, LONG);

  it('bad', async () => {
    await pendingBot();
    fake.upFail = /./;
    const answer = await start();
    expect(answer).toMatchObject({ success: false });
    expectNoInnerFields(answer);
    expectWork(stored().lastWork, { kind: 'start', outcome: 'bad', text: `The waiting change could not be applied to B1: ${plain(answer.error)}` });
  }, LONG);
});

describe('M10-8 14. docker gives no answer', () => {
  const STOP_UNSURE = "Can't confirm that B1 is stopped: docker did not say whether a part of it still runs.";
  const NO_CONFIRMATION = 'The stop failed (Docker command failed: down failed) and docker could not confirm whether the containers still run';
  beforeEach(() => runningBot(false), LONG);

  it('a stop with a failed down', async () => {
    failDown();
    fake.silent = ['ps'];
    expect(await stop()).toEqual({ success: false, error: NO_CONFIRMATION });
    expectWork(stored().lastWork, { kind: 'stop', outcome: 'unsure', text: STOP_UNSURE });
    expect(stored().failedWork).toBeUndefined();
    expect(messages(stored().lastWork.id).at(-1)).toBe(STOP_UNSURE);
  }, LONG);

  it('a stop without one', async () => {
    fake.silent = ['ps'];
    expect(await stop()).toEqual({ success: true, warning: 'The stop finished, but docker could not confirm that no container still runs' });
    expectWork(stored().lastWork, { kind: 'stop', outcome: 'unsure', text: STOP_UNSURE });
  }, LONG);

  it('a restart with a failed down', async () => {
    failDown();
    fake.silent = ['ps'];
    expect(await restart()).toEqual({ success: false, error: NO_CONFIRMATION });
    expectWork(stored().lastWork, { kind: 'restart', outcome: 'unsure', text: "Can't confirm whether B1 still runs: docker did not answer while it was stopped for the restart." });
    expect(stored().failedWork).toBeUndefined();
  }, LONG);

  it('a restart without one whose start goes well', async () => {
    fake.silent = ['ps'];
    const log = logCollectors.get('b1');
    let unseen = false;
    log.on('log', (entry: { message: string }) => { unseen ||= entry.message.includes('docker could not confirm that no container still runs'); });
    log.on('steps', () => { if (short(log.getSteps())?.endsWith('start:working')) fake.silent = []; });
    const answer = await restart();
    expect(unseen).toBe(true);
    expect(answer).toMatchObject({ success: true });
    expectNoInnerFields(answer);
    expectWork(stored().lastWork, { kind: 'restart', outcome: 'good', text: 'B1 was restarted.', waits: true });
  }, LONG);
});

describe('M10-8 15. how an update ends', () => {
  const online = async () => { await onlineBot(); botSays({ from: ['online'], to: ['online'] }); };
  it.each<[string, () => Promise<unknown>, string, string, true?]>([
    ['updated', () => runningBot(false), 'good', 'updated', true],
    ['updated, and docker does not answer', async () => { await runningBot(false); silentOnceStarted(); }, 'unsure', 'updated', true],
    ['updated, and docker does not say whether it restarts the container', async () => { await runningBot(false); restarts(null); }, 'unsure', 'updated', true],
    ['updated, and docker had restarted the container 3 times', async () => { await runningBot(false); restarts('false true 3'); }, 'unsure', 'updated', true],
    ["the same with the bot's online", async () => { await online(); restarts('false true 3'); }, 'good', 'updated'],
    ["updated, no answer of docker and the bot's online", async () => { await online(); silentOnceStarted(); }, 'good', 'updated'],
    ['built only, the bot is stopped', stoppedBot, 'good', 'updated'],
    ['failed', async () => { await runningBot(false); fake.buildFail = () => 'error TS2322'; }, 'bad', 'failed'],
    ['not online', async () => { await onlineBot(); botSays({ from: HELD, to: HELD }); }, 'bad', 'not-online'],
    ['went back', async () => { await onlineBot(); botSays({ from: ['online'], to: HELD }); }, 'bad', 'went-back'],
  ])('%s', async (_name, before, outcome, result, waits) => {
    await before();
    const lanes: any[] = [];
    fake.onBuild = () => { lanes.push(stored().lane); };
    const answer = await update();
    expect(answer.success).toBe(result === 'updated');
    expectNoInnerFields(answer);
    const { lastWork, lastUpdate } = stored();
    expect(lastUpdate.result).toBe(result);
    expectWork(lastWork, { kind: 'update', outcome, text: lastUpdate.text, waits });
    expect(lastUpdate.unsure).toBe(outcome === 'unsure' ? true : undefined);
    expect(lastUpdate.id).toBe(lastWork.id);
    expect(lanes[0].id).toBe(lastWork.id);
  }, LONG);
});

describe('M10-8 16. an update after one that went well a month ago', () => {
  const EARLIER = { id: 'earlier', result: 'updated', startedAt: '2026-11-27T10:00:00.000Z', finishedAt: '2026-11-27T10:05:00.000Z', text: 'Updated to 0a0a0a0 on 2026-11-27 10:05 UTC.' };

  it('its source is gone', async () => {
    await runningBot(false);
    patchRecord({ lastUpdate: EARLIER, sourceId: undefined });
    expect(await update()).toEqual({ success: false, error: 'This instance has no source, so there is nothing to update it from' });
    expect(stored().lastUpdate).toEqual(EARLIER);
    expectWork(stored().lastWork, { kind: 'update', outcome: 'bad', text: 'B1 could not be updated: This instance has no source, so there is nothing to update it from' });
  }, LONG);

  it('its lane cannot be written', async () => {
    await runningBot(false);
    patchRecord({ lastUpdate: EARLIER });
    const refused = refuseWrites(registryWhere(b1 => b1.lane?.op === 'update'));
    expect(await update()).toEqual({ success: false, error: 'The update did not start: the manager could not record it before changing anything (ENOSPC)' });
    expect(refused.hits).toBe(1);
    expect(stored().lastUpdate).toEqual(EARLIER);
    expectWork(stored().lastWork, { kind: 'update', outcome: 'bad', text: 'B1 could not be updated: the manager could not record it before changing anything (ENOSPC)' });
  }, LONG);

  it.each([
    ['good', () => {}, /^Updated to \w{7} on \d{4}-\d\d-\d\d \d\d:\d\d UTC\. The manager could not record how the update ended: ENOSPC\.$/],
    ['unsure', silentOnceStarted, /^Updated to \w{7} on \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Can't confirm whether the bot runs: docker did not answer\. The manager could not record how the update ended: ENOSPC\.$/],
  ] as const)('the save of its own end is refused and the save of the work is not: %s', async (outcome, before, text) => {
    await runningBot(false);
    moveOrigin(commits.to);
    patchRecord({ lastUpdate: EARLIER });
    before();
    const refused = refuseWrites(registryWhere(b1 => b1.lastUpdate?.id !== EARLIER.id));
    const answer = await update();
    expect(answer).toMatchObject({ success: true, warning: expect.stringContaining('The manager could not record how the update ended: ENOSPC') });
    expectNoInnerFields(answer);
    expect(refused.hits).toBe(1);
    expect(stored().lastUpdate).toEqual(EARLIER);
    const { lastWork } = stored();
    const own = lastWork.text.replace(WAITS, '');
    expect(own).toMatch(text);
    expect(own).toContain(`Updated to ${commits.to.slice(0, 7)} on `);
    expectWork(lastWork, { kind: 'update', outcome, text: own, waits: true });
  }, LONG);
});

describe('M10-8 what is refused', () => {
  it("17. a start refused inside the operation after the route's yes: bad, and the last failure keeps its lines", async () => {
    await runningBot(false);
    fake.buildFail = () => 'error TS2322';
    await build();
    const failed = stored().failedWork;
    expect(failed).toMatchObject({ kind: 'build' });
    const kept = logOf(failed.id);
    expect((await call('post', '/:id/start')).body).toMatchObject({ success: true });
    await idle();
    const { lastWork, failedWork } = stored();
    expectWork(lastWork, { kind: 'start', outcome: 'bad', text: 'B1 could not be started: Bot is already running', steps: '' });
    expect(failedWork).toEqual(failed);
    expect(logOf(failed.id)).toEqual(kept);
    expect(messages(lastWork.id)).toEqual(['B1 could not be started: Bot is already running']);
    expect(logFiles()).toEqual([`${failed.id}.json`, `${lastWork.id}.json`].sort());
  }, LONG);

  const RUNS = [start, stop, restart, build, update];

  it('18. a busy bot: nothing is stored', async () => {
    await runningBot(true);
    const before = { registry: registryText(), files: logFiles() };
    await containerManager.withExternalBotOp('b1', 'fleet-restore', async () => {
      for (const run of RUNS) await expect(run()).rejects.toThrow("Operation 'fleet-restore' is already in progress for this bot");
      expect((await call('post', '/:id/start')).status).toBe(409);
      expect(Object.keys(notes().b1).sort()).toEqual(['op', 'startedAt']);
    });
    expect({ registry: registryText(), files: logFiles() }).toEqual(before);
  }, LONG);

  it('18. a registry that does not read: nothing is stored', async () => {
    await runningBot(true);
    const files = logFiles();
    const good = registryText();
    fs.writeFileSync(registryFile, '{');
    for (const run of [...RUNS, backup]) expect(await run()).toMatchObject({ success: false, error: expect.stringContaining('cannot be read') });
    expect(registryText()).toBe('{');
    expect(logFiles()).toEqual(files);
    expect(notes()).toEqual({});
    fs.writeFileSync(registryFile, good);
  }, LONG);

  it('18. a backup whose slot is taken, and one of a bot without a database: nothing is stored', async () => {
    await runningBot(true);
    let before = { registry: registryText(), files: logFiles() };
    expect(guards.claimFleetBackupBusy('b1')).toBe(true);
    try {
      expect(await backup()).toEqual({ success: false, error: 'A backup, a restore or another operation on this database is in progress; wait for it to finish. No backup was made' });
    } finally {
      guards.releaseFleetBackupBusy('b1');
    }
    expect({ registry: registryText(), files: logFiles() }).toEqual(before);

    writeBot(false);
    before = { registry: registryText(), files: logFiles() };
    expect(await backup()).toEqual({ success: false, error: 'This manager holds no database of this bot. No backup was made' });
    expect({ registry: registryText(), files: logFiles() }).toEqual(before);
  }, LONG);

  it.each([
    ['without a lane', undefined],
    ['with a lane that the stop clears', { op: 'restart', id: 'l1', wasRunning: true, ended: true, startedAt: '2026-12-01T00:00:00.000Z' }],
  ])('19. a stop of a bot that does not run, %s: the failed update stays the last work', async (_name, lane) => {
    writeBot(false);
    await build();
    fake.buildFail = () => 'error TS2322';
    await update();
    patchRecord({ lane });
    const { lastWork, failedWork } = stored();
    expect(lastWork).toMatchObject({ kind: 'update', outcome: 'bad', seen: false });
    const files = logFiles();
    expect(await stop()).toEqual({ success: false, error: 'Bot is not running' });
    expect(stored().lane).toBeUndefined();
    expect(stored().lastWork).toEqual(lastWork);
    expect(stored().failedWork).toEqual(failedWork);
    expect(logFiles()).toEqual(files);
    expect(notes()).toEqual({});
    expect(await call('post', '/:id/stop')).toEqual({ status: 400, body: { success: false, error: 'Bot is not running' } });
  }, LONG);
});

describe('M10-8 20. a step of another operation, and an operation of another module', () => {
  it('leave the outcome, its file and a note without a work', async () => {
    await stoppedBot();
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ kind: 'stop', outcome: 'good' });
    const files = logFiles();
    const during: any[] = [];
    fake.onUp = () => { during.push(notes().b1); };
    onDocker('down', () => { during.push(notes().b1); return undefined; });

    expect(await containerManager.startBot('b1', { step: true })).toMatchObject({ success: true });
    expect(await containerManager.stopBot('b1', { step: true })).toMatchObject({ success: true });
    fake.upFail = /./;
    expect(await containerManager.startBot('b1', { step: true })).toMatchObject({ success: false });
    await containerManager.withExternalBotOp('b1', 'maintenance', async () => { during.push(notes().b1); });
    await containerManager.withLoggedExternalBotOp('b1', 'db-image', async () => { during.push(notes().b1); return { success: true }; });

    expect(during).toEqual(['start', 'stop', 'start', 'maintenance', 'db-image'].map(op => ({ op, startedAt: expect.stringMatching(ISO) })));
    expect(stored().lastWork).toEqual(lastWork);
    expect(stored().failedWork).toBeUndefined();
    expect(logFiles()).toEqual(files);
  }, LONG);
});

describe('M10-8 the last failure', () => {
  it('21. a start after a failed update: the outcome is the start\'s, and the lines of the update still stand', async () => {
    await stoppedBot();
    fake.buildFail = () => 'error TS2322';
    await update();
    const { failedWork } = stored();
    expect(failedWork).toMatchObject({ kind: 'update' });
    fake.buildFail = null;
    expect(await start()).toMatchObject({ success: true });
    expectWork(stored().lastWork, { kind: 'start', outcome: 'good', text: 'B1 was started.', waits: true });
    expect(stored().failedWork).toEqual(failedWork);
    const read = await call('get', '/:id/work-log', { query: { which: 'failed' } });
    expect(read).toMatchObject({ status: 200, body: { success: true, work: { id: failedWork.id, kind: 'update', outcome: 'bad' } } });
    expect(read.body.lines.some((l: any) => l.message.includes('error TS2322'))).toBe(true);
  }, LONG);

  it('22. a failed build, then a failed start: the failure is the start\'s, the file of the build is gone, and two files stand at most', async () => {
    writeBot(false);
    fake.buildFail = () => 'error TS2322';
    await build();
    const first = stored().failedWork;
    expect(first).toMatchObject({ kind: 'build' });
    expect(logFiles()).toEqual([`${first.id}.json`]);
    expect(await start()).toMatchObject({ success: false });
    const second = stored().failedWork;
    expect(second).toMatchObject({ kind: 'start', id: stored().lastWork.id });
    expect(logFiles()).toEqual([`${second.id}.json`]);
    fake.buildFail = null;
    for (let i = 0; i < 2; i++) {
      await build();
      expect(logFiles()).toEqual([`${second.id}.json`, `${stored().lastWork.id}.json`].sort());
    }
  }, LONG);
});

describe('M10-8 23. a backup beside a start', () => {
  it('the start ends first', async () => {
    await pendingBot(true);
    const { lastWork: earlier } = stored();
    expect(earlier).toMatchObject({ kind: 'build' });
    const [running] = await runningBackup();
    const { backupRunning } = stored();
    expect(backupRunning).toEqual({ id: expect.stringMatching(UUID), startedAt: expect.stringMatching(ISO), after: earlier.id });
    expect(await start()).toMatchObject({ success: true });
    await online();
    expect(stored().lastWork).toMatchObject({ kind: 'start', outcome: 'good' });
    expect(stored().backupRunning).toEqual(backupRunning);
    expect(stored().ranBeside).toEqual([backupRunning.id]);

    endDump!();
    expect(await running).toMatchObject({ success: true });
    expect(stored().lastWork).toMatchObject({ kind: 'backup', outcome: 'good', id: backupRunning.id, startedAt: backupRunning.startedAt });
    expect(stored()).not.toHaveProperty('backupRunning');
    expect(stored()).not.toHaveProperty('ranBeside');
  }, LONG);

  it('the backup ends first', async () => {
    await pendingBot(true);
    const [running] = await runningBackup();
    let release: () => void = () => {};
    h.held = new Promise<void>(r => { release = r; });
    const starting = start();
    try {
      const note = notes().b1;
      expect(note.work).toMatch(UUID);
      endDump!();
      expect(await running).toMatchObject({ success: true });
      expect(containerManager.isBotBusy('b1')).toBe('start');
      expect(stored().lastWork).toMatchObject({ kind: 'backup', outcome: 'good' });
      expect(stored()).not.toHaveProperty('backupRunning');
      expect(stored().ranBeside).toEqual([note.work]);
      release();
      expect(await starting).toMatchObject({ success: true });
      expect(stored().lastWork).toMatchObject({ kind: 'start', outcome: 'unsure', waits: true, id: note.work });
      expect(stored()).not.toHaveProperty('ranBeside');
    } finally {
      endDump!();
      release();
      await Promise.allSettled([running, starting]);
    }
  }, LONG);
});

describe('M10-8 24. who began an update', () => {
  it.each<[string, () => Promise<void>]>([
    ['schedule', async () => { patchRecord({ autoUpdate: true, autoUpdateInterval: 1000 }); updaterTick(); }],
    ['bot', async () => { expect(await requestUpdate()).toMatchObject({ success: true, message: 'Update started' }); }],
    ['person', async () => { expect((await call('post', '/:id/update')).body).toMatchObject({ success: true }); }],
  ])('%s', async (by, begin) => {
    await runningBot(false);
    moveOrigin(commits.to);
    let lane: any;
    fake.onBuild = () => { lane = stored().lane; };
    try {
      await begin();
      await vi.waitFor(() => expect(stored().lastUpdate).toBeDefined(), { timeout: 30_000, interval: 5 });
      await idle();
    } finally {
      instanceUpdater.stopInstanceUpdater();
    }
    expectWork(stored().lastWork, { kind: 'update', outcome: 'good', text: stored().lastUpdate.text, by, waits: true });
    expect(lane).toMatchObject({ op: 'update', by });
  }, LONG);
});

describe('M10-8 25. a stop after a build', () => {
  it("the build log in memory is still the build's, and the file of the stop has its lines", async () => {
    await runningBot(false);
    await build();
    const log = logCollectors.get('b1');
    const before = log.getLogs();
    expect(before.length).toBeGreaterThan(0);
    expect(await stop()).toMatchObject({ success: true });
    expect(logCollectors.get('b1')).toBe(log);
    expect(log).toMatchObject({ opName: 'build', opState: 'done' });
    expect(log.getLogs()).toEqual(before);
    expect(stored().lastWork).toMatchObject({ kind: 'stop' });
    expect(messages(stored().lastWork.id)).toEqual(['[Stop] Stopping containers (b1)...', '[Stop] Containers stopped']);
  }, LONG);
});

describe('M10-8 26. a failure is said once', () => {
  const now = () => call('post', '/:id/fleet-backups/now');

  it('a backup whose pg_dump fails', async () => {
    await runningBot(true);
    dumpFails = 'pg_dump: error: connection lost';
    expect(await now()).toEqual({ status: 200, body: { success: false, error: 'The backup failed: pg_dump exited with code 1: pg_dump: error: connection lost' } });
    expectWork(stored().lastWork, { kind: 'backup', outcome: 'bad', text: 'The backup of B1 failed: pg_dump exited with code 1: pg_dump: error: connection lost' });
  }, LONG);

  it('a backup whose database does not run', async () => {
    await runningBot(true);
    fake.containers[DB].state = 'exited';
    expect(await now()).toEqual({ status: 200, body: { success: false, error: 'The database container is not running, so no backup was made' } });
    expectWork(stored().lastWork, { kind: 'backup', outcome: 'bad', text: 'No backup of B1 was made: its database is not running.' });
    expect(stored()).not.toHaveProperty('backupRunning');
  }, LONG);

  it('a stop after which a container still runs', async () => {
    await runningBot(false);
    onDocker('down', () => ({ code: 0, out: '', err: '' }));
    expect(await stop()).toEqual({ success: false, error: 'The stop failed: 1 container of the project still run' });
    expectWork(stored().lastWork, { kind: 'stop', outcome: 'bad', text: 'B1 could not be stopped: 1 container of the project still run' });
  }, LONG);

  it('a restart whose stop leaves containers running: the text says that the stop failed', async () => {
    await runningBot(true);
    fake.extra = (cmd, args) => {
      if (cmd !== 'docker') return undefined;
      if (args[0] === 'compose' && args.includes('rm')) return { code: 0, out: '', err: '' };
      if (args[0] === 'ps' && args.includes('label=com.docker.compose.service=app')) return { code: 0, out: 'aaa111\nbbb222\n', err: '' };
      return undefined;
    };
    expect(await restart()).toEqual({ success: false, error: 'The stop failed: 2 containers of the project still run' });
    expectWork(stored().lastWork, { kind: 'restart', outcome: 'bad', text: 'B1 could not be restarted: The stop failed: 2 containers of the project still run' });
  }, LONG);

  it('a restart whose lane cannot be written', async () => {
    await runningBot(false);
    refuseWrites(registryWhere(b1 => b1.lane?.op === 'restart'));
    expect(await restart()).toEqual({ success: false, error: 'The restart did not start: the manager could not record it before changing anything (ENOSPC)' });
    expectWork(stored().lastWork, { kind: 'restart', outcome: 'bad', text: 'B1 could not be restarted: the manager could not record it before changing anything (ENOSPC)' });
  }, LONG);
});

describe('M10-8 33. the registry refuses a write of a work', () => {
  const noTmp = () => expect(fs.readdirSync(h.dir, { recursive: true }).map(String).filter(f => f.endsWith('.json.tmp'))).toEqual([]);

  it('the end of a failed start: the outcome is served from memory, and the old files stay', async () => {
    writeBot(false);
    fake.buildFail = () => 'error TS2322';
    await build();
    const usual = await start();
    const before = { files: logFiles(), work: stored().lastWork };
    expect(before.work).toMatchObject({ kind: 'start', outcome: 'bad' });
    const refused = refuseWrites(newOutcome());
    const answer = await start();
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    noTmp();
    expect(answer).toEqual(usual);
    expect(stored().lastWork).toEqual(before.work);
    const served = (await list()).bots[0].lastWork;
    expect(served.id).not.toBe(before.work.id);
    expectWork(served, { kind: 'start', outcome: 'bad', text: `B1 could not be started: ${plain(usual.error)}${NOT_SAVED}` });
    for (const file of before.files) expect(logFiles()).toContain(file);
    expect(containerManager.isBotBusy('b1')).toBeNull();
    expect(notes()).toEqual({});
  }, LONG);

  it('the begin of a backup: it goes on, and the list serves it from memory', async () => {
    await runningBot(true);
    const refused = refuseWrites(registryWhere(b1 => !!b1?.backupRunning));
    const [running] = await runningBackup();
    try {
      expect(refused.hits).toBe(1);
      expect(registryText()).toBe(refused.before);
      noTmp();
      expect((await list()).bots[0].backupRunning).toEqual({ id: expect.stringMatching(UUID), startedAt: expect.stringMatching(ISO) });
    } finally {
      endDump!();
    }
    const answer: any = await running;
    expect(answer).toEqual({ success: true, file: expect.stringMatching(/\.dump$/) });
    expectWork(stored().lastWork, { kind: 'backup', outcome: 'good', text: `The backup of B1 is made: ${answer.file}` });
    expect((await list()).bots[0].backupRunning).toBeNull();
  }, LONG);

  it('the end of a backup: the registry stays, and the list serves its outcome and no running backup', async () => {
    await runningBot(true);
    const refused = refuseWrites(newOutcome());
    const answer: any = await backup();
    expect(answer).toEqual({ success: true, file: expect.stringMatching(/\.dump$/) });
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    expect(stored().backupRunning).toBeDefined();
    noTmp();
    const [bot] = (await list()).bots;
    expectWork(bot.lastWork, { kind: 'backup', outcome: 'good', text: `The backup of B1 is made: ${answer.file}${NOT_SAVED}` });
    expect(bot.backupRunning).toBeNull();
  }, LONG);

  it('the end of a backup whose bot is gone', async () => {
    await runningBot(true);
    const [running] = await runningBackup();
    fs.writeFileSync(registryFile, JSON.stringify({ instances: {} }));
    const refused = refuseWrites(registryWhere((_b1, registry) => !!registry.goneWork));
    endDump!();
    const answer: any = await running;
    expect(answer).toEqual({ success: true, file: expect.stringMatching(/\.dump$/) });
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    noTmp();
    const { goneWork } = await list();
    expect(goneWork).toEqual([{ botId: 'b1', name: 'B1', work: expect.any(Object) }]);
    expectWork(goneWork[0].work, { kind: 'backup', outcome: 'good', text: `The backup of B1 is made: ${answer.file}${NOT_SAVED}` });
  }, LONG);

  it.each([true, false])('the 21st outcome of a bot that is gone, its save refused: %s. The lines of the oldest go only with its entry', async (refuse) => {
    await runningBot(true);
    const work = { kind: 'backup', by: 'person', outcome: 'good', text: 'made', startedAt: '2026-12-01T00:00:00.000Z', endedAt: '2026-12-01T00:01:00.000Z', seen: false, steps: [], log: true };
    const kept = Array.from({ length: 20 }, (_, i) => ({ botId: `g${i}`, name: `G${i}`, work: { id: `w${i}`, ...work } }));
    const oldest = path.join(h.dir, 'work-logs', 'g19', 'w19.json');
    fs.mkdirSync(path.dirname(oldest), { recursive: true });
    fs.writeFileSync(oldest, JSON.stringify({ work: kept[19].work, lines: [] }));
    const [running] = await runningBackup();
    fs.writeFileSync(registryFile, JSON.stringify({ instances: {}, goneWork: kept }));
    const refused = refuseWrites(registryWhere((_b1, registry) => refuse && registry.goneWork[0].botId === 'b1'));
    endDump!();
    expect(await running).toMatchObject({ success: true });
    expect(refused.hits).toBe(refuse ? 1 : 0);
    const ids = JSON.parse(registryText()).goneWork.map((g: any) => g.botId);
    expect(ids).toEqual(refuse ? kept.map(g => g.botId) : ['b1', ...kept.slice(0, 19).map(g => g.botId)]);
    expect(fs.existsSync(oldest)).toBe(refuse);
  }, LONG);
});

describe('M10-8 34. an outcome held in memory, before a start of the manager', () => {
  /** A good backup whose end was not saved; writes work again after it. */
  async function heldBackup(): Promise<{ id: string; text: string }> {
    const refused = refuseWrites(newOutcome());
    const answer: any = await backup();
    refused.lift();
    expect(refused.hits).toBe(1);
    const { lastWork } = (await list()).bots[0];
    expect(lastWork.text).toBe(`The backup of B1 is made: ${answer.file}${NOT_SAVED}`);
    expect(stored().backupRunning).toBeDefined();
    return { id: lastWork.id, text: `The backup of B1 is made: ${answer.file}` };
  }

  it('then a start that saves: its outcome stands, and no backup runs on the disk', async () => {
    await pendingBot(true);
    await heldBackup();
    expect(await start()).toMatchObject({ success: true });
    const { lastWork } = stored();
    expectWork(lastWork, { kind: 'start', outcome: 'good', text: 'The waiting change was applied to B1.', waits: true });
    expect(stored()).not.toHaveProperty('backupRunning');
    expect((await list()).bots[0].lastWork).toEqual(lastWork);
  }, LONG);

  it('then it is marked seen: the whole outcome is saved with the mark', async () => {
    await runningBot(true);
    const { id, text } = await heldBackup();
    expect(await markSeen(id)).toEqual({ status: 200, body: { success: true, seen: true } });
    const { lastWork } = stored();
    expect(lastWork.id).toBe(id);
    expectWork(lastWork, { kind: 'backup', outcome: 'good', text, seen: true });
    expect(stored()).not.toHaveProperty('backupRunning');
    expect((await list()).bots[0].lastWork).toEqual(lastWork);
  }, LONG);
});

describe('M10-8 refused files, notes and marks', () => {
  it('35. the log file: the outcome is saved without a log, and the route says why', async () => {
    await runningBot(false);
    const refused = refuseWrites(file => file.includes('work-logs'));
    expect(await stop()).toEqual({ success: true });
    expect(refused.hits).toBe(1);
    const { lastWork } = stored();
    expectWork(lastWork, { kind: 'stop', outcome: 'good', text: 'B1 was stopped.', log: false });
    expect(await call('get', '/:id/work-log')).toEqual({ status: 200, body: { success: true, work: lastWork, lines: null, why: 'The lines of this work were not kept.' } });
  }, LONG);

  it.each([
    ['refused at the begin, and its removal at the end', 2, () => true],
    ['written, and its removal refused at the end', 1, (data: any) => !data.b1],
  ])('36. the note %s: the work runs and is logged, with one outcome', async (_name, refusals, match) => {
    await stoppedBot();
    const errors = vi.mocked(console.error);
    const before = stored().lastWork?.id;
    const refused = refuseWrites((file, data) => file.endsWith('active-ops.json') && match(data));
    errors.mockClear();
    expect(await start()).toMatchObject({ success: true });
    expect(refused.hits).toBe(refusals);
    const told = errors.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Error] b1:'));
    expect(told).toEqual([
      ...(refusals === 2 ? ['[Error] b1: the start was not recorded, so a manager restart during it will not be reported: ENOSPC'] : []),
      '[Error] b1: the record of the finished start could not be removed, so the next manager start may report it as cut short: ENOSPC',
    ]);
    expect(logCollectors.get('b1')).toMatchObject({ opName: 'start', opState: 'done' });
    const { lastWork } = stored();
    expectWork(lastWork, { kind: 'start', outcome: 'good', text: 'B1 was started.', waits: true });
    expect(refused.outcomes.filter(id => id !== before)).toEqual([lastWork.id]);
    expect(logFiles()).toEqual([`${lastWork.id}.json`]);
    if (refusals === 1) expect(notes().b1.work).toBe(lastWork.id);
  }, LONG);

  it('37. the mark: 500 with the reason, and still unseen after a new read', async () => {
    await runningBot(false);
    await stop();
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ kind: 'stop', seen: false });
    const refused = refuseWrites(registryWhere(b1 => b1.lastWork?.seen === true));
    expect(await markSeen(lastWork.id)).toEqual({ status: 500, body: { success: false, error: 'The mark could not be saved: ENOSPC' } });
    expect(refused.hits).toBe(1);
    expect(registryText()).toBe(refused.before);
    expect(stored().lastWork.seen).toBe(false);
    expect((await list()).bots[0].lastWork).toEqual(lastWork);
  }, LONG);
});
