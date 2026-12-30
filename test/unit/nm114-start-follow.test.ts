import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import type { Client } from '../../src/cli/client';
import type { ActionKind, ActionResult, Bot, StreamLines } from '../../src/cli/tui/api';
import { createApp } from '../../src/cli/tui/app';
import { ActionRun, Session } from '../../src/cli/tui/session';
import { bot, Frame, fakeClient, listBody, nextOpId, ok, refused, script } from './m1-fake';
import { pollUntil } from './wait';

const LOG = '/api/bots/b1/build-logs';
const b1 = bot({ status: 'stopped' }) as unknown as Bot;
const MINUTE = 60_000;

const line = (message: string, type = 'info'): Frame => ({ event: 'message', data: { message, type, timestamp: 1 } });
const status = (op: string): Frame => ({ event: 'message', data: { type: 'status', op, startedAt: 1, sinceLastLogMs: 0, timestamp: 1 } });
const done = (op: string, currentStatus = 'running'): Frame => ({ event: 'message', data: { type: 'done', op, durationMs: 9, finalStatus: currentStatus, currentStatus, timestamp: 2 } });
const failed = (op: string, error: string): Frame => ({ event: 'message', data: { type: 'failed', op, durationMs: 9, finalStatus: 'stopped', currentStatus: 'stopped', error, timestamp: 2 } });

/** A manager whose log frames and events are sent by the test, minutes apart on a fake clock. */
function heldManager() {
  const m = {
    posts: [] as string[],
    followed: [] as string[],
    frame: (_f: Frame): void => { throw new Error('no log is followed'); },
    endLog: (): void => undefined,
    event: (_type: string, _data?: Record<string, unknown>): void => { throw new Error('no event channel is open'); },
    drop: (_reason: string): void => { throw new Error('no event channel is open'); },
    client: null as unknown as Client,
  };
  m.client = {
    async request(method: string, path: string) {
      if (method === 'POST') {
        m.posts.push(path);
        return ok({ success: true, opId: 'op-held' });
      }
      return path === '/api/bots' ? ok(listBody([bot()])) : refused(404, { success: false, error: 'Bot not found' });
    },
    sse(path: string, onFrame: (f: Frame) => void) {
      m.followed.push(path);
      m.frame = onFrame;
      return new Promise((resolve) => { m.endLog = () => resolve('end'); });
    },
    openWs(onMessage: (msg: { type: string; data: unknown }) => void, onOpen?: () => void, onClose?: (reason: string) => void) {
      m.drop = (reason) => onClose?.(reason);
      m.event = (type, data = {}) => onMessage({ type, data: { id: 'b1', opId: 'op-held', ...data } });
      setTimeout(() => onOpen?.(), 1);
      return { close: () => undefined, send: () => true };
    },
  } as unknown as Client;
  return m;
}

function begin(kind: ActionKind) {
  const m = heldManager();
  const session = new Session(m.client, () => 0);
  const seen: { result?: ActionResult | null } = {};
  void session.act(b1, kind).then((r) => { seen.result = r; });
  return { m, session, seen, run: () => session.runs.get('b1')! };
}

