import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { Bot } from '../../src/cli/tui/api';
import { hasDatabaseScreen, keptDataLines, keptOpenLineText, keptOutcome } from '../../src/cli/tui/dbtext';
import { botList, fake, Fake, noAnswer, ok, refused } from './m2-fake';
import { botRow } from './m3-fake';

const App = createApp(ink);
vi.setConfig({ testTimeout: 20_000 });
const DOWN = '\u001B[B';
const ENTER = '\r';
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function start(f: Fake) {
  const session = new Session(f.client, () => 0);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0, databaseOptions: { timeZone: 'UTC' } }));
  await tick();
  const frame = () => (view.lastFrame() ?? '').split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '').trimEnd()).join('\n');
  const flat = () => frame().replace(/\s+/g, ' ');
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    for (let i = 0; i < 100 && !flat().includes(text); i++) await tick(20);
    expect(flat()).toContain(text);
  };
  return { ...view, session, frame, flat, press, until };
}

const keyBar = (frame: string) => frame.split('\n').slice(-3, -1).join('  ');
const bodiesOf = (f: Fake, method: string, path: string) => f.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);

const SET = { id: '2026-11-20T10-00-00Z', keptAt: '2026-11-20T10:00:00.000Z', by: 'new-start', folder: '/data/b1/data.kept-2026-11-20T10-00-00Z', db: { volume: 'b1-pg-kept' } };
const DATE = '2026-11-20 10:00 UTC';

function botFake(over: Record<string, unknown>) {
  let row = botRow({ status: 'stopped', keptSets: [SET], ...over });
  const f = fake().on('GET', '/api/bots', () => botList([row]));
  return { f, set: (next: Record<string, unknown>) => { row = { ...row, ...next }; } };
}

async function openActions(f: Fake) {
  const v = await start(f);
  await v.press(ENTER);
  expect(keyBar(v.frame())).toContain('D Database');
  await v.press('d');
  await v.until('Kept data');
  await v.press('a');
  await v.until('Actions: mybot');
  return v;
}

