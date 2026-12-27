import { afterEach, describe, expect, it, vi } from 'vitest';
import { frameLines } from '../../src/cli/tui/app';
import { codeScreen } from '../../src/cli/tui/codes';
import { Dialog } from '../../src/cli/tui/dialog';
import { noticeAtBottom, noticeLines, noticeOnLine, noticeUnderBody, smallWindowLines, wrap } from '../../src/cli/tui/install';
import { botList, ok, sourceList, gitSource } from './m2-fake';
import { JOIN_CODE, joinCodeBody } from './m5-fake';
import { B, calls, closeAll, DOWN, ENTER, flat, held, inside, mainLaneBot, mainRoutes, readWhole, start, tick, V } from './m5-lanekit';

const UP = '\x1b[A';

vi.setConfig({ testTimeout: 60_000 });
afterEach(closeAll);

const BROKEN = 'Could not stop mybot: one\r\ntwo\n\nfour';
const LONG = Array.from({ length: 40 }, (_, i) => `notice row ${i + 1}.`).join('\n');
const MORE = /^(\d+) lines hidden$/;

describe('NM160 a text in lines', () => {
  it('wrap keeps the line breaks and the empty lines of the text, with the indent on each line', () => {
    expect(wrap('one\r\ntwo\n\nfour\rfive', 40)).toEqual(['one', 'two', '', 'four', 'five']);
    expect(wrap('aaaa bbbb cccc\ndddd', 12, '  ')).toEqual(['  aaaa bbbb', '  cccc', '  dddd']);
  });

  it('a notice that has the lines it needs is whole; a cut one ends with the count of the lines left out', () => {
    expect(noticeLines('1\n2\n3', 40, 3)).toEqual(['1', '2', '3']);
    expect(noticeLines('1\n2\n3\n4', 40, 3)).toEqual(['1', '2', '2 lines hidden']);
    expect(noticeLines('1\n2\n3\n4', 40, 1)).toEqual(['4 lines hidden']);
  });

  it('a line break at the end of a notice takes no line', () => {
    const draw = (_room: number, notice?: string) => ({ body: ['a'], notice });
    expect(noticeAtBottom('done\n', 40, 10, draw)).toEqual({ body: ['a'], notice: 'done' });
    expect(noticeUnderBody(40, 10, (room) => draw(room, 'done\r\n'))).toEqual({ body: ['a'], notice: 'done' });
  });

  it('in every window height the notice says it is cut, the screen keeps 3 lines where they fit, and no mark points at the notice', () => {
    for (let room = 1; room <= 20; room++) {
      const draw = (space: number, notice?: string) => ({
        body: Array.from({ length: space }, (_, i) => `row ${i}`), highlight: space, cursor: { line: space, col: 0 }, notice,
      });
      for (const v of [noticeAtBottom(LONG, 40, room, draw), noticeUnderBody(40, room, (space) => draw(space, LONG))]) {
        expect(v.body, `room ${room}`).toHaveLength(room);
        expect(room < 5 ? v.notice : v.body.at(-1), `room ${room}`).toMatch(MORE);
        if (room >= 5) expect(v.notice).toBeUndefined();
        expect(v.highlight).toBeUndefined();
        expect(v.cursor).toBeUndefined();
        expect(v.body.slice(0, 3)).toEqual(['row 0', 'row 1', 'row 2'].slice(0, room));
      }
    }
  });

  it('the count is the true one at every width and height, also after the frame placed the notice again', () => {
    for (let width = 16; width <= 60; width++) {
      for (let room = 1; room <= 12; room++) {
        const drawAt = (space: number) => noticeAtBottom(LONG, width, space, (left, notice) => ({ body: Array.from({ length: left }, () => ''), notice }));
        const v = noticeUnderBody(width, room, drawAt);
        const lines = [...v.body, v.notice ?? ''];
        const count = lines.map((l) => MORE.exec(l)).find((m) => m);
        expect(count, `${width} by ${room}`).toBeTruthy();
        expect(count![0].length).toBeLessThanOrEqual(16);
        expect(lines.filter((l) => l.startsWith('notice row')).length + Number(count![1]), `${width} by ${room}`).toBe(40);
      }
    }
  });

  it('a count too long for the narrowest line is not counted again', () => {
    const drawAt = (space: number) => noticeAtBottom('row\n'.repeat(1200), 16, space, (left, notice) => ({ body: Array.from({ length: left }, () => ''), notice }));
    expect(noticeUnderBody(16, 3, drawAt).notice).toBe('1200 lines hidden');
  });

  it('a second long text on the notice line does not replace the count of the first', () => {
    for (let room = 5; room <= 20; room++) {
      const v = noticeUnderBody(40, room, (space) => noticeAtBottom(LONG, 40, space, (left, notice) => ({
        body: Array.from({ length: left }, () => ''), notice: notice ?? 'busy '.repeat(20),
      })));
      const count = v.body.map((l) => MORE.exec(l)).find((m) => m);
      expect(count, `room ${room}`).toBeTruthy();
      expect(v.body.filter((l) => l.startsWith('notice row')).length + Number(count![1])).toBe(40);
    }
  });

  it('the text for a window too small fits it, and is whole in one row of 16 columns', () => {
    expect(smallWindowLines(16, 1)).toEqual(['Too small: grow']);
    expect(smallWindowLines(80, 2)).toEqual(['This window is too small. Make it larger.']);
    for (let columns = 1; columns <= 60; columns++) {
      for (let rows = 1; rows <= 8; rows++) {
        const lines = smallWindowLines(columns, rows);
        expect(lines.length).toBeLessThanOrEqual(Math.max(rows - 1, 1));
        for (const l of lines) expect(l.length).toBeLessThanOrEqual(Math.max(columns - 1, 1));
      }
    }
  });

  it('a value with a line break takes one line of the frame', () => {
    const lines = frameLines('box1', { body: ['one\r\ntwo\nthree'], keys: 'Q Quit' }, 60, 12);
    expect(lines).toHaveLength(11);
    for (const l of lines) expect(l).not.toMatch(/[\r\n]/);
  });

  it('a tab and any other character that moves the cursor take one column of the frame, and a colour stays', () => {
    const [, line] = frameLines('box1', { body: ['\tone\ttwo\x0bthree\x0c\x08four \x1b[31mred\x1b[0m'], keys: 'Q Quit' }, 60, 12);
    expect(line).toBe(`| ${' one two three  four \x1b[31mred\x1b[0m'.padEnd(55)} |`);
  });

  it('the code screen fits every window, and shows the code only whole', () => {
    const shown = { title: 'Join code of mybot', code: JOIN_CODE, notes: ['one note'] };
    for (let columns = 1; columns <= 100; columns++) {
      for (let rows = 1; rows <= 40; rows++) {
        const { lines, whole } = codeScreen(shown, columns, rows);
        expect(lines.length, `${columns} by ${rows}`).toBeLessThanOrEqual(Math.max(rows - 1, 1));
        expect(Math.max(...lines.map((l) => l.length)), `${columns} by ${rows}`).toBeLessThanOrEqual(Math.max(columns - 1, 1));
        expect(lines.join('').includes(JOIN_CODE)).toBe(whole);
      }
    }
    expect(codeScreen(shown, 80, 8).lines.join(' ')).toContain('Widen the window to show the code');
  });

  it('a marked line past the cut stays on the screen, with its mark, under the title', () => {
    for (let room = 1; room <= 20; room++) {
      for (let line = 0; line < 12; line++) {
        const body = Array.from({ length: 12 }, (_, i) => `row ${i}`);
        const picked = (_room: number, notice?: string) => ({ body, highlight: line, notice });
        const typed = (_room: number, notice?: string) => ({ body, cursor: { line, col: 4 }, notice });
        for (const v of [noticeAtBottom(LONG, 40, room, picked), noticeUnderBody(40, room, (space) => picked(space, LONG))]) {
          expect(v.body, `room ${room}`).toHaveLength(room);
          expect(v.body[v.highlight!], `room ${room}, line ${line}`).toBe(`row ${line}`);
          if (room >= 3) expect(v.body[0]).toBe('row 0');
        }
        for (const v of [noticeAtBottom(LONG, 40, room, typed), noticeUnderBody(40, room, (space) => typed(space, LONG))]) {
          expect(v.body[v.cursor!.line], `room ${room}, line ${line}`).toBe(`row ${line}`);
          expect(v.cursor!.col).toBe(4);
        }
      }
    }
  });

  it('NM194: a screen that a notice cuts ends with the count of its own lines left out; one that fits or scrolls has none', () => {
    const body = Array.from({ length: 12 }, (_, i) => `row ${i}`);
    for (const notice of ['one\ntwo', LONG]) {
      for (let room = 1; room <= 60; room++) {
        const whole = (_room: number, text?: string) => ({ body, notice: text });
        const scrolls = (space: number, text?: string) => ({ body: body.slice(0, space), notice: text });
        for (const v of [noticeAtBottom(notice, 40, room, whole), noticeUnderBody(40, room, (space) => whole(space, notice))]) {
          const shown = v.body.filter((l) => l.startsWith('row ')).length;
          const counts = v.body.filter((l) => l.includes('not fit'));
          expect(counts, `room ${room}`).toEqual(shown === 12 ? [] : [`${12 - shown} more lines do not fit: make the window taller.`]);
          if (counts.length) expect(v.body.indexOf(counts[0])).toBe(shown);
        }
        for (const v of [noticeAtBottom(notice, 40, room, scrolls), noticeUnderBody(40, room, (space) => scrolls(space, notice))]) {
          expect(v.body.join(' '), `room ${room}`).not.toContain('not fit');
        }
      }
    }
  });

  it('a Y question shows one of its lines in every window height, and Y waits for the last one', () => {
    for (let room = 1; room <= 4; room++) {
      const d = new Dialog(['Title', ''], () => ['one', 'two', 'three'], 'Y Go', () => undefined);
      const seen = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const { body } = d.view(40, room);
        expect(body).toHaveLength(room);
        for (const l of body) seen.add(l);
        if (!seen.has('three')) expect(d.key('y', {}), `room ${room}`).toBeNull();
        d.key('', { downArrow: true });
      }
      d.view(40, room);
      expect(d.key('y', {})).toBe('yes');
      expect([...seen]).toEqual(expect.arrayContaining(['one', 'two', 'three']));
    }
  });
});

