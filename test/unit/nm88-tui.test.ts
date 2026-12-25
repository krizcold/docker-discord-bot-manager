import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Bot } from '../../src/cli/tui/api';
import { clock, listRow, reportText } from '../../src/cli/tui/format';
import { Session } from '../../src/cli/tui/session';
import { bot, fakeClient, listBody, ok, refused, script } from './m1-fake';

const App = createApp(ink);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const AT = Date.parse('2026-12-22T12:03:10.000Z');

async function open(over: Record<string, unknown>) {
  const sc = script({
    reply: (method, path) => (method === 'GET' && path === '/api/bots' ? ok(listBody([bot(over)])) : refused(404, { success: false, error: 'Bot not found' })),
  });
  const session = new Session(fakeClient(sc), () => AT);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => AT, databaseOptions: { timeZone: 'UTC' } }));
  await tick();
  const list = view.lastFrame() ?? '';
  view.stdin.write('\r');
  await tick();
  const frame = view.lastFrame() ?? '';
  view.unmount();
  return { list, frame, flat: frame.split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '')).join(' ').replace(/\s+/g, ' ') };
}

/** The terminal's width; ink-testing-library has 100 columns and no row count, which the application reads as 24. */
function columns(n: number): void {
  const probe = render(null as never);
  vi.spyOn(Object.getPrototypeOf(probe.stdout), 'columns', 'get').mockReturnValue(n);
  probe.unmount();
}
afterEach(() => { vi.restoreAllMocks(); });

const says = (report: Record<string, unknown>, over: Record<string, unknown> = {}) => reportText(bot({ report: { at: AT, ...report }, ...over }) as unknown as Bot);

