import { describe, expect, it } from 'vitest';
import { box, help, page, PageLine, question, QuestionOptions, section, Step, steps } from '../../src/cli/tui/boxes';
import { button, list } from '../../src/cli/tui/controls';
import { check } from '../../src/cli/tui/fields';
import { Ui } from '../../src/cli/tui/ui';
import { Headless } from './ui-headless';

const LET_GO = 'Let go of Y, then press it again to answer.';
const READ_FIRST = 'Read the text to its end first, then answer.';
const longText = Array.from({ length: 60 }, (_, i) => `sentence ${i}.`).join('\n');

describe.each([[120, 50], [80, 24]])('m10-7 boxes at %i by %i', (columns, rows) => {
  const open = (show: (ui: Ui) => void, options = {}) => new Headless(show, columns, rows, options);

  /** A home with a button that opens a question; `ready` opens it. */
  function asking(o: Partial<QuestionOptions> = {}, key = 'r') {
    const calls: unknown[] = [];
    const st = { asks: false };
    const end = (...what: unknown[]) => { st.asks = false; calls.push(...what); };
    const h = open((ui) => {
      ui.screen('home');
      button(ui, 'restore', 0, 0, 'Restore', { key, onPress: () => { calls.push('opened'); st.asks = true; } });
      list(ui, 'under', 0, 1, columns, rows - 2, { rows: Array.from({ length: 90 }, (_, i) => `under ${i}`), onMove: () => calls.push('moved') });
      ui.answer((k) => calls.push(`home ${k}`) > 0);
      if (!st.asks) return;
      question(ui, 'restore', {
        title: 'Restore this backup?', text: 'It replaces the data the bot has now.', yes: 'Restore it', no: 'Keep it',
        onYes: (ticks) => end('yes', ticks), onNo: () => end('no'), ...o,
      });
    });
    const ready = () => {
      h.key(key);
      calls.length = 0;
      return h;
    };
    return { h, calls, st, ready };
  }

  /** Does the same to two fresh screens, by click and by key, and expects the same calls and the same frame. */
  function sameByClickAndKey(make: () => { h: Headless; calls: unknown[] }, label: string, key: string): unknown[] {
    const [a, b] = [make(), make()];
    a.h.clickText(label);
    b.h.key(key);
    expect(b.calls).toEqual(a.calls);
    expect(b.h.ui.canvas.styledRows()).toEqual(a.h.ui.canvas.styledRows());
    expect([a.h.problems(), b.h.problems()]).toEqual([[], []]);
    return a.calls;
  }

  const ticks = [{ id: 'data', label: 'Delete its data too' }, { id: 'settings', label: 'Delete its settings too', checked: true }];

  describe('the question', () => {
    it('shows its title, its text and both answers, with the focus on no', () => {
      const h = asking().ready();
      for (const text of ['+- Restore this backup? -', 'It replaces the data the bot has now.', '> Keep it (N) < [ Restore it (Y) ]']) expect(h.has(text)).toBe(true);
      expect([h.ui.focused, h.problems()]).toEqual(['no', []]);
    });

    it('answers yes with Y in both cases and a click, no with N, Esc, Enter and a click, and to no other letter', () => {
      for (const key of ['y', 'Y']) {
        const q = asking();
        q.ready().key(key);
        expect(q.calls).toEqual(['yes', {}]);
      }
      for (const key of ['n', 'N', 'esc', 'enter']) {
        const q = asking();
        q.ready().key(key);
        expect(q.calls).toEqual(['no']);
      }
      const other = asking();
      other.ready().key(...'abcdefghijklmopqrstuvwxz0123456789'.split(''), 'f1', 'f5', 'home', 'pagedown');
      expect([other.calls, other.st.asks]).toEqual([[], true]);
    });

    it('never takes Enter as yes: not at the start, not after a click on yes, not in the text', () => {
      const first = asking({ text: longText });
      first.ready().key('enter');
      expect(first.calls).toEqual(['no']);
      const clicked = asking({ text: longText });
      clicked.ready().clickText('Restore it (Y)');
      expect(clicked.calls).toEqual([]);
      clicked.h.key('end', 'enter');
      expect(clicked.calls).toEqual(['no']);
    });

    it('never stops on yes with Tab, Shift+Tab or an arrow', () => {
      const q = asking({ ticks });
      const h = q.ready();
      const walk = (...keys: string[]) => keys.map((k) => h.key(k).ui.focused);
      expect(walk('tab', 'tab', 'tab')).toEqual(['tick data', 'tick settings', 'no']);
      expect(walk('shift-tab', 'shift-tab', 'shift-tab')).toEqual(['tick settings', 'tick data', 'no']);
      expect(walk('right', 'down', 'right')).toEqual(['tick data', 'tick settings', 'no']);
      expect(q.calls).toEqual([]);
    });

    it('refuses in words a yes that comes before the end of the text was shown, by key and by click', () => {
      const make = () => {
        const q = asking({ text: longText });
        q.ready();
        return q;
      };
      expect(sameByClickAndKey(make, 'Restore it (Y)', 'y')).toEqual([]);
      const q = make();
      q.h.key('y');
      expect([q.calls, q.st.asks, q.h.has(READ_FIRST), q.h.has('sentence 59.')]).toEqual([[], true, true, false]);
      q.h.key('end');
      expect([q.h.has('sentence 59.'), q.h.has(READ_FIRST)]).toEqual([true, false]);
      q.h.key('home', 'y');
      expect(q.calls).toEqual(['yes', {}]);
    });

    it('asks for the end again when the text changed and when the question is opened again', () => {
      const text = { now: longText };
      const q = asking({ text: () => text.now });
      q.ready().key('tab', 'end');
      text.now = `${longText}\nand one more.`;
      q.h.wait(0).key('y');
      expect([q.calls, q.h.has(READ_FIRST)]).toEqual([[], true]);
      q.h.key('end', 'n');
      expect(q.calls).toEqual(['no']);
      q.ready();
      expect([q.h.has('sentence 0.'), q.h.has('and one more.')]).toEqual([true, false]);
      q.h.key('y');
      expect([q.calls, q.h.has(READ_FIRST)]).toEqual([[], true]);
    });

    /** Two questions, the second opened by a yes to the first. */
    function pair() {
      const calls: string[] = [];
      const st = { at: 'first' };
      const h = open((ui) => {
        ui.screen('home');
        if (!st.at) return;
        const next = st.at === 'first' ? 'second' : '';
        question(ui, st.at, { title: st.at, text: 'Go on?', yes: 'Yes', no: 'No', onYes: () => { calls.push(st.at); st.at = next; }, onNo: () => { calls.push('no'); st.at = ''; } });
      });
      return { h, calls };
    }

    it('gives the safe answer and never yes to an Enter, a Space, an N or an Esc held since it opened', () => {
      for (const key of ['enter', ' ', 'n', 'esc']) {
        for (const delay of [250, 500, 1000]) {
          const q = asking({}, key);
          q.h.hold(key, delay, { delay });
          expect([key, ...q.calls, q.h.has('Let go')]).toEqual([key, 'opened', 'no', false]);
          const longer = asking({}, key);
          longer.h.hold(key, 4000, { delay });
          expect(new Set(longer.calls)).toEqual(new Set(['opened', 'no']));
          expect(longer.h.has('Let go')).toBe(false);
        }
      }
    });

    it('answers no 50 ms after it opened, by each safe key and with no notice, also from its text', () => {
      for (const keys of [['esc'], ['n'], ['enter'], [' '], ['shift-tab', 'enter']]) {
        const q = asking({ text: longText });
        const before = q.h.text();
        q.h.key('r').wait(50).key(...keys);
        expect([keys, q.calls]).toEqual([keys, ['opened', 'no']]);
        expect(q.h.text()).toBe(before);
      }
    });

    it('answers yes to a Y 50 ms after another key or a click opened it', () => {
      for (const opens of [(h: Headless) => h.key('r'), (h: Headless) => h.key('enter'), (h: Headless) => h.clickText('Restore')]) {
        const q = asking();
        opens(q.h).wait(50).key('y');
        expect(q.calls).toEqual(['opened', 'yes', {}]);
      }
    });

    it('is not answered by the Y that opened it and is still held, and is answered by a new one', () => {
      const q = asking({}, 'y');
      q.h.hold('y', 3000);
      expect([q.calls, q.st.asks, q.h.has(LET_GO)]).toEqual([['opened'], true, true]);
      q.h.wait(500).key('y');
      expect(q.calls).toEqual(['opened', 'yes', {}]);
    });

    it.each([250, 500, 1000].flatMap((delay) => [30, 400].map((every) => ({ delay, every }))))(
      'refuses a Y held since the question before, repeating after $delay ms and every $every ms, and takes a new one', (rate) => {
        for (const repeats of [0, 1, 2, 12, 150]) {
          const { h, calls } = pair();
          h.hold('y', rate.delay + repeats * rate.every, rate);
          expect([repeats, calls, h.has(LET_GO)]).toEqual([repeats, ['first'], true]);
          h.wait(500).key('y');
          expect(calls).toEqual(['first', 'second']);
        }
      });

    it('takes a Y again right after another key', () => {
      for (const held of [0, 800]) {
        const { h, calls } = pair();
        h.hold('y', held);
        expect(calls).toEqual(['first']);
        h.key('q').wait(20).key('y');
        expect([held, calls]).toEqual([held, ['first', 'second']]);
      }
    });

    it('still takes a Y as held after a click, a wheel step or a paste, which stop no keyboard', () => {
      const between: Array<[string, (h: Headless) => void]> = [
        ['click', (h) => h.click(0, 0)], ['wheel', (h) => h.wheel('down', 0, 0)], ['paste', (h) => h.paste('y')],
      ];
      for (const [what, act] of between) {
        for (const held of [0, 800]) {
          const { h, calls } = pair();
          h.hold('y', held);
          act(h);
          h.wait(20).key('y');
          expect([what, held, calls, h.has(LET_GO)]).toEqual([what, held, ['first'], true]);
          h.wait(500).key('y');
          expect([what, held, calls]).toEqual([what, held, ['first', 'second']]);
        }
      }
    });

    it('takes a Y as held on when repeats of it went into a paste, and a pasted y does not make a new Y a held one', () => {
      const a = pair();
      a.h.hold('y', 800).paste('made-up').wait(400);
      a.h.ui.keepKey('y', a.h.now);
      a.h.wait(400).key('y');
      expect([a.calls, a.h.has(LET_GO)]).toEqual([['first'], true]);
      const b = pair();
      b.h.ui.keepKey('y', b.h.now);
      b.h.wait(100).key('y');
      expect(b.calls).toEqual(['first']);
    });

    it('takes a new Y half a second after the last repeat, also with a click, a wheel step or a paste in between', () => {
      for (const act of [(h: Headless) => h.click(0, 0), (h: Headless) => h.wheel('down', 0, 0), (h: Headless) => h.paste('y')]) {
        const { h, calls } = pair();
        h.hold('y', 800);
        act(h);
        h.wait(500).key('y');
        expect(calls).toEqual(['first', 'second']);
      }
    });

    it('takes a click on either answer after a refused Y', () => {
      for (const [label, call] of [['Yes (Y)', 'second'], ['No (N)', 'no']]) {
        const { h, calls } = pair();
        h.hold('y', 800).clickText(label);
        expect(calls).toEqual(['first', call]);
      }
    });

    it('answers two questions in a row by a Y each, two seconds apart', () => {
      const { h, calls } = pair();
      h.key('y').wait(2000).key('y');
      expect(calls).toEqual(['first', 'second']);
    });

    it('hands the ticks to yes, as Space and clicks have set them', () => {
      for (const flip of [(h: Headless) => h.key('tab', ' ', 'tab', ' '), (h: Headless) => h.clickText('Delete its data too').clickText('Delete its settings too')]) {
        const q = asking({ ticks });
        const h = q.ready();
        expect([h.has('[ ] Delete its data too'), h.has('[x] Delete its settings too')]).toEqual([true, true]);
        flip(h);
        expect([h.has('[x] Delete its data too'), h.has('[ ] Delete its settings too')]).toEqual([true, true]);
        h.key('y');
        expect(q.calls).toEqual(['yes', { data: true, settings: false }]);
        q.ready().key('y');
        expect(q.calls).toEqual(['yes', { data: false, settings: true }]);
      }
    });

    it('neither sets a tick with Enter nor answers, and says which keys do', () => {
      const q = asking({ ticks });
      const h = q.ready().key('tab', 'enter');
      expect([q.calls, q.st.asks, h.has('[ ] Delete its data too')]).toEqual([[], true, true]);
      expect(h.has('Space sets or clears the tick. Y or N answers.')).toBe(true);
    });

    it('draws a text that follows its ticks', () => {
      const q = asking({ ticks, text: (t) => (t.data ? 'Its data goes too.' : 'Its data stays.') });
      const h = q.ready();
      expect(h.has('Its data stays.')).toBe(true);
      expect(h.key('tab', ' ').has('Its data goes too.')).toBe(true);
      h.key('y');
      expect(q.calls[0]).toBe('yes');
    });

    it('takes every click, key and wheel step from what lies under it', () => {
      const q = asking();
      const h = q.ready();
      h.click(1, 0).click(1, 3).wheel('down', 1, 3).key('r', 'q', 'pagedown');
      expect(q.calls).toEqual([]);
      expect(h.has('under 0')).toBe(true);
      h.key('n').wheel('down', 1, 3);
      expect(h.has('under 0')).toBe(false);
    });

    it('gives the same next frame for a click on an answer and for its key', () => {
      const make = () => {
        const q = asking({ ticks });
        q.ready();
        return q;
      };
      expect(sameByClickAndKey(make, 'Restore it (Y)', 'y')).toEqual(['yes', { data: false, settings: true }]);
      expect(sameByClickAndKey(make, 'Keep it (N)', 'n')).toEqual(['no']);
    });
  });

  describe('the box', () => {
    function boxed(o: { text?: string; h?: number; w?: number } = {}) {
      const calls: string[] = [];
      const st = { open: true };
      const place = { x: 0, y: 0, w: 0, h: 0 };
      const close = (what: string) => () => { calls.push(what); st.open = false; };
      const h = open((ui) => {
        ui.screen('home');
        for (let y = 0; y < rows; y++) ui.canvas.text(0, y, '#'.repeat(columns));
        if (!st.open) return;
        box(ui, 'form', { title: 'A form', w: 50, ...o, buttons: [
          { label: 'Save', key: 'f5', main: true, onPress: close('save') },
          { label: 'Look again', key: 'f9', onPress: () => ui.notice('Nothing new.') },
          { label: 'Cancel', key: 'esc', safe: true, onPress: close('cancel') }] },
        (x, y, w, height) => {
          Object.assign(place, { x, y, w, h: height });
          for (let i = 0; i < height; i++) ui.canvas.text(x, y + i, `body ${i}`);
        });
      });
      return { h, calls, st, place };
    }

    it('stands in the middle with its text, its body and its buttons, over what was there', () => {
      const { h, place } = boxed({ text: 'What it is for.', h: 2 });
      const left = (columns - 50) / 2;
      const side = '#'.repeat(left);
      const at = h.lines().findIndex((l) => l.includes('A form'));
      const inside = ['', 'What it is for.', '', 'body 0', 'body 1', ''].map((t) => `| ${t.padEnd(46)} |`);
      expect(h.lines().slice(at, at + 7)).toEqual([`+- A form ${'-'.repeat(39)}+`, ...inside].map((l) => side + l + side));
      expect(at).toBe(Math.floor((rows - 11) / 2));
      expect(place).toEqual({ x: left + 2, y: at + 4, w: 46, h: 2 });
      expect([h.ui.focused, h.has('> Cancel (Esc) <'), h.problems()]).toEqual(['Cancel', true, []]);
    });

    it('shows its notice on its own bottom border', () => {
      const { h } = boxed({ h: 1 });
      h.key('f9');
      const [spot] = h.find('Nothing new.');
      expect(h.lines()[spot.y].trim()).toMatch(/^#*\+- Nothing new\. -+\+#*$/);
      expect(h.key('up').has('Nothing new.')).toBe(false);
    });

    it('scrolls a text that does not fit, keeps the rows of its body, and starts at the top when it opens again', () => {
      const { h, place, st } = boxed({ text: longText, h: 4 });
      expect([place.h, h.has('body 3'), h.has('sentence 0.'), h.has('sentence 59.'), h.problems()]).toEqual([4, true, true, false, []]);
      h.key('down', 'end');
      expect(h.has('sentence 59.')).toBe(true);
      st.open = false;
      h.wait(0);
      st.open = true;
      expect([h.wait(0).has('sentence 0.'), h.ui.focused]).toEqual([true, 'Cancel']);
    });

    it('reports a body that does not fit', () => {
      expect(boxed({ h: rows }).h.problems()[0]).toMatch(new RegExp(`^the box "A form" has \\d+ rows for a body of ${rows}$`));
    });

    it('stays inside a window that is narrower than it', () => {
      expect(boxed({ w: 200, h: 1 }).h.problems()).toEqual([]);
    });

    it('gives the same next frame for a click on a button that closes it and for its key', () => {
      for (const [label, key, call] of [['Save (F5)', 'f5', 'save'], ['Cancel (Esc)', 'esc', 'cancel']]) {
        expect(sameByClickAndKey(() => boxed({ h: 1 }), label, key)).toEqual([call]);
      }
    });

    it('shows a help with its text and Close, which Enter presses too', () => {
      const make = () => {
        const calls: string[] = [];
        const st = { open: true };
        const h = open((ui) => {
          if (st.open) help(ui, 'help', { title: 'Help: the web page', text: 'This is the address.\nMark it and copy it.', onClose: () => { calls.push('closed'); st.open = false; } });
        });
        return { h, calls };
      };
      for (const text of ['Help: the web page', 'This is the address.', 'Mark it and copy it.', '> Close (Esc) <']) expect(make().h.has(text)).toBe(true);
      expect(sameByClickAndKey(make, 'Close (Esc)', 'esc')).toEqual(['closed']);
      const enter = make();
      enter.h.key('enter');
      expect(enter.calls).toEqual(['closed']);
    });
  });

  it('shows each step in its word, and turns the sign of the one that is working with the time it gets', () => {
    const items: Step[] = [
      { label: 'Saving', state: 'done' }, { label: 'Building', state: 'working' }, { label: 'Restarting', state: 'waiting' },
      { label: 'Backing up', state: 'failed' }, { label: 'Waiting until it is online', state: 'not reached' },
    ];
    let used = 0;
    const at = (now: number) => open((ui) => { used = steps(ui, 0, 0, 40, items, now); });
    const row = (label: string, state: string) => `${label} ${'.'.repeat(28 - label.length - 1)} ${state}`;
    expect(at(0).lines().slice(0, 5)).toEqual([
      row('Saving', 'done'), row('Building', 'working |'), row('Restarting', 'waiting'), row('Backing up', 'failed'), row('Waiting until it is online', 'not reached'),
    ]);
    expect([used, at(250).lines()[1], at(1000).lines()[1]]).toEqual([5, row('Building', 'working /'), row('Building', 'working |')]);
    expect(at(0).problems()).toEqual([]);
  });

  describe('the section', () => {
    function folding(first = false) {
      const calls: string[] = [];
      const st = { open: first, used: 0 };
      const h = open((ui) => {
        st.used = section(ui, 'more', 0, 2, 60, { title: 'More settings', holds: '9, none changed', open: st.open, h: 2, onToggle: (to) => { st.open = to; } }, (x, y, w, height) => {
          button(ui, 'inside', x + 2, y, 'Inside', { key: 'i', onPress: () => calls.push('inside') });
          ui.canvas.text(x, y + 1, `${w} by ${height}`);
        });
        button(ui, 'after', 0, 2 + st.used, 'After', { onPress: () => {} });
      });
      return { h, calls, st };
    }

    it('opens and closes in place by a click, Enter and Space, with what it holds in its line', () => {
      for (const press of [(h: Headless) => h.clickText('More settings'), (h: Headless) => h.key('enter'), (h: Headless) => h.key(' ')]) {
        const { h, st } = folding();
        expect(h.lines().slice(2, 4)).toEqual([`- + More settings - 9, none changed ${'-'.repeat(24)}`, '[ After ]']);
        press(h);
        expect([st.open, st.used]).toEqual([true, 3]);
        expect(h.lines().slice(2, 6)).toEqual([`- More settings - 9, none changed ${'-'.repeat(26)}`, '  [ Inside (I) ]', '60 by 2', '[ After ]']);
        press(h);
        expect([st.open, st.used, h.has('Inside'), h.problems()]).toEqual([false, 1, false, []]);
      }
    });

    it('takes no click and no key for what it holds while it is folded, and does while it is open', () => {
      const folded = folding();
      folded.h.click(4, 3).key('i', 'tab');
      expect([folded.calls, folded.h.ui.focused]).toEqual([[], 'more']);
      const opened = folding(true);
      opened.h.clickText('Inside').key('i');
      expect(opened.calls).toEqual(['inside', 'inside']);
      expect(opened.h.key('shift-tab', 'tab').ui.focused).toBe('inside');
    });
  });

  describe('the page', () => {
    function paged(lines: PageLine[], o: { h?: number; rows?: number } = {}) {
      const calls: string[] = [];
      const st = { open: true, used: 0 };
      const h = open((ui) => {
        ui.screen(st.open ? 'page' : 'home');
        if (!st.open) return;
        st.used = page(ui, 'site', 1, o.rows ?? ui.rows - 2, { title: 'Community Bot', lines, h: o.h, buttons: [{ label: 'Close', key: 'esc', onPress: () => calls.push('closed') }] },
          (x, y, w, height) => ui.canvas.text(x, y, `body ${w} by ${height}`));
      });
      return { h, calls, st };
    }
    const address = 'https://dev.example.com/auth/discord/callback';

    it('has the whole width, no side borders, and its text, body and buttons under each other', () => {
      const { h, st, calls } = paged(['The dev site of Community Bot', { address }, { text: 'Mark it.', style: 'muted' }], { h: 2 });
      expect(h.lines().slice(1, 11)).toEqual([
        `- Community Bot ${'-'.repeat(columns - 16)}`, '', '  The dev site of Community Bot', address, '  Mark it.', '', `  body ${columns - 4} by 2`, '', '', '  > Close (Esc) <',
      ]);
      expect([st.used, h.problems()]).toEqual([10, []]);
      h.clickText('Close').key('esc');
      expect(calls).toEqual(['closed', 'closed']);
    });

    it('gives an address its row alone at every width that holds it, and says so at a width that does not', () => {
      const { h } = paged(['Open this address in your browser:', { address }, 'It opens from everywhere.']);
      for (let width = address.length + 8; width >= address.length - 8; width--) {
        h.resize(width, rows);
        const holds = width >= address.length;
        expect(h.lines().filter((l) => l === address)).toHaveLength(holds ? 1 : 0);
        expect(h.lines().filter((l) => l.includes('https:'))).toHaveLength(holds ? 1 : 0);
        expect(h.text().replace(/\s+/g, ' ').includes(`too narrow to show this address: it has ${address.length} characters and a row holds ${width}.`)).toBe(!holds);
        expect(h.problems()).toEqual([]);
      }
    });

    it('scrolls when it does not fit, still with the address alone on its row, and starts at the top on the next visit', () => {
      const { h, st } = paged([...longText.split('\n'), { address }], { h: 1 });
      expect([h.has('sentence 0.'), h.has(address), h.has('> Close') || h.has('[ Close'), h.has('body'), h.problems()]).toEqual([true, false, true, true, []]);
      expect(h.key('end').lines()).toContain(address);
      st.open = false;
      h.wait(0);
      st.open = true;
      expect(h.wait(0).has('sentence 0.')).toBe(true);
    });

    it('reports a place that is too low for it', () => {
      expect(paged(longText.split('\n'), { h: 5, rows: 8 }).h.problems()).toEqual(['the page "Community Bot" needs 10 rows and has 8']);
    });
  });

  describe('the check box', () => {
    function boxes(enter?: boolean, room?: number) {
      const st = { on: false };
      let used = 0;
      const h = open((ui) => {
        used = check(ui, 'tell', 0, 0, 'Tell me', { checked: st.on, key: 't', enter, onChange: (v) => { st.on = v; } }, room);
      });
      return { h, st, used: () => used };
    }

    it('flips by Space, a click and its key, and by Enter only when it may', () => {
      for (const flip of [(h: Headless) => h.key(' '), (h: Headless) => h.key('t'), (h: Headless) => h.clickText('Tell me')]) {
        const { h, st, used } = boxes();
        expect([h.lines()[0], used()]).toEqual(['> [ ] Tell me (T)', 17]);
        expect([flip(h).lines()[0], st.on]).toEqual(['> [x] Tell me (T)', true]);
        expect([flip(h).lines()[0], st.on]).toEqual(['> [ ] Tell me (T)', false]);
      }
      const [without, withEnter] = [boxes(), boxes(true)];
      without.h.key('enter');
      withEnter.h.key('enter');
      expect([without.st.on, withEnter.st.on]).toEqual([false, true]);
    });

    it('keeps inside its room and reports a label that does not fit', () => {
      const { h, used } = boxes(false, 12);
      expect([h.lines()[0], used(), h.problems()]).toEqual(['> [ ] Tel...', 12, ['the check box "Tell me" does not fit its place']]);
    });
  });

  it('presses a button that Tab skips by its key and by a click, and never gives it the focus', () => {
    const calls: string[] = [];
    const h = open((ui) => {
      button(ui, 'a', 0, 0, 'A', { onPress: () => calls.push('a') });
      button(ui, 'skipped', 0, 1, 'Skipped', { key: 's', tab: false, onPress: () => calls.push('skipped') });
      button(ui, 'b', 0, 2, 'B', { onPress: () => calls.push('b') });
    });
    expect(['tab', 'tab', 'down'].map((k) => h.key(k).ui.focused)).toEqual(['b', 'a', 'b']);
    h.key('s').clickText('Skipped').key('enter');
    expect([calls, h.ui.focused, h.lines()[1]]).toEqual([['skipped', 'skipped', 'b'], 'b', '[ Skipped (S) ]']);
  });
});
