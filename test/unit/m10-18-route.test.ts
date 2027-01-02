// M10-18B: the requests of a restore, the present route through the chain, and what other works see of it. Real
// containerManager, maintenance, setAside and routes over a fake docker and a fake Postgres, as in m10-18-parts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-18-route-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  const state = {
    dir,
    /** Every call to docker with its arguments whole, and the stops, starts and login reads between them. */
    log: [] as string[],
    /** What docker runs of each bot; null: docker does not answer. */
    live: {} as Record<string, string[] | null>,
    onCall: null as null | ((line: string) => void),
    /** The first call whose line has `word` waits until the test lets it go. */
    hold: null as null | { word: string; hit: boolean; wait: Promise<void> },
    pushes: [] as Array<{ type: string; data: any }>,
    said(line: string): void {
      state.log.push(line);
      state.onCall?.(line);
    },
    pass(line: string): Promise<void> | null {
      const hold = state.hold;
      if (!hold || hold.hit || !line.includes(hold.word)) return null;
      hold.hit = true;
      return hold.wait;
    },
  };
  return state;
});

vi.mock('../../src/docker/processStart', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/processStart')>();
  return {
    ...real,
    startProcess: (cmd: string, args: readonly string[], opts?: any) => { h.said(args.join(' ')); return real.startProcess(cmd, args, opts); },
    execFileGuarded: (cmd: string, args: readonly string[], opts: any, cb: any) => { h.said(args.join(' ')); return real.execFileGuarded(cmd, args, opts, cb); },
  };
});
vi.mock('child_process', async (importOriginal) => {
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const base = await (await import('./nm31-run')).childProcessMock(await importOriginal(), require('fs')) as any;
  const fakes = await import('./restore-fake');
  const toc = fakes.withTocFake(base.spawn);
  // Of the calls of dbm_meta only the one right after the drop writes the backup's rows; every other one is of an order.
  const plainSpawn = (cmd: string, args: string[], opts?: any) => (fakes.isMetaTx(args) && (!fakes.claimDb.dropSeen || fakes.claimDb.metaTxArgs) ? base.spawn : toc)(cmd, args, opts);
  const spawn = (cmd: string, args: string[], opts?: any) => {
    const held = h.pass(args.join(' '));
    if (!held) return plainSpawn(cmd, args, opts);
    const outer: any = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    let inner: any = null;
    outer.kill = () => inner?.kill() ?? true;
    void held.then(() => {
      inner = plainSpawn(cmd, args, opts);
      outer.stdin.pipe(inner.stdin);
      inner.stdout.pipe(outer.stdout);
      inner.stderr.pipe(outer.stderr);
      inner.on('close', (code: number) => setImmediate(() => outer.emit('close', code)));
    });
    return outer;
  };
  const answered = fakes.withRestoreFakes(base.execFile);
  const plainExecFile = (cmd: string, args: string[], opts: any, cb: any) => {
    const name = String(args[args.length - 1]);
    if (args[0] === 'stop') for (const [id, names] of Object.entries(h.live)) if (names) h.live[id] = names.filter(n => n !== name);
    return answered(cmd, args, opts, cb);
  };
  const execFile = (cmd: string, args: string[], opts: any, cb: any) => {
    const held = h.pass(args.join(' '));
    if (!held) return plainExecFile(cmd, args, opts, cb);
    void held.then(() => plainExecFile(cmd, args, opts, cb));
    return new EventEmitter();
  };
  const exec = (command: string, opts: any, cb?: any) => { h.said(command); return base.exec(command, opts, cb); };
  return { ...base, execFile, exec, spawn, default: { ...base.default, execFile, exec, spawn } };
});
vi.mock('fs', async (importOriginal) => (await import('./nm31-run')).fsMock(await importOriginal<typeof import('fs')>()));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const { run } = await import('./nm31-run');
  return {
    ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
    volumeState: (name: string) => run.volumes[name] ?? 'absent',
    listBotContainersAsync: async () => [],
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_wss: unknown, type: string, data: any) => { h.pushes.push({ type, data }); } }));

import express from 'express';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { logCollectors } from '../../src/build/logCollector';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as appHookClient from '../../src/instance/appHookClient';
import * as backupCheck from '../../src/instance/backupCheck';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import { chainOpenText, chainRules, resumeChains } from '../../src/instance/chain';
import * as dbLogin from '../../src/instance/dbLogin';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { claimFleetBackupBusy, isFleetBackupBusy, releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import * as fleetJoin from '../../src/instance/fleetJoin';
import * as maintenance from '../../src/instance/maintenance';
import { damageTiming } from '../../src/instance/setAside';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { fenceOwners } from './fence-fake';
import { COPY_PEM } from './join-fake';
import { docker, resetDocker } from './nm2-docker';
import { clearRegistry, dumpsDir, seedBot, startedWithTick, stored, tickOnce } from './nm2-harness';
import { resetRun, run } from './nm31-run';
import { soDbOf } from './nm31-save';
import { answerDatabase, app, CONTAINER, db, patchRegistry, resetSeed, seedMain, SMDB } from './nm31-seed';
import { claimDb, resetClaimDb, writeDumpMeta } from './restore-fake';

const FILE = 'daily-2026-12-20T04-00-00-000Z.dump';
const TAKEN = Date.parse('2026-12-20T04:00:00.000Z');
const ENOSPC = 'ENOSPC: no space left on device, write';
const PANIC = 'PANIC:  could not locate a valid checkpoint record';
const NOTE = 'The bot stays in its state until you choose Running on its State screen. Then the bot loads the restored data: a process of it that ran before the restore, on this machine or another, restarts itself first. The State screen says whether the bot here confirmed its restart.';
const two = (n: number) => String(n).padStart(2, '0');
/** The time of the backup as the manager's own clock shows it. */
const BACKUP = (() => { const t = new Date(TAKEN); return `the backup of ${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())} ${two(t.getHours())}:${two(t.getMinutes())}`; })();
const G = `Bot a is back to ${BACKUP}.`;
const CUT = "The restore of Bot a was cut off: can't confirm how it ended.";
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
const BUSY = 'Bot a is being worked on (restore). Nothing was changed.';
const NO_STEPS = {
  stopped: [], preRestoreDump: null, restored: false, claimFloor: null, guildsRaised: null, claimRaisedTo: null, shardClaimsRaised: null, shardClaimsExpired: null,
  botState: null, restarted: [], generation: null, counts: null,
};
const DUMP = expect.stringMatching(/^pre-restore-.*\.dump$/);
const STEPS = (over: Record<string, unknown> = {}) => ({
  stopped: [], preRestoreDump: DUMP, restored: true, claimFloor: 7, guildsRaised: ['g1', 'g2'], claimRaisedTo: 8, shardClaimsRaised: null, shardClaimsExpired: null,
  botState: 'maintenance', restarted: [], generation: 6, counts: { result: 'matched', tables: 2, rows: 3, text: null }, ...over,
});

// ─── The saves of the registry ───

interface Saved { a?: any; b?: any }
const registryFile = path.join(h.dir, 'instances.json');
const registryText = () => fs.readFileSync(registryFile, 'utf-8');
const savedOf = (file: string): Saved => JSON.parse(fs.readFileSync(file, 'utf-8')).instances;
let saves: Saved[] = [];
let refuseSave: null | ((next: Saved) => boolean) = null;
let onSave: null | ((now: Saved) => void) = null;
const isRegistry = (file: string) => path.resolve(file) === path.resolve(registryFile);
/** The steps of the chain as the saves wrote them, each once. */
const chainSteps = () => saves.map(s => s.a?.chain?.step).filter((step, i, all) => step && step !== all[i - 1]);

// ─── The routes ───

type Answer = { status: number; body: any };
let server: http.Server;
let port = 0;
async function listen(routes: typeof createBotRoutes): Promise<void> {
  const web = express();
  web.use(express.json());
  web.use('/api/bots', routes({ clients: new Set() } as any));
  server = http.createServer(web);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as net.AddressInfo).port;
}
/** `body` is null for an answer that is not JSON, such as the one for a route that does not exist. `hangUp`: the client goes as soon as it has the answer. */
function call(method: string, route: string, body?: unknown, hangUp = false): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const headers = text ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: `/api/bots${route}`, agent: false, headers }, (res) => {
      let all = '';
      res.on('data', c => { all += c; });
      res.on('end', () => {
        if (hangUp) req.destroy();
        let parsed: any = null;
        try { parsed = JSON.parse(all); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(text);
  });
}
/** The frames of the bot's stream; the stream ends with the operation. */
function stream(): { frames: any[]; ended: Promise<void>; close: () => void } {
  const frames: any[] = [];
  let req!: http.ClientRequest;
  const ended = new Promise<void>((resolve, reject) => {
    req = http.request({ host: '127.0.0.1', port, path: '/api/bots/a/build-logs', agent: false }, (res) => {
      let rest = '';
      res.on('data', (c) => {
        const parts = (rest + c).split('\n\n');
        rest = parts.pop()!;
        for (const part of parts) if (part.startsWith('data: ')) frames.push(JSON.parse(part.slice(6)));
      });
      res.on('end', () => resolve());
      res.on('error', () => resolve());
    });
    req.on('error', reject);
    req.end();
  });
  ended.catch(() => {});
  return { frames, ended, close: () => req.destroy() };
}
const row = async (id = 'a') => {
  const { status, body } = await call('GET', '');
  expect(status).toBe(200);
  return body.bots.find((b: any) => b.id === id);
};
const presentRestore = (choices: Record<string, unknown> = {}) => call('POST', '/a/fleet-backups/restore', { file: FILE, ...choices });
const newRestore = (body: unknown = { file: FILE }, hangUp = false) => call('POST', '/a/restore', body, hangUp);
/** A restore that the new route took; its id. */
async function begun(body?: unknown, hangUp = false): Promise<string> {
  const answer = await newRestore(body, hangUp);
  expect(answer).toEqual({ status: 200, body: { success: true, opId: expect.any(String) } });
  return answer.body.opId;
}

// ─── The bots ───

let damaged = false;
let oldVolume = '';
const onDamaged = () => damaged && stored().fleetDb.volume === oldVolume;
const appUp = (id: string, up: boolean | null) => {
  app[id] = up;
  h.live[id] = up === null ? null : up ? [`bot${id}-app`] : [];
};
const share = (id: string, runs: string[], record: Record<string, unknown> = {}) => {
  seedBot({ sourceUrl: SMDB, ...record }, id);
  envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: envManager.getEnvVars('a').DATA_BACKEND_URL });
  h.live[id] = runs;
};
const copyOf = (id: string) => ({ fleetDbReplica: { containerName: `bot${id}-copy`, volume: `bot${id}-copy-data`, slot: 's', primaryHost: 'main.invalid', primaryPort: 15432, certHost: 'x' } });
const quiet = () => { h.log.length = 0; h.pushes.length = 0; saves = []; claimDb.genEvents.length = 0; };
/** a runs in Running, by a real order. */
async function running(): Promise<void> {
  appUp('a', true);
  const r = await containerManager.withExternalBotOp('a', 'seed', () => maintenance.runOrderInOp('a', 'running', 'Back soon', 'seed'));
  expect(r).toMatchObject({ settled: true });
  quiet();
}
function inMaintenance(): void {
  patchRegistry('a', { maintenance: { ...stored().maintenance, state: 'maintenance' } });
  appUp('a', true);
  quiet();
}
const held = (id: string) => containerManager.databaseHoldRefusal(id, 'Start') !== null;
const botLines = () => h.log.filter(l => l.startsWith('[bot]'));
const at = (word: string) => h.log.findIndex(l => l.includes(word));
const passwordOf = () => decodeURIComponent(new URL(envManager.getEnvVars('a').DATA_BACKEND_URL).password);

