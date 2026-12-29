import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { bot, FakeScript, fakeClient, listBody, nextOpId, ok, refused, Reply, script } from './m1-fake';

const App = createApp(ink);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function oneBot(over: Record<string, unknown>) {
  return script({
    reply: (method, path) => {
      if (method === 'GET' && path === '/api/bots') return ok(listBody([bot(over)]));
      if (method === 'POST' && path === '/api/bots/b1/stop') return ok({ success: true, bot: bot({ ...over, status: 'stopped', containersLive: [] }) });
      if (method === 'POST' && path === '/api/bots/b1/start') return ok({ success: true, message: 'Starting bot', opId: nextOpId() });
      return refused(404, { success: false, error: 'Bot not found' });
    },
  });
}

async function start(sc: FakeScript) {
  const session = new Session(fakeClient(sc), () => 0);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0, databaseOptions: { timeZone: 'UTC' } }));
  await tick();
  const frame = () => (view.lastFrame() ?? '').split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '').trimEnd()).join('\n');
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    for (let i = 0; i < 100 && !frame().replace(/\s+/g, ' ').includes(text); i++) await tick(20);
    expect(frame().replace(/\s+/g, ' ')).toContain(text);
  };
  return { ...view, frame, press, until };
}

const keyBar = (frame: string) => frame.split('\n').slice(-3, -1).join('  ');

describe('m8 fix: Stop on a bot that is not running while docker runs its containers', () => {
  it('offers S Stop, asks naming the containers, and Y sends POST stop', async () => {
    const sc = oneBot({ status: 'stopped', hasBeenStarted: true, containersLive: ['bot', 'db'] });
    const v = await start(sc);
    await v.press('\r');
    expect(keyBar(v.frame())).toMatch(/^S Stop {2}R Restart/);
    await v.press('s');
    await v.until('Stop mybot?');
    await v.until("Docker still runs bot, db for this bot; Stop takes the bot's containers down.");
    await v.press('y');
    await v.until('mybot');
    for (let i = 0; i < 50 && !sc.requests.some((r) => r.method === 'POST'); i++) await tick(20);
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/stop' }]);
    v.unmount();
  });

  it('keeps S Start for a bot that is not running with no running containers', async () => {
    for (const containersLive of [[], null, undefined]) {
      const sc = oneBot({ status: 'stopped', hasBeenStarted: true, containersLive });
      const v = await start(sc);
      await v.press('\r');
      expect(keyBar(v.frame())).toMatch(/^S Start {2}R Restart/);
      await v.press('s');
      for (let i = 0; i < 50 && !sc.requests.some((r) => r.method === 'POST'); i++) await tick(20);
      expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/start' }]);
      v.unmount();
    }
  });

  it('offers S Stop on an error bot when docker runs only a sibling service', async () => {
    const sc = oneBot({ status: 'error', hasBeenStarted: true, containersLive: ['redis'] });
    const v = await start(sc);
    await v.press('\r');
    expect(keyBar(v.frame())).toMatch(/^S Stop {2}R Restart/);
    await v.press('s');
    await v.until("Docker still runs redis for this bot; Stop takes the bot's containers down.");
    await v.press('y');
    for (let i = 0; i < 50 && !sc.requests.some((r) => r.method === 'POST'); i++) await tick(20);
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/stop' }]);
    v.unmount();
  });

  it('M10-12 17: has the tick only for a bot with a database', async () => {
    const TICK = '[ ] Also stop its database: nothing is backed up until the bot is started';
    for (const [over, shown] of [[{}, false], [{ fleetDb: { containerName: 'db' } }, true], [{ fleetDbReplica: { slot: 's' } }, true]] as const) {
      const v = await start(oneBot({ status: 'stopped', hasBeenStarted: true, containersLive: ['redis'], ...over }));
      await v.press('\r', 's');
      await v.until("Stop takes the bot's containers down.");
      expect(v.frame().replace(/\s+/g, ' ').includes(TICK)).toBe(shown);
      expect(keyBar(v.frame()).includes('Space Database on/off')).toBe(shown);
      await v.press('n');
      await v.press('r');
      await v.until('Restart mybot?');
      expect(v.frame()).not.toContain('Also stop its database');
      v.unmount();
    }
  });

  it('asks the plain Stop question on a running or starting bot with live containers', async () => {
    for (const status of ['running', 'starting']) {
      const sc = oneBot({ status, hasBeenStarted: true, containersLive: ['bot', 'db'] });
      const v = await start(sc);
      await v.press('\r');
      expect(keyBar(v.frame())).toMatch(/^S Stop {2}R Restart/);
      await v.press('s');
      await v.until('The bot goes offline until it is started again.');
      expect(v.frame()).not.toContain('Docker still runs');
      v.unmount();
    }
  });
});

