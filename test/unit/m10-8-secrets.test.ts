import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// M10-8B: no secret the manager knows of reaches a work's outcome, its log file, the live log or its stream.
const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'm10-8-secrets-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir, repo: nodePath.join(dir, 'repo'), head: 'a'.repeat(40), mode: 'docker' as 'docker' | 'casaos', fetchError: null as string | null,
    copyError: null as string | null, sourceUrl: '', pgDump: null as null | (() => any),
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
    return { hasUpdates: false, behindBy: 0, ...(h.copyError ? { copyError: h.copyError } : {}) };
  };
  return {
    ...real,
    getSource: (id: string) => ({ id, url: h.sourceUrl, branch: 'main', lastCommitHash: h.head, lastChecked: 1 }),
    getSourceRepoPath: () => h.repo, readSourceHead: async () => h.head, fetchSourceHeld, fetchSource: (id: string) => real.withSourceLock(id, fetchSourceHeld),
    sourceHoldsCommit: async () => true,
  };
});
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
import * as path from 'path';
import { PassThrough } from 'stream';
import { logCollectors } from '../../src/build/logCollector';
import * as containerManager from '../../src/docker/containerManager';
import * as dockerClient from '../../src/docker/dockerClient';
import * as envManager from '../../src/env/manager';
import * as botReport from '../../src/instance/botReport';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as sourceManager from '../../src/source/sourceManager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { resetHolder } from './dump-fake';
import { FLEET_DB, resetMigrate } from './migrate-fake';
import { answer, fake } from './nm72-fake';
import { buildBench } from './nm86-bot';

const { stored, reset, writeBot, runningBot, online, repoFile } = buildBench(h);

// ─── The secrets ───

const TOKEN = 'MTk4Nz.Qv7Lw2.XrT9pZbK4mN8';
const TOKEN_AFTER = 'NTk1Mz.Hb3Jd8.WqF6yRcV2nP5';
const CACHE_PW = 'Rd/Pw8+Vq5Zt';
const KEY_LINES = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', 'BKcwggSjAgEAAoIBAQDTz5Hf8LmW3xYr'];
const KEY = ['-----BEGIN PRIVATE KEY-----', ...KEY_LINES, '-----END PRIVATE KEY-----'].join('\n');
const SOURCE_USER = 'gitUser7Hx';
const SOURCE_PW = 'GhpSrc4Wm9Kd';
const BUILD_ARG = 'npm_Ba7Yc3Xn6Rj2';
const PLATFORM_PW = 'PlatPw6Jq8Lz';
const ONE_OFF = 'oneOffUser5Tk';
const DB_PW = 'Db7Pw2Gx9Ns4';
const LONG = 'QZ7xKV2pLM9wRT4yHN6cBD3fGJ8sWE5vUA1mXO0q';
const TWO_LINES = 'Kp9Wz3\nVt5Rm8';

const SECRETS: Record<string, string[]> = {
  'the bot token': [TOKEN],
  'the update token': ['tok-b1-0123456789'],
  'the password inside a stored URL': [CACHE_PW, encodeURIComponent(CACHE_PW)],
  'a line of the key': KEY_LINES,
  "the source's user": [SOURCE_USER],
  "the source's password": [SOURCE_PW],
  'the build arg': [BUILD_ARG],
  "the platform's password": [PLATFORM_PW],
  'the user of an unknown URL': [ONE_OFF],
  "the database's password": [DB_PW],
};
const found = (text: string): string[] => Object.entries(SECRETS).filter(([, forms]) => forms.some(f => text.includes(f))).map(([name]) => name);
/** Of each of these secrets the first run of four characters that the text holds. */
const parts = (text: string, ...secrets: string[]): string[] => secrets.flatMap(s => Array.from({ length: s.length - 3 }, (_, i) => s.slice(i, i + 4)).filter(p => text.includes(p)).slice(0, 1));

// ─── What the manager keeps and shows ───

const logDir = path.join(h.dir, 'work-logs');
/** Every byte under work-logs, as text. */
function logBytes(dir = logDir): string {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { withFileTypes: true }).map(e => (e.isDirectory() ? logBytes(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name), 'utf-8'))).join('\n');
}
const registryText = () => fs.readFileSync(path.join(h.dir, 'instances.json'), 'utf-8');
/** The outcome that b1's last work left. */
function lastWork(kind: string, outcome: string): any {
  const work = stored().lastWork;
  expect(work, `the ${kind} left no outcome`).toMatchObject({ kind, outcome, log: true });
  return work;
}
const logFile = (work: any, bot = 'b1'): any => JSON.parse(fs.readFileSync(path.join(logDir, bot, `${work.id}.json`), 'utf-8'));
const messages = (lines: any[]): string[] => lines.map(l => l.message);

const router = createBotRoutes({ clients: new Set() } as any);
function openStream(id = 'b1'): any[] {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/build-logs' && l.route.methods.get);
  const frames: any[] = [];
  const res: any = {
    writable: true, writeHead: () => res, status: () => res, json: () => res, end: () => {},
    write: (chunk: string) => { if (chunk.startsWith('data: ')) frames.push(JSON.parse(chunk.slice(6))); return true; },
  };
  layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, query: {}, on: () => {} }, res);
  return frames;
}
/** The stream opened while the work runs, the one opened after it, and the entries in memory. */
interface Shown { live: any[]; late: any[]; memory: any[] }
async function shownBy<T>(run: () => Promise<T>): Promise<Shown & { result: T }> {
  const running = run();
  const live = openStream();
  const result = await running;
  return { live, late: openStream(), memory: containerManager.getBotLogCollector('b1').getLogs(), result };
}
function expectShownClean(shown: Shown, leak: (text: string) => string[] = found): void {
  expect({ live: leak(JSON.stringify(shown.live)), late: leak(JSON.stringify(shown.late)), memory: leak(JSON.stringify(shown.memory)) }).toEqual({ live: [], late: [], memory: [] });
}

