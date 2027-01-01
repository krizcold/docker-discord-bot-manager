import { Canvas, CanvasNote, CanvasOptions, Style, textCells } from './canvas';
import { InputEvent } from './input';

/** A click is a press of the left button. Columns and rows count from 0. */
export type UiEvent =
  | InputEvent
  | { type: 'click'; x: number; y: number }
  | { type: 'wheel'; dir: WheelDir; x: number; y: number };
export type WheelDir = 'up' | 'down';

export interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Gets the place of the click inside the area. */
  onClick?: (dx: number, dy: number) => void;
  onWheel?: (dir: WheelDir) => void;
  /** What a row of it stands for, where a click acts on one row and news can move the rows. */
  part?: (dy: number) => string | undefined;
  /** The name of what takes the click, for an area that is no control. */
  owner?: string;
}

export interface Control extends Area {
  /** Answers true for a key it used. */
  onKey?: (key: string) => boolean;
  /** Makes the control a field: only a field gets pastes, and the arrows do not leave it. */
  onPaste?: (text: string) => void;
  /** The control with the highest number has the focus whenever its screen or layer opens. */
  autofocus?: number;
}

export interface Notice {
  text: string;
  style: Style;
}

interface Message extends Notice {
  keep: number;
  until?: number;
  /** Whether the window has shown it. */
  stood?: boolean;
  /** Called when the window shows it, with whether that is its whole text. */
  onShown?: (whole: boolean) => void;
}

/** What a click on a cell goes to. No `owner`: nothing there takes it. */
interface Spot {
  area: Area & { id?: string };
  owner?: string;
}

/** What the person can read in one frame, taken down as it is drawn. */
export interface Held {
  /** The ids given to hold(), with no layer over them. */
  readonly ids: Set<string>;
  message: Message | null;
  whole: boolean;
}

/** Clicks are ignored for this long after a layer opened or closed, so a double click answers one screen. */
export const CLICK_HOLD_MS = 350;
/** A click does nothing for this long after news put something else under it, because it can be aimed at what stood there before. */
export const MOVED_HOLD_MS = 600;
export const MOVED_TEXT = 'The buttons moved just then, so that click was not taken. Click again.';
/** A key held down repeats for the first time sooner than this: the longest start delay on Windows is 1 s. */
export const KEY_START_MS = 1_100;
/** It repeats again sooner than this: the slowest rate is about 2.5 a second. */
export const KEY_REPEAT_MS = 450;

const KEY_LABELS: Record<string, string | undefined> = {
  enter: 'Enter', esc: 'Esc', tab: 'Tab', 'shift-tab': 'Shift+Tab', pageup: 'PgUp', pagedown: 'PgDn', up: 'Up', down: 'Down',
  left: 'Left', right: 'Right', home: 'Home', end: 'End', delete: 'Del', backspace: 'Backspace', ' ': 'Space',
};
const NEXT_KEYS = ['right', 'down'];
const BACK_KEYS = ['left', 'up'];
const MARK_CELLS = 3;
const MAX_PASSES = 5;

/** A key as a button shows it. */
export function keyLabel(key: string): string {
  return KEY_LABELS[key] ?? (key.startsWith('ctrl-') ? `Ctrl+${key.slice(5).toUpperCase()}` : key.toUpperCase());
}

const keyId = (key: string) => (key.length === 1 ? key.toLowerCase() : key);
const within = (a: Area, x: number, y: number) => x >= a.x && x < a.x + a.w && y >= a.y && y < a.y + a.h;

/** Tells the texts that were cut with their whole mark from the ones that lost something without it. */
class ScreenCanvas extends Canvas {
  private readonly marked = new Set<CanvasNote>();

  text(x: number, y: number, text: string, style?: Style, max?: number): number {
    const from = this.notes.length;
    const cells = super.text(x, y, text, style, max);
    if (cells >= MARK_CELLS) for (const note of this.notes.slice(from)) this.marked.add(note);
    return cells;
  }

  lost(): string[] {
    return this.notes.filter((n) => !this.marked.has(n)).map((n) =>
      `${n.kind === 'cut' ? 'cut without its mark' : 'outside the window'} at column ${n.x}, row ${n.y}: "${n.text}"`);
  }
}

