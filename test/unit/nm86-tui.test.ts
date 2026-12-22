import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import * as tui from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { bot, fakeClient, listBody, ok, refused, script } from './m1-fake';

const App = tui.createApp(ink);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const AT = Date.parse('2026-12-22T12:03:10.000Z');
const ENDED = '2026-12-22T10:05:00.000Z';

async function open(over: Record<string, unknown>) {
  const sc = script({
    reply: (method, path) => (method === 'GET' && path === '/api/bots' ? ok(listBody([bot(over)])) : refused(404, { success: false, error: 'Bot not found' })),
  });
  const session = new Session(fakeClient(sc), () => AT);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => AT, databaseOptions: { timeZone: 'UTC' } }));
  await tick();
  view.stdin.write('\r');
  await tick();
  const frame = view.lastFrame() ?? '';
  view.unmount();
  return { frame, flat: frame.split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '')).join(' ').replace(/\s+/g, ' ') };
}
function columns(n: number): void {
  const probe = render(null as never);
  vi.spyOn(Object.getPrototypeOf(probe.stdout), 'columns', 'get').mockReturnValue(n);
  probe.unmount();
}
afterEach(() => { vi.restoreAllMocks(); });

const update = (result: string, text: string) => ({ lastUpdate: { id: 'u1', result, startedAt: '2026-12-22T10:00:00.000Z', finishedAt: ENDED, text } });

describe('NM86: the Last update field', () => {
  it('has the outcome and its time, once', async () => {
    const done = 'Updated to 3f2b8c1 on 2026-12-22 10:05 UTC. Left out: poll.';
    expect((await open(update('updated', done))).flat).toContain(`Last update ${done} Version`);
    for (const [result, text] of [
      ['updated', 'Built 3f2b8c1. The bot is stopped, as it was before. The new version starts with the next Start.'],
      ['failed', 'The update did not start: the source could not be fetched (no route). Nothing was changed.'],
      ['not-online', "The new version 3f2b8c1 was started but did not come online (it crashed 3 times). The bot's container runs. Push a fix, then press Update."],
    ]) {
      expect((await open(update(result, text))).flat).toContain(`Last update 2026-12-22 10:05 UTC: ${text} Version`);
    }
  });

  it('is there for a stopped bot too', async () => {
    expect((await open({ status: 'stopped', ...update('failed', 'The update did not start: x.') })).flat).toContain('Last update 2026-12-22 10:05 UTC: The update did not start: x. Version');
  });

  it('a bot with no update yet has the screen it has today', async () => {
    const plain = await open({});
    expect(plain.frame).not.toContain('Last update');
    const updated = await open(update('failed', 'x.'));
    const without = (frame: string) => frame.split('\n').filter((l) => !l.includes('Last update') && !/^\|\s*\|$/.test(l));
    expect(without(updated.frame)).toEqual(without(plain.frame));
  });

  it('a text of several lines, with control characters, is one field of plain text', async () => {
    const { flat } = await open(update('failed', `The update failed. a${String.fromCharCode(27)}[2Jb\nsrc/x.ts(1,2): error TS1 ${String.fromCharCode(0x6f22)}`));
    expect(flat).toContain('The update failed. a [2Jb src/x.ts(1,2): error TS1 ? Version');
  });

  it('a lane that runs again after a restart of the manager is not called unfinished meanwhile', async () => {
    const cut = { lane: { op: 'update', interrupted: true, wasRunning: true, startedAt: ENDED } };
    expect((await open({ ...cut, activeOp: 'update' })).flat).not.toContain('Update unfinished');
    expect((await open({ ...cut, activeOp: null })).flat).toContain('Update unfinished');
  });

  it('the Update question says whether the bot stays online, goes offline or is started', () => {
    const asks = (over: Record<string, unknown>) => tui.confirmText('update', bot(over) as unknown as Parameters<typeof tui.confirmText>[1]);
    const owed = { op: 'restart', ended: true, wasRunning: true, startedAt: ENDED };
    const runs = 'The bot stays online while the new version is built, then goes offline while it starts.';
    const down = 'The new version is built; the bot is not started.';
    expect(asks({})).toEqual(['Update mybot?', '', runs]);
    const either = "The new version is built first. If the bot runs, it stays online meanwhile, then goes offline while the new version starts. If only other containers of it run, the bot is not started.";
    expect(asks({ status: 'error', containersLive: ['app'] })[2]).toBe(either);
    expect(asks({ status: 'error', containersLive: ['redis'] })[2]).toBe(either);
    expect(asks({ status: 'starting', containersLive: ['app'] })[2]).toBe(either);
    expect(asks({ status: 'error', containersLive: ['redis'], lane: owed })[2]).toBe('The new version is built, then the bot is started.');
    expect(asks({ status: 'error', containersLive: ['redis'], maintenance: { state: 'off', settled: true } })[2]).toBe(down);
    expect(asks({ status: 'stopped' })[2]).toBe(down);
    expect(asks({ status: 'error', lane: owed })[2]).toBe('The new version is built, then the bot is started.');
    expect(asks({ status: 'stopped', lane: owed, maintenance: { state: 'off', settled: true } })[2]).toBe(down);
  });

  it('a long text is cut to the free lines, beside a long report, and the rest of the screen stays', async () => {
    columns(80);
    const base = { status: 'starting', lane: { op: 'update', ended: true, wasRunning: true, startedAt: ENDED }, statusCheckedAt: new Date(AT).toISOString() };
    const plain = await open(base);
    const { frame, flat } = await open({ ...base, ...update('not-online', 'word '.repeat(200).trim()), report: { state: 'held', detail: 'crash '.repeat(80).trim(), at: AT } });
    for (const text of ['Bot says held off: crash', 'Fix the cause, then press R Restart. State', 'Last update 2026-12-22 10:05 UTC: word', 'word... Version', 'Web page', 'last checked', 'Update unfinished', 'ended before the manager could confirm that the bot runs']) expect(flat).toContain(text);
    expect(frame.split('\n').length).toBe(plain.frame.split('\n').length);
  });
});
