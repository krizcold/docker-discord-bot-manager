import { describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';
import { createElement } from 'react';
// The copy ink colours with; the test folder has one of its own.
import chalk from '../../node_modules/chalk/source/index.js';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp, fitBody, frameLines, FrameState, scrollWindow, View } from '../../src/cli/tui/app';
import { handOffCommand, screenModes } from '../../src/cli/tui/run';
import { Session } from '../../src/cli/tui/session';
import { bot, FakeScript, fakeClient, listBody, nextOpId, ok, refused, script } from './m1-fake';
import { wrap } from '../../src/cli/tui/install';

const App = createApp(ink);
const DOWN = '\u001B[B';
const UP = '\u001B[A';
const ESC = '\u001B';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function start(sc: FakeScript, initial?: FrameState, canHandOff = false) {
  const session = new Session(fakeClient(sc), () => 0);
  await session.refresh();
  const onHandOff = vi.fn();
  const view = render(createElement(App, { machine: 'box1', session, initial, onHandOff, canHandOff, now: () => 0 }));
  await tick();
  const frame = () => view.lastFrame() ?? '';
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    await pollUntil(() => frame().includes(text), 20);
    expect(frame()).toContain(text);
  };
  return { ...view, session, onHandOff, frame, press, until };
}

const keyBar = (frame: string) => frame.split('\n').at(-2) ?? '';
const selectedRow = (frame: string) => frame.split('\n').find((l) => /^\| > /.test(l))?.slice(4).split(/\s{2,}/)[0];

function twoBots(over: Partial<FakeScript> = {}) {
  return script({
    reply: (method, path) => {
      if (method === 'GET' && path === '/api/bots') return ok(listBody([bot(), bot({ id: 'b2', displayName: 'imgbot', status: 'stopped', sourceType: 'docker-image' })]));
      return refused(404, { success: false, error: 'Bot not found' });
    },
    ...over,
  });
}

function withRoute(sc: FakeScript, method: string, path: string, answer: () => ReturnType<FakeScript['reply']>): FakeScript {
  const real = sc.reply;
  sc.reply = (m, p) => (m === method && p === path ? answer() : real(m, p));
  return sc;
}

describe('m1 bot list', () => {
  it('shows the columns, the rows and only the keys the list takes', async () => {
    const v = await start(twoBots());
    const f = v.frame();
    expect(f.split('\n')[0].startsWith('+ Bot Manager - box1 -')).toBe(true);
    expect(f).toMatch(/Bots\s+Status\s+Data\s+Copy\s+Last backup/);
    expect(f).toMatch(/> mybot\s+running\s+-\s+-\s+-/);
    expect(keyBar(f)).toMatch(/^\| Enter Open {2}I Install {2}V Vault {2}M Manager {2}N Sources {2}Q Quit\s+\|$/);
    await v.press(DOWN);
    expect(selectedRow(v.frame())).toBe('imgbot');
    v.unmount();
  });

  it('says when the list read failed and shows no rows as current', async () => {
    let fail = false;
    const sc = twoBots();
    const real = sc.reply;
    sc.reply = (m, p) => (fail ? new Error('connect ECONNREFUSED 127.0.0.1:8080') : real(m, p));
    const v = await start(sc);
    fail = true;
    await v.session.refresh();
    await tick();
    const f = v.frame();
    expect(f).toContain("can't read the bot list: connect ECONNREFUSED 127.0.0.1:8080");
    expect(f).not.toContain('mybot');
    expect(keyBar(f)).toMatch(/^\| Q Quit\s+\|$/);
    v.unmount();
  });

  it('offers no hand-off key and runs nothing on H when no command is named', async () => {
    const v = await start(twoBots());
    expect(v.frame()).not.toContain('Hand-off');
    await v.press(DOWN, 'h', '\r');
    expect(v.onHandOff).not.toHaveBeenCalled();
    expect(v.frame()).not.toContain('Hand-off');
    v.unmount();
  });

  it('hands off from the list and the bot screen with their state when a command is named', async () => {
    const v = await start(twoBots(), undefined, true);
    expect(keyBar(v.frame())).toMatch(/^\| Enter Open {2}I Install {2}V Vault {2}M Manager {2}N Sources {2}H Hand-off {2}Q Quit\s+\|$/);
    await v.press(DOWN, 'h');
    expect(v.onHandOff).toHaveBeenCalledWith({ screen: 'list', index: 1 });
    v.unmount();
    const b = await start(twoBots(), undefined, true);
    await b.press('\r');
    expect(b.frame().split('\n').slice(-3, -1).join(' ')).toMatch(/G Build logs {2}T State\W+O Console {2}F Files\s.*H Hand-off\s.*Esc Back/);
    await b.press('h');
    expect(b.onHandOff).toHaveBeenCalledWith({ screen: 'bot', index: 0, botId: 'b1' });
    b.unmount();
  });
});