const running = mainLaneBot({}, {
  status: 'running', hasBeenStarted: true, publicUrl: 'https://mybot.example.net', botSettings: true,
});
const stopped = mainLaneBot({}, { hasBeenStarted: true });

const routes = (bot: unknown) => mainRoutes({ bot })
  .on('GET', '/api/bots', botList([bot]))
  .on('GET', '/api/sources', sourceList([gitSource()]))
  .on('GET', '/api/bots/b1/containers', ok({
    success: true, appName: 'mybot',
    containers: [{ name: 'mybot-app-1', state: 'running', status: 'Up 2 hours' }, { name: 'mybot-db-1', state: 'running', status: 'Up 2 hours' }],
  }));

const frameNotice = (v: V, text: string) => {
  v.session.notice = text;
};
const own = (screen: 'install' | 'env' | 'config' | 'vault') => (v: V, text: string) => {
  const s = v.session.held[screen];
  expect(s, screen).toBeDefined();
  s!.notice = text;
};

// Each screen's keys from the list, a text of it, and where its notice is kept.
const SCREENS: Array<[string, unknown, string[], string, (v: V, text: string) => void]> = [
  ['the list', running, [], '> mybot', frameNotice],
  ['the bot screen', running, [ENTER], 'Name ', frameNotice],
  ['State', running, [ENTER, 't'], 'State: mybot', frameNotice],
  ['Database', running, [ENTER, 'd'], 'Database: mybot', frameNotice],
  ['Files', running, [ENTER, 'f'], 'Files of mybot', frameNotice],
  ['Bot settings', running, [ENTER, 'k'], 'Bot settings of mybot', frameNotice],
  ['Source and updates', running, [ENTER, 'n'], 'Source and updates of mybot', frameNotice],
  ['Build logs', running, [ENTER, 'g'], 'Build log of mybot', frameNotice],
  ['the shell picker', running, [ENTER, 'o'], 'Open a shell in a container of mybot', frameNotice],
  ['Web login', running, [ENTER, 'w'], 'Web login of mybot', frameNotice],
  ['Delete', stopped, [ENTER, 'x'], 'Remove bot mybot', frameNotice],
  ['Manager', running, ['m'], 'Bot Manager', frameNotice],
  ['Sources', running, ['n'], 'Sources', frameNotice],
  ['the wizard', running, ['i'], 'Sources', own('install')],
  ['the vault', running, ['v'], 'Credentials Vault', own('vault')],
  ['Env', stopped, [ENTER, 'e'], 'Environment Variables', own('env')],
  ['Config', stopped, [ENTER, 'c'], 'Config Files', own('config')],
];