describe('NM114 a start or restart whose end comes after minutes', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  const long = [
    { kind: 'start', success: 'bot:started', text: 'Started mybot.', end: 'The start finished. Bot status: running.' },
    { kind: 'restart', success: 'bot:restarted', text: 'Restarted mybot.', end: 'The restart finished. Bot status: running.' },
  ] as const;
  for (const c of long) {
    it(`${c.kind} that builds first shows the build's lines, then its end and its result`, async () => {
      const { m, session, seen, run } = begin(c.kind);
      await vi.advanceTimersByTimeAsync(10);
      expect(m.posts).toEqual([`/api/bots/b1/${c.kind}`]);
      expect(m.followed).toEqual([LOG]);
      m.frame(line('[Build] No compose file found, running build first...'));
      m.frame(status(c.kind));
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(seen.result).toBeUndefined();
      expect(session.busy('b1')).toBe(true);
      m.frame(line('Step 4/4 : CMD node dist'));
      expect(run().progress).toEqual({ lines: ['[Build] No compose file found, running build first...', 'Step 4/4 : CMD node dist'], end: null });
      m.frame(done(c.kind));
      m.endLog();
      m.event(c.success);
      await vi.advanceTimersByTimeAsync(10);
      expect(run().progress?.end).toEqual({ ok: true, text: c.end });
      expect(seen.result).toEqual({ ok: true, text: c.text });
      expect(session.notice).toBe(c.text);
      expect(session.busy('b1')).toBe(false);
    });

    it(`${c.kind} that fails after minutes names the manager's reason`, async () => {
      const { m, seen, run } = begin(c.kind);
      await vi.advanceTimersByTimeAsync(10 + 5 * MINUTE);
      m.frame(failed(c.kind, 'Error: Build failed: npm ci exited 1'));
      m.endLog();
      m.event(`bot:${c.kind}-failed`, { error: 'Error: Build failed: npm ci exited 1' });
      await vi.advanceTimersByTimeAsync(10);
      expect(run().progress?.end).toEqual({ ok: false, text: `The ${c.kind} failed: Error: Build failed: npm ci exited 1` });
      expect(seen.result).toEqual({ ok: false, text: `Could not ${c.kind} mybot: Error: Build failed: npm ci exited 1` });
    });

    it(`${c.kind} with no completion event says can't confirm and gets no end line`, async () => {
      const { m, seen, run } = begin(c.kind);
      await vi.advanceTimersByTimeAsync(10);
      m.frame(status(c.kind));
      m.frame(line('Step 1/4 : FROM node:24-alpine'));
      await vi.advanceTimersByTimeAsync(29 * MINUTE);
      expect(seen.result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(seen.result).toEqual({ ok: null, text: `can't confirm whether mybot ${c.kind}ed: no completion event within 1800 s; it may still be running.` });
      expect(run().progress).toEqual({ lines: ['Step 1/4 : FROM node:24-alpine'], end: null });
    });
  }
});

describe('NM114 a start that needs no build', () => {
  const quick = (streams: ReturnType<typeof script>['streams']) => script({
    reply: (method, path) => (method === 'POST' && path === '/api/bots/b1/start' ? ok({ success: true, message: 'Starting bot', opId: nextOpId() }) : ok(listBody([bot()]))),
    events: (_path, opId) => [{ type: 'bot:started', data: { ...bot(), opId } }],
    streams,
  });

  it('shows the few lines and the end of a log that ended before it was opened', async () => {
    const sc = quick({ [LOG]: { frames: [line('[Start] Starting mybot...', 'system'), line('[Success] mybot is now running!', 'success'), done('start')], then: 'end' } });
    const s = new Session(fakeClient(sc), () => 0);
    expect(await s.act(b1, 'start')).toEqual({ ok: true, text: 'Started mybot.' });
    await pollUntil(() => s.runs.get('b1')?.progress?.end, 20);
    expect(s.runs.get('b1')?.progress).toEqual({
      lines: ['[Start] Starting mybot...', '[Success] mybot is now running!'],
      end: { ok: true, text: 'The start finished. Bot status: running.' },
    });
  });

  it('gives its result without waiting for a log that sends nothing', async () => {
    const sc = quick({ [LOG]: { frames: [], then: 'hang' } });
    const s = new Session(fakeClient(sc), () => 0);
    expect(await s.act(b1, 'start')).toEqual({ ok: true, text: 'Started mybot.' });
    expect(sc.sseOpened).toEqual([LOG]);
    expect(s.busy('b1')).toBe(false);
    expect(s.runs.get('b1')?.progress).toEqual({ lines: [], end: null });
    s.stop();
    expect(sc.sseAborted).toEqual([LOG]);
  });

  it('follows no log when the manager refuses the start', async () => {
    const sc = script({ reply: (method) => (method === 'POST' ? refused(409, { success: false, error: "Operation 'build' already in progress" }) : ok(listBody([bot()]))) });
    const s = new Session(fakeClient(sc), () => 0);
    expect(await s.act(b1, 'start')).toEqual({ ok: false, text: "Could not start mybot: Operation 'build' already in progress" });
    expect(sc.sseOpened).toEqual([]);
    expect(s.runs.get('b1')?.progress).toBeNull();
  });
});

