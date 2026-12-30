import { randomUUID } from 'crypto';
import { LOG_BOOT_ID, LogCollector } from '../../src/build/logCollector';
import type { Client, CliResponse } from '../../src/cli/client';
import { TERMINAL_OPTIONS } from '../../src/manager/terminalOptions';
import type { LastWorkView } from '../../src/cli/tui/api';
import type { GoneWork, WorkOutcome, WorkStep } from '../../src/types';
import { type Frame, listBody, ok, refused } from './m1-fake';

export const OPTIONS_PATH = '/api/manager/terminal-options';
const SILENCE = 'connect ENOENT';

/** What a bot of this manager is made of; GET /api/bots sends the first five and `list`, with the fields of its running operation. */
export interface MadeUpBot {
  id: string; displayName: string; status: 'running' | 'stopped'; pendingApply: boolean; updateAvailable: boolean; env: Record<string, string>;
  /** It has no image, so its next start builds first. */
  needsBuild: boolean;
  /** It reports that it is online while it runs, so an update waits for that report. */
  reportsOnline: boolean;
  /** Further fields of the list. */
  list: Record<string, unknown>;
  /** The answers of its other routes: the rows of its settings beside those of `env`, its settings files, its backups, its containers. */
  vars: Array<Record<string, unknown>>;
  missing: string[];
  files: Array<Record<string, unknown>>;
  backups: Array<Record<string, unknown>>;
  containers: Array<{ name: string; state: string; status: string; service: string; app: boolean }>;
  /** Further fields of the answers about its settings and about its settings files. */
  envAnswer: Record<string, unknown>;
  filesAnswer: Record<string, unknown>;
}

/**
 * How an ordered failure looks: a refusal with its reason (HTTP 500 unless `status` says otherwise), a connection that
 * breaks, a call that is never answered, an answer that is no JSON, or an operation that is taken on and fails at a step.
 * With 'lost' the manager does what it is asked and its answer does not arrive. A stop and a backup have the one step of their name.
 * An update that fails at "online" goes back when it had a newer version to build; one that fails at "back" fails there too.
 */
export type Failure = { error: string; status?: number } | 'no answer' | 'lost' | 'hangs' | 'unreadable' | { error: string; atStep: string };

export interface Request { method: string; path: string; body: unknown }

interface Work { bot: MadeUpBot; op: string; opId: string; log: LogCollector; failure: { error: string; atStep: string } | null; run: Run; startedAt: string; timer?: NodeJS.Timeout }
/** An operation: it halts where the real one waits for something, and gives back the error it fails with. */
type Run = Generator<void, string | undefined>;

// Each makes the calls on the collector that its namesake in src/docker/containerManager.ts makes, in the same order.
const failsAt = (w: Work, step: string) => (w.failure?.atStep === step ? w.failure.error : undefined);

function* work(w: Work, step: string): Run {
  w.log.step(step);
  w.log.addLog(`${w.op}: ${step}`);
  yield;
  return failsAt(w, step);
}

/** buildGitInstance */
function* building(w: Work): Run {
  const error = (yield* work(w, 'fetch')) ?? (yield* work(w, 'build'));
  if (error === undefined) w.bot.needsBuild = false;
  return error;
}

/** startGitBot */
function* starting(w: Work): Run {
  if (w.bot.needsBuild) {
    const error = yield* building(w);
    if (error !== undefined) return error;
    w.log.closeStep('done', 'build');
    yield;
  }
  return yield* work(w, 'start');
}

/** startBot */
function* start(w: Work): Run {
  if (w.bot.status === 'running' && !w.bot.pendingApply) {
    yield;
    return 'Bot is already running';
  }
  w.log.steps(['start']);
  yield;
  return yield* starting(w);
}

/** restartBot */
function* restart(w: Work): Run {
  w.log.steps(['stop', 'start']);
  const error = yield* work(w, 'stop');
  if (error !== undefined) return error;
  w.log.closeStep(w.bot.status === 'running' ? 'done' : 'not-needed', 'stop');
  yield;
  return yield* starting(w);
}

/** buildBot */
function* build(w: Work): Run {
  w.log.steps(['fetch', 'build']);
  yield;
  return yield* building(w);
}

