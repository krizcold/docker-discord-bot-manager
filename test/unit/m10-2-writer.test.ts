import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createElement, useEffect, useState } from 'react';
import * as ink from 'ink';
import { FRAME_MS, FrameWriter } from '../../src/cli/tui/writer';

const RED = '\x1b[31m';
const RED_OFF = '\x1b[39m';
const SHOW_CURSOR = '\x1b[?25h';
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** One cell is its character with the colour codes in force before it. */
const cellsOf = (row: string): string[] => {
  const cells: string[] = [];
  let style = '';
  for (const [part] of row.matchAll(/\x1b\[[\d;]*m|[^\x1b]/g)) {
    if (part === RED_OFF) style = '';
    else if (part.length > 1) style = part;
    else cells.push(style + part);
  }
  return cells;
};

/** The window that a frame must give. */
function picture(frame: string, columns: number, rows: number): string[][] {
  const lines = frame.split('\n').map(cellsOf);
  return Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (__, c) => lines[r]?.[c] ?? ' '));
}

/** A terminal that plays the bytes back. It throws on a code it does not know. */
class Terminal extends EventEmitter {
  isTTY = true;
  destroyed = false;
  writable = true;
  writableEnded = false;
  writableLength = 0;
  writes: string[] = [];
  scrolled = 0;
  row = 0;
  column = 0;
  cursor = true;
  cells: string[][];
  private pending = false;
  private wrap = true;
  private style = '';

  constructor(public columns = 40, public rows = 8) {
    super();
    this.cells = [];
    this.junk();
  }

  /** What another program, or a window that lays its text out anew, can leave behind. */
  junk(): void {
    this.cells = Array.from({ length: this.rows }, () => Array(this.columns).fill('~'));
    this.row = this.rows - 1;
    this.column = 3;
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.junk();
    this.emit('resize');
  }

  write(text: string, done?: () => void): boolean {
    if (text) this.writes.push(text);
    for (const m of text.matchAll(/\x1b\[([?]?)([\d;]*)([A-Za-z])|[^\x1b]|\x1b/g)) this.play(m[0], m[1] + (m[3] ?? ''), m[2] ?? '');
    if (done) setImmediate(done);
    return true;
  }

  private play(part: string, code: string, numbers: string): void {
    if (part === '\n') return this.lineFeed();
    if (part === '\x1b') throw new Error('a code this terminal does not know');
    if (part.length === 1) return this.print(part);
    const [first, second] = numbers.split(';').map(Number);
    if (code === 'H') {
      this.row = Math.min(first || 1, this.rows) - 1;
      this.column = Math.min(second || 1, this.columns) - 1;
      this.pending = false;
    } else if (code === 'K' && !numbers) this.clear(this.row, this.column);
    else if (code === 'J' && !numbers) {
      this.clear(this.row, this.column);
      for (let r = this.row + 1; r < this.rows; r++) this.clear(r, 0);
    } else if (code === 'm') this.style = numbers === '' || part === RED_OFF ? '' : part;
    else if (part === SHOW_CURSOR || part === '\x1b[?25l') this.cursor = code === '?h';
    else if (part === '\x1b[?7h' || part === '\x1b[?7l') this.wrap = code === '?h';
    else throw new Error(`a code this terminal does not know: ${JSON.stringify(part)}`);
  }

  private clear(row: number, from: number): void {
    this.cells[row].fill(this.style + ' ', from);
  }

  private lineFeed(): void {
    this.pending = false;
    if (this.row < this.rows - 1) this.row++;
    else {
      this.scrolled++;
      this.cells.push(Array(this.columns).fill(' '));
      this.cells.shift();
    }
  }

  private print(character: string): void {
    if (this.pending && this.wrap) {
      this.lineFeed();
      this.column = 0;
    }
    this.cells[this.row][this.column] = this.style + character;
    this.pending = this.column === this.columns - 1;
    if (!this.pending) this.column++;
  }
}

class Clock {
  time = 1000;
  private timers: Array<{ at: number; run: () => void }> = [];

  now = (): number => this.time;

  after = (ms: number, run: () => void): (() => void) => {
    const timer = { at: this.time + ms, run };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t !== timer);
    };
  };

  get waiting(): number {
    return this.timers.length;
  }

  pass(ms: number): void {
    const until = this.time + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.time = Math.max(this.time, next.at);
      next.run();
    }
    this.time = until;
  }
}

