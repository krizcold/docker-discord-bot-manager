// M10-18B: a restore as one operation, asked for through POST /api/bots/:id/restore. Real routes, containerManager, maintenance
// and fleetBackup over a fake docker and a fake Postgres; only the start and the stop of a container are made up.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-18-restore-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  // Three hours behind UTC, so that no text can pass with the UTC time.
  process.env.TZ = 'America/Sao_Paulo';
  return {
    dir,
    /** Every call to docker, and between them the orders' hooks and logins, the stops and starts of bots, and the answer of the route. */
    log: [] as string[],
    /** Of each other bot, the names that docker runs; null: docker does not answer for it. */
    live: {} as Record<string, string[] | null>,
    /** The id of bot a's app container; null: none runs. */
    app: null as string | null,
    /** Docker does not answer for bot a's app. */
    silent: false,
    dbRuns: (): boolean => true,
    /** Runs before a call to docker; a throw is docker's client that crashes. */
    onCall: null as null | ((line: string) => void),
    /** A promise holds docker's answer to that call until it ends. */
    gate: null as null | ((line: string) => Promise<unknown> | null),
    freeBytes: null as number | null,
  };
});

vi.mock('../../src/docker/processStart', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/processStart')>();
  const seen = (args: readonly string[]) => {
    const line = args.join(' ');
    h.log.push(line);
    h.onCall?.(line);
  };
  return {
    ...real,
    startProcess: (cmd: string, args: readonly string[], opts?: any) => { seen(args); return real.startProcess(cmd, args, opts); },
    execFileGuarded: (cmd: string, args: readonly string[], opts: any, cb: any) => { seen(args); return real.execFileGuarded(cmd, args, opts, cb); },
  };
});
vi.mock('child_process', async (importOriginal) => {
  const base = await (await import('./nm31-run')).childProcessMock(await importOriginal(), require('fs')) as any;
  const fakes = await import('./restore-fake');
  const toc = fakes.withTocFake(base.spawn);
  // After the drop the first transaction of dbm_meta writes the manager's tables; every other one is an order's.
  const ofOrder = (args: string[]) => fakes.isMetaTx(args) && (!fakes.claimDb.dropSeen || fakes.claimDb.metaScript !== null);
  const spawn = (cmd: string, args: string[], opts?: any) => (ofOrder(args) ? base.spawn : toc)(cmd, args, opts);
  const answered = fakes.withRestoreFakes(base.execFile);
  const execFile = (cmd: string, args: string[], opts: any, cb: any) => {
    const name = String(args[args.length - 1]);
    for (const [id, names] of Object.entries(h.live)) {
      if (args[0] === 'stop' && names) h.live[id] = names.filter(n => n !== name);
      if (args[0] === 'start' && names && name === `bot${id}-copy`) h.live[id] = [...names, name];
    }
    const wait = h.gate?.(args.join(' '));
    return wait ? void wait.then(() => answered(cmd, args, opts, cb)) : answered(cmd, args, opts, cb);
  };
  const exec = (command: string, opts: any, cb?: any) => { h.log.push(command); h.onCall?.(command); return base.exec(command, opts, cb); };
  return { ...base, execFile, exec, spawn, default: { ...base.default, execFile, exec, spawn } };
});
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const base = (await import('./nm31-run')).fsMock(real) as any;
  const own = { statfsSync: (p: any, o?: any) => (h.freeBytes === null ? real.statfsSync(p, o) : { bavail: h.freeBytes, bsize: 1 }) };
  return { ...base, ...own, default: { ...base.default, ...own } };
});
vi.mock('../../src/docker/dockerClient', async (importOriginal) => {
  const { run } = await import('./nm31-run');
  const listing = async () => {
    if (h.silent) return null;
    const row = (id: string, name: string, service: string) => ({ id: `${name}-id`, name, state: 'running', status: '', ports: [], project: `bot${id}`, service });
    return [
      ...(h.app ? [{ ...row('a', 'bota-app', 'app'), id: h.app }] : []), ...(h.dbRuns() ? [row('a', 'bota-fleet-postgres', 'fleet-postgres')] : []),
      ...Object.entries(h.live).flatMap(([id, names]) => (names ?? []).map(name => row(id, name, name.endsWith('-copy') ? 'fleet-postgres-replica' : 'app'))),
    ];
  };
  return {
    ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
    volumeState: (name: string) => run.volumes[name] ?? 'absent',
    listBotContainers: listing,
    listBotContainersAsync: listing,
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import express from 'express';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { LogCollector, logCollectors, stepLabel } from '../../src/build/logCollector';
import * as containerManager from '../../src/docker/containerManager';
import * as envManager from '../../src/env/manager';
import * as appHookClient from '../../src/instance/appHookClient';
import { forgetReport, recordReport } from '../../src/instance/botReport';
import * as dbLogin from '../../src/instance/dbLogin';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { isFleetBackupBusy, releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import * as fleetJoin from '../../src/instance/fleetJoin';
import * as fleetSwitch from '../../src/instance/fleetSwitch';
import * as maintenance from '../../src/instance/maintenance';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { fenceOwners } from './fence-fake';
import { COPY_PEM } from './join-fake';
import { docker, resetDocker } from './nm2-docker';
import { clearRegistry, dumpsDir, seedBot, stored } from './nm2-harness';
import { resetRun, run } from './nm31-run';
import { soDbOf } from './nm31-save';
import { answerDatabase, CONTAINER, db, patchRegistry, resetSeed, seedMain, SMDB } from './nm31-seed';
import { claimDb, resetClaimDb, writeDumpMeta } from './restore-fake';
import { pollUntil } from './wait';

const FILE = 'daily-2026-12-20T04-00-00-000Z.dump';
const TAKEN = Date.parse('2026-12-20T04:00:00.000Z');
const BACKUP = 'the backup of 2026-12-20 01:00';
const BACK = `Bot a is back to ${BACKUP}.`;
const NOT_RESTORED = 'Bot a was not restored: ';
const PUT_BUT = `The backup of 2026-12-20 01:00 was put back into Bot a, but `;
const NOT_STARTED = `Bot a is back to ${BACKUP}, but it could not be started: `;
const QUERY_FAILED = 'pg_restore exited with code 1: pg_restore: error: could not execute query';
const ENOSPC = 'ENOSPC: no space left on device, write';
const DB_STOP = `stop ${CONTAINER}`;
const LIFT = 'ALTER SYSTEM RESET default_transaction_read_only';
const FENCE = 'ALTER SYSTEM SET default_transaction_read_only';
const STARTED_APP = 'bota-app-started-';

// ─── The registry, as each save leaves it ───

type Saved = { chain?: any; notice?: any; maintenance?: any; lastWork?: any; busy: string | null };
const registryFile = () => path.join(h.dir, 'instances.json');
const opsFile = () => path.join(h.dir, 'active-ops.json');
const savedOf = (file: string): Saved => {
  const a = JSON.parse(fs.readFileSync(file, 'utf-8')).instances.a;
  return { chain: a?.chain, notice: a?.fleetRestoreError, maintenance: a?.maintenance, lastWork: a?.lastWork, busy: containerManager.isBotBusy('a') };
};
let saves: Saved[] = [];
/** The operation in the note of bot a at each write of the notes. */
let notes: Array<string | null> = [];
let refuseSave: null | ((next: Saved) => boolean) = null;
let refused = 0;
let onSaved: null | ((now: Saved) => void) = null;
const isSecond = (next: Saved) => /^Restore of \S+ has not finished: .*\)$/.test(next.notice?.text ?? '');

// ─── The fakes of bot a ───

const login = { blocked: false, since: 0 };
/** An order Running opens the login in the transaction that writes its row. */
const loginOpen = () => !login.blocked || soDbOf(CONTAINER).writes.slice(login.since).includes('running');
let readOnly = false;
let starts = 0;
/** What makes a step of an order fail. */
const fails: { stop?: string; block?: string; blockThrows?: string; start?: string } = {};
let afterStart: null | (() => void) = null;
/** Every order of bot a that the restore gave. */
let orders: Array<{ to: string; opts: any; op: string }> = [];
/** The lock of bot a at each start of its app. */
let startedUnder: Array<string | null> = [];
let onOtherStart: null | ((id: string) => void) = null;

const at = (word: string, from = 0) => h.log.findIndex((l, i) => i >= from && l.includes(word));
const lastAt = (word: string) => h.log.reduce((found, l, i) => (l.includes(word) ? i : found), -1);
const count = (line: string) => h.log.filter(l => l === line).length;
const held = (id: string) => containerManager.databaseHoldRefusal(id, 'Start') !== null;
const dbRuns = () => docker.running[CONTAINER] === true;
h.dbRuns = dbRuns;
const given = () => orders.map(o => o.to);
/** The state on record. What the bot answered to its order is rewritten by every restore, so it is left out. */
const stateNow = () => {
  const { state, message, orderedAt, settled, login: itsLogin, hook } = stored().maintenance;
  return { state, message, orderedAt, settled, login: itsLogin, hook };
};

const real = { startBot: containerManager.startBot, runOrderInOp: maintenance.runOrderInOp };

function installFakes(): void {
  answerDatabase();
  vi.spyOn(dbLogin, 'readBotLogin').mockImplementation(async () => {
    h.log.push('[login] read');
    return { ok: true, login: { inRecovery: false, canLogin: loginOpen(), sessions: 0 } };
  });
  vi.spyOn(dbLogin, 'blockBotLogin').mockImplementation(async () => {
    h.log.push('[login] block');
    if (fails.blockThrows) throw new Error(fails.blockThrows);
    if (fails.block) return { ok: false, cls: 'other', error: fails.block } as any;
    Object.assign(login, { blocked: true, since: soDbOf(CONTAINER).writes.length });
    return { ok: true } as any;
  });
  vi.spyOn(dbLogin, 'endBotSessions').mockResolvedValue({ ok: true });
  vi.spyOn(appHookClient, 'callAppHook').mockImplementation((async (_inst: unknown, _name: string, _method: string, body: any) => {
    if (body?.state) h.log.push(`[hook] ${body.state}`);
    return h.app ? { ok: true, status: 200, body: { success: true, saved: true } } : { ok: false, error: 'connect ECONNREFUSED' };
  }) as any);

  const ofA = () => (h.silent ? null : h.app ? ['bota-app'] : []);
  const names = async (id: string) => (id === 'a' ? ofA() : id in h.live ? h.live[id] : []);
  vi.spyOn(containerManager, 'runningInstanceContainers').mockImplementation(names);
  vi.spyOn(containerManager, 'liveContainerNames').mockImplementation(names);
  vi.spyOn(containerManager, 'appContainerRunning').mockImplementation(async (id) => {
    const running = await names(id);
    return running && running.some(n => !n.endsWith('-copy'));
  });
  vi.spyOn(containerManager, 'runningAppContainer').mockImplementation(async (inst) => (inst.id === 'a' ? (h.silent ? undefined : h.app) : (await names(inst.id))?.[0] ?? null));

  vi.spyOn(containerManager, 'stopBot').mockImplementation(async (id) => {
    h.log.push(`[bot] stop ${id}`);
    if (h.live[id]?.every(n => n === `bot${id}-copy`)) return { success: false, error: 'Bot is not running' };
    h.live[id] = [];
    return { success: true };
  });
  vi.spyOn(containerManager, 'startBot').mockImplementation(async (id) => {
    h.log.push(`[bot] start ${id}`);
    onOtherStart?.(id);
    h.live[id] = [`bot${id}-app`];
    return { success: true };
  });
  vi.spyOn(containerManager, 'stopBotInOp').mockImplementation(async (id) => {
    h.log.push(`[bot] stop ${id}`);
    if (fails.stop) return { success: false, error: fails.stop };
    if (!h.app) return { success: false, error: 'Bot is not running' };
    h.app = null;
    // The stop of the host takes its database down with it.
    docker.running[CONTAINER] = false;
    return { success: true };
  });
  vi.spyOn(containerManager, 'startBotInOp').mockImplementation(async (id, op) => {
    h.log.push(`[bot] start ${id}`);
    startedUnder.push(containerManager.isBotBusy(id) === op ? op : null);
    containerManager.listSteps(id, ['start']);
    logCollectors.get(id).step('start');
    if (fails.start) return { success: false, error: fails.start };
    h.app = `${STARTED_APP}${++starts}`;
    docker.running[CONTAINER] = true;
    afterStart?.();
    return { success: true };
  });
  vi.spyOn(maintenance, 'runOrderInOp').mockImplementation(async (id, to, message, op, opts) => {
    if (id === 'a') orders.push({ to, opts, op });
    h.log.push(`[order] ${to}`);
    return real.runOrderInOp(id, to, message, op, opts);
  });
}

// ─── The bots ───

/** Running without a record of a state, as a bot has it that was never ordered; the app with it unless `app` is false. */
async function runningBot({ app = true, database = true } = {}): Promise<void> {
  await seedMain('a', { off: false });
  await ready({ app, database });
}
/** Settled by a real order Off, and for Maintenance that record with the other name. */
async function botIn(state: 'maintenance' | 'off', { app = false, database = true, settled = true } = {}): Promise<void> {
  await seedMain('a');
  patchRegistry('a', { maintenance: { ...stored().maintenance, state, ...(settled ? {} : { settled: false, login: 'unconfirmed', lastError: 'docker did not answer' }) } });
  await ready({ app, database, blocked: true });
}
async function ready({ app, database, blocked = false }: { app: boolean; database: boolean; blocked?: boolean }): Promise<void> {
  h.app = app ? 'bota-app-before' : null;
  docker.running[CONTAINER] = database;
  Object.assign(login, { blocked, since: soDbOf(CONTAINER).writes.length });
  run.volumes[stored().fleetDb.volume] = 'exists';
  run.holderToBase = true;
  putBackup(FILE, TAKEN);
  installFakes();
  h.log.length = 0;
  saves = [];
  notes = [];
  orders = [];
}
function putBackup(file: string, takenAt: number | null): void {
  fs.mkdirSync(dumpsDir(), { recursive: true });
  fs.writeFileSync(path.join(dumpsDir(), file), 'dump');
  if (takenAt !== null) writeDumpMeta(dumpsDir(), file, undefined, { takenAt });
}
/** Another bot on the same database. `runs`: what docker runs of it. */
const share = (id: string, runs: string[], record: Record<string, unknown> = {}) => {
  seedBot({ sourceUrl: SMDB, ...record }, id);
  envManager.setEnvVars(id, { DATA_BACKEND: 'postgres', DATA_BACKEND_URL: envManager.getEnvVars('a').DATA_BACKEND_URL });
  h.live[id] = runs;
};
const shareCopy = (id: string) => share(id, [`bot${id}-copy`], {
  fleetDbReplica: { containerName: `bot${id}-copy`, volume: `bot${id}-copy-data`, slot: 's', primaryHost: 'main.invalid', primaryPort: 15432, certHost: 'x' },
});

// ─── The route ───

let server: http.Server;
let port = 0;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = ((body: unknown) => { h.log.push(`[answer] ${res.statusCode}`); return json(body); }) as typeof res.json;
    next();
  });
  app.use('/api/bots', createBotRoutes({ clients: new Set() } as any));
  server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as net.AddressInfo).port;
});
/** `body` of the answer is null when it is not JSON, such as the one for a route that does not exist. */
function post(route: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/bots${route}`, agent: false, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } }, (res) => {
      let all = '';
      res.on('data', c => { all += c; });
      res.on('end', () => {
        let parsed: any = null;
        try { parsed = JSON.parse(all); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(text);
  });
}
async function ask(file = FILE): Promise<string> {
  const answer = await post('/a/restore', { file });
  expect(answer).toEqual({ status: 200, body: { success: true, opId: expect.any(String) } });
  return answer.body.opId;
}
/** Asks for the restore and waits until its work has ended and nothing holds the bot. */
async function restored(file = FILE): Promise<any> {
  const id = await ask(file);
  await pollUntil(() => stored().lastWork?.id === id && containerManager.isBotBusy('a') === null);
  const work = stored().lastWork;
  expect(work).toMatchObject({ id, kind: 'restore', by: 'person', log: true });
  expect(stored().chain).toBeUndefined();
  expect(['a', ...Object.keys(h.live)].filter(held)).toEqual([]);
  expect(isFleetBackupBusy('a')).toBe(false);
  expect(work.text).not.toMatch(/nothing was changed|undefined|\.\.(?:\s|$)/i);
  expect(new Set(work.steps.map((s: any) => s.id)).size).toBe(work.steps.length);
  return work;
}
const linesOf = (work: any): string => JSON.parse(fs.readFileSync(path.join(h.dir, 'work-logs', 'a', `${work.id}.json`), 'utf-8')).lines.map((l: any) => l.message).join('\n');

/** The text is this sentence, or begins with it; M10-18C puts its endings behind it. */
function expectFirst(text: string, sentence: string): void {
  expect(text.slice(0, sentence.length)).toBe(sentence);
  expect(text.slice(sentence.length)).toMatch(/^(?: \S|$)/);
}
/** The first words of the text, and a word of the reason behind them. */
function expectBecause(text: string, begins: string, reason: string | RegExp): void {
  expect(text.slice(0, begins.length)).toBe(begins);
  expect(text.slice(begins.length)).toMatch(reason);
}
const stepsOf = (work: any): Record<string, string> => Object.fromEntries(work.steps.map((s: any) => [s.id, s.state]));
/** The steps in their order; "Making a new database" belongs to M10-18C and may stand there as not needed. */
const listed = (work: any): string[] => work.steps.filter((s: any) => !(s.id === 'aside' && s.state === 'not-needed')).map((s: any) => `${s.id}:${s.state}`);

const noWait = () => {
  expect(stored().onlineWait).toBeUndefined();
  expect(stored().lastWork.waits).toBeUndefined();
  expect(['not-reached', 'not-needed', undefined]).toContain(stepsOf(stored().lastWork).online);
};
/** The data was not touched: no fence, no backup made before, no drop, no notice. */
const untouched = () => {
  expect(at(FENCE)).toBe(-1);
  expect(at('pg_dump')).toBe(-1);
  expect(claimDb.dropSeen).toBe(false);
  expect(saves.filter(s => s.notice)).toEqual([]);
};
/** The bot runs again on a login that is open, with one start of its app. */
const runsAgain = () => {
  expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'open' });
  expect(h.app).toBe(`${STARTED_APP}1`);
  expect(count('[bot] start a')).toBe(1);
};
const online = async () => {
  // A report counts only when it is later than the end of the work.
  await new Promise(resolve => setTimeout(resolve, 5));
  recordReport('a', 'online');
  await pollUntil(() => !stored().onlineWait);
  return stored().lastWork;
};
const crashAt = (word: string, text = 'docker crashed') => {
  h.onCall = (line) => { if (line.includes(word)) { h.onCall = null; throw new Error(text); } };
};

beforeEach(() => {
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  resetDocker();
  resetRun();
  resetClaimDb({ generation: { generation: 5, machine: 'this', since: null } });
  fenceOwners.clear();
  clearRegistry();
  for (const folder of ['bots', 'backups', 'work-logs']) fs.rmSync(path.join(h.dir, folder), { recursive: true, force: true });
  resetSeed();
  maintenance.resetMaintenanceState();
  forgetReport('a');
  Object.assign(h, { live: {}, app: null, silent: false, onCall: null, gate: null, freeBytes: 50 * 1024 ** 3 });
  for (const key of Object.keys(fails)) delete (fails as any)[key];
  readOnly = false;
  starts = 0;
  afterStart = null;
  onOtherStart = null;
  startedUnder = [];
  refuseSave = null;
  refused = 0;
  onSaved = null;
  let asked = '';
  run.execOverrides.push({ match: (c) => { asked = c; return c.startsWith('docker ps '); }, answer: () => {
    const id = /project=bot([a-z])"/.exec(asked)?.[1] ?? '';
    if (id === 'a' ? h.silent : h.live[id] === null) return { ok: false, stderr: 'Cannot connect to the Docker daemon' };
    const [container, name] = id === 'a' ? [h.app, 'bota-app'] : [h.live[id]?.[0], h.live[id]?.[0]];
    return { ok: true, stdout: !container ? '' : asked.includes('{{.ID}}|{{.Names}}') ? `${container}|${name}\n` : asked.includes('{{.Names}}') ? `${name}\n` : `${container}\n` };
  } });
  docker.overrides.unshift(
    { match: a => a.join(' ').includes('FROM pg_database WHERE datname'), answer: { ok: true, stdout: '1\n' } },
    { match: a => a.join(' ').includes(FENCE), answer: () => { readOnly = true; return { ok: true }; } },
    { match: a => a.join(' ').includes(LIFT), answer: () => { readOnly = false; return { ok: true }; } },
    { match: a => /SHOW default_transaction_read_only|SELECT current_setting\('default_transaction_read_only'\)$/.test(a.join(' ')), answer: () => ({ ok: true, stdout: readOnly ? 'on\n' : 'off\n' }) },
  );
  run.beforeRename = (from, to) => {
    if (path.resolve(to) !== path.resolve(registryFile()) || !refuseSave?.(savedOf(from))) return;
    refused++;
    throw Object.assign(new Error(ENOSPC), { code: 'ENOSPC' });
  };
  run.afterRename = (_from, to) => {
    if (path.resolve(to) === path.resolve(opsFile())) notes.push(JSON.parse(fs.readFileSync(to, 'utf-8')).a?.op ?? null);
    if (path.resolve(to) !== path.resolve(registryFile())) return;
    const now = savedOf(to);
    saves.push(now);
    onSaved?.(now);
  };
});
afterEach(async () => {
  await pollUntil(() => containerManager.isBotBusy('a') === null);
  containerManager.endOnlineWait('a', 'stop');
  releaseFleetBackupBusy('a');
  containerManager.releaseDatabaseLane(['a', 'b', 'c']);
  vi.restoreAllMocks();
});
afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('M10-18B 12: a bot that runs', () => {
  it('is answered first, goes Off, gets the backup, runs again and is told as good once it is online', async () => {
    await runningBot();
    let atDrop: any;
    claimDb.onDrop = () => { atDrop = { record: stored(), open: loginOpen(), app: h.app }; };
    const work = await restored();

    const order = ['[answer] 200', '[order] off', '[bot] stop a', FENCE, 'pg_dump', 'DROP DATABASE', '--no-owner', LIFT, '[order] running', '[bot] start a'];
    expect(order.map(word => at(word)).every((n, i, all) => n >= 0 && (i === 0 || n > all[i - 1]))).toBe(true);
    expect(at('[answer] 200')).toBeLessThan(at('[hook]'));
    expect(atDrop).toMatchObject({ open: false, app: null, record: { maintenance: { state: 'off', settled: true, login: 'blocked' }, chain: { id: work.id, step: 'restore' } } });
    expect(given()).toEqual(['off', 'running']);
    runsAgain();
    expect(stored().fleetRestoreError).toBeUndefined();

    expect(work).toMatchObject({ outcome: 'unsure', waits: true });
    expectFirst(work.text, BACK);
    expect(listed(work)).toEqual(['check:done', 'off:done', 'backup:done', 'restore:done', 'return:done', 'start:done', 'online:working']);

    const end = await online();
    expect(end).toMatchObject({ id: work.id, outcome: 'good' });
    expectFirst(end.text, BACK);
    expect(end.text).toMatch(/ It is online\.$/);
    expect(stepsOf(end).online).toBe('done');
  });

  it('one lock from the first save to the last, and the record has each step before it begins', async () => {
    await runningBot();
    const work = await restored();
    const ofChain = saves.filter(s => s.chain);
    expect(ofChain[0].chain).toEqual({ id: work.id, kind: 'restore', step: 'check', startedAt: expect.any(String), before: { state: 'running', ran: true, db: true }, restore: { file: FILE } });
    const end = saves.findIndex(s => s.lastWork?.id === work.id);
    expect(new Set(saves.slice(saves.indexOf(ofChain[1]), end + 1).map(s => s.busy))).toEqual(new Set(['restore']));
    expect(saves[end].chain).toBeUndefined();
    expect(notes.filter((op, i) => op !== notes[i - 1])).toEqual(['restore', null]);
    expect(startedUnder).toEqual(['restore']);

    const steps = ofChain.map(s => s.chain.step);
    expect(steps.filter((s, i) => s !== steps[i - 1])).toEqual(['check', 'off', 'backup', 'restore', 'return']);
    const offSaves = ofChain.filter(s => s.chain.step === 'off');
    expect(offSaves[0].maintenance).toBeUndefined();
    expect(offSaves.find(s => s.maintenance)!.maintenance.orderedAt).toBe(offSaves[0].chain.orderedAt);
    const back = ofChain.find(s => s.maintenance?.state === 'running')!;
    expect(back.maintenance.orderedAt).toBe(back.chain.orderedAt);
    expect(back.chain.orderedAt).not.toBe(offSaves[0].chain.orderedAt);
    expect(saves[saves.indexOf(back) - 1].chain.orderedAt).toBe(back.chain.orderedAt);
  });
});

describe('M10-18B 13: a bot set to Running whose app is down', () => {
  it.each([['up', true], ['down', false]])('with its database %s: the app is not started, the login is open and the database is as before', async (_name, database) => {
    await runningBot({ app: false, database });
    const work = await restored();
    expect(work.outcome).toBe('good');
    expectFirst(work.text, BACK);
    expect(given()).toEqual(['off', 'running']);
    expect(orders[1].opts).toMatchObject({ app: 'leave' });
    expect([count('[bot] stop a'), count('[bot] start a'), h.app]).toEqual([0, 0, null]);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'open' });
    expect(dbRuns()).toBe(database);
    expect(count(DB_STOP)).toBe(database ? 0 : 1);
    if (!database) expect(lastAt(DB_STOP)).toBeGreaterThan(lastAt('[login] read'));
    noWait();
  });
});

describe('M10-18B 14: a bot in Maintenance', () => {
  it.each([['up', true], ['down', false]])('with its app %s: no order, the same container, and its state as it was', async (_name, app) => {
    await botIn('maintenance', { app });
    const [before, container] = [stateNow(), h.app];
    const work = await restored();
    expect(work.outcome).toBe('good');
    expectFirst(work.text, BACK);
    expect(given()).toEqual([]);
    expect(stateNow()).toEqual(before);
    expect([h.app, count('[bot] stop a'), count('[bot] start a'), at('[hook]')]).toEqual([container, 0, 0, -1]);
    expect(stepsOf(work)).toMatchObject({ check: 'done', off: 'not-needed', backup: 'done', restore: 'done' });
    expect(['done', 'not-needed']).toContain(stepsOf(work).return);
    noWait();
  });
});

describe('M10-18B 15: a bot that is Off', () => {
  it.each([
    ['settled, its database up', {}, [], 0],
    ['settled, its database down', { database: false }, [], 0],
    ['not settled', { settled: false }, ['off'], 0],
    ['with an app that was started by hand', { app: true }, ['off'], 1],
  ] as Array<[string, Parameters<typeof botIn>[1], string[], number]>)('%s: it stays Off and is not started', async (_name, how, to, stopped) => {
    await botIn('off', how);
    const before = stateNow();
    const work = await restored();
    expect(work.outcome).toBe('good');
    expectFirst(work.text, BACK);
    expect(given()).toEqual(to);
    expect([h.app, count('[bot] stop a'), count('[bot] start a')]).toEqual([null, stopped, 0]);
    if (to.length === 0) expect(stateNow()).toEqual(before);
    else expect(stored().maintenance).toMatchObject({ state: 'off', settled: true, login: 'blocked' });
    expect(dbRuns()).toBe(how?.database !== false);
    expect(loginOpen()).toBe(false);
    expect(claimDb.dropSeen).toBe(true);
    noWait();
  });
});

describe('M10-18B 18: the backup made before the restore fails', () => {
  beforeEach(() => { docker.dumps = [{ code: 1, stderr: 'pg_dump: error: query failed' }]; });

  it('from Running: nothing is dropped, the bot and the other one run again, and the steps say which one failed', async () => {
    await runningBot();
    share('b', ['botb-app']);
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, 'query failed');
    expect(linesOf(work)).toContain('Pre-restore dump failed, restore refused');
    expect(claimDb.dropSeen).toBe(false);
    expect(saves.filter(isSecond)).toEqual([]);
    expect(stored().fleetRestoreError).toBeUndefined();
    expect([readOnly, fenceOwners.size]).toEqual([false, 0]);
    expect(given()).toEqual(['off', 'running']);
    expect(at('[order] running')).toBeGreaterThan(at(LIFT));
    runsAgain();
    expect([count('[bot] stop b'), count('[bot] start b')]).toEqual([1, 1]);
    expect(listed(work)).toEqual(['check:done', 'off:done', 'backup:failed', 'restore:not-reached', 'return:done', 'start:done', 'online:not-reached']);
    noWait();
  });

  it('from Running with the app and the database down: the login is open, no start, and the database is stopped again', async () => {
    await runningBot({ app: false, database: false });
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, 'query failed');
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'open' });
    expect([h.app, dbRuns()]).toEqual([null, false]);
    expect(stepsOf(work)).toMatchObject({ backup: 'failed', restore: 'not-reached', return: 'done' });
  });
});

describe('M10-18B 19: what the step check refuses', () => {
  let endOther: () => void = () => {};
  afterEach(() => { endOther(); endOther = () => {}; });
  const rows: Array<[string, () => void, string | RegExp]> = [
    ['a counts file that does not fit the backup', () => writeDumpMeta(dumpsDir(), FILE, { 'smdb_data.guild_ownership': 2, 'smdb_data.gone': 1 }, { takenAt: TAKEN }), 'table of contents'],
    ['a backup of the old kind', () => { claimDb.toc = 'terms'; }, 'claim'],
    ['a database without the role dbm_admin', () => { db.role = { ok: false, cls: 'missing-role', error: dbLogin.NO_ADMIN_ERROR } as any; }, 'dbm_admin'],
    ['too little space for the backup before', () => { h.freeBytes = 100 * 1024 ** 2; }, /only 100 MB is free/],
    ['another bot of the database that is worked on', () => {
      share('b', ['botb-app']);
      void containerManager.withExternalBotOp('b', 'update', () => new Promise<void>(resolve => { endOther = resolve; }));
    }, 'Bot b'],
  ];

  it.each(rows)('%s: the bot is not stopped and gets no order', async (_name, setup, reason) => {
    await runningBot();
    setup();
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, reason);
    expect(given()).toEqual([]);
    expect(stored().maintenance).toBeUndefined();
    expect([h.app, loginOpen(), dbRuns()]).toEqual(['bota-app-before', true, true]);
    expect(h.log.filter(l => l.startsWith('[bot]') || l.startsWith('[hook]') || l.startsWith('stop '))).toEqual([]);
    untouched();
    expect(stepsOf(work)).toMatchObject({ check: 'failed', off: 'not-reached', backup: 'not-reached', restore: 'not-reached' });
    noWait();
  });

  it('a database that was down is stopped again', async () => {
    await botIn('off', { database: false });
    claimDb.toc = 'terms';
    const work = await restored();
    expectBecause(work.text, NOT_RESTORED, 'claim');
    expect([dbRuns(), count(DB_STOP)]).toEqual([false, 1]);
    untouched();
  });
});

describe('M10-18B 20: the order Off', () => {
  it.each([
    ['is refused, because its record cannot be saved', (next: Saved) => next.maintenance?.state === 'off', ['off']],
    ['is not given, because the step cannot be saved', (next: Saved) => next.chain?.step === 'off', []],
  ] as Array<[string, (next: Saved) => boolean, string[]]>)('%s: nothing was changed', async (_name, refuse, to) => {
    await runningBot();
    refuseSave = refuse;
    const work = await restored();
    expect(refused).toBeGreaterThan(0);
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, 'ENOSPC');
    expect(given()).toEqual(to);
    expect(stored().maintenance).toBeUndefined();
    expect([h.app, loginOpen(), count('[bot] stop a')]).toEqual(['bota-app-before', true, 0]);
    untouched();
    expect(stepsOf(work)).toMatchObject({ backup: 'not-reached', restore: 'not-reached' });
    noWait();
  });

  it.each([
    ['docker does not stop the app', () => { fails.stop = 'no route to it'; }, 'no route to it', 'bota-app-before'],
    ['the login does not block', () => { fails.block = 'permission denied'; }, 'permission denied', `${STARTED_APP}1`],
  ])('%s: the order back follows, and nothing was fenced or backed up', async (_name, setup, reason, app) => {
    await runningBot();
    setup();
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, reason);
    expect(given()).toEqual(['off', 'running']);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'open' });
    expect(h.app).toBe(app);
    untouched();
    expect(stepsOf(work)).toMatchObject({ check: 'done', off: 'failed', backup: 'not-reached', restore: 'not-reached', return: 'done' });
    noWait();
  });
});

describe('M10-18B 21: a restore that did not end well', () => {
  type Row = { name: string; setup: () => void; begins: string; reason: string | RegExp; otherStarts?: true; fenced?: true };
  const rows: Row[] = [
    { name: 'pg_restore fails', setup: () => { docker.restore = { code: 1, stderr: 'pg_restore: error: could not execute query' }; }, begins: 'Bot a could not be restored: ', reason: QUERY_FAILED, fenced: true },
    { name: 'the counts differ', setup: () => { claimDb.restoredCounts = { 'smdb_data.guild_ownership': 1, 'smdb_data.meta': 1 }; }, begins: PUT_BUT, reason: 'guild_ownership' },
    { name: 'the counts cannot be read', setup: () => { claimDb.fail = 'counts'; }, begins: PUT_BUT, reason: 'could not be counted' },
    { name: 'the fence is not lifted', setup: () => docker.overrides.unshift(
      { match: a => a.join(' ').includes(LIFT), answer: { ok: false, stderr: 'ERROR:  could not write to the file' } },
      { match: a => a[0] === 'run' && a.join(' ').includes(':/pgdata'), answer: { ok: false, stderr: 'sed: read-only file system' } },
    ), begins: PUT_BUT, reason: /read-only|fence/i, otherStarts: true, fenced: true },
    { name: 'the claims cannot be raised', setup: () => { claimDb.fail = 'raise'; }, begins: PUT_BUT, reason: 'claim numbers could not be raised above 7', fenced: true },
    { name: 'the generation cannot be written', setup: () => { claimDb.fail = 'genwrite'; }, begins: PUT_BUT, reason: 'generation', fenced: true },
  ];
  const expectFailed = (work: any, { begins, reason, otherStarts, fenced }: Row) => {
    expect(claimDb.dropSeen).toBe(true);
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, begins, reason);
    expect(stored().fleetRestoreError).toMatchObject({ file: FILE });
    expect(saves.filter(s => s.chain).at(-1)!.chain.step).toBe('restore');
    expect(readOnly).toBe(fenced === true);
    expect(stepsOf(work)).toMatchObject({ backup: 'done', restore: 'failed', return: 'not-reached' });
    expect(count('[bot] stop b')).toBe(1);
    expect(count('[bot] start b')).toBe(otherStarts ? 1 : 0);
    expect([dbRuns(), count('[bot] start a')]).toEqual([true, 0]);
    noWait();
  };

  it.each(rows)('from Running, $name: it stays Off, and Running is given after the notice is dismissed only where the database is writable', async (row) => {
    await runningBot();
    share('b', ['botb-app']);
    row.setup();
    const work = await restored();
    expectFailed(work, row);
    expect(given()).toEqual(['off']);
    expect(stored().maintenance).toMatchObject({ state: 'off', settled: true, login: 'blocked' });
    expect(h.app).toBeNull();
    expect(['not-reached', undefined]).toContain(stepsOf(work).start);

    expect(await maintenance.runMaintenanceOrder('a', 'running', '')).toMatchObject({ settled: false });
    expect(fleetBackup.dismissShownRestoreNotice('a', stored().fleetRestoreError.at)).toEqual({ dismissed: true });
    const now = await maintenance.runMaintenanceOrder('a', 'running', '');
    expect(now.settled).toBe(!row.fenced);
    if (row.fenced) expect(now.text).toMatch(/READ-ONLY/);
    expect(h.app !== null).toBe(!row.fenced);
  });

  it.each(rows)('from Maintenance, $name: no order, the same container and state', async (row) => {
    await botIn('maintenance', { app: true });
    share('b', ['botb-app']);
    const before = stateNow();
    row.setup();
    expectFailed(await restored(), row);
    expect(given()).toEqual([]);
    expect(stateNow()).toEqual(before);
    expect([h.app, count('[bot] stop a')]).toEqual(['bota-app-before', 0]);
  });

  it('pg_restore fails: the reason stands alone in the first sentence, and today\'s whole text in the log', async () => {
    await runningBot();
    rows[0].setup();
    const work = await restored();
    expectFirst(work.text, `Bot a could not be restored: ${QUERY_FAILED}.`);
    expect(linesOf(work)).toContain(`Restore failed: ${QUERY_FAILED}. The write fence stays on`);
  });
});

describe('M10-18B 22: a failure after the drop whose notice cannot be saved', () => {
  it('Running is not ordered at all', async () => {
    await runningBot();
    docker.restore = { code: 1, stderr: 'pg_restore: error: could not execute query' };
    refuseSave = next => claimDb.dropSeen && String(next.notice?.text).startsWith(`Restore of ${FILE} failed`);
    const work = await restored();
    expect(refused).toBeGreaterThan(0);
    expect(work.outcome).toBe('bad');
    expectFirst(work.text, `Bot a could not be restored: ${QUERY_FAILED}.`);
    expect(given()).toEqual(['off']);
    expect(isSecond({ notice: stored().fleetRestoreError, busy: null })).toBe(true);
    expect([h.app, stored().maintenance.state, readOnly]).toEqual([null, 'off', true]);
  });
});

describe('M10-18B 23: after a good restore the bot does not come back', () => {
  const dataIsBack = (work: any) => {
    expect(stored().fleetRestoreError).toBeUndefined();
    expect(readOnly).toBe(false);
    expect(stepsOf(work).restore).toBe('done');
    noWait();
  };

  it('its app does not start', async () => {
    await runningBot();
    fails.start = 'port 3000 is taken';
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_STARTED, 'port 3000 is taken');
    expect(stepsOf(work).start).toBe('failed');
    dataIsBack(work);
  });

  it('docker is silent after the start', async () => {
    await runningBot();
    afterStart = () => { h.silent = true; };
    const work = await restored();
    expect(work.outcome).toBe('unsure');
    expectFirst(work.text, `${BACK} Can't confirm that it runs: docker did not answer.`);
    dataIsBack(work);
  });

  it.each([
    ['the order Running is refused, because its record cannot be saved', (next: Saved) => next.maintenance?.state === 'running', ['off', 'running']],
    ['the time of the order Running cannot be saved, so it is not given', (next: Saved) => next.chain?.step === 'return' && next.chain.orderedAt !== next.maintenance?.orderedAt, ['off']],
  ] as Array<[string, (next: Saved) => boolean, string[]]>)('%s: it stays Off', async (_name, refuse, to) => {
    await runningBot();
    refuseSave = refuse;
    const work = await restored();
    expect(refused).toBeGreaterThan(0);
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_STARTED, 'ENOSPC');
    expect(given()).toEqual(to);
    expect([h.app, stored().maintenance.state]).toEqual([null, 'off']);
    dataIsBack(work);
  });
});

