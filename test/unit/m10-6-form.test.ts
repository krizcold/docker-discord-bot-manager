import { describe, expect, it } from 'vitest';
import { button, ButtonItem } from '../../src/cli/tui/controls';
import { check, choice, field, FieldOptions, names, namesRows, radio } from '../../src/cli/tui/fields';
import { form, FormOptions } from '../../src/cli/tui/form';
import { InputReader } from '../../src/cli/tui/input';
import { Ui, UiEvent } from '../../src/cli/tui/ui';
import { Headless } from './ui-headless';

const HOW = 'To paste: hold Shift and right-click.';
const LEAVE = 'Leave without saving?';
// None of these characters stands in any text of the screens below, so one of them in a frame is a piece of the secret.
const SECRET = '@#%&$~^=@#%&$~^=@#';
const LONG_SECRET = SECRET.repeat(8);

/** Keeps every frame of the run, plain and with its styles, and every problem. */
class Film extends Headless {
  readonly frames: string[] = [];
  readonly reported: string[] = [];

  send(event: UiEvent): this {
    super.send(event);
    return this.keep();
  }

  wait(ms: number): this {
    super.wait(ms);
    return this.keep();
  }

  type(text: string): this {
    return this.key(...text);
  }

  private keep(): this {
    this.frames.push(this.text(), this.ui.canvas.styledRows().join('\n'));
    this.reported.push(...this.problems());
    return this;
  }

  showsOf(secret: string): string[] {
    const all = [...this.frames, ...this.reported].join('\n');
    return [...new Set(secret)].filter((c) => all.includes(c));
  }
}

