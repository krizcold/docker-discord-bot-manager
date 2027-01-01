import { afterEach, describe, expect, it } from 'vitest';
import type { InputEvent } from '../../src/cli/tui/input';
import { AFTER_PASTE_MS } from '../../src/cli/tui/input';
import { keyLabel, type Control, type Ui } from '../../src/cli/tui/ui';
import { OneManager } from './one-manager';
import { endPrograms, type Program, type Size, startProgram, Terminal, tick } from './one-terminal';
import { pollUntil } from './wait';

export const SIZES: Size[] = [[120, 50], [80, 24]];
export type How = 'clicks' | 'keys';

/** What a terminal sends for each key, by the names of src/cli/tui/input.ts; a character is sent as itself. */
const BYTES: Record<string, string | undefined> = {
  enter: '\r', esc: '\x1b', tab: '\t', 'shift-tab': '\x1b[Z', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', home: '\x1b[H', end: '\x1b[F',
  pageup: '\x1b[5~', pagedown: '\x1b[6~', delete: '\x1b[3~', backspace: '\x7f', ' ': ' ', 'ctrl-c': '\x03', 'ctrl-e': '\x05', 'ctrl-g': '\x07', 'ctrl-u': '\x15',
  f1: '\x1bOP', f2: '\x1bOQ', f3: '\x1bOR', f4: '\x1bOS', f5: '\x1b[15~', f6: '\x1b[17~', f7: '\x1b[18~', f8: '\x1b[19~', f9: '\x1b[20~', f10: '\x1b[21~', f11: '\x1b[23~', f12: '\x1b[24~',
};
/** The keys that Help names for going from one button to the next and pressing it; a frame shows them by its mark of the focus. */
const FOCUS_KEYS = ['tab', 'shift-tab', 'up', 'down', 'left', 'right', 'enter', ' '];
/** The keys that the screen hears over a box too, where their buttons take no click. */
const PROGRAM_KEYS = ['f2', 'f4'];
const PAUSED = 'Press any key to go on.';

const keyNamed = (label: string) => Object.keys(BYTES).find((name) => keyLabel(name) === label) ?? label.toLowerCase();
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface Button { label: string; key: string }

/** One person at the program: each press goes in as the bytes of a click or a key, and what the screen does not offer is refused. */
export class Walker {
  constructor(readonly program: Program, readonly how: How) {}

  get ui(): Ui {
    return this.program.session.one!.ui;
  }

  text(): string {
    return this.program.terminal.text();
  }

  /** Presses the button or the line with this text: by a click on it, or by its key, or with Tab and Enter when it shows none. */
  async press(text: string): Promise<void> {
    if (this.how === 'clicks') return this.click(text);
    // The window can still show the frame before the last one, and its texts stand on other controls by now.
    await this.settle();
    const found = this.controlAt(text);
    const key = this.buttons().find((b) => b.label === text || `${b.label} (${keyLabel(b.key)})` === text)?.key;
    if (key) return this.key(key);
    const count = this.controls().length;
    for (let i = 0; this.ui.focused !== found && i < count; i++) await this.key('tab');
    if (this.ui.focused !== found) throw this.refusal(`Tab does not reach "${text}"`);
    await this.key('enter');
  }

  async click(text: string): Promise<void> {
    const { terminal } = this.program;
    if (!terminal.mouse) throw this.refusal(`The mouse is off, so "${text}" takes no click`);
    this.placeOf(text);
    // Clicks wait after a box opened or closed, after news that moved a control and after a paste, and until the terminal has said its size.
    await pollUntil(() => performance.now() >= Math.max(this.ui.clicksFrom, (this.program.session.one as unknown as { clicksWaitTo: number }).clicksWaitTo));
    await this.settle();
    let at = this.placeOf(text);
    await pollUntil(() => {
      at = this.placeOf(text);
      return !this.ui.moved(at.x, at.y, performance.now());
    });
    await this.send(`\x1b[<0;${at.x + 1};${at.y + 1}M\x1b[<0;${at.x + 1};${at.y + 1}m`);
  }

  /** Turns the wheel one step over a text. */
  async wheel(text: string, dir: 'up' | 'down'): Promise<void> {
    if (!this.program.terminal.mouse) throw this.refusal(`The mouse is off, so the wheel does nothing over "${text}"`);
    const at = this.placeOf(text);
    await this.send(`\x1b[<${dir === 'up' ? 64 : 65};${at.x + 1};${at.y + 1}M`);
  }

  async key(name: string): Promise<void> {
    if (!this.offers(name)) throw this.refusal(`The frame does not show the key ${keyLabel(name)}`);
    await this.send(BYTES[name] ?? name);
  }

  /** Pastes into the field in focus. */
  async paste(text: string): Promise<void> {
    if (!this.ui.typing) throw this.refusal(`No field is in focus to paste "${text}" into`);
    await this.send(text.length > 1 ? text : `\x1b[200~${text}\x1b[201~`);
    await tick(AFTER_PASTE_MS + 20);
  }

  /** Types into the field in focus, a key at a time. */
  async type(text: string): Promise<void> {
    if (!this.ui.typing) throw this.refusal(`No field is in focus to type "${text}" into`);
    for (const c of text) await this.send(c);
  }

  /** Waits until the window shows a text. */
  async see(text: string): Promise<void> {
    await this.program.until(text);
    await this.settle();
  }

  async gone(text: string): Promise<void> {
    await this.program.until(() => !this.text().includes(text));
    await this.settle();
  }

  /** The buttons with a key that take a press in this frame. */
  buttons(): Button[] {
    if (!this.shows()) return [];
    return this.program.terminal.lines().flatMap((line, y) => [...line.matchAll(/([^\s[\]<>()][^[\]<>()]*) \(([^()]+)\)/g)]
      .map((m) => ({ label: this.pressable(m[1], m.index, y), key: keyNamed(m[2]) })))
      .filter((b) => b.label);
  }

  /** The end of a text that a click presses: a main button has no bracket, so what stands left of it runs into its label, as does the line that a heading stands on. */
  private pressable(text: string, x: number, y: number): string {
    let from = text.length;
    while (from > 0 && this.ui.takesClick(x + from - 1, y)) from--;
    return text.slice(from).replace(/^[-+\u2500 ]+/, '').trim();
  }

  /** Waits until the window shows what the screen last drew. */
  async settle(): Promise<void> {
    if (!this.shows()) {
      for (let last = ''; last !== this.text();) {
        last = this.text();
        await tick(100);
      }
      return;
    }
    await pollUntil(() => !this.shows() || this.ui.canvas.plainRows().every((row, y) => row.trimEnd() === this.program.terminal.lines()[y]))
      .catch(() => { throw new Error(`the window never showed what the screen drew:\n${this.text()}`); });
  }

  /** Whether the one screen is the one that shows. */
  private shows(): boolean {
    const { state, session } = this.program;
    return !state.ended && !!session.one && (session.one as unknown as { hooks: unknown }).hooks !== null;
  }

  private controls(): Array<Control & { id: string }> {
    return (this.ui as unknown as { order: Array<Control & { id: string }> }).order;
  }

  /** Where a click on the text presses something, the first such place. */
  private placeOf(text: string): { x: number; y: number } {
    if (!this.shows()) throw this.refusal('The one screen does not show');
    const lines = this.program.terminal.lines();
    const places = lines.flatMap((line, y) => [...line.matchAll(new RegExp(escaped(text), 'g'))].map((m) => ({ x: m.index + Math.floor(text.length / 2), y })));
    if (!places.length) throw this.refusal(`Nothing shows "${text}"`);
    const at = places.find((p) => this.ui.takesClick(p.x, p.y));
    if (!at) throw this.refusal(`"${text}" is not on a control`);
    return at;
  }

  private controlAt(text: string): string | undefined {
    const { x, y } = this.placeOf(text);
    return this.controls().filter((c) => x >= c.x && x < c.x + c.w && y >= c.y && y < c.y + c.h).at(-1)?.id;
  }

  /** A key counts as shown on a button that takes a press, as a word in a text, or by the mark of the focus. */
  private offers(name: string): boolean {
    if (!this.shows()) return false;
    const text = this.text();
    if (text.includes(PAUSED)) return true;
    if (this.buttons().some((b) => b.key === name)) return true;
    const label = keyLabel(name);
    if (text.includes(`(${label})`)) return PROGRAM_KEYS.includes(name);
    if (FOCUS_KEYS.includes(name) && this.ui.focused !== undefined) return true;
    return label.length > 1 && new RegExp(`(?<![\\w+])${escaped(label)}(?![\\w+])`).test(text);
  }

  /** Writes the bytes and waits until the screen has acted on them and the window shows it. */
  private async send(bytes: string): Promise<void> {
    const { ui, program } = this;
    const frame = ui.frame;
    const paused = this.text().includes(PAUSED);
    let handled = false;
    const handle = ui.handle;
    ui.handle = (event: InputEvent | Parameters<Ui['handle']>[0], now: number, act?: () => void) => {
      handle.call(ui, event, now, act);
      handled = true;
    };
    try {
      program.terminal.input.write(bytes);
      await pollUntil(() => handled || !this.shows() || (paused && ui.frame !== frame)).catch(() => { throw new Error(`the screen never took ${JSON.stringify(bytes)}:\n${this.text()}`); });
    } finally {
      delete (ui as Partial<Ui>).handle;
    }
    await this.settle();
  }

  private refusal(why: string): Error {
    return new Error(`${why}:\n${this.text()}`);
  }
}

export interface Walk {
  /** What the person wants to do, as the name of the case. */
  goal: string;
  /** What the first frame shows. */
  start: string;
  /** Gives back the walker of the last program, when the walk starts it again. */
  steps: (w: Walker, manager: OneManager) => Promise<Walker | void>;
  /** What the window shows when the goal is reached. */
  end: string;
  manager?: () => OneManager;
}

/** Starts the one screen for one person. */
export async function startWalker(how: How, size: Size, manager = new OneManager()): Promise<Walker> {
  const program = await startProgram(manager.client, { terminal: new Terminal(size), newScreen: true });
  await program.until(() => manager.requests.some((r) => r.path === '/api/manager/terminal-options') && program.terminal.mouse);
  const w = new Walker(program, how);
  await tick(60);
  await w.settle();
  return w;
}

export async function runWalk(walk: Walk, how: How, size: Size): Promise<void> {
  const manager = walk.manager?.() ?? new OneManager();
  const w = await startWalker(how, size, manager);
  if (!w.text().includes(walk.start)) throw new Error(`the walk does not start where it says, at "${walk.start}":\n${w.text()}`);
  const last = (await walk.steps(w, manager)) ?? w;
  await last.see(walk.end);
  expect(last.ui.problems).toEqual([]);
}

/** The cases of a walk: by clicks and by keys, in a big and in the smallest window. */
export function walkCases(walk: Walk): void {
  describe(`a walk: ${walk.goal}`, () => {
    afterEach(endPrograms);
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) it(`by ${how} at ${size.join(' by ')}`, () => runWalk(walk, how, size));
  });
}
