import { expect } from 'vitest';
import type { Client } from '../../src/cli/client';
import { MOVED_HOLD_MS, MOVED_TEXT } from '../../src/cli/tui/ui';
import { madeUp, type MadeUpBot, OneManager } from './one-manager';
import { type Size, tick } from './one-terminal';
import { type How, startWalker, Walker } from './one-walk';
import { pollUntil } from './wait';

export const BIG: Size = [120, 50];
export const SMALL: Size = [80, 24];
/** Without a dev site, so that the first line of a bot names what the case is about. */
export const FINE = { devSite: undefined };
export const SECRET = 'a-secret-that-nobody-may-see-0123456789';

export const community = (over: Partial<MadeUpBot> = {}) => madeUp('community', 'Community Bot', { ...over, list: { ...FINE, ...over.list } });

export function world(bots: MadeUpBot[] = [community()]): OneManager {
  return new OneManager({ bots, options: { borders: 'ascii' } });
}

/** The program on the first bot, with its settings read. */
export async function home(size: Size, manager: OneManager, how: How = 'keys'): Promise<Walker> {
  const w = await startWalker(how, size, manager);
  await pollUntil(() => w.program.session.list.readAt !== null);
  while (w.program.session.one!.chosen !== manager.bots[0].id) await send(w, '\x1b[A');
  await tick(350);
  await w.see('Discord token');
  return w;
}

/** Writes a key also where the frame does not show it. */
export async function send(w: Walker, bytes: string): Promise<void> {
  w.program.terminal.input.write(bytes);
  await tick(60);
  await w.settle();
}

/** The columns between the borders of a form. */
const FORM_INNER = 74;
/** The whole window as one line without borders, so that a sentence is found over the ends of its rows. Of a row with a form it takes the form, else the longest part. */
export const flat = (w: Walker) => w.program.terminal.lines().map((l) => {
  const parts = (l.includes('||') ? l.slice(l.indexOf('||') + 2) : l).split('|');
  return parts.find((part) => part.length === FORM_INNER) ?? parts.reduce((a, b) => (b.trim().length > a.trim().length ? b : a), '');
}).join(' ').replace(/\s+/g, ' ');
export const says = (w: Walker, text: string) => w.program.until(() => flat(w).includes(text)).catch(() => { throw new Error(`never said "${text}":\n${w.text()}`); }).then(() => w.settle());

export const noKeyTwice = (w: Walker) => {
  const keys = w.buttons().map((b) => b.key);
  expect(keys, w.text()).toEqual([...new Set(keys)]);
  expect(w.ui.problems).toEqual([]);
};

/** Presses a button that saves, once it has these words: what it does to the bot stands on it only after the manager has told that. */
export const pressSave = (w: Walker, label: string) => w.see(label).then(() => w.press(label));

/** The marks of the saves that were sent, in order. */
export const marks = (manager: OneManager) => savesOf(manager).map((body) => body.request);
const savesOf = (manager: OneManager) => manager.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/changes')).map((r) => r.body as { request?: string });
/** The bodies of the saves that were sent, in order, without their marks. */
export const saves = (manager: OneManager): unknown[] => savesOf(manager).map(({ request: _request, ...body }) => body);

/** Opens the line of a setting: by a click on it, or with the arrows and its key. */
export async function openRow(w: Walker, name: string): Promise<void> {
  if (w.how === 'clicks') return w.press(name);
  await chooseRow(w, name);
  await w.key('c');
}

export async function chooseRow(w: Walker, name: string): Promise<void> {
  await send(w, '2');
  await send(w, '\x1b[H');
  for (let i = 0; !w.text().includes(`> ${name}`); i++) {
    if (i > 20) throw new Error(`no line ${name}:\n${w.text()}`);
    await w.key('down');
  }
}

/** Empties the field in focus and pastes. */
export async function enter(w: Walker, text: string): Promise<void> {
  await send(w, '\x15');
  await w.paste(text);
}

/** Holds back what the manager says of a save, or to the requests with this path, until the returned function is called. */
export function holdChecks({ client }: OneManager, held = /\/changes\/check$/): () => void {
  const { request } = client;
  let go = () => {};
  const gate = new Promise<void>((resolve) => { go = resolve; });
  client.request = (async (method, path, opts) => {
    if (held.test(path)) await gate;
    return request(method, path, opts);
  }) as Client['request'];
  return go;
}

export interface Place { from: number; to: number; row: number }
/** The first and the last column and the row of each control whose id fits, in the order in which they are drawn. */
export const places = (w: Walker, ids: RegExp): Record<string, Place> => Object.fromEntries(w.ui.layout.split('\n').flatMap((line) => {
  const [, id, x, y, cells] = /^(.*) (\d+) (\d+) (\d+) \d+$/.exec(line)!;
  return ids.test(id) ? [[id, { from: Number(x), to: Number(x) + Number(cells) - 1, row: Number(y) }]] : [];
}));

/** Clicks on a cell of the window, whatever stands there, once a click on it is taken. */
export async function clickCell(w: Walker, column: number, row: number): Promise<void> {
  await pollUntil(() => performance.now() >= w.ui.clicksFrom && !w.ui.moved(column, row, performance.now()));
  await clickNow(w, column, row);
}
export const clickNow = (w: Walker, column: number, row: number) => send(w, `\x1b[<0;${column + 1};${row + 1}M\x1b[<0;${column + 1};${row + 1}m`);

/** Stops the clock by which the screen takes clicks, later than all that was drawn so far, so that a slow machine changes nothing; the returned function moves it on. */
export function stopClock(w: Walker): (ms: number) => void {
  const one = w.program.session.one as unknown as { now: () => number };
  let at = performance.now() + 2 * MOVED_HOLD_MS;
  one.now = () => at;
  return (ms) => { at += ms; };
}

/** Clicks on a cell 100 ms after news put something else there, which does nothing but tell that, and again after the time in which it is not taken. */
export async function clickMoved(w: Walker, pass: (ms: number) => void, column: number, row: number, state: () => unknown): Promise<void> {
  const before = [state(), w.ui.focused];
  pass(100);
  await clickNow(w, column, row);
  expect(w.text()).toContain(MOVED_TEXT);
  expect([state(), w.ui.focused]).toEqual(before);
  pass(MOVED_HOLD_MS);
  await clickNow(w, column, row);
  expect(w.text()).not.toContain(MOVED_TEXT);
}
/** The control that stands at a cell of the last frame. */
export const ownerAt = (w: Walker, column: number, row: number) => w.ui.layout.split('\n').map((line) => /^(.*) (\d+) (\d+) (\d+) (\d+)$/.exec(line)!)
  .filter(([, , x, y, cells, rows]) => row >= Number(y) && row < Number(y) + Number(rows) && column >= Number(x) && column < Number(x) + Number(cells)).at(-1)?.[1];

/** Whether the secret was never written to the window. */
export const neverShown = (w: Walker, secret: string) => expect(w.program.terminal.log.join('')).not.toContain(secret);
