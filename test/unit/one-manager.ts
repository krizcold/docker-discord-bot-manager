import { randomUUID } from 'crypto';
import { LOG_BOOT_ID, LogCollector } from '../../src/build/logCollector';
import type { Client, CliResponse } from '../../src/cli/client';
import { TERMINAL_OPTIONS } from '../../src/manager/terminalOptions';
import type { WorkStep } from '../../src/types';
import { type Frame, listBody, ok, refused } from './m1-fake';

export const OPTIONS_PATH = '/api/manager/terminal-options';
const SILENCE = 'connect ENOENT';

/** What a bot of this manager is made of; GET /api/bots sends it with the fields of its running operation, without the last three. */
export interface MadeUpBot {
  id: string; displayName: string; status: 'running' | 'stopped'; pendingApply: boolean; updateAvailable: boolean; env: Record<string, string>;
  /** It has no image, so its next start builds first. */
  needsBuild: boolean;
  /** It reports that it is online while it runs, so an update waits for that report. */
  reportsOnline: boolean;
}

/**
 * How an ordered failure looks: a refusal with its reason (HTTP 500 unless `status` says otherwise), a connection that
 * breaks, a call that is never answered, an answer that is no JSON, or an operation that is taken on and fails at a step.
 * An update that fails at "online" goes back when it had a newer version to build; one that fails at "back" fails there too.
 */
export type Failure = { error: string; status?: number } | 'no answer' | 'hangs' | 'unreadable' | { error: string; atStep: string };

export interface Request { method: string; path: string; body: unknown }

interface Work { bot: MadeUpBot; op: string; opId: string; log: LogCollector; failure: { error: string; atStep: string } | null; run: Run; timer?: NodeJS.Timeout }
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

interface Operation { run: (w: Work) => Run; done: string; failed: string }
const OPERATIONS: Record<string, Operation | undefined> = {
  start: { run: start, done: 'bot:started', failed: 'bot:start-failed' },
  restart: { run: restart, done: 'bot:restarted', failed: 'bot:restart-failed' },
  build: { run: build, done: 'bot:built', failed: 'bot:build-failed' },
  update: { run: update, done: 'bot:rebuilt', failed: 'bot:pull-failed' },
};

const newWork = (bot: MadeUpBot, op: string, opId: string, log: LogCollector, failure: Work['failure']): Work => {
  const w = { bot, op, opId, log, failure } as Work;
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

const shown = ({ env: _env, needsBuild: _needs, reportsOnline: _reports, ...bot }: MadeUpBot) => bot;

const madeUp = (id: string, displayName: string, over: Partial<MadeUpBot> = {}): MadeUpBot =>
  ({ id, displayName, status: 'running', pendingApply: false, updateAvailable: false, env: { LANGUAGE: 'English' }, needsBuild: false, reportsOnline: true, ...over });

/** The bots of design C's made-up world. */
export const madeUpBots = (): MadeUpBot[] => [
  madeUp('community', 'Community Bot'), madeUp('test', 'Test Bot', { status: 'stopped' }), madeUp('music', 'Music Bot', { updateAvailable: true }),
];

/** A manager that remembers what it is told. Its answers and its frames have the form of src/webui/routes. */
export class OneManager {
  options: Record<string, string> = Object.fromEntries(TERMINAL_OPTIONS.map((o) => [o.name, o.default]));
  bots: MadeUpBot[];
  /** Every call, in order. */
  readonly requests: Request[] = [];
  /** How long an operation halts each time; null leaves it to advance(). */
  stepMs: number | null = 10;
  readonly client: Client;
  private readonly ordered = new Map<string, Failure>();
  private readonly logs = new Map<string, LogCollector>();
  private readonly work = new Map<string, Work>();
  private readonly windows = new Set<(msg: { type: string; data: unknown }) => void>();

  constructor(o: { bots?: MadeUpBot[]; options?: Record<string, string> } = {}) {
    this.bots = o.bots ?? madeUpBots();
    Object.assign(this.options, o.options);
    this.client = {
      request: (method: string, path: string, opts: { body?: unknown } = {}) => this.request(method, path, opts.body),
      sse: (path: string, onFrame: (frame: Frame) => void, opts: { signal?: AbortSignal } = {}) => this.stream(path, onFrame, opts.signal),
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
    if (failure && !('atStep' in failure)) return refused(failure.status ?? 500, { success: false, error: failure.error });
    return JSON.parse(JSON.stringify(this.answer(method, path, body, failure ?? null)));
  }

  private answer(method: string, path: string, body: unknown, failure: Work['failure']): CliResponse {
    if (path === OPTIONS_PATH && method === 'GET') return ok({ success: true, values: this.options, options: TERMINAL_OPTIONS, problems: [] });
    if (path === OPTIONS_PATH && method === 'PUT') return this.saveOptions(body as Record<string, string>);
    if (path === '/api/bots' && method === 'GET') {
      return ok(listBody(this.bots.map((bot) => ({ ...shown(bot), sourceType: 'git', activeOp: this.work.get(bot.id)?.op ?? null }))));
    }
    const [, id, what] = /^\/api\/bots\/([^/]+)\/([^/]+)$/.exec(path) ?? [];
    const bot = this.bots.find((b) => b.id === id);
    if (!what) return refused(404, { success: false, error: 'Not found' });
    if (!bot) return refused(404, { success: false, error: 'Bot not found' });
    if (what === 'env' && method === 'PUT') return this.saveEnv(bot, body as { vars: Record<string, string>; removed?: string[] });
    if (OPERATIONS[what] && method === 'POST') return this.begin(bot, what, failure);
    return refused(404, { success: false, error: 'Not found' });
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
    const log = this.log(bot.id);
    const opId = randomUUID();
    log.beginOp(op, opId);
    this.work.set(bot.id, newWork(bot, op, opId, log, failure));
    this.advance(bot.id);
    return ok({ success: true, message: `The ${op} began`, opId });
  }

  private end({ bot, op, opId, log }: Work, error?: string): void {
    this.work.delete(bot.id);
    if (error === undefined) {
      if (op === 'start' || op === 'restart') bot.status = 'running';
      if (op === 'update') bot.updateAvailable = false;
      // A running bot goes on with its old build until a start or a restart.
      bot.pendingApply = op === 'build' && bot.status === 'running';
    }
    log.endOp(error === undefined ? 'done' : 'failed', error, bot.status);
    const { done, failed } = OPERATIONS[op]!;
    for (const tell of [...this.windows]) tell(error === undefined ? { type: done, data: { ...shown(bot), opId } } : { type: failed, data: { id: bot.id, opId, error } });
  }

  /** The build-logs route: what was logged, the steps, then the end, or the status and all that follows. */
  private stream(path: string, onFrame: (frame: Frame) => void, signal?: AbortSignal): Promise<'end'> {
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