// ─── Docker ───

/** The next docker build prints these lines, then does what the fake does, or `fails`. */
function buildPrints(lines: string[] | (() => string[]), fails = false): void {
  fake.extra = (cmd, args) => {
    if (cmd !== 'docker' || args[0] !== 'build') return undefined;
    fake.extra = null;
    const out = (typeof lines === 'function' ? lines() : lines).map(l => `${l}\n`).join('');
    if (fails) return { code: 1, out: '', err: out };
    answer(args);
    return { code: 0, out, err: '' };
  };
}
const composeFails = (sub: string, err: string) => {
  fake.extra = (cmd, args) => (cmd === 'docker' && args[0] === 'compose' && args.includes(sub) ? { code: 1, out: '', err } : undefined);
};

let dumping = 0;
/** The next pg_dump ends once `gate` has resolved, with docker's error when it fails. */
function dumpEnds(opts: { fails?: string; gate?: Promise<void> } = {}): void {
  h.pgDump = () => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    dumping++;
    void (opts.gate ?? Promise.resolve()).then(() => {
      child.stdout.end(opts.fails ? '' : 'PGDMP');
      child.stderr.end(opts.fails ? `${opts.fails}\n` : '');
      setImmediate(() => child.emit('close', opts.fails ? 1 : 0));
    });
    return child;
  };
}

/** b1 with its token, a cache whose URL has a password, a key of several lines and two more secrets. */
function writeSecretBot(database = false): void {
  writeBot(database, database ? { fleetDb: { ...FLEET_DB, password: DB_PW } } : {});
  envManager.setEnvVars('b1', {
    DISCORD_TOKEN: TOKEN, CACHE_URL: `redis://cache:${encodeURIComponent(CACHE_PW)}@cache.example:6379/0`, SIGNING_SECRET: KEY, LONG_SECRET: LONG, WEBHOOK_SECRET: TWO_LINES,
    ...(database ? { DATA_BACKEND_URL: `postgresql://${FLEET_DB.user}:${DB_PW}@${FLEET_DB.containerName}:5432/${FLEET_DB.db}` } : {}),
  });
}

