import { textCells } from './canvas';
import { button, list, Noun } from './controls';
import { editField, Field, FieldKey } from './field';
import { keyLabel, Ui } from './ui';

export interface CheckOptions {
  checked: boolean;
  onChange: (checked: boolean) => void;
  key?: string;
  /** Let Enter flip it too; else Enter is left to the screen or the box. */
  enter?: boolean;
  autofocus?: number;
}

export interface FieldOptions {
  value: string;
  onChange: (value: string) => void;
  /** Show only stars and the number of characters. */
  secret?: boolean;
  /** Stands in the field while it is empty and not in focus. */
  placeholder?: string;
  /** The line under the field while it is not in focus; false leaves that line out. */
  hint?: string | false;
  /** Why nothing can be pasted here; without it a paste is typed in. */
  noPaste?: string;
  /** What Enter does; else it goes to the next control. */
  onEnter?: () => void;
  autofocus?: number;
}

export interface Value<T> {
  value: T;
  label: string;
}

export interface RadioOptions<T> {
  values: Array<Value<T>>;
  value: T;
  onChange: (value: T) => void;
  autofocus?: number;
}

export interface ChoiceOptions<T> extends RadioOptions<T> {
  label: string;
  /** The columns from the start of the label to the value. */
  labelWidth?: number;
}

export interface NamesOptions {
  names: string[];
  onChange: (names: string[]) => void;
  /** What stands in the field that adds a name. The caller keeps it: it is typed work that is not in the list yet. */
  typed: string;
  onType: (typed: string) => void;
  /** Stands over the field. */
  label: string;
  noun?: Noun;
  empty?: string;
  autofocus?: number;
}

const EDIT_KEYS: Record<string, FieldKey | undefined> = {
  left: { leftArrow: true }, right: { rightArrow: true }, home: { home: true }, end: { end: true }, backspace: { backspace: true }, delete: { delete: true },
};
const NOT_TEXT = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const PLAIN = /^[ -~]*$/;
const CHOICE_LABEL_COLUMNS = 24;
const MOST_NAMES = 5;

const sum = (cells: number[]) => cells.reduce((n, c) => n + c, 0);
/** The first of these texts that fits in `room` cells. */
const fitting = (room: number, texts: string[]) => texts.find((t) => textCells(t) <= room);

/** Whether the cursor stands inside a character of two code units, or beside half of one. */
function besideHalf({ text, cursor }: Field): boolean {
  return (text.charCodeAt(cursor - 1) & 0xfc00) === 0xd800 || (text.charCodeAt(cursor) & 0xfc00) === 0xdc00;
}

/** The field after a key; `editField` moves by code units, so a character of two takes two steps. */
function pressIn(before: Field, name: string, key: FieldKey): Field {
  const step = (f: Field) => editField(f, '', key, name === 'delete') ?? f;
  const next = step(before);
  return besideHalf(next) ? step(next) : next;
}

function underField(ui: Ui, on: boolean, w: number, count: string, short: string, hint: string): string {
  if (!on) return count + hint;
  const [texts, last] = ui.mousePauses
    ? [['The mouse is paused while you type here. Press Tab when you are done.', 'The mouse is paused. Press Tab when you are done.'], 'Mouse paused. Tab when done.']
    : [[`${count}To paste: hold Shift and right-click.`, `${short}To paste: Shift+right-click.`], 'To paste: Shift+right-click.'];
  return fitting(w, texts) ?? last;
}

/**
 * Draws a field of one row with a line under it, and returns the rows used. A text longer than its room scrolls with the
 * cursor and has `<` or `>` in place of the bracket at each end where some of it is out of view.
 */
