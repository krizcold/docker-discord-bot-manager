import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import * as ink from 'ink';
import { parseArgs } from '../../src/cli/args';
import type { Client } from '../../src/cli/client';
import { frameLines, InkApi } from '../../src/cli/tui/app';
import { PASTE_OFF } from '../../src/cli/tui/codes';
import { EditResult } from '../../src/cli/tui/editbody';
import { field } from '../../src/cli/tui/fields';
import { ANSWER_MS, ASK_SIZE, MOUSE_OFF, MOUSE_ON, QUIET_MS } from '../../src/cli/tui/mouse';
import { runTui, screenModes } from '../../src/cli/tui/run';
import { Session } from '../../src/cli/tui/session';
import { CLICK_HOLD_MS, Ui } from '../../src/cli/tui/ui';
import { TERMINAL_OPTIONS } from '../../src/manager/terminalOptions';
import { fakeClient, listBody, ok, refused, script } from './m1-fake';
import { botList, fake } from './m2-fake';
import { backupsBody, connectionsBody, mainBot, maintenanceBody, memoryBody, orphansBody, replicaBody, replicationOn, switchBody } from './m4-fake';
import { JOIN_CODE, joinCodeBody } from './m5-fake';
import { CHILD_TEST_MS, pollUntil } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });

const SHOW_CURSOR = '\x1b[?25h';
const modes = screenModes();
const LEAVE = SHOW_CURSOR + modes.leave;
const EDITOR = path.join(__dirname, 'm3-editor.cjs');
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

type Size = [columns: number, rows: number];
interface Cell { ch: string; bold: boolean; inverse: boolean; colour: string }
const EMPTY: Cell = { ch: ' ', bold: false, inverse: false, colour: '' };

/** A terminal that plays the bytes back into its window of the size `real`, and tells the program that it has the size `given`. */
class Terminal extends EventEmitter {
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
    else if (n >= 30) this.style = { ...this.style, colour: n === 39 || n === 49 ? '' : `${this.style.colour} ${n}`.trim() };
  }
}

/** The manager's side of the options: it keeps what is saved, as the real one does. */
class Manager {
  stored: Record<string, string> = Object.fromEntries(TERMINAL_OPTIONS.map((o) => [o.name, o.default]));
  puts: unknown[] = [];
  reads = 0;
  way: 'answers' | 'silent' | 'refuses' = 'answers';
  bots: unknown[] = [];
  /** Answers everything but the options, in place of the bot list alone. */
  rest: Client | null = null;
  /** A save is answered only once this is settled. */
  answered: Promise<void> = Promise.resolve();

  client(): Client {
    const other = this.rest ?? fakeClient(script({ reply: (m, p) => (m === 'GET' && p === '/api/bots' ? ok(listBody(this.bots)) : refused(404, { success: false, error: 'Not found' })) }));
    const request = async (method: string, at: string, opts: { body?: unknown } = {}) => {
      if (at !== '/api/manager/terminal-options') return other.request(method, at, opts);
      if (method === 'GET') this.reads++;
      else this.puts.push(opts.body);
      if (method === 'PUT') await this.answered;
      if (this.way === 'silent') throw new Error('connect ENOENT');
      if (method === 'GET') return ok({ success: true, values: { ...this.stored }, options: TERMINAL_OPTIONS, problems: [] });
      if (this.way === 'refuses') return refused(500, { success: false, error: 'The options were not saved: the disk is full' });
      Object.assign(this.stored, opts.body);
      return ok({ success: true, values: { ...this.stored } });
    };
    return { request, sse: other.sse, openWs: other.openWs } as unknown as Client;
  }
}

const own = { stdin: Object.getOwnPropertyDescriptor(process, 'stdin')!, stdout: Object.getOwnPropertyDescriptor(process, 'stdout')! };
const running: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const end of running.splice(0)) await end();
  Object.defineProperty(process, 'stdin', own.stdin);
  Object.defineProperty(process, 'stdout', own.stdout);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface ProgramOptions { real?: Size; given?: Size; answers?: boolean; manager?: Manager; newScreen?: boolean; ink?: InkApi; until?: string }