describe('M10-18B 24: the live copy of a stopped other bot', () => {
  it.each([
    ['a good end', () => {}, 'unsure'],
    ['a refusal before the drop', () => { docker.dumps = [{ code: 1, stderr: 'pg_dump: error: query failed' }]; }, 'bad'],
    ['a failure after it', () => { docker.restore = { code: 1, stderr: 'pg_restore: error: could not execute query' }; }, 'bad'],
  ] as Array<[string, () => void, string]>)('%s: it is stopped and started once, and its bot is not started', async (_name, setup, outcome) => {
    await runningBot();
    shareCopy('c');
    setup();
    expect((await restored()).outcome).toBe(outcome);
    expect([count('stop botc-copy'), count('start botc-copy'), count('[bot] start c')]).toEqual([1, 1, 0]);
    expect(at('stop botc-copy')).toBeLessThan(at(FENCE));
    expect(h.live.c).toEqual(['botc-copy']);
    expect(saves.filter(s => s.chain).at(-1)!.chain.restore).toMatchObject({ file: FILE, copies: ['c'] });
  });
});

describe('M10-18B 55: the manager is told to stop', () => {
  const TOLD = `${NOT_RESTORED}the manager is shutting down; restore again once it is back up.`;
  let told = false;
  beforeEach(async () => {
    told = false;
    await runningBot();
    vi.spyOn(containerManager, 'isShuttingDown').mockImplementation(() => told);
  });

  it('while the backup is checked: no order, the same container, no backup made before', async () => {
    claimDb.onToc = () => { told = true; };
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectFirst(work.text, TOLD);
    expect(given()).toEqual([]);
    expect([h.app, loginOpen()]).toEqual(['bota-app-before', true]);
    untouched();
  });

  it('right after its Off settled: no backup made before, and it runs again', async () => {
    onSaved = (now) => { if (now.maintenance?.state === 'off' && now.maintenance.settled) told = true; };
    const work = await restored();
    expect(told).toBe(true);
    expect(work.outcome).toBe('bad');
    expectFirst(work.text, TOLD);
    expect(given()).toEqual(['off', 'running']);
    runsAgain();
    untouched();
    noWait();
  });
});