/**
 * The state of the one screen: what is drawn, which control stands where, and the focus of each layer. `show` draws the
 * whole screen and may run several times for one event, so it changes nothing but what it draws.
 *
 * There is no timer in it: every call that needs the time gets it, in milliseconds from a clock that only goes forward.
 */
export class Ui {
  readonly options: CanvasOptions;
  /** The frame of the last draw. */
  canvas: Canvas;
  held: Held = { ids: new Set(), message: null, whole: false };
  /** Counts the draws, so that a control can tell whether it stood in the frame before. */
  frame = 0;
  /** The time from which a click acts. */
  clicksFrom = 0;
  /** Set when something that is no input of the person asks for a draw, until a draw begins. */
  pending = false;
  /** Whether the key in hand is the repeat of a key held down. Only another key ends the run: a mouse stops no keyboard. */
  repeated = false;
  /** Counts the keys and pastes. */
  private presses = 0;
  /** Whether the mouse is off while a field has the focus, so that a right-click pastes; the field then says so. */
  mousePauses = false;

  private surface: ScreenCanvas;
  private areas: Array<Area & { id?: string }> = [];
  /** The cells of the last draw, by row and column. */
  private spots: Array<Array<Spot | undefined>> = [];
  /** The cells that news changed last, and not the person: what owned each before, and when that was. */
  private readonly moves = new Map<string, { before?: string; at: number }>();
  private keys = new Map<string, () => void>();
  private order: Array<Control & { id: string }> = [];
  private answerKey: ((key: string) => boolean) | null = null;
  private found: string[] = [];
  private layers: string[] = [];
  private noticeShown = false;

  private readonly memories = new Map<string, object>();
  private readonly focusOf = new Map<string, string | undefined>();
  /** The layer that the last draw left on top. */
  private active = '';
  private live = new Set<string>();
  private shape = '';
  private wanted: string | null = null;
  private lastKey: { id: string; at: number; repeat: boolean } | null = null;
  private message: Message | null = null;

  constructor(private readonly show: (ui: Ui) => void, public columns: number, public rows: number, options: Partial<CanvasOptions> = {}) {
    this.options = { colours: true, borders: 'lines', spacing: 'roomy', ...options };
    this.canvas = this.surface = new ScreenCanvas(columns, rows, this.options);
  }

  // What a screen calls while it draws

  /** Names the screen, before anything is drawn on it. Each name keeps a focus of its own. */
  screen(name: string): void {
    this.layers = [`screen ${name}`];
  }

  /** Opens a form or a question over what was drawn so far, which takes no click and no key from here on. */
  layer(name: string): void {
    this.layers.push(`over ${name}`);
    this.areas = [];
    this.keys = new Map();
    this.order = [];
    this.answerKey = null;
    this.noticeShown = false;
    this.held = { ids: new Set(), message: null, whole: false };
  }

  /** Notes that this frame shows what has the id. */
  hold(id: string): void {
    this.held.ids.add(id);
  }

  /** A rectangle that takes the mouse and no focus. The one drawn last is on top. */
  area(area: Area): void {
    this.areas.push(area);
  }

  key(name: string, press: () => void): void {
    const id = keyId(name);
    if (this.keys.has(id)) this.problem(`two controls on one screen use the key ${keyLabel(id)}`);
    this.keys.set(id, press);
  }