export function field(ui: Ui, id: string, x: number, y: number, w: number, o: FieldOptions): number {
  const text = o.value;
  const chars = [...text];
  const cells = o.secret || PLAIN.test(text) ? chars.map(() => 1) : chars.map(textCells);
  const m = ui.memory(id, { cursor: 0, length: -1, left: 0, frame: 0 });
  if (m.length !== text.length || ui.frame - m.frame > 1) m.cursor = text.length;
  m.length = text.length;
  m.frame = ui.frame;

  const put = (next: Field) => {
    m.cursor = next.cursor;
    m.length = next.text.length;
    if (next.text !== text) o.onChange(next.text);
  };
  const now = (): Field => ({ text, cursor: m.cursor });
  const insert = (typed: string) => put(editField(now(), typed.replace(NOT_TEXT, ''), {}) ?? now());
  const on = ui.control(id, {
    x, y, w, h: 1, autofocus: o.autofocus, onPaste: (typed) => (o.noPaste ? ui.notice(o.noPaste, 'warn') : insert(typed)),
    onKey: (k) => {
      const key = EDIT_KEYS[k];
      if (k === 'enter') (o.onEnter ?? (() => ui.move(1)))();
      else if (k === 'ctrl-u') put({ text: '', cursor: 0 });
      else if (key) put(pressIn(now(), k, key));
      else if ([...k].length === 1) insert(k);
      else return false;
      return true;
    },
    onClick: (dx) => {
      let at = dx ? m.left : Math.max(0, m.left - 1);
      for (let c = dx - 1; at < chars.length && c >= cells[at]; at++) c -= cells[at];
      m.cursor = chars.slice(0, at).join('').length;
    },
  });

  const room = w - 2;
  const cursor = [...text.slice(0, m.cursor)].length;
  let under = cursor;
  while (cells[under] === 0) under++;
  const cursorCells = cells[under] ?? 1;
  let left = on ? Math.min(m.left, cursor) : 0;
  let before = sum(cells.slice(left, cursor));
  while (on && before + cursorCells > room && left < cursor) before -= cells[left++];
  // After a deletion the text moves back into the room that it left free.
  for (let used = sum(cells.slice(left)) + 1; left > 0 && used + cells[left - 1] <= room;) {
    used += cells[--left];
    before += cells[left];
  }
  m.left = left;
  let end = left;
  let used = 0;
  while (end < chars.length && used + cells[end] <= room) used += cells[end++];

  const look = on ? 'fieldfocus' : 'field';
  const shown = o.secret ? chars.map(() => '*') : chars;
  ui.canvas.fill(x, y, w, 1, look);
  ui.canvas.text(x, y, left > 0 ? '<' : '[', look);
  ui.canvas.text(x + w - 1, y, end < chars.length ? '>' : ']', look);
  if (text) ui.canvas.text(x + 1, y, shown.slice(left, end).join(''), look, room);
  else if (!on && o.placeholder) ui.canvas.text(x + 1, y, o.placeholder, look, room);
  if (on) ui.canvas.text(x + 1 + before, y, shown[under] ?? ' ', 'cursor', cursorCells);

  const n = chars.length;
  const count = o.secret && n ? `${n} ${n === 1 ? 'character' : 'characters'}, hidden. ` : '';
  const short = count && `${n} hidden. `;
  if (on && ui.mousePauses) {
    const how = 'To paste: right-click.';
    const note = fitting(room - used - 2, [count + how, ...(count ? [short + how, count.trim()] : [])]);
    if (note) ui.canvas.text(x + w - 1 - textCells(note), y, note, 'fieldnote');
  }
  if (o.hint === false) return 1;
  ui.canvas.text(x, y + 1, underField(ui, on, w, count, short, o.hint ?? ''), on ? 'accent' : 'muted', w);
  return 2;
}

function valueIndex<T>(ui: Ui, id: string, o: RadioOptions<T>): number {
  const at = o.values.findIndex((v) => v.value === o.value);
  if (at < 0) ui.problem(`the choice "${id}" has a value that is none of its own`);
  return at;
}

/** Draws a choice of one row that steps through its values, round at both ends. */
export function choice<T>(ui: Ui, id: string, x: number, y: number, w: number, o: ChoiceOptions<T>): void {
  const count = o.values.length;
  const at = valueIndex(ui, id, o);
  const step = (by: number) => o.onChange(o.values[(Math.max(at, 0) + by + count) % count].value);
  const on = ui.control(id, {
    x, y, w, h: 1, autofocus: o.autofocus, onClick: () => step(1),
    onKey: (k) => {
      if (!['left', 'right', 'enter', ' '].includes(k)) return false;
      step(k === 'left' ? -1 : 1);
      return true;
    },
  });
  const style = on ? 'focus' : 'text';
  const labelWidth = o.labelWidth ?? CHOICE_LABEL_COLUMNS;
  ui.canvas.fill(x, y, w, 1, style);
  ui.canvas.text(x, y, (on ? '> ' : '  ') + o.label, style, labelWidth - 1);
  ui.canvas.text(x + labelWidth, y, `< ${o.values[at]?.label ?? ''} >`, style, w - labelWidth);
}