describe('M10-18B 56: another bot of the database while the restore runs', () => {
  type Try = { name: string; result: Promise<any> };
  const tries: Try[] = [];
  /** A person's four ways to work on bot b, one after the other, as its lock allows. */
  const tryAll = (when: string) => {
    let before: Promise<unknown> = Promise.resolve();
    const add = (name: string, go: () => Promise<any>) => {
      const result = before.then(go).catch(err => ({ error: String(err) }));
      before = result;
      tries.push({ name: `${when}: ${name}`, result });
    };
    add('Start', () => real.startBot('b'));
    add('Restart', () => containerManager.restartBot('b'));
    add('Update', () => containerManager.pullAndRebuild('b'));
    add('Off', () => maintenance.runMaintenanceOrder('b', 'off', ''));
    return before;
  };
  beforeEach(async () => {
    tries.length = 0;
    await runningBot();
    share('b', ['botb-app'], { sourceType: 'docker-image', imageRef: 'example/bot:1' });
  });

  /** Each holds the restore where it is until `go` has ended, so that every try meets the hold of that moment. */
  const moments: Array<[string, (go: () => Promise<unknown>) => void]> = [
    ['while the backup is checked', (go) => {
      let first = true;
      vi.mocked(dbLogin.ensureManagerDbRole).mockImplementation(async () => {
        if (first) { first = false; await go(); }
        return db.role;
      });
    }],
    ['between the Off and the backup made before', (go) => {
      const order = vi.mocked(maintenance.runOrderInOp).getMockImplementation()!;
      vi.mocked(maintenance.runOrderInOp).mockImplementation(async (...a) => {
        const end = await order(...a);
        if (a[1] === 'off') await go();
        return end;
      });
    }],
    ['during the drop', (go) => { h.gate = line => (line.includes('DROP DATABASE') ? go() : null); }],
  ];

  it.each(moments)('%s: Start, Restart, Update and Off on it are refused, and the restore\'s own orders are given', async (when, hook) => {
    hook(() => tryAll(when));
    const work = await restored();
    expect(tries).toHaveLength(4);
    for (const { name, result } of tries) {
      const { success, settled, error, text } = await result;
      expect([name, success ?? settled, error ?? text]).toEqual([name, false, expect.stringContaining("A database restore is running on this instance's database")]);
    }
    expect(given()).toEqual(['off', 'running']);
    runsAgain();
    expect(work.waits).toBe(true);
    expect([count('[bot] stop b'), count('[bot] start b')]).toEqual([1, 1]);
    expect([held('a'), held('b')]).toEqual([false, false]);
  });

  it('bot b is held from the check to the end of the restore, and bot a only while its data is replaced', async () => {
    const seen: Record<string, boolean[]> = {};
    const look = (name: string) => { seen[name] ??= [held('a'), held('b')]; };
    h.onCall = (line) => { for (const word of ['pg_restore -l', FENCE, 'DROP DATABASE']) if (line.includes(word)) look(word); };
    onSaved = (now) => { if (now.maintenance) look(`${now.maintenance.state}${now.maintenance.settled ? ' settled' : ''}`); };
    onOtherStart = () => look('start of b');
    await restored();
    expect(seen).toEqual({
      'pg_restore -l': [false, true], off: [false, true], 'off settled': [false, true], [FENCE]: [true, true], 'DROP DATABASE': [true, true],
      'start of b': [false, false], running: [false, false], 'running settled': [false, false],
    });
  });
});