// Taken before a case replaces them.
const realStart = containerManager.startBot;
const realStop = containerManager.stopBot;

// ─── The end of a work ───

const WAIT_MS = 15_000;
const settled = (check: () => void) => vi.waitFor(check, { timeout: WAIT_MS, interval: 5 });
const idle = () => settled(() => expect(containerManager.isBotBusy('a')).toBeNull());
/** The outcome of the work with this id, once the lock is free. */
async function ended(id?: string): Promise<any> {
  await idle();
  const work = stored().lastWork;
  expect(work, 'the restore left no outcome').toMatchObject({ kind: 'restore', by: 'person', ...(id ? { id } : {}) });
  expect(stored()).not.toHaveProperty('chain');
  expect([isFleetBackupBusy('a'), held('a'), held('b')]).toEqual([false, false, false]);
  return work;
}
/** The steps without those that were not needed. */
const short = (steps: any[]) => steps.filter(s => s.state !== 'not-needed').map(s => `${s.id}:${s.state}`).join(' ');
const workFile = (id: string) => path.join(h.dir, 'work-logs', 'a', `${id}.json`);
const linesOf = (id: string): string[] => JSON.parse(fs.readFileSync(workFile(id), 'utf-8')).lines.map((l: any) => l.message);
/** The long text can hold more than one line, and the file keeps them apart. */
const logText = (id: string) => linesOf(id).join('\n');

let letGo: () => void = () => {};
/** Holds the first call to docker, or to the fakes of the bots, whose line has `word`. */
function holdAt(word: string): { reached: () => Promise<void>; release: () => void } {
  let release!: () => void;
  const hold = { word, hit: false, wait: new Promise<void>((resolve) => { release = resolve; }) };
  h.hold = hold;
  letGo = release;
  return { reached: async () => { await settled(() => expect(hold.hit, `the restore never came to ${word}`).toBe(true)); }, release };
}