/** The program as dbm.ts starts it: runTui with the real Ink on the stand-in terminal, and bytes written into it. */
async function program(o: ProgramOptions = {}) {
  const terminal = new Terminal(o.real ?? [120, 50], o.given);
  terminal.answers = o.answers ?? true;
  const manager = o.manager ?? new Manager();
  Object.defineProperty(process, 'stdin', { value: terminal.input, configurable: true });
  Object.defineProperty(process, 'stdout', { value: terminal, configurable: true });
  const started = vi.spyOn(Session.prototype, 'start');
  const state: { ended?: 'quit' | Error } = {};
  const done = runTui(manager.client(), { ink: o.ink ?? ink as unknown as InkApi, newScreen: o.newScreen ?? true })
    .then(() => { state.ended = 'quit'; }, (err: Error) => { state.ended = err; });
  const session = started.mock.contexts.at(-1) as Session;
  started.mockRestore();
  const send = async (...chunks: string[]) => {
    for (const c of chunks) {
      terminal.input.write(c);
      await tick(80);
    }
  };
  const until = async (text: string | (() => boolean)) => {
    const holds = () => (typeof text === 'string' ? terminal.text().includes(text) : text());
    await pollUntil(holds, 10).catch(() => { throw new Error(`the terminal never showed ${String(text)}:\n${terminal.text()}`); });
  };
  /** Clicks where a text stands in the window, once clicks act. */
  const click = async (text: string, dx = 1) => {
    await tick(CLICK_HOLD_MS + 20);
    const y = terminal.lines().findIndex((l) => l.includes(text));
    if (y < 0) throw new Error(`Nothing shows "${text}":\n${terminal.text()}`);
    const x = terminal.lines()[y].indexOf(text);
    await send(`\x1b[<0;${x + 1 + dx};${y + 1}M\x1b[<0;${x + 1 + dx};${y + 1}m`);
  };
  const quit = async () => {
    for (let i = 0; i < 4 && !state.ended; i++) {
      terminal.input.write('\x03');
      await Promise.race([done, tick(QUIET_MS + 100)]);
    }
    await done;
  };
  running.push(quit);
  const p = { terminal, manager, state, done, session, send, until, click, quit, ui: () => session.one!.ui, count: (text: string) => terminal.log.filter((w) => w === text).length };
  if (o.newScreen ?? true) await until(o.until ?? 'Help (F1)');
  await until(() => !(o.newScreen ?? true) || !!o.until || manager.reads > 0);
  await tick(60);
  return p;
}

const PRESENT = '+ Bot Manager - ';

const HOME_80 = `
 Bot manager
+- Your bots (1) ----------++- The chosen bot ---------------------------------+
|                          || Your bots come to this screen with a later       |
|                          || version of the manager.                          |
|                          ||                                                  |
|                          || Q or Esc goes back to the present screen, which  |
|                          || has them.                                        |
${'|                          ||                                                  |\n'.repeat(14)}+--------------------------++--------------------------------------------------+

> Help (F1) < [ Quit (Q) ] [ Options (F2) ] [ Select text (F4) ]`.slice(1);

const ascii = () => {
  const m = new Manager();
  m.stored.borders = 'ascii';
  return m;
};