beforeEach(() => {
  reset();
  resetMigrate();
  resetHolder();
  dumpEnds();
  dumping = 0;
  Object.assign(h, { copyError: null, sourceUrl: `https://${SOURCE_USER}:${SOURCE_PW}@github.com/x/fully-modular-discord-bot` });
  for (const name of ['active-ops.json', 'work-logs', 'backups']) fs.rmSync(path.join(h.dir, name), { recursive: true, force: true });
  repoFile('docker-compose.yml', `services:\n  app:\n    build:\n      context: .\n      args:\n        NPM_TOKEN: ${BUILD_ARG}\n`);
  vi.stubEnv('APP_DEFAULT_PASSWORD', PLATFORM_PW);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  logCollectors.remove('b1');
  botReport.forgetReport('b1');
});
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('M10-8 27. what a docker build and git print', () => {
  /** What docker prints, and the line of the log it must become; null where only the absence of the secret is ruled. */
  const PRINTED: Array<[string, string | null]> = [
    ['#9 0.1 a line without a secret', '#9 0.1 a line without a secret'],
    [`#9 0.2 login with ${TOKEN} done`, '#9 0.2 login with *** done'],
    ['#9 0.3 the manager is told tok-b1-0123456789', '#9 0.3 the manager is told ***'],
    [`#9 0.4 connected to redis://cache:${encodeURIComponent(CACHE_PW)}@cache.example:6379/0`, null],
    [`#9 0.5 the cache takes ${CACHE_PW}`, '#9 0.5 the cache takes ***'],
    [`#9 0.6 ${KEY_LINES[0]}`, '#9 0.6 ***'],
    [`#9 0.7 ${KEY_LINES[1]}`, '#9 0.7 ***'],
    [`#9 0.8 {"key":${JSON.stringify(KEY)}}`, null],
    [`#9 0.9 _authToken=${BUILD_ARG}`, '#9 0.9 _authToken=***'],
    [`#9 1.0 the platform's password is ${PLATFORM_PW}`, "#9 1.0 the platform's password is ***"],
    [`#9 1.1 pulled https://${ONE_OFF}@registry.example/v2/`, '#9 1.1 pulled https://***@registry.example/v2/'],
    [`#9 [2/4] RUN login ${TOKEN}`, '#9 [2/4] RUN login ***'],
  ];
  const lineOf = (text: string) => `[Docker] ${text}`;
  const GIT = `fatal: unable to access 'https://${SOURCE_USER}:${SOURCE_PW}@github.com/x/fully-modular-discord-bot/': the server refused ${SOURCE_PW} for ${SOURCE_USER}`;

  async function build(): Promise<Shown> {
    writeSecretBot();
    h.fetchError = GIT;
    buildPrints(PRINTED.map(([text]) => text));
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result).toMatchObject({ success: true });
    for (const [, log] of Object.entries({ live: shown.live, late: shown.late, memory: shown.memory })) {
      expect(log.some((e: any) => e.message === lineOf(PRINTED[0][0]))).toBe(true);
      expect(log.some((e: any) => String(e.message).startsWith('[Fetch] Warning: could not fetch from origin ('))).toBe(true);
    }
    return shown;
  }

  it('the stream while it runs, the stream after it and the entries in memory hold none of the secrets', async () => {
    expectShownClean(await build());
  }, 40_000);

  it('each line stands in the live log with *** in the place of the secret', async () => {
    const { live, memory } = await build();
    const wanted = PRINTED.flatMap(([, line]) => (line === null ? [] : [lineOf(line)]));
    for (const log of [live, memory]) expect(messages(log).filter(m => wanted.includes(m))).toEqual(wanted);
  }, 40_000);

  it("the work's file and its outcome hold none of them, and the file has the same lines", async () => {
    await build();
    const work = lastWork('build', 'good');
    expect(work.text).toBe('B1 was built. Its next start uses the new build.');
    expect(found(logBytes())).toEqual([]);
    expect(found(registryText())).toEqual([]);
    const wanted = PRINTED.flatMap(([, line]) => (line === null ? [] : [lineOf(line)]));
    const file = logFile(work);
    expect(messages(file.lines).filter(m => wanted.includes(m))).toEqual(wanted);
    expect(messages(file.lines).find(m => m.startsWith('[Fetch] Warning: could not fetch from origin ('))).toMatch(/the server refused \*\*\* for \*\*\*\); building from local repo$/);
  }, 40_000);

  it.each([
    { name: 'a percent sign that begins no escape', typed: { user: 'who%Qx{71', password: 'Vb%Kd4{9Rt%FF' }, inUrl: { user: 'who%Qx%7B71', password: 'Vb%Kd4%7B9Rt%FF' } },
    { name: 'an escape beside a character that the URL encodes', typed: { user: 'who%Qx{7%31', password: 'Vb%Kd4{9%41' }, inUrl: { user: 'who%Qx%7B7%31', password: 'Vb%Kd4%7B9%41' } },
    { name: 'an encoded character before an escape that is no UTF-8', typed: { user: 'whoQx{%FF', password: 'Vb:Kd@4{%FF' }, inUrl: { user: 'whoQx%7B%FF', password: 'Vb%3AKd%404%7B%FF' } },
  ])("the source's login has $name: outside a URL it is hidden as typed and as the URL holds it", async ({ typed, inUrl }) => {
    writeSecretBot();
    h.sourceUrl = `https://${typed.user}:${typed.password}@github.com/x/fully-modular-discord-bot`;
    expect(new URL(h.sourceUrl)).toMatchObject({ username: inUrl.user, password: inUrl.password });
    const told = (a: { user: string; password: string }, b: { user: string; password: string }) => `refused ${a.password} for ${a.user}, then ${b.password} for ${b.user}`;
    h.fetchError = told(typed, inUrl);
    vi.spyOn(sourceManager, 'restoreCheckout').mockRejectedValue(new Error(told(typed, inUrl)));
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result.success).toBe(false);
    const leak = (text: string) => [...Object.values(typed), ...Object.values(inUrl)].filter(form => text.includes(form));
    const hidden = { user: '***', password: '***' };
    for (const log of [shown.live, shown.late, shown.memory]) expect(messages(log).filter(m => String(m).includes(told(hidden, hidden)))).toHaveLength(2);
    expectShownClean(shown, leak);
    const work = lastWork('build', 'bad');
    expect(work.text).toContain(told(hidden, hidden));
    expect(leak(work.text)).toEqual([]);
    expect(leak(logBytes())).toEqual([]);
  }, 40_000);
});

describe('M10-8 28. an error text with a secret', () => {
  const REFUSED = `the daemon refused ${TOKEN}`;
  const KINDS: Array<{ kind: string; arrange: () => void; run: () => Promise<{ success: boolean; error?: string }>; starts: string }> = [
    { kind: 'start', arrange: () => { fake.containers = {}; composeFails('up', REFUSED); }, run: () => containerManager.startBot('b1'), starts: 'B1 could not be started: ' },
    { kind: 'stop', arrange: () => composeFails('down', REFUSED), run: () => containerManager.stopBot('b1'), starts: 'B1 could not be stopped: ' },
    { kind: 'restart', arrange: () => composeFails('down', REFUSED), run: () => containerManager.restartBot('b1'), starts: 'B1 could not be restarted: ' },
    {
      kind: 'build', run: () => containerManager.buildBot('b1'), starts: 'B1 could not be built: ',
      arrange: () => { h.fetchError = 'Could not resolve host'; vi.spyOn(sourceManager, 'restoreCheckout').mockRejectedValue(new Error(REFUSED)); },
    },
    { kind: 'update', arrange: () => composeFails('up', REFUSED), run: () => containerManager.pullAndRebuild('b1'), starts: '' },
  ];

  it.each(KINDS)('a $kind that fails: neither in the registry, nor in the file, nor in the stream', async ({ kind, arrange, run, starts }) => {
    writeSecretBot();
    await runningBot(false);
    arrange();
    const shown = await shownBy(run);
    expect(shown.result.success).toBe(false);
    // The update's answer is cleaned today; the others give docker's or git's words to their caller as they came.
    if (kind !== 'update') expect(shown.result.error).toContain(TOKEN);
    const work = lastWork(kind, 'bad');
    expect(work.text.startsWith(starts), work.text).toBe(true);
    expect(work.text).toContain('the daemon refused ***');
    expect(found(registryText())).toEqual([]);
    expect(found(logBytes())).toEqual([]);
    expect(messages(logFile(work).lines).at(-1)).toBe(work.text);
    if (kind !== 'stop') expectShownClean(shown);
  }, 40_000);

  it('a backup that fails: neither in the registry nor in the file', async () => {
    writeSecretBot(true);
    await runningBot(true);
    dumpEnds({ fails: `pg_dump: error: the server refused ${DB_PW}` });
    expect(await fleetBackup.backupNow('b1')).toMatchObject({ success: false, error: expect.stringMatching(/^The backup failed: .*refused \*\*\*/) });
    const work = lastWork('backup', 'bad');
    expect(work.text).toMatch(/^The backup of B1 failed: .*the server refused \*\*\*/);
    expect(found(registryText())).toEqual([]);
    expect(found(logBytes())).toEqual([]);
    expect(messages(logFile(work).lines)).toEqual([work.text]);
  }, 40_000);

  it('a stored outcome whose text holds a secret is cleaned by the next save, also in a record with no other stored text', () => {
    writeSecretBot();
    const reg = JSON.parse(registryText());
    reg.instances.b1.lastWork = {
      id: 'w1', kind: 'start', by: 'person', outcome: 'bad', text: `B1 could not be started: ${REFUSED}`, startedAt: '2026-12-27T00:00:00.000Z', endedAt: '2026-12-27T00:00:01.000Z', seen: false, steps: [], log: false,
    };
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify(reg));
    containerManager.updateInstanceFleetBackupStart('b1', 'main', 1);
    expect(stored().fleetBackupStarts).toEqual({ main: 1 });
    expect(stored().lastWork.text).toBe('B1 could not be started: the daemon refused ***');
  });
});