describe('M10-18B ruling 3: the restore went well and its notice cannot be cleared', () => {
  beforeEach(() => { refuseSave = next => claimDb.dropSeen && !next.notice; });
  const expectEnd = (work: any) => {
    expect(refused).toBeGreaterThan(0);
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, PUT_BUT, 'notice');
    expect(stored().fleetRestoreError).toMatchObject({ file: FILE });
    expect(saves.filter(s => s.chain).at(-1)!.chain.step).toBe('restore');
    expect(stepsOf(work)).toMatchObject({ restore: 'failed', return: 'not-reached' });
    expect(count('[bot] start b')).toBe(1);
    noWait();
  };

  it('from Running: the work ends bad and Running is not ordered', async () => {
    await runningBot();
    share('b', ['botb-app']);
    expectEnd(await restored());
    expect(given()).toEqual(['off']);
    expect([h.app, stored().maintenance.state]).toEqual([null, 'off']);
  });

  it('from Maintenance: the work ends bad too', async () => {
    await botIn('maintenance', { app: true });
    share('b', ['botb-app']);
    expectEnd(await restored());
    expect(given()).toEqual([]);
  });
});

describe('M10-18B: an exception inside the restore', () => {
  const passwordOf = () => decodeURIComponent(new URL(envManager.getEnvVars('a').DATA_BACKEND_URL).password);

  it('ruling 4: after the notice was cleared, the bot comes back and the bot that was not started is named', async () => {
    await runningBot();
    share('b', ['botb-app']);
    crashAt('SET pending = false');
    const work = await restored();
    expect(h.onCall).toBeNull();
    expect(given()).toEqual(['off', 'running']);
    runsAgain();
    expect(count('[bot] start b')).toBe(0);
    expectFirst(work.text, BACK);
    expect(work.waits).toBe(true);
    expect(stepsOf(work)).toMatchObject({ restore: 'done', return: 'done', start: 'done' });
    const end = await online();
    expect(end.outcome).toBe('good');
    expectFirst(end.text, BACK);
    expect(end.text).toContain('Bot b');
  });

  it('in the check: no order, the message is cleaned, and everything that was held is free', async () => {
    await runningBot();
    share('b', ['botb-app']);
    const secret = passwordOf();
    crashAt('pg_restore -l', `docker crashed with ${secret}`);
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, 'docker crashed with ***');
    expect(`${JSON.stringify(stored().lastWork)}${linesOf(work)}`).not.toContain(secret);
    expect(given()).toEqual([]);
    expect([h.app, h.live.b]).toEqual(['bota-app-before', ['botb-app']]);
    untouched();
  });

  it('in the check, with a database that it started: that one is stopped again', async () => {
    await botIn('off', { database: false });
    crashAt('pg_restore -l');
    const work = await restored();
    expectBecause(work.text, NOT_RESTORED, 'docker crashed');
    expect([dbRuns(), count(DB_STOP)]).toEqual([false, 1]);
  });

  it('in the Off: the order back follows', async () => {
    await runningBot();
    fails.blockThrows = 'docker crashed';
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, 'docker crashed');
    expect(given()).toEqual(['off', 'running']);
    expect(stored().maintenance).toMatchObject({ state: 'running', settled: true, login: 'open' });
    expect(h.app).not.toBeNull();
    untouched();
    expect(stepsOf(work)).toMatchObject({ off: 'failed', backup: 'not-reached', restore: 'not-reached', return: 'done' });
  });

  it('ruling 9: just before the drop, the restore record of the database is put back, and the bot runs again', async () => {
    await runningBot();
    share('b', ['botb-app']);
    crashAt('/tmp/smdb-restore.list');
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, 'docker crashed');
    expect(claimDb.dropSeen).toBe(false);
    expect(claimDb.genEvents).toContain('state-upsert');
    expect(claimDb.restoreState?.pending).toBe(false);
    expect(readOnly).toBe(false);
    expect(stored().fleetRestoreError).toBeUndefined();
    runsAgain();
    expect(count('[bot] start b')).toBe(1);
  });

  it('after the drop: the bot stays Off over the partial data', async () => {
    await runningBot();
    crashAt('--no-owner');
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, 'Bot a could not be restored: ', 'docker crashed');
    expect(given()).toEqual(['off']);
    expect([h.app, readOnly]).toEqual([null, true]);
    expect(stepsOf(work)).toMatchObject({ restore: 'failed', return: 'not-reached' });
  });
});