describe('m10-10a without the flag', () => {
  it('gives Ink its own input and output, starts on the present list, and writes the bytes of today at both ends', async () => {
    const calls: unknown[] = [];
    let frame = '';
    const plain = Object.assign(new EventEmitter(), { columns: 100, rows: 24, write: (text: string) => { if (text) frame = text; return true; } });
    // Ink's own frames are kept out of the terminal, so that what the program itself writes stands alone.
    const api = { ...ink, render: (node: never, options: object) => { calls.push(options); return ink.render(node, { ...options, stdout: plain as never, debug: true }); } } as unknown as InkApi;
    const heard = process.listenerCount('SIGTERM');
    const p = await program({ newScreen: false, ink: api });
    const first = frame;
    expect(first).toContain(PRESENT);
    expect(calls).toEqual([{ exitOnCtrlC: false, patchConsole: false }]);
    // signal-exit, through which Ink hears of a signal, is the one listener that is added.
    expect(process.listenerCount('SIGTERM')).toBe(heard + 1);
    expect(p.session.one).toBeNull();
    await p.send('q');
    await p.done;
    expect(p.state.ended).toBe('quit');
    expect(p.terminal.log).toEqual([modes.enter, 'raw on', 'raw off', PASTE_OFF, LEAVE]);
    expect(p.manager.reads).toBe(0);
    await tick();
    const view = { body: ['No bots on this manager.', '', 'The manager could not list database dumps of removed instances: Not found'], keys: 'I Install  V Vault  M Manager  N Sources  Q Quit' };
    expect(first).toBe(frameLines(os.hostname() || 'this machine', view, 100, 24).join('\n'));
  });
});

describe('m10-10a the flag', () => {
  it('takes no value, and opens the program on the new screen only when it is given', async () => {
    expect(parseArgs(['--new', 'bots', 'list'])).toEqual({ positionals: ['bots', 'list'], flags: { new: true } });
    const runs: unknown[] = [];
    vi.doMock('../../src/cli/tui/run', () => ({ runTui: async (_client: unknown, deps: unknown) => { runs.push(deps); } }));
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const terminal = new Terminal([80, 24]);
    Object.defineProperty(process, 'stdin', { value: terminal.input, configurable: true });
    Object.defineProperty(process, 'stdout', { value: terminal, configurable: true });
    const argv = process.argv;
    try {
      for (const [i, flags] of [['--new'], []].entries()) {
        process.argv = ['node', 'dbm.js', ...flags];
        vi.resetModules();
        await import('../../src/cli/dbm');
        await pollUntil(() => runs.length > i);
        await tick();
      }
    } finally {
      process.argv = argv;
      vi.doUnmock('../../src/cli/tui/run');
    }
    expect(runs).toEqual([{ newScreen: true }, { newScreen: false }]);
  });
});

describe('m10-10a the frame', () => {
  it('is the frame of design C with no bot in it at 80 by 24, with every row where it is drawn', async () => {
    const p = await program({ real: [80, 24], manager: ascii(), until: '+- Your bots' });
    expect(p.terminal.text()).toBe(HOME_80);
    expect(p.ui().problems).toEqual([]);
    expect(p.terminal.scrolled).toBe(0);
    expect(p.terminal.cursor).toBe(false);
  });

  it('fills the window at 120 by 50, with drawn lines and colours as the defaults say', async () => {
    const p = await program();
    const lines = p.terminal.lines();
    expect(lines).toHaveLength(50);
    expect(lines[0]).toBe(' Bot manager');
    expect(lines[1]).toBe(`\u250c\u2500 Your bots (1) ${'\u2500'.repeat(14)}\u2510\u250c\u2500 The chosen bot ${'\u2500'.repeat(69)}\u2510`);
    expect(lines[2]).toContain('Your bots come to this screen with a later version of the manager.');
    expect(lines[47]).toBe(`\u2514${'\u2500'.repeat(30)}\u2518\u2514${'\u2500'.repeat(86)}\u2518`);
    expect(lines[48]).toBe('');
    expect(lines[49]).toBe('> Help (F1) < [ Quit (Q) ] [ Options (F2) ] [ Select text (F4) ]');
    expect(p.terminal.cells[0].every((c) => c.colour === '30 47')).toBe(true);
    expect(p.ui().problems).toEqual([]);
  });

  it('is one sentence with the size it needs in a window under 80 by 24, where only Ctrl+C acts', async () => {
    for (const real of [[79, 24], [80, 23]] as Size[]) {
      const p = await program({ real, until: 'This window' });
      const text = `This window is ${real[0]} by ${real[1]}. Make it at least 80 by 24 to go on. Ctrl+C leaves.`;
      expect(p.terminal.text().replace(/\n/g, ' ').trim()).toBe(text);
      await p.send('q', '\x1bOP', '\x1bOQ', '\x1bOS');
      expect(p.terminal.text().replace(/\n/g, ' ').trim()).toBe(text);
      await p.send('\x03');
      await p.done;
      expect(p.state.ended).toBe('quit');
    }
  });
});