beforeAll(() => listen(createBotRoutes));
beforeEach(async () => {
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  resetDocker();
  resetRun();
  resetClaimDb({ generation: { generation: 5, machine: 'this', since: null } });
  fenceOwners.clear();
  clearRegistry();
  for (const name of ['bots', 'backups', 'work-logs', 'active-ops.json']) fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
  containerManager.loadOpRecords();
  containerManager.setContainerBroadcast((type, data) => { h.pushes.push({ type, data }); });
  resetSeed();
  maintenance.resetMaintenanceState();
  for (const id of ['a', 'b', 'c']) forgetReport(id);
  damaged = false;
  damageTiming.gapMs = 1;
  refuseSave = null;
  onSave = null;
  Object.assign(h, { onCall: null, hold: null, live: {} });
  await seedMain();
  answerDatabase();
  db.login = { ok: true, login: { inRecovery: false, canLogin: false, sessions: 0 } };
  vi.spyOn(dbLogin, 'readBotLogin').mockImplementation(async () => {
    h.said('[login] read');
    if (onDamaged()) return { ok: false, error: 'the container is restarting' } as any;
    return soDbOf(CONTAINER).order?.state === 'running' ? { ok: true, login: { inRecovery: false, canLogin: true, sessions: 0 } } : db.login;
  });
  vi.spyOn(dbLogin, 'blockBotLogin').mockResolvedValue({ ok: true } as any);
  vi.spyOn(dbLogin, 'endBotSessions').mockResolvedValue({ ok: true });
  vi.spyOn(appHookClient, 'callAppHook').mockResolvedValue({ ok: true, status: 200, body: { saved: true, restarting: false } } as any);
  vi.spyOn(containerManager, 'runningInstanceContainers').mockImplementation(async id => (id in h.live ? h.live[id] : []));
  vi.spyOn(containerManager, 'liveContainerNames').mockImplementation(async id => (id in h.live ? h.live[id] : []));
  vi.mocked(containerManager.runningAppContainer).mockImplementation(async (bot: any) => (app[bot.id] === null ? undefined : app[bot.id] ? `app-of-${bot.id}` : null));
  const stop = (id: string) => {
    if (h.live[id]?.every(n => n === `bot${id}-copy`)) return { success: false, error: 'Bot is not running' };
    appUp(id, false);
    return { success: true };
  };
  vi.spyOn(containerManager, 'stopBot').mockImplementation(async (id, opts) => {
    h.said(`[bot] stop ${id} ${JSON.stringify(opts ?? {})}`);
    await h.pass(`[bot] stop ${id}`);
    return stop(id);
  });
  vi.spyOn(containerManager, 'stopBotInOp').mockImplementation(async (id) => {
    h.said(`[bot] stop ${id} in the operation`);
    await h.pass(`[bot] stop ${id}`);
    const r = stop(id);
    // The stop of the host takes its database down with it.
    if (r.success) docker.running[CONTAINER] = false;
    return r;
  });
  vi.spyOn(containerManager, 'startBot').mockImplementation(async (id, opts) => {
    h.said(`[bot] start ${id} ${JSON.stringify(opts ?? {})}`);
    await h.pass(`[bot] start ${id}`);
    appUp(id, true);
    return { success: true };
  });
  vi.spyOn(containerManager, 'startBotInOp').mockImplementation(async (id) => {
    h.said(`[bot] start ${id} in the operation`);
    logCollectors.get(id).step('start');
    await h.pass(`[bot] start ${id}`);
    appUp(id, true);
    return { success: true };
  });
  oldVolume = stored().fleetDb.volume;
  run.holderToBase = true;
  run.volumes[oldVolume] = 'exists';
  docker.running[CONTAINER] = true;
  docker.overrides.unshift(
    { match: a => a[0] === 'inspect' && a.join(' ').includes('.State.Restarting') && docker.running[CONTAINER] !== null, answer: () => ({ ok: true, stdout: onDamaged() && docker.running[CONTAINER] ? 'true true\n' : `${docker.running[CONTAINER] === true} false\n` }) },
    { match: a => a[0] === 'inspect' && a.join(' ').includes('.RestartCount'), answer: { ok: true, stdout: '3|1|false|\n' } },
    { match: a => a[0] === 'logs', answer: { ok: true, stderr: `LOG:  starting PostgreSQL 16.4\n${PANIC}\nLOG:  database system is shut down\n` } },
    { match: a => a.join(' ').includes('FROM pg_database WHERE datname'), answer: { ok: true, stdout: '1\n' } },
  );
  fs.mkdirSync(dumpsDir(), { recursive: true });
  fs.writeFileSync(path.join(dumpsDir(), FILE), 'dump');
  writeDumpMeta(dumpsDir(), FILE, undefined, { takenAt: TAKEN, dataAt: TAKEN });
  run.beforeRename = (from, to) => {
    if (isRegistry(to) && refuseSave?.(savedOf(from))) throw Object.assign(new Error(ENOSPC), { code: 'ENOSPC' });
  };
  run.afterRename = (_from, to) => {
    if (!isRegistry(to)) return;
    const now = savedOf(to);
    saves.push(now);
    onSave?.(now);
  };
  quiet();
});
afterEach(async () => {
  letGo();
  h.onCall = null;
  refuseSave = null;
  onSave = null;
  await idle();
  for (const id of ['a', 'b']) containerManager.endOnlineWait(id, 'test');
  for (const kind of ['made-up']) chainRules.delete(kind);
  releaseFleetBackupBusy('a');
  containerManager.releaseDatabaseLane(['a', 'b', 'c']);
  for (const id of ['a', 'b']) logCollectors.remove(id);
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

const ID = 'chain-18b-0001';
const chainOf = (over: Record<string, unknown> = {}): any => ({
  id: ID, kind: 'restore', step: 'check', startedAt: '2026-12-31T10:00:00.000Z', before: { state: 'running', ran: true, db: true }, restore: { file: FILE }, ...over,
});
/** A chain of a kind that only this file knows, run to its end on a bot; its work is the bot's last one. */
function madeUp(id: string, result: Record<string, unknown>, rec: Record<string, unknown> = {}): Promise<any> {
  chainRules.set('made-up', { word: 'made-up work', text: (_outcome, name) => `The made-up work of ${name} ended.`, resume: async () => ({ success: true }) });
  const record = chainOf({ id: `made-up-of-${id}`, kind: 'made-up', step: 'one', restore: undefined, ...rec });
  expect(containerManager.openChainIf(id, record)).toBeNull();
  return containerManager.runChain(id, record, 'person', async () => result as any);
}
/** The bot started a moment ago, and the manager waits for its "online". */
async function waitsForOnline(id: string): Promise<any> {
  await madeUp(id, { success: true, online: true, text: `Bot ${id} was started.` });
  const work = stored(id).lastWork;
  expect(work).toMatchObject({ waits: true, text: `Bot ${id} was started. ${WAITS}` });
  expect(stored(id).onlineWait).toMatchObject({ id: work.id });
  return work;
}

const RAN = 'check:done off:done backup:done restore:done return:done start:done';

describe('M10-18B 16: the client hangs up after the answer', () => {
  it('the answer comes while the backup is still checked, and the restore goes on to its good end and its online', async () => {
    await running();
    const check = holdAt('pg_restore -l');
    const id = await begun(undefined, true);
    await check.reached();
    expect(botLines()).toEqual([]);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true });
    expect(stored().chain).toMatchObject({ id, kind: 'restore', step: 'check', before: { state: 'running', ran: true, db: true }, restore: { file: FILE } });
    check.release();

    const waiting = await ended(id);
    expect(waiting).toMatchObject({ outcome: 'unsure', waits: true, text: `${G} ${WAITS}` });
    expect(short(waiting.steps)).toBe(`${RAN} online:working`);
    expect(botLines()).toEqual(['[bot] stop a in the operation', '[bot] start a in the operation']);
    expect(at('[bot] stop a')).toBeLessThan(at('ALTER SYSTEM SET default_transaction_read_only'));
    expect(at('pg_dump')).toBeLessThan(at('DROP DATABASE'));
    expect(at('DROP DATABASE')).toBeLessThan(at('[bot] start a'));
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'open' });
    expect(stored()).not.toHaveProperty('fleetRestoreError');

    recordReport('a', 'online');
    await settled(() => expect(stored()).not.toHaveProperty('onlineWait'));
    const work = stored().lastWork;
    expect(work).toMatchObject({ id, outcome: 'good', text: `${G} It is online.` });
    expect(short(work.steps)).toBe(`${RAN} online:done`);
    expect(JSON.parse(fs.readFileSync(workFile(id), 'utf-8')).work).toEqual(work);
  });
});

describe('M10-18B 17: a second bot on the same database that runs', () => {
  const ITS_WORK = { id: 'w-of-b', kind: 'build', by: 'person', outcome: 'good', text: 'Bot b was built. Its next start uses the new build.', startedAt: '2026-12-30T10:00:00.000Z', endedAt: '2026-12-30T10:01:00.000Z', seen: false, steps: [], log: false };
  const STOP_B = '[bot] stop b {"step":true}';
  const START_B = '[bot] start b {"step":true}';

  it('with no wait on it: stopped before the fence, started after the restore as a step, and the restore ends when that start returned', async () => {
    share('b', ['botb-app'], { lastWork: ITS_WORK });
    await running();
    const start = holdAt('[bot] start b');
    const id = await begun();
    await start.reached();
    expect(botLines()).toEqual(['[bot] stop a in the operation', STOP_B, START_B]);
    expect(at(STOP_B)).toBeLessThan(at('ALTER SYSTEM SET default_transaction_read_only'));
    expect(at(START_B)).toBeGreaterThan(at('ALTER SYSTEM RESET default_transaction_read_only'));
    expect(stored().chain).toMatchObject({ id, step: 'return', restore: { stopped: ['b'] } });
    expect(stored()).not.toHaveProperty('lastWork');
    start.release();
    expect((await ended(id)).text).toBe(`${G} ${WAITS}`);
    expect(stored('b').lastWork).toEqual(ITS_WORK);
    expect(stored('b')).not.toHaveProperty('onlineWait');
  });

  it('with its own wait for online: the wait ends at its stop, and no new one begins', async () => {
    share('b', ['botb-app']);
    await running();
    const of = await waitsForOnline('b');
    vi.mocked(containerManager.stopBot).mockImplementation(async (bot, opts) => {
      h.said(`[bot] stop ${bot} ${JSON.stringify(opts ?? {})}`);
      // The manager's own stop ends the wait; what it finds in this docker does not matter here.
      await realStop(bot, opts);
      appUp(bot, false);
      return { success: true };
    });
    const id = await begun();
    await ended(id);
    const END = { id: of.id, outcome: 'unsure', text: "Bot b was started. Can't confirm that it is online: its stop began before it said so." };
    expect(botLines()).toContain(START_B);
    expect(stored('b').lastWork).toMatchObject(END);
    expect(stored('b').lastWork).not.toHaveProperty('waits');
    expect(stored('b')).not.toHaveProperty('onlineWait');
    recordReport('b', 'online');
    expect(stored('b').lastWork).toMatchObject(END);
  });
});