  /**
   * Draws a body of `total` rows in a place of `h` rows. One that is too high shows the rows around the control in focus, with counts above and
   * below. All its controls keep their place in the Tab order, and only those in view take the mouse.
   */
  scroll(id: string, x: number, y: number, w: number, h: number, total: number, body: (y: number) => void): void {
    if (total <= h) return body(y);
    const m = this.memory(`view of ${id}`, { top: 0, shown: '' });
    const { surface, areas: before } = this;
    const [first, rows] = [this.order.length, Math.max(1, h - 2)];
    const sheet = this.canvas = this.surface = new ScreenCanvas(this.columns, total, this.options);
    this.areas = [];
    body(0);
    const drawn = this.areas;
    this.canvas = this.surface = surface;
    this.found.push(...sheet.lost());
    const focus = this.onTop() ? this.order.slice(first).find((c) => c.id === this.focused) : undefined;
    const shown = `${this.presses} ${focus?.id} ${focus?.y} ${focus?.h}`;
    // The row above a control names it, and the one below says more about it. The wheel leaves the focus where it is.
    if (focus && m.shown !== shown) m.top = Math.min(Math.max(m.top, focus.y + focus.h + 1 - rows), focus.y - 1);
    m.shown = shown;
    m.top = Math.max(0, Math.min(m.top, total - rows));
    const { top } = m;
    const move = (by: number) => { m.top = Math.max(0, Math.min(top + by, total - rows)); };
    const placed = <T extends Area>(a: T): T => {
      const at = y + 1 + a.y - top;
      const from = Math.max(at, y + 1);
      const { onClick, part } = a;
      return {
        ...a, y: from, h: Math.max(0, Math.min(at + a.h, y + 1 + rows) - from), ...(onClick ? { onClick: (dx: number, dy: number) => onClick(dx, dy + from - at) } : {}),
        ...(part ? { part: (dy: number) => part(dy + from - at) } : {}),
      };
    };
    this.areas = [...before, { x, y, w, h, onWheel: (dir) => move(dir === 'up' ? -3 : 3), onClick: (_dx, dy) => (dy === 0 ? move(-rows) : dy === h - 1 ? move(rows) : undefined) }, ...drawn.map(placed)];
    this.order = [...this.order.slice(0, first), ...this.order.slice(first).map(placed)];
    surface.copy(sheet, x, top, y + 1, w, rows);
    const text = (n: number) => `${n} more row${n === 1 ? '' : 's'}`;
    if (top) surface.text(x, y, `^ ${text(top)} above`, 'accent', w);
    if (total - rows > top) surface.text(x, y + h - 1, `v ${text(total - rows - top)} below`, 'accent', w);
  }

  /** Registers a control in the Tab order and says whether it has the focus. */
  control(id: string, control: Control): boolean {
    if (this.order.some((c) => c.id === id)) this.problem(`two controls on one screen have the id "${id}"`);
    const own = { ...control, id };
    this.order.push(own);
    this.areas.push(own);
    return this.onTop() && this.focused === id;
  }

  /** What the screen or the layer does with a key that no control and no button used; true means that it was used. */
  answer(onKey: (key: string) => boolean): void {
    this.answerKey = onKey;
  }

  /** The notice for the place of `w` cells where it is drawn, or null when there is none or another layer is on top. */
  takeNotice(w: number): Notice | null {
    if (!this.onTop()) return null;
    this.noticeShown = true;
    this.holdNotice(w);
    return this.message;
  }

  private holdNotice(w: number): void {
    if (!this.message) return;
    const cells = textCells(this.message.text);
    // One that is wider than the window is never shown whole, and must not wait for that.
    if (w > 0 && Math.min(cells, this.columns) <= w) Object.assign(this.held, { message: this.message, whole: cells <= w });
  }

  /** What is remembered for a control of this screen or layer from one draw to the next. */
  memory<T extends object>(id: string, first: T): T {
    const key = `${this.layers[this.layers.length - 1]}\n${id}`;
    if (!this.memories.has(key)) this.memories.set(key, first);
    return this.memories.get(key) as T;
  }

  problem(text: string): void {
    this.found.push(text);
  }

  // What a handler calls

  get focused(): string | undefined {
    return this.focusOf.get(this.active);
  }

  /** What has the focus in this form or question, also while another one is over it. */
  focusIn(name: string): string | undefined {
    return this.focusOf.get(`over ${name}`);
  }

  /** Moves the focus to a control of the next draw. */
  focus(id: string): void {
    this.wanted = id;
  }

  /** Moves the focus so many controls on in drawing order, or back. */
  move(step: number): void {
    const count = this.order.length;
    if (!count) return;
    const at = this.order.findIndex((c) => c.id === this.focused);
    this.focusOf.set(this.active, this.order[(at + step + count) % count].id);
  }

  /** Shows a text until the next key or click, and for `keep` milliseconds at least. */
  notice(text: string, style: Style = 'accent', keep = 0, onShown?: Message['onShown']): void {
    this.message = { text, style, keep, onShown };
  }

