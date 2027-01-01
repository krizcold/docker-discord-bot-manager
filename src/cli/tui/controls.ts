import { Style, textCells } from './canvas';
import { keyLabel, Ui, WheelDir } from './ui';

export interface ButtonOptions {
  key?: string;
  /** The button most people want here; it has a look of its own. */
  main?: boolean;
  /** The harmless answer: it has the focus when its screen or layer opens, so Enter gives it. */
  safe?: boolean;
  /** Why it cannot be used now; a press shows this text and does nothing else. */
  disabled?: string;
  /** Other labels that it can get by news and not by the person's own key or click. It has the room of the longest one from the start, so that nothing moves then. */
  roomFor?: string[];
  /** False: no stop for Tab and never in focus, so only its key and a click press it. */
  tab?: boolean;
  /** What it acts on, where news can put another thing there under the same id. */
  part?: string;
  onPress: () => void;
}

export interface ButtonItem extends ButtonOptions {
  label: string;
  /** The label when it is left out. */
  id?: string;
}

export interface TextRow {
  text: string;
  style?: Style;
}

/** One of the things in a list and several of them, as its counts name them. */
export type Noun = [one: string, many: string];

export interface ListOptions {
  rows: Array<string | TextRow>;
  /** What each row stands for, where news can bring rows or take them away. */
  ids?: string[];
  /** The chosen row, for a caller that keeps it. */
  index?: number;
  onMove?: (index: number) => void;
  onOpen?: (index: number) => void;
  /** Open a row with the first click on it; else the click after the one that chose it opens it. */
  clickOpens?: boolean;
  /** Mark the chosen row only while the list has the focus. */
  markInFocusOnly?: boolean;
  empty?: string;
  noun?: Noun;
  autofocus?: boolean;
}

export interface ScrollOptions {
  lines: Array<string | TextRow>;
  /** Stay at the newest line until the person scrolls up; End follows it again. */
  follow?: boolean;
  autofocus?: boolean;
}

const WHEEL_ROWS = 3;
const SCROLL_HINT = ' Up and Down scroll ';

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
const asRow = (row: string | TextRow): TextRow => (typeof row === 'string' ? { text: row } : row);

function buttonLook(on: boolean, o: ButtonOptions, colours: boolean): { style: Style; left: string; right: string } {
  const style = on ? (o.disabled ? 'focusoff' : 'focus') : o.disabled ? 'disabled' : o.main ? 'main' : 'button';
  if (!o.main) return { style, left: on ? '>' : o.disabled ? '(' : '[', right: on ? '<' : o.disabled ? ')' : ']' };
  if (on) return { style, left: '[>', right: '<]' };
  if (o.disabled) return { style, left: '((', right: '))' };
  return colours ? { style, left: '  ', right: '  ' } : { style, left: '[[', right: ']]' };
}

const buttonText = (label: string, key?: string) => (key ? `${label} (${keyLabel(key)})` : label);
export const buttonWidth = (label: string, o: ButtonOptions) => Math.max(...[label, ...(o.roomFor ?? [])].map((l) => textCells(buttonText(l, o.key)))) + (o.main ? 6 : 4);

/** Draws a button of one row, in at most `room` cells, and returns the cells it took. */
export function button(ui: Ui, id: string, x: number, y: number, label: string, o: ButtonOptions, room = ui.columns - x): number {
  const wanted = buttonWidth(label, o);
  const w = Math.min(wanted, room);
  if (w < wanted) ui.problem(`the button "${label}" does not fit its place`);
  const press = () => (o.disabled ? ui.notice(o.disabled, 'warn') : o.onPress());
  const place = { x, y, w, h: 1, onClick: press, part: () => o.part };
  if (o.tab === false) ui.area({ ...place, owner: id });
  const on = o.tab !== false && ui.control(id, {
    ...place, autofocus: Number(o.safe ?? false),
    onKey: (k) => {
      if (k !== 'enter' && k !== ' ') return false;
      press();
      return true;
    },
  });
  if (o.key) ui.key(o.key, press);
  const { style, left, right } = buttonLook(on, o, ui.options.colours);
  ui.canvas.fill(x, y, w, 1, style);
  ui.canvas.text(x, y, left, style);
  ui.canvas.text(x + w - right.length, y, right, style);
  ui.canvas.text(x + left.length + 1, y, buttonText(label, o.key), style, w - left.length - right.length - 2);
  return w;
}

function placeButtons(items: ButtonItem[], w: number): Array<{ item: ButtonItem; dx: number; row: number }> {
  let dx = 0;
  let row = 0;
  return items.map((item) => {
    const width = buttonWidth(item.label, item);
    if (dx > 0 && dx + width > w) {
      dx = 0;
      row++;
    }
    const place = { item, dx, row };
    dx += width + 1;
    return place;
  });
}