describe('NM118 an Apply whose end comes after minutes', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('that builds first shows the build\'s lines, then its end and its result', async () => {
    const { m, session, seen, run } = begin('apply');
    await vi.advanceTimersByTimeAsync(10);
    expect(m.posts).toEqual(['/api/bots/b1/start']);
    expect(m.followed).toEqual([LOG]);
    m.frame(line('[Build] The bot image is missing, running build first...'));
    m.frame(status('start'));
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(seen.result).toBeUndefined();
    expect(session.busy('b1')).toBe(true);
    m.frame(line('Step 4/4 : CMD node dist'));
    expect(run().progress).toEqual({ lines: ['[Build] The bot image is missing, running build first...', 'Step 4/4 : CMD node dist'], end: null });
    m.frame(done('start'));
    m.endLog();
    m.event('bot:started');
    await vi.advanceTimersByTimeAsync(10);
    expect(run().progress?.end).toEqual({ ok: true, text: 'The apply finished. Bot status: running.' });
    expect(seen.result).toEqual({ ok: true, text: 'Applied the pending change to mybot.' });
    expect(session.notice).toBe('Applied the pending change to mybot.');
    expect(session.busy('b1')).toBe(false);
  });

  it('that fails after minutes names the manager\'s reason', async () => {
    const { m, seen, run } = begin('apply');
    await vi.advanceTimersByTimeAsync(10 + 5 * MINUTE);
    m.frame(line("[Start] The apply failed; the bot's containers were left as they were, and the change still waits", 'warning'));
    m.frame(failed('start', 'Error: Build failed: npm ci exited 1'));
    m.endLog();
    m.event('bot:start-failed', { error: 'Error: Build failed: npm ci exited 1' });
    await vi.advanceTimersByTimeAsync(10);
    expect(run().progress).toEqual({
      lines: ["Warning: [Start] The apply failed; the bot's containers were left as they were, and the change still waits"],
      end: { ok: false, text: 'The apply failed: Error: Build failed: npm ci exited 1' },
    });
    expect(seen.result).toEqual({ ok: false, text: 'Could not apply the pending change to mybot: Error: Build failed: npm ci exited 1' });
  });

  it('with no completion event says can\'t confirm at the build\'s limit and gets no end line', async () => {
    const { m, seen, run } = begin('apply');
    await vi.advanceTimersByTimeAsync(10);
    m.frame(status('start'));
    m.frame(line('Step 1/4 : FROM node:24-alpine'));
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect(seen.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(seen.result).toEqual({ ok: null, text: "can't confirm whether the pending change was applied to mybot: no completion event within 1800 s; it may still be running." });
    expect(run().progress).toEqual({ lines: ['Step 1/4 : FROM node:24-alpine'], end: null });
  });
});

describe('NM118 an Apply that needs no build', () => {
  const applied = (frames: Frame[]) => script({
    reply: (method, path) => (method === 'POST' && path === '/api/bots/b1/start' ? ok({ success: true, message: 'Starting bot', opId: nextOpId() }) : ok(listBody([bot()]))),
    events: (_path, opId) => [{ type: 'bot:started', data: { ...bot(), opId } }],
    streams: { [LOG]: { frames, then: 'end' } },
  });

  it('shows the few lines and the end of a log that ended before it was opened', async () => {
    const s = new Session(fakeClient(applied([line('[Start] Starting mybot...', 'system'), line('[Success] mybot is now running!', 'success'), done('start')])), () => 0);
    expect(await s.act(b1, 'apply')).toEqual({ ok: true, text: 'Applied the pending change to mybot.' });
    await pollUntil(() => s.runs.get('b1')?.progress?.end, 20);
    expect(s.runs.get('b1')?.progress).toEqual({
      lines: ['[Start] Starting mybot...', '[Success] mybot is now running!'],
      end: { ok: true, text: 'The apply finished. Bot status: running.' },
    });
  });

  it('leaves the name of another operation whose end the log carries', async () => {
    const s = new Session(fakeClient(applied([done('build')])), () => 0);
    await s.act(b1, 'apply');
    await pollUntil(() => s.runs.get('b1')?.progress?.end, 20);
    expect(s.runs.get('b1')?.progress?.end).toEqual({ ok: true, text: 'The build finished. Bot status: running.' });
  });
});