describe('m10-10a the bottom row', () => {
  const buttons: Array<[label: string, key: string, shows: string]> = [
    ['Help (F1)', '\x1bOP', '─ Help ─'], ['Quit (Q)', 'q', PRESENT], ['Options (F2)', '\x1bOQ', '─ Options ─'], ['Select text (F4)', '\x1bOS', 'The mouse is paused'],
  ];
  for (const [label, key, shows] of buttons) {
    it(`gives the same next frame for a click on ${label} and for its key`, async () => {
      const frames: string[] = [];
      for (const how of ['click', 'key']) {
        const p = await program({ real: [80, 24] });
        if (how === 'click') await p.click(label);
        else await p.send(key);
        await p.until(shows);
        frames.push(p.terminal.text());
        await p.quit();
      }
      expect(frames[0]).toBe(frames[1]);
    });
  }

  it('leads to the present list by Q and by Esc, once, with the mouse off there and its keys at work', async () => {
    for (const key of ['q', '\x1b']) {
      const p = await program();
      expect(p.terminal.mouse).toBe(true);
      await p.send(key);
      await p.until('No bots on this manager.');
      await tick(150);
      expect(p.state.ended).toBeUndefined();
      expect(p.terminal.mouse).toBe(false);
      await p.send('m');
      await p.until('Esc Back');
      expect(p.terminal.mouse).toBe(false);
      await p.send('\x1b');
      await p.until('No bots on this manager.');
      await p.send('q');
      await p.done;
      expect(p.state.ended).toBe('quit');
    }
  });

  it('presses a button for the left button of the mouse only', async () => {
    const p = await program();
    await tick(CLICK_HOLD_MS);
    for (const button of [1, 2]) await p.send(`\x1b[<${button};3;50M`);
    expect(p.terminal.text()).not.toContain(' Help \u2500');
    await p.send('\x1b[<0;3;50M');
    await p.until(' Help \u2500');
  });

  it('takes no click for 150 ms after a paste', async () => {
    const p = await program();
    await tick(CLICK_HOLD_MS);
    p.terminal.input.write('pasted');
    await tick(5);
    p.terminal.input.write('\x1b[<0;3;50M');
    await p.until('Nothing here takes pasted text.');
    expect(p.terminal.text()).not.toContain(' Help \u2500');
    await p.send('\x1b[<0;3;50M');
    await p.until(' Help \u2500');
  });

  it('tells the Ui of a key that the reader took into a paste, so that a key held down stays held', async () => {
    const p = await program();
    const kept = vi.spyOn(p.ui(), 'keepKey');
    p.terminal.input.write('pasted');
    await tick(5);
    p.terminal.input.write('y');
    await p.until('Nothing here takes pasted text.');
    expect(kept.mock.calls.map(([name]) => name)).toEqual(['y']);
  });

  it('hears F2, F4 and Ctrl+C over a box too', async () => {
    const p = await program();
    await p.send('\x1bOP');
    await p.until(' Help \u2500');
    await p.send('\x1bOQ');
    await p.until(' Options \u2500');
    await p.send('\x1bOQ');
    await p.until(() => !p.terminal.text().includes(' Options \u2500'));
    expect(p.terminal.text()).toContain(' Help \u2500');
    await p.send('\x1bOS');
    await p.until('The mouse is paused');
    await p.send('x', '\x03');
    await p.done;
    expect(p.state.ended).toBe('quit');
  });
});