/** pullAndRebuild: runUpdate, startAndCheck and goBack */
function* update(w: Work): Run {
  const { status, reportsOnline, updateAvailable } = w.bot;
  w.log.steps(['fetch', 'build', ...(status === 'running' ? ['start'] : [])]);
  yield;
  const notBuilt = yield* building(w);
  if (notBuilt !== undefined) {
    w.log.closeStep('failed');
    yield;
    return notBuilt;
  }
  w.log.closeStep('done', 'build');
  yield;
  if (status !== 'running') return undefined;
  if (reportsOnline) w.log.steps(['online']);
  const notStarted = yield* starting(w);
  if (notStarted !== undefined || !reportsOnline) return notStarted;
  const notOnline = (yield* work(w, 'online')) ?? failsAt(w, 'back');
  if (notOnline === undefined || !updateAvailable) return notOnline;
  w.log.closeStep('failed');
  if ((yield* work(w, 'back')) === undefined) {
    w.log.closeStep('done');
    yield;
  }
  return notOnline;
}

const TITLES: Record<string, [good: string, bad: string]> = {
  start: ['was started.', 'could not be started'], restart: ['was restarted.', 'could not be restarted'], build: ['was built. Its next start uses the new build.', 'could not be built'],
};
const UPDATED = 'Updated to 9f8e7d6 on 2026-12-28 10:00 UTC.';
/** An update of a stopped bot. */
const BUILT = 'Built 9f8e7d6. The bot is stopped, as it was before. The new version starts with the next Start.';
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
/** One entry of a kept log: src/instance/work.ts. */
const kept = (message: string) => ({ message, type: 'info', timestamp: Date.UTC(2026, 11, 28, 10) });

interface Operation { run: (w: Work) => Run; done: string; failed: string }
const OPERATIONS: Record<string, Operation | undefined> = {
  start: { run: start, done: 'bot:started', failed: 'bot:start-failed' },
  restart: { run: restart, done: 'bot:restarted', failed: 'bot:restart-failed' },
  build: { run: build, done: 'bot:built', failed: 'bot:build-failed' },
  update: { run: update, done: 'bot:rebuilt', failed: 'bot:pull-failed' },
};

const newWork = (bot: MadeUpBot, op: string, opId: string, log: LogCollector, failure: Work['failure']): Work => {
  const w = { bot, op, opId, log, failure, startedAt: new Date().toISOString() } as Work;
  w.run = OPERATIONS[op]!.run(w);
  return w;
};

/** Throws when an operation does not come to the step at which it is ordered to fail. */
function checkFailure(bot: MadeUpBot, op: string, failure: { error: string; atStep: string }): void {
  const trial = newWork({ ...bot }, op, '', new LogCollector(bot.id), failure);
  trial.log.beginOp(op);
  while (!trial.run.next().done);
  trial.log.endOp('failed');
  const steps = trial.log.getSteps();
  if (!steps.some((s) => s.id === failure.atStep && s.state === 'failed')) throw new Error(`the ${op} of ${bot.displayName} has no step "${failure.atStep}": ${steps.map((s) => s.id).join(', ')}`);
}

const shown = ({ id, displayName, status, pendingApply, updateAvailable, list }: MadeUpBot) => ({ id, displayName, status, pendingApply, updateAvailable, ...list });

const row = (key: string, displayLabel: string, value: string, over: Record<string, unknown> = {}) =>
  ({ key, displayLabel, description: '', required: false, sensitive: false, value, isSet: value !== '', ...over });
const HOUR = 3_600_000;
/** The first backup of the made-up world: 2026-12-27 09:00 UTC. */
const NEWEST = Date.UTC(2026, 11, 27, 9);
const dump = (takenAt: number, kind: string) => ({ file: `${kind}-${new Date(takenAt).toISOString().replace(/[:.]/g, '-')}.dump`, size: 18 * 1048576, mtime: takenAt, kind, family: 'main', takenAt });
/** Ten of the newest day, the night of the day before and three of its hours, and one night each of the two days before. */
export const madeUpDumps = () => [
  ...Array.from({ length: 10 }, (_, i) => dump(NEWEST - i * HOUR, i === 5 ? 'daily' : 'hourly')),
  ...[10, 11, 12].map((h) => dump(NEWEST - h * HOUR, 'hourly')), dump(NEWEST - 29 * HOUR, 'daily'), dump(NEWEST - 53 * HOUR, 'daily'), dump(NEWEST - 77 * HOUR, 'daily'),
];
const family = (over: Record<string, unknown> = {}) => ({ family: 'main', enabled: true, hour: 4, paused: false, lastFile: dump(NEWEST, 'hourly').file, lastAt: NEWEST, lastError: null, test: null, alerts: {}, ...over });