describe('NM114 build and update', () => {
  for (const [kind, success, text, end] of [
    ['build', 'bot:built', 'Built mybot.', 'The build finished. Bot status: stopped.'],
    ['update', 'bot:rebuilt', 'Updated mybot from its source.', 'The update finished. Bot status: stopped.'],
  ] as const) {
    it(`${kind} still follows its log to the end`, async () => {
      const sc = script({
        reply: (method) => (method === 'POST' ? ok({ success: true, opId: nextOpId() }) : ok(listBody([bot()]))),
        events: (_path, opId) => [{ type: success, data: { ...bot(), opId } }],
        streams: { [LOG]: { frames: [line('Step 1/4 : FROM node:24-alpine'), done(kind, 'stopped')], then: 'end' } },
      });
      const s = new Session(fakeClient(sc), () => 0);
      expect(await s.act(b1, kind)).toEqual({ ok: true, text });
      await pollUntil(() => s.runs.get('b1')?.progress?.end, 20);
      expect(s.runs.get('b1')?.progress).toEqual({ lines: ['Step 1/4 : FROM node:24-alpine'], end: { ok: true, text: end } });
    });
  }
});

describe('NM114 the Start screen', () => {
  const App = createApp(ink);
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  async function pressStart(event: (opId: string) => { type: string; data: unknown }, frames: Frame[], over: Record<string, unknown> = { status: 'stopped' }, key = 's') {
    const sc = script({
      reply: (method, path) => (method === 'POST' && path === '/api/bots/b1/start' ? ok({ success: true, message: 'Starting bot', opId: nextOpId() })
        : path === '/api/bots' ? ok(listBody([bot(over)])) : refused(404, { success: false, error: 'Bot not found' })),
      events: (_path, opId) => [event(opId)],
      streams: { [LOG]: { frames, then: 'end' } },
    });
    const session = new Session(fakeClient(sc), () => 0);
    await session.refresh();
    const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), canHandOff: false, now: () => 0 }));
    await tick();
    for (const k of ['\r', key]) {
      view.stdin.write(k);
      await tick();
    }
    const until = async (text: string) => {
      await pollUntil(() => (view.lastFrame() ?? '').includes(text), 20);
      expect(view.lastFrame()).toContain(text);
    };
    return { until, close: () => { view.unmount(); session.stop(); } };
  }

  it('shows the build lines, the end line and the result on one screen', async () => {
    const v = await pressStart((opId) => ({ type: 'bot:started', data: { ...bot(), opId } }), [
      line('[Build] No compose file found, running build first...'), line('Step 1/4 : FROM node:24-alpine'), done('start'),
    ]);
    await v.until('The start finished. Bot status: running.');
    await v.until('Step 1/4 : FROM node:24-alpine');
    await v.until('Started mybot.');
    v.close();
  });

  it('names the failure the manager reports', async () => {
    const v = await pressStart((opId) => ({ type: 'bot:start-failed', data: { id: 'b1', opId, error: 'compose up exited 1' } }), [
      line('[Start] Starting mybot...'), failed('start', 'compose up exited 1'),
    ]);
    await v.until('The start failed: compose up exited 1');
    await v.until('Could not start mybot: compose up exited 1');
    v.close();
  });

  it('NM118 A Apply shows the log, an end line that names the apply, and the result', async () => {
    const v = await pressStart((opId) => ({ type: 'bot:started', data: { ...bot(), opId } }), [
      line('[Build] The bot image is missing, running build first...'), done('start'),
    ], { pendingApply: true }, 'a');
    await v.until('Apply mybot');
    await v.until('[Build] The bot image is missing, running build first...');
    await v.until('The apply finished. Bot status: running.');
    await v.until('Applied the pending change to mybot.');
    v.close();
  });
});