/** Draws a choice with a row for each value, and returns the rows. */
export function radio<T>(ui: Ui, id: string, x: number, y: number, w: number, o: RadioOptions<T>): number {
  const rows = o.values.length;
  const at = valueIndex(ui, id, o);
  const pick = (index: number) => {
    const to = Math.max(0, Math.min(rows - 1, index));
    if (to !== at) o.onChange(o.values[to].value);
  };
  const on = ui.control(id, {
    x, y, w, h: rows, autofocus: o.autofocus, onClick: (_dx, dy) => pick(dy),
    onKey: (k) => {
      if (k !== 'up' && k !== 'down') return false;
      pick(at + (k === 'up' ? -1 : 1));
      return true;
    },
  });
  o.values.forEach((v, i) => {
    const style = i !== at ? 'text' : on ? 'focus' : 'chosen';
    if (i === at) ui.canvas.fill(x, y + i, w, 1, style);
    ui.canvas.text(x, y + i, `${i === at && on ? '> ' : '  '}(${i === at ? 'x' : ' '}) ${v.label}`, style, w);
  });
  return rows;
}

const nameRows = (count: number) => Math.max(1, Math.min(MOST_NAMES, count));

/** The rows that `names` takes for so many names. */
export function namesRows(count: number): number {
  return nameRows(count) + 5;
}

/** Draws a list of names, the button that takes the chosen one off (F8) and a field that adds one, and returns the rows. */
export function names(ui: Ui, id: string, x: number, y: number, w: number, o: NamesOptions): number {
  const m = ui.memory(id, { index: 0 });
  const rows = nameRows(o.names.length);
  m.index = list(ui, `${id} list`, x, y, w, rows, {
    rows: o.names, index: m.index, onMove: (index) => { m.index = index; }, noun: o.noun ?? ['name', 'names'], empty: o.empty,
  });
  const chosen = o.names[m.index];
  const label = chosen === undefined ? 'Take off' : fitting(w - 11, [`Take ${chosen} off`]) ?? 'Take it off';
  button(ui, `${id} off`, x + 2, y + rows, label, {
    key: 'f8', disabled: chosen === undefined ? 'The list is empty.' : undefined,
    onPress: () => o.onChange(o.names.filter((_, i) => i !== m.index)),
  }, w - 2);
  ui.canvas.text(x, y + rows + 2, o.label, 'title', w);
  field(ui, `${id} new`, x, y + rows + 3, w, {
    value: o.typed, onChange: o.onType, autofocus: o.autofocus,
    onEnter: () => {
      const name = o.typed.trim();
      if (name && o.names.includes(name)) return ui.notice(`${name} is in the list already.`, 'warn');
      o.onType('');
      if (!name) return ui.move(1);
      m.index = o.names.length;
      o.onChange([...o.names, name]);
    },
  });
  return rows + 5;
}

/** Draws a check box of one row, in at most `room` cells, and returns the cells it took. */
export function check(ui: Ui, id: string, x: number, y: number, label: string, o: CheckOptions, room = ui.columns - x): number {
  const text = `[${o.checked ? 'x' : ' '}] ${label}${o.key ? ` (${keyLabel(o.key)})` : ''}`;
  const wanted = textCells(text) + 2;
  const w = Math.min(wanted, room);
  if (w < wanted) ui.problem(`the check box "${label}" does not fit its place`);
  const flip = () => o.onChange(!o.checked);
  const on = ui.control(id, {
    x, y, w, h: 1, onClick: flip, autofocus: o.autofocus,
    onKey: (k) => {
      if (k !== ' ' && !(k === 'enter' && o.enter)) return false;
      flip();
      return true;
    },
  });
  if (o.key) ui.key(o.key, flip);
  ui.canvas.text(x, y, (on ? '> ' : '  ') + text, on ? 'focus' : 'text', w);
  return w;
}