describe('M10-18B 26: what the new route refuses, with the registry as it was', () => {
  const REFUSED = (status: number, error: unknown) => ({ status, body: { success: false, error } });
  const DOCKER_SILENT = 'Docker did not say whether the bot or its database runs, so nothing was changed; try again in a moment';
  const SLOT = 'A backup of its database or another work on it is running, so nothing was changed; try again when that has ended';
  const OPEN = () => chainOf({ kind: 'changes', id: 'chain-other', step: 'save', restore: undefined });
  let after: () => void | Promise<void> = () => {};
  beforeEach(async () => { after = () => {}; await running(); });
  afterEach(() => after());

  it.each([
    ['no file', () => {}, {}, () => REFUSED(400, 'file is required')],
    ['a file that is no text', () => {}, { file: 7 }, () => REFUSED(400, 'file is required')],
    ['a file with a path', () => {}, { file: '../b/x.dump' }, () => REFUSED(400, 'file must be a bare file name')],
    ['a file with a path of Windows', () => {}, { file: '..\\x.dump' }, () => REFUSED(400, 'file must be a bare file name')],
    ['answers, which this part does not know (ruling 8)', () => {}, { file: FILE, answers: 'w1' }, () => REFUSED(400, 'The request could not be read: answers is not known')],
    ['a mark that is too short', () => {}, { file: FILE, request: 'short' }, () => REFUSED(400, expect.stringMatching(/^The request could not be read: request /))],
    ['a mark with a sign that none has', () => {}, { file: FILE, request: 'mark_0123456789' }, () => REFUSED(400, expect.stringMatching(/^The request could not be read: request /))],
    ['a mark that is no text', () => {}, { file: FILE, request: 1234567890 }, () => REFUSED(400, expect.stringMatching(/^The request could not be read: request /))],
    ['docker that is silent on the app', () => appUp('a', null), { file: FILE }, () => REFUSED(409, DOCKER_SILENT)],
    ['docker that is silent on the database', () => { docker.running[CONTAINER] = null; }, { file: FILE }, () => REFUSED(409, DOCKER_SILENT)],
    ['an operation that runs', () => {
      let end!: () => void;
      const op = containerManager.withExternalBotOp('a', 'start', () => new Promise<void>((resolve) => { end = resolve; }));
      after = () => { end(); return op; };
    }, { file: FILE }, () => REFUSED(409, 'Bot a is being worked on (start). Nothing was changed.')],
    ['a chain that waits', () => { expect(containerManager.openChainIf('a', OPEN())).toBeNull(); }, { file: FILE }, () => REFUSED(409, chainOpenText(OPEN()))],
    ['a backup that runs', () => { expect(claimFleetBackupBusy('a')).toBe(true); }, { file: FILE }, () => REFUSED(409, SLOT)],
    ['a file that is not there', () => {}, { file: 'daily-2026-12-19T04-00-00-000Z.dump' }, () => REFUSED(409, 'Dump file not found')],
    ['a file that is no dump', () => {}, { file: 'claim-floor.json' }, () => REFUSED(409, 'Invalid dump file name')],
    ['a bot without a database here', () => patchRegistry('a', { fleetDb: undefined }), { file: FILE }, () => REFUSED(409, 'No fleet database record')],
    ['a bot whose data is in another database', () => envManager.setEnvVars('a', { DATA_BACKEND_URL: 'postgresql://smdb:pw-elsewhere@db.example:5432/smdb' }), { file: FILE }, () => REFUSED(409, expect.any(String))],
    ['a new, empty database that waits for a backup (ruling 1)', () => patchRegistry('a', { fleetRestoreError: { file: FILE, at: '2026-12-31T09:00:00.000Z', text: 'x', doubt: true, aside: true } }), { file: FILE },
      () => REFUSED(409, 'A new, empty database waits for a backup; restore one on the Database screen.')],
    ['a manager that is told to stop while docker is asked', () => {
      let told = false;
      vi.spyOn(containerManager, 'isShuttingDown').mockImplementation(() => told);
      h.onCall = (line) => { if (line.includes(CONTAINER)) told = true; };
    }, { file: FILE }, () => REFUSED(409, containerManager.SHUTDOWN_REFUSAL)],
    ['a disk that refuses the record', () => { refuseSave = next => !!next.a?.chain; }, { file: FILE }, () => REFUSED(500, `The restore could not be recorded, so nothing was changed: ${ENOSPC}`)],
  ] as Array<[string, () => unknown, unknown, () => Answer]>)('%s', async (_name, setup, body, answer) => {
    setup();
    const before = registryText();
    const slot = isFleetBackupBusy('a');
    const op = containerManager.isBotBusy('a');
    h.log.length = 0;
    const got = await newRestore(body);
    expect(got).toEqual(answer());
    expect(got.body.error).not.toContain('pw-elsewhere');
    expect(registryText()).toBe(before);
    expect([isFleetBackupBusy('a'), containerManager.isBotBusy('a')]).toEqual([slot, op]);
    expect(h.log.filter(l => /^\[bot\]|^stop |^start |ALTER SYSTEM|pg_restore|pg_dump/.test(l))).toEqual([]);
  });

  it('a bot that is not there: 404', async () => {
    expect(await call('POST', '/nobody/restore', { file: FILE })).toEqual(REFUSED(404, 'Bot not found'));
  });

  it('fields of the present route are ignored', async () => {
    const check = holdAt('pg_restore -l');
    const id = await begun({ file: FILE, setAside: true, otherStore: true, replaced: 'x' });
    await check.reached();
    check.release();
    expect((await ended(id)).text).toBe(`${G} ${WAITS}`);
  });
});

describe('M10-18B: the mark of the request', () => {
  const MARK = 'mark-0123456789';

  it('stands on the chain, on the outcome that waits and on its end', async () => {
    await running();
    const check = holdAt('pg_restore -l');
    const id = await begun({ file: FILE, request: MARK });
    await check.reached();
    expect(stored().chain).toMatchObject({ id, request: MARK });
    expect((await row()).chain).toMatchObject({ id, request: MARK });
    check.release();
    expect(await ended(id)).toMatchObject({ waits: true, request: MARK });
    recordReport('a', 'online');
    await settled(() => expect(stored()).not.toHaveProperty('onlineWait'));
    expect(stored().lastWork).toMatchObject({ id, outcome: 'good', request: MARK });
    expect((await row()).lastWork.request).toBe(MARK);
  });

  it('a request without one leaves none', async () => {
    const id = await begun();
    expect(saves.find(s => s.a?.chain)!.a.chain).not.toHaveProperty('request');
    expect(await ended(id)).not.toHaveProperty('request');
  });
});

describe('M10-18B: the chain is opened and locked in one turn', () => {
  it.each([
    ['the new route', async () => { await running(); return newRestore; }],
    ['the present route', async () => { inMaintenance(); return () => presentRestore(); }],
  ] as Array<[string, () => Promise<() => Promise<Answer>>]>)('%s: right behind the first save the lock is held and the call every 30 seconds finds nothing to take up', async (_name, make) => {
    const go = await make();
    const seen: Array<{ step: string; lock: string | null }> = [];
    onSave = (now) => {
      if (!now.a?.chain || seen.length > 0) return;
      seen.push({ step: now.a.chain.step, lock: null });
      void Promise.resolve().then(() => {
        seen[0].lock = containerManager.isBotBusy('a');
        resumeChains();
      });
    };
    expect(await go()).toMatchObject({ status: 200, body: { success: true } });
    await ended();
    expect(seen).toEqual([{ step: 'check', lock: 'restore' }]);
    expect(saves.filter(s => s.a?.chain?.resumed)).toEqual([]);
  });
});

const W = { machine: 'new.example', host: 'new.example', port: 5434, generation: 9, own: 5, since: null, at: '2026-10-29T10:00:00.000Z', cert: COPY_PEM };
/** Another machine is on record as the main that replaced this database, and it does not answer. */
const replacedMain = () => {
  patchRegistry('a', { fleetLogin: { password: 'ownpass' }, fleetDb: { ...stored().fleetDb, replacedBy: W } });
  vi.spyOn(fleetJoin, 'mainCertificate').mockResolvedValue({ ok: true, pem: COPY_PEM } as any);
  vi.spyOn(fleetJoin, 'ensureClientImage').mockResolvedValue(null);
  vi.spyOn(fleetJoin, 'peerProbe').mockResolvedValue({ kind: 'unreachable', reason: 'connection refused' } as any);
};