describe('NM142 the event channel drops while the log goes on', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  const LOST = "can't confirm whether mybot started: event channel closed before completion: closed (code 1006).";
  const ended = (type: 'done' | 'failed', op: string, over: Record<string, unknown> = {}): Frame => ({
    event: 'message', data: { type, op, opId: 'op-held', durationMs: 500, finalStatus: 'running', currentStatus: 'running', timestamp: 1505, ...over },
  });

  async function accepted(kind: ActionKind) {
    const b = begin(kind);
    await vi.advanceTimersByTimeAsync(10);
    expect(b.m.followed).toEqual([LOG]);
    const settle = () => vi.advanceTimersByTimeAsync(10);
    return { ...b, settle, drop: () => { b.m.drop('closed (code 1006)'); return settle(); } };
  }

  for (const [kind, op, lost, text] of [
    ['start', 'start', 'whether mybot started', 'Started mybot.'],
    ['restart', 'restart', 'whether mybot restarted', 'Restarted mybot.'],
    ['build', 'build', 'whether the build of mybot finished', 'Built mybot.'],
    ['update', 'update', 'whether the update of mybot finished', 'Updated mybot from its source.'],
    ['apply', 'start', 'whether the pending change was applied to mybot', 'Applied the pending change to mybot.'],
  ] as const) {
    it(`${kind}: the result and the notice say what the log's end says once it comes`, async () => {
      const { m, session, run, drop, settle } = await accepted(kind);
      await drop();
      expect(run().result?.text).toBe(`can't confirm ${lost}: event channel closed before completion: closed (code 1006).`);
      expect(session.notice).toBe(run().result?.text);
      m.frame(ended('done', op));
      m.endLog();
      await settle();
      expect(run().result).toEqual({ ok: true, text });
      expect(session.notice).toBe(text);
    });
  }

  it("a failure in the log is the result, with the log's reason", async () => {
    const { m, session, run, drop, settle } = await accepted('start');
    await drop();
    m.frame(ended('failed', 'start', { error: 'compose up exited 1' }));
    await settle();
    expect(run().result).toEqual({ ok: false, text: 'Could not start mybot: compose up exited 1' });
    expect(session.notice).toBe('Could not start mybot: compose up exited 1');
  });

  it('a log that ended before the channel dropped gives the result too', async () => {
    const { m, session, seen, drop } = await accepted('start');
    m.frame(ended('done', 'start'));
    await drop();
    expect(seen.result).toEqual({ ok: true, text: 'Started mybot.' });
    expect(session.notice).toBe('Started mybot.');
  });

  it("a log with no end of an operation leaves can't confirm", async () => {
    for (const last of [null, { event: 'message', data: { type: 'idle', status: 'running', timestamp: 1505 } }, { event: 'message', data: { type: 'idle', status: 'running', cutOp: { op: 'start' }, timestamp: 1505 } }]) {
      const { m, session, run, drop, settle } = await accepted('start');
      await drop();
      m.frame(line('Step 1/4 : FROM node:24-alpine'));
      if (last) m.frame(last);
      m.endLog();
      await settle();
      expect(run().result).toEqual({ ok: null, text: LOST });
      expect(session.notice).toBe(LOST);
    }
  });

  it("a warning the operation ended with is in the result and the notice, as the event's is", async () => {
    const { m, session, run, drop, settle } = await accepted('apply');
    await drop();
    m.frame(ended('done', 'start', { warning: 'The bot is running, but these changes were not applied: config files' }));
    await settle();
    const text = 'Applied the pending change to mybot. Warning: The bot is running, but these changes were not applied: config files';
    expect(run().result).toEqual({ ok: true, text });
    expect(session.notice).toBe(text);
  });

  it('the end of another operation changes nothing: another id, of the same name or not, or none', async () => {
    for (const other of [
      ended('done', 'build', { opId: 'op-other' }),
      ended('done', 'start', { opId: 'op-other' }),
      ended('failed', 'start', { opId: 'op-other', error: 'x' }),
      ended('done', 'start', { opId: undefined }),
    ]) {
      const { m, session, run, drop, settle } = await accepted('start');
      await drop();
      m.frame(other);
      m.endLog();
      await settle();
      expect(run().progress?.end).not.toBeNull();
      expect(run().result).toEqual({ ok: null, text: LOST });
      expect(session.notice).toBe(LOST);
    }
  });

  it('an answer that names a success or a failure is never overruled', async () => {
    const a = await accepted('start');
    a.m.frame(ended('failed', 'start', { error: 'x' }));
    a.m.event('bot:started', { warning: 'the database copy is behind' });
    await a.settle();
    expect(a.run().result).toEqual({ ok: true, text: 'Started mybot. Warning: the database copy is behind' });
    const b = await accepted('start');
    b.m.event('bot:start-failed', { error: 'compose up exited 1' });
    await b.settle();
    b.m.frame(ended('done', 'start'));
    await b.settle();
    expect(b.run().result).toEqual({ ok: false, text: 'Could not start mybot: compose up exited 1' });
    expect(b.session.notice).toBe('Could not start mybot: compose up exited 1');
  });

  it('a notice that came after the result stays', async () => {
    const { m, session, run, drop, settle } = await accepted('start');
    await drop();
    session.notice = 'otherbot: removed.';
    m.frame(ended('done', 'start'));
    await settle();
    expect(run().result?.text).toBe('Started mybot.');
    expect(session.notice).toBe('otherbot: removed.');
  });

  it("a newer action's notice stays when an earlier action's log ends", async () => {
    const { m, session, drop, settle } = await accepted('start');
    await drop();
    const firstLog = m.frame;
    void session.act(b1, 'start');
    await settle();
    await drop();
    expect(session.notice).toBe(LOST);
    firstLog(ended('done', 'start'));
    expect(session.notice).toBe(LOST);
  });
});

