import { vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import * as ink from 'ink';
import type { Client } from '../../src/cli/client';
import type { InkApi } from '../../src/cli/tui/app';
import { QUIET_MS } from '../../src/cli/tui/mouse';
import { runTui } from '../../src/cli/tui/run';
import { Session } from '../../src/cli/tui/session';
import { pollUntil } from './wait';

export const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

export type Size = [columns: number, rows: number];
interface Cell { ch: string; bold: boolean; inverse: boolean; colour: string }
const EMPTY: Cell = { ch: ' ', bold: false, inverse: false, colour: '' };

/** A terminal that plays the bytes back into its window of the size `real`, and tells the program that it has the size `given`. */
export class Terminal extends EventEmitter {
  isTTY = true;
  destroyed = false;
  writable = true;
  writableEnded = false;
  writableLength = 0;
  columns: number;
  rows: number;
  answers = true;
  /** Every write, and the changes of raw mode, in order. */
  log: string[] = [];
  cells: Cell[][] = [];
  mouse = false;
  cursor = true;
  scrolled = 0;
  readonly input = new PassThrough();
  private at = { x: 0, y: 0 };
  private style = EMPTY;

  constructor(readonly real: Size, given: Size = real) {
    super();
    [this.columns, this.rows] = given;
    this.clear();
    Object.assign(this.input, {
      isTTY: true, ref: () => this.input, unref: () => this.input,
      setRawMode: (on: boolean) => { this.log.push(`raw ${on ? 'on' : 'off'}`); return this.input; },
    });
  }

  write = (text: string | Uint8Array, done?: () => void): boolean => {
    if (text) this.log.push(String(text));
    for (const m of String(text).matchAll(/\x1b\[([?]?)([\d;]*)([A-Za-z])|[^]/g)) this.play(m[0], m[1] + (m[3] ?? ''), m[2] ?? '');
    if (done) setImmediate(done);
    return true;
  };

  text(): string {
    return this.lines().join('\n');
  }

  lines(): string[] {
    return this.cells.map((row) => row.map((c) => c.ch).join('').trimEnd());
  }

  private clear(): void {
    this.cells = Array.from({ length: this.real[1] }, () => Array(this.real[0]).fill(EMPTY));
  }

  private play(part: string, code: string, numbers: string): void {
    const { at, real: [columns, rows] } = this;
    if (part === '\n') {
      at.x = 0;
      if (++at.y >= rows) { at.y = rows - 1; this.scrolled++; }
    } else if (part.length === 1) {
      if (at.x < columns) this.cells[at.y][at.x++] = { ...this.style, ch: part };
    } else if (code === 'H') {
      const [row, column] = numbers.split(';').map((n) => Number(n) || 1);
      this.at = { x: Math.min(column ?? 1, columns) - 1, y: Math.min(row, rows) - 1 };
    } else if (code === 'K') this.cells[at.y].fill(EMPTY, at.x);
    else if (code === 'J') this.clear();
    else if (code === 'n' && this.answers) this.input.write(`\x1b[${at.y + 1};${at.x + 1}R`);
    else if (code === 'm') for (const n of (numbers || '0').split(';').map(Number)) this.dress(n);
    else if (numbers === '1000') this.mouse = code === '?h';
    else if (numbers === '25') this.cursor = code === '?h';
    else if (numbers === '1049') this.clear();
  }

  private dress(n: number): void {
    if (n === 0) this.style = EMPTY;
    else if (n === 1 || n === 22) this.style = { ...this.style, bold: n === 1 };
    else if (n === 7 || n === 27) this.style = { ...this.style, inverse: n === 7 };
    else if (n >= 30) {
      const ground = (code: number) => (code >= 40 && code < 50) || code >= 100;
      const kept = this.style.colour.split(' ').filter((c) => c && ground(Number(c)) !== ground(n));
      const next = n === 39 || n === 49 ? kept : ground(n) ? [...kept, n] : [n, ...kept];
      this.style = { ...this.style, colour: next.join(' ') };
    }
  }
}

const own = { stdin: Object.getOwnPropertyDescriptor(process, 'stdin')!, stdout: Object.getOwnPropertyDescriptor(process, 'stdout')! };
const running: Array<() => Promise<unknown>> = [];

/** Makes the terminal the one of this process, until endPrograms(). */
export function takeTerminal(terminal: Terminal): void {
  Object.defineProperty(process, 'stdin', { value: terminal.input, configurable: true });
  Object.defineProperty(process, 'stdout', { value: terminal, configurable: true });
}

/** Ends every program that still runs and gives the process its own terminal back; every file that starts one calls it after each case. */
export async function endPrograms(): Promise<void> {
  for (const end of running.splice(0)) await end();
  Object.defineProperty(process, 'stdin', own.stdin);
  Object.defineProperty(process, 'stdout', own.stdout);
}

export interface StartOptions { terminal?: Terminal; newScreen?: boolean; ink?: InkApi }

/** The program as dbm.ts starts it: runTui with the real Ink on the stand-in terminal. Resolves when its session has begun. */
export async function startProgram(client: Client, o: StartOptions = {}) {
  const terminal = o.terminal ?? new Terminal([120, 50]);
  takeTerminal(terminal);
  const started = vi.spyOn(Session.prototype, 'start');
  const state: { ended?: 'quit' | Error } = {};
  const done = runTui(client, { ink: o.ink ?? ink as unknown as InkApi, newScreen: o.newScreen })
    .then(() => { state.ended = 'quit'; }, (err: Error) => { state.ended = err; });
  const quit = async () => {
    for (let i = 0; i < 4 && !state.ended; i++) {
      terminal.input.write('\x03');
      await Promise.race([done, tick(QUIET_MS + 100)]);
    }
    await done;
  };
  running.push(quit);
  await pollUntil(() => started.mock.contexts.length > 0 || state.ended, 5);
  const session = started.mock.contexts.at(-1) as Session;
  started.mockRestore();
  const until = async (text: string | (() => boolean)) => {
    const holds = () => (typeof text === 'string' ? terminal.text().includes(text) : text());
    await pollUntil(holds, 10).catch(() => { throw new Error(`the terminal never showed ${String(text)}:\n${terminal.text()}`); });
  };
  return { terminal, state, done, session, until, quit };
}
export type Program = Awaited<ReturnType<typeof startProgram>>;