describe('M10-18B 27: the present route', () => {
  const KEPT = 'check:done backup:done restore:done return:done';
  let record: any;
  let orders: any;
  beforeEach(() => {
    orders = vi.spyOn(maintenance, 'runOrderInOp');
    record = undefined;
  });
  /** What an order changes. The restore itself writes on the record that it replaced what the bots had saved. */
  const orderOf = () => { const { state, message, orderedAt, settled, login, hook } = stored().maintenance; return { state, message, orderedAt, settled, login, hook }; };
  /** Its bot got no order and keeps its state, and its container was not touched. */
  const noOrder = () => {
    expect(orders).not.toHaveBeenCalled();
    expect(orderOf()).toEqual(record);
    expect(botLines().filter(l => / a /.test(l))).toEqual([]);
  };
  const from = async (make: () => void | Promise<void>) => {
    await make();
    orders.mockClear();
    record = orderOf();
  };

  it('a bot in Running: refused as today, and the outcome says so with the whole text in its lines', async () => {
    share('b', ['botb-app']);
    await from(running);
    const error = 'A restore runs only in maintenance, so it was refused, and nothing was changed: This bot is not in maintenance; put it into Maintenance or Off first';
    expect(await presentRestore()).toEqual({ status: 200, body: { success: false, error, steps: NO_STEPS } });
    noOrder();
    expect(botLines()).toEqual([]);
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(/^Bot a was not restored: .+\.$/);
    expect(work).not.toHaveProperty('waits');
    expect(short(work.steps)).toMatch(/^check:failed\b/);
    expect(short(work.steps)).not.toMatch(/done/);
    expect(logText(work.id)).toContain(error);
  });

  it('a bot in Maintenance: restored, the answer whole, G3 as the outcome, and it stays in Maintenance', async () => {
    share('b', ['botb-app']);
    await from(inMaintenance);
    expect(await presentRestore()).toEqual({ status: 200, body: { success: true, steps: STEPS({ stopped: ['b'], restarted: ['b'] }), note: NOTE } });
    noOrder();
    expect(botLines()).toEqual(['[bot] stop b {"step":true}', '[bot] start b {"step":true}']);
    const work = await ended();
    expect(work).toMatchObject({ outcome: 'good', text: G });
    expect(work).not.toHaveProperty('waits');
    expect(short(work.steps)).toBe(KEPT);
    expect(chainSteps()).toEqual(['check', 'backup', 'restore', 'return']);
    expect(saves.find(s => s.a?.chain)!.a.chain).toEqual({
      id: work.id, kind: 'restore', step: 'check', startedAt: work.startedAt, before: expect.objectContaining({ state: 'maintenance' }), restore: { file: FILE },
    });
    expect(saves.filter(s => s.a?.chain?.orderedAt)).toEqual([]);
  });

  it('a bot in Off with its database down: restored, and the database that was started for it is not stopped, as today', async () => {
    await from(() => { docker.running[CONTAINER] = false; });
    expect(await presentRestore()).toEqual({ status: 200, body: { success: true, steps: STEPS({ botState: 'off' }), note: NOTE } });
    noOrder();
    expect(docker.running[CONTAINER]).toBe(true);
    expect(h.log.filter(l => l === `stop ${CONTAINER}`)).toEqual([]);
    expect(await ended()).toMatchObject({ outcome: 'good', text: G });
  });

  it('a question: asked in the answer as today, B3 as the outcome with the question in its lines, and the same request with the yes goes on', async () => {
    replacedMain();
    await from(inMaintenance);
    const asked = await presentRestore();
    expect(asked).toEqual({ status: 200, body: {
      success: false, error: `The dump ${FILE} was not restored, and nothing was changed: new.example is recorded here as the main that replaced this database`,
      steps: NO_STEPS, confirm: { kind: 'replaced', text: expect.any(String) },
    } });
    noOrder();
    const question = await ended();
    expect(question).toMatchObject({ outcome: 'bad', text: 'Bot a was not restored yet: the manager has a question first.' });
    for (const field of ['asks', 'left', 'waits']) expect(question).not.toHaveProperty(field);
    expect(logText(question.id)).toContain(asked.body.confirm.text);

    expect(await presentRestore({ replaced: asked.body.confirm.text })).toMatchObject({ status: 200, body: { success: true } });
    const work = await ended();
    expect(work.id).not.toBe(question.id);
    expect(work).toMatchObject({ outcome: 'good', text: G });
    noOrder();
  });

  it('a backup that does not read: the refusal of today, nothing stopped, B1', async () => {
    share('b', ['botb-app']);
    await from(inMaintenance);
    claimDb.fail = 'toc';
    const answer = await presentRestore();
    expect(answer).toEqual({ status: 200, body: {
      success: false, steps: { ...NO_STEPS, botState: 'maintenance' },
      error: `The dump ${FILE} could not be read, so the restore was refused, and nothing was changed: pg_restore exited with code 1: pg_restore: error: input file does not appear to be a valid archive`,
    } });
    noOrder();
    expect(botLines()).toEqual([]);
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(/^Bot a was not restored: .+\.$/);
    expect(short(work.steps)).toMatch(/^check:failed\b/);
    expect(logText(work.id)).toContain(answer.body.error);
  });

  it('a refusal of the records, before the lock: the answer of today, and no outcome', async () => {
    await from(inMaintenance);
    const before = registryText();
    expect(await call('POST', '/a/fleet-backups/restore', { file: 'daily-2026-12-19T04-00-00-000Z.dump' }))
      .toEqual({ status: 200, body: { success: false, error: 'Dump file not found', steps: NO_STEPS } });
    expect(registryText()).toBe(before);
  });

  it('pg_restore fails: the answer of today, B5, and the notice stands', async () => {
    await from(inMaintenance);
    docker.restore = { code: 1, stderr: 'pg_restore: error: could not execute query' };
    const answer = await presentRestore();
    const { preRestoreDump } = answer.body.steps;
    const error = `Restore failed: pg_restore exited with code 1: pg_restore: error: could not execute query. The write fence stays on and the bot stays in maintenance, so nothing writes to a database that may be missing or partial; the database is READ-ONLY and no longer refuses connections; with the bot in Maintenance or Off, restore a dump again: the pre-restore dump ${preRestoreDump} holds the database as it was`;
    expect(answer).toEqual({ status: 200, body: { success: false, error, steps: { ...NO_STEPS, preRestoreDump: DUMP, botState: 'maintenance' } } });
    noOrder();
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(/^Bot a could not be restored: .*could not execute query\.$/);
    expect(short(work.steps)).toBe('check:done backup:done restore:failed return:not-reached');
    expect(logText(work.id)).toContain(error);
    expect(stored().fleetRestoreError).toMatchObject({ file: FILE, doubt: true });
  });

  it('the notice cannot be cleared (ruling 3): the answer stays a success with its warning, and the outcome is B6b', async () => {
    await from(inMaintenance);
    refuseSave = next => claimDb.dropSeen && !next.a?.fleetRestoreError;
    expect(await presentRestore()).toEqual({ status: 200, body: {
      success: true, steps: STEPS(), warning: 'the notice that this restore had not finished could not be cleared (dismiss it on the Database screen)', note: NOTE,
    } });
    noOrder();
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(new RegExp(`^T${BACKUP.slice(1)} was put back into Bot a, but .+\\.$`));
    expect(short(work.steps)).toMatch(/restore:failed/);
    expect(chainSteps().at(-1)).toBe('restore');
  });

  it('the record of its begin is refused: nothing is asked of docker, and nothing is held', async () => {
    await from(inMaintenance);
    refuseSave = next => !!next.a?.chain;
    const before = registryText();
    expect(await presentRestore()).toEqual({ status: 200, body: { success: false, error: `The restore could not be recorded, so nothing was changed: ${ENOSPC}`, steps: NO_STEPS } });
    expect(h.log).toEqual([]);
    expect(registryText()).toBe(before);
    expect([containerManager.isBotBusy('a'), isFleetBackupBusy('a')]).toEqual([null, false]);
  });

  it('ruling 13: the save of the step backup is refused: refused with the words of today, nobody stopped, and a database that it started is stopped again', async () => {
    share('b', ['botb-app']);
    await from(() => { docker.running[CONTAINER] = false; });
    refuseSave = next => next.a?.chain?.step === 'backup';
    const answer = await presentRestore();
    expect(answer).toEqual({ status: 200, body: {
      success: false, error: `The restore could not be recorded before the database was fenced, so the restore was refused, and nothing was changed: ${ENOSPC}`, steps: { ...NO_STEPS, botState: 'off' },
    } });
    noOrder();
    expect(botLines()).toEqual([]);
    expect(at('ALTER SYSTEM SET')).toBe(-1);
    expect(docker.running[CONTAINER]).toBe(false);
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(/^Bot a was not restored: .+\.$/);
  });

  it('a bot:updated tells the end to the open windows', async () => {
    await from(inMaintenance);
    await presentRestore();
    const work = await ended();
    expect(h.pushes.filter(p => p.type === 'bot:updated').at(-1)?.data).toMatchObject({ id: 'a', lastWork: { id: work.id, outcome: 'good' }, chain: null });
  });
});