describe('M10-12D: Z Stop database', () => {
  const MAIN = { fleetDb: { containerName: 'db' } };
  const COPY = { fleetDbReplica: { slot: 's' } };
  const DOWN = { status: 'stopped', hasBeenStarted: true, containersLive: [], databaseUp: true };
  const BACKED = 'Nothing is backed up until the bot is started.';
  const flat = (frame: string) => frame.replace(/\s+/g, ' ');

  /** One bot whose list row and whose answer to the stop can change while the program runs. */
  function live(row: Record<string, unknown>, answer: () => Reply | Promise<Reply> = () => ok({ success: true })) {
    const now = { row };
    const sc = script({
      reply: (method, path) => {
        if (method === 'GET' && path === '/api/bots') return ok(listBody([bot(now.row)]));
        if (method === 'POST' && path === '/api/bots/b1/stop') return answer();
        if (method === 'POST' && path === '/api/bots/b1/start') return ok({ success: true, message: 'Starting bot', opId: nextOpId() });
        return refused(404, { success: false, error: 'Bot not found' });
      },
    });
    return { sc, now };
  }

  it.each<[string, Record<string, unknown>, unknown, string]>([
    ['a main', MAIN, true, `mybot does not run, but its database does. Stop its database too? ${BACKED}`],
    ['a main that loops', MAIN, 'restarting', `mybot does not run; docker keeps restarting its database. Stop its database too? ${BACKED}`],
    ['a paused main', MAIN, 'paused', `mybot does not run; its database is paused in docker. Stop its database too? ${BACKED}`],
    ['a copy', COPY, true, `mybot does not run, but its copy of the database does. Stop its copy of the database too? ${BACKED}`],
    ['a copy that loops', COPY, 'restarting', `mybot does not run; docker keeps restarting its copy of the database. Stop its copy of the database too? ${BACKED}`],
    ['both', { ...MAIN, ...COPY }, 'paused', `mybot does not run, but a database of it does. Stop its databases too? ${BACKED}`],
  ])('77. is offered behind S Start for %s of a stopped, an error and an Off bot, and asks', async (_name, database, databaseUp, question) => {
    for (const over of [{ status: 'stopped' }, { status: 'error' }, { status: 'stopped', maintenance: { state: 'off', settled: true } }]) {
      const v = await start(live({ ...DOWN, ...database, databaseUp, ...over }).sc);
      await v.press('\r');
      expect(keyBar(v.frame())).toMatch(/^S Start {2}Z Stop database {2}R Restart/);
      await v.press('z');
      await v.until(question);
      expect(keyBar(v.frame())).toContain('Y Stop database  any other key Cancel');
      v.unmount();
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['the database is stopped', { databaseUp: false }], ['docker did not say', { databaseUp: null }], ['an older answer', { databaseUp: undefined }], ['the bot has no database', { fleetDb: null }],
    ['the bot runs', { status: 'running' }], ['80. the bot runs in Maintenance', { status: 'running', maintenance: { state: 'maintenance', settled: true } }],
    ['a part of it runs', { containersLive: ['redis'] }], ['an operation runs', { activeOp: 'db-image' }],
  ])('77. is absent and does nothing when %s', async (_name, over) => {
    const { sc } = live({ ...DOWN, ...MAIN, ...over });
    const v = await start(sc);
    await v.press('\r');
    expect(keyBar(v.frame())).toMatch('status' in over || 'containersLive' in over ? /S Stop {2}R Restart/ : /S Start {2}R Restart/);
    expect(keyBar(v.frame())).not.toContain('Z ');
    await v.press('z', 'y');
    expect(sc.bodies).toEqual([]);
    expect(flat(v.frame())).not.toContain('Stop its database too?');
    if ('status' in over) {
      await v.press('s');
      await v.until('[ ] Also stop its database');
    }
    v.unmount();
  });

  it.each([['A in Maintenance', 'a', { status: 'running', pendingApply: true, maintenance: { state: 'maintenance', settled: true } }, { apply: true }],
    ['S from Off', 's', { ...DOWN, maintenance: { state: 'off', settled: true } }, undefined]] as const)('M10-12 36: %s sends the start route its body', async (_name, key, over, body) => {
    const { sc } = live({ hasBeenStarted: true, ...over });
    const v = await start(sc);
    await v.press('\r', key);
    if (key === 'a') {
      await tick(50);
      if (sc.bodies.length === 0) await v.press('y');
    }
    for (let i = 0; i < 50 && sc.bodies.length === 0; i++) await tick(20);
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/start' }]);
    expect(sc.bodies).toEqual([body]);
    v.unmount();
  });

  it('78. Y sends both fields once, and is not offered while the stop runs', async () => {
    let end = (_r: Reply) => {};
    const { sc, now } = live({ ...DOWN, ...MAIN }, () => new Promise<Reply>((r) => { end = r; }));
    const v = await start(sc);
    await v.press('\r', 'z');
    await v.until('Stop its database too?');
    await v.press('y');
    await v.until('Stop the database of mybot Asked the manager to stop the database of mybot; waiting for the answer.');
    await v.press('\x1b');
    await v.until('Name mybot');
    expect(keyBar(v.frame())).not.toContain('Z Stop database');
    await v.press('z', 'y');
    expect(sc.bodies).toEqual([{ database: true, botStopped: true }]);
    now.row = { ...DOWN, ...MAIN, databaseUp: false };
    end(ok({ success: true, bot: bot(now.row) }));
    await v.until('Stopped the database of mybot.');
    await v.until('S Start R Restart');
    expect(keyBar(v.frame())).not.toContain('Z ');
    v.unmount();
  });

  it.each<[Record<string, unknown>, string]>([[MAIN, 'the database of mybot was'], [COPY, 'the copy of the database of mybot was'], [{ ...MAIN, ...COPY }, 'the databases of mybot were']])('78. another key cancels and says so (%j)', async (database, what) => {
    const { sc } = live({ ...DOWN, ...database });
    const v = await start(sc);
    await v.press('\r', 'z', 'n');
    await v.until(`Cancelled: ${what} not stopped.`);
    expect(sc.bodies).toEqual([]);
    v.unmount();
  });

  it.each<[string, Reply, string, boolean]>([
    ['end 2', refused(400, { success: false, error: 'Its database could not be stopped: its container db still runs' }), 'mybot: Its database could not be stopped: its container db still runs', true],
    ['end 3', refused(400, { success: false, error: "Can't confirm that its database is stopped: docker did not answer" }), "mybot: Can't confirm that its database is stopped: docker did not answer", false],
    ['end 4', refused(400, { success: false, error: 'Docker did not say whether its database runs, so nothing was stopped' }), 'mybot: Docker did not say whether its database runs, so nothing was stopped', false],
    ['end 5', refused(400, { success: false, error: 'The bot and its database are stopped already' }), 'mybot: The bot and its database are stopped already', false],
    ['a 409', refused(409, { success: false, error: "Operation 'db-image' already in progress" }), "mybot: Operation 'db-image' already in progress", true],
    ['no answer', new Error('timeout'), "can't confirm whether the database of mybot stopped: the manager did not answer (timeout).", true],
  ])('79. %s is shown in the words of the manager', async (name, answer, text, stays) => {
    const { sc, now } = live({ ...DOWN, ...MAIN }, () => answer);
    const v = await start(sc);
    await v.press('\r', 'z');
    if (!stays) now.row = { ...DOWN, ...MAIN, databaseUp: name === 'end 5' ? false : null };
    await v.press('y');
    await v.until(text);
    expect(flat(v.frame())).not.toMatch(/Could not stop|Stopped/);
    await v.press('\x1b');
    await v.until('Name mybot');
    expect(keyBar(v.frame()).includes('Z Stop database')).toBe(stays);
    v.unmount();
  });

  it('86. the bot is started while the question stands open: the answer says so', async () => {
    const { sc, now } = live({ ...DOWN, ...MAIN }, () => refused(400, { success: false, error: 'Docker runs b1-app for this bot now, so nothing was stopped' }));
    const v = await start(sc);
    await v.press('\r', 'z');
    await v.until('Stop its database too?');
    now.row = { ...DOWN, ...MAIN, status: 'running', containersLive: ['app'] };
    await v.press('y');
    await v.until('mybot: Docker runs b1-app for this bot now, so nothing was stopped');
    expect(sc.bodies).toEqual([{ database: true, botStopped: true }]);
    await v.press('\x1b');
    await v.until('S Stop R Restart');
    expect(keyBar(v.frame())).not.toContain('Z ');
    v.unmount();
  });

  const work = (text: string, kind = 'stop') => ({ success: true, bot: bot({ status: 'stopped', lastWork: { id: 'w', kind, text } }) });
  it.each<[unknown, string]>([
    [work('mybot was stopped. Its database keeps running.'), 'Stopped mybot. Its database keeps running.'],
    [work('mybot was stopped. Its copy of the database keeps running.'), 'Stopped mybot. Its copy of the database keeps running.'],
    [{ ...work('mybot was stopped. Its database keeps running. The record of the earlier lane could not be cleared.'), warning: 'the record of the earlier lane could not be cleared' }, 'Stopped mybot. Its database keeps running. Warning: the record of the earlier lane could not be cleared'],
    [{ ...work('mybot was stopped. Its database is not running, so nothing is backed up until the bot is started.'), warning: 'Its database is not running, so nothing is backed up until the bot is started' }, 'Stopped mybot. Warning: Its database is not running, so nothing is backed up until the bot is started'],
    [work('mybot was stopped.'), 'Stopped mybot.'],
    [work('mybot was stopped. Its database keeps running.', 'backup'), 'Stopped mybot.'],
  ])('a Stop says that the database runs on when the answer does: %j', async (answer, text) => {
    const v = await start(live({ status: 'running', hasBeenStarted: true, ...MAIN }, () => ok(answer)).sc);
    await v.press('\r', 's', 'y');
    await v.until(`Stop mybot ${text}`);
    expect(flat(v.frame()).includes('keeps running')).toBe(text.includes('keeps running'));
    v.unmount();
  });
});