describe('M10-8 29. a secret that is replaced while the update runs', () => {
  it('neither value is in the file, and the one from before is not in the live log', async () => {
    writeSecretBot();
    await runningBot(false);
    // The second one is no secret of the bot yet: only the cleaning at the end of the work can know it.
    h.copyError = `the copy was refused with ${TOKEN} and ${TOKEN_AFTER}`;
    buildPrints(() => {
      envManager.setEnvVars('b1', { DISCORD_TOKEN: TOKEN_AFTER });
      return [`#9 0.1 still uses ${TOKEN}`, `#9 0.2 now uses ${TOKEN_AFTER}`];
    });
    const shown = await shownBy(() => containerManager.pullAndRebuild('b1'));
    expect(shown.result).toMatchObject({ success: true });
    expect(envManager.getEnvVars('b1').DISCORD_TOKEN).toBe(TOKEN_AFTER);
    expect(messages(shown.memory).filter(m => /still uses|copy was refused/.test(m))).toEqual([expect.stringMatching(/^\[Fetch\] Warning: the copy was refused with \*\*\* and /), '[Docker] #9 0.1 still uses ***']);
    expectShownClean(shown, text => (text.includes(TOKEN) ? ['the token from before'] : []));

    await online();
    const work = lastWork('update', 'good');
    expect([TOKEN, TOKEN_AFTER].filter(t => logBytes().includes(t) || registryText().includes(t))).toEqual([]);
    expect(messages(logFile(work).lines).filter(m => /uses|copy was refused/.test(m))).toEqual([
      '[Fetch] Warning: the copy was refused with *** and ***', '[Docker] #9 0.1 still uses ***', '[Docker] #9 0.2 now uses ***',
    ]);
  }, 40_000);

  it('a value that stood from the build to the start alone, and one that came after the last step: neither is in the file', async () => {
    const TOKEN_LAST = 'NzI4Mz.Lk6Pw3.VbN9sQeX5tR7';
    writeSecretBot();
    await runningBot(false);
    buildPrints(() => {
      envManager.setEnvVars('b1', { DISCORD_TOKEN: TOKEN_AFTER });
      return ['#9 0.1 done'];
    });
    let replaced = false;
    fake.onUp = () => {
      if (replaced) return;
      replaced = true;
      envManager.setEnvVars('b1', { DISCORD_TOKEN: TOKEN_LAST });
      containerManager.getBotLogCollector('b1').addLog(`from ${TOKEN} over ${TOKEN_AFTER} to ${TOKEN_LAST}`);
    };
    try {
      expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: true });
    } finally {
      fake.onUp = null;
    }
    await online();
    expect(messages(logFile(lastWork('update', 'good')).lines)).toContain('from *** over *** to ***');
    expect([TOKEN, TOKEN_AFTER, TOKEN_LAST].filter(t => logBytes().includes(t))).toEqual([]);
  }, 40_000);
});