export const madeUp = (id: string, displayName: string, over: Partial<MadeUpBot> = {}): MadeUpBot => ({
  id, displayName, status: 'running', pendingApply: false, updateAvailable: false, env: { LANGUAGE: 'English' }, needsBuild: false, reportsOnline: true,
  vars: [
    row('DISCORD_TOKEN', 'Discord Token', '', { required: true, sensitive: true, isSet: true }), row('GUILD_ID', 'Guild Id', '100000000000000001'), row('CLIENT_ID', 'Client Id', '200000000000000001'),
    row('DEVS', 'Devs', '300000000000000001,300000000000000002', { list: true }), row('DISCORD_CLIENT_SECRET', 'Discord Client Secret', '', { sensitive: true }),
    ...['Time zone', 'Command sign', 'Daily message at'].map((label, i) => row(label.toUpperCase().replace(/ /g, '_'), label, ['UTC', '/', '18:00'][i], { advanced: true })),
  ],
  missing: [],
  files: [{ path: '/app/config/welcome.json', body: 'one\ntwo\nthree\n', enabled: true, format: 'json', manifest: null, parsed: null }],
  backups: madeUpDumps(),
  containers: [{ name: `${id}-db-1`, state: 'running', status: 'Up 2 hours', service: 'db', app: false }, { name: `${id}-app-1`, state: 'running', status: 'Up 2 hours', service: 'app', app: true }],
  envAnswer: {},
  filesAnswer: {},
  ...over,
  list: {
    lastBuiltCommit: '1a2b3c4d5e6f', hasBeenStarted: true, publicUrl: `https://${id}-bot.example.com`, webUiReady: true, botSettings: true, fleetDb: {}, maintenance: null, cutOp: null, lane: null, behindBy: 0,
    migrate: null, keptOp: null, fenceStuck: null, maintenanceDrift: null, databaseUp: over.status !== 'stopped',
    databaseUsers: [], lastWork: null, failedWork: null, backupRunning: null, onlineWait: null, chain: null,
    fleetBackup: { enabled: true, hour: 4, scoped: true, restoreError: null, main: family(over.status === 'stopped' ? { paused: true } : {}), copy: null },
    devSite: { place: 'served', next: `https://${id}.dev.example.com`, returnAddress: `https://${id}.dev.example.com/auth/discord/callback`, missing: ['the Discord client secret'] },
    ...over.list,
  },
});

/** The bots of design C's made-up world. */
export const madeUpBots = (): MadeUpBot[] => [
  madeUp('community', 'Community Bot'), madeUp('test', 'Test Bot', { status: 'stopped' }), madeUp('music', 'Music Bot', { updateAvailable: true, list: { behindBy: 3, botSettings: false } }),
];

interface LogLine { log: string; timestamp: string }
const STREAM = /^\/api\/bots\/([^/]+)\/containers\/([^/]+)\/logs\/stream\?lines=(\d+)$/;

/** A manager that remembers what it is told. Its answers and its frames have the form of src/webui/routes. */
export class OneManager {
  options: Record<string, string> = Object.fromEntries(TERMINAL_OPTIONS.map((o) => [o.name, o.default]));
  bots: MadeUpBot[];
  /** Every call, in order. */
  readonly requests: Request[] = [];
  /** How long an operation halts each time; null leaves it to advance(). */
  stepMs: number | null = 10;
  readonly client: Client;
  /** Every stream that was asked for, in order, and whether it is closed again. */
  readonly streams: Array<{ path: string; closed: boolean }> = [];
  /** Why the list of the bots cannot be read now; null while it can. */
  listFails: string | null = null;
  version: Record<string, unknown> = { supported: true, bootId: 'boot-1', currentCommit: '7c8d9e0', stamped: true, checked: true, updateAvailable: false, updateInProgress: false, lastUpdate: null };
  secrets: string[] = [];
  /** How long a bot takes to say that it is online after a start or a restart; null leaves it to online(). */
  onlineMs: number | null = 10;
  goneWork: GoneWork[] = [];
  private readonly workLogs = new Map<string, Array<ReturnType<typeof kept>>>();
  /** What ends the stop or the backup of a bot, whose answer comes at its end. */
  private readonly held = new Map<string, () => void>();
  private readonly written = new Map<string, LogLine[]>();
  private readonly readers = new Set<{ id: string; take: (line: LogLine) => void }>();
  private seconds = 0;
  private readonly ordered = new Map<string, Failure>();
  private readonly logs = new Map<string, LogCollector>();
  private readonly work = new Map<string, Work>();
  private readonly windows = new Set<(msg: { type: string; data: unknown }) => void>();