describe('m10-10a the size of the window', () => {
  it('is what the terminal says when the program was given a smaller one, before the first click is read', async () => {
    const terminalSize: Size = [120, 50];
    const p = await program({ real: terminalSize, given: [80, 24] });
    await p.until(() => p.terminal.lines()[49].includes('Help (F1)'));
    expect(p.terminal.text().match(/Help \(F1\)/g)).toHaveLength(1);
    expect(p.terminal.lines()[1]).toHaveLength(120);
    await p.click('Help (F1)');
    await p.until(' Help \u2500');
  });

  it('is asked at the start and again after the first frame', async () => {
    const p = await program();
    const asked = p.terminal.log.flatMap((w, i) => (w === ASK_SIZE ? [i] : []));
    const frame = p.terminal.log.findIndex((w) => w.includes('Help'));
    expect(asked).toHaveLength(2);
    expect(asked[0]).toBeLessThan(frame);
    expect(asked[1]).toBeGreaterThan(frame);
  });

  it('stays the given one when the terminal does not answer, and clicks wait for the answer no longer than its time', async () => {
    const p = await program({ real: [120, 50], given: [100, 30], answers: false });
    const from = performance.now();
    expect(p.terminal.lines()[29]).toContain('Help (F1)');
    p.ui().clicksFrom = 0;
    p.terminal.input.write('\x1b[<0;3;30M');
    await tick(20);
    if (performance.now() - from < ANSWER_MS - 200) expect(p.terminal.text()).not.toContain(' Help \u2500');
    await tick(ANSWER_MS);
    await p.click('Help (F1)');
    await p.until(' Help \u2500');
    expect([p.ui().columns, p.ui().rows]).toEqual([100, 30]);
  });

  it('follows a resize, and asks again then', async () => {
    const p = await program({ real: [120, 50], given: [80, 24] });
    await p.until(() => p.ui().rows === 50);
    const asked = p.count(ASK_SIZE);
    [p.terminal.columns, p.terminal.rows] = [100, 40];
    p.terminal.answers = false;
    p.terminal.emit('resize');
    await p.until(() => p.terminal.lines()[39].includes('Help (F1)'));
    expect(p.count(ASK_SIZE)).toBe(asked + 1);
  });

  it('never comes as a key, whole or cut, and F3 stays F3', async () => {
    const p = await program({ answers: false });
    const handle = vi.spyOn(p.ui(), 'handle');
    // One question is answered in two reads, the other whole.
    await p.send('\x1b[50;1', '20R');
    expect(handle).not.toHaveBeenCalled();
    await p.send('\x1b[1;2R', '\x1b[R');
    expect(handle).toHaveBeenCalledTimes(2);
    await p.send('\x1b[50;120R');
    expect(handle).toHaveBeenCalledTimes(2);
    await p.send('\x1bOR', '\x1b[13~', '\x1b[1;2R');
    expect(handle.mock.calls.map(([e]) => e)).toEqual(Array(5).fill({ type: 'key', name: 'f3' }));
  });
});

