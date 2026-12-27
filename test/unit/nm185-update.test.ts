import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM185 M3, M4, M5 and M7: how an Update waits for a version whose bot has its database dumped first. The bot of these
// tests asks the schema-backup hook every 5 s and reports through the status hook on a change and every 60 s, as the
// real one does; the manager's own dump answers it, over a fake pg_dump that ends when the clock of the test says so.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm185-update-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'sources', 'src1', 'repo'), head: '', mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    sent: [] as Array<{ text: string; key: string }>, realTimeout: globalThis.setTimeout, pgDump: null as null | (() => any),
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
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  callAppHook: async () => ({ ok: true, status: 200, body: { success: true, saved: true } }),
}));
vi.mock('../../src/instance/fleetReplication', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetReplication')>()), provisionManagedRoles: async () => ({ ok: true }) }));
vi.mock('../../src/instance/fleetBackup', async (o) => ({ ...(await o<typeof import('../../src/instance/fleetBackup')>()), fenceStartWarning: async () => null }));

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { PassThrough } from 'stream';
import * as containerManager from '../../src/docker/containerManager';
import * as botReport from '../../src/instance/botReport';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as maintenance from '../../src/instance/maintenance';
import { updateStatus } from '../../src/instance/updateOutcome';
import * as hooks from '../../src/webui/routes/hooks';
import { resetHolder } from './dump-fake';
import { resetMigrate } from './migrate-fake';
import { fake } from './nm72-fake';
import { goingBackBench, Says } from './nm92-bot';

const bench = goingBackBench(h);
const { stored, commits, makeOrigin, onlineBot, app, runs, builtCommits, upsOfApp } = bench;

const SEC = 1000;
const MIN = 60 * SEC;
const STEP = 5 * SEC;
const SERVER = '1798300000123456';
const TOKEN = 'tok-b1-0123456789';
const BACKUPS = path.join(h.dir, 'backups', 'b1', 'fleet-postgres');
const FILE = /^pre-schema-10-to-12-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.dump$/;

const WAITS_FOR_BACKUP: Says = ['starting', 'it waits for the backup that is made before its database is changed to schema version 12'];
const CHANGES: Says = ['starting', 'it changes its database to schema version 12'];
const changed = (file: string): Says => ['online', `The database was changed from schema version 10 to 12 for this version. The backup made before it is ${file}`];
const READS_NEWER = 'The database holds schema version 12, which this version of the bot can read (its own is 10)';
const NO_ANSWER = 'the database does not answer';
const HELD = 'it crashed 3 times in 5 minutes. Last error: boom.';
const W2 = "no backup of the database could be made (pg_dump exited with code 1), so it was not changed. It holds schema version 10 and this version of the bot uses 12. When the Bot Manager can't make one: make a backup of the database, set the bot to Off, update it, set it to Running, then run smdb data change-schema --backup-made in its console";
const SILENT = 'it did not report that it is online within 10 minutes';

const short = (commit: string) => commit.slice(0, 7);
const wentWrong = (reason: string) => `The new version ${short(commits.to)} did not come online (${reason}). The version from before, ${short(commits.from)},`;
const wentBack = (reason: string) => `${wentWrong(reason)} was built again and is online.`;

/** Real time for the disk, the sockets and git; a turn of the event loop is enough for most of it. */
const realPause = (turn: number) => new Promise<void>(resolve => { if (turn < 40) setImmediate(resolve); else h.realTimeout(resolve, 1); });

// ─── The clock ───

/** Where the clock of the next test starts: an hour after the last one ended, so that what the manager remembers of a test is over. */
let clock = Date.now();

/** Waits for work that takes no time of the test: the clock moves by milliseconds, for the fakes' own timers. */
async function pumpUntil(what: string, reached: () => boolean): Promise<void> {
  for (let i = 0; !reached(); i++) {
    if (i > 8000) throw new Error(`The rig waited in vain for: ${what}`);
    await vi.advanceTimersByTimeAsync(1);
    await realPause(i);
  }
}
async function pumped<T>(work: Promise<T>): Promise<T> {
  let over = false;
  const done = work.finally(() => { over = true; });
  done.catch(() => {});
  await pumpUntil('an answer', () => over);
  return done;
}

const busy = () => containerManager.isBotBusy('b1') !== null;
const phase = () => updateStatus('b1').running?.phase ?? null;
const logged = () => containerManager.getBotLogCollector('b1').getLogs().map(e => e.message);
/** Whether the Update builds or starts something, which takes real time and none of the test's. */
const works = () => busy() && phase() !== 'checking' && !(phase() === 'going-back' && logged().some(l => l.startsWith('[Update] The version from before was started')));

/** Lets this much time pass, with the bot's turn every 5 s. */
async function passes(ms: number): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    await vi.advanceTimersByTimeAsync(Math.min(STEP, end - Date.now()));
    for (let i = 0; i < 5; i++) await realPause(i);
    await pumpUntil('the files of a dump that ended', () => !dumpBeingWritten());
    stampDumps();
    await botTurn();
    await pumpUntil('the end of a build or a start', () => !works());
  }
}