  /** How many milliseconds the notice in place still has to stand, all of them until the window shows it; 0 without one. */
  noticeLeft(now: number): number {
    if (!this.message) return 0;
    return this.message.stood ? Math.max(0, this.message.until! - now) : this.message.keep;
  }

  /** Tells that the window shows the frame that held this: its notice stands from now on. */
  shown({ message, whole }: Held, now: number): void {
    if (!message || message.stood) return;
    message.stood = true;
    message.until = now + message.keep;
    message.onShown?.(whole);
  }

  // What the program around it calls

  /** What the last draw did wrong; every test demands an empty list. */
  get problems(): string[] {
    return [...this.found, ...this.surface.lost()];
  }

  /** Where every control stands. */
  get layout(): string {
    return this.order.map((c) => `${c.id} ${c.x} ${c.y} ${c.w} ${c.h}`).join('\n');
  }

  takesClick(x: number, y: number): boolean {
    return this.spots[y]?.[x]?.area.onClick !== undefined;
  }

  /** Whether news put what stands at this cell there so lately that a click on it is not taken. */
  moved(x: number, y: number, now: number): boolean {
    const owner = this.spots[y]?.[x]?.owner;
    const move = this.moves.get(`${x} ${y}`);
    return owner !== undefined && move !== undefined && owner !== move.before && now - move.at < MOVED_HOLD_MS;
  }

  resize(columns: number, rows: number, now: number): void {
    this.columns = columns;
    this.rows = rows;
    this.draw(now, !this.pending);
  }

  /** Whether the control in focus is a field that is typed in. */
  get typing(): boolean {
    return this.inFocus()?.onPaste !== undefined;
  }

  /** Tells of a key that was taken into a paste: it does nothing, but when it is the key held down, it is held still. */
  keepKey(name: string, now: number): void {
    if (this.repeats(name, now)) this.lastKey = { id: keyId(name), at: now, repeat: true };
  }

  /** Acts on one event and draws. With `act`, for a key of the whole program, that is done and no control gets the event. */
  handle(event: UiEvent, now: number, act?: () => void): void {
    const own = !this.pending;
    this.followKey(event, now);
    if (event.type === 'key' || event.type === 'paste') this.presses++;
    if (event.type === 'click' && this.moved(event.x, event.y, now)) {
      this.notice(MOVED_TEXT, 'warn');
      return this.draw(now);
    }
    if (event.type === 'click' && now < this.clicksFrom) return;
    if (event.type !== 'wheel' && this.message?.until !== undefined && now >= this.message.until) this.message = null;
    if (act) act();
    else if (event.type === 'key') this.pressKey(event.name);
    else if (event.type === 'paste') this.paste(event.text);
    else if (event.type === 'wheel') this.wheel(event.x, event.y, event.dir);
    else this.click(event.x, event.y);
    this.draw(now, own);
  }