  constructor(o: { bots?: MadeUpBot[]; options?: Record<string, string> } = {}) {
    this.bots = o.bots ?? madeUpBots();
    Object.assign(this.options, o.options);
    this.client = {
      request: (method: string, path: string, opts: { body?: unknown } = {}) => this.request(method, path, opts.body),
      sse: (path: string, onFrame: (frame: Frame) => void, opts: { signal?: AbortSignal } = {}) => {
        const entry = { path, closed: false };
        this.streams.push(entry);
        return this.stream(path, onFrame, opts.signal).finally(() => { entry.closed = true; });
      },
      openWs: (onMessage: (msg: { type: string; data: unknown }) => void, onOpen?: () => void) => this.window(onMessage, onOpen),
    } as unknown as Client;
  }

  /** The next call of this method and path, such as "PUT /api/manager/terminal-options", fails in this way, and only that one. */
  failNext(call: string, failure: Failure): void {
    this.ordered.set(call, failure);
  }

  /** How often a method and path was called. */
  count(method: string, path: string): number {
    return this.requests.filter((r) => r.method === method && r.path === path).length;
  }

  /** The paths of the streams that are open now. */
  open(): string[] {
    return this.streams.filter((s) => !s.closed).map((s) => s.path);
  }

  /** The bot writes a line, a second after the one before it. */
  write(id: string, ...texts: string[]): void {
    for (const log of texts) {
      const line = { log, timestamp: new Date(Date.UTC(2026, 11, 28, 9, 58, this.seconds++)).toISOString().replace('Z', '000000Z') };
      this.written.set(id, [...(this.written.get(id) ?? []), line]);
      for (const reader of [...this.readers]) if (reader.id === id) reader.take(line);
    }
  }

  bot(id: string): MadeUpBot {
    const bot = this.bots.find((b) => b.id === id);
    if (!bot) throw new Error(`the manager has no bot ${id}`);
    return bot;
  }

  steps(id: string): WorkStep[] {
    return this.logs.get(id)?.getSteps() ?? [];
  }

  /** The collector of a bot's operations, whose "steps" event tells of each list of steps. */
  log(id: string): LogCollector {
    const log = this.logs.get(id) ?? new LogCollector(id);
    this.logs.set(id, log);
    return log;
  }

  /** Goes on with the operation to where it halts next: a step has begun, or one has ended and the next has not begun; or ends it. */
  advance(id: string): void {
    const w = this.work.get(id);
    if (!w) throw new Error(`no operation runs on ${id}`);
    clearTimeout(w.timer);
    const { done, value } = w.run.next();
    if (done) return this.end(w, value as string | undefined);
    if (this.stepMs !== null) w.timer = setTimeout(() => this.advance(id), this.stepMs);
  }

  private async request(method: string, path: string, given: unknown): Promise<CliResponse> {
    // Copied as JSON, as the real client sends it.
    const body = given === undefined ? undefined : JSON.parse(JSON.stringify(given));
    this.requests.push({ method, path, body });
    const failure = this.ordered.get(`${method} ${path}`);
    this.ordered.delete(`${method} ${path}`);
    await new Promise((r) => setImmediate(r));
    if (failure === 'no answer') throw new Error(SILENCE);
    if (failure === 'hangs') return new Promise(() => {});
    if (failure === 'unreadable') return ok('<html>');
    if (failure && failure !== 'lost' && !('atStep' in failure)) return refused(failure.status ?? 500, { success: false, error: failure.error });
    if (failure === 'lost') {
      void this.answer(method, path, body, null);
      throw new Error(SILENCE);
    }
    return JSON.parse(JSON.stringify(await this.answer(method, path, body, failure ?? null)));
  }

