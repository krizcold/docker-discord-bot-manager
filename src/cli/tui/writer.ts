import { EventEmitter } from 'events';

/** The part of the terminal's output stream that Ink 6.8.0 uses, with the option debug or without it. */
export type TerminalOutput = Pick<NodeJS.WriteStream,
  'isTTY' | 'columns' | 'rows' | 'destroyed' | 'writable' | 'writableEnded' | 'writableLength' | 'write' | 'on' | 'off'>;

export interface WriterClock {
  now(): number;
  /** Runs `run` once after `ms` and returns the function that cancels it. */
  after(ms: number, run: () => void): () => void;
}

/** The least time between two writes of rows. */
export const FRAME_MS = 33;

const HIDE_CURSOR = '\x1b[?25l';
const WRAP_OFF = '\x1b[?7l';
const WRAP_ON = '\x1b[?7h';
const HOME = '\x1b[H';
const PLAIN = '\x1b[m';
const CLEAR_ROW = '\x1b[K';
const CLEAR_BELOW = '\x1b[J';

const CODES_ONLY = /^(?:\x1b\[[?<>=][\d;]*[A-Za-z])+$/;

const systemClock: WriterClock = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/**
 * Stands in for the terminal's output as Ink's `stdout`, together with Ink's option debug. Each text Ink writes is a
 * whole frame; its first row is the terminal's first row, and only the rows that changed are written. Mode codes, such
 * as the one that shows the cursor when Ink unmounts, go to the terminal as they come.
 */
export class FrameWriter extends EventEmitter {
  /** The size the terminal itself gave, until its next resize. */
  private size: { columns: number; rows: number } | undefined;
  private frame: string[] | undefined;
  private shown: string[] = [];
  private anew = true;
  private held = false;
  private away = false;
  private ended = false;
  private writtenAt = -Infinity;
  private cancel: (() => void) | undefined;
  private told: (() => void) | undefined;

  constructor(private readonly target: TerminalOutput, private readonly clock: WriterClock = systemClock) {
    super();
    target.on('resize', this.resized);
  }

  get isTTY(): boolean {
    return this.target.isTTY;
  }

  get columns(): number {
    return this.size?.columns ?? this.target.columns;
  }

  get rows(): number {
    return this.size?.rows ?? this.target.rows;
  }

  get destroyed(): boolean {
    return this.target.destroyed;
  }

  get writable(): boolean {
    return this.target.writable;
  }

  get writableEnded(): boolean {
    return this.target.writableEnded;
  }

  get writableLength(): number {
    return this.target.writableLength;
  }

  /** Takes a frame. Ink's last call, an empty text with `done`, is no frame: it asks when all that was written is out. */
  write(text: string, done?: () => void): boolean {
    if (done && text === '') return this.target.write('', () => done());
    if (this.ended) return true;
    if (CODES_ONLY.test(text)) return this.target.write(text);
    this.frame = text.split('\n');
    this.told = undefined;
    this.plan();
    return true;
  }

  /** Draws for the size the terminal itself gave, when it is not the one this process was given. */
  setSize(columns: number, rows: number): void {
    if (columns === this.columns && rows === this.rows) return;
    this.size = { columns, rows };
    this.redraw();
  }

  /** Writes the frame that still waits, if one does. */
  flush(): void {
    if (!this.cancel) return;
    this.cancel();
    this.draw();
  }

  /** Calls `run` once the terminal has the frame that was given last, and never when another frame takes its place before. */
  whenShown(run: () => void): void {
    if (this.cancel || this.held || this.away || this.ended) this.told = run;
    else run();
  }

  /** true stops the drawing, so that a person can select text; false draws what changed meanwhile. */
  setHold(on: boolean): void {
    this.held = on;
    this.plan();
  }

  /** true before the terminal is given to another program; false when it is back, and everything is drawn anew. */
  setAway(on: boolean): void {
    this.away = on;
    if (!on) this.anew = true;
    this.plan();
  }

  /** Nothing is written after this, a frame that still waits included. The cursor stays hidden: the caller shows it. */
  end(): void {
    this.ended = true;
    this.plan();
    this.target.off('resize', this.resized);
  }

  private readonly resized = (): void => {
    this.size = undefined;
    this.redraw();
  };

  private redraw(): void {
    this.anew = true;
    this.emit('resize');
    this.plan();
  }

  private plan(): void {
    if (this.held || this.away || this.ended) {
      this.cancel?.();
      this.cancel = undefined;
      return;
    }
    if (this.cancel || !this.frame) return;
    // Never at once: on a resize Ink writes an empty text just before the new frame, which would blank the screen.
    this.cancel = this.clock.after(Math.max(0, this.writtenAt + FRAME_MS - this.clock.now()), this.draw);
  }

  private readonly draw = (): void => {
    this.cancel = undefined;
    const next = (this.frame ?? []).slice(0, this.rows || undefined);
    const before = this.anew ? [] : this.shown;
    let out = this.anew ? PLAIN + HOME + CLEAR_BELOW : '';
    for (let i = 0; i < Math.max(next.length, before.length); i++) {
      const row = next[i] ?? '';
      // The row is cleared before its text: after a text as wide as the window, clearing would take its last character.
      if (row !== (before[i] ?? '')) out += `\x1b[${i + 1};1H${PLAIN}${CLEAR_ROW}${row}`;
    }
    this.shown = next;
    this.anew = false;
    const { told } = this;
    this.told = undefined;
    if (out) {
      this.writtenAt = this.clock.now();
      this.target.write(HIDE_CURSOR + WRAP_OFF + out + PLAIN + WRAP_ON + HOME);
      this.emit('drawn');
    }
    told?.();
  };
}
