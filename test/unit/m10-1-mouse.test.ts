import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { createElement, useState } from 'react';
import * as ink from 'ink';
import { ANSWER_MS, ASK_SIZE, HOLD_MS, LATE_MS, MOUSE_OFF, MOUSE_ON, MouseReader, MouseReport, QUIET_MS } from '../../src/cli/tui/mouse';
import { pollUntil, TIMER_EARLY_MS } from './wait';

const ESC = '\x1b';
const DOWN = '\x1b[B';
const PASTE = 'a pasted secret, 46 characters [<0;12;5M 1;2;3';
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const press = (row: number, column = 10, button = 0) => `\x1b[<${button};${column};${row}M`;
const release = (row: number, column = 10, button = 0) => `\x1b[<${button};${column};${row}m`;
const click = (row: number) => press(row) + release(row);
const WHEEL_UP = press(9, 7, 64);
const WHEEL_DOWN = press(9, 7, 65);
const RAW_ON = 'raw mode on';
const RAW_OFF = 'raw mode off';
const ESC_KEY = JSON.stringify(['', 'escape', 'meta']);

// A real Readable, so the reads, their encoding and the 'readable' events are those of a terminal's stream.
function terminalInput(log: string[]) {
  const stream = new PassThrough();
  return Object.assign(stream, { isTTY: true, setRawMode: (on: boolean) => { log.push(on ? RAW_ON : RAW_OFF); return stream; }, ref: () => stream, unref: () => stream });
}

class Screen extends EventEmitter {
  columns = 100;
  rows = 24;
  write = () => true;
}

type Got = string | MouseReport;