  private answer(method: string, path: string, body: unknown, failure: Work['failure']): CliResponse | Promise<CliResponse> {
    if (path === OPTIONS_PATH && method === 'GET') return ok({ success: true, values: this.options, options: TERMINAL_OPTIONS, problems: [] });
    if (path === OPTIONS_PATH && method === 'PUT') return this.saveOptions(body as Record<string, string>);
    if (path === '/api/bots' && method === 'GET') {
      if (this.listFails !== null) return refused(500, { success: false, error: this.listFails });
      const at = Date.now();
      return ok({
        ...listBody(this.bots.map((bot) => ({
          sourceType: 'git', activeOp: this.work.get(bot.id)?.op ?? null, statusCheckedAt: new Date(at).toISOString(),
          ...(bot.status === 'running' && bot.reportsOnline ? { report: { state: this.waits(bot) ? 'starting' : 'online', at } } : {}), ...shown(bot),
        }))) as object, timeZone: 'UTC', goneWork: this.goneWork,
      });
    }
    if (path === '/api/manager/version' && method === 'GET') return ok({ success: true, ...this.version });
    if (path === '/api/vault' && method === 'GET') {
      const entries = this.secrets.map((key) => ({ key, value: '', masked: '****', hidden: true }));
      return ok({ success: true, groups: [{ id: 'standalone', name: 'Standalone', type: 'standalone', entries }] });
    }
    const removed = /^\/api\/bots\/([^/?]+)\?/.exec(path)?.[1];
    if (method === 'DELETE' && removed) return this.remove(removed, new URLSearchParams(path.split('?')[1]));
    const seen = /^\/api\/bots\/([^/]+)\/last-work\/seen$/.exec(path)?.[1];
    if (method === 'PUT' && seen) return this.markSeen(seen, (body as { id: string }).id);
    const [, logOf, which] = /^\/api\/bots\/([^/]+)\/work-log\?which=(last|failed)$/.exec(path) ?? [];
    if (method === 'GET' && logOf) return this.workLog(logOf, which);
    if (method === 'POST' && path.endsWith('/fleet-backups/now')) return this.backUp(this.bot(path.split('/')[3]), failure);
    const [, id, what] = /^\/api\/bots\/([^/]+)\/([^/]+)$/.exec(path) ?? [];
    const bot = this.bots.find((b) => b.id === id);
    if (!what) return refused(404, { success: false, error: 'Not found' });
    if (!bot) return refused(404, { success: false, error: 'Bot not found' });
    if (method === 'GET' && what === 'env') {
      const own = Object.entries(bot.env).map(([key, value]) => row(key, key[0] + key.slice(1).toLowerCase(), value));
      return ok({ success: true, vars: [...bot.vars, ...own], tokenVarName: 'DISCORD_TOKEN', valid: !bot.missing.length, missing: bot.missing, undecryptable: [], storeBroken: false, corruptCopies: [], secretKeyProblem: null, ...bot.envAnswer });
    }
    if (method === 'GET' && what === 'config') return ok({ success: true, files: bot.files, storeBroken: false, corruptCopies: [], secretKeyProblem: null, ...bot.filesAnswer });
    if (method === 'GET' && what === 'fleet-backups') return ok({ success: true, backups: bot.backups });
    if (method === 'GET' && what === 'containers') return ok({ success: true, containers: bot.containers, appName: id });
    if (what === 'env' && method === 'PUT') return this.saveEnv(bot, body as { vars: Record<string, string>; removed?: string[] });
    if (what === 'web-auth' && method === 'PUT') {
      const { mode } = body as { mode?: string };
      if (mode !== 'auto' && mode !== 'managed' && mode !== 'public') return refused(400, { success: false, error: "mode must be 'auto', 'managed' or 'public'" });
      bot.list.webAuth = mode;
      return ok({ success: true, bot: shown(bot) });
    }
    if (what === 'stop' && method === 'POST') return this.stop(bot, (body ?? {}) as { database?: boolean; botStopped?: boolean }, failure);
    if (OPERATIONS[what] && method === 'POST') return this.begin(bot, what, failure);
    return refused(404, { success: false, error: 'Not found' });
  }

  /** The route that removes a bot, on a manager in docker mode: a kept data folder is named. */
  private remove(id: string, asked: URLSearchParams): CliResponse {
    if (!this.bots.some((b) => b.id === id)) return refused(404, { success: false, error: 'Bot not found' });
    const running = this.work.get(id);
    if (running) return refused(409, { success: false, error: `Operation '${running.op}' already in progress` });
    this.bots = this.bots.filter((b) => b.id !== id);
    const keepEnv = asked.get('keepEnv') !== 'false';
    return ok({ success: true, vaulted: keepEnv, envDeleted: !keepEnv, ...(asked.get('keepData') !== 'false' ? { keptDataDir: `/data/bots/${id}` } : {}) });
  }

  private saveOptions(change: Record<string, string>): CliResponse {
    const wrong = Object.entries(change).filter(([name, value]) => !TERMINAL_OPTIONS.find((o) => o.name === name)?.values.includes(value));
    if (wrong.length) return refused(400, { success: false, error: `Nothing was saved: ${wrong.map(([name, value]) => `${name} cannot be ${value}`).join('; ')}.` });
    Object.assign(this.options, change);
    return ok({ success: true, values: this.options });
  }

  /** A running bot goes on with what it was started with, so the change waits for a start or a restart. */
  private saveEnv(bot: MadeUpBot, { vars, removed = [] }: { vars: Record<string, string>; removed?: string[] }): CliResponse {
    Object.assign(bot.env, vars);
    for (const key of removed) if (!(key in vars)) delete bot.env[key];
    if (bot.status === 'running') bot.pendingApply = true;
    return ok({ success: true, removed, valid: true, missing: [], ...(bot.pendingApply ? { notApplied: true } : {}) });
  }