describe('m8 1c: G3, kept data on the Database screen', () => {
  it('offers D for a bot with only kept sets, and shows the Kept data section', async () => {
    const { f } = botFake({});
    const v = await start(f);
    await v.press(ENTER);
    expect(keyBar(v.frame())).toContain('D Database');
    await v.press('d');
    await v.until('Kept data');
    expect(v.flat()).toContain(`${DATE}, set aside by Start on a new database: database volume b1-pg-kept, data folder /data/b1/data.kept-2026-11-20T10-00-00Z`);
    expect(keyBar(v.frame())).toContain('A Actions');
    v.unmount();
  });

  it('Put back asks Y with the page question, then sends POST put-back { reverse: false }', async () => {
    const { f, set } = botFake({});
    f.on('POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`, () => {
      set({ keptSets: [], keptLast: { op: 'put-back', set: SET.id, outcome: 'done', text: 'Put back done.', at: SET.id } });
      return ok({ success: true, text: `Put back the kept data of ${DATE}. The bot stays Off.` });
    });
    const v = await openActions(f);
    expect(v.flat()).toContain(`> Put back the kept data of ${DATE}`);
    await v.press(ENTER);
    await v.until(`Put back the kept data of ${DATE}?`);
    expect(v.flat()).toContain('What is in use now is kept the same way, and the kept database and folder are used again. The bot stays Off.');
    expect(f.paths()).not.toContain(`POST /api/bots/b1/fleet-db/kept/${SET.id}/put-back`);
    await v.press('y');
    await v.until(`Put back the kept data of ${DATE}. The bot stays Off.`);
    expect(bodiesOf(f, 'POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`)).toEqual([{ reverse: false }]);
    v.unmount();
  });

  it('Delete asks Y, sends POST delete { again: false }, and a refusal shows the route error', async () => {
    const { f } = botFake({});
    f.on('POST', `/api/bots/b1/fleet-db/kept/${SET.id}/delete`, refused(409, { success: false, error: 'The kept volume b1-pg-kept is mounted by other; nothing was deleted' }));
    const v = await openActions(f);
    await v.press(DOWN, ENTER);
    await v.until(`Delete the kept data of ${DATE}?`);
    expect(v.flat()).toContain('Only then are the volume and the folder removed.');
    await v.press('y');
    await v.until('The kept volume b1-pg-kept is mounted by other; nothing was deleted');
    expect(bodiesOf(f, 'POST', `/api/bots/b1/fleet-db/kept/${SET.id}/delete`)).toEqual([{ again: false }]);
    v.unmount();
  });

  it('another key cancels and sends nothing', async () => {
    const { f } = botFake({});
    const v = await openActions(f);
    await v.press(DOWN, ENTER);
    await v.until(`Delete the kept data of ${DATE}?`);
    await v.press('n');
    await v.until('Cancelled: nothing was sent.');
    expect(f.paths().filter((p) => p.startsWith('POST'))).toEqual([]);
    v.unmount();
  });

  it('an open Delete shows its line and offers Run it again and Keep it; Keep it asks Y and sends POST abandon', async () => {
    const rec = { op: 'delete', set: SET.id, step: 'dumped', parts: ['db', 'folder'] };
    const { f, set } = botFake({ keptOp: rec });
    f.on('POST', '/api/bots/b1/fleet-db/kept/abandon', () => {
      set({ keptOp: null });
      return ok({ success: true, text: `Kept: the kept data of ${DATE} was not deleted.` });
    });
    const v = await start(f);
    await v.press(ENTER, 'd');
    await v.until('Kept data');
    expect(v.flat()).toContain('Delete has not finished: it runs now, or the manager restarted while it ran. Done so far: the kept database was copied to a scratch volume, the copy was dumped. Run it again to go on, or Keep it to stop here.');
    await v.press('a');
    await v.until(`> Run it again: Delete of the kept data of ${DATE}`);
    expect(v.flat()).toContain(`Keep it: stop the Delete of the kept data of ${DATE}`);
    await v.press(DOWN, ENTER);
    await v.until(`Stop the Delete of the kept data of ${DATE} (Keep it)?`);
    await v.press('y');
    await v.until(`Kept: the kept data of ${DATE} was not deleted.`);
    expect(bodiesOf(f, 'POST', '/api/bots/b1/fleet-db/kept/abandon')).toEqual([{}]);
    v.unmount();
  });

  it('Run it again on an open Delete sends { again: true }', async () => {
    const { f } = botFake({ keptOp: { op: 'delete', set: SET.id, step: 'recorded', parts: ['db'] } });
    f.on('POST', `/api/bots/b1/fleet-db/kept/${SET.id}/delete`, ok({ success: true, text: 'Deleted.' }));
    const v = await start(f);
    await v.press(ENTER, 'd');
    await v.until('Kept data');
    await v.press('a', ENTER);
    await v.until(`Run the Delete of the kept data of ${DATE} again?`);
    await v.press('y');
    await v.until('Deleted.');
    expect(bodiesOf(f, 'POST', `/api/bots/b1/fleet-db/kept/${SET.id}/delete`)).toEqual([{ again: true }]);
    v.unmount();
  });

  it('Start on a new database asks Y with the page question and sends POST new-start {}', async () => {
    const { f } = botFake({
      keptSets: [], appHooks: true, dataPlace: 'outside', keptStartVariant: 'folder', maintenance: { state: 'off', settled: true },
    });
    f.on('POST', '/api/bots/b1/fleet-db/new-start', ok({ success: true, text: 'Started on a new database.', warning: 'The old folder could not be read.' }));
    const v = await start(f);
    await v.press(ENTER, 'd');
    await v.until('Kept data');
    await v.press('a');
    await v.until('> Start on a new database');
    await v.press(ENTER);
    await v.until('Start on a new database?');
    expect(v.flat()).toContain("The bot's data folder is kept as it is, under a new name, and its database is not changed. The bot gets a new data folder that holds maintenance.json so its next start is a maintenance boot.");
    await v.press('y');
    await v.until('Started on a new database. The old folder could not be read.');
    expect(bodiesOf(f, 'POST', '/api/bots/b1/fleet-db/new-start')).toEqual([{}]);
    v.unmount();
  });

  it('the reverse of an open Start on a new database sends put-back { reverse: true }', async () => {
    const { f } = botFake({ keptSets: [], keptOp: { op: 'new-start', set: SET.id, step: 'swapped', parts: ['folder'] } });
    f.on('POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`, ok({ success: false, error: 'Put back needs the bot Off' }));
    const v = await start(f);
    await v.press(ENTER, 'd');
    await v.until('Kept data');
    await v.press('a', DOWN);
    await v.until(`> Put back the kept data of ${DATE} (reverses the open Start on a new database)`);
    await v.press(ENTER);
    await v.until(`Put back the kept data of ${DATE}?`);
    await v.press('y');
    await v.until('Put back needs the bot Off');
    expect(bodiesOf(f, 'POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`)).toEqual([{ reverse: true }]);
    v.unmount();
  });

  it('Run it again on a stopped reverse of a Start on a new database goes on with put-back { reverse: false }, not new-start', async () => {
    const { f } = botFake({ keptSets: [], keptOp: { op: 'new-start', undo: true, set: SET.id, step: 'db-out', parts: ['db', 'folder'], lastError: 'x' } });
    f.on('POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`, ok({ success: true, text: 'Went back to the earlier data.' }));
    const v = await start(f);
    await v.press(ENTER, 'd');
    await v.until('Kept data');
    await v.press('a');
    await v.until(`> Run it again: Put back of the kept data of ${DATE}`);
    expect(v.flat()).not.toContain('Run it again: Start on a new database');
    await v.press(ENTER);
    await v.until(`Run the Put back of the kept data of ${DATE} again?`);
    await v.press('y');
    await v.until('Went back to the earlier data.');
    expect(bodiesOf(f, 'POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`)).toEqual([{ reverse: false }]);
    expect(f.paths()).not.toContain('POST /api/bots/b1/fleet-db/new-start');
    v.unmount();
  });

  it('Run it again on an open Put back names the set it puts back, not the set put aside', async () => {
    const ASIDE = '2026-11-27T09-00-00Z';
    const { f } = botFake({ keptSets: [], keptOp: { op: 'put-back', set: SET.id, asideSet: ASIDE, step: 'swapped', parts: ['db', 'folder'], lastError: 'x' } });
    f.on('POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`, ok({ success: true, text: 'Put back done.' }));
    const v = await start(f);
    await v.press(ENTER, 'd');
    await v.until('Kept data');
    await v.press('a');
    await v.until(`> Run it again: Put back of the kept data of ${DATE}`);
    expect(v.flat()).toContain('Put back the kept data of 2026-11-27 09:00 UTC (reverses the open Put back)');
    await v.press(ENTER);
    await v.until(`Run the Put back of the kept data of ${DATE} again?`);
    expect(v.flat()).not.toContain('Run the Put back of the kept data of 2026-11-27 09:00 UTC again?');
    await v.press('y');
    await v.until('Put back done.');
    expect(bodiesOf(f, 'POST', `/api/bots/b1/fleet-db/kept/${SET.id}/put-back`)).toEqual([{ reverse: false }]);
    v.unmount();
  });
});

describe('m8 1c: the kept texts', () => {
  const b = (over: Partial<Bot>): Bot => ({ id: 'b1', ...over });

  it('hasDatabaseScreen is true for kept sets or an open record alone', () => {
    expect(hasDatabaseScreen(b({}))).toBe(false);
    expect(hasDatabaseScreen(b({ keptSets: [SET] }))).toBe(true);
    expect(hasDatabaseScreen(b({ keptOp: { op: 'delete', set: SET.id } }))).toBe(true);
    expect(hasDatabaseScreen(b({ keptSets: [] }))).toBe(false);
  });

  it('shows the last outcome only with no record open, as an error when it failed', () => {
    const last = { op: 'delete', set: SET.id, outcome: 'failed' as const, text: 'The dump failed.', at: '2026-11-21T08-30-00Z' };
    expect(keptDataLines(b({ keptLast: last }))).toEqual([{ text: 'Last, at 2026-11-21 08:30 UTC: The dump failed.', error: true }]);
    expect(keptDataLines(b({ keptLast: last, keptOp: { op: 'delete', set: SET.id, lastError: 'The kept volume is in use; nothing was deleted' } })))
      .toEqual([{ text: 'The kept volume is in use; nothing was deleted', error: true }]);
  });

  it('words a stopped Start on a new database whose folder was gone', () => {
    expect(keptOpenLineText({ op: 'new-start', set: SET.id, step: 'recorded', parts: ['db', 'folder'], lastError: 'the data folder is missing', folderGone: true }))
      .toBe('Start on a new database stopped before it finished: the data folder is missing. Done so far: nothing. Run it again to go on, or Put back to return to the earlier database; the data folder stays missing. Until one of them finishes, the bot stays stopped and Start is refused.');
  });

  it("says can't confirm when the manager gave no answer", () => {
    expect(keptOutcome('Delete', `Delete of the kept data of ${DATE}`, { ok: null, text: noAnswer().message }))
      .toEqual({ ok: null, text: `No answer from the manager (connect ECONNREFUSED 127.0.0.1:8080); the Delete of the kept data of ${DATE} may still be running. Read the Kept data lines again before trying again.` });
  });
});