describe('m10-10a the options', () => {
  const coloured = (p: { terminal: Terminal }) => p.terminal.cells.flat().some((c) => c.colour !== '');

  it('shows every option of the manager\'s table with its value, and nothing by its bare name', async () => {
    const p = await program({ real: [80, 24], manager: ascii(), until: '+- Your bots' });
    await p.send('\x1bOQ');
    await p.until('- Options -');
    const rows = p.terminal.lines().flatMap((l) => (/([A-Z][a-z ]+?) +(< .+ >)/.exec(l)?.slice(1).join(': ') ?? []));
    expect(rows).toEqual([
      'Colours: < on >', 'Borders: < plain characters >', 'Spacing: < roomy >', 'Pasting in a field: < the mouse stays on >', 'Start on the new screen: < no >',
    ]);
    expect(p.ui().problems).toEqual([]);
  });

  it('sends a change at once, shows it at once, and has it when the program is started again', async () => {
    const manager = new Manager();
    const p = await program({ manager });
    expect(coloured(p)).toBe(true);
    await p.click('Options (F2)');
    await p.until(' Options \u2500');
    await p.click('Colours');
    await p.until(() => !coloured(p));
    await p.click('drawn lines');
    await p.until('+- Options ');
    await p.click('< roomy >');
    await p.until('< compact >');
    await p.click('the mouse stays on');
    await p.click('Start on the new screen');
    expect(manager.puts).toEqual([{ colours: 'off' }, { borders: 'ascii' }, { spacing: 'compact' }, { pasting: 'pause' }, { newScreen: 'on' }]);
    expect(p.ui().mousePauses).toBe(true);
    await p.send('\x1b');
    await p.until(() => !p.terminal.text().includes('- Options '));
    await p.send('\x1b[Z', '\x1b[Z');
    const frame = p.terminal.text();
    expect(frame.split('\n')[3]).toContain('Q or Esc goes back');
    await p.quit();

    const again = await program({ manager, until: '+- Your bots' });
    expect(coloured(again)).toBe(false);
    expect(again.terminal.text()).toBe(frame);
    expect(again.ui().mousePauses).toBe(true);
  });

  it('shows a change before the manager has answered, and keeps the last of two quick ones', async () => {
    const p = await program();
    let answer = () => {};
    p.manager.answered = new Promise((resolve) => { answer = resolve; });
    await p.send('\x1bOQ');
    await p.until('< on >');
    await p.send('\r');
    expect(p.manager.puts).toEqual([{ colours: 'off' }]);
    expect(coloured(p)).toBe(false);
    await p.send('\r');
    expect(coloured(p)).toBe(true);
    expect(p.manager.puts).toHaveLength(1);
    answer();
    await p.until(() => p.manager.puts.length === 2);
    await tick(60);
    expect([p.manager.stored.colours, coloured(p)]).toEqual(['on', true]);
  });

  it('are the defaults when the manager does not answer, with one line that says so', async () => {
    const manager = new Manager();
    manager.way = 'silent';
    const p = await program({ manager });
    const line = 'The manager did not give the options, so each has its default.';
    await p.until(line);
    expect(p.terminal.lines()[48]).toBe(line);
    expect(coloured(p)).toBe(true);
    expect(p.terminal.lines()[1]).toContain('\u250c');
    await p.send('\t');
    await p.until(() => !p.terminal.text().includes(line));
    await p.send('\x1bOQ');
    await p.until('none   ');
    await p.until('can be changed now.');
    await p.send('\x1b');
    expect(p.terminal.text()).not.toContain(line);
    manager.way = 'answers';
    await p.send('\x1bOQ');
    await p.until('< drawn lines >');
  });

  it('goes back to the kept value when a save is refused, and says that it can\'t confirm one without an answer', async () => {
    const p = await program();
    await p.send('\x1bOQ');
    await p.until('< on >');
    p.manager.way = 'refuses';
    await p.send('\r');
    await p.until('The options were not saved: the disk is full');
    await p.until('< on >');
    expect(coloured(p)).toBe(true);
    p.manager.way = 'silent';
    await p.send('\r');
    await p.until('The manager did not answer. Can\'t confirm that this was saved.');
    await p.until('< off >');
  });

  it('turns the mouse off while a field is typed in only when pasting pauses it, without a restart', async () => {
    const p = await program();
    const state = { text: '' };
    // The screen has no field yet, so one is drawn in its place.
    (p.ui() as unknown as { show: (ui: Ui) => void }).show = (ui) => {
      ui.screen('a field');
      field(ui, 'f', 0, 0, 30, { value: state.text, onChange: (text) => { state.text = text; } });
    };
    p.ui().draw(performance.now());
    await p.send('a');
    expect(state.text).toBe('a');
    expect(p.terminal.mouse).toBe(true);
    p.ui().mousePauses = true;
    await p.send('b');
    expect(state.text).toBe('ab');
    expect(p.terminal.mouse).toBe(false);
  });
});

