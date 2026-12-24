import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import type { Client } from '../../src/cli/client';
import type { ActionKind, ActionResult, Bot } from '../../src/cli/tui/api';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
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
    openWs(onMessage: (msg: { type: string; data: unknown }) => void, onOpen?: () => void) {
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
      m.frame(line('Step 1/4 : FROM node:20-alpine'));
      await vi.advanceTimersByTimeAsync(29 * MINUTE);
      expect(seen.result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(seen.result).toEqual({ ok: null, text: `can't confirm whether mybot ${c.kind}ed: no completion event within 1800 s; it may still be running.` });
      expect(run().progress).toEqual({ lines: ['Step 1/4 : FROM node:20-alpine'], end: null });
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
    m.frame(line('[Start] The apply failed; the previous build keeps running and the new one stays unapplied', 'warning'));
    m.frame(failed('start', 'Error: Build failed: npm ci exited 1'));
    m.endLog();
    m.event('bot:start-failed', { error: 'Error: Build failed: npm ci exited 1' });
    await vi.advanceTimersByTimeAsync(10);
    expect(run().progress).toEqual({
      lines: ['Warning: [Start] The apply failed; the previous build keeps running and the new one stays unapplied'],
      end: { ok: false, text: 'The apply failed: Error: Build failed: npm ci exited 1' },
    });
    expect(seen.result).toEqual({ ok: false, text: 'Could not apply the pending change to mybot: Error: Build failed: npm ci exited 1' });
  });

  it('with no completion event says can\'t confirm at the build\'s limit and gets no end line', async () => {
    const { m, seen, run } = begin('apply');
    await vi.advanceTimersByTimeAsync(10);
    m.frame(status('start'));
    m.frame(line('Step 1/4 : FROM node:20-alpine'));
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect(seen.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(seen.result).toEqual({ ok: null, text: "can't confirm whether the pending change was applied to mybot: no completion event within 1800 s; it may still be running." });
    expect(run().progress).toEqual({ lines: ['Step 1/4 : FROM node:20-alpine'], end: null });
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
        streams: { [LOG]: { frames: [line('Step 1/4 : FROM node:20-alpine'), done(kind, 'stopped')], then: 'end' } },
      });
      const s = new Session(fakeClient(sc), () => 0);
      expect(await s.act(b1, kind)).toEqual({ ok: true, text });
      await pollUntil(() => s.runs.get('b1')?.progress?.end, 20);
      expect(s.runs.get('b1')?.progress).toEqual({ lines: ['Step 1/4 : FROM node:20-alpine'], end: { ok: true, text: end } });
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
      line('[Build] No compose file found, running build first...'), line('Step 1/4 : FROM node:20-alpine'), done('start'),
    ]);
    await v.until('The start finished. Bot status: running.');
    await v.until('Step 1/4 : FROM node:20-alpine');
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
