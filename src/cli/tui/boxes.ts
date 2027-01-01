import { Style, textCells } from './canvas';
import { ButtonItem, buttonRows, buttons, scrollText, TextRow, wrapText } from './controls';
import { check } from './fields';
import { Ui } from './ui';

/** Draws what a box, a section or a page holds, in the place it gets. */
export type Body = (x: number, y: number, w: number, h: number) => void;

export interface BoxOptions {
  title: string;
  /** Scrolls when it does not fit. */
  text?: string;
  /** The rows that the body needs. */
  h?: number;
  /** The columns of the whole box; the window can make it narrower. */
  w?: number;
  buttons: ButtonItem[];
  /** The rows that the buttons have at least, where more of them can come by news. */
  leastButtonRows?: number;
}

export interface Tick {
  id: string;
  label: string;
  checked?: boolean;
}
export type TickStates = Record<string, boolean>;

export interface QuestionOptions {
  title: string;
  /** A function gets the ticks as they stand, for a text that says what they change. */
  text: string | ((ticks: TickStates) => string);
  yes: string;
  no: string;
  onYes: (ticks: TickStates) => void;
  onNo: () => void;
  ticks?: Tick[];
  w?: number;
}

export type StepState = 'waiting' | 'working' | 'done' | 'failed' | 'not reached' | 'not needed';
export interface Step {
  label: string;
  state: StepState;
}

export interface SectionOptions {
  title: string;
  /** What it holds, counted, such as "9, none changed". */
  holds?: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  /** The rows of the body. */
  h: number;
}

/** `room`: other texts that a line can get by news. It has the rows of the longest one from the start, so that nothing under it moves then. */
export type PageLine = string | (TextRow & { room?: string[] }) | { address: string };
export interface PageOptions {
  title: string;
  lines: PageLine[];
  /** The rows that the body needs, between the lines and the buttons. */
  h?: number;
  buttons?: ButtonItem[];
}

const BOX_COLUMNS = 70;
const LEAST_TEXT_ROWS = 3;
const STATE_COLUMNS = 11;
const SPIN_MS = 250;
const STEP_STYLES: Record<StepState, Style> = { waiting: 'muted', working: 'accent', done: 'good', failed: 'bad', 'not reached': 'muted', 'not needed': 'muted' };

/** An id for the text, a new one each time it comes to the screen or another `text` takes its place, so that it starts at its top. */
export function freshId(ui: Ui, id: string, text = ''): string {
  const m = ui.memory(`visits of ${id}`, { frame: -1, count: 0, text });
  if (ui.frame - m.frame > 1 || m.text !== text) m.count++;
  Object.assign(m, { frame: ui.frame, text });
  return `${id} ${m.count}`;
}

function openLayer(ui: Ui, name: string): string {
  ui.layer(name);
  return freshId(ui, 'text');
}

function drawBox(ui: Ui, textId: string, o: BoxOptions, body?: Body): { atEnd: boolean } {
  const w = Math.min(o.w ?? BOX_COLUMNS, ui.columns - 2);
  const inner = w - 4;
  const lines = o.text ? wrapText(o.text, inner) : [];
  const bodyRows = o.h ?? 0;
  const under = Math.max(o.leastButtonRows ?? 0, buttonRows(o.buttons, inner));
  const rest = 2 + (under ? under + 1 : 0);
  const between = lines.length && bodyRows ? 1 : 0;
  const fits = rest + lines.length + bodyRows + (2 + between) * ui.canvas.gap <= ui.rows;
  const gap = fits ? ui.canvas.gap : 0;
  const content = Math.min(lines.length + between * gap + bodyRows, ui.rows - rest);
  const textRows = Math.min(lines.length, Math.max(LEAST_TEXT_ROWS, content - between * gap - bodyRows));
  const left = content - textRows - between * gap;
  if (left < bodyRows) ui.problem(`the box "${o.title}" has ${left} rows for a body of ${bodyRows}`);

  const h = content + rest + 2 * gap;
  const x = Math.floor((ui.columns - w) / 2);
  const y = Math.floor((ui.rows - h) / 2);
  const top = y + 1 + gap;
  ui.canvas.box(x, y, w, h, { title: o.title, style: 'accent', fill: 'text' });
  let atEnd = true;
  if (lines.length > textRows) atEnd = scrollText(ui, textId, x + 2, top, inner, textRows, { lines }).atEnd;
  else lines.forEach((line, i) => ui.canvas.text(x + 2, top + i, line, 'text', inner));
  body?.(x + 2, top + textRows + between * gap, inner, left);
  buttons(ui, x + 2, y + h - 1 - gap - under, inner, o.buttons);
  const notice = ui.takeNotice(w - 6);
  if (notice) ui.canvas.text(x + 2, y + h - 1, ` ${notice.text} `, notice.style, w - 4);
  return { atEnd };
}

/**
 * Opens a layer with a box in the middle of the window, over everything drawn so far. Its notice stands on the bottom
 * border. The safe button has the focus when it opens, unless a control of the body has a higher `autofocus`.
 */
export function box(ui: Ui, name: string, o: BoxOptions, body?: Body): void {
  drawBox(ui, openLayer(ui, name), o, body);
}

/**
 * Asks for a yes or a no. Enter and Esc mean no, so yes is Y or a click. Questions that can follow each other need
 * different names.
 */