describe('NM88: the Bot says field', () => {
  it('4. has the form of each state', () => {
    expect(says({ state: 'online' })).toBe('online');
    expect(says({ state: 'online', detail: 'Left out: poll' })).toBe('online. Left out: poll');
    expect(says({ state: 'starting' })).toBe('starting');
    expect(says({ state: 'waiting', detail: 'the database does not answer' })).toBe('waiting: the database does not answer');
    expect(says({ state: 'waiting' })).toBe('waiting');
    expect(says({ state: 'held', detail: 'it crashed 3 times in 5 minutes. Last error: boom' }))
      .toBe('held off: it crashed 3 times in 5 minutes. Last error: boom. Fix the cause, then press R Restart.');
    expect(says({ state: 'held', detail: 'it crashed.' })).toBe('held off: it crashed. Fix the cause, then press R Restart.');
    expect(says({ state: 'held' })).toBe('held off. Fix the cause, then press R Restart.');
    expect(says({ state: null })).toBe(`can't confirm: its last report was at ${clock(AT)}`);
  });

  it('4. is on the bot screen for each state', async () => {
    expect((await open({ report: { state: 'online', at: AT } })).frame).toMatch(/Bot says\s+online\s/);
    expect((await open({ report: { state: 'waiting', detail: 'the database does not answer', at: AT } })).flat).toContain('Bot says waiting: the database does not answer State');
    expect((await open({ report: { state: 'held', detail: 'it crashed 3 times', at: AT } })).flat).toContain('Bot says held off: it crashed 3 times. Fix the cause, then press R Restart. State');
    expect((await open({ report: { state: null, at: AT } })).flat).toContain(`Bot says can't confirm: its last report was at ${clock(AT)} State`);
  });

  it('4. a bot that never reported, and a stopped bot, have the screen and the row they have without a report', async () => {
    const plain = await open({});
    expect(plain.frame).not.toContain('Bot says');
    const reported = await open({ report: { state: 'online', at: AT } });
    const without = (frame: string) => frame.split('\n').filter((l) => !l.includes('Bot says') && !/^\|\s*\|$/.test(l));
    expect(without(reported.frame)).toEqual(without(plain.frame));
    const stopped = await open({ status: 'stopped' });
    const stoppedReported = await open({ status: 'stopped', report: { state: 'held', detail: 'x', at: AT } });
    expect(stoppedReported).toEqual(stopped);
  });

  it('4. a detail with control characters, line breaks and escape sequences stays on one line of plain text', async () => {
    const detail = 'a\u001b[2Jb\r\nc\u0000\u009bd\u2028e\u202ef\tg';
    expect(says({ state: 'waiting', detail })).toBe('waiting: a [2Jb c d e f g');
    const { frame } = await open({ report: { state: 'waiting', detail, at: AT } });
    expect(frame).toContain('waiting: a [2Jb c d e f g');
    const plain = await open({ report: { state: 'waiting', detail: 'x', at: AT } });
    expect(frame.split('\n').length).toBe(plain.frame.split('\n').length);
  });

  it('4. a detail loses the spaces, line breaks and control characters at its ends, and one of nothing else is no detail', () => {
    const esc = String.fromCharCode(27);
    expect(says({ state: 'waiting', detail: ` ${esc} the database does not answer\r\n` })).toBe('waiting: the database does not answer');
    expect(says({ state: 'held', detail: ' \n' })).toBe('held off. Fix the cause, then press R Restart.');
  });

  it('4. a detail as long as the room is whole, a longer one is cut with no space before the dots, and without room it is left out', () => {
    const cut = (max: number) => reportText(bot({ report: { state: 'waiting', detail: 'one two', at: AT } }) as unknown as Bot, max);
    expect(cut(7)).toBe('waiting: one two');
    expect(cut(6)).toBe('waiting: one tw...');
    expect(cut(4)).toBe('waiting: one...');
    expect(cut(0)).toBe('waiting');
  });

  it('4. a long detail is cut to the free lines, so the rest of the screen stays', async () => {
    columns(80);
    const base = { fleetDb: { containerName: 'c' }, lane: { op: 'update', interrupted: true, startedAt: '2026-12-22T11:00:00.000Z' }, statusCheckedAt: new Date(AT).toISOString() };
    const plain = await open(base);
    for (const detail of ['word '.repeat(100).trim(), 'x'.repeat(500), '\u{1f600}'.repeat(250)]) {
      for (const state of ['held', 'waiting', 'online']) {
        const { frame, flat } = await open({ ...base, report: { state, detail, at: AT } });
        for (const text of ['Web page', 'last checked', 'Update unfinished', 'did not finish before the manager last restarted.', '...']) expect(flat).toContain(text);
        if (state === 'held') expect(flat).toContain('... Fix the cause, then press R Restart. State');
        expect(frame).not.toMatch(/\p{Cs}/u);
        expect(frame.split('\n').length).toBe(plain.frame.split('\n').length);
      }
    }
  });

  it('4. a detail of wide characters takes the lines of an ASCII detail of the same length', async () => {
    columns(80);
    const plain = await open({ report: { state: 'held', detail: 'x'.repeat(250), at: AT } });
    const wide = await open({ report: { state: 'held', detail: String.fromCharCode(0x6f22).repeat(250), at: AT } });
    expect(wide.frame.split('\n').length).toBe(plain.frame.split('\n').length);
    expect(wide.flat).toContain('Web page');
  });

  it('4. a detail keeps a Latin letter with an accent and replaces a wide character', () => {
    const e = String.fromCharCode(0xe9), wide = String.fromCharCode(0x6f22);
    expect(says({ state: 'online', detail: `Left out: canci${e}n ${wide}` })).toBe(`online. Left out: canci${e}n ?`);
  });

  it('4. a long detail that fits is whole, and keeps two lines on a full screen', async () => {
    columns(80);
    const detail = `${'word '.repeat(60)}end`;
    expect((await open({ report: { state: 'held', detail, at: AT } })).flat).toContain(`Bot says held off: ${detail}. Fix the cause, then press R Restart. State`);
    const full = await open({ report: { state: 'held', detail, at: AT }, maintenance: { state: 'maintenance', settled: true, message: 'm '.repeat(400) } });
    const at = full.frame.split('\n').findIndex((l) => l.includes('Bot says'));
    expect(full.frame.split('\n')[at + 2]).toMatch(/^\| State /);
    expect(full.flat).toMatch(/Bot says held off: word .*\.\.\. Fix the cause, then press R Restart\. State/);
  });
});

describe('NM88: the Status column', () => {
  const row = (over: Record<string, unknown>) => listRow(bot(over) as unknown as Bot, false, AT, 100);
  const status = (over: Record<string, unknown>) => row(over).trim().split(/\s{2,}/)[1];

  it('4. says waiting or held off for a running bot in that state', async () => {
    expect(status({ report: { state: 'waiting', at: AT } })).toBe('waiting');
    expect(status({ report: { state: 'held', at: AT } })).toBe('held off');
    expect((await open({ report: { state: 'held', at: AT } })).list).toContain('held off');
  });

  it('4. says what it says without a report otherwise', () => {
    const waiting = { state: 'waiting', at: AT };
    for (const over of [{ status: 'stopped' }, { status: 'error' }, { activeOp: 'build' }]) expect(row({ ...over, report: waiting })).toBe(row(over));
    for (const state of ['online', 'starting', null]) expect(row({ report: { state, at: AT } })).toBe(row({}));
  });
});