describe('M10-8 30. a secret at a cut and a secret with a line end', () => {
  /** `before` filled up to character 980, then the secret of 40 characters, then 100 more. */
  const across = (before: string, secret: string) => `${'x'.repeat(980 - before.length)}${secret}${'y'.repeat(100)}`;
  const cut = (text: string) => `${text.slice(0, 1000)}...`;

  it('it lies across character 1,000 of a line: the line is cleaned, then cut', async () => {
    writeSecretBot();
    const before = '[Docker] #9 1.0 ';
    buildPrints([`#9 1.0 ${across(before, LONG)}`]);
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result).toMatchObject({ success: true });
    expectShownClean(shown, text => parts(text, LONG));
    const work = lastWork('build', 'good');
    expect(parts(logBytes(), LONG)).toEqual([]);
    expect(messages(logFile(work).lines).find(m => m.startsWith(before))).toBe(cut(before + across(before, '***')));
  }, 40_000);

  it('it lies across character 1,000 of the text of an outcome: the text is cleaned, then cut', async () => {
    writeSecretBot();
    const before = 'B1 could not be built: the source could not be fetched, and its files here could not be put on the newest commit fetched before (';
    h.fetchError = 'Could not resolve host';
    vi.spyOn(sourceManager, 'restoreCheckout').mockRejectedValue(new Error(across(before, LONG)));
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result).toMatchObject({ success: false, error: expect.stringContaining(LONG) });
    const work = lastWork('build', 'bad');
    expect(work.text).toBe(cut(`${before}${across(before, '***')})`));
    expect(messages(logFile(work).lines).at(-1)).toBe(`${before}${across(before, '***')})`);
    expect(parts(registryText(), LONG)).toEqual([]);
    expect(parts(logBytes(), LONG)).toEqual([]);
    expectShownClean(shown, text => parts(text, LONG));
  }, 40_000);

  const PLAIN_RUN = `/bin/sh -c ${'x'.repeat(42)} `;
  it.each([
    { name: 'the user of an unknown URL', secret: `ghp_${LONG.slice(0, 36)}`, before: '/bin/sh -c git clone https://', after: '@github.com/me/private.git' },
    { name: "the source's password", secret: SOURCE_PW, before: PLAIN_RUN, after: '' },
    { name: 'a token replaced while docker builds', secret: TOKEN, before: PLAIN_RUN, after: '', then: TOKEN_AFTER },
    { name: 'the token that came while docker builds', secret: TOKEN_AFTER, before: PLAIN_RUN, after: '', then: TOKEN_AFTER },
    { name: "the platform's password", secret: PLATFORM_PW, before: PLAIN_RUN, after: '' },
  ])('it lies across character 60 of the command that a failed docker build quotes: $name', async ({ secret, before, after, then }) => {
    writeSecretBot();
    const command = (shown: string) => `${before}${shown}${after}`;
    expect(before.length).toBeLessThan(56);
    expect(command(secret).length).toBeGreaterThan(60);
    const failed = (shown: string) => `ERROR: failed to solve: process "${command(shown)}" did not complete successfully: exit code: 128`;
    buildPrints(() => {
      if (then) envManager.setEnvVars('b1', { DISCORD_TOKEN: then });
      return [`#9 [2/3] RUN ${command(secret)}`, failed(secret)];
    }, true);
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result.success).toBe(false);
    const work = lastWork('build', 'bad');
    expect(work.text).toContain(failed('***'));
    expect(parts(registryText(), secret)).toEqual([]);
    expect(parts(logBytes(), secret)).toEqual([]);
    // Docker's own lines entered the live log before the manager could know a value that came meanwhile.
    if (secret === then) shown.live = shown.live.filter(e => !String(e.message).startsWith('[Docker] '));
    expect(messages(shown.live).some(m => String(m).startsWith('[Error] Build failed: '))).toBe(true);
    expect(parts(JSON.stringify(shown.live), secret)).toEqual([]);
    if (secret !== then) expectShownClean(shown, text => parts(text, secret));
  }, 40_000);

  it("the platform's password lies where the last 400 characters of a failed build's output begin", async () => {
    writeSecretBot();
    buildPrints([`${'x'.repeat(100)}${PLATFORM_PW}${'y'.repeat(394)}`], true);
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result.success).toBe(false);
    expect(lastWork('build', 'bad').text).toContain(`: xxx***${'y'.repeat(394)}`);
    expect(parts(registryText(), PLATFORM_PW)).toEqual([]);
    expect(parts(logBytes(), PLATFORM_PW)).toEqual([]);
    expectShownClean(shown, text => parts(text, PLATFORM_PW));
  }, 40_000);

  it("the platform's password that no cut splits stays in the answer of a failed build, and only there", async () => {
    writeSecretBot();
    buildPrints([`ERROR: failed to solve: process "/bin/sh -c login ${PLATFORM_PW} ${'x'.repeat(60)}" did not complete successfully: exit code: 1`], true);
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result).toMatchObject({ success: false, error: expect.stringContaining(`login ${PLATFORM_PW} x`) });
    expect(lastWork('build', 'bad').text).toContain('login *** x');
    expect(parts(registryText(), PLATFORM_PW)).toEqual([]);
    expect(parts(logBytes(), PLATFORM_PW)).toEqual([]);
    expectShownClean(shown, text => parts(text, PLATFORM_PW));
  }, 40_000);

  it.each([
    {
      name: 'whose start fails', told: 'was built, but its start failed (',
      arrange: (error: string) => { vi.spyOn(dockerClient, 'verifyComposeProjectRunning').mockResolvedValue({ allRunning: false, problems: [error] }); },
    },
    { name: 'that cannot fetch the source', told: 'The update did not start: the source could not be fetched (', arrange: (error: string) => { h.fetchError = error; } },
  ])('it has a line end, in the error of an update $name: hidden also where the text has a blank for the line end', async ({ told, arrange }) => {
    writeSecretBot();
    await runningBot(false);
    arrange(`the hook\n${TWO_LINES}\nwas refused`);
    const shown = await shownBy(() => containerManager.pullAndRebuild('b1'));
    expect(shown.result.success).toBe(false);
    const lines = TWO_LINES.split('\n');
    const work = lastWork('update', 'bad');
    expect(work.text).toContain(told);
    expect(work.text).toContain('the hook *** was refused');
    expect(stored().lastUpdate.text).toBe(work.text);
    expect(parts(registryText(), ...lines)).toEqual([]);
    expect(parts(logBytes(), ...lines)).toEqual([]);
    expect(messages(shown.memory).filter(m => m.startsWith('[Error] ') && m.includes('the hook *** was refused'))).toHaveLength(1);
    expectShownClean(shown, text => parts(text, ...lines));
  }, 40_000);

  const STORED = [
    { form: 'CRLF line ends', value: 'Kp9Wz3\r\nVt5Rm8' },
    { form: 'an empty line between', value: 'Kp9Wz3\n\nVt5Rm8' },
    { form: 'a line end at its end', value: 'Kp9Wz3\nVt5Rm8\n' },
    { form: 'all three', value: 'Kp9Wz3\r\n\r\nVt5Rm8\r\n' },
  ];
  /** Docker's own lines hold one line of the secret each, which the limit of 16 characters leaves shown. */
  const notDockers = (lines: any[]) => lines.filter(l => !String(l.message).startsWith('[Docker] '));

  const LINES = TWO_LINES.split('\n');
  const startFails = (error: string) => { vi.spyOn(dockerClient, 'verifyComposeProjectRunning').mockResolvedValue({ allRunning: false, problems: [error] }); };
  /** No line of the secret is in the registry, the file or the live log, and the [Error] line has `shownAs`. */
  function expectLinesHidden(shown: Shown, work: any, shownAs: string): void {
    expect(work.text).toContain(shownAs);
    expect(parts(registryText(), ...LINES)).toEqual([]);
    const file = logFile(work).lines;
    expect(file.at(-1).message).toBe(work.text);
    expect(parts(JSON.stringify(notDockers(file)), ...LINES)).toEqual([]);
    const live = notDockers(shown.live);
    expect(live.some(l => String(l.message).startsWith('[Error] ') && l.message.includes(shownAs))).toBe(true);
    expectShownClean({ live, late: notDockers(shown.late), memory: notDockers(shown.memory) }, text => parts(text, ...LINES));
  }

  it.each(STORED.flatMap(s => [
    { ...s, kind: 'update', what: 'an update whose docker build fails', ownerTold: false, shownAs: 'the hook\n***', arrange: () => buildPrints(['the hook', ...s.value.split(/\r?\n/)], true), run: () => containerManager.pullAndRebuild('b1') },
    {
      ...s, kind: 'update', what: 'an update whose start fails', ownerTold: true, shownAs: 'the hook ***)', run: () => containerManager.pullAndRebuild('b1'),
      // The new container runs, so the owner is told.
      arrange: () => startFails(`the hook\n${s.value}`),
    },
    // Without a line end at its end the value stands in this error as it is stored.
    ...(!s.value.endsWith('\n') ? [] : [{
      ...s, kind: 'start', what: 'a start that fails', ownerTold: false, shownAs: 'the hook\n***', run: () => containerManager.startBot('b1'),
      arrange: () => { fake.containers = {}; startFails(`the hook\n${s.value}`); },
    }]),
  ]))('short lines stored with $form end the error of $what: hidden in the registry, the file and the live log', async ({ value, kind, arrange, run, shownAs, ownerTold }) => {
    writeSecretBot();
    envManager.setEnvVars('b1', { WEBHOOK_SECRET: value });
    expect(envManager.getEnvVars('b1').WEBHOOK_SECRET).toBe(value);
    await runningBot(false);
    arrange();
    const shown = await shownBy(run);
    expect(shown.result.success).toBe(false);
    const work = lastWork(kind, 'bad');
    if (kind === 'update') expect(stored().lastUpdate.text).toBe(work.text);
    if (ownerTold) expect(stored().ownerMessage.text).toContain(work.text);
    expectLinesHidden(shown, work, shownAs);
  }, 40_000);

  const ENDS_IN_PERIOD = [
    { form: 'CRLF line ends', value: 'Kp9Wz3\r\nVt5Rm8.' },
    { form: 'an empty line between', value: 'Kp9Wz3\n\nVt5Rm8.' },
    { form: 'CRLF line ends, also at its end', value: 'Kp9Wz3\r\nVt5Rm8.\r\n' },
    { form: 'one line', value: 'Kp9Wz3-Vt5Rm8.' },
  ];
  /** b1 runs with this secret, and the source has moved to the next commit. */
  async function runningWith(value: string): Promise<void> {
    writeSecretBot();
    envManager.setEnvVars('b1', { WEBHOOK_SECRET: value });
    await runningBot(false);
  }
  const cutAtBuild = () => {
    const reg = JSON.parse(registryText());
    reg.instances.b1.lane = { op: 'update', id: 'u1', wasRunning: true, startedAt: '2026-12-22T00:00:00.000Z', step: 'build' };
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify(reg));
  };
  /** The source can be neither fetched nor put back, and git's error ends in `error`. */
  const sourceFails = (error: string) => {
    h.fetchError = 'Could not resolve host';
    vi.spyOn(sourceManager, 'restoreCheckout').mockRejectedValue(new Error(error));
  };
  const reports = (state: 'online' | 'held', detail: string) => {
    botReport.recordReport('b1', 'online');
    vi.spyOn(botReport, 'waitForReport').mockResolvedValue({ state, detail, at: Date.now() });
  };

  it.each(ENDS_IN_PERIOD.flatMap(s => [
    { ...s, what: 'an update whose start fails', kind: 'update', shownAs: ': the hook ***). ', arrange: () => startFails(`the hook\n${s.value}`), run: () => containerManager.pullAndRebuild('b1') },
    // Git's error keeps its last line alone, so only a value of several lines loses a part there.
    ...(!s.value.includes('\n') ? [] : [{ ...s, what: 'an update that was cut', kind: 'update', shownAs: 'fetched before (***).', arrange: () => { cutAtBuild(); sourceFails(`the hook\n${s.value}`); }, run: () => containerManager.pullAndRebuild('b1', { resume: true }) },
    { ...s, what: 'a build that fails', kind: 'build', shownAs: 'fetched before (***)', arrange: () => sourceFails(`the hook\n${s.value}`), run: () => containerManager.buildBot('b1') }]),
    // The error of a restart loses only the line end or blank at its end.
    ...(!s.value.endsWith('\n') ? [] : [{ ...s, what: 'a restart that fails', kind: 'restart', shownAs: ': the hook\n***', arrange: () => startFails(`the hook\n${s.value}`), run: () => containerManager.restartBot('b1') }]),
  ]))('a secret that ends in a period ($form) ends the error of $what: hidden in the registry, the file and the live log', async ({ value, kind, arrange, run, shownAs, what }) => {
    await runningWith(value);
    arrange();
    const shown = await shownBy(run);
    expect(shown.result.success).toBe(false);
    const work = lastWork(kind, 'bad');
    if (kind === 'update') expect(stored().lastUpdate.text).toBe(work.text);
    if (what === 'an update whose start fails') expect(stored().ownerMessage.text).toContain(work.text);
    expectLinesHidden(shown, work, shownAs);
  }, 40_000);

  const LAST_BLANK = 'Kp9Wz3-Vt5Rm8 ';
  it.each([
    { kind: 'start', arrange: () => { fake.containers = {}; }, run: () => containerManager.startBot('b1') },
    { kind: 'restart', arrange: () => {}, run: () => containerManager.restartBot('b1') },
  ])('a secret stored with a blank at its end ends the error of a $kind: hidden in the registry, the file and the live log', async ({ kind, arrange, run }) => {
    await runningWith(LAST_BLANK);
    expect(envManager.getEnvVars('b1').WEBHOOK_SECRET).toBe(LAST_BLANK);
    arrange();
    startFails(`the hook ${LAST_BLANK}`);
    const shown = await shownBy(run);
    expect(shown.result.success).toBe(false);
    expectLinesHidden(shown, lastWork(kind, 'bad'), ': the hook ***');
  }, 40_000);

  it.each([
    { name: 'a period', error: 'the hook\r\nsaid no.', told: 'the hook said no' },
    { name: 'a line end', error: 'the hook said no\n', told: 'the hook said no' },
    { name: 'neither', error: 'the hook said no', told: 'the hook said no' },
  ])('an error without a secret that ends in $name gives the text of a failed start as it was', async ({ error, told }) => {
    await runningWith(TWO_LINES);
    startFails(error);
    expect(await containerManager.pullAndRebuild('b1')).toMatchObject({ success: false });
    expect(lastWork('update', 'bad').text).toBe(`The new version bbbbbbb was built, but its start failed (Containers did not reach running state: ${told}). The bot's container runs. Press A Apply on the bot's screen to try the start again; the bot goes offline while its container is replaced. If it fails again, push a fix, then press Update.`);
  }, 40_000);

  it('a report that the new version is held ends in the secret: hidden in the text, in the lane that goes back and in the error of the build that fails then', async () => {
    const value = ENDS_IN_PERIOD[0].value;
    await runningWith(value);
    reports('held', `it crashed: ${value}`);
    let back = '';
    vi.spyOn(sourceManager, 'resetSourceTo').mockImplementation(async () => {
      back = stored().lane.reason;
      throw new Error(`the hook\n${value}`);
    });
    const shown = await shownBy(() => containerManager.pullAndRebuild('b1'));
    expect(shown.result.success).toBe(false);
    expect(back).toBe('it crashed: ***');
    const work = lastWork('update', 'bad');
    expect(work.text).toContain('did not come online (it crashed: ***). ');
    expect(stored().ownerMessage.text).toContain(work.text);
    expectLinesHidden(shown, work, 'could not be built again (the source could not be set to that commit: ***)');
  }, 40_000);

  it('a report that the new version is held ends in the secret, and there is no other version to go back to: hidden', async () => {
    const value = ENDS_IN_PERIOD[0].value;
    await runningWith(value);
    h.head = 'a'.repeat(40);
    reports('held', `it crashed: ${value}`);
    const shown = await shownBy(() => containerManager.pullAndRebuild('b1'));
    expect(shown.result.success).toBe(false);
    const work = lastWork('update', 'bad');
    expect(stored().ownerMessage.text).toContain(work.text);
    expectLinesHidden(shown, work, 'was started but did not come online (it crashed: ***). ');
  }, 40_000);

  it('a report that the new version is online begins with a secret in small letters: hidden also where the text begins it with a capital', async () => {
    await runningWith('kp9Wz3-Vt5Rm8');
    reports('online', 'kp9Wz3-Vt5Rm8 is loaded');
    const shown = await shownBy(() => containerManager.pullAndRebuild('b1'));
    expect(shown.result.success).toBe(true);
    const work = lastWork('update', 'good');
    expect(work.text).toMatch(/ UTC\. \*\*\* is loaded\.$/);
    for (const text of [registryText(), logBytes(), JSON.stringify([shown.live, shown.late, shown.memory])]) expect(parts(text, 'p9Wz3-Vt5Rm8')).toEqual([]);
  }, 40_000);

  it('the last 500 characters of what pg_dump printed begin inside a secret: hidden in the outcome of the backup', async () => {
    writeSecretBot(true);
    await runningBot(true);
    dumpEnds({ fails: `the hook\n${TWO_LINES}\n${'x'.repeat(490)}` });
    expect(await fleetBackup.backupNow('b1')).toMatchObject({ success: false });
    const work = lastWork('backup', 'bad');
    expect(work.text).toContain(`***\n${'x'.repeat(490)}`);
    expect(parts(registryText(), ...LINES)).toEqual([]);
    expect(parts(logBytes(), ...LINES)).toEqual([]);
  }, 40_000);

  it.each([
    ['at its end', 'Kp9Wz3-Vt5Rm8 ', 'Container b1 failed: Kp9Wz3-Vt5Rm8'],
    ['at its start', ' Kp9Wz3-Vt5Rm8', 'Kp9Wz3-Vt5Rm8 was refused'],
  ])("a secret of one line stored with a blank at an end is hidden in a line that docker's handler trimmed first (%s)", async (_where, stored, printed) => {
    const { HiddenValues } = await import('../../src/instance/work');
    const { createLineHandler } = await import('../../src/docker/outputStream');
    const hidden = new HiddenValues();
    hidden.add([stored]);
    const lines: string[] = [];
    const handler = createLineHandler(line => lines.push(line));
    handler.data(Buffer.from(`${printed}\n`));
    handler.flush();
    expect(lines).toEqual([printed]);
    expect(lines.map(line => hidden.clean(line))).toEqual([printed.replace('Kp9Wz3-Vt5Rm8', '***')]);
  });

  it('it has a line end: whole in one entry, and as JSON writes it', async () => {
    writeSecretBot();
    h.fetchError = `the hook\n${TWO_LINES}\nwas refused`;
    buildPrints([`#9 1.1 {"hook":${JSON.stringify(TWO_LINES)}}`]);
    const shown = await shownBy(() => containerManager.buildBot('b1'));
    expect(shown.result).toMatchObject({ success: true });
    const lines = TWO_LINES.split('\n');
    expectShownClean(shown, text => parts(text, ...lines));
    const work = lastWork('build', 'good');
    expect(parts(logBytes(), ...lines)).toEqual([]);
    const file = messages(logFile(work).lines);
    const at = file.indexOf('[Fetch] Warning: could not fetch from origin (the hook');
    expect(file.slice(at, at + 3)).toEqual(['[Fetch] Warning: could not fetch from origin (the hook', '***', 'was refused); building from local repo']);
    expect(file).toContain('[Docker] #9 1.1 {"hook":"***"}');
  }, 40_000);
});