describe('M10-18B: the present route through a set-aside', () => {
  beforeEach(() => { damaged = true; });

  it('asks first; after the yes its own chain does not refuse its step, and the outcome is good', async () => {
    const asked = await presentRestore();
    expect(asked.body).toMatchObject({ success: false, confirm: { kind: 'set-aside', text: expect.stringContaining(oldVolume) } });
    const question = await ended();
    expect(question).toMatchObject({ outcome: 'bad', text: 'Bot a was not restored yet: the manager has a question first.' });
    expect(chainSteps()).toEqual(['check']);
    quiet();

    const answer = await presentRestore({ setAside: true });
    expect(answer.body.error).toBeUndefined();
    expect(answer).toMatchObject({ status: 200, body: { success: true, note: NOTE } });
    expect(stored().keptSets).toMatchObject([{ by: 'restore', db: { volume: oldVolume } }]);
    expect(chainSteps()).toEqual(['check', 'aside', 'backup', 'restore', 'return']);
    const work = await ended();
    expect(work.outcome).toBe('good');
    // Today's warning follows: which volume holds the database as it was.
    expect(work.text.startsWith(`${G} The volume ${oldVolume} under Kept data holds the database as it was`)).toBe(true);
    expect(short(work.steps)).toBe('check:done aside:done backup:done restore:done return:done');
    expect(work.steps.find((s: any) => s.id === 'aside').label).toBe('Making a new database');
  });

  it('the save of the step backup has the time of the Off that the new database got', async () => {
    await presentRestore({ setAside: true });
    await ended();
    const first = saves.find(s => s.a?.chain?.step === 'backup')!.a;
    expect(first.maintenance).toMatchObject({ state: 'off', settled: true });
    expect(first.chain.orderedAt).toBe(first.maintenance.orderedAt);
    expect(saves.find(s => s.a?.chain?.step === 'check')!.a.chain).not.toHaveProperty('orderedAt');
  });

  it('a restore that stops behind the set-aside: the answer of today, and the outcome does not say that the data is as it was', async () => {
    claimDb.fail = 'toc';
    const answer = await presentRestore({ setAside: true });
    expect(answer.body).toMatchObject({ success: false, error: expect.stringContaining(`The volume ${oldVolume} was set aside unchanged under Kept data`) });
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(/^Bot a was not restored: .+\.$/);
    expect(work.text).not.toMatch(/as it was/);
    expect(stored().fleetRestoreError.aside).toBe(true);
  });
});

describe('M10-18B 28: what else asks for the bot during a whole restore', () => {
  /** Where the restore is held: its step on the record, and a call inside it. */
  const POINTS: Array<[string, string]> = [['check', 'pg_restore -l'], ['off', '[bot] stop a'], ['backup', 'pg_dump'], ['restore', '--no-owner'], ['return', '[bot] start b']];
  const kept = () => { const { chain, lastWork, maintenance: order, fleetRestoreError, status } = stored(); return { chain, lastWork, order, fleetRestoreError, status }; };
  const dumpsTaken = () => h.log.filter(l => l.includes('pg_dump')).length;
  let tick: () => void;
  beforeEach(() => {
    share('b', ['botb-app']);
    vi.spyOn(backupCheck, 'runTestRestore').mockResolvedValue(undefined as any);
    tick = startedWithTick(fleetBackup);
  });

  /** Every other way to the bot finds it busy, and the record stays as it is. */
  async function everybodyWaits(): Promise<void> {
    const before = kept();
    const lines = h.log.length;
    const asked = dumpsTaken();
    expect(await newRestore()).toEqual({ status: 409, body: { success: false, error: BUSY } });
    expect((await presentRestore()).body).toMatchObject({ success: false, steps: NO_STEPS });
    await maintenance.reconcileMaintenance();
    await expect(realStart('a')).rejects.toThrow("Operation 'restore' is already in progress for this bot");
    await expect(containerManager.pullAndRebuild('a', { by: 'schedule' })).rejects.toThrow("Operation 'restore' is already in progress for this bot");
    await tickOnce(fleetBackup, tick);
    expect(dumpsTaken()).toBe(asked);
    expect(await call('POST', '/a/fleet-backups/now')).toMatchObject({ status: 200, body: { success: false } });
    expect(h.log.slice(lines).filter(l => l.startsWith('[bot]') || l.includes('pg_dump'))).toEqual([]);
    expect(kept()).toEqual(before);
  }

  it.each(POINTS)('the new route at the step %s', async (step, word) => {
    await running();
    const point = holdAt(word);
    const id = await begun();
    await point.reached();
    expect(stored().chain).toMatchObject({ id, step });
    await everybodyWaits();
    point.release();
    expect((await ended(id)).text).toBe(`${G} ${WAITS}`);
  });

  it.each(POINTS.filter(([step]) => step !== 'off'))('the present route at the step %s', async (step, word) => {
    inMaintenance();
    const point = holdAt(word);
    const answer = presentRestore();
    await point.reached();
    expect(stored().chain).toMatchObject({ kind: 'restore', step });
    await everybodyWaits();
    point.release();
    expect(await answer).toMatchObject({ status: 200, body: { success: true } });
    expect(await ended()).toMatchObject({ outcome: 'good', text: G });
  });

  it('a second request on the present route is told of the operation, as before a restore had a chain', async () => {
    inMaintenance();
    const point = holdAt('pg_dump');
    const first = presentRestore();
    await point.reached();
    expect(await presentRestore()).toEqual({ status: 200, body: { success: false, error: "Operation 'restore' is running on this bot; wait for it before restoring a dump (nothing was changed)", steps: NO_STEPS } });
    point.release();
    expect((await first).body.success).toBe(true);
  });

  it('after its end the hourly backup runs again', async () => {
    inMaintenance();
    expect((await presentRestore()).body.success).toBe(true);
    await idle();
    const asked = dumpsTaken();
    await tickOnce(fleetBackup, tick);
    expect(dumpsTaken()).toBe(asked + 1);
  });

  it('the lock stands from the first call of the operation to its last one, the slot to the end of the step restore, the hold on the other bot to the count', async () => {
    await running();
    const seen: Array<{ line: string; lock: string | null; slot: boolean; b: boolean }> = [];
    h.onCall = (line) => { seen.push({ line, lock: containerManager.isBotBusy('a'), slot: isFleetBackupBusy('a'), b: held('b') }); };
    await ended(await begun());
    h.onCall = null;
    const locks = seen.map(s => s.lock);
    const own = seen.slice(locks.indexOf('restore'), locks.lastIndexOf('restore') + 1);
    const upTo = (word: string) => own.slice(0, own.findIndex(s => s.line.includes(word)) + 1);
    expect(own.length).toBeGreaterThan(20);
    expect(own.filter(s => s.lock !== 'restore')).toEqual([]);
    expect(upTo('SET pending = false').length).toBeGreaterThan(10);
    expect(upTo('SET pending = false').filter(s => !s.slot)).toEqual([]);
    expect(upTo('SELECT count(*) AS c FROM').length).toBeGreaterThan(10);
    expect(upTo('SELECT count(*) AS c FROM').filter(s => !s.b)).toEqual([]);
  });
});