/** The rows that `buttons` takes for these in a place of `w` cells. */
export function buttonRows(items: ButtonItem[], w: number): number {
  return (placeButtons(items, w).at(-1)?.row ?? -1) + 1;
}

/** Draws buttons from left to right, going to a new row when one does not fit, and returns the rows used. */
export function buttons(ui: Ui, x: number, y: number, w: number, items: ButtonItem[]): number {
  for (const { item, dx, row } of placeButtons(items, w)) button(ui, item.id ?? item.label, x + dx, y + row, item.label, item, w - dx);
  return buttonRows(items, w);
}

/** The buttons of the whole program at the bottom of the window; returns the rows used. */
export function bottomRow(ui: Ui, items: ButtonItem[]): number {
  const rows = buttonRows(items, ui.columns);
  ui.area({ x: 0, y: ui.rows - rows, w: ui.columns, h: rows });
  ui.canvas.fill(0, ui.rows - rows, ui.columns, rows);
  return buttons(ui, 0, ui.rows - rows, ui.columns, items);
}

/** The place where a notice appears; without one it covers the row above the last. */
export function noticeLine(ui: Ui, x: number, y: number, w = ui.columns - x): void {
  const notice = ui.takeNotice(w);
  if (notice) ui.canvas.text(x, y, notice.text, notice.style, w);
}

/** The part of a long list or text that is in view; its counts take the first and the last row. */
interface View {
  rows: number;
  /** The last row at which the view can start. */
  last: number;
  counts: boolean;
}

function viewOf(ui: Ui, count: number, h: number): View {
  const over = Math.max(1, count) > h;
  if (over && h < 3) ui.problem(`a list or a text of ${count} rows has no room for its counts in ${h}`);
  const counts = over && h >= 3;
  const rows = counts ? h - 2 : Math.max(0, h);
  return { rows, last: Math.max(0, count - rows), counts };
}

/** Returns the cells that the count above took. */
function drawCounts(ui: Ui, x: number, y: number, w: number, h: number, above: number, below: number, noun: Noun, style: Style): number {
  const text = (n: number) => `${n} more ${noun[n === 1 ? 0 : 1]}`;
  if (below > 0) ui.canvas.text(x, y + h - 1, `v ${text(below)} below`, style, w);
  return above > 0 ? ui.canvas.text(x, y, `^ ${text(above)} above`, style, w) : 0;
}

/** How far each key moves in a list or a text of `count` rows. */
const stepsOf = (view: View, count: number): Record<string, number | undefined> => ({
  up: -1, down: 1, pageup: -Math.max(1, view.rows), pagedown: Math.max(1, view.rows), home: -count, end: count,
});

interface ListState {
  index: number;
  top: number;
  /** The row that the last click chose. */
  clicked: number;
  frame: number;
  /** The chosen row and the rows in view that the view was last moved for. */
  shown: string;
}

/** Draws rows of which one is chosen, and returns the index of that one. */
export function list(ui: Ui, id: string, x: number, y: number, w: number, h: number, o: ListOptions): number {
  const m = ui.memory<ListState>(id, { index: 0, top: 0, clicked: -1, frame: 0, shown: '' });
  const count = o.rows.length;
  const view = viewOf(ui, count, h);
  // A list that comes back to the screen has forgotten the click, so one click does not open a row.
  if (ui.frame - m.frame > 1) m.clicked = -1;
  m.frame = ui.frame;
  m.index = clamp(o.index ?? m.index, 0, Math.max(0, count - 1));
  const shown = `${m.index} ${view.rows}`;
  if (m.shown !== shown) m.top = clamp(m.top, m.index - view.rows + 1, m.index);
  m.shown = shown;
  m.top = clamp(m.top, 0, view.last);

  const choose = (index: number) => {
    if (!count) return;
    m.index = clamp(index, 0, count - 1);
    m.shown = '';
    o.onMove?.(m.index);
  };
  const open = () => {
    if (count) o.onOpen?.(m.index);
  };
  const wheel = (dir: WheelDir) => { m.top = clamp(m.top + (dir === 'up' ? -WHEEL_ROWS : WHEEL_ROWS), 0, view.last); };
  const steps = stepsOf(view, count);
  const on = ui.control(id, {
    x, y, w, h, autofocus: Number(o.autofocus ?? false), onWheel: wheel,
    part: (dy) => (view.counts && (dy === 0 || dy === h - 1) ? undefined : o.ids?.[m.top + dy - Number(view.counts)]),
    onKey: (k) => {
      const step = steps[k];
      if (step === undefined && !(k === 'enter' && o.onOpen)) return false;
      m.clicked = -1;
      if (step === undefined) open();
      else choose(m.index + step);
      return true;
    },
    onClick: (_dx, dy) => {
      if (view.counts && dy === 0) return wheel('up');
      if (view.counts && dy === h - 1) return wheel('down');
      const index = m.top + dy - Number(view.counts);
      if (index >= count) return;
      const again = m.clicked === index && m.index === index;
      choose(index);
      m.clicked = index;
      if (again || o.clickOpens) open();
    },
  });

  const first = y + Number(view.counts);
  if (!count && h > 0) ui.canvas.text(x, y, o.empty ?? 'Nothing is here yet.', 'muted', w);
  o.rows.slice(m.top, m.top + view.rows).map(asRow).forEach((row, i) => {
    const marked = m.top + i === m.index && (on || !o.markInFocusOnly);
    const style = marked ? (on ? 'focus' : 'chosen') : row.style;
    if (marked) ui.canvas.fill(x, first + i, w, 1, style);
    ui.canvas.text(x, first + i, (marked ? '> ' : '  ') + row.text, style, w);
  });
  if (view.counts) drawCounts(ui, x, y, w, h, m.top, count - m.top - view.rows, o.noun ?? ['row', 'rows'], 'accent');
  return m.index;
}