describe('M10-8 31. a backup whose bot was deleted meanwhile', () => {
  it('its error names the password of the database: neither in goneWork nor in the file', async () => {
    writeSecretBot(true);
    await runningBot(true);
    let end!: () => void;
    dumpEnds({ fails: `pg_dump: error: the server refused ${DB_PW}`, gate: new Promise<void>(resolve => { end = resolve; }) });
    const backup = fleetBackup.backupNow('b1');
    try {
      await vi.waitFor(() => expect(dumping).toBe(1), { timeout: 15_000, interval: 5 });
      expect(await containerManager.deleteBot('b1', true, false)).toBe(true);
      expect(containerManager.getBot('b1')).toBeNull();
    } finally {
      end();
    }
    expect(await backup).toMatchObject({ success: false });
    const { goneWork } = JSON.parse(registryText());
    expect(goneWork, 'the backup of a deleted bot left no outcome').toEqual([{ botId: 'b1', name: 'B1', work: expect.objectContaining({ kind: 'backup', outcome: 'bad', log: true }) }]);
    const { work } = goneWork[0];
    expect(work.text).toMatch(/^The backup of B1 failed: .*the server refused \*\*\*/);
    expect(found(registryText())).toEqual([]);
    expect(found(logBytes())).toEqual([]);
    expect(messages(logFile(work).lines)).toEqual([work.text]);
  }, 40_000);
});