// ─── The database's dumps ───

interface Dump { startedAt: number; endedAt: number | null; end: () => void }
/** How long each pg_dump takes, in order, and docker's error when it fails; without an entry it ends at once. */
let plan: Array<{ takes: number; fails?: string }> = [];
let dumps: Dump[] = [];

h.pgDump = () => {
  const { takes, fails } = plan.shift() ?? { takes: 1 };
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const dump: Dump = {
    startedAt: Date.now(), endedAt: null,
    end: () => {
      if (dump.endedAt !== null) return;
      dump.endedAt = Date.now();
      child.stdout.end(fails ? '' : 'PGDMP');
      child.stderr.end(fails ? `${fails}\n` : '');
      setImmediate(() => child.emit('close', fails ? 1 : 0));
    },
  };
  child.kill = () => { dump.end(); return true; };
  dumps.push(dump);
  setTimeout(dump.end, takes);
  return child;
};

/** Whether the manager still syncs the files of a pg_dump that ended: the disk takes real time for it and none of the test's. */
const dumpBeingWritten = (): boolean => dumps.length > 0 && dumps.every(d => d.endedAt !== null) && fs.existsSync(BACKUPS) && fs.readdirSync(BACKUPS).some(f => f.endsWith('.tmp'));

const seen = new Set<string>();
/** The disk stamps files with the computer's clock; a new dump gets the time of the test. */
function stampDumps(): void {
  for (const file of fs.existsSync(BACKUPS) ? fs.readdirSync(BACKUPS) : []) {
    if (!file.endsWith('.dump') || seen.has(file)) continue;
    seen.add(file);
    fs.utimesSync(path.join(BACKUPS, file), new Date(), new Date());
  }
}

// ─── The bot ───