/** An Ink screen whose keys and mouse reports land in `got`, in order; `log` has the mode changes and the mouse codes, in order. */
async function screen(options: { reader?: boolean; mouse?: boolean; swapOn?: string } = {}) {
  const log: string[] = [];
  const got: Got[] = [];
  const source = terminalInput(log);
  const reader = new MouseReader(source as never, (codes) => log.push(codes));
  reader.on('mouse', (r: MouseReport) => got.push(r));
  if (options.mouse ?? true) reader.setMouse(true);
  const Keys = ({ onKey }: { onKey?: (text: string) => void }) => {
    ink.useInput((text, key) => {
      got.push(JSON.stringify([text, ...Object.entries(key).filter(([, on]) => on).map(([name]) => name)]));
      onKey?.(text);
    });
    return null;
  };
  const Probe = () => {
    const [n, setN] = useState(0);
    return createElement(Keys, { key: n, onKey: (text) => { if (text === options.swapOn) setN(n + 1); } });
  };
  const app = ink.render(createElement(Probe), { stdin: (options.reader === false ? source : reader) as never, stdout: new Screen() as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  await tick();
  const send = async (...chunks: Array<string | number>) => {
    for (const c of chunks) {
      if (typeof c === 'number') await tick(c);
      else {
        source.write(c);
        await tick(5);
      }
    }
  };
  const close = async () => {
    app.unmount();
    app.cleanup();
    await reader.settled();
  };
  return { got, log, source, reader, app, send, close };
}

/** What a useInput handler and the mouse listener get for `chunks`, each written on its own turn, in order. */
async function received(chunks: Array<string | number>, options: Parameters<typeof screen>[0] = {}) {
  const s = await screen(options);
  await s.send(...chunks, HOLD_MS + 60);
  await s.close();
  return { got: s.got, keys: s.got.filter((g): g is string => typeof g === 'string'), mouse: s.got.filter((g): g is MouseReport => typeof g !== 'string') };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('m10-1 what Ink gets', () => {
  it('keys, a paste and mouse reports mixed: Ink gets the keys and the paste, the listener gets the reports, in order', async () => {
    const mixed = await received(['a', click(3), DOWN + press(4, 21) + 'b', WHEEL_UP, PASTE, WHEEL_DOWN + '\r', press(5, 6, 2), press(6, 7, 1), '\x03']);
    const plain = await received(['a', DOWN, 'b', PASTE, '\r', '\x03'], { reader: false });
    expect(plain.keys).toHaveLength(6);
    expect(mixed.keys).toEqual(plain.keys);
    expect(mixed.keys).toContain(JSON.stringify([PASTE]));
    expect(mixed.got.map((g) => (typeof g === 'string' ? 'key' : `${g.action} ${g.column} ${g.row}`))).toEqual([
      'key', 'left 10 3', 'key', 'left 21 4', 'key', 'wheelup 7 9', 'key', 'wheeldown 7 9', 'key', 'right 6 5', 'middle 7 6', 'key',
    ]);
  });

  it('a report split at any byte over two reads is one report and no key', async () => {
    const report = press(12, 34);
    for (let at = 1; at < report.length; at++) {
      const r = await received([report.slice(0, at), report.slice(at)]);
      expect(r.got, `split after ${at}`).toEqual([{ action: 'left', column: 34, row: 12 }]);
    }
    expect((await received([...report])).got).toEqual([{ action: 'left', column: 34, row: 12 }]);
  }, 60_000);

  it('a report split after its < waits longer than the Esc key does', async () => {
    const r = await received([press(12, 34).slice(0, 5), HOLD_MS + 100, press(12, 34).slice(5)]);
    expect(r.got).toEqual([{ action: 'left', column: 34, row: 12 }]);
  });

  it('two reports in one read are two reports', async () => {
    const r = await received([WHEEL_DOWN + WHEEL_DOWN, 'x' + press(3) + press(4) + 'y']);
    expect(r.got).toEqual([
      { action: 'wheeldown', column: 7, row: 9 }, { action: 'wheeldown', column: 7, row: 9 },
      '["x"]', { action: 'left', column: 10, row: 3 }, { action: 'left', column: 10, row: 4 }, '["y"]',
    ]);
  });

  it('releases, movement and extra buttons are taken out and handed to nobody; Ctrl and Shift do not change the button', async () => {
    const r = await received([release(3), press(3, 1, 35), press(3, 1, 128), press(3, 1, 66), press(3, 1, 16), press(3, 1, 65 + 4)]);
    expect(r.got).toEqual([{ action: 'left', column: 1, row: 3 }, { action: 'wheeldown', column: 1, row: 3 }]);
  });

  it('every input arrives as it does without the reader, also with a click before, between and after its reads', async () => {
    const cases: Array<Array<string | number>> = [
      [ESC], [ESC, 'x'], [ESC, '\r'], [ESC, ESC], [ESC + ESC], [ESC, '[B'], ['\x1b[', 'B'], ['\x1b[1;5', 'B'], ['\x1bO', 'A'], ['\x1bx'], [ESC, 150, 'x'], ['ab' + ESC, 'c'],
      [ESC, DOWN], ['\x1b\x1b[A'], [DOWN + DOWN + '\r'], ['\x1b[3~', '\x7f', '\t', '\x1b[Z'], [`\x1b[200~${PASTE}\x1b[201~`], ['\x1b[20', '0~ab\x1b[2', '01~'], ['line one\rline two\r'],
      [ESC, '\x03'], ['\u00e9\u20ac'],
    ];
    for (const chunks of cases) {
      const without = await received(chunks, { reader: false });
      const with_ = await received(chunks);
      expect(without.keys.length).toBeGreaterThan(0);
      expect(with_.got, JSON.stringify(chunks)).toEqual(without.keys);
      const clicked = await received([click(3), ...chunks.flatMap((c) => [c, click(3)])]);
      expect(clicked.keys, `clicks and ${JSON.stringify(chunks)}`).toEqual(without.keys);
      expect(clicked.mouse).toHaveLength(chunks.length + 1);
    }
  }, 60_000);

  it('a start of a report that never ends does not swallow the keys after it', async () => {
    const r = await received(['\x1b[<0;1', '\x03', press(3)]);
    expect(r.keys.at(-1)).toBe(JSON.stringify(['c', 'ctrl']));
    expect(r.mouse).toHaveLength(1);
  });

  it('a key that replaces the screen loses nothing that came behind it, a held Esc included', async () => {
    const r = await received(['x' + press(3) + 'y' + ESC, HOLD_MS + 60, 'z'], { swapOn: 'x' });
    expect(r.got).toEqual(['["x"]', { action: 'left', column: 10, row: 3 }, '["y"]', ESC_KEY, '["z"]']);
  });
});

describe('m10-10a the whole reads and the size', () => {
  /** The whole reads beside what Ink gets, in the order in which both come. */
  async function wholes(...chunks: Array<string | number>) {
    const s = await screen();
    s.reader.on('read', (text: string) => s.got.push(`read ${JSON.stringify(text)}`));
    await s.send(...chunks, HOLD_MS + 60);
    await s.close();
    return s.got.map((g) => (typeof g === 'string' ? g : g.action));
  }
  const reads = (got: string[]) => got.filter((g) => g.startsWith('read ')).map((g) => JSON.parse(g.slice(5)) as string);

  it('hands each read on whole, without its reports, just before its first piece, and Ink gets what it got', async () => {
    expect(await wholes('a' + press(3) + DOWN + '\r', 'b')).toEqual([
      `read ${JSON.stringify(`a${DOWN}\r`)}`, '["a"]', 'left', '["","downArrow"]', '["\\r","return"]', 'read "b"', '["b"]',
    ]);
    expect(await wholes(press(3) + 'a')).toEqual(['left', 'read "a"', '["a"]']);
    expect(await wholes(click(3))).toEqual(['left']);
  });

  it('joins a sequence that was cut after its ESC, and keeps the Esc key apart from what is typed after it', async () => {
    expect(reads(await wholes(ESC, '[200~ab'))).toEqual(['\x1b[200~ab']);
    expect(reads(await wholes('\x1b[', 'B'))).toEqual([DOWN]);
    expect(reads(await wholes('ab' + ESC, '[31mcd'))).toEqual(['ab', '\x1b[31mcd']);
    expect(reads(await wholes(ESC, 'x'))).toEqual([ESC, 'x']);
    expect(reads(await wholes(ESC, ESC, HOLD_MS + 60, '\x03'))).toEqual([ESC, ESC, '\x03']);
  });

  it('takes the answer to its question for the size out of the keys, whole or cut anywhere, once for each question', async () => {
    const answer = '\x1b[50;120R';
    const sent: Array<Array<string | number>> = [[answer], ['a' + answer + 'b'], [press(3) + answer], [ESC, HOLD_MS + 60, answer.slice(1)], [ESC, ANSWER_MS + 60, answer.slice(1)]];
    for (let at = 1; at < answer.length; at++) sent.push([answer.slice(0, at), answer.slice(at)]);
    for (let at = 3; at < answer.length; at++) sent.push([answer.slice(0, at), HOLD_MS + 60, answer.slice(at)]);
    for (const chunks of sent) {
      const s = await screen();
      const sizes: unknown[] = [];
      s.reader.on('size', (size) => sizes.push(size));
      s.reader.askSize();
      expect(s.log.at(-1)).toBe(ASK_SIZE);
      await s.send(...chunks, HOLD_MS + 60);
      expect(sizes, JSON.stringify(chunks)).toEqual([{ columns: 120, rows: 50 }]);
      // An ESC waits for its rest as long as the terminal has to answer, and is the Esc key after that.
      const esc = chunks.includes(ANSWER_MS + 60) ? ESC_KEY : '';
      expect(s.got.filter((g) => typeof g === 'string' && g !== esc && !/^\["[ab]"\]$/.test(g)), JSON.stringify(chunks)).toEqual([]);
      const before = s.got.length;
      await s.send(answer, HOLD_MS + 60);
      expect(sizes).toHaveLength(1);
      expect(s.got.length).toBeGreaterThan(before);
      await s.close();
    }
  }, 60_000);

  it('leaves F3 with Shift or Ctrl a key while a question is open, and takes a window of one row as an answer', async () => {
    const s = await screen();
    const got: string[] = [];
    s.reader.on('read', (text: string) => got.push(text));
    s.reader.on('size', (size: { columns: number; rows: number }) => got.push(`${size.columns} by ${size.rows}`));
    s.reader.askSize();
    await s.send('\x1b[1;2R', '\x1b[R', '\x1b[1', '5~', '\x1b[1;80R');
    expect(got).toEqual(['\x1b[1;2R', '\x1b[R', '\x1b[15~', '80 by 1']);
    await s.close();
  });
});

describe('m10-1 a lone ESC', () => {
  it('is the Esc key after the hold of 100 ms, and not before', async () => {
    expect(HOLD_MS).toBe(100);
    const s = await screen();
    const from = performance.now();
    await s.send(ESC);
    await pollUntil(() => s.got.length > 0, 1);
    expect(performance.now() - from).toBeGreaterThanOrEqual(HOLD_MS - TIMER_EARLY_MS);
    expect(s.got).toEqual([ESC_KEY]);
    await s.close();
  });

  it('does not wait for the ones after it: each new ESC gives out the one before, and only the last is held', async () => {
    const s = await screen();
    let last = 0;
    for (let sent = 1; sent <= 10; sent++) {
      last = performance.now();
      await s.send(ESC, 25);
      expect(s.got.length, `after ESC number ${sent}`).toBeGreaterThanOrEqual(sent - 1);
    }
    await pollUntil(() => s.got.length === 10, 1);
    expect(performance.now() - last).toBeGreaterThanOrEqual(HOLD_MS - TIMER_EARLY_MS);
    expect(s.got).toEqual(Array(10).fill(ESC_KEY));
    await s.close();
  });

  it('does not wait for the end of a cut report that comes behind it', async () => {
    const s = await screen();
    await s.send(ESC, press(12, 34).slice(0, 5), HOLD_MS + 60);
    expect(s.got).toEqual([ESC_KEY]);
    await s.send(press(12, 34).slice(5));
    expect(s.got).toEqual([ESC_KEY, { action: 'left', column: 34, row: 12 }]);
    await s.close();
  });

  it('the rest of a report within one second after it is that report, whole or in two reads, with the keys behind it', async () => {
    const left = { action: 'left', column: 34, row: 12 };
    const rest = press(12, 34).slice(1);
    expect((await received([ESC, HOLD_MS + 60, rest])).got).toEqual([ESC_KEY, left]);
    expect((await received([ESC, HOLD_MS + 60, rest.slice(0, 5), HOLD_MS + 60, rest.slice(5) + 'a'])).got).toEqual([ESC_KEY, left, '["a"]']);
    expect((await received([ESC, HOLD_MS + 60, release(12, 34).slice(1)])).got).toEqual([ESC_KEY]);
  });

  it('the same text after one second is keys, and so is it without an Esc before it', async () => {
    expect(LATE_MS).toBe(1000);
    const rest = press(12, 34).slice(1);
    expect((await received([ESC, HOLD_MS + LATE_MS + 60, rest])).got).toEqual([ESC_KEY, JSON.stringify([rest])]);
    expect((await received([rest])).got).toEqual([JSON.stringify([rest])]);
  }, 30_000);

  it('other text within the second is keys, also when it only begins like a report, and the rest must come first', async () => {
    expect((await received([ESC, HOLD_MS + 60, '[<tag>'])).got).toEqual([ESC_KEY, '["[<tag>"]']);
    expect((await received([ESC, HOLD_MS + 60, '[<0;3', 'x'])).got).toEqual([ESC_KEY, '["[<0;3"]', '["x"]']);
    const rest = press(12, 34).slice(1);
    expect((await received([ESC, HOLD_MS + 60, 'a', rest])).got).toEqual([ESC_KEY, '["a"]', JSON.stringify([rest])]);
  });
});

describe('m10-1 the switch of the mouse', () => {
  it('is off until it is set, and raw mode alone writes no mouse-on codes', async () => {
    const s = await screen({ mouse: false });
    await s.send(press(3), 'a');
    expect(s.log).toEqual([RAW_ON]);
    expect(s.got).toEqual(['["a"]']);
    await s.close();
  });

  it('off writes the codes and stops the listener, on resumes, and neither touches raw mode or the keys', async () => {
    const s = await screen();
    expect(s.log).toEqual([RAW_ON, MOUSE_ON]);
    await s.send(press(3));
    s.reader.setMouse(false);
    await s.send(press(4), 'a', WHEEL_DOWN);
    expect(s.log).toEqual([RAW_ON, MOUSE_ON, MOUSE_OFF]);
    s.reader.setMouse(true);
    await s.send(press(5));
    expect(s.log).toEqual([RAW_ON, MOUSE_ON, MOUSE_OFF, MOUSE_ON]);
    expect(s.got).toEqual([{ action: 'left', column: 10, row: 3 }, '["a"]', { action: 'left', column: 10, row: 5 }]);
    await s.close();
  });

  it('set by the listener itself, it holds for the next report of the same read', async () => {
    const s = await screen();
    s.reader.once('mouse', () => s.reader.setMouse(false));
    await s.send(press(3) + press(4) + 'a');
    expect(s.got).toEqual([{ action: 'left', column: 10, row: 3 }, '["a"]']);
    await s.close();
  });

  it('outlives the end of raw mode: set meanwhile it writes nothing, and the next raw mode begins with it', async () => {
    const s = await screen();
    await s.close();
    const before = s.log.length;
    s.reader.setMouse(false);
    s.reader.setMouse(true);
    expect(s.log).toHaveLength(before);
    s.reader.setRawMode(true);
    expect(s.log.slice(before)).toEqual([RAW_ON, MOUSE_ON]);
  });
});

describe('m10-1 the way out', () => {
  it('the mouse goes off, a release within the 150 ms is dropped, then raw mode ends', async () => {
    expect(QUIET_MS).toBe(150);
    const s = await screen();
    const from = performance.now();
    s.app.unmount();
    s.app.cleanup();
    expect(s.log).toEqual([RAW_ON, MOUSE_ON, MOUSE_OFF]);
    await s.send(30, release(3).slice(0, 4), release(3).slice(4), 'k');
    expect(s.log).toEqual([RAW_ON, MOUSE_ON, MOUSE_OFF]);
    await s.reader.settled();
    expect(performance.now() - from).toBeGreaterThanOrEqual(QUIET_MS - TIMER_EARLY_MS);
    expect(s.log).toEqual([RAW_ON, MOUSE_ON, MOUSE_OFF, RAW_OFF]);
    expect(s.source.read()).toBeNull();
    expect(s.source.listenerCount('readable')).toBe(0);
    expect(s.got).toEqual([]);
  });

  it('what was held or stood behind the key that quits is dropped too', async () => {
    const s = await screen();
    s.reader.on('mouse', () => s.app.unmount());
    await s.send(press(3) + release(3) + 'k' + ESC, HOLD_MS + 20);
    await s.reader.settled();
    expect(s.got).toEqual([{ action: 'left', column: 10, row: 3 }]);
    s.reader.on('readable', () => { for (let c = s.reader.read(); c !== null; c = s.reader.read()) s.got.push(c); });
    s.reader.setRawMode(true);
    await s.send('n');
    expect(s.got).toEqual([{ action: 'left', column: 10, row: 3 }, 'n']);
  });

  it('raw mode that begins again within the 150 ms does not end, and whoever waited goes on', async () => {
    const s = await screen();
    s.app.unmount();
    const settled = s.reader.settled();
    await tick(30);
    s.reader.setRawMode(true);
    await settled;
    await tick(QUIET_MS + 50);
    expect(s.log).toEqual([RAW_ON, MOUSE_ON, MOUSE_OFF, RAW_ON, MOUSE_ON]);
  });

  // Last: signal-exit fires once in a process.
  it('a signal that ends the process ends raw mode at once, after the mouse', async () => {
    const s = await screen();
    let atKill: string[] = [];
    vi.spyOn(process, 'kill').mockImplementation(() => {
      atKill = [...s.log];
      return true;
    });
    const others = process.listeners('SIGTERM').filter((l) => !String(l).includes('processOk'));
    for (const l of others) process.off('SIGTERM', l);
    process.emit('SIGTERM', 'SIGTERM');
    for (const l of others) process.on('SIGTERM', l);
    expect(atKill).toEqual([RAW_ON, MOUSE_ON, MOUSE_OFF, RAW_OFF]);
  });
});