  private begin(bot: MadeUpBot, op: string, failure: Work['failure']): CliResponse {
    const running = this.work.get(bot.id);
    if (running) return refused(409, { success: false, error: `Operation '${running.op}' already in progress` });
    if (failure) checkFailure(bot, op, failure);
    this.cutWait(bot, op);
    const log = this.log(bot.id);
    const opId = randomUUID();
    log.beginOp(op, opId);
    this.work.set(bot.id, newWork(bot, op, opId, log, failure));
    this.advance(bot.id);
    return ok({ success: true, message: `The ${op} began`, opId });
  }

  private waits(bot: MadeUpBot): boolean {
    return !!(bot.list.lastWork as LastWorkView | null)?.waits;
  }

  /** Stores how a work ended, with its lines. */
  outcome(id: string, kind: string, outcome: WorkOutcome, text: string, over: Partial<LastWorkView> = {}, lines: string[] = [text]): LastWorkView {
    const { list } = this.bot(id);
    const at = new Date().toISOString();
    const work: LastWorkView = { id: randomUUID(), kind, by: 'person', outcome, text, startedAt: at, endedAt: at, seen: false, steps: [], log: true, ...over };
    list.lastWork = work;
    if (outcome === 'bad') list.failedWork = { id: work.id, kind, endedAt: work.endedAt };
    this.workLogs.set(work.id, lines.map(kept));
    return work;
  }

  /** The bot says that it is online, or `tail` tells how else the wait for that ended. */
  online(id: string, outcome: WorkOutcome = 'good', tail = 'It is online.'): void {
    const { list } = this.bot(id);
    const { waits: _waits, ...work } = list.lastWork as LastWorkView;
    const state = { good: 'done', bad: 'failed', unsure: 'not-reached' }[outcome] as WorkStep['state'];
    list.onlineWait = null;
    this.outcome(id, work.kind, outcome, work.text.replace(WAITS, tail), { ...work, outcome, text: work.text.replace(WAITS, tail), endedAt: new Date().toISOString(), steps: work.steps.map((s) => (s.id === 'online' ? { ...s, state } : s)) }, this.workLogs.get(work.id)?.map((l) => l.message));
  }

  private cutWait(bot: MadeUpBot, op: string): void {
    if (this.waits(bot)) this.online(bot.id, 'unsure', `Can't confirm that it is online: its ${op} began before it said so.`);
  }

  private markSeen(id: string, workId: string): CliResponse {
    const gone = this.goneWork.find((g) => g.botId === id);
    if (gone) {
      this.goneWork = this.goneWork.filter((g) => g !== gone);
      return ok({ success: true, seen: true });
    }
    const move = this.bot(id).list.migrateLast as { at?: string } | null | undefined;
    if (move?.at === workId) {
      this.bot(id).list.migrateLast = { ...move, seen: true };
      return ok({ success: true, seen: true });
    }
    const work = this.bot(id).list.lastWork as LastWorkView | null;
    if (work?.id !== workId || work.waits) return ok({ success: true, seen: false });
    this.bot(id).list.lastWork = { ...work, seen: true };
    return ok({ success: true, seen: true });
  }

  private workLog(id: string, which: string): CliResponse {
    const { lastWork, failedWork } = this.bot(id).list as { lastWork: LastWorkView | null; failedWork: { id: string } | null };
    const work = which === 'last' ? lastWork : failedWork;
    if (!work) return ok({ success: true, work: null, lines: [] });
    if (which === 'last' && !lastWork!.log) return ok({ success: true, work, lines: null, why: 'The lines of this work were not kept.' });
    return ok({ success: true, work, lines: this.workLogs.get(work.id) ?? [] });
  }

  /** Holds the answer until its time has passed or release() is called. */
  private hold(id: string): Promise<void> {
    return new Promise((resolve) => {
      this.held.set(id, () => { this.held.delete(id); resolve(); });
      if (this.stepMs !== null) setTimeout(() => this.held.get(id)?.(), this.stepMs * 3);
    });
  }

  /** Ends the stop or the backup that a bot waits for. */
  release(id: string): void {
    const end = this.held.get(id);
    if (!end) throw new Error(`nothing is held on ${id}`);
    end();
  }