describe('M10-18B ruling 5: the stop of a database that was down before', () => {
  const told = (work: any) => [linesOf(work), ...(['log', 'warn', 'error'] as const).flatMap(k => vi.mocked(console[k]).mock.calls.map(a => a.join(' ')))].join('\n');
  const keepsRunning = async (reason: RegExp) => {
    const work = await restored();
    expect(work.outcome).toBe('good');
    expectFirst(work.text, BACK);
    expect(work.text).not.toMatch(/database/i);
    expect([dbRuns(), count(DB_STOP), h.app]).toEqual([true, 0, null]);
    expect(told(work).split('\n').filter(l => /database/i.test(l) && reason.test(l))).not.toEqual([]);
  };
  beforeEach(() => runningBot({ app: false, database: false }));

  it('another bot that the restore started again uses it: it runs on, and the log says why', async () => {
    share('b', ['botb-app']);
    await keepsRunning(/Bot b/);
  });

  it('another bot was started by somebody before the end: it runs on', async () => {
    share('b', []);
    h.onCall = (line) => { if (line.includes('SET pending = false')) h.live.b = ['botb-app']; };
    await keepsRunning(/Bot b/);
  });

  it('docker does not say whether another bot runs: it runs on', async () => {
    share('b', []);
    h.onCall = (line) => { if (line.includes('SET pending = false')) h.live.b = null; };
    await keepsRunning(/Bot b/);
  });

  it('another bot that stays down does not keep it: it is stopped', async () => {
    share('b', []);
    const work = await restored();
    expectFirst(work.text, BACK);
    expect([dbRuns(), count(DB_STOP)]).toEqual([false, 1]);
  });

  it('a backup that wants the slot gets it only after the stop has returned', async () => {
    const busy: Record<string, boolean> = {};
    h.onCall = (line) => {
      if (line !== DB_STOP) return;
      busy.atStop = isFleetBackupBusy('a');
      setImmediate(() => { busy.whileStopping = isFleetBackupBusy('a'); });
    };
    docker.overrides.unshift({ match: a => a.join(' ') === DB_STOP, answer: () => { docker.running[CONTAINER] = false; return { ok: true }; } });
    await restored();
    expect(busy).toEqual({ atStop: true, whileStopping: true });
  });
});