let server: http.Server;
let port = 0;
function call(name: string, body: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/bots/b1/${name}`, agent: false, headers: { 'x-bot-token': TOKEN, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } }, (res) => {
      let all = '';
      res.on('data', (c) => { all += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode || 0, body: JSON.parse(all) }); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(text);
  });
}

const askBody = (ask: string) => ({ from: 10, to: 12, database: `${SERVER}|16384`, ask });
/** `sinceBackup`: how long ago the first dump ended, null before; `file`: the dump the hook named. */
type Script = (now: { sinceStart: number; sinceBackup: number | null; file: string }) => Says;
/** `asksAgain`: a process that starts anew asks at once with a new id after a failed backup; one that goes on asks after an hour. */
interface Bot { asks: boolean; asksAgain: boolean; to: Script; from: Script; answers: any[]; file: string; said: { version: string; key: string; at: number } | null }
let bot: Bot;
/** Each request for a backup has an id of its own, over all tests of the file. */
let ask = 1000;
let startedAt = 0;
let backAt: number | null = null;

async function botTurn(): Promise<void> {
  if (app()?.state !== 'running') return;
  const version = runs() === commits.to ? 'to' : 'from';
  if (version === 'to' && bot.asks) {
    const { status, body } = await pumped(call('schema-backup', askBody(`ask-${ask}`)));
    bot.answers.push({ status, ...body });
    if (body.state === 'done') Object.assign(bot, { asks: false, file: body.file });
    if (body.state === 'failed') { ask++; bot.asks = bot.asksAgain; }
  }
  const ended = dumps[0]?.endedAt ?? null;
  const says = bot[version]({ sinceStart: Date.now() - startedAt, sinceBackup: ended === null ? null : Date.now() - ended, file: bot.file });
  if (!says) return;
  const key = JSON.stringify(says);
  if (bot.said?.version === version && bot.said.key === key && Date.now() - bot.said.at < MIN) return;
  bot.said = { version, key, at: Date.now() };
  expect(await pumped(call('status', { state: says[0], ...(says[1] ? { detail: says[1] } : {}) }))).toMatchObject({ status: 200 });
}

/** Presses Update on a bot that is online, and returns once the new version is started and waited for. */
async function pressUpdate(): Promise<{ from: number }> {
  const from = fake.calls.length;
  fake.onUp = () => { if (stored().lane?.step === 'back') backAt ??= Date.now(); };
  void containerManager.pullAndRebuild('b1').catch(() => {});
  await pumpUntil('the check of the new version', () => phase() === 'checking' || !busy());
  startedAt = Date.now();
  return { from };
}
/** Lets time pass until the Update ended, 45 minutes at most. */
async function untilEnded(): Promise<void> {
  for (const end = Date.now() + 45 * MIN; busy() && Date.now() < end;) await passes(STEP);
  await pumpUntil('the end of the Update', () => !busy());
}
const outcome = () => stored().lastUpdate;
const endedAfter = () => Date.parse(outcome().finishedAt) - startedAt;
const wentBackAfter = () => (backAt ?? NaN) - startedAt;
function expectBetween(ms: number, low: number, high: number): void {
  expect(ms / MIN).toBeGreaterThanOrEqual(low / MIN);
  expect(ms / MIN).toBeLessThanOrEqual(high / MIN);
}

beforeAll(async () => {
  makeOrigin();
  server = http.createServer(hooks.createHookApp({ clients: new Set() } as any));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as net.AddressInfo).port;
}, 60_000);
beforeEach(async () => {
  bench.reset();
  resetMigrate();
  resetHolder();
  maintenance.resetMaintenanceState();
  fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
  seen.clear();
  plan = [];
  dumps = [];
  h.sent = [];
  backAt = null;
  ask++;
  bot = { asks: false, asksAgain: false, to: () => null, from: () => ['online'], answers: [], file: 'no-file-was-named', said: null };
  botReport.forgetReport('b1');
  // The dump's own bound, 15 minutes in all, stands here for its two parts.
  Object.assign(fleetBackup.dumpTiming, { dumpTimeoutMs: 15 * MIN });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'], now: clock });
  await pumped(onlineBot(true));
  fake.extra = (cmd, args, stdin) => (cmd === 'docker' && args[0] === 'exec' && `${args.join(' ')} ${stdin}`.includes('pg_postmaster_start_time') ? { code: 0, out: `${SERVER}|16384\n`, err: '' } : undefined);
}, 60_000);
afterEach(async () => {
  Object.assign(bot, { asks: false, to: () => ['online'], from: () => ['online'] });
  plan = [];
  for (const dump of dumps) dump.end();
  for (let i = 0; i < 400 && busy(); i++) await passes(STEP);
  await passes(STEP);
  clock = Date.now() + 60 * MIN;
  vi.useRealTimers();
  vi.restoreAllMocks();
}, 60_000);
afterAll(async () => {
  await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); });
  fs.rmSync(h.dir, { recursive: true, force: true });
});

/** The new version waits for its backup, then says what `after` gives for the time since the backup's end. */
const afterBackup = (after: (sinceBackup: number, file: string) => Says): Script => ({ sinceBackup, file }) => (sinceBackup === null ? WAITS_FOR_BACKUP : after(sinceBackup, file));

describe('NM185 M3 an Update waits for the backup of the new version', () => {
  it.each([
    ['2 minutes', 2 * MIN],
    ['9 and a half minutes', 9.5 * MIN],
  ])('the backup takes 12 minutes and the bot is online %s after its end: updated, with the sentence about the change and the file', async (_name, later) => {
    plan = [{ takes: 12 * MIN }];
    Object.assign(bot, { asks: true, to: afterBackup((since, file) => (since < later ? CHANGES : changed(file))) });
    const { from } = await pressUpdate();
    await untilEnded();

    expect(outcome()).toMatchObject({ result: 'updated', from: commits.from, to: commits.to });
    expect(bot.file).toMatch(FILE);
    expect(outcome().text.replace(/ on \d{4}-\d\d-\d\d \d\d:\d\d UTC\./, ' on <time>.')).toBe(`Updated to ${short(commits.to)} on <time>. The database was changed from schema version 10 to 12 for this version. The backup made before it is ${bot.file}.`);
    expectBetween(endedAfter(), 12 * MIN + later, 12 * MIN + later + 25 * SEC);
    expect(bot.answers[0]).toEqual({ status: 200, success: true, state: 'running' });
    expect(bot.answers.at(-1)).toEqual({ status: 200, success: true, state: 'done', file: bot.file, endedAgoMs: expect.any(Number) });
    expect(dumps).toHaveLength(1);
    expect(fs.readFileSync(path.join(BACKUPS, bot.file), 'utf-8')).toBe('PGDMP');
    expect(builtCommits(from)).toEqual([commits.to]);
    expect(runs()).toBe(commits.to);
    expect(stored().lane).toBeUndefined();
    expect(h.sent).toEqual([]);
  }, 120_000);

  it('the bot says waiting while the backup runs, and is online 2 minutes after its end: updated', async () => {
    plan = [{ takes: 12 * MIN }];
    Object.assign(bot, { asks: true, to: ({ sinceBackup, file }) => (sinceBackup === null ? ['waiting', NO_ANSWER] : sinceBackup < 2 * MIN ? CHANGES : changed(file)) } satisfies Partial<Bot>);
    const { from } = await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'updated', to: commits.to });
    expectBetween(endedAfter(), 14 * MIN, 14 * MIN + 25 * SEC);
    expect(builtCommits(from)).toEqual([commits.to]);
  }, 120_000);

  it('the 60 s of a waiting report count from the end of the backup: one that stands for 45 s after it does not send the bot back', async () => {
    plan = [{ takes: 3 * MIN }];
    Object.assign(bot, { asks: true, to: afterBackup((since, file) => (since < 45 * SEC ? ['waiting', NO_ANSWER] : changed(file))) });
    const { from } = await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'updated', to: commits.to });
    expect(builtCommits(from)).toEqual([commits.to]);
  }, 120_000);
});

describe('NM185 an hourly dump holds the slot when the new version asks', () => {
  const HOURLY = 12 * MIN;
  const afterSchemaDump = (after: (sinceBackup: number, file: string) => Says): Script => ({ file }) => {
    const ended = dumps[1]?.endedAt ?? null;
    return ended === null ? WAITS_FOR_BACKUP : after(Date.now() - ended, file);
  };

  it.each([
    ['starting', WAITS_FOR_BACKUP],
    ['waiting', ['waiting', NO_ANSWER] as Says],
  ])('it takes 12 minutes, the schema dump 3 more, the bot says %s and is online 2 minutes later: updated', async (_name, meanwhile) => {
    plan = [{ takes: HOURLY }, { takes: 3 * MIN }];
    const later = afterSchemaDump((since, file) => (since < 2 * MIN ? CHANGES : changed(file)));
    Object.assign(bot, { asks: true, to: ((now) => (dumps[1] ? later(now) : meanwhile)) as Script });
    const hourly = fleetBackup.backupNow('b1');
    const { from } = await pressUpdate();
    await untilEnded();
    expect(await pumped(hourly)).toMatchObject({ success: true });
    expect(outcome()).toMatchObject({ result: 'updated', to: commits.to });
    expect(bot.file).toMatch(FILE);
    expect(dumps).toHaveLength(2);
    expectBetween(endedAfter(), 16 * MIN, 17 * MIN + 30 * SEC);
    expect(builtCommits(from)).toEqual([commits.to]);
  }, 180_000);

  it('the bot stops asking while the hourly dump still runs: it goes back after its 10 minutes', async () => {
    plan = [{ takes: 14 * MIN }];
    Object.assign(bot, { asks: true, to: (({ sinceStart }) => { if (sinceStart > 5 * MIN) bot.asks = false; return WAITS_FOR_BACKUP; }) as Script });
    const hourly = fleetBackup.backupNow('b1');
    await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'went-back', text: wentBack(SILENT) });
    expectBetween(wentBackAfter(), 10 * MIN, 10 * MIN + 20 * SEC);
    await passes(5 * MIN);
    expect(await pumped(hourly)).toMatchObject({ success: true });
  }, 180_000);
});

describe('NM185 M4 an Update with a backup ends', () => {
  it('the clock is set back by an hour after the backup: it goes back within 10 minutes of the first 10', async () => {
    plan = [{ takes: 3 * MIN }];
    Object.assign(bot, { asks: true, to: afterBackup(() => CHANGES) });
    await pressUpdate();
    const steady = performance.now();
    let took = NaN;
    await passes(5 * MIN);
    vi.setSystemTime(Date.now() - 60 * MIN);
    try {
      for (let i = 0; i < 700 && backAt === null; i++) await passes(STEP);
      took = performance.now() - steady;
    } finally {
      vi.setSystemTime(Date.now() + 60 * MIN);
    }
    expectBetween(took, 19 * MIN, 20 * MIN + 30 * SEC);
    await untilEnded();
    expect(outcome()).toMatchObject({ to: commits.to, text: expect.stringContaining(wentWrong(SILENT)) });
  }, 180_000);

  it('the bot says waiting from the end of a backup of 12 minutes on: it goes back within 90 s of that end, with what the bot said', async () => {
    plan = [{ takes: 12 * MIN }];
    Object.assign(bot, { asks: true, to: afterBackup(() => ['waiting', NO_ANSWER]) });
    const { from } = await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'went-back', from: commits.from, to: commits.to, text: wentBack(NO_ANSWER) });
    expectBetween(wentBackAfter(), 13 * MIN, 12 * MIN + 90 * SEC + STEP);
    expect(builtCommits(from)).toEqual([commits.to, commits.from]);
    expect(runs()).toBe(commits.from);
  }, 120_000);

  it.each([
    ['3 minutes into the backup, inside the first 10 minutes', 3 * MIN, 3 * MIN + 30 * SEC],
    ['11 minutes into the backup, past the first 10 minutes', 11 * MIN, 13 * MIN + 30 * SEC],
    ['a minute after its end', 13 * MIN, 13 * MIN + 30 * SEC],
  ])('the bot says held %s: it goes back, with what the bot said', async (_name, at, latest) => {
    plan = [{ takes: 12 * MIN }];
    Object.assign(bot, { asks: true, to: ({ sinceStart, sinceBackup }) => (sinceStart >= at ? ['held', HELD] : sinceBackup === null ? WAITS_FOR_BACKUP : CHANGES) } satisfies Partial<Bot>);
    const { from } = await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'went-back', text: wentBack('it crashed 3 times in 5 minutes. Last error: boom') });
    expectBetween(wentBackAfter(), at, latest);
    expect(builtCommits(from)).toEqual([commits.to, commits.from]);
    expect(runs()).toBe(commits.from);
  }, 120_000);

  it('a first backup fails after 12 minutes and a second one of 14 minutes follows: the clock counts from the end of the first alone, for both versions', async () => {
    plan = [{ takes: 12 * MIN, fails: 'pg_dump: error: could not write' }, { takes: 14 * MIN }];
    Object.assign(bot, { asks: true, asksAgain: true, to: () => WAITS_FOR_BACKUP, from: () => null });
    const { from } = await pressUpdate();
    await untilEnded();
    expectBetween(wentBackAfter(), 22 * MIN, 22 * MIN + 40 * SEC);
    expectBetween(endedAfter(), 32 * MIN, 33 * MIN);
    expect(outcome()).toMatchObject({ result: 'not-online', text: `${wentWrong(SILENT)} was built again and started, but it has not reported that it is online, so this can't be confirmed.` });
    expect(dumps).toHaveLength(2);
    expect(dumps[1].startedAt).toBeLessThan(backAt!);
    expect(dumps[1].endedAt).toBeGreaterThan(backAt!);
    expect(builtCommits(from)).toEqual([commits.to, commits.from]);
  }, 180_000);

  it.each([
    ['still runs at 10 minutes', 14 * MIN],
    ['ends before them', 4 * MIN],
  ])('a first backup fails after a minute and a second one %s: the clock counts from the end of the first', async (_name, second) => {
    plan = [{ takes: MIN, fails: 'pg_dump: error: could not write' }, { takes: second }];
    Object.assign(bot, { asks: true, asksAgain: true, to: () => WAITS_FOR_BACKUP });
    await pressUpdate();
    await untilEnded();
    expectBetween(wentBackAfter(), 11 * MIN, 11 * MIN + 30 * SEC);
    expect(outcome()).toMatchObject({ result: 'went-back', text: wentBack(SILENT) });
    expect(dumps).toHaveLength(2);
  }, 180_000);
});