describe('m1 bot screen', () => {
  it('offers Stop for a running git bot and no Install or Database keys', async () => {
    const v = await start(twoBots());
    await v.press('\r');
    const f = v.frame();
    expect(f).toContain('Name         mybot');
    const bar = f.split('\n').slice(-3, -1).map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join('  ');
    expect(bar).toMatch(/S Stop {2}R Restart {2}B Build {2}U Update {2}N Source and updates {2}L Logs {2}G Build logs {2}T State {2}O Console {2}F Files {2}Esc Back {2}Q Quit/);
    expect(bar).not.toMatch(/Install|Database/);
    v.unmount();
  });

  it('offers Start and no Update for a stopped image bot', async () => {
    const v = await start(twoBots());
    await v.press(DOWN, '\r');
    // The stopped bot's bar wraps after X Delete at this width; both lines are read.
    const bar = v.frame().split('\n').slice(-3, -1).join('  ');
    expect(bar).toMatch(/S Start {2}R Restart {2}B Build {2}L Logs/);
    expect(bar).not.toContain('U Update');
    v.unmount();
  });

  it('keeps the bot screen on a read failure and dates its values', async () => {
    let fail = false;
    const sc = twoBots();
    const real = sc.reply;
    sc.reply = (m, p) => (fail ? new Error('socket hang up') : real(m, p));
    const v = await start(sc);
    await v.press('\r');
    fail = true;
    await v.session.refresh();
    await tick();
    expect(v.frame()).toContain("can't read the bot list: socket hang up");
    expect(v.frame()).toContain('The values above were read at');
    v.unmount();
  });
});

describe('m1 dialogs', () => {
  it('asks for Y before stop; another key cancels and sends nothing', async () => {
    const sc = twoBots();
    const v = await start(sc);
    await v.press('\r', 's');
    expect(v.frame()).toContain('Stop mybot?');
    expect(v.frame()).toContain('The bot goes offline until it is started again.');
    expect(keyBar(v.frame())).toMatch(/Y Stop {2}any other key Cancel/);
    await v.press('n');
    expect(v.frame()).toContain('Cancelled: mybot was not stopped.');
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([]);
    v.unmount();
  });

  it('stops on Y and says Stopped only after the success answer', async () => {
    const sc = withRoute(twoBots(), 'POST', '/api/bots/b1/stop', () => ok({ success: true, bot: bot({ status: 'stopped' }) }));
    const v = await start(sc);
    await v.press('\r', 's', 'y');
    await v.until('Stopped mybot.');
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/stop' }]);
    v.unmount();
  });

  it('asks for Y before restart; Esc cancels', async () => {
    const sc = twoBots();
    const v = await start(sc);
    await v.press('\r', 'r');
    expect(v.frame()).toContain('Restart mybot?');
    await v.press(ESC);
    expect(v.frame()).toContain('Cancelled: mybot was not restarted.');
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([]);
    v.unmount();
  });

  it('restarts on Y and shows the failure event text', async () => {
    const sc = withRoute(
      twoBots({ events: (_p, opId) => [{ type: 'bot:restart-failed', data: { id: 'b1', opId, error: 'compose up exited 1' } }] }),
      'POST', '/api/bots/b1/restart', () => ok({ success: true, message: 'Restarting bot', opId: nextOpId() }),
    );
    const v = await start(sc);
    await v.press('\r', 'r', 'y');
    await v.until('Could not restart mybot: compose up exited 1');
    v.unmount();
  });

  it('starts a stopped bot without a dialog', async () => {
    const sc = withRoute(
      twoBots({ events: (_p, opId) => [{ type: 'bot:started', data: { ...bot({ id: 'b2' }), opId } }] }),
      'POST', '/api/bots/b2/start', () => ok({ success: true, message: 'Starting bot', opId: nextOpId() }),
    );
    const v = await start(sc);
    await v.press(DOWN, '\r', 's');
    await v.until('Started imgbot.');
    v.unmount();
  });
});