describe('M10-18B: the cells of the table without a case above', () => {
  it('0.5: docker\'s client crashes at the request: 500 with a clean text, and nothing is stored or held', async () => {
    await runningBot();
    const secret = decodeURIComponent(new URL(envManager.getEnvVars('a').DATA_BACKEND_URL).password);
    vi.mocked(containerManager.appContainerRunning).mockRejectedValueOnce(new Error(`docker crashed with ${secret}`));
    expect(await post('/a/restore', { file: FILE })).toEqual({ status: 500, body: { success: false, error: 'Error: docker crashed with ***' } });
    expect(saves).toEqual([]);
    expect([containerManager.isBotBusy('a'), isFleetBackupBusy('a')]).toEqual([null, false]);
  });

  it('1.3 and 6.3: a database that was down and does not stop again is told in the lines and the console, and the slot is free', async () => {
    await runningBot({ app: false, database: false });
    docker.overrides.unshift({ match: a => a.join(' ') === DB_STOP, answer: { ok: false, stderr: 'no route to docker' } });
    const work = await restored();
    expect(work.outcome).toBe('good');
    expect(dbRuns()).toBe(true);
    expect(linesOf(work)).toContain('The database of Bot a was down before the restore and could not be stopped again: no route to docker');
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('could not be stopped again: no route to docker');
  });

  it('4.3: the step backup cannot be saved: nothing is fenced, and the bot runs again', async () => {
    await runningBot();
    refuseSave = next => next.chain?.step === 'backup';
    const work = await restored();
    expectBecause(work.text, NOT_RESTORED, 'ENOSPC');
    expect(given()).toEqual(['off', 'running']);
    runsAgain();
    untouched();
    expect(linesOf(work)).not.toContain('nothing was changed');
  });

  it('5.3: a failure after the drop over a database that was down: it runs on, and the lines say so', async () => {
    await runningBot({ app: false, database: false });
    docker.restore = { code: 1, stderr: 'pg_restore: error: could not execute query' };
    const work = await restored();
    expectBecause(work.text, 'Bot a could not be restored: ', 'could not execute query');
    expect([given(), dbRuns(), count(DB_STOP)]).toEqual([['off'], true, 0]);
    expect(linesOf(work)).toContain('The database of Bot a was down before the restore and runs on, because the restore did not end well');
  });

  it('7.5: the start throws: the outcome goes by what docker says of the app', async () => {
    await runningBot();
    vi.mocked(containerManager.startBotInOp).mockRejectedValueOnce(new Error('docker crashed'));
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_STARTED, 'docker crashed');
    noWait();
  });

  it('6.3 after a failure before the drop: a bot that does not come back is told in the lines', async () => {
    await runningBot();
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: query failed' }];
    fails.start = 'port 3000 is taken';
    const work = await restored();
    expectBecause(work.text, NOT_RESTORED, 'query failed');
    expect(h.app).toBeNull();
    expect(linesOf(work)).toMatch(/The order that puts Bot a back as it was is not confirmed: .*port 3000 is taken/);
    expect(stepsOf(work)).toMatchObject({ backup: 'failed', start: 'failed' });
  });

  it.each([['up', true], ['down', false]])('2 and 6 for a Maintenance that is not settled, its app %s: Off, then Maintenance again, the app as it was', async (_name, app) => {
    await botIn('maintenance', { app, settled: false });
    const work = await restored();
    expect(work.outcome).toBe('good');
    expectFirst(work.text, BACK);
    expect(given()).toEqual(['off', 'maintenance']);
    expect(orders[1].opts.app).toBe(app ? undefined : 'leave');
    expect(stored().maintenance).toMatchObject({ state: 'maintenance', login: 'blocked' });
    expect([h.app !== null, count('[bot] start a')]).toEqual([app, app ? 1 : 0]);
    noWait();
  });
});