describe('NM185 M5 the version from before comes back on a database that was changed', () => {
  it.each([
    ['after a backup of 12 minutes', true],
    ['when no backup was needed', false],
  ])('%s: the text says why it went back and which schema version the database holds, and the owner is told the same', async (_name, backup) => {
    if (backup) plan = [{ takes: 12 * MIN }];
    Object.assign(bot, {
      asks: backup,
      to: backup ? afterBackup((since) => (since < 30 * SEC ? CHANGES : ['held', HELD])) : () => ['held', HELD],
      from: () => ['online', READS_NEWER],
    } satisfies Partial<Bot>);
    await pressUpdate();
    await untilEnded();
    const text = `The new version ${short(commits.to)} did not come online (it crashed 3 times in 5 minutes. Last error: boom). The version from before, ${short(commits.from)}, was built again and is online. The database holds schema version 12, which this version of the bot can read (its own is 10).`;
    expect(outcome()).toMatchObject({ result: 'went-back', from: commits.from, to: commits.to, text });
    await pumpUntil("the owner's message", () => h.sent.length > 0);
    const { finishedAt } = outcome();
    expect(h.sent).toEqual([{ key: `b1:update:went-back:${commits.to}`, text: `An update of B1 ended on ${finishedAt.slice(0, 10)} ${finishedAt.slice(11, 16)} UTC, and the bot went back to the version from before. ${text}` }]);
  }, 120_000);
});