describe('m1 progress and logs', () => {
  it('shows a build with live progress and its result', async () => {
    const sc = withRoute(
      twoBots({
        events: (_p, opId) => [{ type: 'bot:built', data: { ...bot(), opId } }],
        streams: {
          '/api/bots/b1/build-logs': {
            frames: [
              { event: 'message', data: { message: 'Step 1/4 : FROM node:24-alpine', type: 'info', timestamp: 1 } },
              { event: 'message', data: { type: 'done', op: 'build', finalStatus: 'stopped', currentStatus: 'stopped', timestamp: 2 } },
            ],
            then: 'end',
          },
        },
      }),
      'POST', '/api/bots/b1/build', () => ok({ success: true, message: 'Build started', opId: nextOpId() }),
    );
    const v = await start(sc);
    await v.press('\r', 'b');
    await v.until('Built mybot.');
    await v.until('Step 1/4 : FROM node:24-alpine');
    await v.until('The build finished. Bot status: stopped.');
    expect(keyBar(v.frame())).toMatch(/Up\/Down Scroll {2}End Follow {2}Esc Back {2}Q Quit/);
    await v.press(ESC);
    expect(v.frame().split('\n').slice(-3, -1).join(' ')).toContain('P Progress');
    v.unmount();
  });

  it('follows a container log, and Esc stops the stream', async () => {
    const path = '/api/bots/b1/containers/mybot-app-1/logs/stream?lines=200';
    const sc = withRoute(
      twoBots({
        streams: {
          [path]: {
            frames: [
              { event: 'connected', data: { message: 'Connected to mybot-app-1 logs' } },
              { event: 'log', data: { log: 'Logged in as mybot', timestamp: '2026-11-14T06:00:00Z' } },
            ],
            then: 'hang',
          },
        },
      }),
      'GET', '/api/bots/b1/containers',
      () => ok({ success: true, containers: [{ name: 'mybot-app-1', state: 'running', status: 'Up 2 hours' }], appName: 'mybot' }),
    );
    const v = await start(sc);
    await v.press('\r', 'l');
    await v.until('mybot-app-1  running  Up 2 hours');
    await v.press('\r');
    await v.until('Logged in as mybot');
    await v.press(ESC);
    await tick();
    expect(sc.sseAborted).toEqual([path]);
    expect(v.frame()).toContain('Containers of mybot');
    v.unmount();
  });

  it("shows the containers route's error", async () => {
    const sc = withRoute(twoBots(), 'GET', '/api/bots/b1/containers',
      () => refused(503, { success: false, error: 'Docker did not answer, so the containers of this bot could not be listed' }));
    const v = await start(sc);
    await v.press('\r', 'l');
    await v.until('Could not list the containers of mybot: Docker did not answer');
    v.unmount();
  });

  it('shows the build log stream and its error', async () => {
    const v = await start(twoBots());
    await v.press('\r', 'g');
    await v.until('The stream failed: SSE /api/bots/b1/build-logs returned 404');
    v.unmount();
  });
});

describe('NM146 the top of a scrolling log', () => {
  const LOGS = '/api/bots/b1/containers/mybot-app-1/logs/stream?lines=200';
  const BUILD = '/api/bots/b1/build-logs';
  const lines = Array.from({ length: 25 }, (_, i) => `row ${i + 1}.`);
  for (const [name, keys] of [['Logs', ['\r', 'l', '\r']], ['Build logs', ['\r', 'g']]] as const) {
    it(`${name}: Up stops counting there, so the first Down moves the view`, async () => {
      const sc = withRoute(twoBots({
        streams: {
          [LOGS]: { frames: lines.map((log) => ({ event: 'log', data: { log } })), then: 'hang' },
          [BUILD]: { frames: lines.map((message) => ({ event: 'message', data: { message, type: 'info', timestamp: 1 } })), then: 'hang' },
        },
      }), 'GET', '/api/bots/b1/containers', () => ok({ success: true, containers: [{ name: 'mybot-app-1', state: 'running', status: 'Up 2 hours' }], appName: 'mybot' }));
      const v = await start(sc);
      await v.press(...keys);
      await v.until('row 25.');
      for (let i = 0; i < 40; i++) await v.press(UP);
      expect(v.frame()).toContain('row 1.');
      await v.press(DOWN);
      expect(v.frame()).not.toContain('row 1.');
      expect(v.frame()).toContain('row 2.');
      v.unmount();
    });
  }
});

