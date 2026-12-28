import { EventEmitter } from 'events';

export const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
export const MOUSE_OFF = '\x1b[?1000l\x1b[?1006l';
/** To the far corner, the question where the cursor is, and back to the first row, where the frame writer leaves it. */
export const ASK_SIZE = '\x1b[9999;9999H\x1b[6n\x1b[H';

export type MouseAction = 'left' | 'middle' | 'right' | 'wheelup' | 'wheeldown';

/** A button press or one wheel step; column and row count from 1 at the terminal's top left. */
export interface MouseReport {
  action: MouseAction;
  column: number;
  row: number;
}

/** The terminal's answer to askSize(): the place of its last cell. */
export interface TerminalSize {
  columns: number;
  rows: number;
}

/** The part of the terminal's input stream that Ink 6.8.0 uses. */
export type TerminalInput = Pick<NodeJS.ReadStream, 'isTTY' | 'setRawMode' | 'setEncoding' | 'ref' | 'unref' | 'read' | 'on' | 'off'>;

const ESC = '\x1b';
const ACTIONS: Record<number, MouseAction | undefined> = { 0: 'left', 1: 'middle', 2: 'right', 64: 'wheelup', 65: 'wheeldown' };
const MODIFIERS = 4 | 8 | 16;

const REPORT = /\x1b\[(?:<(\d+);(\d+);(\d+)([Mm])|(\d+);(\d+)R)/g;
const REPORT_FIRST = /^\x1b+\[<\d+;\d+;\d+[Mm]/;
const ANSWER_FIRST = /^\x1b+\[\d+;\d+R/;
const ANSWER_ONLY = /^\x1b+\[\d[\d;]*$/;
const ANSWER_LAST = /\x1b+\[\d[\d;]*$/;
const LATE_ANSWER = /^\[\d+;\d+R/;
/** F3 with Shift, Alt or Ctrl is ESC [ 1 ; n R with n up to this, which no window of one row is narrow enough to answer. */
const F3_MODIFIERS = 16;
const PART_LAST = /\x1b+(\[(<[\d;]*)?)?$/;
const PART_ONLY = /^\x1b+(\[(<[\d;]*)?)?$/;

/** How long an ESC, which can be the Esc key or the first byte of a report, waits for the rest. */
export const HOLD_MS = 100;
/** How long after a lone ESC was let through the rest of a report is still taken as one. */
export const LATE_MS = 1000;
/** How long input is dropped between the mouse going off and the end of raw mode. */
export const QUIET_MS = 150;
/** How long the terminal has to answer askSize(): an ESC waits as long then, and a click is not taken yet. */
export const ANSWER_MS = 500;
const GAP = Symbol('gap');

/** A read of the terminal with the mouse reports cut out, before Ink gets it in pieces. */
interface WholeRead {
  whole: string;
}

// signal-exit, through which Ink hears of a signal, sets this mark just before it calls Ink and then kills the process.
function processEnds(): boolean {
  const { __signal_exit_emitter__: exit } = process as unknown as { __signal_exit_emitter__?: { emitted?: { exit?: boolean } } };
  return exit?.emitted?.exit === true;
}

/**
 * Stands in for the terminal's input as Ink's `stdin`. Mouse reports are taken out and emitted as 'mouse' in their
 * place between the keys; everything else reaches Ink in the pieces it arrived in. Just before Ink gets the first piece
 * of a read, the whole read is emitted as 'read'. The mouse is off until setMouse(true) and is only ever on while the
 * input is raw. The answer to askSize() is emitted as 'size' and is no key.
 */
export class MouseReader extends EventEmitter {
  private queue: Array<string | MouseReport | TerminalSize | WholeRead | typeof GAP> = [];
  private held: string[] = [];
  private before = '';
  private apart = false;
  private waiting = false;
  private timer: NodeJS.Timeout | undefined;
  private escAt = -Infinity;
  private mouse = false;
  private raw = false;
  /** The questions for the size that have no answer yet. */
  private asked = 0;
  private askedAt = -Infinity;
  private leaving: NodeJS.Timeout | undefined;

  constructor(private readonly source: TerminalInput, private readonly write: (sequence: string) => void) {
    super();
    this.on('newListener', (name) => {
      if (name === 'readable' && this.listenerCount('readable') === 0) source.on('readable', this.wake);
    });
    this.on('removeListener', (name) => {
      if (name === 'readable' && this.listenerCount('readable') === 0) source.off('readable', this.wake);
    });
  }

  get isTTY(): boolean {
    return this.source.isTTY;
  }

  /** Turns the mouse on or off and leaves raw mode as it is. Set before raw mode begins, it takes effect with it. */
  setMouse(on: boolean): void {
    if (on === this.mouse) return;
    this.mouse = on;
    if (this.raw) this.write(on ? MOUSE_ON : MOUSE_OFF);
  }

  /** Asks the terminal itself for its size, since the size a program is given at its start can be wrong. */
  askSize(): void {
    if (!this.raw) return;
    this.asked++;
    this.askedAt = performance.now();
    this.write(ASK_SIZE);
  }

  /** false turns the mouse off at once and ends raw mode after the quiet time; settled() tells when. */
  setRawMode(on: boolean): this {
    if (on) {
      this.raw = true;
      this.stay();
      this.source.setRawMode(true);
      if (this.mouse) this.write(MOUSE_ON);
      return this;
    }
    this.raw = false;
    this.write(MOUSE_OFF);
    if (processEnds()) this.end();
    else if (!this.leaving) {
      const leaving = setTimeout(this.end, QUIET_MS);
      this.leaving = leaving;
      // Ink ends raw mode and begins it again in one tick when one screen's input hook replaces another's; no key is lost then.
      process.nextTick(() => {
        if (this.leaving !== leaving) return;
        this.source.on('readable', this.drop);
        this.drop();
      });
    }
    return this;
  }

  /** Resolves when the quiet time is over: raw mode has ended, or began again meanwhile. At once when none runs. */
  settled(): Promise<void> {
    return this.leaving ? new Promise((resolve) => this.once('settled', () => resolve())) : Promise.resolve();
  }

  setEncoding(encoding: BufferEncoding): this {
    this.source.setEncoding(encoding);
    return this;
  }

  ref(): this {
    this.source.ref();
    return this;
  }

  unref(): this {
    this.source.unref();
    return this;
  }

  read(): string | null {
    while (this.raw && !this.waiting) {
      const item = this.queue.shift();
      if (item === undefined) {
        const chunk = this.source.read() as string | null;
        if (chunk === null) return null;
        this.take(chunk);
      } else if (item === GAP) {
        this.waiting = true;
        // Ink makes a lone ESC the Esc key in a setImmediate it sets after this read; what follows must come after that.
        setImmediate(() => setImmediate(() => {
          this.waiting = false;
          this.wake();
        }));
      } else if (typeof item === 'string') return item;
      else if ('whole' in item) this.emit('read', item.whole);
      else if ('rows' in item) this.emit('size', item);
      else if (this.mouse) this.emit('mouse', item);
    }
    return null;
  }

  private readonly wake = (): void => {
    if (!this.waiting) this.emit('readable');
  };

  private readonly drop = (): void => {
    clearTimeout(this.timer);
    this.queue = [];
    this.held = [];
    this.escAt = -Infinity;
    this.asked = 0;
    while (this.source.read() !== null);
  };

  private readonly end = (): void => {
    this.drop();
    this.source.setRawMode(false);
    this.stay();
  };

  private stay(): void {
    if (!this.leaving) return;
    clearTimeout(this.leaving);
    this.leaving = undefined;
    this.source.off('readable', this.drop);
    this.emit('settled');
  }

  private take(chunk: string): void {
    const late = performance.now() - this.escAt < LATE_MS;
    this.escAt = -Infinity;
    // A report has one ESC, so what is held before a new one is keys and does not wait any longer.
    if (this.held.length && this.apart && chunk.startsWith(ESC)) {
      clearTimeout(this.timer);
      this.giveHeld();
    }
    if (this.held.length) {
      clearTimeout(this.timer);
      const next = this.apart ? chunk : this.held.pop() + chunk;
      const joined = this.before + this.held.join('') + next;
      if (this.partOnly(joined)) {
        this.hold(next);
        return;
      }
      if (this.reportFirst(joined)) {
        this.held = [];
        this.scan(joined);
        return;
      }
      // The Esc key and a character typed soon after it are two reads; a sequence that was cut goes on with one of these.
      if (/^[[O]/.test(next) || !/^\x1b+$/.test(this.held.join(''))) this.scan(next, this.held.splice(0));
      else {
        this.giveHeld();
        this.scan(next);
      }
      return;
    }
    this.before = late && (chunk.startsWith('[<') || (this.asked > 0 && LATE_ANSWER.test(chunk))) ? ESC : '';
    const joined = this.before + chunk;
    if (this.before && this.partOnly(joined)) this.hold(chunk);
    else this.scan(this.reportFirst(joined) ? joined : chunk);
  }

  private partOnly(text: string): boolean {
    return PART_ONLY.test(text) || (this.asked > 0 && ANSWER_ONLY.test(text));
  }

  private reportFirst(text: string): boolean {
    return REPORT_FIRST.test(text) || (this.asked > 0 && ANSWER_FIRST.test(text));
  }

  /** Queues what a text holds; `before` are the pieces of the same read that were held for it. */
  private scan(text: string, before: string[] = []): void {
    this.before = '';
    const read: WholeRead = { whole: '' };
    const give = (piece: string) => {
      if (piece && !read.whole) this.queue.push(read);
      read.whole += piece;
      this.give(piece);
    };
    before.forEach(give);
    let at = 0;
    for (const m of text.matchAll(REPORT)) {
      if (m[6] !== undefined && !this.answers(Number(m[5]), Number(m[6]))) continue;
      give(text.slice(at, m.index));
      const action = m[4] === 'M' ? ACTIONS[Number(m[1]) & ~MODIFIERS] : undefined;
      if (action) this.queue.push({ action, column: Number(m[2]), row: Number(m[3]) });
      if (m[6] !== undefined) this.queue.push({ columns: Number(m[6]), rows: Number(m[5]) });
      at = (m.index ?? 0) + m[0].length;
    }
    const rest = text.slice(at);
    const part = PART_LAST.exec(rest)?.[0] ?? (this.asked > 0 ? ANSWER_LAST.exec(rest)?.[0] : undefined) ?? '';
    give(rest.slice(0, rest.length - part.length));
    if (part) this.hold(part);
  }

  /** Whether a cursor position answers askSize(); each question has one answer. */
  private answers(rows: number, columns: number): boolean {
    if (!this.asked || (rows === 1 && columns <= F3_MODIFIERS)) return false;
    this.asked--;
    return true;
  }

  private giveHeld(): void {
    const parts = this.held.splice(0);
    this.queue.push({ whole: parts.join('') });
    for (const part of parts) this.give(part);
  }

  private give(text: string): void {
    if (!text) return;
    this.queue.push(text);
    if (PART_LAST.test(text)) this.queue.push(GAP);
  }

  private hold(part: string): void {
    this.held.push(part);
    this.apart = false;
    setImmediate(() => {
      this.apart = true;
    });
    // No key begins with ESC [ <, and none is as far as ESC [ 5 without its end, so only a shorter start is given back as keys.
    if (/[<\d]/.test(this.held.join(''))) return;
    this.timer = setTimeout(() => {
      if (part.endsWith(ESC)) this.escAt = performance.now();
      this.giveHeld();
      this.wake();
    }, this.asked > 0 ? Math.max(HOLD_MS, this.askedAt + ANSWER_MS - performance.now()) : HOLD_MS);
  }
}