describe('M10-18B rulings 1 and 12: what the new route cannot do yet', () => {
  it('a question ends the work as bad, the bot is not touched, and the question stands whole in the log', async () => {
    await runningBot();
    const W = { machine: 'new.example', host: 'new.example', port: 5434, generation: 9, own: 5, since: null, at: '2026-10-29T10:00:00.000Z', cert: COPY_PEM };
    patchRegistry('a', { fleetLogin: { password: 'ownpass' }, fleetDb: { ...stored().fleetDb, replacedBy: W } });
    vi.spyOn(fleetJoin, 'mainCertificate').mockResolvedValue({ ok: true, pem: COPY_PEM } as any);
    vi.spyOn(fleetJoin, 'ensureClientImage').mockResolvedValue(null);
    vi.spyOn(fleetJoin, 'peerProbe').mockResolvedValue({ kind: 'unreachable', reason: 'connection refused' } as any);
    const question = (await fleetBackup.restoreFleetBackup('a', FILE)).confirm!.text;
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectFirst(work.text, 'Bot a was not restored yet: the manager has a question first.');
    expect(linesOf(work)).toContain(question);
    expect(given()).toEqual([]);
    expect(h.app).toBe('bota-app-before');
    untouched();
  });

  it('a bot whose new database still waits for a backup is refused, and nothing is stored', async () => {
    await botIn('off');
    patchRegistry('a', { fleetRestoreError: { file: FILE, text: 'set aside', at: '2026-12-19T05:00:00.000Z', doubt: true, aside: true } });
    const before = fs.readFileSync(registryFile(), 'utf-8');
    expect(await post('/a/restore', { file: FILE })).toEqual({ status: 409, body: { success: false, error: 'A new, empty database waits for a backup; restore one on the Database screen.' } });
    expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(before);
    expect([containerManager.isBotBusy('a'), isFleetBackupBusy('a')]).toEqual([null, false]);
  });
});

describe('M10-18B: what the first review found', () => {
  it.each([
    ['stays in maintenance', { stays: 'file' }, 'it stays in maintenance: its saved maintenance state still says maintenance.'],
    ['could not read the main database', { unread: 'timeout' }, "the manager can't confirm the bot left maintenance: it could not read the main database (timeout)"],
  ])('a failure before the drop, and the bot answers the order back that it %s: the lines say so', async (_name, says, warned) => {
    await runningBot();
    docker.dumps = [{ code: 1, stderr: 'pg_dump: error: query failed' }];
    vi.mocked(appHookClient.callAppHook).mockImplementation((async (_inst: unknown, _hook: string, _method: string, body: any) => (
      { ok: true, status: 200, body: { success: true, saved: true, ...(body?.state === 'running' ? says : {}) } })) as any);
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_RESTORED, 'query failed');
    runsAgain();
    expect(linesOf(work)).toContain(`The order that puts Bot a back as it was is settled, with a warning: ${warned}`);
  });

  it('a stop of the bot that ends while docker is asked: the request is refused, and the bot is not started again', async () => {
    await runningBot();
    let end!: () => void;
    const stop = containerManager.withExternalBotOp('a', 'stop', () => new Promise<void>((resolve) => { end = resolve; }));
    vi.mocked(containerManager.appContainerRunning).mockImplementationOnce(async () => {
      h.app = null;
      end();
      await stop;
      return true;
    });
    const answer = await post('/a/restore', { file: FILE });
    end();
    await stop;
    expect(answer).toEqual({ status: 409, body: { success: false, error: 'Bot a is being worked on (stop). Nothing was changed.' } });
    expect([given(), count('[bot] start a'), stored().chain]).toEqual([[], 0, undefined]);
  });

  it('the lines of a question do not say that somebody cancelled it', async () => {
    await runningBot();
    const W = { machine: 'new.example', host: 'new.example', port: 5434, generation: 9, own: 5, since: null, at: '2026-10-29T10:00:00.000Z', cert: COPY_PEM };
    patchRegistry('a', { fleetDb: { ...stored().fleetDb, replacedBy: W } });
    const left = 'The database, which the manager started for this, still runs';
    vi.spyOn(fleetSwitch, 'replacedRestore').mockResolvedValue({ ask: 'Restore over it?', above: 9, left });
    const lines = linesOf(await restored());
    expect(lines).toContain('Restore over it?');
    expect(lines).toContain(left);
    expect(lines).not.toContain('Cancelled');
  });

  it('a secret at the place where a long text is cut into lines is in none of them', async () => {
    await runningBot();
    envManager.setEnvVars('a', { API_TOKEN: 'Q7zabXk2: 9kd83hhs72hd' });
    crashAt('pg_restore -l', `${'x'.repeat(930)} Q7zabXk2: 9kd83hhs72hd was refused`);
    const lines = linesOf(await restored());
    expect(lines).toContain('x *** was refused');
    expect(lines).not.toMatch(/Q7zabXk2|9kd83hhs72hd/);
  });

  it('a reason names the backup by its time, and the lines have the name of its file', async () => {
    await runningBot();
    claimDb.fail = 'toc';
    const work = await restored();
    expectFirst(work.text, `${NOT_RESTORED}${BACKUP} could not be read: pg_restore exited with code 1: pg_restore: error: input file does not appear to be a valid archive.`);
    expect(linesOf(work)).toContain(`The dump ${FILE} could not be read`);
  });
});