describe('NM146 a notice with line breaks of its own', () => {
  const NOTICE = 'mybot: Could not stop mybot: one\r\ntwo\nthree';
  const rows = (frame: string) => frame.split('\n').map((l) => l.slice(2, -2).trimEnd());

  for (const [name, keys] of [['under the list', []], ["on the bot's screen", ['\r']], ['under the build log', ['\r', 'g']]] as const) {
    it(`${name} is split at them and the frame keeps its size`, async () => {
      const v = await start(twoBots());
      await v.press(...keys);
      const height = v.frame().split('\n').length;
      v.session.notice = NOTICE;
      v.session.changed();
      await tick();
      const at = rows(v.frame()).indexOf('mybot: Could not stop mybot: one');
      expect(rows(v.frame()).slice(at - 1, at + 4)).toEqual(['', 'mybot: Could not stop mybot: one', 'two', 'three', '']);
      expect(v.frame().split('\n')).toHaveLength(height);
      for (const l of v.frame().split('\n')) expect(l).toHaveLength(99);
      v.unmount();
    });
  }

  it('from docker, about the containers of a shell, is split on the picker', async () => {
    let broken = false;
    const two = ['mybot-app-1', 'mybot-db-1'].map((name) => ({ name, state: 'running', status: 'Up 2 hours' }));
    const sc = withRoute(twoBots(), 'GET', '/api/bots/b1/containers',
      () => (broken ? refused(503, { success: false, error: 'one\ntwo' }) : ok({ success: true, containers: two, appName: 'mybot' })));
    const v = await start(sc);
    await v.press('\r', 'o');
    await v.until('mybot-db-1');
    broken = true;
    await v.press('r');
    await v.until('Could not list the containers of mybot: one');
    const at = rows(v.frame()).indexOf('Could not list the containers of mybot: one');
    expect(rows(v.frame()).slice(at - 1, at + 2)).toEqual(['', 'Could not list the containers of mybot: one', 'two.']);
    for (const l of v.frame().split('\n')) expect(l).toHaveLength(99);
    v.unmount();
  });
});

describe('NM180 where a notice stands', () => {
  const FOLDERS = '/api/bots/fleet/orphan-backups';
  const rows = (frame: string) => frame.split('\n').slice(1, -1).map((l) => l.slice(2, -2).trimEnd());
  const note = async (v: Awaited<ReturnType<typeof start>>, text: string) => {
    v.session.notice = text;
    v.session.changed();
    await tick();
  };

  it('one that fits a line stands on the notice line above the keys, on the list and on the bot screen', async () => {
    const v = await start(twoBots());
    for (const keys of [[], ['\r']]) {
      await v.press(...keys);
      const at = rows(v.frame()).length - (keys.length ? 3 : 2);
      await note(v, 'mybot: Backup made.');
      expect(rows(v.frame()).indexOf('mybot: Backup made.')).toBe(at);
      expect(rows(v.frame()).filter((l) => l === 'mybot: Backup made.')).toHaveLength(1);
    }
    v.unmount();
  });

  it('a long one stands between the bots and the dumps of removed bots, with an empty line on each side', async () => {
    const plain = await start(withRoute(twoBots(), 'GET', FOLDERS, () => ok({ success: true, folders: [] })));
    await note(plain, 'one\ntwo');
    expect(rows(plain.frame()).slice(2, 8)).toEqual([expect.stringMatching(/^ {2}imgbot /), '', 'one', 'two', '', '']);
    plain.unmount();
    const v = await start(withRoute(twoBots(), 'GET', FOLDERS, () => ok({ success: true, folders: [{ id: 'gone1', dumps: 2, folder: 'backups/gone1/fleet-postgres' }] })));
    await note(v, 'one\ntwo');
    expect(rows(v.frame()).slice(2, 8)).toEqual([expect.stringMatching(/^ {2}imgbot /), '', 'one', 'two', '', "Database dumps of removed instances are kept in the manager's data folder:"]);
    v.unmount();
  });
});