function setup(columns?: number, rows?: number) {
  const terminal = new Terminal(columns, rows);
  const clock = new Clock();
  const writer = new FrameWriter(terminal as never, clock);
  /** Hands a frame over and lets its time pass. */
  const show = (...lines: string[]) => {
    writer.write(lines.join('\n'));
    clock.pass(FRAME_MS);
  };
  const expectPicture = (...lines: string[]) => {
    expect(terminal.cells).toEqual(picture(lines.join('\n'), terminal.columns, terminal.rows));
    expect(terminal.scrolled).toBe(0);
    expect([terminal.row, terminal.column, terminal.cursor], 'the cursor is hidden at the top left').toEqual([0, 0, false]);
  };
  return { terminal, clock, writer, show, expectPicture };
}

const rowsAddressed = (written: string): number[] => [...written.matchAll(/\x1b\[(\d+);1H/g)].map((m) => Number(m[1]));

describe('m10-2 what stands on the terminal', () => {
  it('is the last frame after each of a list of frames, colours included, also when a row goes back to an earlier text', () => {
    const { show, expectPicture } = setup();
    const frames = [
      ['Bots', 'one', 'two'],
      ['Bots', 'one is online', 'two'],
      ['Bots', 'one', 'two'],
      ['Bots', `${RED}one${RED_OFF}`, 'two', '', 'five'],
      ['Bots', 'one', 'two', '', 'five'],
      ['', 'only this'],
      [''],
      ['Bots', 'one', 'two'],
    ];
    for (const frame of frames) {
      show(...frame);
      expectPicture(...frame);
    }
  });

  it('one changed row writes that row and addresses no other', () => {
    const { terminal, show } = setup();
    show('Bots', 'one', 'two');
    terminal.writes = [];
    show('Bots', 'one is online', 'two');
    expect(terminal.writes).toHaveLength(1);
    expect(rowsAddressed(terminal.writes[0])).toEqual([2]);
    expect(terminal.writes[0]).toContain('one is online');
    expect(terminal.writes[0]).not.toMatch(/Bots|two/);
  });

  it('a changed colour alone writes the row', () => {
    const { terminal, show } = setup();
    show('Bots', 'one');
    terminal.writes = [];
    show('Bots', `${RED}one${RED_OFF}`);
    expect(terminal.writes.map(rowsAddressed)).toEqual([[2]]);
  });

  it('an unchanged frame writes nothing', () => {
    const { terminal, show } = setup();
    show('Bots', 'one');
    terminal.writes = [];
    show('Bots', 'one');
    expect(terminal.writes).toEqual([]);
  });

  it('a row that got shorter leaves no rest, and a frame with fewer rows leaves none of the old ones', () => {
    const { show, expectPicture } = setup();
    show('Bots', 'a long line of text', 'three', 'four');
    show('Bots', 'a', 'three', 'four');
    expectPicture('Bots', 'a', 'three', 'four');
    show('Bots', 'a');
    expectPicture('Bots', 'a');
  });

  it('a frame as large as the window does not scroll it and keeps the last character of each row', () => {
    const { terminal, show, expectPicture } = setup(10, 4);
    for (const letter of ['a', 'b']) {
      const full = Array(4).fill(letter.repeat(10));
      show(...full);
      expectPicture(...full);
    }
    expect(terminal.writes.join('')).not.toContain('\n');
  });

  it('a frame larger than the window is cut: no row wraps, and the last row is the one that belongs there', () => {
    const { terminal, show } = setup(10, 4);
    show('first', 'x'.repeat(14), 'third', 'y'.repeat(14), 'fifth');
    expect(terminal.scrolled).toBe(0);
    expect(terminal.cells.map((r) => r.join('').trimEnd())).toEqual(['first', 'x'.repeat(10), 'third', 'y'.repeat(10)]);
  });
});

describe('m10-2 drawing anew', () => {
  for (const [name, columns, rows] of [['larger', 60, 12], ['smaller', 20, 4]] as const) {
    it(`after a resize to a ${name} size the whole window is right, with the same frame and with the next`, () => {
      const { terminal, clock, show, expectPicture } = setup();
      show('Bots', 'one', 'two');
      terminal.resize(columns, rows);
      clock.pass(FRAME_MS);
      expectPicture('Bots', 'one', 'two');
      show('Bots', 'one', 'two', 'three');
      expectPicture('Bots', 'one', 'two', 'three');
    });
  }

  it('hands the resize on with the new size, and stops listening at the end', () => {
    const { terminal, writer } = setup();
    const sizes: number[][] = [];
    writer.on('resize', () => sizes.push([writer.columns, writer.rows]));
    terminal.resize(60, 12);
    expect(sizes).toEqual([[60, 12]]);
    writer.end();
    expect(terminal.listenerCount('resize')).toBe(0);
  });

  it('while another program has the terminal nothing is written, and afterwards everything is drawn anew', () => {
    const { terminal, clock, writer, show, expectPicture } = setup();
    show('Bots', 'one', 'two');
    writer.write('Bots\none, the frame that still waits\ntwo');
    writer.setAway(true);
    terminal.writes = [];
    clock.pass(1000);
    show('Bots', 'one', 'two');
    terminal.junk();
    expect(terminal.writes).toEqual([]);
    writer.setAway(false);
    clock.pass(FRAME_MS);
    expectPicture('Bots', 'one', 'two');
  });
});

describe('m10-2 when it writes', () => {
  it('frames faster than 33 ms give one write, with the newest', () => {
    expect(FRAME_MS).toBe(33);
    const { terminal, clock, writer, show, expectPicture } = setup();
    show('0');
    clock.pass(100);
    writer.write('1');
    clock.pass(0);
    expectPicture('1');
    terminal.writes = [];
    for (let i = 2; i <= 9; i++) {
      writer.write(String(i));
      clock.pass(4);
    }
    expect(terminal.writes).toEqual([]);
    clock.pass(1);
    expect(terminal.writes).toHaveLength(1);
    expectPicture('9');
    clock.pass(100);
    expect(terminal.writes).toHaveLength(1);
  });

  it('an empty text just before a frame, as Ink writes it when the window gets narrower, does not blank the screen', () => {
    const { terminal, clock, writer, show, expectPicture } = setup();
    show('Bots', 'one');
    clock.pass(100);
    terminal.writes = [];
    writer.write('');
    writer.write('Bots\ntwo');
    clock.pass(FRAME_MS);
    expect(terminal.writes.map(rowsAddressed)).toEqual([[2]]);
    expectPicture('Bots', 'two');
  });

  it('nothing is written while held, and at the release only what changed since', () => {
    const { terminal, clock, writer, show, expectPicture } = setup();
    show('Bots', 'one', 'two');
    writer.write('Bots\na frame that waits\ntwo');
    writer.setHold(true);
    terminal.writes = [];
    clock.pass(1000);
    show('Bots', 'one', 'other');
    show('Bots', 'one', 'two', 'new');
    expect(terminal.writes).toEqual([]);
    writer.setHold(false);
    clock.pass(FRAME_MS);
    expect(terminal.writes.map(rowsAddressed)).toEqual([[4]]);
    expectPicture('Bots', 'one', 'two', 'new');
  });

  it('a resize while held writes nothing either, and the release draws everything anew', () => {
    const { terminal, clock, writer, show, expectPicture } = setup();
    show('Bots', 'one');
    writer.setHold(true);
    terminal.writes = [];
    terminal.resize(20, 4);
    clock.pass(1000);
    expect(terminal.writes).toEqual([]);
    writer.setHold(false);
    clock.pass(FRAME_MS);
    expectPicture('Bots', 'one');
  });

  it('nothing is written after the end: no waiting frame, no new one, no code, no release and no resize', () => {
    const { terminal, clock, writer, show } = setup();
    show('Bots');
    writer.write('Bots\na frame that waits');
    terminal.writes = [];
    writer.end();
    expect(clock.waiting).toBe(0);
    show('Bots', 'one');
    writer.write(SHOW_CURSOR);
    writer.setHold(false);
    writer.setAway(false);
    terminal.resize(20, 4);
    clock.pass(1000);
    expect(terminal.writes).toEqual([]);
  });

  it('a mode code goes through as it comes and is no frame; the next rows hide the cursor again', () => {
    const { terminal, clock, writer, show, expectPicture } = setup();
    show('Bots');
    terminal.writes = [];
    writer.write(SHOW_CURSOR);
    clock.pass(FRAME_MS);
    expect(terminal.writes).toEqual([SHOW_CURSOR]);
    expect(terminal.cursor).toBe(true);
    show('Bots', 'one');
    expectPicture('Bots', 'one');
  });
});

describe('m10-10a the size and the waiting frame', () => {
  it('draws for a size that is set, tells of it as of a resize, and goes back to the terminal\'s own at its next resize', () => {
    const terminal = new Terminal(40, 8);
    const given: Record<string | symbol, unknown> = { columns: 20, rows: 4 };
    const target = new Proxy(terminal, { get: (t, name) => given[name] ?? (typeof Reflect.get(t, name) === 'function' ? Reflect.get(t, name).bind(t) : Reflect.get(t, name)) });
    const clock = new Clock();
    const writer = new FrameWriter(target as never, clock);
    const sizes: number[][] = [];
    writer.on('resize', () => sizes.push([writer.columns, writer.rows]));
    const rows = ['1', '2', '3', '4', '5', '6', '7', '8'];
    writer.write(rows.join('\n'));
    clock.pass(FRAME_MS);
    expect(terminal.cells.map((row) => row[0]).join('')).toBe('1234    ');
    writer.setSize(40, 8);
    writer.setSize(40, 8);
    expect(sizes).toEqual([[40, 8]]);
    clock.pass(FRAME_MS);
    expect(terminal.cells).toEqual(picture(rows.join('\n'), 40, 8));
    Object.assign(given, { columns: 30, rows: 6 });
    terminal.emit('resize');
    expect(sizes).toEqual([[40, 8], [30, 6]]);
  });

  it('says once that the terminal has a frame, and never of one that was held, replaced or not written', () => {
    const { clock, writer, show } = setup();
    const told: string[] = [];
    const give = (name: string) => {
      writer.write(name);
      writer.whenShown(() => told.push(name));
    };
    show('one');
    writer.whenShown(() => told.push('one'));
    expect(told).toEqual(['one']);
    give('two');
    expect(told).toEqual(['one']);
    clock.pass(FRAME_MS);
    clock.pass(FRAME_MS);
    expect(told).toEqual(['one', 'two']);
    give('replaced');
    writer.write('another screen');
    clock.pass(FRAME_MS);
    writer.setHold(true);
    give('three');
    clock.pass(FRAME_MS);
    writer.flush();
    expect(told).toEqual(['one', 'two']);
    writer.setHold(false);
    clock.pass(FRAME_MS);
    expect(told).toEqual(['one', 'two', 'three']);
    give('three');
    clock.pass(FRAME_MS);
    expect(told).toEqual(['one', 'two', 'three', 'three']);
    writer.setAway(true);
    give('away');
    clock.pass(FRAME_MS);
    writer.end();
    writer.setAway(false);
    clock.pass(FRAME_MS);
    expect(told).toHaveLength(4);
  });

  it('writes a waiting frame at once when it is asked to, and says when a frame was written', () => {
    const { terminal, writer, show, expectPicture } = setup();
    let drawn = 0;
    writer.on('drawn', () => drawn++);
    show('Bots', 'one');
    expect(drawn).toBe(1);
    writer.write('Bots\ntwo');
    writer.flush();
    expect(drawn).toBe(2);
    expectPicture('Bots', 'two');
    const writes = terminal.writes.length;
    writer.flush();
    expect(terminal.writes).toHaveLength(writes);
  });
});

describe('m10-2 with the real Ink', () => {
  it('a screen ends on the picture of its last frame, also after a change and two resizes, and unmounts', async () => {
    const { terminal, clock, writer } = setup(40, 8);
    const frames: string[] = [];
    const write = writer.write.bind(writer);
    vi.spyOn(writer, 'write').mockImplementation((text, done) => {
      if (text && !done && text !== SHOW_CURSOR) frames.push(text);
      return write(text, done);
    });
    let setNote: (text: string) => void = () => {};
    const Screen = () => {
      const { stdout } = ink.useStdout();
      const [size, setSize] = useState([stdout.columns, stdout.rows]);
      const [note, set] = useState('a first note');
      setNote = set;
      useEffect(() => {
        const read = () => setSize([stdout.columns, stdout.rows]);
        stdout.on('resize', read);
        return () => void stdout.off('resize', read);
      }, [stdout]);
      return createElement(ink.Box, { flexDirection: 'column', width: size[0], height: size[1], borderStyle: 'classic' },
        createElement(ink.Text, null, `${RED}Bots${RED_OFF} in ${size.join(' by ')}`),
        createElement(ink.Text, null, note));
    };
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const app = ink.render(createElement(Screen), { stdin: stdin as never, stdout: writer as never, debug: true, exitOnCtrlC: false, patchConsole: false });
    const settle = async (text: string) => {
      await tick();
      clock.pass(FRAME_MS);
      expect(frames.at(-1)).toContain(text);
      expect(terminal.cells).toEqual(picture(frames.at(-1)!, terminal.columns, terminal.rows));
      expect(terminal.scrolled).toBe(0);
    };
    await settle('40 by 8');
    terminal.writes = [];
    setNote('short');
    await settle('short');
    expect(terminal.writes.map(rowsAddressed)).toEqual([[3]]);
    terminal.resize(60, 12);
    await settle('60 by 12');
    terminal.resize(30, 5);
    await settle('30 by 5');
    const exited = app.waitUntilExit();
    app.unmount();
    await exited;
    expect(terminal.cursor).toBe(true);
    writer.end();
    app.cleanup();
    expect(terminal.listenerCount('resize')).toBe(0);
  });
});