describe('NM142 the action screen at 80 columns', () => {
  const App = createApp(ink);
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
  const words = (n: number, name: string) => Array.from({ length: n }, (_, i) => `${name}${i + 1}`).join(' ');

  async function screen(run: { result: ActionResult | null; progress: StreamLines | null }) {
    const session = new Session(fakeClient(script({ reply: () => ok(listBody([bot()])) })), () => 0);
    await session.refresh();
    session.runs.set('b1', { kind: 'start', botId: 'b1', name: 'mybot', ...run });
    const view = render(createElement(App, { machine: 'box1', session, initial: { screen: 'action', index: 0, botId: 'b1' }, onHandOff: vi.fn(), now: () => 0 }));
    Object.defineProperty(view.stdout, 'columns', { value: 80, configurable: true });
    (view.stdout as unknown as { rows: number }).rows = 24;
    view.stdout.emit('resize');
    await tick();
    const lines = () => (view.lastFrame() ?? '').split('\n');
    const press = async (key: string) => { view.stdin.write(key); await tick(); };
    const update = async (over: Partial<ActionRun>) => { Object.assign(session.runs.get('b1')!, over); session.changed(); await tick(); };
    return { lines, press, update, body: () => lines().slice(1, -3).map((l) => l.slice(2, -2).trimEnd()), flat: () => lines().map((l) => l.slice(2, -2).trim()).join(' ').replace(/\s+/g, ' '), close: () => { view.unmount(); session.stop(); } };
  }
  const UP = '\u001B[A';

  it('shows a long result, a long end line and a long log line whole, in a frame of the same height', async () => {
    const short = await screen({ result: { ok: false, text: 'Could not start mybot: x' }, progress: { lines: ['a'], end: { ok: false, text: 'The start failed: x' } } });
    const why = words(30, 'reason');
    const long = await screen({ result: { ok: false, text: `Could not start mybot: ${why}` }, progress: { lines: [`Error: ${words(20, 'log')}`], end: { ok: false, text: `The start failed: ${why}` } } });
    expect(long.flat()).toContain(`Error: ${words(20, 'log')} The start failed: ${why} Could not start mybot: ${why}`);
    expect(long.lines()).toHaveLength(short.lines().length);
    for (const l of long.lines()) expect(l).toHaveLength(79);
    short.close();
    long.close();
  });

  it("keeps a result's own line breaks inside the frame", async () => {
    const s = await screen({ result: { ok: false, text: 'Could not start mybot: one\r\ntwo\nthree' }, progress: null });
    expect(s.body().slice(0, 5)).toEqual(['Start mybot', '', 'Could not start mybot: one', 'two', 'three']);
    expect(s.lines()).toHaveLength(23);
    s.close();
  });

  it('keeps the newest log lines above a long result', async () => {
    const s = await screen({ result: { ok: false, text: `Could not start mybot: ${words(30, 'reason')}` }, progress: { lines: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`), end: { ok: false, text: 'The start failed: x' } } });
    const body = s.body();
    const at = body.indexOf('The start failed: x');
    expect(body.slice(at - 2, at + 2)).toEqual(['line 40', '', 'The start failed: x', '']);
    expect(body.at(-1)).toContain('reason30');
    await s.press(UP);
    expect(s.body().slice(at - 1, at + 2)).toEqual(['line 40', '', '']);
    expect(s.body().at(-1)).toContain('reason30');
    s.close();
  });

  for (const progress of [null, { lines: ['only log line'], end: null }]) {
    it(`scrolls a result longer than the screen, ${progress ? 'with its log' : 'with no log'}`, async () => {
      const s = await screen({ result: { ok: false, text: `Could not start mybot: ${words(200, 'reason')}` }, progress });
      expect(s.flat()).toContain('reason200');
      expect(s.flat()).not.toContain('Could not start mybot');
      expect(s.flat()).toContain('Up/Down Scroll');
      for (let i = 0; i < 40 && !s.flat().includes(progress ? 'only log line' : 'Could not start mybot'); i++) await s.press(UP);
      expect(s.flat()).toContain(`${progress ? 'Start mybot only log line ' : 'Start mybot '}Could not start mybot: reason1 reason2 `);
      expect(s.lines()).toHaveLength(23);
      s.close();
    });
  }

  it('a result that leaves the log no room scrolls with it, so the log stays readable', async () => {
    const s = await screen({ result: { ok: false, text: Array.from({ length: 16 }, (_, i) => `row ${i + 1}`).join('\n') }, progress: { lines: ['first log line', 'second log line'], end: null } });
    expect(s.body().at(-1)).toBe('row 16');
    await s.press(UP);
    await s.press(UP);
    expect(s.body().slice(0, 6)).toEqual(['Start mybot', '', 'first log line', 'second log line', '', 'row 1']);
    s.close();
  });

  it('Up before the log begins does not hold the log above its newest lines', async () => {
    const s = await screen({ result: null, progress: null });
    expect(s.flat()).not.toContain('Scroll');
    for (let i = 0; i < 5; i++) await s.press(UP);
    await s.update({ progress: { lines: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`), end: null } });
    expect(s.body()).toContain('line 40');
    await s.press(UP);
    expect(s.body()).not.toContain('line 40');
    expect(s.body()).toContain('line 39');
    s.close();
  });

  it('NM146 Up while the log has no line yet does not count, so the log opens at its newest lines', async () => {
    const s = await screen({ result: { ok: false, text: 'Could not start mybot: x' }, progress: { lines: [], end: null } });
    for (let i = 0; i < 5; i++) await s.press(UP);
    await s.update({ progress: { lines: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`), end: null } });
    expect(s.body()).toContain('line 40');
    s.close();
  });

  it('NM146 a long result scrolled up without a log goes back to the end when the log begins', async () => {
    const s = await screen({ result: { ok: false, text: `Could not start mybot: ${words(200, 'reason')}` }, progress: null });
    for (let i = 0; i < 3; i++) await s.press(UP);
    expect(s.flat()).not.toContain('reason200');
    await s.update({ progress: { lines: ['line 1'], end: null } });
    expect(s.flat()).toContain('reason200');
    await s.press(UP);
    await s.update({ progress: { lines: ['line 1', 'line 2'], end: null } });
    expect(s.flat()).not.toContain('reason200');
    s.close();
  });

  for (const [what, begun] of [
    ['its first line', { lines: ['line 1'], end: null }],
    ['its end and no line', { lines: [], end: { ok: false, text: 'The start failed: x' } }],
  ] as const) {
    it(`NM180 a long result scrolled up beside a log with nothing in it goes back to the end when the log gets ${what}`, async () => {
      const s = await screen({ result: { ok: false, text: `Could not start mybot: ${words(200, 'reason')}` }, progress: { lines: [], end: null } });
      for (let i = 0; i < 3; i++) await s.press(UP);
      expect(s.flat()).not.toContain('reason200');
      await s.update({ progress: { lines: [...begun.lines], end: begun.end } });
      expect(s.flat()).toContain('reason200');
      s.close();
    });
  }

  it('NM146 Up stops counting at the top, so the first Down moves the view', async () => {
    const s = await screen({ result: { ok: true, text: 'Started mybot.' }, progress: { lines: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`), end: null } });
    for (let i = 0; i < 30; i++) await s.press(UP);
    expect(s.body()[2]).toBe('line 1');
    await s.press('\u001B[B');
    expect(s.body()[2]).toBe('line 2');
    s.close();
  });

  it('offers no scroll keys for a short result with no log', async () => {
    const s = await screen({ result: { ok: false, text: 'Could not start mybot: x' }, progress: null });
    expect(s.flat()).toContain('Esc Back Q Quit');
    expect(s.flat()).not.toContain('Scroll');
    s.close();
  });
});