describe('NM180 the lines and the keys of a log view', () => {
  const LOGS = '/api/bots/b1/containers/mybot-app-1/logs/stream?lines=200';
  const BUILD = '/api/bots/b1/build-logs';
  const NOTE = "The manager could not read its record of running operations, so whether a manager restart cut an operation on this bot can't be confirmed. Check the bot's state and its logs.";
  const row = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `row ${from + i}.`);
  const body = (frame: string) => frame.split('\n').slice(1, 20).map((l) => l.slice(2, -2).trimEnd());

  const logs = (over: Record<string, unknown> = {}) => withRoute(withRoute(twoBots({
    streams: {
      [LOGS]: { frames: row(1, 25).map((log) => ({ event: 'log', data: { log } })), then: 'hang' },
      [BUILD]: { frames: row(1, 25).map((message) => ({ event: 'message', data: { message, type: 'info', timestamp: 1 } })), then: 'hang' },
    },
  }), 'GET', '/api/bots/b1/containers', () => ok({ success: true, containers: [{ name: 'mybot-app-1', state: 'running', status: 'Up 2 hours' }], appName: 'mybot' })),
  'GET', '/api/bots', () => ok(listBody([bot(over)])));

  for (const [title, keys] of [['Logs of mybot-app-1', ['\r', 'l', '\r']], ['Build log of mybot', ['\r', 'g']]] as const) {
    it(`${title}: the title, an empty line and the newest lines fill the view`, async () => {
      const v = await start(logs());
      await v.press(...keys);
      await v.until('row 25.');
      expect(body(v.frame())).toEqual([title, '', ...row(9, 25)]);
      v.unmount();
    });

    it(`${title}: Up and Down move it by one line, End goes to the newest line, another key leaves it`, async () => {
      const v = await start(logs());
      await v.press(...keys);
      await v.until('row 25.');
      await v.press(UP, UP, UP);
      expect(body(v.frame()).at(-1)).toBe('row 22.');
      await v.press('z');
      expect(body(v.frame()).at(-1)).toBe('row 22.');
      await v.press(DOWN);
      expect(body(v.frame()).at(-1)).toBe('row 23.');
      await v.press('\u001B[F');
      expect(body(v.frame()).at(-1)).toBe('row 25.');
      v.unmount();
    });
  }

  it('the note of a cut operation stands whole under the newest lines of the build log, below an empty line', async () => {
    const v = await start(logs({ cutOp: { unknown: true } }));
    await v.press('\r', 'g');
    await v.until('row 25.');
    const note = wrap(NOTE, 95);
    expect(note).toHaveLength(2);
    expect(body(v.frame())).toEqual(['Build log of mybot', '', ...row(12, 25), '', ...note]);
    expect(keyBar(v.frame())).toContain('X Dismiss note');
    v.unmount();
  });

  it('a build log scrolled up stays where it is when the log of an action on the bot begins', async () => {
    const v = await start(logs());
    const progress = { lines: [] as string[], end: null };
    v.session.runs.set('b1', { kind: 'start', botId: 'b1', name: 'mybot', result: null, progress });
    await v.press('\r', 'g');
    await v.until('row 25.');
    await v.press(UP, UP, UP);
    progress.lines.push('[Start] Starting mybot...');
    v.session.changed();
    await tick();
    expect(body(v.frame()).at(-1)).toBe('row 22.');
    v.unmount();
  });
});