const cursorOf = (h: Headless) => h.ui.canvas.styledRows().join('\n').match(/\x1b\[7m([^\x1b]*)\x1b/)?.[1];

describe.each([[120, 50], [80, 24]])('m10-6 fields and forms at %i by %i', (columns, rows) => {
  const open = (show: (ui: Ui) => void, options = {}) => new Film(show, columns, rows, options);

  describe('the field', () => {
    /** A field of 12 columns, so 10 for its text, with a button after it. Without colours only the cursor is inverse. */
    function one(value = '', o: Partial<FieldOptions> = {}, w = 12) {
      const st = { value, used: 0, calls: [] as string[], pauses: false };
      const h = open((ui) => {
        ui.mousePauses = st.pauses;
        st.used = field(ui, 'f', 0, 0, w, { value: st.value, onChange: (v) => { st.value = v; }, ...o });
        button(ui, 'after', 0, 5, 'After', { onPress: () => st.calls.push('pressed') });
      }, { colours: false });
      return { h, st, row: () => h.lines()[0].slice(0, w), under: () => h.lines()[1] };
    }

    it('takes letters, Space and digits at its cursor, and every key that moves or deletes', () => {
      const { h, st, row } = one('abc');
      const after = (...keys: string[]) => [h.key(...keys) && st.value, cursorOf(h)];
      expect([row(), cursorOf(h)]).toEqual(['[abc       ]', ' ']);
      expect(after('left')).toEqual(['abc', 'c']);
      expect(after('X', ' ', '1')).toEqual(['abX 1c', 'c']);
      expect(after('backspace')).toEqual(['abX c', 'c']);
      expect(after('home')).toEqual(['abX c', 'a']);
      expect(after('left', 'backspace')).toEqual(['abX c', 'a']);
      expect(after('delete')).toEqual(['bX c', 'b']);
      expect(after('right', 'right')).toEqual(['bX c', ' ']);
      expect(after('end', 'right', 'delete')).toEqual(['bX c', ' ']);
      expect(after('backspace')).toEqual(['bX ', ' ']);
      expect(after('ctrl-u')).toEqual(['', ' ']);
      expect(after('y')).toEqual(['y', ' ']);
      expect([st.used, h.ui.focused, h.reported]).toEqual([2, 'f', []]);
    });

    it('sets the cursor with a click, also behind the text and in a text that has scrolled', () => {
      const { h, st } = one('abcdef');
      expect([cursorOf(h.click(3, 0)), cursorOf(h.click(10, 0)), cursorOf(h.click(1, 0))]).toEqual(['c', ' ', 'a']);
      expect(h.click(4, 0).key('X') && st.value).toBe('abcXdef');
      const long = one('0123456789abcdef');
      expect(long.row()).toBe('<789abcdef ]');
      expect(cursorOf(long.h.click(2, 0))).toBe('8');
      expect([cursorOf(long.h.click(0, 0)), long.row()]).toEqual(['6', '<6789abcdef]']);
    });

    it('marks each end at which a long text is cut while it scrolls, and shows its start when it is left', () => {
      const { h, row } = one('0123456789abcdef');
      expect(row()).toBe('<789abcdef ]');
      expect(h.key(...Array<string>(9).fill('left')) && row()).toBe('<789abcdef ]');
      expect(h.key('left', 'left', 'left') && row()).toBe('<456789abcd>');
      expect(h.key('home') && row()).toBe('[0123456789>');
      expect(h.key(...Array<string>(9).fill('right')) && row()).toBe('[0123456789>');
      expect(h.key('right') && row()).toBe('<123456789a>');
      expect(h.key('end') && row()).toBe('<789abcdef ]');
      expect(h.key('backspace', 'backspace') && row()).toBe('<56789abcd ]');
      expect(h.key('tab') && row()).toBe('[0123456789>');
      expect(h.reported).toEqual([]);
    });

    it('shows a text that just fits whole, and moves back as it gets shorter', () => {
      const { h, row } = one('0123456789');
      expect(row()).toBe('<123456789 ]');
      expect(h.key('backspace') && row()).toBe('[012345678 ]');
      expect(h.key('9', 'home') && row()).toBe('[0123456789]');
    });

    it('steps over and deletes a character of two code units and a wide one as one', () => {
      const pair = String.fromCodePoint(0x1f600);
      const wide = String.fromCharCode(0x4e2d);
      const { h, st, row } = one(`a${pair}${wide}b`);
      expect(row()).toBe(`[a${pair}${wide}b    ]`);
      expect([cursorOf(h.key('left', 'left')), cursorOf(h.key('left')), cursorOf(h.key('left'))]).toEqual([wide, pair, 'a']);
      expect(cursorOf(h.key('right', 'right'))).toBe(wide);
      expect(h.key('backspace') && st.value).toBe(`a${wide}b`);
      expect(h.key(pair, 'left', 'delete') && st.value).toBe(`a${wide}b`);
      expect([cursorOf(h.click(3, 0)), cursorOf(h.click(4, 0))]).toEqual([wide, 'b']);
      const many = one(wide.repeat(9));
      expect([many.row(), many.h.problems()]).toEqual([`<${wide.repeat(4)}  ]`, []]);
    });

    it('puts a paste in at the cursor without its line ends and control characters', () => {
      const { h, st } = one('ad');
      h.key('left').paste(`b\r\n\tc${String.fromCharCode(0x85, 0x2028, 0x7f)}\n`);
      expect([st.value, cursorOf(h), h.ui.focused, st.calls]).toEqual(['abcd', 'd', 'f', []]);
      expect(h.paste('\r\n') && st.value).toBe('abcd');
    });

    it('goes to the next control with Enter, or does what its caller gives', () => {
      const { h, st } = one('a');
      expect([h.key('enter').ui.focused, st.calls]).toEqual(['after', []]);
      const calls: string[] = [];
      const own = one('a', { onEnter: () => calls.push('entered') });
      expect([own.h.key('enter').ui.focused, calls, own.st.value]).toEqual(['f', ['entered'], 'a']);
    });

    it('starts at the end of its text again on the next visit and when its caller puts another text in', () => {
      const st = { value: 'abc', open: true };
      const h = open((ui) => {
        if (st.open) field(ui, 'f', 0, 0, 12, { value: st.value, onChange: (v) => { st.value = v; } });
      }, { colours: false });
      h.key('home');
      st.open = false;
      h.wait(0);
      st.open = true;
      expect(cursorOf(h.wait(0))).toBe(' ');
      h.key('home');
      st.value = 'a saved one';
      expect(cursorOf(h.wait(0))).toBe(' ');
    });

    it('shows its hint, how to paste while it is in focus, and its placeholder only while it is empty and left', () => {
      const f = one('', { hint: 'From the portal.', placeholder: 'an id' }, 60);
      expect([f.row().trimEnd(), f.under()]).toEqual([`[${' '.repeat(58)}]`, HOW]);
      f.h.key('tab');
      expect([f.row(), f.under()]).toEqual([`[an id${' '.repeat(53)}]`, 'From the portal.']);
      f.h.key('tab', 'x', 'tab');
      expect([f.row(), f.under()]).toEqual([`[x${' '.repeat(57)}]`, 'From the portal.']);
      expect(one('', {}, 30).under()).toBe('To paste: Shift+right-click.');
      const bare = one('a', { hint: false }, 60);
      expect([bare.st.used, bare.under()]).toEqual([1, '']);
    });

    it('says that the mouse pauses while it is in focus, where the program pauses it', () => {
      const f = one(SECRET, { secret: true, hint: 'Saved.' }, 72);
      f.st.pauses = true;
      f.h.wait(0);
      expect(f.row()).toBe(`[${'*'.repeat(18).padEnd(25)}18 characters, hidden. To paste: right-click.]`);
      expect(f.under()).toBe('The mouse is paused while you type here. Press Tab when you are done.');
      expect([f.h.key('tab').has('mouse'), f.under()]).toEqual([false, '18 characters, hidden. Saved.']);
      const small = one('', {}, 30);
      small.st.pauses = true;
      expect(small.h.wait(0) && small.under()).toBe('Mouse paused. Tab when done.');
    });

    it('shows stars and the count for a secret, in focus and not', () => {
      const f = one(SECRET, { secret: true, hint: 'Saved.' }, 72);
      expect([f.row().trimEnd(), f.under()]).toEqual([`[${'*'.repeat(18).padEnd(70)}]`, `18 characters, hidden. ${HOW}`]);
      expect([f.h.key('tab') && f.row(), f.under()]).toEqual([`[${'*'.repeat(18).padEnd(70)}]`, '18 characters, hidden. Saved.']);
      expect(f.h.key('tab', 'ctrl-u', '@').has('1 character, hidden.')).toBe(true);
      expect(f.h.key('ctrl-u').has('hidden')).toBe(false);
    });

    it('shows no character of a secret in any frame, typed, pasted, at the cursor and while it scrolls', () => {
      for (const colours of [true, false]) {
        const st = { value: '', pauses: false };
        const h = open((ui) => {
          ui.mousePauses = st.pauses;
          field(ui, 'f', 0, 0, 40, { value: st.value, secret: true, onChange: (v) => { st.value = v; } });
          button(ui, 'after', 0, 5, 'After', { onPress: () => {} });
        }, { colours });
        h.type(SECRET).key(...Array<string>(18).fill('left'), 'delete', 'right', 'backspace').paste(LONG_SECRET);
        expect(st.value).toHaveLength(16 + LONG_SECRET.length);
        for (const pauses of [false, true]) {
          st.pauses = pauses;
          h.key('home', ...Array<string>(60).fill('right'), 'end', ...Array<string>(60).fill('left')).click(20, 0).click(39, 0).click(0, 0);
          h.key('tab', 'tab').paste(SECRET);
        }
        expect(h.frames.length).toBeGreaterThan(500);
        expect([h.showsOf(SECRET), h.reported]).toEqual([[], []]);
      }
    });
  });

  describe('the choices', () => {
    const values = [{ value: 1, label: 'small' }, { value: 2, label: 'middle' }, { value: 3, label: 'large' }];

    it('steps through its values on one row, round at both ends, by Left, Right, Enter, Space and a click', () => {
      const st = { value: 1 };
      const h = open((ui) => {
        choice(ui, 'size', 0, 0, 60, { label: 'Size', values, value: st.value, onChange: (v) => { st.value = v; } });
        button(ui, 'after', 0, 5, 'After', { onPress: () => {} });
      });
      expect(h.lines()[0]).toBe(`> Size${' '.repeat(18)}< small >`);
      const after = (key: string) => [h.key(key) && st.value, h.lines()[0].slice(24)];
      expect(after('right')).toEqual([2, '< middle >']);
      expect(after('enter')).toEqual([3, '< large >']);
      expect(after(' ')).toEqual([1, '< small >']);
      expect(after('left')).toEqual([3, '< large >']);
      expect(after('left')).toEqual([2, '< middle >']);
      expect(h.clickText('Size') && st.value).toBe(3);
      expect(h.key('tab').lines()[0].slice(0, 6)).toBe('  Size');
      expect(h.clickText('large') && [st.value, h.ui.focused]).toEqual([1, 'size']);
      expect(h.reported).toEqual([]);
    });

    it('has a row for each value, which Up, Down and a click choose', () => {
      const st = { value: 2, used: 0 };
      const h = open((ui) => {
        st.used = radio(ui, 'size', 0, 0, 60, { values, value: st.value, onChange: (v) => { st.value = v; } });
        button(ui, 'after', 0, 5, 'After', { onPress: () => {} });
      });
      expect([st.used, ...h.lines().slice(0, 3)]).toEqual([3, '  ( ) small', '> (x) middle', '  ( ) large']);
      expect([h.key('down') && st.value, h.key('down') && st.value]).toEqual([3, 3]);
      expect([h.key('up', 'up') && st.value, h.key('up') && st.value, h.ui.focused]).toEqual([1, 1, 'size']);
      expect(h.key('tab').lines().slice(0, 3)).toEqual(['  (x) small', '  ( ) middle', '  ( ) large']);
      expect(h.clickText('large') && [st.value, h.ui.focused, h.lines()[2]]).toEqual([3, 'size', '> (x) large']);
    });

    it('reports a value that is none of its own, and marks none', () => {
      const h = open((ui) => {
        choice(ui, 'one', 0, 0, 60, { label: 'Size', values, value: 9, onChange: () => {} });
        radio(ui, 'more', 0, 1, 60, { values, value: 9, onChange: () => {} });
      });
      expect(h.problems()).toEqual(['the choice "one" has a value that is none of its own', 'the choice "more" has a value that is none of its own']);
      expect([h.has('small >'), h.has('(x)')]).toEqual([false, false]);
    });
  });

  describe('the list of names', () => {
    function listing(first: string[] = ['anna', 'ben']) {
      const st = { names: first, typed: '', used: 0 };
      const h = open((ui) => {
        st.used = names(ui, 'people', 0, 0, 60, {
          names: st.names, onChange: (v) => { st.names = v; }, typed: st.typed, onType: (v) => { st.typed = v; }, label: 'Add a person', empty: 'Nobody yet.', autofocus: 2,
        });
        button(ui, 'after', 0, st.used, 'After', { onPress: () => {} });
      });
      return { h, st };
    }

    it('adds the typed name with Enter, shows it as the chosen one and empties the field', () => {
      const { h, st } = listing();
      expect(h.lines().slice(0, 6)).toEqual(['> anna', '  ben', '  [ Take anna off (F8) ]', '', 'Add a person', `[${' '.repeat(58)}]`]);
      h.type(' cleo ').key('enter');
      expect([st.names, st.typed, h.ui.focused, h.has('> cleo'), h.has('Take cleo off')]).toEqual([['anna', 'ben', 'cleo'], '', 'people new', true, true]);
      expect([st.used, namesRows(3)]).toEqual([8, 8]);
      for (const name of ['d1', 'd2', 'd3', 'd4']) h.type(name).key('enter');
      expect([st.names.length, h.has('> d4'), h.has('4 more names above'), st.used, namesRows(7)]).toEqual([7, true, true, 10, 10]);
      expect(h.reported).toEqual([]);
    });

    it('adds no empty name: Enter goes on', () => {
      for (const typed of ['', '   ']) {
        const { h, st } = listing();
        h.type(typed).key('enter');
        expect([st.names, st.typed, h.ui.focused]).toEqual([['anna', 'ben'], '', 'after']);
      }
    });

    it('adds no name twice, says so and keeps what was typed', () => {
      const { h, st } = listing();
      h.type('ben ').key('enter');
      expect([st.names, st.typed, h.ui.focused, h.has('ben is in the list already.')]).toEqual([['anna', 'ben'], 'ben ', 'people new', true]);
    });

    it('takes the chosen name off by F8, by a click and by Enter on the button, and says when there is none', () => {
      const presses = [(h: Headless) => h.key('f8'), (h: Headless) => h.clickText('Take ben off'), (h: Headless) => h.key('shift-tab', 'enter')];
      for (const press of presses) {
        const { h, st } = listing(['anna', 'ben', 'cleo']);
        h.clickText('ben').key('tab', 'tab');
        press(h);
        expect([st.names, h.has('> cleo')]).toEqual([['anna', 'cleo'], true]);
      }
      const { h, st } = listing(['anna', 'anna b']);
      h.key('shift-tab', 'shift-tab', 'down', 'f8', 'f8');
      expect([st.names, h.has('Nobody yet.'), h.has('( Take off (F8) )')]).toEqual([[], true, true]);
      expect(h.key('f8').has('The list is empty.')).toBe(true);
      expect(h.reported).toEqual([]);
    });

    it('has a button that fits for a name that is too long for it', () => {
      const { h } = listing(['x'.repeat(80)]);
      expect([h.has('[ Take it off (F8) ]'), h.problems()]).toEqual([true, []]);
    });
  });

  describe('the form', () => {
    const FIRST = { name: 'abc', token: '', size: 1, tell: false };

    /** A home with letter keys, and a form over it with two fields, a choice and a tick. */
    function formed(o: Partial<FormOptions> = {}, keeps = false) {
      const calls: string[] = [];
      const st = { open: true, values: { ...FIRST } };
      const end = (what: string) => () => { calls.push(what); st.open = false; };
      const changed = () => JSON.stringify(st.values) !== JSON.stringify(FIRST);
      const more: ButtonItem[] = [{ label: 'Open as text', key: 'ctrl-e', onPress: () => calls.push('text') }];
      const h = open((ui) => {
        ui.screen('home');
        [...'abcdefghijklmnopqrstuvwxyz'].forEach((key, i) => button(ui, `home ${key}`, (i % 10) * 7, Math.floor(i / 10), key, { key, tab: false, onPress: () => calls.push(`home ${key}`) }));
        ui.answer((k) => calls.push(`home ${k}`) > 0);
        if (!st.open) return;
        const v = st.values;
        form(ui, 'setting', {
          title: 'Discord token of Test Bot', text: 'The bot signs in to Discord with it.', h: 8, save: 'Save and restart', changed: changed(), more,
          effect: { text: 'Test Bot is offline while it restarts.', style: 'warn' },
          onSave: end('saved'), onKeep: keeps ? end('kept') : undefined, onClose: end('closed'), help: { title: 'Help: a setting', text: 'What a token is.' }, ...o,
        }, (x, y, w) => {
          ui.canvas.text(x, y, 'Name', 'title');
          field(ui, 'name', x, y + 1, w, { value: v.name, autofocus: 2, onChange: (t) => { v.name = t; } });
          ui.canvas.text(x, y + 3, 'Discord token', 'title');
          field(ui, 'token', x, y + 4, w, { value: v.token, secret: true, onChange: (t) => { v.token = t; } });
          choice(ui, 'size', x, y + 6, w, { label: 'Size', values: [{ value: 1, label: 'small' }, { value: 2, label: 'large' }], value: v.size, onChange: (t) => { v.size = t; } });
          check(ui, 'tell', x, y + 7, 'Tell me', { checked: v.tell, onChange: (t) => { v.tell = t; } });
        });
      });
      return { h, calls, st };
    }

    /** Does the same to two fresh forms, by click and by key, and expects the same calls and the same frame. */
    function sameByClickAndKey(make: () => ReturnType<typeof formed>, label: string, key: string): string[] {
      const [a, b] = [make(), make()];
      a.h.clickText(label);
      b.h.key(key);
      expect(b.calls).toEqual(a.calls);
      expect(b.h.text()).toBe(a.h.text());
      expect([a.h.reported, b.h.reported]).toEqual([[], []]);
      return a.calls;
    }

    it('shows its title, its text, its fields, what saving does and its buttons, with the first field in focus', () => {
      const { h } = formed({}, true);
      for (const text of ['+- Discord token of Test Bot -', 'The bot signs in to Discord with it.', '[abc ', 'Size', 'Test Bot is offline while it restarts.', 'Save and restart (F5)', '[ Keep for later (F6) ]', '[ Open as text (Ctrl+E) ]', '[ Cancel (Esc) ]', '[ Help (F1) ]']) {
        expect([text, h.has(text)]).toEqual([text, true]);
      }
      expect([h.ui.focused, h.problems()]).toEqual(['name', []]);
      expect(formed({ save: undefined }).h.has('Save (F5)')).toBe(true);
    });

    it('has the focus on Cancel when no field asks for it, so an Enter saves nothing', () => {
      const calls: string[] = [];
      const h = open((ui) => form(ui, 'plain', {
        title: 'A form', h: 1, changed: false, onSave: () => calls.push('saved'), onClose: () => calls.push('closed'), help: { title: 'Help', text: 'x' },
      }, (x, y) => { check(ui, 'tell', x, y, 'Tell me', { checked: false, onChange: () => {} }); }));
      expect([h.ui.focused, h.key('enter') && calls]).toEqual(['form cancel', ['closed']]);
    });

    it('goes through its fields and buttons in drawing order with Tab, and back', () => {
      const order = ['token', 'size', 'tell', 'form save', 'form keep', 'Open as text', 'form cancel', 'form help', 'name'];
      const { h, calls } = formed({}, true);
      expect(order.map(() => h.key('tab').ui.focused)).toEqual(order);
      expect(order.map(() => h.key('shift-tab').ui.focused)).toEqual([...order.slice(0, -1).reverse(), 'name']);
      expect(calls).toEqual([]);
    });

    it('goes from field to field with Enter, over a tick too, and to Save after the last one', () => {
      const { h, st, calls } = formed();
      expect(['enter', 'enter', 'tab', 'enter'].map((k) => h.key(k).ui.focused)).toEqual(['token', 'size', 'tell', 'form save']);
      expect([st.values, calls]).toEqual([FIRST, []]);
      expect(h.key('enter') && calls).toEqual(['saved']);
    });

    it('takes every letter as text, also one that is the key of a button under it or answers a question', () => {
      const { h, st, calls } = formed();
      h.key('ctrl-u').type('abcdefghijklmnopqrstuvwxyz YN 0123456789');
      expect([st.values.name, calls, h.ui.focused]).toEqual(['abcdefghijklmnopqrstuvwxyz YN 0123456789', [], 'name']);
      h.key('tab', 'tab').type('ynrs');
      expect(calls).toEqual([]);
    });

    it('reports a button of its own that has a letter as its key', () => {
      const { h } = formed({ more: [{ label: 'Look again', key: 'l', onPress: () => {} }] });
      expect(h.problems()).toEqual(['the button "Look again" of a form has a letter as its key']);
    });

    it('saves with F5 from any place in it, and keeps for later with F6 only when that is offered', () => {
      for (let tabs = 0; tabs < 4; tabs++) {
        const save = formed({}, true);
        const keep = formed({}, true);
        const without = formed();
        for (const { h } of [save, keep, without]) for (let i = 0; i < tabs; i++) h.key('tab');
        save.h.key('f5');
        keep.h.key('f6');
        without.h.key('f6');
        expect([save.calls, keep.calls, without.calls, without.st.open, without.h.has('Keep for later')]).toEqual([['saved'], ['kept'], [], true, false]);
      }
    });

    it('does the same by a click on a button and by its key', () => {
      expect(sameByClickAndKey(() => formed({}, true), 'Save and restart (F5)', 'f5')).toEqual(['saved']);
      expect(sameByClickAndKey(() => formed({}, true), 'Keep for later (F6)', 'f6')).toEqual(['kept']);
      expect(sameByClickAndKey(() => formed({}, true), 'Cancel (Esc)', 'esc')).toEqual(['closed']);
      const texts = [formed(), formed()];
      texts[0].h.clickText('Open as text');
      texts[1].h.key('ctrl-e');
      expect(texts.map((t) => t.calls)).toEqual([['text'], ['text']]);
    });

    it('says why it cannot be saved before and when Save is pressed, and calls nothing by a click, F5, F6 or Enter', () => {
      const reason = 'Type the token first.';
      const presses: Array<(h: Headless) => Headless> = [
        (h) => h.key('f5'), (h) => h.clickText('Save and restart (F5)'), (h) => h.key('tab', 'tab', 'tab', 'tab', 'enter'), (h) => h.key('tab', 'tab', 'tab', 'tab', ' '),
        (h) => h.key('f6'), (h) => h.clickText('Keep for later (F6)'),
      ];
      for (const press of presses) {
        const { h, calls, st } = formed({ blocked: reason }, true);
        expect([h.find(reason).length, h.has('(( Save and restart (F5) ))'), h.has('( Keep for later (F6) )')]).toEqual([1, true, true]);
        press(h);
        expect([h.find(reason).length, calls, st.open, st.values]).toEqual([2, [], true, FIRST]);
        expect(h.reported).toEqual([]);
      }
    });

    it('does not move when the reason comes and goes', () => {
      const at = (o: Partial<FormOptions>) => formed(o).h.find('Discord token of')[0];
      expect(at({ blocked: 'Nothing has changed yet.' })).toEqual(at({}));
    });

    it('shows a second long answer from its start, and leaves one that stays where the person scrolled it', () => {
      const long = (word: string) => Array.from({ length: 12 }, (_, i) => `${word} ${i}`).join('\n');
      const o: Partial<FormOptions> = { effect: long('first'), effectRoom: ['short'] };
      const { h } = formed(o);
      expect(h.has('first 0')).toBe(true);
      h.clickText('more lines below').clickText('more lines below');
      expect([h.has('first 0'), h.has('first 2'), h.wait(50).has('first 2')]).toEqual([false, true, true]);
      o.effect = long('second');
      h.wait(0);
      expect([h.has('second 0'), h.has('more lines above'), h.problems()]).toEqual([true, false, []]);
    });

    it('closes at once by Esc and by Cancel when nothing was changed, also after a change was taken back', () => {
      for (const keys of [['esc'], ['x', 'backspace', 'esc']]) {
        const { h, calls } = formed();
        h.key(...keys);
        expect([calls, h.has(LEAVE)]).toEqual([['closed'], false]);
      }
    });

    it('asks before it loses changes: No keeps every value and the focus, Yes closes and saves nothing', () => {
      const noes: Array<(h: Headless) => Headless> = [(h) => h.key('n'), (h) => h.key('enter'), (h) => h.key('esc'), (h) => h.clickText('Keep editing')];
      for (const no of noes) {
        const { h, st, calls } = formed({}, true);
        h.type('de').key('tab').type(SECRET).key('left', 'left', 'esc');
        const typed = { ...FIRST, name: 'abcde', token: SECRET };
        expect([h.has(LEAVE), h.has('If you leave, what you typed is lost.'), h.has('> Keep editing (N) <'), calls]).toEqual([true, true, true, []]);
        no(h);
        expect([st.values, h.ui.focused, st.open, h.has(LEAVE), calls]).toEqual([typed, 'token', true, false, []]);
        h.key('X');
        expect(st.values.token).toBe(`${SECRET.slice(0, -2)}X${SECRET.slice(-2)}`);
        h.key('esc', 'y');
        expect([calls, st.open]).toEqual([['closed'], false]);
        expect(h.reported).toEqual([]);
      }
      const clicked = formed();
      clicked.h.type('d').clickText('Cancel (Esc)').clickText('Leave (Y)');
      expect(clicked.calls).toEqual(['closed']);
    });

    it('is not lost by a held Esc that opened the question', () => {
      for (const ms of [500, 530, 4000]) {
        const { h, st, calls } = formed();
        h.type('de').hold('esc', ms);
        expect([st.open, st.values.name, calls]).toEqual([true, 'abcde', []]);
      }
    });

    it('opens without the question that stood over it on the last visit', () => {
      const { h, st } = formed();
      h.key('d', 'esc');
      st.open = false;
      h.wait(0);
      st.open = true;
      expect([h.wait(0).has(LEAVE), h.has('Save and restart')]).toEqual([false, true]);
    });

    it('opens its help over itself and comes back to the same field with everything typed', () => {
      const { h, st, calls } = formed();
      h.type('de').key('tab').type('12').key('f1');
      expect([h.has('Help: a setting'), h.has('What a token is.')]).toEqual([true, true]);
      h.key('esc');
      expect([h.has('Help: a setting'), h.ui.focused, st.values.name, st.values.token, st.open, calls]).toEqual([false, 'token', 'abcde', '12', true, []]);
    });

    /** Sends the bytes as the terminal does, through the reader of the program. */
    function read(h: Headless, ...reads: string[]): void {
      const reader = new InputReader();
      for (const data of reads) for (const event of reader.read(data, h.now)) h.send(event);
      h.wait(reader.wait() ?? 0);
      for (const event of reader.flush(h.now)) h.send(event);
    }

    it('takes a paste with line ends into the field in focus and neither saves nor moves nor presses', () => {
      const ways: Array<(h: Headless) => void> = [
        (h) => { h.paste(`${SECRET}\r\n`); }, (h) => { h.paste(`\n${SECRET.slice(0, 5)}\n${SECRET.slice(5)}\r`); },
        (h) => read(h, `${SECRET}\r`), (h) => read(h, SECRET.slice(0, 16), SECRET.slice(16), '\r'), (h) => read(h, `\x1b[200~${SECRET}\n\x1b[201~`),
      ];
      for (const way of ways) {
        const { h, st, calls } = formed({}, true);
        way(h.key('tab') as Film);
        expect([st.values, h.ui.focused, calls, st.open]).toEqual([{ ...FIRST, token: SECRET }, 'token', [], true]);
        expect(h.showsOf(SECRET)).toEqual([]);
      }
    });

    it('takes a paste into no field while none is in focus, and presses nothing', () => {
      for (const tabs of [2, 3, 4, 5]) {
        const { h, st, calls } = formed();
        for (let i = 0; i < tabs; i++) h.key('tab');
        const focused = h.ui.focused;
        h.paste('y\r\nmore');
        expect([st.values, h.ui.focused, calls, h.has('Nothing here takes pasted text.')]).toEqual([FIRST, focused, [], true]);
      }
    });

    it('shows no character of a secret in any frame of a whole walk', () => {
      const { h, st, calls } = formed({}, true);
      h.key('tab').type(SECRET).paste(`${LONG_SECRET}\n`).key('home', ...Array<string>(80).fill('right'), 'end', 'backspace');
      h.key('esc', 'n', 'f1', 'esc', 'tab', 'shift-tab').resize(columns, rows);
      h.wait(100).key('enter', 'tab', 'tab', 'enter');
      expect([calls, st.values.token]).toEqual([['saved'], (SECRET + LONG_SECRET).slice(0, -1)]);
      expect([h.showsOf(SECRET), h.reported]).toEqual([[], []]);
    });

    it('takes every key and click from the home under it, and gives them back when it closes', () => {
      const { h, calls } = formed();
      h.click(1, 0).key('tab', 'tab', 'f9', 'pagedown', 'q');
      expect(calls).toEqual([]);
      h.key('esc', 'q');
      expect(calls).toEqual(['closed', 'home q']);
    });

    it('has room for a list of names and its sentence, and grows with it', () => {
      const st = { names: ['anna'], typed: '' };
      const h = open((ui) => {
        form(ui, 'admins', {
          title: 'Admins', text: 'The people who may change the bot from Discord.', h: namesRows(st.names.length), changed: st.names.length > 1, effect: 'Nothing restarts.',
          onSave: () => {}, onClose: () => {}, help: { title: 'Help', text: 'x' },
        }, (x, y, w) => names(ui, 'admins', x, y, w, {
          names: st.names, onChange: (v) => { st.names = v; }, typed: st.typed, onType: (v) => { st.typed = v; }, label: 'Add a person', autofocus: 2,
        }));
      });
      for (let i = 0; i < 8; i++) h.type(`person${i}`).key('enter');
      expect([st.names.length, h.has('> person7'), h.has('Nothing restarts.'), h.reported]).toEqual([9, true, true, []]);
    });
  });
});