describe('M10-18B: what the second review found', () => {
  it.each([
    ['a question', () => {}, 'The restore can go on in a new database', 'The database keeps restarting, so nothing was restored'],
    ['a reason against it', () => share('b', ['botb-app']), 'choose Off for it first', 'Bot b uses this database and runs; choose Off for it first'],
  ])('the database begins to end at every start behind the Off, and a new one gets %s: no line says that nothing was changed', async (_name, setup, says, whole) => {
    await runningBot();
    setup();
    let broken = false;
    onSaved = (now) => { if (now.maintenance?.state === 'off' && now.maintenance.settled) broken = true; };
    const read = vi.mocked(dbLogin.readBotLogin).getMockImplementation()!;
    vi.mocked(dbLogin.readBotLogin).mockImplementation(async target => (broken ? { ok: false, error: 'connection refused' } as any : read(target)));
    docker.overrides.unshift(
      { match: a => broken && a[0] === 'inspect' && a.join(' ').includes('.State.Restarting'), answer: { ok: true, stdout: 'true true\n' } },
      { match: a => broken && a[0] === 'inspect' && a.join(' ').includes('.RestartCount'), answer: { ok: true, stdout: '3|1|false|\n' } },
      { match: a => broken && a[0] === 'logs', answer: { ok: true, stderr: 'LOG:  starting PostgreSQL 16.4\nPANIC:  could not locate a valid checkpoint record\nLOG:  database system is shut down\n' } },
    );
    const work = await restored();
    expect(broken).toBe(true);
    expect(work.outcome).toBe('bad');
    expect(count('[bot] stop a')).toBe(1);
    expect(at(FENCE)).toBe(-1);
    const lines = linesOf(work);
    expect(lines).toContain('The database keeps restarting, so nothing was restored');
    expect(lines).toContain(says);
    expect(lines).toContain(whole);
    expect(lines).not.toMatch(/nothing was changed/i);
  });

  it('the data is back, and neither the bot nor another one that the restore stopped starts: the outcome names both', async () => {
    await runningBot();
    share('b', ['botb-app']);
    vi.mocked(containerManager.startBot).mockResolvedValueOnce({ success: false, error: 'its port is taken' });
    fails.start = 'port 3000 is taken';
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_STARTED, /port 3000 is taken.*\. These instances were stopped and could not be restarted: Bot b \(start them by hand\)\.$/);
  });

  it('the data is back, an exception follows, and the bot does not start: the outcome names the other bot that is down', async () => {
    await runningBot();
    share('b', ['botb-app']);
    crashAt('SET pending = false');
    fails.start = 'port 3000 is taken';
    const work = await restored();
    expect(work.outcome).toBe('bad');
    expectBecause(work.text, NOT_STARTED, /port 3000 is taken.*\. The manager met an unexpected error after the data was restored: .*Bot b/);
  });

  describe('ruling 5 for a bot that is Off, whose app was started by hand while its database was down', () => {
    const line = (why: string) => `The database of Bot a was down before the restore and runs on, because ${why}`;
    beforeEach(() => botIn('off', { app: true, database: false }));

    it('the restore stops the app, and the database is stopped again', async () => {
      const work = await restored();
      expect(work.outcome).toBe('good');
      expectFirst(work.text, BACK);
      expect(given()).toEqual(['off']);
      expect([h.app, dbRuns(), count(DB_STOP)]).toEqual([null, false, 1]);
      expect(linesOf(work)).not.toContain('runs on');
    });

    it('another bot uses the database: it runs on, and the line names that bot', async () => {
      share('b', ['botb-app']);
      const work = await restored();
      expect([h.app, dbRuns(), count(DB_STOP)]).toEqual([null, true, 0]);
      expect(linesOf(work)).toContain(line('Bot b uses it too'));
    });

    it.each([
      ['the backup is refused before the Off', () => { claimDb.toc = 'terms'; }, 'Bot a ran'],
      ['the app does not stop', () => { fails.stop = 'no route to it'; }, 'Bot a ran'],
      ['docker does not say whether the app stopped', () => {
        vi.mocked(containerManager.stopBotInOp).mockImplementationOnce(async () => { h.silent = true; return { success: true }; });
      }, 'docker did not say whether Bot a still runs'],
    ])('%s: the database is not stopped under it', async (_name, setup, why) => {
      setup();
      const work = await restored();
      expect(work.outcome).toBe('bad');
      expect([h.app, dbRuns(), count(DB_STOP)]).toEqual(['bota-app-before', true, 0]);
      expect(linesOf(work)).toContain(line(why));
    });
  });
});

describe('M10-18B: the day of a backup, in the zone of the manager', () => {
  it.each([
    ['a backup of the first hours of a day in UTC is one of the evening before', 'daily-2026-12-20T01-30-00-000Z.dump', Date.parse('2026-12-20T01:30:00.000Z'), 'the backup of 2026-12-19 22:30'],
    ['the time in the counts file goes before that of the name', FILE, Date.parse('2026-12-20T03:15:00.000Z'), 'the backup of 2026-12-20 00:15'],
    ['a backup of a move without a counts file has the time of its name', 'moved-2026-12-18T02-10-00-000Z.dump', null, 'the backup of 2026-12-17 23:10'],
    ['a name without a time is told as it is', 'moved-by-hand.dump', null, 'the backup moved-by-hand.dump'],
  ] as Array<[string, string, number | null, string]>)('%s', async (_name, file, takenAt, backup) => {
    await botIn('off');
    putBackup(file, takenAt);
    const work = await restored(file);
    expect(work.outcome).toBe('good');
    expectFirst(work.text, `Bot a is back to ${backup}.`);
  });
});

describe('M10-18B: the steps of a restore on the screen', () => {
  const IDS = ['check', 'off', 'backup', 'restore', 'return', 'start', 'online'];
  const states = (log: LogCollector) => log.getSteps().map(s => `${s.id}:${s.state}`);
  const collector = () => {
    const log: any = new LogCollector('x');
    expect(log.failStep).toBeTypeOf('function');
    log.beginOp('restore', 'w1');
    log.steps(IDS);
    return log as LogCollector & { failStep: (next: string[]) => void };
  };

  it('their labels', () => {
    expect(['check', 'off', 'aside', 'backup', 'restore', 'return'].map(stepLabel)).toEqual(
      ['Checking the backup', 'Stopping the bot', 'Making a new database', 'Backing up what it has now', 'Restoring the backup', 'Putting the bot back as it was']);
  });

  it('failStep: the one that works has failed, the named ones still wait, and the rest was not reached', () => {
    const log = collector();
    for (const id of ['check', 'off', 'backup']) log.step(id);
    let sent = 0;
    log.on('steps', () => { sent++; });
    log.failStep(['return', 'start']);
    expect(sent).toBe(1);
    expect(states(log)).toEqual(['check:done', 'off:done', 'backup:failed', 'restore:not-reached', 'return:waiting', 'start:waiting', 'online:not-reached']);
    expect(log.getSteps().find(s => s.id === 'backup')!.endedAt).toEqual(expect.any(Number));
    log.step('return');
    log.step('start');
    log.closeStep('done');
    log.endSteps('failed');
    expect(states(log)).toEqual(['check:done', 'off:done', 'backup:failed', 'restore:not-reached', 'return:done', 'start:done', 'online:not-reached']);
  });

  it('failStep with nothing named, and with no step that works', () => {
    const log = collector();
    log.step('check');
    log.failStep([]);
    expect(states(log)).toEqual(['check:failed', ...IDS.slice(1).map(id => `${id}:not-reached`)]);
    const idle = collector();
    idle.failStep(['return']);
    expect(states(idle)).toEqual(IDS.map(id => `${id}:${id === 'return' ? 'waiting' : 'not-reached'}`));
  });
});