describe('M10-18B 29: a password in an error', () => {
  /** Every text that leaves the restore or stays of it: the answers, the files, the pushes, the list and the manager's log. */
  const everything = async (answers: unknown[]): Promise<string> => {
    const files = [registryFile, path.join(h.dir, 'active-ops.json')];
    const logs = path.join(h.dir, 'work-logs', 'a');
    if (fs.existsSync(logs)) files.push(...fs.readdirSync(logs).map(name => path.join(logs, name)));
    const console_ = (['log', 'warn', 'error'] as const).flatMap(k => vi.mocked(console[k]).mock.calls.map(args => args.map(a => (a instanceof Error ? a.stack : String(a))).join(' ')));
    return [...answers.map(a => JSON.stringify(a)), ...files.filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf-8')), JSON.stringify(h.pushes), JSON.stringify(await row()), ...console_].join('\n');
  };
  const expectClean = async (answers: unknown[], word: string) => {
    const all = await everything(answers);
    expect(all).toContain(word);
    for (const secret of [passwordOf(), encodeURIComponent(passwordOf())]) expect(all).not.toContain(secret);
  };
  const address = () => `postgresql://smdb:${passwordOf()}@${CONTAINER}:5432/smdb`;
  const atTheDrop = () => Object.assign(claimDb, { fail: 'ensure', failText: `ERROR:  connection to "${address()}" was refused` });
  /** The question to set the volume aside quotes the last line of the database's log. */
  const inTheQuestion = () => {
    damaged = true;
    docker.overrides.unshift({ match: a => a[0] === 'logs', answer: { ok: true, stderr: `LOG:  starting PostgreSQL 16.4\n${PANIC} for ${address()}\nLOG:  database system is shut down\n` } });
  };
  /** Docker's client crashes while the backup is read, with the command in its message. */
  const inAnException = () => { h.onCall = (line) => { if (line.includes('pg_restore -l')) { h.onCall = null; throw new Error(`docker crashed with ${address()}`); } }; };

  it.each([
    ['at the drop', atTheDrop, 'was refused'],
    ['in the question', inTheQuestion, PANIC],
    ['in an exception', inAnException, 'docker crashed with'],
  ])('%s, by the new route', async (_name, setup, word) => {
    await running();
    setup();
    const id = await begun();
    expect((await ended(id)).outcome).toBe('bad');
    await expectClean([], word);
  });

  it.each([
    ['at the drop', atTheDrop, 'was refused', inMaintenance],
    ['in the question', inTheQuestion, PANIC, () => {}],
    ['in an exception', inAnException, 'docker crashed with', inMaintenance],
  ] as Array<[string, () => unknown, string, () => void]>)('%s, by the present route', async (_name, setup, word, state) => {
    state();
    setup();
    const answer = await presentRestore();
    expect((await ended()).outcome).toBe('bad');
    await expectClean([answer], word);
  });
});

describe('M10-18B 30: a restore while the manager waits for the online of the bot', () => {
  it('the wait ends with the word of the restore, before the restore does anything else', async () => {
    await running();
    const of = await waitsForOnline('a');
    const check = holdAt('pg_restore -l');
    const id = await begun();
    await check.reached();
    const work = stored().lastWork;
    expect(work).toMatchObject({ id: of.id, outcome: 'unsure', text: "Bot a was started. Can't confirm that it is online: its restore began before it said so." });
    expect(work).not.toHaveProperty('waits');
    expect(stored()).not.toHaveProperty('onlineWait');
    check.release();
    expect(await ended(id)).toMatchObject({ waits: true, text: `${G} ${WAITS}` });
  });
});

describe('M10-18B 31: the list and a stream that are opened in the middle', () => {
  const LABELS: Record<string, string> = {
    check: 'Checking the backup', off: 'Stopping the bot', backup: 'Backing up what it has now', restore: 'Restoring the backup', return: 'Putting the bot back as it was', start: 'Starting', online: 'Waiting until it is online',
  };
  const needed = (steps: any[]) => steps.filter(s => s.id !== 'aside');

  it('the list has the chain with its step, the stream the steps with their labels, and both name the id of the answer', async () => {
    share('b', ['botb-app']);
    await running();
    const point = holdAt('--no-owner');
    const id = await begun();
    await point.reached();

    const bot = await row();
    expect(bot.activeOp).toBe('restore');
    expect(bot.chain).toEqual({
      id, kind: 'restore', step: 'restore', startedAt: expect.any(String), before: { state: 'running', ran: true, db: true }, orderedAt: expect.any(String), restore: { file: FILE, stopped: ['b'], safety: DUMP },
    });
    expect(bot.lastWork).toBeNull();

    const log = stream();
    try {
      await settled(() => expect(log.frames.some(f => f.type === 'status')).toBe(true));
      const steps = log.frames.find(f => f.type === 'steps');
      expect(steps).toMatchObject({ op: 'restore', opId: id });
      expect(needed(steps.steps).map((s: any) => `${s.id}:${s.state}`).join(' ')).toBe('check:done off:done backup:done restore:working return:waiting start:waiting online:waiting');
      expect(Object.fromEntries(needed(steps.steps).map((s: any) => [s.id, s.label]))).toEqual(LABELS);
      point.release();
      await log.ended;
      expect(log.frames.at(-1)).toMatchObject({ type: 'done', op: 'restore', opId: id });
    } finally {
      log.close();
    }
    const work = await ended(id);
    const after = await row();
    expect(after.chain).toBeNull();
    expect(after.activeOp).toBeNull();
    expect(after.lastWork).toEqual(work);
    expect(h.pushes.filter(p => p.type === 'bot:updated').at(-1)?.data).toMatchObject({ id: 'a', lastWork: { id }, chain: null });
  });

  it('the present route: the same id on the chain, in the stream and on the outcome', async () => {
    inMaintenance();
    const point = holdAt('--no-owner');
    const answer = presentRestore();
    await point.reached();
    const { chain } = stored();
    expect(chain).toMatchObject({ kind: 'restore', step: 'restore', restore: { file: FILE, safety: DUMP } });
    const log = stream();
    try {
      await settled(() => expect(log.frames.some(f => f.type === 'status')).toBe(true));
      const steps = log.frames.find(f => f.type === 'steps');
      expect(steps).toMatchObject({ op: 'restore', opId: chain.id });
      expect(steps.steps.filter((s: any) => s.state !== 'not-needed').map((s: any) => `${s.id}:${s.state}`).join(' ')).toBe('check:done backup:done restore:working return:waiting');
    } finally {
      log.close();
    }
    point.release();
    expect((await answer).body.success).toBe(true);
    await ended(chain.id);
  });
});

describe('M10-18B: a restore that a restart of the manager cut (ruling 6)', () => {
  const NOTICE = { file: FILE, text: `Restore of ${FILE} has not finished`, at: '2026-12-31T10:01:00.000Z', doubt: true, beforeDrop: true };
  const EFFECT = /^\[bot\]|^(?:start|stop|restart|kill|rm|run) |docker compose|ALTER |DROP |UPDATE |INSERT |DELETE |pg_dump|pg_restore|pg_hba|smdb-fence-owner/;
  /** The disk of a manager that was killed in this step, and its next start. */
  const boot = async (rec: any) => {
    patchRegistry('a', { chain: rec });
    fs.writeFileSync(path.join(h.dir, 'active-ops.json'), JSON.stringify({ a: { op: 'restore', startedAt: rec.startedAt, work: rec.id, by: 'person' } }));
    quiet();
    containerManager.loadOpRecords();
    resumeChains();
    containerManager.settleCutWork();
    await idle();
  };
  const NOTE_OF_THE_CUT = { op: 'restore', startedAt: '2026-12-31T10:00:00.000Z' };
  let orders: any;
  beforeEach(() => {
    share('b', [], { displayName: 'Bot b' });
    share('c', [], copyOf('c'));
    patchRegistry('a', { maintenance: { ...stored().maintenance, settled: false }, fleetRestoreError: NOTICE });
    orders = vi.spyOn(maintenance, 'runOrderInOp');
  });

  it.each(['check', 'off', 'aside', 'backup', 'restore', 'return'])('at the step %s: nothing is stopped, started, ordered, lifted or cleared, and the text names what it had stopped', async (step) => {
    const before = stored();
    await boot(chainOf({ step, restore: { file: FILE, stopped: ['b'], copies: ['c'] } }));
    expect(stored().lastWork).toMatchObject({ id: ID, kind: 'restore', by: 'person', outcome: 'unsure', text: `${CUT} It had stopped Bot b and Bot c for it.` });
    expect(h.log.filter(l => EFFECT.test(l))).toEqual([]);
    expect(orders).not.toHaveBeenCalled();
    expect(stored().maintenance).toEqual(before.maintenance);
    expect(stored().fleetRestoreError).toEqual(NOTICE);
    expect(stored()).not.toHaveProperty('chain');
    expect([isFleetBackupBusy('a'), held('b'), held('c')]).toEqual([false, false, false]);
    expect(saves.find(s => s.a?.chain?.resumed), 'the chain was not handed to its rule').toBeDefined();
  });

  it.each([
    ['one bot', { stopped: ['b'] }, ' It had stopped Bot b for it.'],
    ['a copy alone', { copies: ['c'] }, ' It had stopped Bot c for it.'],
    ['nobody', {}, ''],
  ])('the record names %s', async (_name, of, tail) => {
    await boot(chainOf({ step: 'backup', restore: { file: FILE, ...of } }));
    expect(stored().lastWork.text).toBe(`${CUT}${tail}`);
  });

  it('the note of the cut stays on the card, over the next start too, until a person takes it away', async () => {
    await boot(chainOf({ step: 'backup', restore: { file: FILE, stopped: ['b'] } }));
    expect(containerManager.cutOpOf('a')).toEqual(NOTE_OF_THE_CUT);
    expect(await row()).toMatchObject({ cutOp: NOTE_OF_THE_CUT, activeOp: null, chain: null });
    const told = h.pushes.filter(p => p.data?.id === 'a' && 'cutOp' in p.data).at(-1);
    expect(told?.data.cutOp).toEqual(NOTE_OF_THE_CUT);

    const work = stored().lastWork;
    containerManager.loadOpRecords();
    resumeChains();
    containerManager.settleCutWork();
    await idle();
    expect(containerManager.cutOpOf('a')).toEqual(NOTE_OF_THE_CUT);
    expect(stored().lastWork).toEqual(work);

    expect(await call('DELETE', '/a/cut-op')).toMatchObject({ status: 200, body: { success: true, dismissed: true } });
    expect((await row()).cutOp).toBeNull();
  });

  it('the mark of its request is on the outcome', async () => {
    await boot(chainOf({ step: 'backup', request: 'mark-0123456789' }));
    expect(stored().lastWork).toMatchObject({ id: ID, outcome: 'unsure', request: 'mark-0123456789' });
  });

  it('the record of a killed restore has what the next part needs: the id before the stop, the time of the order before the order', async () => {
    patchRegistry('a', { fleetRestoreError: undefined, maintenance: { ...stored().maintenance, settled: true } });
    h.live.b = ['botb-app'];
    await running();
    let atStop: any;
    const atOrder: any[] = [];
    h.onCall = (line) => { if (line.startsWith('[bot] stop b')) atStop = stored().chain; };
    onSave = (now) => {
      const order = now.a?.maintenance;
      if (now.a?.chain && order?.orderedAt === now.a.chain.orderedAt) atOrder.push([order.state, now.a.chain.step]);
    };
    await ended(await begun());
    expect(atStop).toMatchObject({ step: 'backup', before: { state: 'running', ran: true, db: true }, restore: { file: FILE, stopped: ['b'] } });
    const timed = saves.filter((s, i) => s.a?.chain?.orderedAt && s.a.chain.orderedAt !== saves[i - 1]?.a?.chain?.orderedAt);
    expect(timed.map(s => s.a.maintenance.orderedAt === s.a.chain.orderedAt)).toEqual([false, false]);
    expect(atOrder[0]).toEqual(['off', 'off']);
    expect(atOrder.at(-1)).toEqual(['running', 'return']);
  });
});

describe('M10-18B: a question and a state before on the outcome of a made-up chain (ruling 11)', () => {
  const asksOf = (secret: string, long = '') => ({ kind: 'replaced', text: `Is ${secret} gone?${long}`, file: FILE, given: { otherStore: true, replaced: `Was ${secret} there?${long}` } });
  const LEFT = { state: 'running', ran: true, db: true };

  it('both reach the outcome, the question cleaned and not cut, and neither is in what the caller gets', async () => {
    const long = ' and so on'.repeat(150);
    const result = await madeUp('a', { success: false, error: 'it has a question', text: 'Bot a has a question.', asks: asksOf(passwordOf(), long), left: LEFT });
    expect(result).toEqual({ success: false, error: 'it has a question' });
    const { lastWork } = stored();
    expect(lastWork).toMatchObject({ outcome: 'bad', text: 'Bot a has a question.', left: LEFT });
    expect(lastWork.asks).toEqual(asksOf('***', long));
    expect((await row()).lastWork).toMatchObject({ asks: asksOf('***', long), left: LEFT });
    expect(fs.readFileSync(workFile(lastWork.id), 'utf-8')).not.toContain(passwordOf());
  });

  it.each([['the question', { asks: asksOf('it') }], ['the state before', { left: LEFT }]])('%s alone is not in what the caller gets either', async (_name, field) => {
    expect(await madeUp('a', { success: false, error: 'x', ...field })).toEqual({ success: false, error: 'x' });
    expect(stored().lastWork).toMatchObject(field);
  });

  it('a result without them leaves neither field, and the next outcome takes both away', async () => {
    await madeUp('a', { success: false, error: 'x', text: 'Bot a has a question.', asks: asksOf('it'), left: LEFT });
    expect(stored().lastWork).toHaveProperty('asks');
    await madeUp('a', { success: true, text: 'Bot a is done.' });
    for (const field of ['asks', 'left']) expect(stored().lastWork).not.toHaveProperty(field);
  });

  it('each save of the registry cleans the question, also when the outcome has no text of its own', () => {
    const work = { id: 'w1', kind: 'restore', by: 'person', outcome: 'bad', text: '', startedAt: 'x', endedAt: 'x', seen: false, steps: [], log: false, asks: asksOf(passwordOf()) };
    patchRegistry('a', { lastWork: work });
    expect(containerManager.openChainIf('a', chainOf({ kind: 'changes' }))).toBeNull();
    expect(stored().lastWork.asks).toEqual(asksOf('***'));
  });
});

describe('M10-18B ruling 9: the restore record of the cluster after an exception before the drop', () => {
  const crashAt = (word: string) => { h.onCall = (line) => { if (line.includes(word)) { h.onCall = null; throw new Error('docker crashed'); } }; };
  const EARLIER = { pending: false, file: 'daily-2026-12-01T04-00-00-000Z.dump', generation: 3, machine: 'this', since: null };

  it.each([
    ['there was none', null, FILE],
    ['an earlier restore ended well', EARLIER, EARLIER.file],
  ])('the present route, %s: the record is put back as a refusal does it, and the exception goes on', async (_name, before, file) => {
    inMaintenance();
    claimDb.restoreState = before && { ...before };
    crashAt('/tmp/smdb-restore.list');
    expect(await presentRestore()).toEqual({ status: 500, body: { success: false, error: 'Error: docker crashed' } });
    expect(claimDb.dropSeen).toBe(false);
    expect(claimDb.genEvents).toContain('state-put-back');
    expect(claimDb.restoreState).toMatchObject({ pending: false, file });
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(/^Bot a was not restored: .*docker crashed\.$/);
  });

  it('the new route: the record is put back, the bot runs again, and the outcome says why', async () => {
    await running();
    crashAt('/tmp/smdb-restore.list');
    const work = await ended(await begun());
    expect(claimDb.dropSeen).toBe(false);
    expect(claimDb.restoreState).toMatchObject({ pending: false });
    expect(work.outcome).toBe('bad');
    expect(work.text).toMatch(/^Bot a was not restored: .*docker crashed\.$/);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true });
    expect(botLines()).toEqual(['[bot] stop a in the operation', '[bot] start a in the operation']);
  });

  it('after the drop it stays pending', async () => {
    inMaintenance();
    crashAt('--no-owner');
    expect((await presentRestore()).status).toBe(500);
    expect(claimDb.dropSeen).toBe(true);
    expect(claimDb.genEvents).not.toContain('state-put-back');
    expect(claimDb.restoreState).toMatchObject({ pending: true, file: FILE });
    const work = await ended();
    expect(work.outcome).toBe('bad');
    expect(work.text).not.toMatch(/was not restored/);
  });
});

describe('M10-18B: the lane of Run the main here again', () => {
  it('leaves no chain and no outcome, and keeps its caller\'s lock and slot', async () => {
    inMaintenance();
    expect(claimFleetBackupBusy('a')).toBe(true);
    const r = await containerManager.withExternalBotOp('a', 'run-again', () => fleetBackup.restoreUnderLane('a', FILE, 'run-again'));
    expect(r).toEqual({ success: true, steps: STEPS() });
    expect(isFleetBackupBusy('a')).toBe(true);
    expect(saves.filter(s => s.a?.chain)).toEqual([]);
    expect(stored()).not.toHaveProperty('lastWork');
  });
});
