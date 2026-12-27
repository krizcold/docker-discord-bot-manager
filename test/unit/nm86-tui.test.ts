import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import * as tui from '../../src/cli/tui/app';
import { Bot } from '../../src/cli/tui/api';
import { lastUpdateText } from '../../src/cli/tui/format';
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

  it('says so when the time of the update cannot be read', async () => {
    const text = 'The update did not start: x.';
    for (const finishedAt of [undefined, 'no date']) {
      expect(lastUpdateText(bot({ lastUpdate: { finishedAt, text } }) as unknown as Bot)).toBe(`at an unknown time: ${text}`);
    }
    expect((await open({ lastUpdate: { text } })).flat).toContain(`Last update at an unknown time: ${text} Version`);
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

  const pressU = async (over: Record<string, unknown>) => {
    const sc = script({
      reply: (method, path) => (method === 'POST' && path === '/api/bots/b1/update' ? ok({ success: true, opId: 'u1' })
        : path === '/api/bots' ? ok(listBody([bot(over)])) : refused(404, { success: false, error: 'Bot not found' })),
    });
    const session = new Session(fakeClient(sc), () => AT);
    await session.refresh();
    const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => AT }));
    await tick();
    for (const k of ['\r', 'u']) {
      view.stdin.write(k);
      await tick();
    }
    const flat = (view.lastFrame() ?? '').split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '')).join(' ').replace(/\s+/g, ' ');
    view.unmount();
    session.stop();
    return { flat, posts: sc.requests.filter((r) => r.method === 'POST').map((r) => r.path) };
  };
  const held = { state: 'unknown' };

  it('U asks on a running bot with changes it may still hold, and says whether the new version is started and what is dropped', async () => {
    const unknown = "The manager can't confirm the bot saved the changes it holds.";
    const off = 'The new version is built but not started, because the bot is Off.';
    const kept = 'The update does not stop or replace the bot that still runs, so the update itself drops nothing.';
    const retry = 'Off is not confirmed, so the manager keeps trying to stop the bot, and that stop drops';
    for (const [maintenance, text] of [
      [{ state: 'maintenance', settled: false, held }, `The bot stays online while the new version is built, then goes offline while it starts. ${unknown} An update recreates the bot and drops any it still holds. Update anyway?`],
      [{ state: 'off', settled: false, held }, `${off} ${unknown} ${kept} ${retry} any it still holds.`],
      [{ state: 'off', settled: false, held: { state: 'no', guilds: 2, files: 1 } }, `${off} The bot reports changes it could not save: 2 guild(s), 1 file(s). ${kept} ${retry} those changes.`],
      [{ state: 'off', settled: true, held }, `${off} ${unknown} ${kept}`],
    ] as const) {
      const { flat, posts } = await pressU({ maintenance });
      expect(flat).toContain(`Update mybot? ${text}`);
      expect(flat.includes('An update recreates the bot')).toBe(maintenance.state === 'maintenance');
      expect(flat.includes('Off is not confirmed')).toBe(maintenance.state === 'off' && !maintenance.settled);
      expect(flat).not.toContain('keeps running');
      expect(posts).toEqual([]);
    }
  });

  it('NM180: the question for a bot whose Off is confirmed ends with what the update drops', () => {
    const off = bot({ status: 'running', maintenance: { state: 'off', settled: true, held } }) as unknown as Bot;
    expect(tui.confirmText('update', off).at(-1)).toBe("The manager can't confirm the bot saved the changes it holds. The update does not stop or replace the bot that still runs, so the update itself drops nothing.");
  });

  it('U sends the Update without a question for a bot that does not run, whatever it is owed', async () => {
    const owed = { op: 'restart', ended: true, wasRunning: true, startedAt: ENDED };
    for (const over of [
      { status: 'stopped', maintenance: { state: 'off', settled: true, held } },
      { status: 'error', lane: owed, maintenance: { state: 'maintenance', settled: true, held } },
      { status: 'error', containersLive: ['app'], maintenance: { state: 'maintenance', settled: true, held } },
      { status: 'stopped', maintenance: { state: 'maintenance', settled: true, held } },
    ]) {
      const { flat, posts } = await pressU(over);
      expect(posts).toEqual(['/api/bots/b1/update']);
      expect(flat).not.toContain('Update mybot?');
    }
  });

  it('the Apply question has an empty line between the question and what happens', () => {
    expect(tui.confirmText('apply', bot() as unknown as Parameters<typeof tui.confirmText>[1])).toEqual([
      'Apply the pending change to mybot?',
      '',
      'The containers of the services the manager built are recreated, and any other container of the app whose definition changed. The bot goes offline while its own container is replaced.',
    ]);
  });

  it('a long text is cut to the free lines, beside a long report, and the rest of the screen stays', async () => {
    columns(80);
    const base = { status: 'starting', lane: { op: 'update', ended: true, wasRunning: true, startedAt: ENDED }, statusCheckedAt: new Date(AT).toISOString() };
    const plain = await open(base);
    const { frame, flat } = await open({ ...base, ...update('not-online', 'word '.repeat(200).trim()), report: { state: 'held', detail: 'crash '.repeat(80).trim(), at: AT } });
    for (const text of ['Bot says held off: crash', 'Fix the cause, then press R Restart. State', 'Last update 2026-12-22 10:05 UTC: word', 'word... Version', 'Web page', 'last checked', 'Update unfinished', 'ended before the manager 2 more lines do not fit: make the window taller.']) expect(flat).toContain(text);
    expect(frame.split('\n').length).toBe(plain.frame.split('\n').length);
  });

  const rows = (frame: string) => frame.split('\n').map((l) => l.slice(2, -2).trimEnd());
  const full = { maintenance: { state: 'maintenance', settled: true, message: 'm '.repeat(400) } };

  it("a terminal too narrow for a held bot's own sentence: the detail is left out whole, and the screen is drawn", async () => {
    columns(40);
    let reads = 0;
    const report = {
      state: 'held', at: AT,
      get detail() {
        if (++reads > 5000) throw new Error('the text is cut without end');
        return 'crash loop';
      },
    };
    const { frame } = await open({ ...full, report });
    expect(rows(frame).slice(1, 7)).toEqual([
      'Name         mybot',
      'Status       running',
      'Bot says     held off. Fix the',
      '             cause, then press R',
      '             Restart.',
      'State        Maintenance',
    ]);
  });

  it('a last update a few characters too long loses only those', async () => {
    columns(80);
    const { frame } = await open({ ...full, ...update('failed', 'x'.repeat(70)) });
    const lines = rows(frame);
    const at = lines.findIndex((l) => l.startsWith('Last update'));
    expect(lines.slice(at - 1, at + 3)).toEqual([
      'Update       none',
      'Last update  2026-12-22 10:05 UTC:',
      `${' '.repeat(13)}${'x'.repeat(59)}...`,
      'Version      Not built yet; its source is not in the source list',
    ]);
  });
});