  /** The stop route of src/webui/routes/bots.ts, which answers at the end. */
  private async stop(bot: MadeUpBot, { database, botStopped }: { database?: boolean; botStopped?: boolean }, failure: Work['failure']): Promise<CliResponse> {
    const running = this.work.get(bot.id);
    if (running) return refused(409, { success: false, error: `Operation '${running.op}' already in progress` });
    const up = bot.status === 'running';
    if (up && botStopped) return refused(400, { success: false, error: 'Docker runs app for this bot now, so nothing was stopped' });
    if (!up && !database) return refused(400, { success: false, error: 'Bot is not running' });
    if (!up && bot.list.databaseUp === false) return refused(400, { success: false, error: 'The bot and its database are stopped already' });
    this.cutWait(bot, 'stop');
    this.work.set(bot.id, newWork(bot, 'start', randomUUID(), new LogCollector(bot.id), null));
    this.work.get(bot.id)!.op = 'stop';
    await this.hold(bot.id);
    this.work.delete(bot.id);
    const name = bot.displayName;
    if (failure) {
      this.outcome(bot.id, 'stop', 'bad', `${name} could not be stopped: ${failure.error}`);
      return refused(400, { success: false, error: `The stop failed: ${failure.error}` });
    }
    bot.status = 'stopped';
    if (database) bot.list.databaseUp = false;
    this.outcome(bot.id, 'stop', 'good', !up ? `The database of ${name} was stopped.` : database ? `${name} and its database were stopped.` : `${name} was stopped. Its database keeps running.`);
    return ok({ success: true, bot: shown(bot) });
  }

  /** The route of "Back up now", which takes no lock of the bot. */
  private async backUp(bot: MadeUpBot, failure: Work['failure']): Promise<CliResponse> {
    if (bot.list.backupRunning) return ok({ success: false, error: 'A backup, a restore or another operation on this database is in progress; wait for it to finish. No backup was made' });
    bot.list.backupRunning = { id: randomUUID(), startedAt: new Date().toISOString() };
    await this.hold(bot.id);
    bot.list.backupRunning = null;
    if (failure) {
      this.outcome(bot.id, 'backup', 'bad', `The backup of ${bot.displayName} failed: ${failure.error}`);
      return ok({ success: false, error: `The backup failed: ${failure.error}` });
    }
    const made = dump(NEWEST + HOUR, 'hourly');
    bot.backups = [made, ...bot.backups];
    const { main } = bot.list.fleetBackup as { main: Record<string, unknown> };
    Object.assign(main, { lastFile: made.file, lastAt: made.takenAt });
    this.outcome(bot.id, 'backup', 'good', `The backup of ${bot.displayName} is made: ${made.file}`);
    return ok({ success: true, file: made.file });
  }

  private end(w: Work, error?: string): void {
    const { bot, op, opId, log } = w;
    this.work.delete(bot.id);
    if (error === undefined) {
      if (op === 'start' || op === 'restart') bot.status = 'running';
      if (op === 'update') bot.updateAvailable = false;
      // A running bot goes on with its old build until a start or a restart.
      bot.pendingApply = op === 'build' && bot.status === 'running';
    }
    delete bot.list.status;
    if (error !== undefined && (op === 'start' || op === 'restart') && w.failure?.atStep === 'start') {
      bot.status = 'stopped';
      bot.list.status = 'error';
    }
    log.endOp(error === undefined ? 'done' : 'failed', error, bot.status);
    this.store(w, error);
    const { done, failed } = OPERATIONS[op]!;
    for (const tell of [...this.windows]) tell(error === undefined ? { type: done, data: { ...shown(bot), opId } } : { type: failed, data: { id: bot.id, opId, error } });
  }

  private store({ bot, op, log, startedAt }: Work, error?: string): void {
    const name = bot.displayName;
    const steps = log.getSteps();
    const lines = log.getLogs().map((l) => l.message);
    if (op === 'update') {
      const text = error === undefined ? (bot.status === 'running' ? UPDATED : BUILT) : `The update to 9f8e7d6 failed: ${error} Push a fix, then press Update.`;
      const back = steps.some((s) => s.id === 'back' && s.state === 'done');
      bot.list.lastUpdate = { result: error === undefined ? 'updated' : back ? 'went-back' : 'failed', text, finishedAt: new Date().toISOString() };
      this.outcome(bot.id, op, error === undefined ? 'good' : 'bad', text, { startedAt, steps }, error === undefined ? lines : [...lines, text]);
      return;
    }
    const [good, bad] = TITLES[op];
    if (error === undefined && op !== 'build' && bot.list.fleetDb) {
      bot.list.databaseUp = true;
      Object.assign((bot.list.fleetBackup as { main?: object } | null)?.main ?? {}, { paused: false });
    }
    const waits = error === undefined && bot.reportsOnline && (op === 'start' || op === 'restart');
    if (!waits) {
      this.outcome(bot.id, op, error === undefined ? 'good' : 'bad', error === undefined ? `${name} ${good}` : `${name} ${bad}: ${error}`, { startedAt, steps }, error === undefined ? lines : [...lines, error]);
      return;
    }
    const work = this.outcome(bot.id, op, 'unsure', `${name} ${good} ${WAITS}`, { startedAt, waits: true, steps: [...steps, { id: 'online', label: 'Waiting until it is online', state: 'working' }] }, lines);
    bot.list.onlineWait = { id: work.id, since: Date.now(), until: Date.now() + 600_000 };
    if (this.onlineMs !== null) setTimeout(() => { if ((bot.list.lastWork as LastWorkView).id === work.id && this.waits(bot)) this.online(bot.id); }, this.onlineMs);
  }