const charCells = (ch: string) => (ch >= ' ' && ch <= '~' ? 1 : textCells(ch));

function wrapLine(line: string, width: number): string[] {
  const chars = [...line.normalize('NFC').trimEnd()];
  const out: string[] = [];
  let from = 0;
  do {
    let to = from;
    for (let left = width; to < chars.length && charCells(chars[to]) <= left; to++) left -= charCells(chars[to]);
    if (to >= chars.length) return [...out, chars.slice(from).join('')];
    const space = chars.lastIndexOf(' ', to);
    const cut = space > from && chars.slice(from, space).some((c) => c !== ' ') ? space : Math.max(to, from + 1);
    out.push(chars.slice(from, cut).join('').trimEnd());
    from = chars[cut] === ' ' ? cut + 1 : cut;
  } while (from < chars.length);
  return out;
}

/** The rows of a text in `width` cells, broken at spaces where there are any. */
export function wrapText(text: string, width: number): string[] {
  return text.split(/\r?\n/).flatMap((line) => wrapLine(line, width));
}

interface ScrollState {
  top: number;
  follow: boolean;
  width: number;
  wrapped: Map<string, string[]>;
}

/** Draws a text that scrolls, its long lines wrapped, and says whether its end is in view. */
export function scrollText(ui: Ui, id: string, x: number, y: number, w: number, h: number, o: ScrollOptions): { atEnd: boolean } {
  const m = ui.memory<ScrollState>(id, { top: 0, follow: true, width: w, wrapped: new Map() });
  // A log has thousands of lines and is drawn on every key, so each line is wrapped once.
  const known = m.width === w ? m.wrapped : new Map<string, string[]>();
  m.width = w;
  m.wrapped = new Map();
  const lines = o.lines.map(asRow).flatMap(({ text, style }) => {
    const rows = known.get(text) ?? m.wrapped.get(text) ?? wrapText(text, w);
    m.wrapped.set(text, rows);
    return rows.map((row) => ({ text: row, style }));
  });
  const view = viewOf(ui, lines.length, h);
  m.top = o.follow && m.follow ? view.last : clamp(m.top, 0, view.last);

  const move = (rows: number) => {
    m.top = clamp(m.top + rows, 0, view.last);
    m.follow = m.top === view.last;
  };
  const steps = stepsOf(view, lines.length);
  const on = ui.control(id, {
    x, y, w, h, autofocus: Number(o.autofocus ?? false),
    onWheel: (dir) => move(dir === 'up' ? -WHEEL_ROWS : WHEEL_ROWS),
    onKey: (k) => {
      const step = steps[k];
      if (step === undefined) return false;
      move(step);
      return true;
    },
    onClick: (_dx, dy) => {
      if (view.counts && dy === 0) move(-view.rows);
      else if (view.counts && dy === h - 1) move(view.rows);
    },
  });

  lines.slice(m.top, m.top + view.rows).forEach((line, i) => ui.canvas.text(x, y + Number(view.counts) + i, line.text, line.style, w));
  if (view.counts) {
    const taken = drawCounts(ui, x, y, w, h, m.top, lines.length - m.top - view.rows, ['line', 'lines'], on ? 'focus' : 'accent');
    if (on && w > taken + SCROLL_HINT.length) ui.canvas.text(x + w - SCROLL_HINT.length, y, SCROLL_HINT, 'focus');
  }
  return { atEnd: m.top === view.last };
}