describe('NM160 the notice of each screen', () => {
  it('the list in a window with 4 lines for it: the cut notice still says so', async () => {
    const v = await start(routes(running), { columns: 30, rows: 11 });
    v.session.notice = LONG;
    v.session.changed();
    await tick();
    expect(v.frame().split('\n')).toHaveLength(10);
    expect(inside(v.frame()).slice(3, 5)).toEqual(['notice row 1.', '39 lines hidden']);
  });

  const MENUS: Array<[string, string[], string]> = [
    ['Source and updates', [ENTER, 'n'], 'Preferred hour'],
    ['Sources', ['n'], 'third'],
    ['Bot settings', [ENTER, 'k'], ''],
    ['Web login', [ENTER, 'w'], 'Public'],
  ];
  for (const [name, keys, last] of MENUS) {
    it(`${name}: a long notice leaves the picked last row on the screen`, async () => {
      const f = routes(running).on('GET', '/api/sources', sourceList(['first', 'second', 'third'].map((n) => gitSource({ id: n, url: `https://github.com/acme/${n}.git` }))));
      const v = await start(f, { columns: 100, rows: 40 });
      for (const k of keys) await v.press(k);
      const marked = () => inside(v.frame()).find((l) => l.startsWith('> '));
      const title = () => inside(v.frame())[0];
      await v.untilFn(() => title().startsWith(name) && marked() !== undefined);
      await tick(100);
      const first = marked();
      await v.press(UP);
      const row = marked()!;
      expect(row).not.toBe(first);
      expect(row).toContain(last);
      v.session.notice = LONG;
      for (const [columns, rows] of [[80, 24], [80, 14], [30, 11]] as const) {
        await v.resize(columns, rows);
        expect(marked(), `${columns} by ${rows}\n${v.frame()}`).toBe(row.slice(0, columns - 5).trimEnd());
      }
    });
  }

  it('Delete in a small window under a long notice: the whole question is shown before Y', async () => {
    const v = await start(routes(stopped), { columns: 100, rows: 40 });
    await v.press(ENTER, 'x');
    await v.resize(30, 11);
    v.session.notice = LONG;
    v.session.changed();
    await tick();
    expect(inside(v.frame())[2]).toMatch(/^Are you sure/);
    const seen = (await readWhole(v, 'Y Remove bot', 30)).join(' ');
    expect(seen).toContain('Also delete');
    expect(seen).toContain('This action cannot be');
  });

  const fitsWindow = (v: V, columns: number, rows: number) => {
    const lines = v.frame().split('\n');
    expect(lines.length, `${columns} by ${rows}\n${v.frame()}`).toBeLessThanOrEqual(Math.max(rows - 1, 1));
    for (const l of lines) expect(l.length, `${columns} by ${rows}`).toBeLessThanOrEqual(Math.max(columns - 1, 1));
    return lines;
  };
  const small = (lines: string[]) => /^(This window is too small\. Make it larger\.|T(oo small: grow)?)$/.test(lines.join(' '));

  // The bot screen's longest key bar: a pending change to apply and an action of this session.
  const allKeys = { ...(running as Record<string, unknown>), pendingApply: true };
  const SIZED: typeof SCREENS = [...SCREENS, ['the bot screen with every key', allKeys, [ENTER], 'Name ', frameNotice]];
  for (const [name, bot, keys, title] of SIZED) {
    it(`${name}: never taller or wider than the window, and back as it was when the window grows`, async () => {
      const v = await start(routes(bot), { columns: 100, rows: 40 });
      if (bot === allKeys) v.session.runs.set('b1', { kind: 'build', botId: 'b1', name: 'mybot', result: { ok: true, text: 'Built mybot.' }, progress: null });
      for (const k of keys) await v.press(k);
      await v.untilFn(() => inside(v.frame()).some((l) => l.startsWith(title)));
      await tick(100);
      const before = v.frame();
      if (bot === allKeys) for (const key of ['A Apply', 'P Progress', 'K Bot settings', 'W Web login']) expect(flat(before)).toContain(key);
      for (const columns of [1, 16, 21, 30, 60, 100]) {
        for (const rows of [1, 2, 4, 6, 8, 11, 14, 24, 40]) {
          await v.resize(columns, rows);
          const lines = fitsWindow(v, columns, rows);
          if (columns < 21 || rows < 6) expect(small(lines), `${columns} by ${rows}\n${v.frame()}`).toBe(true);
          if (columns >= 60 && rows >= 14) expect(small(lines), `${columns} by ${rows}`).toBe(false);
          if (!small(lines)) {
            expect(lines).toHaveLength(rows - 1);
            expect(lines[0]).toMatch(/^\+ Bot Manager/);
            expect(lines.at(-1)).toMatch(/^\+-+\+$/);
          }
        }
      }
      await v.resize(100, 40);
      expect(v.frame()).toBe(before);
    });
  }

  it('the bot screen at 30 by 11, too small for its keys: one text in its place, and no key does anything until it is shown', async () => {
    const v = await start(routes(running), { columns: 30, rows: 11 });
    await v.press(ENTER);
    expect(v.frame().split('\n')).toEqual(['This window is too small.', 'Make it larger.']);
    await v.press('n');
    await v.resize(100, 40);
    expect(v.frame()).not.toContain('Source and updates of mybot');
    await v.press('n');
    await v.until('Source and updates of mybot');
  });

  it('NM177: a value typed on while the window is too small is not saved without the keys that nobody saw', async () => {
    const f = routes(running).on('GET', '/api/vault', ok({ success: true, vaultBroken: false, corruptCopies: [], secretKeyProblem: null, groups: [{ id: 'standalone', name: 'Standalone', type: 'standalone', entries: [{ key: 'API_KEY', value: 'old', masked: '****', hidden: false }] }] }));
    const v = await start(f, { columns: 100, rows: 40 });
    await v.press('v');
    await v.until('API_KEY');
    await v.press('\t', '\t', '1');
    await v.until('old1');
    await v.resize(21, 5);
    await v.press('2', 'y', ENTER);
    expect(f.calls.filter(c => c.method !== 'GET')).toEqual([]);
    await v.resize(100, 40);
    await v.until('old1');
    expect(v.frame()).not.toContain('old12');
  });

  const codeRoutes = () => routes(running).on('GET', `${B}/fleet-replication/join-code`, joinCodeBody());
  const openCode = async () => {
    const v = await start(codeRoutes(), { columns: 100, rows: 40 });
    await v.press(ENTER, 'd');
    await v.until('J Join code');
    return v;
  };

  it('NM178: a code that arrives while the window is too small is shown once it is larger, and Esc closes it', async () => {
    const v = await openCode();
    v.stdin.write('j');
    await v.resize(21, 5);
    await tick(200);
    expect(small(v.frame().split('\n'))).toBe(true);
    await v.resize(100, 40);
    await v.until('Esc Close');
    await v.press('\x1b');
    await v.until('J Join code');
  });

  it('NM178: Esc does not close a code that the window is too small to show', async () => {
    const v = await openCode();
    await v.press('j');
    await v.until('Esc Close');
    await v.resize(21, 5);
    expect(small(v.frame().split('\n'))).toBe(true);
    await v.press('\x1b');
    await v.resize(100, 40);
    await v.until('Esc Close');
  });

  it('NM177: Ctrl+C still ends the program while the window is too small', async () => {
    const v = await start(routes(running), { columns: 100, rows: 40 });
    await v.resize(21, 5);
    v.stdin.write('\x03');
    await tick(200);
    const last = v.frame();
    await v.resize(100, 40);
    await tick(100);
    expect(v.frame()).toBe(last);
  });

  it('a notice of double-width characters keeps the frame inside the window', async () => {
    const v = await start(routes(running), { columns: 100, rows: 20 });
    v.session.notice = '\u4f60'.repeat(80);
    v.session.changed();
    await tick();
    expect(v.frame().split('\n')).toHaveLength(19);
  });

  it('the code screen keeps inside the window, and the code comes back when the window grows', async () => {
    const v = await start(routes(running).on('GET', `${B}/fleet-replication/join-code`, joinCodeBody()), { columns: 100, rows: 40 });
    await v.press(ENTER, 'd');
    await v.until('J Join code');
    await v.press('j');
    await v.until('Esc Close');
    const before = v.frame();
    for (const columns of [1, 16, 21, 60, 100]) {
      for (const rows of [1, 2, 6, 8, 12, 24]) {
        await v.resize(columns, rows);
        fitsWindow(v, columns, rows);
      }
    }
    await v.resize(100, 40);
    expect(v.frame()).toBe(before);
  });

  it("Y does not delete a vault entry while the window is too small to show the question, and does once it is shown", async () => {
    const f = routes(running)
      .on('GET', '/api/vault', ok({ success: true, vaultBroken: false, corruptCopies: [], secretKeyProblem: null, groups: [{ id: 'standalone', name: 'Standalone', type: 'standalone', entries: [{ key: 'API_KEY', value: '', masked: '****', hidden: true }] }] }))
      .on('DELETE', '/api/vault/standalone/API_KEY', ok({ success: true }));
    const v = await start(f, { columns: 100, rows: 40 });
    await v.press('v');
    await v.until('Credentials Vault');
    await v.until('API_KEY');
    await v.press('\t', '\x04');
    await v.until('Its value cannot be recovered.');
    await v.resize(21, 5);
    expect(small(v.frame().split('\n'))).toBe(true);
    await v.press('y');
    await v.press('Y');
    expect(calls(f, 'DELETE', '/api/vault/standalone/API_KEY')).toHaveLength(0);
    await v.resize(100, 40);
    await v.until('Its value cannot be recovered.');
    await v.press('y');
    await v.untilFn(() => calls(f, 'DELETE', '/api/vault/standalone/API_KEY').length === 1);
  });

  it('a question scrolled to its end behind the text for a window too small does not count as read once a part of it is shown', async () => {
    const v = await start(routes(stopped), { columns: 100, rows: 40 });
    await v.press(ENTER);
    await v.press('x');
    await v.resize(21, 6);
    expect(small(v.frame().split('\n'))).toBe(true);
    for (const key of [DOWN, UP]) for (let i = 0; i < 90; i++) await v.press(key);
    await v.resize(30, 14);
    await v.untilFn(() => flat(v.frame()).includes('Are you sure'));
    expect(flat(v.frame())).toContain('Down More');
    expect(flat(v.frame())).not.toContain('Y Remove bot');
  });

  it('Y does not confirm a question the window was too small to show', async () => {
    const f = routes(running).on('POST', `${B}/restart`, ok({ success: true }));
    const v = await start(f, { columns: 100, rows: 40 });
    await v.press(ENTER);
    await v.resize(30, 14);
    await v.press('r');
    await v.resize(21, 6);
    expect(small(v.frame().split('\n'))).toBe(true);
    for (let i = 0; i < 12; i++) await v.press(DOWN);
    await v.press('y');
    expect(calls(f, 'POST', `${B}/restart`)).toHaveLength(0);
    await v.resize(100, 40);
    await v.until('Restart mybot?');
    await v.press('y');
    await v.untilFn(() => calls(f, 'POST', `${B}/restart`).length === 1);
  });

  const SITE = 'https://mybot.dev.dbot.example.com';
  const BACK = `${SITE}/auth/discord/callback`;
  const sited = (over: Record<string, unknown> = {}) => mainLaneBot({}, {
    status: 'running', hasBeenStarted: true, devSite: { place: 'served', url: SITE, next: SITE, returnAddress: BACK, missing: [] }, ...over,
  });
  const NOTHING_CUT = /not fit/;

  for (const [what, over] of [['no notes', {}], ['a note', { pendingApply: true }]] as const) {
    it(`NM194: the bot screen with a dev site and ${what}: a long notice takes no value line away at any height`, async () => {
      const v = await start(routes(sited(over)), { columns: 100, rows: 50 });
      await v.press(ENTER);
      await v.untilFn(() => inside(v.frame()).includes(BACK));
      const under: number[] = [];
      const onLine: number[] = [];
      for (let rows = 50; rows >= 12; rows--) {
        await v.resize(100, rows);
        v.session.notice = null;
        v.session.changed();
        await tick();
        const before = inside(v.frame());
        const last = before.findIndex((l) => NOTHING_CUT.test(l) || l === '');
        const values = before.slice(0, last);
        v.session.notice = LONG;
        v.session.changed();
        await tick();
        const lines = inside(v.frame());
        expect(lines.slice(0, values.length), `${rows} rows\n${v.frame()}`).toEqual(values);
        const at = lines.indexOf('notice row 1.');
        if (at >= 0) {
          under.push(rows);
          expect(lines.indexOf(BACK)).toBeGreaterThan(0);
          expect(lines.indexOf(BACK)).toBeLessThan(at);
          expect(lines.some((l) => l.startsWith('Dev site     '))).toBe(true);
          const end = lines.findIndex((l) => MORE.test(l));
          if (end >= 0) expect(end - at + Number(MORE.exec(lines[end])![1]), `${rows} rows`).toBe(40);
          else expect(lines).toContain('notice row 40.');
        } else {
          onLine.push(rows);
          expect(lines, `${rows} rows`).toContain('notice row 1. (39 lines hidden)');
        }
      }
      expect(under.length).toBeGreaterThan(5);
      expect(onLine.length).toBeGreaterThan(5);
      expect(Math.min(...under)).toBeGreaterThan(Math.max(...onLine));
      // The tallest window with no lines for the notice under the values still holds every value.
      await v.resize(100, Math.max(...onLine));
      const lines = inside(v.frame());
      expect(lines).toContain(BACK);
      expect(lines.some((l) => l.startsWith('Dev site     '))).toBe(true);
      expect(lines).toContain('notice row 1. (39 lines hidden)');
    });
  }

  for (const [what, over] of [['no notes', {}], ['a note', { pendingApply: true }]] as const) {
    it(`NM194: a long Bot says and a long Last update, with ${what}, have the same lines with a long notice as without one`, async () => {
      const at = '2026-12-22T10:05:00.000Z';
      const v = await start(routes(sited({
        ...over,
        report: { state: 'held', detail: 'crash '.repeat(80).trim(), at: Date.parse(at) },
        lastUpdate: { outcome: 'not-online', text: 'word '.repeat(200).trim(), finishedAt: at },
      })), { columns: 100, rows: 60 });
      await v.press(ENTER);
      await v.untilFn(() => inside(v.frame()).includes(BACK));
      const show = async (notice: string | null) => {
        v.session.notice = notice;
        v.session.changed();
        await tick();
        return inside(v.frame());
      };
      const places = new Set<string>();
      let cut = 0;
      for (let rows = 60; rows >= 12; rows--) {
        await v.resize(100, rows);
        const before = await show(null);
        const values = before.slice(0, before.findIndex((l) => NOTHING_CUT.test(l) || l === ''));
        if (values.includes(BACK)) {
          expect(values.some((l) => l.startsWith('Bot says     held off: crash'))).toBe(true);
          expect(values.some((l) => l.startsWith('Last update  '))).toBe(true);
          if (values.some((l) => l.endsWith('word...'))) cut++;
        }
        const lines = await show(LONG);
        expect(lines.slice(0, values.length), `${rows} rows\n${v.frame()}`).toEqual(values);
        const under = lines.includes('notice row 1.');
        if (!under) expect(lines, `${rows} rows`).toContain('notice row 1. (39 lines hidden)');
        places.add(under ? 'under' : 'line');
      }
      expect(cut).toBeGreaterThan(5);
      expect([...places]).toEqual(['under', 'line']);
    });
  }

  it('NM194: notes that the notice pushes off the bot screen are counted, and the count does not replace that of the notice', async () => {
    const v = await start(routes(sited({ pendingApply: true })), { columns: 100, rows: 32 });
    await v.press(ENTER);
    await v.untilFn(() => inside(v.frame()).includes(BACK));
    expect(v.frame()).not.toMatch(NOTHING_CUT);
    v.session.notice = LONG;
    v.session.changed();
    await tick();
    const lines = inside(v.frame());
    const count = lines.findIndex((l) => MORE.test(l));
    expect(count).toBeGreaterThan(0);
    expect(lines[count + 1]).toMatch(/^\d+ more lines do not fit: make the window taller\.$/);
  });

  for (const [name, keys, title] of [['Manager', ['m'], 'Bot Manager'], ['Source and updates', [ENTER, 'n'], 'Source and updates of mybot']] as const) {
    it(`NM194: ${name} under a notice of two lines counts the lines that the notice pushes off`, async () => {
      const v = await start(routes(running), { columns: 100, rows: 50 });
      await v.press(...keys);
      await v.untilFn(() => inside(v.frame())[0] === title);
      await tick(100);
      const plain = inside(v.frame()).slice(0, -4);
      while (plain.at(-1) === '') plain.pop();
      v.session.notice = 'one\ntwo';
      let cut = 0;
      for (let rows = plain.length + 12; rows >= 12; rows--) {
        await v.resize(100, rows);
        const lines = inside(v.frame());
        const at = lines.indexOf('one');
        expect(lines[at + 1], `${rows} rows\n${v.frame()}`).toBe('two');
        const count = lines.findIndex((l) => NOTHING_CUT.test(l));
        if (count < 0) expect(lines.slice(0, plain.length), `${rows} rows`).toEqual(plain);
        else {
          cut++;
          expect(count).toBeLessThan(at);
          expect(lines[count], `${rows} rows`).toBe(`${plain.length - count} more lines do not fit: make the window taller.`);
        }
      }
      expect(cut).toBeGreaterThan(0);
    });
  }

  it("NM194: the wizard's source list, longer than the window, shows the running fetch and no line about a cut", async () => {
    const reply = held();
    const many = Array.from({ length: 12 }, (_, i) => gitSource({ id: `s${i}`, url: `https://github.com/acme/src${i}.git` }));
    const f = routes(running).on('GET', '/api/sources', sourceList(many)).on('POST', '/api/sources/s11/fetch', reply.answer);
    const v = await start(f, { columns: 100, rows: 14 });
    await v.press('i');
    await v.until('src0');
    for (let i = 0; i < 11; i++) await v.press(DOWN);
    const picked = () => inside(v.frame()).filter((l) => l.startsWith('> '));
    expect(picked()).toEqual([expect.stringContaining('src11')]);
    expect(v.frame()).not.toMatch(NOTHING_CUT);
    await v.press('f');
    for (let rows = 14; rows >= 10; rows--) {
      await v.resize(100, rows);
      const lines = inside(v.frame());
      expect(lines.some((l) => /^Fetching .*src11\.$/.test(l)), `${rows} rows\n${v.frame()}`).toBe(true);
      expect(v.frame()).not.toMatch(NOTHING_CUT);
      expect(picked()).toEqual([expect.stringContaining('src11')]);
    }
    reply.release(ok({ success: true }));
  });

  it('NM194: the bot list with one body line shows the picked bot, with a long notice and without one', async () => {
    const f = routes(running).on('GET', '/api/bots', botList([running, { ...running, id: 'b2', displayName: 'other', name: 'other' }]));
    const v = await start(f, { columns: 160, rows: 6 });
    for (const notice of [null, LONG]) {
      v.session.notice = notice;
      v.session.changed();
      await tick();
      expect(inside(v.frame())[0]).toMatch(/^> mybot /);
      await v.press(DOWN);
      expect(inside(v.frame())[0]).toMatch(/^> other /);
      expect(v.frame()).not.toMatch(NOTHING_CUT);
      expect(inside(v.frame()).some((l) => l === '40 lines hidden')).toBe(notice !== null);
      await v.press(UP);
    }
  });

  it('NM194: the list with dumps of removed bots keeps the count of a long notice at every height', async () => {
    const f = routes(running).on('GET', '/api/bots/fleet/orphan-backups', ok({
      success: true, folders: [1, 2, 3].map((n) => ({ id: `gone${n}`, dumps: 2, folder: `backups/gone${n}/fleet-postgres` })),
    }));
    const v = await start(f, { columns: 100, rows: 30 });
    await v.until('Database dumps of removed instances');
    v.session.notice = LONG;
    for (let rows = 30; rows >= 8; rows--) {
      await v.resize(100, rows);
      const lines = inside(v.frame());
      const more = lines.map((l) => MORE.exec(l)).find((m) => m);
      expect(more, `${rows} rows\n${v.frame()}`).toBeTruthy();
      expect(lines.filter((l) => /^notice row \d+\.$/.test(l)).length + Number(more![1]), `${rows} rows`).toBe(40);
      expect(lines.some((l) => NOTHING_CUT.test(l)), `${rows} rows`).toBe(true);
      expect(lines.some((l) => l.startsWith('> mybot'))).toBe(true);
    }
  });

  it('NM194: a notice on one line keeps its start and the count of its other lines; a line too narrow for both has the count', () => {
    expect(noticeOnLine('one\ntwo', 60)).toBe('one (1 line hidden)');
    expect(noticeOnLine('one\ntwo\nthree\n', 60)).toBe('one (2 lines hidden)');
    expect(noticeOnLine('Could not stop mybot: the disk is full and nothing was changed', 50)).toBe('Could not stop mybot: the disk (2 lines hidden)');
    expect(noticeOnLine('Could not stop mybot', 16)).toBe('2 lines hidden');
    for (let width = 16; width <= 100; width++) expect(noticeOnLine(LONG, width).length).toBeLessThanOrEqual(width);
  });

  for (const [name, bot, keys, title, put] of SCREENS) {
    it(`${name}: the notice is split at its line breaks, a cut one says so, and the frame keeps its size`, async () => {
      const v = await start(routes(bot), { columns: 100, rows: 40 });
      for (const k of keys) await v.press(k);
      await v.untilFn(() => inside(v.frame()).some((l) => l.startsWith(title)));
      await tick(100);

      const show = async (text: string) => {
        put(v, text);
        v.session.changed();
        await tick();
      };
      const sized = (columns: number, rows: number) => {
        const lines = v.frame().split('\n');
        expect(lines, `${columns} by ${rows}`).toHaveLength(rows - 1);
        for (const l of lines) expect(l).toHaveLength(columns - 1);
      };

      await show(BROKEN);
      const at = inside(v.frame()).indexOf('Could not stop mybot: one');
      expect(at).toBeGreaterThan(0);
      expect(inside(v.frame()).slice(at, at + 4)).toEqual(['Could not stop mybot: one', 'two', '', 'four']);
      sized(100, 40);

      for (const [columns, rows] of [[100, 40], [80, 24], [80, 14], [100, 11], [45, 11]] as const) {
        await v.resize(columns, rows);
        await show(LONG);
        sized(columns, rows);
        const lines = inside(v.frame());
        // The bot screen keeps its values: where they leave no lines, the notice's first row and its count share the notice line.
        const oneLine = name === 'the bot screen' ? lines.map((l) => /^notice row 1\. \((\d+) lines hidden\)$/.exec(l)).find((m) => m) : undefined;
        const more = oneLine ?? lines.map((l) => MORE.exec(l)).find((m) => m);
        expect(more, `${name} ${columns} by ${rows}\n${v.frame()}`).toBeTruthy();
        const whole = oneLine ? 1 : lines.filter((l) => /^notice row \d+\.$/.test(l)).length;
        expect(whole + Number(more![1])).toBe(40);
        // Three lines of the screen and the empty line stay above it; the list of one bot has two.
        if (rows >= 24) expect(lines.indexOf('notice row 1.'), `${columns} by ${rows}`).toBeGreaterThanOrEqual(keys.length ? 4 : 3);
      }
    });
  }
});