  /** Draws the screen: for news, or with `own` in answer to what the person did and nothing else. */
  draw(now: number, own = false): void {
    this.pending = false;
    this.frame++;
    const before = this.live;
    // What has the focus is known only after a draw, so a draw that moves it is done again.
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      this.clear();
      this.show(this);
      const top = this.layers[this.layers.length - 1];
      const old = this.focusOf.get(top);
      const next = this.nextFocus(old, pass === 0 && !before.has(top));
      const settled = next === old && top === this.active;
      this.wanted = null;
      this.live = new Set(this.layers);
      this.focusOf.set(top, next);
      this.active = top;
      if (settled) break;
    }
    const shape = this.layers.join('\n');
    if (shape !== this.shape) this.clicksFrom = now + CLICK_HOLD_MS;
    this.shape = shape;
    this.placeNotice(now);
    this.noteSpots(now, own);
  }

  private placeNotice(now: number): void {
    if (!this.message) return;
    this.message.until ??= now + this.message.keep;
    if (this.noticeShown) return;
    const y = this.rows - 2;
    for (const c of this.order) if (y >= c.y && y < c.y + c.h) this.problem(`the notice covers the control "${c.id}"`);
    this.area({ x: 0, y, w: this.columns, h: 1 });
    this.holdNotice(this.columns);
    this.canvas.fill(0, y, this.columns, 1);
    this.canvas.text(0, y, this.message.text, this.message.style);
  }

  /** Takes down what a click on each cell goes to. Where that changed, news holds the cell back and the person's own frame frees it. */
  private noteSpots(now: number, own: boolean): void {
    const before = this.spots;
    this.spots = Array.from({ length: this.rows }, () => new Array<Spot | undefined>(this.columns).fill(undefined));
    for (const area of this.areas) {
      const name = area.id ?? area.owner ?? `area at ${area.x} ${area.y}`;
      for (let y = Math.max(0, area.y); y < Math.min(this.rows, area.y + area.h); y++) {
        const owner = area.onClick || area.id !== undefined ? `${this.active}\n${name}\n${area.part?.(y - area.y) ?? ''}` : undefined;
        this.spots[y].fill({ area, owner }, Math.max(0, area.x), Math.max(0, area.x + area.w));
      }
    }
    if (this.frame === 1) return;
    this.spots.forEach((row, y) => row.forEach((spot, x) => {
      const old = before[y]?.[x]?.owner;
      if (old === spot?.owner) return;
      if (own) this.moves.delete(`${x} ${y}`);
      else this.moves.set(`${x} ${y}`, { before: old, at: now });
    }));
  }

  private clear(): void {
    this.canvas = this.surface = new ScreenCanvas(this.columns, this.rows, this.options);
    this.areas = [];
    this.keys = new Map();
    this.order = [];
    this.answerKey = null;
    this.found = [];
    this.layers = ['screen'];
    this.noticeShown = false;
    this.held = { ids: new Set(), message: null, whole: false };
  }

  private onTop(): boolean {
    return this.layers[this.layers.length - 1] === this.active;
  }

  private nextFocus(old: string | undefined, opened: boolean): string | undefined {
    const drawn = (id: string | null | undefined) => this.order.some((c) => c.id === id);
    if (this.wanted !== null && drawn(this.wanted)) return this.wanted;
    if (drawn(old) && !opened) return old;
    const highest = Math.max(0, ...this.order.map((c) => c.autofocus ?? 0));
    if (highest > 0) return this.order.find((c) => c.autofocus === highest)?.id;
    // A screen that comes back has the focus it had; a form or a question starts anew.
    return drawn(old) && this.layers.length === 1 ? old : this.order[0]?.id;
  }

  private inFocus(): Control | undefined {
    return this.order.find((c) => c.id === this.focused);
  }

  private followKey(event: UiEvent, now: number): void {
    if (event.type !== 'key') { this.repeated = false; return; }
    this.repeated = this.repeats(event.name, now);
    this.lastKey = { id: keyId(event.name), at: now, repeat: this.repeated };
  }

  private repeats(name: string, now: number): boolean {
    const last = this.lastKey;
    return last !== null && last.id === keyId(name) && now - last.at < (last.repeat ? KEY_REPEAT_MS : KEY_START_MS);
  }

  private pressKey(name: string): void {
    const control = this.inFocus();
    if (control?.onKey?.(name)) return;
    const press = this.keys.get(keyId(name));
    if (press) press();
    else if (name === 'tab') this.move(1);
    else if (name === 'shift-tab') this.move(-1);
    else if (this.answerKey?.(name) || control?.onPaste) return;
    else if (NEXT_KEYS.includes(name)) this.move(1);
    else if (BACK_KEYS.includes(name)) this.move(-1);
  }

  private paste(text: string): void {
    const field = this.inFocus();
    if (field?.onPaste) field.onPaste(text);
    else this.notice('Nothing here takes pasted text. Go to a field first, then paste.', 'warn');
  }

  private wheel(x: number, y: number, dir: WheelDir): void {
    const area = [...this.areas].reverse().find((a) => a.onWheel && within(a, x, y)) ?? this.inFocus();
    area?.onWheel?.(dir);
  }

  private click(x: number, y: number): void {
    const area = this.spots[y]?.[x]?.area;
    if (!area) return;
    if (area.id !== undefined) this.focusOf.set(this.active, area.id);
    area.onClick?.(x - area.x, y - area.y);
  }
}