describe('m1 frame layout and setup', () => {
  it('fills the terminal one column short and one row short', () => {
    const lines = frameLines('box1', { body: ['a'], keys: 'Q Quit' }, 100, 30);
    expect(lines).toHaveLength(29);
    for (const l of lines) expect(l).toHaveLength(99);
  });

  // 60 by 15 leaves ten body lines under a key bar of one line.
  const drawn = (count: number, over: Partial<View> = {}) =>
    frameLines('box1', { body: Array.from({ length: count }, (_, i) => `line ${i + 1}`), keys: 'Q Quit', ...over }, 60, 15).slice(1, 11).map((l) => l.slice(2, -2).trimEnd());
  const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

  it('NM194: a body longer than the window ends with the count of the lines that are not shown', () => {
    expect(drawn(13)).toEqual([...numbered(9), '4 more lines do not fit: make the window taller.']);
    expect(drawn(11)).toEqual([...numbered(9), '2 more lines do not fit: make the window taller.']);
    // One body line, taken by the count of itself and the other one; with a body of one line nothing is cut.
    expect(frameLines('box1', { body: ['a', 'b'], keys: 'Q Quit' }, 60, 6)[1]).toContain('2 more lines do not fit');
    expect(frameLines('box1', { body: ['a'], keys: 'Q Quit' }, 60, 6)[1]).toMatch(/^\| a +\|$/);
  });

  it('NM194: a body that fits exactly has no such line', () => {
    expect(drawn(10)).toEqual(numbered(10));
  });

  it('NM194: a marked row or a typed field at or past the cut stays in sight, and the count is still the true one', () => {
    for (let line = 0; line < 13; line++) {
      for (const over of [{ highlight: line }, { cursor: { line, col: 2 } }]) {
        const v = fitBody({ body: numbered(13), keys: 'Q Quit', ...over }, 60, 15);
        expect(v.body).toHaveLength(10);
        expect(v.body[0]).toBe('line 1');
        expect(v.body[v.highlight ?? v.cursor!.line]).toBe(`line ${line + 1}`);
        expect(v.body.at(-1)).toBe('4 more lines do not fit: make the window taller.');
      }
    }
  });

  it('NM194: with one body line the marked row or the typed field is that line, with no count', () => {
    for (let line = 0; line < 13; line++) {
      const row = `line ${line + 1}`;
      expect(fitBody({ body: numbered(13), keys: 'Q Quit', highlight: line }, 60, 6)).toMatchObject({ body: [row], highlight: 0 });
      expect(fitBody({ body: numbered(13), keys: 'Q Quit', cursor: { line, col: 2 } }, 60, 6)).toMatchObject({ body: [row], cursor: { line: 0, col: 2 } });
    }
  });

  it('NM194: the picked container is on the screen, title above it, when the containers do not fit', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `mybot-c${i + 1}`);
    const sc = withRoute(twoBots(), 'GET', '/api/bots/b1/containers',
      () => ok({ success: true, containers: names.map((name) => ({ name, state: 'running', status: 'Up' })), appName: 'mybot' }));
    const v = await start(sc);
    await v.press('\r', 'l');
    await v.until('mybot-c1 ');
    expect(v.frame()).toContain('9 more lines do not fit: make the window taller.');
    for (let i = 0; i < 24; i++) await v.press(DOWN);
    expect(selectedRow(v.frame())).toBe('mybot-c25');
    expect(v.frame()).toContain('Containers of mybot');
    const level = chalk.level;
    chalk.level = 1;
    try {
      await v.press(UP);
      const inverse = v.frame().split('\n').filter((l) => l.includes('\u001B[7m'));
      expect(inverse).toHaveLength(1);
      expect(inverse[0]).toContain('> mybot-c24 ');
    } finally {
      chalk.level = level;
      v.unmount();
    }
  });

  it('NM194: a list of more bots than rows scrolls to the picked one, with no line about a cut', async () => {
    const many = Array.from({ length: 40 }, (_, i) => bot({ id: `b${i + 1}`, displayName: `bot${i + 1}` }));
    const v = await start(withRoute(twoBots(), 'GET', '/api/bots', () => ok(listBody(many))));
    for (let i = 0; i < 39; i++) {
      expect(selectedRow(v.frame())).toBe(`bot${i + 1}`);
      expect(v.frame()).not.toContain('not fit');
      await v.press(DOWN);
    }
    expect(selectedRow(v.frame())).toBe('bot40');
    expect(v.frame()).not.toContain('not fit');
    v.unmount();
  });

  it('scrolls back from the end and follows at 0', () => {
    const lines = ['1', '2', '3', '4', '5'];
    expect(scrollWindow(lines, 2, 0)).toEqual(['4', '5']);
    expect(scrollWindow(lines, 2, 2)).toEqual(['2', '3']);
    expect(scrollWindow(lines, 2, 99)).toEqual(['1', '2']);
  });

  it('names a hand-off command only from DBM_TUI_CHECK_HANDOFF', () => {
    expect(handOffCommand({ DBM_TUI_CHECK_HANDOFF: 'sh' })).toBe('sh');
    expect(handOffCommand({})).toBeUndefined();
    expect(handOffCommand({ DBM_TUI_CHECK_HANDOFF: '' })).toBeUndefined();
    expect(handOffCommand({ SHELL: '/bin/bash', ComSpec: 'cmd.exe' })).toBeUndefined();
  });

  it('uses the alternate screen except on Windows', () => {
    expect(screenModes('linux')).toEqual({ enter: '\x1b[?1049h', leave: '\x1b[?1049l' });
    expect(screenModes('win32').enter).not.toContain('1049');
  });
});