describe('m10-10a select text', () => {
  it('stops the mouse and the drawing, and any key brings both back and does nothing else', async () => {
    const p = await program();
    const home = p.terminal.text();
    // Q, Ctrl+C, an arrow, Enter, a key with no name here, a paste
    for (const key of ['q', '\x03', '\x1b[B', '\r', '\x1b[2~', 'pasted text']) {
      await p.send('\x1bOS');
      await p.until('The mouse is paused: mark text and copy it. Press any key to go on.');
      expect(p.terminal.mouse).toBe(false);
      const writes = p.terminal.log.length;
      p.ui().notice('news from the manager');
      p.ui().draw(performance.now());
      p.session.changed();
      await p.send('\x1b[<0;3;50M');
      expect(p.terminal.log.length, 'nothing is written while text is marked').toBe(writes);
      await p.send(key);
      await p.until('news from the manager');
      await p.until(() => p.terminal.mouse);
      expect(p.terminal.lines()[49]).toContain('Help (F1)');
      expect(p.state.ended, JSON.stringify(key)).toBeUndefined();
      await p.send('\t');
      await p.until(() => p.terminal.text() === home || p.terminal.text().includes('>'));
      expect(p.terminal.text()).not.toContain('news from the manager');
    }
  });
});

describe('m10-10a the ways out', () => {
  /** Mouse off, then raw mode, then the cursor and the screen that was there before, and no row drawn after the event `since`. */
  function expectCleanEnd(terminal: Terminal, since: number) {
    const log = terminal.log;
    const off = log.lastIndexOf(MOUSE_ON) + 1 + log.slice(log.lastIndexOf(MOUSE_ON) + 1).indexOf(MOUSE_OFF);
    const raw = log.lastIndexOf('raw off');
    const shown = log.findIndex((w, i) => i > off && w.includes(SHOW_CURSOR));
    expect(off).toBeGreaterThan(log.lastIndexOf(MOUSE_ON));
    expect(raw).toBeGreaterThan(off);
    expect(shown).toBeGreaterThan(raw);
    expect(log.at(-1)).toBe(LEAVE);
    expect(log.slice(since).filter((w) => w.includes('\x1b[K'))).toEqual([]);
    expect([terminal.mouse, terminal.cursor]).toEqual([false, true]);
  }

  it('ends in order by Ctrl+C, and drops what comes in the 150 ms after it', async () => {
    const p = await program();
    expect(p.terminal.mouse).toBe(true);
    const from = performance.now();
    const since = p.terminal.log.length;
    p.terminal.input.write('\x03');
    await tick(40);
    expect(p.terminal.mouse).toBe(false);
    p.terminal.input.write('\x1b[<0;3;50m');
    await p.done;
    expect(performance.now() - from).toBeGreaterThanOrEqual(QUIET_MS - 10);
    expect(p.state.ended).toBe('quit');
    expect(p.terminal.input.read()).toBeNull();
    expectCleanEnd(p.terminal, since);
  });

  it('ends in order by Q on the present list behind the new screen', async () => {
    const p = await program();
    await p.send('q');
    await p.until('No bots on this manager.');
    await tick(60);
    const since = p.terminal.log.length;
    await p.send('q');
    await p.done;
    expectCleanEnd(p.terminal, since);
  });

  it('takes a join code off the terminal before it leaves by Ctrl+C', async () => {
    const manager = new Manager();
    const bot = '/api/bots/b1';
    manager.rest = fake()
      .on('GET', '/api/bots', botList([mainBot()]))
      .on('GET', '/api/bots/fleet/orphan-backups', orphansBody())
      .on('GET', `${bot}/maintenance`, maintenanceBody())
      .on('GET', `${bot}/memory`, memoryBody())
      .on('GET', `${bot}/fleet-connections`, connectionsBody())
      .on('GET', `${bot}/fleet-replica`, replicaBody())
      .on('GET', `${bot}/fleet-backups`, backupsBody([]))
      .on('GET', `${bot}/fleet-replication`, replicationOn())
      .on('GET', `${bot}/fleet-switch`, switchBody())
      .on('GET', `${bot}/fleet-replication/join-code`, joinCodeBody()).client;
    const p = await program({ manager });
    await p.send('q');
    await p.until('Enter Open');
    await p.send('\r');
    await p.until('D Database');
    await p.send('d');
    await p.until('J Join code');
    await p.send('j');
    const piece = JOIN_CODE.slice(0, 40);
    await p.until(piece);
    await p.send('\x03');
    await p.done;
    expect(p.state.ended).toBe('quit');
    // The picture that a terminal without an alternate screen keeps.
    const { log } = p.terminal;
    const kept = new Terminal(p.terminal.real);
    kept.answers = false;
    for (const w of log.slice(0, log.lastIndexOf('raw off'))) if (!w.startsWith('raw ')) kept.write(w);
    expect(kept.text()).toContain('Database: mybot');
    expect(kept.text()).not.toContain(piece);
    expect(kept.text()).not.toContain(JOIN_CODE.slice(-20));
  });

  it('leaves the terminal clean and gives the error when the drawing fails, for a key and for news', async () => {
    for (const how of ['key', 'news']) {
      const p = await program();
      (p.ui() as unknown as { show: () => void }).show = () => { throw new Error('made to fail'); };
      const since = p.terminal.log.length;
      if (how === 'key') await p.send('\t');
      else {
        [p.terminal.columns, p.terminal.rows] = [100, 40];
        p.terminal.emit('resize');
      }
      await p.done;
      expect(p.state.ended).toEqual(new Error('made to fail'));
      expectCleanEnd(p.terminal, since);
    }
  });

  it('leaves the terminal clean when Ink itself fails to draw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = await program();
    vi.spyOn(p.session.one!, 'rows').mockImplementation(() => { throw new Error('no rows'); });
    p.session.changed();
    await p.done;
    expect(p.state.ended).toEqual(new Error('no rows'));
    expect([p.terminal.mouse, p.terminal.cursor, p.terminal.log.at(-1)]).toEqual([false, true, LEAVE]);
    expect(p.terminal.log.lastIndexOf('raw off')).toBeGreaterThan(p.terminal.log.indexOf(MOUSE_OFF));
  });

  it('gives the terminal to the editor with the mouse and raw mode off, and comes back to the same screen as it was', async () => {
    const report = path.join(process.env.TEMP ?? os.tmpdir(), `m10-10a-${process.pid}.json`);
    vi.stubEnv('DBM_TUI_CHECK_EDITOR', JSON.stringify([process.execPath, EDITOR, 'rewrite', report]));
    const p = await program();
    const ui = p.ui();
    await p.send('\x1bOP');
    await p.until(' Help \u2500');
    const before = p.terminal.log.length;
    const result = await new Promise<EditResult>((resolve) => {
      expect(p.session.openEditor!('one', { name: '/app/a.txt', body: 'old\n', done: resolve })).toBe(true);
    });
    expect(result).toEqual({ ok: true, changed: true, body: 'edited: true\n' });
    await p.until(() => p.terminal.mouse && p.terminal.text().includes(' Help \u2500'));
    expect(p.ui()).toBe(ui);
    const log = p.terminal.log.slice(before);
    const given = log.findIndex((w) => w.startsWith(modes.leave));
    expect(log.indexOf(MOUSE_OFF)).toBe(0);
    expect(log.indexOf('raw off')).toBeLessThan(given);
    const back = log.indexOf(modes.enter, given + 1);
    expect(back).toBeGreaterThan(given);
    expect(log.slice(1, back).filter((w) => w.includes('\x1b[K') || w === ASK_SIZE || w === MOUSE_ON)).toEqual([]);
    expect(log.indexOf('raw on')).toBeGreaterThan(back);
    await p.send('\x1b');
    await p.until(() => !p.terminal.text().includes(' Help \u2500'));
  });

  it('ends in the same order by a signal, also while text is selected, and then dies of that signal', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const p = await program();
      if (signal === 'SIGINT') {
        await p.send('\x1bOS');
        await p.until('The mouse is paused');
      }
      const heard = process.listenerCount(signal);
      const since = p.terminal.log.length;
      process.emit(signal, signal);
      await p.done;
      expect(kill).toHaveBeenLastCalledWith(process.pid, signal);
      expect(process.listenerCount(signal)).toBeLessThan(heard);
      expectCleanEnd(p.terminal, since);
    }
    expect(kill).toHaveBeenCalledTimes(2);
  });
});