describe('NM185 M7 the way by hand', () => {
  /** An order of the State screen, through the entry its route uses. */
  async function choose(state: 'off' | 'running'): Promise<maintenance.OrderResult> {
    let result: maintenance.OrderResult | null = null;
    expect(await pumped(maintenance.orderMaintenance('b1', state, '', (r) => { result = r; }))).toEqual({ accepted: true });
    await pumpUntil(`the end of the order ${state}`, () => result !== null && !busy());
    return result!;
  }

  it('Off, Update, Running, with a bot that stays waiting after a backup that failed: nothing is built or started again', async () => {
    expect(await choose('off')).toMatchObject({ settled: true });
    expect(app()).toBeUndefined();
    const from = fake.calls.length;
    expect(await pumped(containerManager.pullAndRebuild('b1'))).toMatchObject({ success: true });
    const text = `Built ${short(commits.to)}. The bot is stopped, as it was before. The bot is Off; choose Running on its State screen to start the new version.`;
    const ended = outcome();
    expect(ended).toMatchObject({ result: 'updated', to: commits.to, text });

    plan = [{ takes: 5 * MIN, fails: 'pg_dump: error: could not write' }];
    Object.assign(bot, { asks: true, to: () => ['waiting', W2] });
    expect(await choose('running')).toMatchObject({ settled: true });
    startedAt = Date.now();
    const container = app();
    expect(runs()).toBe(commits.to);
    await passes(30 * MIN);
    expect(botReport.current('b1')).toMatchObject({ state: 'waiting', detail: W2 });
    expect(builtCommits(from)).toEqual([commits.to]);
    expect(upsOfApp(from)).toHaveLength(1);
    expect(app()).toBe(container);
    expect(app().state).toBe('running');
    expect(busy()).toBe(false);
    expect(outcome()).toEqual(ended);
    expect(h.sent).toEqual([]);
  }, 120_000);
});