  /** The route of a container's log: the last lines, then each new one; docker logs of a container that is down ends after them. */
  private containerLog(id: string, tail: number, onFrame: (frame: Frame) => void, signal?: AbortSignal): Promise<'end'> {
    const take = (line: LogLine) => onFrame({ event: 'log', data: { ...line } });
    onFrame({ event: 'connected', data: { message: 'Connected' } });
    for (const line of (this.written.get(id) ?? []).slice(-tail)) take(line);
    if (this.bot(id).status !== 'running') {
      onFrame({ event: 'end', data: { code: 0 } });
      return Promise.resolve('end');
    }
    return new Promise((_resolve, reject) => {
      const reader = { id, take };
      this.readers.add(reader);
      signal?.addEventListener('abort', () => {
        this.readers.delete(reader);
        reject(new Error('This operation was aborted'));
      });
    });
  }

  /** The build-logs route: what was logged, the steps, then the end, or the status and all that follows. */
  private stream(path: string, onFrame: (frame: Frame) => void, signal?: AbortSignal): Promise<'end'> {
    const asked = STREAM.exec(path);
    if (asked) {
      const [, botId, container, tail] = asked;
      const known = this.bots.find((b) => b.id === botId)?.containers.some((c) => c.name === container);
      return known ? this.containerLog(botId, Number(tail), onFrame, signal) : Promise.reject(new Error(`SSE ${path} returned 404`));
    }
    const id = /^\/api\/bots\/([^/]+)\/build-logs$/.exec(path)?.[1];
    const bot = this.bots.find((b) => b.id === id);
    if (!bot) return Promise.reject(new Error(`SSE ${path} returned 404`));
    const send = (data: object) => onFrame({ event: 'message', data: JSON.parse(JSON.stringify({ ...data, bootId: LOG_BOOT_ID })) });
    const log = this.logs.get(bot.id);
    if (!log || log.opState === 'idle') {
      send({ type: 'idle', status: bot.status, timestamp: Date.now() });
      return Promise.resolve('end');
    }
    const about = { op: log.opName, opId: log.opId };
    const sendSteps = () => send({ type: 'steps', ...about, steps: log.getSteps(), timestamp: Date.now() });
    const sendEnd = () => send({
      type: log.opState, ...about, durationMs: log.opEndedAt - log.opStartedAt, finalStatus: log.opEndStatus, currentStatus: bot.status, timestamp: log.opEndedAt,
      ...(log.opState === 'failed' ? { error: log.opError } : {}),
    });
    for (const line of log.getLogs()) send(line);
    if (log.getSteps().length > 0) sendSteps();
    if (log.opState !== 'running') {
      sendEnd();
      return Promise.resolve('end');
    }
    send({ type: 'status', op: log.opName, startedAt: log.opStartedAt, sinceLastLogMs: Date.now() - log.lastActivityAt, timestamp: Date.now() });
    return new Promise((resolve, reject) => {
      const stop = () => {
        log.off('log', send);
        log.off('steps', sendSteps);
        log.off('op', onOp);
      };
      const onOp = () => {
        stop();
        sendEnd();
        resolve('end');
      };
      log.on('log', send);
      log.on('steps', sendSteps);
      log.on('op', onOp);
      signal?.addEventListener('abort', () => {
        stop();
        reject(new Error('This operation was aborted'));
      });
    });
  }

  private window(onMessage: (msg: { type: string; data: unknown }) => void, onOpen?: () => void) {
    setImmediate(() => {
      this.windows.add(onMessage);
      onOpen?.();
    });
    return { close: () => { this.windows.delete(onMessage); }, send: () => true };
  }
}