describe('M10-8 32. a long log', () => {
  /** 2,500 entries, every fifth of three lines, put into the log while docker builds. */
  async function longBuild(): Promise<any> {
    writeSecretBot();
    fake.onBuild = () => {
      const log = containerManager.getBotLogCollector('b1');
      for (let i = 0; i < 2500; i++) log.addLog(i % 5 === 0 ? `entry ${i} a\nentry ${i} b\r\nentry ${i} c` : `entry ${i}`, i % 7 === 0 ? 'warning' : 'info');
    };
    expect(await containerManager.buildBot('b1')).toMatchObject({ success: true });
    return lastWork('build', 'good');
  }

  it('the file has the last 2,000 lines, counted as lines, each with the kind of its entry', async () => {
    const work = await longBuild();
    const all = containerManager.getBotLogCollector('b1').getLogs().flatMap(e => e.message.split(/\r?\n/).map(message => ({ message, type: e.type, timestamp: e.timestamp })));
    expect(all.length).toBeGreaterThan(2500);
    const { lines } = logFile(work);
    expect(lines).toHaveLength(2000);
    expect(lines).toEqual(all.slice(-2000));
    expect(messages(lines)).toContain('entry 2495 b');
  }, 40_000);

  it.skipIf(process.platform === 'win32')('the file has mode 600 and its folder mode 700 (Linux)', async () => {
    const work = await longBuild();
    expect(fs.statSync(path.join(logDir, 'b1', `${work.id}.json`)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(logDir, 'b1')).mode & 0o777).toBe(0o700);
  }, 40_000);
});