describe('NM185 what stays as it is', () => {
  it('no schema backup and no report: it goes back after 10 minutes', async () => {
    const { from } = await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'went-back', text: wentBack(SILENT) });
    expectBetween(wentBackAfter(), 10 * MIN, 10 * MIN + 20 * SEC);
    expect(builtCommits(from)).toEqual([commits.to, commits.from]);
  }, 120_000);

  it('no schema backup and a waiting report: it goes back 60 s after the start', async () => {
    bot.to = () => ['waiting', NO_ANSWER];
    await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'went-back', text: wentBack(NO_ANSWER) });
    expectBetween(wentBackAfter(), 60 * SEC, 80 * SEC);
  }, 120_000);

  it('a backup of 12 minutes that a person asked for on the Database screen does not move the 10 minutes', async () => {
    plan = [{ takes: 12 * MIN }];
    bot.to = () => ['starting'];
    await pressUpdate();
    const backup = fleetBackup.backupNow('b1');
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'went-back', text: wentBack(SILENT) });
    expectBetween(wentBackAfter(), 10 * MIN, 10 * MIN + 20 * SEC);
    expect(dumps[0].endedAt).toBeNull();
    await passes(3 * MIN);
    expect(await pumped(backup)).toMatchObject({ success: true });
  }, 120_000);

  it('a schema backup that ended before the new version was started does not move the 10 minutes', async () => {
    plan = [{ takes: MIN }];
    bot.asks = true;
    await pumped(call('schema-backup', askBody('before-the-press')));
    await passes(2 * MIN);
    bot.to = () => CHANGES;
    await pressUpdate();
    await untilEnded();
    expect(outcome()).toMatchObject({ result: 'went-back', text: wentBack(SILENT) });
    expectBetween(wentBackAfter(), 10 * MIN, 10 * MIN + 20 * SEC);
  }, 120_000);

  it('a bot that was not online at the press: updated at once, and nothing is put back when it is held after its backup', async () => {
    botReport.recordReport('b1', 'waiting', NO_ANSWER);
    plan = [{ takes: 12 * MIN }];
    Object.assign(bot, { asks: true, to: afterBackup(() => ['held', HELD]) });
    const { from } = await pressUpdate();
    expect(outcome()).toMatchObject({ result: 'updated', from: commits.from, to: commits.to, text: expect.stringMatching(new RegExp(`^Updated to ${short(commits.to)} on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\.$`)) });
    const ended = outcome();
    const container = app();
    await passes(30 * MIN);
    expect(builtCommits(from)).toEqual([commits.to]);
    expect(app()).toBe(container);
    expect(runs()).toBe(commits.to);
    expect(busy()).toBe(false);
    expect(outcome()).toEqual(ended);
  }, 120_000);
});
