import { describe, expect, it } from 'vitest';
import { bottomRow, button, buttonRows, buttons, list, ListOptions, noticeLine, scrollText, wrapText } from '../../src/cli/tui/controls';
import { CLICK_HOLD_MS, keyLabel, MOVED_HOLD_MS, MOVED_TEXT, Ui } from '../../src/cli/tui/ui';
import { Headless } from './ui-headless';

const rowsOf = (count: number, word = 'row') => Array.from({ length: count }, (_, i) => `${word} ${i}.`);

describe.each([[120, 50], [80, 24]])('m10-5 ui at %i by %i', (columns, rows) => {
  const open = (show: (ui: Ui) => void, options = {}) => new Headless(show, columns, rows, options);

  /** Does the same to two fresh screens, by click and by key, and expects the same calls and the same frame. */
  function sameByClickAndKey(make: () => { h: Headless; calls: unknown[] }, click: (h: Headless) => void, key: (h: Headless) => void): unknown[] {
    const [a, b] = [make(), make()];
    click(a.h);
    b.h.wait(a.h.now);
    key(b.h);
    expect(b.calls).toEqual(a.calls);
    expect(b.h.text()).toBe(a.h.text());
    expect([a.h.problems(), b.h.problems()]).toEqual([[], []]);
    return a.calls;
  }

  describe('the areas and the layers', () => {
    it('gives a click to the area drawn last and not to the one below', () => {
      const hit: unknown[] = [];
      const h = open((ui) => {
        ui.area({ x: 0, y: 0, w: 40, h: 10, onClick: (dx, dy) => hit.push(['below', dx, dy]) });
        ui.area({ x: 5, y: 5, w: 10, h: 2, onClick: (dx, dy) => hit.push(['top', dx, dy]) });
      });
      h.click(6, 6).click(1, 2).click(15, 6).click(60, 20);
      expect(hit).toEqual([['top', 1, 1], ['below', 1, 2], ['below', 15, 6]]);
    });

    function layered() {
      const hit: string[] = [];
      const st = { over: true };
      const h = open((ui) => {
        ui.screen('home');
        button(ui, 'b', 0, 0, 'Below', { key: 'b', onPress: () => hit.push('below') });
        list(ui, 'l', 0, 2, 20, 5, { rows: rowsOf(20), onMove: () => hit.push('moved') });
        ui.answer((k) => hit.push(`home ${k}`) > 0);
        if (!st.over) return;
        ui.layer('ask');
        button(ui, 'keep', 30, 10, 'Keep', { key: 'n', onPress: () => hit.push('keep') });
        button(ui, 'more', 30, 11, 'More', { key: 'm', onPress: () => hit.push('more') });
      });
      return { h, hit, st };
    }

    it('gives every click, key and wheel step to the top layer and none to the one under it', () => {
      const { h, hit, st } = layered();
      expect(h.ui.takesClick(2, 0)).toBe(false);
      h.click(2, 0).click(3, 4).wheel('down', 3, 4).key('b', 'q', 'pagedown');
      expect(hit).toEqual([]);
      expect(h.has('row 0.')).toBe(true);
      h.key('n').clickText('More');
      expect(hit).toEqual(['keep', 'more']);
      st.over = false;
      h.wait(0).key('b', 'q', 'm').clickText('Below');
      expect(hit).toEqual(['keep', 'more', 'below', 'home q', 'home m', 'below']);
    });

    it('keeps Tab in the top layer, and each layer has its own focus', () => {
      const { h, st } = layered();
      expect(h.ui.focused).toBe('keep');
      const seen = [1, 2, 3].map(() => h.key('tab').ui.focused);
      expect(seen).toEqual(['more', 'keep', 'more']);
      st.over = false;
      expect(h.wait(0).ui.focused).toBe('b');
      expect(h.key('tab').ui.focused).toBe('l');
      st.over = true;
      expect(h.wait(0).ui.focused).toBe('keep');
      st.over = false;
      expect(h.wait(0).ui.focused).toBe('l');
    });

    it('gives a screen the focus it had when it comes back', () => {
      const st = { page: 'one' };
      const h = open((ui) => {
        ui.screen(st.page);
        ['a', 'b', 'c'].forEach((id, i) => button(ui, id, 0, i, id, { onPress: () => {} }));
      });
      h.key('tab', 'tab');
      st.page = 'two';
      expect(h.wait(0).ui.focused).toBe('a');
      st.page = 'one';
      expect(h.wait(0).ui.focused).toBe('c');
    });

    it('keeps what a list and a text remember apart on each screen and layer, also under one id', () => {
      const st = { page: 'one', over: true };
      const h = open((ui) => {
        ui.screen(st.page);
        list(ui, 'rows', 0, 0, 20, 5, { rows: rowsOf(3, 'low') });
        scrollText(ui, 'text', 0, 6, 20, 5, { lines: rowsOf(4, 'short') });
        if (!st.over) return;
        ui.layer('pick');
        list(ui, 'rows', 30, 0, 20, 5, { rows: rowsOf(20, 'high') });
        scrollText(ui, 'text', 30, 6, 20, 5, { lines: rowsOf(20, 'long') });
      });
      h.key(...Array<string>(19).fill('down'));
      expect([h.has('> high 19.'), h.has('> low 0.')]).toEqual([true, true]);
      h.key('tab', 'end');
      expect([h.has('long 19.'), h.has('short 0.')]).toEqual([true, true]);
      st.over = false;
      h.wait(0).key('down');
      expect(h.has('> low 1.')).toBe(true);
      st.page = 'two';
      expect(h.wait(0).has('> low 0.')).toBe(true);
      st.page = 'one';
      expect(h.wait(0).has('> low 1.')).toBe(true);
    });

    it('gives nothing to a control that is not drawn', () => {
      const st = { drawn: false, hits: 0 };
      const h = open((ui) => {
        ui.canvas.text(0, 0, 'Go');
        if (st.drawn) button(ui, 'go', 0, 0, 'Go', { key: 'g', onPress: () => st.hits++ });
        button(ui, 'other', 0, 2, 'Other', { onPress: () => {} });
      });
      h.click(1, 0).key('g', 'tab');
      expect([st.hits, h.ui.focused]).toEqual([0, 'other']);
      expect(() => h.clickText('Go')).toThrow('Nothing to click shows "Go"');
      st.drawn = true;
      h.wait(0).key('g').clickText('Go');
      expect(st.hits).toBe(2);
      expect(h.ui.focused).toBe('go');
      st.drawn = false;
      h.wait(0).click(1, 0).key('g');
      expect([st.hits, h.ui.focused]).toEqual([2, 'other']);
    });
  });

  describe('the time without clicks', () => {
    function steps() {
      const st = { over: false, hits: 0 };
      const h = open((ui) => {
        button(ui, 'go', 0, 0, 'Go', { key: 'g', onPress: () => { st.hits++; st.over = true; } });
        if (!st.over) return;
        ui.layer('box');
        button(ui, 'close', 0, 0, 'Close', { key: 'c', onPress: () => { st.hits++; st.over = false; } });
      });
      return { h, st };
    }
    const press = { type: 'click', x: 2, y: 0 } as const;

    it('answers a double click with one step, also when the layer closes, and a click after it acts', () => {
      const { h, st } = steps();
      h.doubleClick(2, 0);
      expect(st).toEqual({ over: true, hits: 1 });
      h.wait(349).send(press);
      expect(st).toEqual({ over: true, hits: 1 });
      h.wait(1).send(press);
      expect(st).toEqual({ over: false, hits: 2 });
      h.wait(349).send(press);
      expect(st.hits).toBe(2);
      h.wait(1).send(press);
      expect(st).toEqual({ over: true, hits: 3 });
    });

    it('holds clicks after the screen itself changed, and never holds keys', () => {
      const st = { page: 'one', hits: 0 };
      const h = open((ui) => {
        ui.screen(st.page);
        button(ui, 'go', 0, 0, 'Go', { key: 'g', onPress: () => { st.hits++; st.page = st.page === 'one' ? 'two' : 'one'; } });
      });
      h.send(press);
      expect(st.hits).toBe(0);
      h.doubleClick(2, 0);
      expect(st).toEqual({ page: 'two', hits: 1 });
      h.key('g', 'g', 'enter');
      expect(st.hits).toBe(4);
    });

    it('takes both clicks of a double click when no layer changed', () => {
      let hits = 0;
      open((ui) => { button(ui, 'go', 0, 0, 'Go', { onPress: () => hits++ }); }).doubleClickText('Go');
      expect(hits).toBe(2);
    });
  });

  describe('a click after news put something else under the pointer', () => {
    /** Buttons beside each other, one that never moves, a list and a layer; M puts C before the others as news does in `st`. */
    function moving(labels = ['A', 'B']) {
      const hits: string[] = [];
      const st = { labels, rows: ['r1', 'r2', 'r3'], texts: '', over: false };
      const press = (what: string) => () => { hits.push(what); };
      const h = open((ui) => {
        ui.screen('home');
        buttons(ui, 0, 0, 60, st.labels.map((label) => ({ label, key: label.toLowerCase(), onPress: press(label) })));
        button(ui, 'still', 0, 2, 'Still', { onPress: press('still') });
        list(ui, 'l', 0, 4, 20, 5, { rows: st.rows.map((r) => r + st.texts), ids: st.rows, clickOpens: true, onOpen: (i) => hits.push(st.rows[i]) });
        ui.scroll('s', 30, 4, 30, 6, 12, (y) => { list(ui, 'inner', 30, y + 1, 30, 9, { rows: st.rows, ids: st.rows, clickOpens: true, onOpen: (i) => hits.push(`inner ${st.rows[i]}`) }); });
        ui.answer((k) => {
          if (k !== 'm') return false;
          st.labels = ['C', ...labels];
          return true;
        });
        if (!st.over) return;
        ui.layer('box');
        button(ui, 'close', 0, 0, 'Close', { tab: false, onPress: press('close') });
      });
      h.wait(1000);
      /** News that is not drawn yet, and news that is. */
      const comes = (change: Partial<typeof st>) => { Object.assign(st, change); h.ui.pending = true; };
      const news = (change: Partial<typeof st>) => { comes(change); h.wait(0); };
      /** A click so many milliseconds later, with no draw and no wait before it. */
      const click = (after: number, x = 2, y = 0) => {
        h.now += after;
        h.send({ type: 'click', x, y });
      };
      return { h, st, hits, comes, news, click };
    }

    it('does nothing but tell that for 600 ms, and presses the button after them', () => {
      const { h, hits, news, click } = moving();
      h.key('tab');
      news({ labels: ['C', 'A', 'B'] });
      for (const after of [100, MOVED_HOLD_MS - 101]) {
        click(after);
        expect([hits, h.ui.focused, h.has(MOVED_TEXT), h.problems()]).toEqual([[], 'B', true, []]);
        h.key('x');
        expect(h.has(MOVED_TEXT)).toBe(false);
      }
      click(1);
      expect([hits, h.ui.focused, h.has(MOVED_TEXT)]).toEqual([['C'], 'C', false]);
    });

    it('acts at once when a key of the person or a new size of the window moved it', () => {
      const byKey = moving();
      byKey.h.key('m');
      byKey.click(0);
      expect(byKey.hits).toEqual(['C']);
      const bySize = moving();
      bySize.st.labels = ['C', 'A'];
      bySize.h.resize(columns - 1, rows);
      bySize.click(0);
      expect(bySize.hits).toEqual(['C']);
    });

    it('is not taken by a button that came where none was', () => {
      const { h, hits, news, click } = moving([]);
      news({ labels: ['A'] });
      click(100);
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], true]);
      click(MOVED_HOLD_MS);
      expect(hits).toEqual(['A']);
    });

    it('does nothing and says nothing where the button went away', () => {
      const { h, hits, news, click } = moving();
      news({ labels: ['A'] });
      click(100, 12);
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], false]);
    });

    it('acts at once on a button that stands where it stood', () => {
      const { hits, news, click } = moving();
      news({ labels: ['C', 'A', 'B'] });
      click(0, 2, 2);
      expect(hits).toEqual(['still']);
    });

    it('holds no key back', () => {
      const { h, hits, news } = moving();
      news({ labels: ['C', 'A', 'B'] });
      h.key('c', 'a');
      expect(hits).toEqual(['C', 'A']);
    });

    it('waits from the last of two changes', () => {
      const { hits, news, click, h } = moving();
      news({ labels: ['C', 'A', 'B'] });
      h.wait(400);
      news({ labels: ['B', 'A'] });
      click(MOVED_HOLD_MS - 1);
      expect(hits).toEqual([]);
      click(1);
      expect(hits).toEqual(['B']);
    });

    it('acts on a button that stood there before the news and is back by a key', () => {
      const { h, hits, news, click } = moving(['C', 'A']);
      news({ labels: ['A'] });
      h.key('m');
      click(0);
      expect(hits).toEqual(['C']);
    });

    it('is held for a layer that news opened over the button, longer than the one rule for layers, and is silent beside its buttons', () => {
      const { h, hits, news, click } = moving();
      news({ over: true });
      click(100, 2, 2);
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], false]);
      click(CLICK_HOLD_MS);
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], true]);
      click(MOVED_HOLD_MS - CLICK_HOLD_MS - 100);
      expect(hits).toEqual(['close']);
    });

    it('is not taken by another button without a stop for Tab that came at the same place', () => {
      const hits: string[] = [];
      let label = 'Yes';
      const h = open((ui) => { const now = label; button(ui, now, 0, 0, now, { tab: false, onPress: () => hits.push(now) }); });
      h.wait(1000);
      label = 'All';
      h.wait(0).send({ type: 'click', x: 2, y: 0 });
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], true]);
      expect(h.clickText('All') && hits).toEqual(['All']);
    });

    it('goes by the row that shows of a list whose first rows are out of view', () => {
      const { h, hits, news, click } = moving();
      h.wheel('down', 32, 9);
      expect(h.lines()[5].slice(32)).toBe('r3');
      news({ rows: ['r1', 'r2', 'new'] });
      click(0, 32, 5);
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], true]);
    });

    it('acts on what the first frame showed once the time without clicks is over', () => {
      let hits = 0;
      const h = open((ui) => { button(ui, 'go', 0, 0, 'Go', { onPress: () => hits++ }); });
      h.now = CLICK_HOLD_MS;
      h.send({ type: 'click', x: 2, y: 0 });
      expect(hits).toBe(1);
    });

    it('is not taken by a button that acts on another thing since the news', () => {
      const hits: string[] = [];
      let bot = 'one';
      const h = open((ui) => { const now = bot; button(ui, 'start', 0, 0, 'Start', { part: now, onPress: () => hits.push(now) }); });
      h.wait(1000);
      bot = 'two';
      h.wait(0).send({ type: 'click', x: 2, y: 0 });
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], true]);
      expect(h.clickText('Start') && hits).toEqual(['two']);
    });

    it('counts from the news that the answer to a click that was not taken shows', () => {
      const { hits, st, news, click } = moving();
      news({ labels: ['C', 'A', 'B'] });
      st.labels = ['B', 'A'];
      click(500);
      click(MOVED_HOLD_MS - 1);
      expect(hits).toEqual([]);
      click(1);
      expect(hits).toEqual(['B']);
    });

    it('counts from news that is drawn with the answer to a key, a click or the wheel, which still act on what was seen', () => {
      for (const [event, done] of [[{ type: 'key', name: 'c' }, []], [{ type: 'key', name: 'a' }, ['A']], [{ type: 'click', x: 2, y: 0 }, ['A']], [{ type: 'wheel', dir: 'down', x: 2, y: 0 }, []]] as const) {
        const { h, hits, comes, click } = moving();
        comes({ labels: ['C', 'A', 'B'] });
        h.send(event);
        expect([hits, h.lines()[0].startsWith('[ C (C) ]') || h.lines()[0].startsWith('> C (C) <')]).toEqual([done, true]);
        click(100);
        expect([hits, h.has(MOVED_TEXT), h.problems()]).toEqual([done, true, []]);
        click(MOVED_HOLD_MS);
        expect(hits).toEqual([...done, 'C']);
      }
    });

    it('gives a key to what was seen when a layer came and is not drawn yet, and keeps a line that came with it', () => {
      const { h, hits, comes } = moving();
      comes({ over: true });
      h.ui.notice('Something ended.');
      h.key('b');
      expect([hits, h.has('Something ended.'), h.has('Close')]).toEqual([['B'], true, true]);
    });

    it('takes the row that was seen in a list that got shorter and is not drawn yet', () => {
      const hits: string[] = [];
      let all = rowsOf(20);
      const h = open((ui) => { const now = all; list(ui, 'l', 0, 0, 20, 5, { rows: now, ids: now, clickOpens: true, onOpen: (i) => hits.push(now[i]) }); });
      h.wait(1000);
      for (let i = 0; i < 6; i++) h.wheel('down', 2, 2);
      expect(h.lines()[2]).toBe('  row 18.');
      all = rowsOf(6);
      h.ui.pending = true;
      h.send({ type: 'click', x: 2, y: 2 });
      expect(hits).toEqual(['row 18.']);
    });

    it('acts on what a key of the person put there after the news did', () => {
      const { h, hits, news, click } = moving();
      news({ labels: ['B', 'A'] });
      h.now += 100;
      h.key('m');
      click(400);
      expect([hits, h.has(MOVED_TEXT)]).toEqual([['C'], false]);
    });

    it('is not taken on what a key put there while news was not drawn yet, and is on a button that did not move', () => {
      const { h, hits, comes, click } = moving();
      comes({ rows: ['r0', 'r1', 'r2'] });
      h.key('m');
      for (const [x, y] of [[2, 0], [2, 5]]) {
        h.key('x');
        click(0, x, y);
        expect([hits, h.has(MOVED_TEXT)]).toEqual([[], true]);
      }
      click(100, 2, 2);
      expect(hits).toEqual(['still']);
      click(MOVED_HOLD_MS - 101);
      expect(hits).toEqual(['still']);
      click(1);
      expect(hits).toEqual(['still', 'C']);
    });

    it('counts a new size of the window as news while news is not drawn yet', () => {
      const { h, hits, comes, click } = moving();
      comes({ labels: ['C', 'A'] });
      h.resize(columns - 1, rows);
      click(100);
      expect([hits, h.has(MOVED_TEXT)]).toEqual([[], true]);
    });

    it('tells what a key asked for from what the drawing itself asked for, which the next frame shows', () => {
      const hits: string[] = [];
      const st = { label: 'A', draws: false };
      const h = open((ui) => {
        const now = st.label;
        button(ui, now, 0, 0, now, { onPress: () => hits.push(now) });
        if (st.draws) ui.pending = true;
        ui.answer((key) => {
          st.label = key.toUpperCase();
          return ui.pending = true;
        });
      });
      h.wait(1000);
      const click = () => h.send({ type: 'click', x: 2, y: 0 });
      h.key('b');
      click();
      expect(hits).toEqual(['B']);
      st.draws = true;
      h.wait(0).key('c');
      click();
      expect([hits, h.has(MOVED_TEXT)]).toEqual([['B'], true]);
    });

    it('acts at once on what came into view with the focus that a key moved', () => {
      const hits: string[] = [];
      const h = open((ui) => ui.scroll('fields', 0, 0, 30, 8, 20, (y) => {
        for (let i = 0; i < 10; i++) button(ui, `b${i}`, 0, y + i * 2, `Button ${i}`, { onPress: () => hits.push(`b${i}`) });
      }));
      h.wait(1000).key('tab', 'tab', 'tab', 'tab', 'tab');
      const { x, y } = h.find('Button 5')[0];
      expect(h.has('above')).toBe(true);
      h.send({ type: 'click', x, y });
      expect([hits, h.has(MOVED_TEXT)]).toEqual([['b5'], false]);
    });

    it('goes by what a row of a list stands for, also in a part that scrolls, and not by its text', () => {
      const { h, hits, news, click } = moving();
      news({ texts: ' changed' });
      click(0, 2, 5);
      expect(hits).toEqual(['r2']);
      news({ rows: ['new', 'r1', 'r2', 'r3'] });
      for (const [x, y, now] of [[2, 5, 'r1'], [32, 7, 'inner r1']] as const) {
        click(0, x, y);
        expect([hits.length, h.has(MOVED_TEXT)]).toEqual([1, true]);
        h.now += MOVED_HOLD_MS;
        click(0, x, y);
        expect(hits.pop()).toBe(now);
        h.now -= MOVED_HOLD_MS;
      }
    });
  });

  describe('the order of a key', () => {
    function three(opt: { uses?: string[]; field?: boolean; answers?: string[] } = {}) {
      const calls: string[] = [];
      const h = open((ui) => {
        ui.control('first', {
          x: 0, y: 0, w: 5, h: 1,
          onKey: (k) => Boolean(opt.uses?.includes(k)) && calls.push(`control ${k}`) > 0,
          ...(opt.field ? { onPaste: (t: string) => calls.push(`paste ${t}`) } : {}),
        });
        for (const key of ['x', 'tab', 'down', 'f5']) if (opt.uses) ui.key(key, () => calls.push(`button ${key}`));
        button(ui, 'second', 0, 1, 'Second', { onPress: () => {} });
        button(ui, 'third', 0, 2, 'Third', { onPress: () => {} });
        ui.answer((k) => Boolean(opt.answers?.includes(k)) && calls.push(`screen ${k}`) > 0);
      });
      return { h, calls };
    }

    it('asks the control in focus, then the buttons, then Tab, then the screen, then the arrows', () => {
      const used = three({ uses: ['x', 'tab'], answers: ['x', 'tab', 'down', 'f5', 'q'] });
      used.h.key('x', 'tab', 'down', 'f5', 'q');
      expect(used.calls).toEqual(['control x', 'control tab', 'button down', 'button f5', 'screen q']);
      expect(used.h.ui.focused).toBe('first');
      const free = three({ answers: ['tab', 'down'] });
      free.h.key('tab', 'down');
      expect([free.calls, free.h.ui.focused]).toEqual([['screen down'], 'second']);
    });

    it('goes through the controls in drawing order with Tab, back with Shift+Tab, and round at both ends', () => {
      const { h } = three();
      const walk = (...keys: string[]) => keys.map((k) => h.key(k).ui.focused);
      expect(walk('tab', 'tab', 'tab')).toEqual(['second', 'third', 'first']);
      expect(walk('shift-tab', 'shift-tab', 'shift-tab')).toEqual(['third', 'second', 'first']);
      expect(walk('down', 'right', 'up', 'left')).toEqual(['second', 'third', 'second', 'first']);
      h.key('tab');
      expect(h.lines()[1]).toBe('> Second <');
      expect(h.lines()[2]).toBe('[ Third ]');
    });

    it('leaves a field with Tab and not with an arrow', () => {
      const { h } = three({ field: true });
      expect(h.key('down', 'right').ui.focused).toBe('first');
      expect(h.key('tab').ui.focused).toBe('second');
    });

    it('gives a paste to the field in focus, and presses nothing when there is none', () => {
      const { h, calls } = three({ field: true, uses: [], answers: ['x', 'enter'] });
      h.paste('x\r');
      expect(calls).toEqual(['paste x\r']);
      h.clickText('Second').paste('x').paste('enter');
      expect(calls).toHaveLength(1);
      expect(h.ui.focused).toBe('second');
      expect(h.has('Nothing here takes pasted text. Go to a field first, then paste.')).toBe(true);
    });

    it('moves the focus where a handler asks for it', () => {
      const { h } = three();
      h.ui.focus('third');
      expect(h.wait(0).ui.focused).toBe('third');
      h.ui.focus('nowhere');
      expect(h.wait(0).ui.focused).toBe('third');
    });
  });

  it('tells the repeat of a key held down from a new press, by the time since the same key', () => {
    const seen = (...presses: Array<[number, string]>) => {
      const told: boolean[] = [];
      const h = open((ui) => ui.answer(() => told.push(ui.repeated) > 0));
      for (const [at, name] of presses) h.wait(at - h.now).key(name);
      return told;
    };
    expect(seen([0, 'y'], [1099, 'y'], [1548, 'Y'])).toEqual([false, true, true]);
    expect(seen([0, 'y'], [1100, 'y'], [2199, 'y'])).toEqual([false, false, true]);
    expect(seen([0, 'y'], [500, 'y'], [950, 'y'], [1500, 'y'])).toEqual([false, true, false, true]);
    expect(seen([0, 'y'], [10, 'x'], [20, 'y'], [30, 'y'])).toEqual([false, false, false, true]);
  });

  describe('the problems', () => {
    it('reports a key and an id that two controls have on one screen, and none on two layers', () => {
      const pair = (ui: Ui, over: boolean) => {
        button(ui, 'a', 0, 0, 'A', { key: 'x', onPress: () => {} });
        if (over) ui.layer('over');
        button(ui, 'a', 0, 1, 'B', { key: 'X', onPress: () => {} });
      };
      expect(open((ui) => pair(ui, false)).problems()).toEqual(['two controls on one screen have the id "a"', 'two controls on one screen use the key X']);
      expect(open((ui) => pair(ui, true)).problems()).toEqual([]);
    });

    it('reports a text cut without its whole mark and what lies outside the window, and not a text cut with it', () => {
      const h = open((ui) => {
        ui.canvas.text(0, 0, 'running, update waiting', 'text', 12);
        ui.canvas.text(0, 1, 'narrow', 'text', 2);
        ui.canvas.text(0, 2, 'no room', 'text', 0);
        ui.canvas.text(0, rows, 'lost');
        button(ui, 'wide', columns - 6, 3, 'Too wide', { onPress: () => {} });
      });
      expect(h.lines()[0]).toBe('running, ...');
      expect(h.problems()).toEqual([
        'the button "Too wide" does not fit its place',
        'cut without its mark at column 0, row 1: "narrow"',
        'cut without its mark at column 0, row 2: "no room"',
        `outside the window at column 0, row ${rows}: "lost"`,
        `cut without its mark at column ${columns - 4}, row 3: "Too wide"`,
      ]);
    });

    it('reports a list and a text with no room for their counts, and only the last frame', () => {
      const st = { h: 2 };
      const h = open((ui) => {
        list(ui, 'l', 0, 0, 20, st.h, { rows: rowsOf(9) });
        scrollText(ui, 's', 0, 10, 20, st.h, { lines: rowsOf(9) });
      });
      expect(h.problems()).toEqual(['l', 's'].map(() => 'a list or a text of 9 rows has no room for its counts in 2'));
      expect(h.lines().slice(0, 3)).toEqual(['> row 0.', '  row 1.', '']);
      st.h = 3;
      expect(h.wait(0).problems()).toEqual([]);
    });
  });

  describe('the buttons', () => {
    it('answers a click, its key, Enter and Space the same way', () => {
      const make = () => {
        const calls: unknown[] = [];
        const h = open((ui) => {
          button(ui, 'save', 2, 1, 'Save', { key: 's', onPress: () => calls.push('save') });
          noticeLine(ui, 0, rows - 1);
        });
        return { h, calls };
      };
      for (const key of ['s', 'S', 'enter', ' ']) expect(sameByClickAndKey(make, (h) => h.clickText('Save'), (h) => h.key(key))).toEqual(['save']);
    });

    it('shows its key in brackets, and each kind and state with a look of its own', () => {
      const draw = (colours: boolean) => open((ui) => {
        const none = () => {};
        button(ui, 'first', 0, 0, 'Save', { key: 'f5', onPress: none });
        button(ui, 'plain', 0, 1, 'Save', { key: 'ctrl-e', onPress: none });
        button(ui, 'main', 0, 2, 'Save', { main: true, onPress: none });
        button(ui, 'off', 0, 3, 'Save', { disabled: 'No.', onPress: none });
        button(ui, 'mainoff', 0, 4, 'Save', { main: true, disabled: 'No.', onPress: none });
      }, { colours });
      const lines = (h: Headless) => h.lines().slice(0, 5);
      expect(lines(draw(false))).toEqual(['> Save (F5) <', '[ Save (Ctrl+E) ]', '[[ Save ]]', '( Save )', '(( Save ))']);
      expect(lines(draw(true))[2]).toBe('   Save');
      expect(lines(draw(false).key('tab', 'tab'))[2]).toBe('[> Save <]');
      const looks = draw(true).ui.canvas.styledRows().slice(0, 5).map((r) => r.slice(0, r.indexOf('m')));
      expect(new Set(looks).size).toBe(4);
      expect(looks[3]).toBe(looks[4]);
    });

    it('puts the focus on the safe one whenever its layer opens', () => {
      const st = { over: true, said: '' };
      const h = open((ui) => {
        button(ui, 'go', 0, 0, 'Go', { onPress: () => {} });
        if (!st.over) return;
        ui.layer('ask');
        button(ui, 'yes', 0, 5, 'Remove', { onPress: () => { st.said += 'yes'; } });
        button(ui, 'no', 0, 6, 'Keep', { safe: true, onPress: () => { st.said += 'no'; } });
      });
      h.key('enter', 'shift-tab', 'enter');
      st.over = false;
      h.wait(0);
      st.over = true;
      h.wait(0).key('enter');
      expect(st.said).toBe('noyesno');
    });

    it('says why a button cannot be used, by click and by key, and does not press it', () => {
      const make = () => {
        const calls: unknown[] = [];
        const h = open((ui) => {
          button(ui, 'u', 0, 0, 'Update', { key: 'u', disabled: 'No update is waiting.', onPress: () => calls.push('update') });
          noticeLine(ui, 3, 5);
        });
        return { h, calls };
      };
      expect(sameByClickAndKey(make, (h) => h.clickText('Update'), (h) => h.key('u'))).toEqual([]);
      expect(make().h.key('u').lines()[5]).toBe('   No update is waiting.');
    });

    const items = (calls: string[]) => ['One', 'Two', 'Three', 'Four'].map((label, i) => ({ label, key: String(i + 1), onPress: () => { calls.push(label); } }));

    it('goes to a new row when a button does not fit, and every one takes its click and its key', () => {
      const calls: string[] = [];
      let used = 0;
      const h = open((ui) => { used = buttons(ui, 2, 1, 24, items(calls)); });
      expect(h.lines().slice(1, 4)).toEqual(['  > One (1) < [ Two (2) ]', '  [ Three (3) ]', '  [ Four (4) ]']);
      expect([used, buttonRows(items([]), 24), buttonRows(items([]), 22), buttonRows([], 24)]).toEqual([3, 3, 4, 0]);
      for (const label of ['One', 'Two', 'Three', 'Four']) h.clickText(label);
      h.key('1', '2', '3', '4');
      expect(calls).toEqual(['One', 'Two', 'Three', 'Four', 'One', 'Two', 'Three', 'Four']);
      expect(h.problems()).toEqual([]);
    });

    it('keeps a button inside the room of its row, and reports one that is too wide for it', () => {
      const h = open((ui) => {
        buttons(ui, 0, 0, 14, [{ label: 'Turn on the dev site', key: 'd', onPress: () => {} }]);
        ui.canvas.text(14, 0, '|');
      });
      expect(h.lines()[0]).toBe('> Turn on... <|');
      expect(h.problems()).toEqual(['the button "Turn on the dev site" does not fit its place']);
    });

    it('draws the bottom row on the last rows of the window, over what stands there', () => {
      const calls: string[] = [];
      let used = 0;
      const wide = Array.from({ length: 9 }, (_, i) => ({ label: `Button number ${i}`, onPress: () => { calls.push(String(i)); } }));
      const h = open((ui) => {
        ui.canvas.fill(0, 0, columns, rows - 3);
        ui.canvas.text(columns - 5, rows - 1, 'under');
        used = bottomRow(ui, wide);
      });
      expect(used).toBe(columns === 120 ? 2 : 3);
      expect(h.lines()[rows - used].startsWith('> Button number 0 < [ Button number 1 ]')).toBe(true);
      expect(h.lines()[rows - 1].endsWith('[ Button number 8 ]')).toBe(true);
      h.clickText('Button number 8');
      expect(calls).toEqual(['8']);
      expect(h.problems()).toEqual([]);
    });

    it('gives a click beside the buttons of the bottom row to nothing that lies under it', () => {
      const moved: number[] = [];
      const h = open((ui) => {
        list(ui, 'l', 0, 0, columns, rows, { rows: rowsOf(rows), onMove: (i) => moved.push(i) });
        bottomRow(ui, [{ label: 'Quit', onPress: () => {} }]);
      });
      h.click(columns - 1, rows - 1);
      expect(moved).toEqual([]);
      h.click(columns - 1, rows - 2);
      expect(moved).toEqual([rows - 2]);
    });

    it('names the keys as they stand on a keyboard', () => {
      expect(['b', 'f5', 'esc', 'ctrl-e', 'shift-tab', 'pageup', ' '].map(keyLabel)).toEqual(['B', 'F5', 'Esc', 'Ctrl+E', 'Shift+Tab', 'PgUp', 'Space']);
    });
  });

  describe('the notice line', () => {
    it('shows a notice until the next key or click, and one that is kept for its time', () => {
      const h = open((ui) => noticeLine(ui, 2, 4));
      h.ui.notice('Saved.', 'good');
      expect(h.wait(0).lines()[4]).toBe('  Saved.');
      expect(h.wait(9000).wheel('up', 0, 0).has('Saved.')).toBe(true);
      expect(h.key('q').has('Saved.')).toBe(false);
      h.wait(5000);
      h.ui.notice('Music Bot: finished.', 'good', 3000);
      expect(h.wait(0).key('q').wait(2999).key('q').has('Music Bot: finished.')).toBe(true);
      expect(h.wait(1).has('Music Bot: finished.')).toBe(true);
      expect(h.click(0, 0).has('Music Bot: finished.')).toBe(false);
    });

    it('stands from when the window shows its frame, and says whether that held its whole text', () => {
      const st = { room: 0 };
      const told: boolean[] = [];
      const h = open((ui) => { ui.takeNotice(st.room); });
      const show = (at: number) => { h.wait(0); h.ui.shown(h.ui.held, at); };
      const notice = (text: string) => h.ui.notice(text, 'good', 3000, (whole) => told.push(whole));
      notice('Music Bot: finished.');
      for (const room of [0, 19]) {
        st.room = room;
        show(5000);
        expect(h.ui.noticeLeft(9000)).toBe(3000);
      }
      expect(told).toEqual([]);
      st.room = 20;
      show(9000);
      show(9500);
      expect(h.ui.noticeLeft(10_000)).toBe(2000);
      expect(told).toEqual([true]);
      notice('x'.repeat(columns + 1));
      st.room = columns;
      show(20_000);
      expect(told).toEqual([true, false]);
      expect(h.ui.noticeLeft(23_000)).toBe(0);
    });

    it('shows it once: on the top layer, and above the last row when no line was drawn there', () => {
      const st = { over: false, line: true };
      const h = open((ui) => {
        noticeLine(ui, 0, 0);
        if (!st.over) return;
        ui.layer('box');
        if (st.line) noticeLine(ui, 0, 7);
      });
      h.ui.notice('Here.');
      expect(h.wait(0).find('Here.')).toEqual([{ x: 0, y: 0 }]);
      st.over = true;
      expect(h.wait(0).find('Here.')).toEqual([{ x: 0, y: 7 }]);
      st.line = false;
      expect(h.wait(0).find('Here.')).toEqual([{ x: 0, y: rows - 2 }]);
    });

    it('takes the click where it covers a control, and reports that control', () => {
      let hits = 0;
      const h = open((ui) => {
        button(ui, 'top', 0, 0, 'Top', { onPress: () => {} });
        button(ui, 'hidden', 0, rows - 2, 'Hidden', { onPress: () => hits++ });
        button(ui, 'last', 0, rows - 1, 'Last', { onPress: () => {} });
      });
      expect(h.problems()).toEqual([]);
      h.paste('x');
      expect(h.has('Hidden')).toBe(false);
      expect(h.problems()).toEqual(['the notice covers the control "hidden"']);
      h.click(2, rows - 2);
      expect([hits, h.ui.focused, h.has('Hidden'), h.problems()]).toEqual([0, 'top', true, []]);
      h.click(2, rows - 2);
      expect(hits).toBe(1);
    });
  });

  describe('the list', () => {
    const room = 8;
    function lists(count: number, o: Partial<ListOptions> = {}, h = room) {
      const calls: unknown[] = [];
      const screen = open((ui) => {
        list(ui, 'l', 2, 1, 30, h, { rows: rowsOf(count), onMove: (i) => calls.push(i), onOpen: (i) => calls.push(`open ${i}`), noun: ['bot', 'bots'], ...o });
        button(ui, 'after', 0, 20, 'After', { onPress: () => calls.push('after') });
      });
      const shown = () => screen.lines().slice(1, 1 + h).map((l) => l.slice(2));
      return { h: screen, calls, shown };
    }

    it('shows every row and no count when all fit', () => {
      const { h, shown } = lists(room);
      expect(shown()).toEqual(rowsOf(room).map((r, i) => (i ? `  ${r}` : `> ${r}`)));
      expect(h.problems()).toEqual([]);
    });

    it('shows its counts when it does not fit, and one row by its name', () => {
      const { h, shown } = lists(20);
      expect(shown()).toEqual(['', '> row 0.', ...[1, 2, 3, 4, 5].map((i) => `  row ${i}.`), 'v 14 more bots below']);
      h.key('end');
      expect(shown()).toEqual(['^ 14 more bots above', ...[14, 15, 16, 17, 18].map((i) => `  row ${i}.`), '> row 19.', '']);
      h.key('up', 'up', 'up', 'up', 'up', 'up');
      expect([shown()[0], shown()[7]]).toEqual(['^ 13 more bots above', 'v 1 more bot below']);
      expect(h.problems()).toEqual([]);
    });

    it('reaches every row with Down, Up, PgDn, PgUp, Home and End, and the chosen one is always in view', () => {
      const { h, calls } = lists(20);
      const chosen = (...keys: string[]) => keys.map((k) => {
        h.key(k);
        const marked = h.lines().filter((l) => l.startsWith('  > '));
        expect(marked).toEqual([`  > row ${calls.at(-1)}.`]);
        return calls.at(-1);
      });
      expect(chosen(...Array<string>(20).fill('down'))).toEqual([...Array.from({ length: 19 }, (_, i) => i + 1), 19]);
      expect(chosen(...Array<string>(20).fill('up'))).toEqual([...Array.from({ length: 19 }, (_, i) => 18 - i), 0]);
      expect(chosen('pagedown', 'pagedown', 'pagedown', 'pagedown', 'pageup', 'home', 'end')).toEqual([6, 12, 18, 19, 13, 0, 19]);
      h.key('home', 'enter');
      expect(calls.at(-1)).toBe('open 0');
    });

    it('brings every row into view with the wheel and with clicks on the counts, and leaves the chosen one', () => {
      for (const step of [(h: Headless) => h.wheel('down', 5, 4), (h: Headless) => h.clickText('more bots below')]) {
        const { h, calls } = lists(20);
        const seen = new Set<string>();
        for (let i = 0; i < 6; i++) {
          for (const r of rowsOf(20)) if (h.has(` ${r}`)) seen.add(r);
          if (h.has('below')) step(h);
        }
        expect([...seen]).toEqual(rowsOf(20));
        expect([h.has('below'), calls]).toEqual([false, []]);
        h.wheel('up', 5, 4);
        expect(h.has('v 3 more bots below')).toBe(true);
        h.clickText('more bots above');
        expect(h.has('v 6 more bots below')).toBe(true);
      }
    });

    it('shows the chosen row again at the next key after the wheel took it out of view', () => {
      const { h, shown } = lists(20);
      h.wheel('down', 5, 4).wheel('down', 5, 4);
      expect(h.has('> row')).toBe(false);
      h.key('up');
      expect(shown()[1]).toBe('> row 0.');
    });

    it('chooses and opens a row by clicks as by keys', () => {
      expect(sameByClickAndKey(() => lists(20), (h) => h.clickText('row 1.'), (h) => h.key('down'))).toEqual([1]);
      expect(sameByClickAndKey(() => lists(20, { clickOpens: true }), (h) => h.clickText('row 1.'), (h) => h.key('down', 'enter'))).toEqual([1, 'open 1']);
    });

    it('opens a row with the second click on it, or with the first when it is told so', () => {
      const two = lists(20);
      two.h.clickText('row 2.').clickText('row 3.').clickText('row 3.');
      expect(two.calls).toEqual([2, 3, 3, 'open 3']);
      two.h.clickText('row 2.').key('down', 'up').clickText('row 2.');
      expect(two.calls.filter((c) => typeof c === 'string')).toEqual(['open 3']);
      const one = lists(20, { clickOpens: true });
      one.h.clickText('row 2.');
      expect(one.calls).toEqual([2, 'open 2']);
    });

    it('does not open a row with one click when it was clicked before the list left the screen', () => {
      const st = { page: 'list', opened: 0 };
      const h = open((ui) => {
        ui.screen(st.page);
        if (st.page === 'list') list(ui, 'l', 0, 0, 20, 5, { rows: ['one', 'two'], onOpen: () => st.opened++ });
      });
      h.clickText('two');
      st.page = 'other';
      h.wait(0);
      st.page = 'list';
      h.wait(0).clickText('two');
      expect(st.opened).toBe(0);
      expect(h.clickText('two') && st.opened).toBe(1);
    });

    it('takes a click on its empty rows without choosing one', () => {
      const { h, calls } = lists(3);
      h.key('tab').click(5, 6);
      expect([calls, h.ui.focused]).toEqual([[], 'l']);
    });

    it('marks the chosen row in focus, out of focus, or in focus only', () => {
      const row = (o: Partial<ListOptions>, ...keys: string[]) => lists(3, o).h.key(...keys).ui.canvas.styledRows()[1];
      expect(row({})).toContain('30;106m> row 0.');
      expect(row({}, 'tab')).toContain('97;100m> row 0.');
      expect(row({ markInFocusOnly: true })).toContain('30;106m> row 0.');
      expect(row({ markInFocusOnly: true }, 'tab')).toContain('  row 0.');
    });

    it('follows the index of its caller, and stays in range when rows go away', () => {
      const st = { index: 9 as number | undefined, count: 20 };
      const h = open((ui) => { list(ui, 'l', 0, 0, 20, 6, { rows: rowsOf(st.count), index: st.index }); });
      expect(h.has('> row 9.')).toBe(true);
      st.index = 0;
      expect(h.wait(0).has('> row 0.')).toBe(true);
      st.index = undefined;
      h.key('end');
      st.count = 2;
      expect(h.wait(0).lines().slice(0, 2)).toEqual(['  row 0.', '> row 1.']);
      st.count = 0;
      expect(h.wait(0).key('down', 'enter').lines()[0]).toBe('Nothing is here yet.');
      expect(h.problems()).toEqual([]);
    });
  });

  describe('the scrolling text', () => {
    const st = { lines: rowsOf(20, 'line') };
    const texts = (follow: boolean, w = 40) => {
      st.lines = rowsOf(20, 'line');
      let atEnd = false;
      const h = open((ui) => {
        atEnd = scrollText(ui, 's', 0, 0, w, 8, { lines: st.lines, follow }).atEnd;
        button(ui, 'after', 0, 20, 'After', { onPress: () => {} });
      });
      return { h, shown: () => h.lines().slice(0, 8), atEnd: () => atEnd };
    };

    it('starts at the top with its counts, reaches both ends by keys, and says when its end is in view', () => {
      const { h, shown, atEnd } = texts(false);
      const first = (...keys: string[]) => {
        h.key(...keys);
        return shown()[1];
      };
      expect(shown()).toEqual([`${' '.repeat(21)}Up and Down scroll`, ...[0, 1, 2, 3, 4, 5].map((i) => `line ${i}.`), 'v 14 more lines below']);
      expect(atEnd()).toBe(false);
      expect(first('down', 'pagedown')).toBe('line 7.');
      expect(first('up', 'pageup')).toBe('line 0.');
      expect(first('end')).toBe('line 14.');
      expect([atEnd(), shown()[7]]).toEqual([true, '']);
      expect(first('home')).toBe('line 0.');
      expect(h.problems()).toEqual([]);
    });

    it('moves the same way by the wheel and by clicks on its counts as by keys', () => {
      const make = () => ({ h: texts(false).h, calls: [] });
      sameByClickAndKey(make, (h) => h.wheel('down', 3, 3), (h) => h.key('down', 'down', 'down'));
      sameByClickAndKey(make, (h) => h.clickText('more lines below').clickText('more lines below'), (h) => h.key('pagedown', 'pagedown'));
      sameByClickAndKey(make, (h) => h.clickText('more lines below').clickText('more lines above'), (h) => h.key('pagedown', 'pageup'));
    });

    it('stays at the newest line until the person scrolls up, and End follows it again', () => {
      const { h, shown } = texts(true);
      const add = (text: string) => { st.lines = [...st.lines, text]; h.wait(0); };
      expect(shown()[6]).toBe('line 19.');
      add('new 1');
      expect(shown()[6]).toBe('new 1');
      h.key('up');
      add('new 2');
      expect([shown()[6], shown()[7]]).toEqual(['line 19.', 'v 2 more lines below']);
      h.key('end');
      add('new 3');
      expect(shown()[6]).toBe('new 3');
      h.wheel('up', 3, 3).wheel('down', 3, 3);
      add('new 4');
      expect(shown()[6]).toBe('new 4');
    });

    it('wraps a long line at a space, and again when its width changes', () => {
      const size = { w: 20 };
      const h = open((ui) => { scrollText(ui, 's', 0, 0, size.w, 8, { lines: [{ text: 'The daily message for #news is ready', style: 'bad' }] }); });
      expect(h.lines().slice(0, 3)).toEqual(['The daily message', 'for #news is ready', '']);
      expect(h.ui.canvas.styledRows()[1]).toContain('91;40mfor #news is ready');
      size.w = 12;
      expect(h.wait(0).lines().slice(0, 4)).toEqual(['The daily', 'message for', '#news is', 'ready']);
      expect(h.problems()).toEqual([]);
    });

    it('sends a wheel step to the text under the pointer, else to the one in focus', () => {
      const h = open((ui) => {
        list(ui, 'left', 0, 0, 20, 8, { rows: rowsOf(20) });
        scrollText(ui, 'right', 30, 0, 20, 8, { lines: rowsOf(20, 'line') });
      });
      h.wheel('down', 35, 3);
      expect([h.has('  row 1.'), h.has('^ 3 more lines above')]).toEqual([true, true]);
      h.wheel('down', 5, 20);
      expect([h.has('^ 3 more rows above'), h.has('^ 3 more lines above')]).toEqual([true, true]);
    });
  });

  it('draws for the new size after a resize and keeps the focus', () => {
    const h = open((ui) => {
      button(ui, 'a', 0, 0, 'A', { onPress: () => {} });
      bottomRow(ui, [{ label: 'Quit', key: 'q', onPress: () => {} }]);
    }).key('tab');
    h.resize(90, 30);
    expect([h.lines().length, h.lines()[29], h.ui.focused]).toEqual([30, '> Quit (Q) <', 'Quit']);
  });
});

describe('m10-5 the wrapped text', () => {
  it('breaks at spaces, cuts a word that is too long, and keeps line ends and the space in front', () => {
    expect(wrapText('one two three', 7)).toEqual(['one two', 'three']);
    expect(wrapText('one two', 7)).toEqual(['one two']);
    expect(wrapText('abcdefghij kl', 4)).toEqual(['abcd', 'efgh', 'ij', 'kl']);
    expect(wrapText('a\r\n\n  b c', 4)).toEqual(['a', '', '  b', 'c']);
    expect(wrapText('abcd   ', 4)).toEqual(['abcd']);
    expect(wrapText('', 4)).toEqual(['']);
  });

  it('counts the cells of wide characters', () => {
    const wide = String.fromCharCode(0x6f22);
    expect(wrapText(wide.repeat(5), 5)).toEqual([wide.repeat(2), wide.repeat(2), wide]);
    expect(wrapText(wide.repeat(2), 1)).toEqual([wide, wide]);
  });
});