export function question(ui: Ui, name: string, o: QuestionOptions): void {
  const textId = openLayer(ui, name);
  const ticks = o.ticks ?? [];
  const m = ui.memory(`question of ${textId}`, {
    /** The text whose end was on the screen. */
    read: null as string | null,
    ticks: Object.fromEntries(ticks.map((t) => [t.id, t.checked ?? false])) as TickStates,
  });
  const text = typeof o.text === 'string' ? o.text : o.text({ ...m.ticks });

  const answerYes = () => {
    if (ui.repeated) return ui.notice('Let go of Y, then press it again to answer.', 'warn');
    if (m.read === text) return o.onYes({ ...m.ticks });
    ui.notice('Read the text to its end first, then answer.', 'warn');
    ui.focus(textId);
  };
  const tickId = (t: Tick) => `tick ${t.id}`;
  const pressEnter = () => {
    if (ticks.some((t) => tickId(t) === ui.focused)) ui.notice('Space sets or clears the tick. Y or N answers.');
    else o.onNo();
  };

  const { atEnd } = drawBox(ui, textId, {
    title: o.title, text, w: o.w, h: ticks.length,
    buttons: [
      { id: 'no', label: o.no, key: 'n', safe: true, onPress: o.onNo },
      { id: 'yes', label: o.yes, key: 'y', tab: false, onPress: answerYes },
    ],
  }, (x, y, w) => ticks.forEach((t, i) => check(ui, tickId(t), x, y + i, t.label, {
    checked: m.ticks[t.id], onChange: (checked) => { m.ticks[t.id] = checked; },
  }, w)));
  if (atEnd) m.read = text;
  ui.key('enter', pressEnter);
  ui.key('esc', o.onNo);
}

/** A box with a text and Close. */
export function help(ui: Ui, name: string, o: { title: string; text: string; onClose: () => void }): void {
  box(ui, name, { title: o.title, text: o.text, buttons: [{ label: 'Close', key: 'esc', safe: true, onPress: o.onClose }] });
}

/** Draws one row per step and returns the rows. `now`, in milliseconds, turns the sign of the step that is working. */
export function steps(ui: Ui, x: number, y: number, w: number, items: Step[], now: number): number {
  const room = w - STATE_COLUMNS - 1;
  items.forEach(({ label, state }, i) => {
    const dots = room - textCells(label) - 1;
    ui.canvas.text(x, y + i, dots > 0 ? `${label} ${'.'.repeat(dots)}` : label, STEP_STYLES[state], room);
    const sign = state === 'working' ? ` ${'|/-\\'[Math.floor(now / SPIN_MS) % 4]}` : '';
    ui.canvas.text(x + room + 1, y + i, state + sign, STEP_STYLES[state], STATE_COLUMNS);
  });
  return items.length;
}

/** Draws a headed line that opens and closes, with its body under it while it is open, and returns the rows used. */
export function section(ui: Ui, id: string, x: number, y: number, w: number, o: SectionOptions, body: Body): number {
  const toggle = () => o.onToggle(!o.open);
  const on = ui.control(id, {
    x, y, w, h: 1, onClick: toggle,
    onKey: (k) => {
      if (k !== 'enter' && k !== ' ') return false;
      toggle();
      return true;
    },
  });
  const used = 1 + ui.canvas.rule(x, y, w, { title: (o.open ? '' : '+ ') + o.title, style: 'muted', titleStyle: on ? 'focus' : 'title' });
  if (o.holds) ui.canvas.text(x + used, y, `- ${o.holds} `, 'muted', w - used - 1);
  if (!o.open) return 1;
  body(x, y + 1, w, o.h);
  return 1 + o.h;
}

function pageRows(line: PageLine, columns: number): TextRow[] {
  if (typeof line === 'object' && 'address' in line) {
    const cells = textCells(line.address);
    if (cells <= columns) return [{ text: line.address, style: 'accent' }];
    return pageRows({ text: `The window is too narrow to show this address: it has ${cells} characters and a row holds ${columns}. Make the window wider.`, style: 'warn' }, columns);
  }
  const { text, style, room = [] } = typeof line === 'string' ? { text: line } : line;
  const rows = wrapText(text, columns - 4).map((row): TextRow => ({ text: `  ${row}`, style }));
  const least = Math.max(0, ...room.map((other) => wrapText(other, columns - 4).length));
  return [...rows, ...Array.from({ length: Math.max(0, least - rows.length) }, () => ({ text: '' }))];
}

/**
 * Draws a page over the whole width in at most `h` rows and returns the rows used. It has no side borders, and an address
 * has its row to itself from the first column on, so a person can mark it with the mouse.
 */
export function page(ui: Ui, id: string, y: number, h: number, o: PageOptions, body?: Body): number {
  const w = ui.columns - 4;
  const textId = freshId(ui, `${id} text`);
  const lines = o.lines.flatMap((line) => pageRows(line, ui.columns));
  const bodyRows = o.h ?? 0;
  const items = o.buttons ?? [];
  const under = buttonRows(items, w);
  const rest = 1 + bodyRows + under;
  const gaps = [lines.length, bodyRows, under].filter((n) => n > 0).length;
  const gap = rest + lines.length + gaps * ui.canvas.gap <= h ? ui.canvas.gap : 0;
  const textRows = Math.min(lines.length, Math.max(LEAST_TEXT_ROWS, h - rest));
  if (rest + textRows > h) ui.problem(`the page "${o.title}" needs ${rest + textRows} rows and has ${h}`);

  ui.canvas.rule(0, y, ui.columns, { title: o.title, style: 'muted' });
  let at = y + 1;
  if (textRows) {
    at += gap;
    if (lines.length > textRows) scrollText(ui, textId, 0, at, ui.columns, textRows, { lines });
    else lines.forEach((line, i) => ui.canvas.text(0, at + i, line.text, line.style));
    at += textRows;
  }
  if (bodyRows) {
    at += gap;
    body?.(2, at, w, bodyRows);
    at += bodyRows;
  }
  if (under) at += gap + buttons(ui, 2, at + gap, w, items);
  return at - y;
}
