/**
 * What a read of the terminal says. A key's name is the character itself (a space is ' ') or one of: enter, esc, tab,
 * shift-tab, up, down, left, right, pageup, pagedown, home, end, backspace, delete, f1 to f12, ctrl-c, ctrl-e, ctrl-g,
 * ctrl-u.
 */
export type InputEvent = { type: 'key'; name: string } | { type: 'paste'; text: string };

/** A read that comes sooner than this after a piece of a paste belongs to that paste, so no key acts in this time. */
export const AFTER_PASTE_MS = 150;
/** How long the start of an escape sequence waits for its rest. */
export const PART_MS = 100;
/** A marked paste whose end mark does not come ends after this long without a read. */
export const LOST_END_MS = 1000;

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

const LETTER_KEYS: Record<string, string | undefined> = {
  A: 'up', B: 'down', C: 'right', D: 'left', a: 'up', b: 'down', c: 'right', d: 'left', H: 'home', F: 'end', Z: 'shift-tab', P: 'f1', Q: 'f2', R: 'f3', S: 'f4',
};
const NUMBER_KEYS: Record<number, string | undefined> = {
  1: 'home', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end',
  11: 'f1', 12: 'f2', 13: 'f3', 14: 'f4', 15: 'f5', 17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12',
};
const LINUX_KEYS: Record<string, string | undefined> = { A: 'f1', B: 'f2', C: 'f3', D: 'f4', E: 'f5' };
const CONTROL_KEYS: Record<string, string | undefined> = {
  '\r': 'enter', '\n': 'enter', '\t': 'tab', '\x7f': 'backspace', '\x08': 'backspace', '\x03': 'ctrl-c', '\x05': 'ctrl-e', '\x07': 'ctrl-g', '\x15': 'ctrl-u',
};

// In order: a Linux console F key, rxvt's Shift form (ESC [ 3 $), CSI, a terminal's answer string, SS3, a sequence cut short, a lone Esc, Alt with a character, text.
const TOKENS = new RegExp([
  '\\x1b\\[\\[(?<linux>[A-E])',
  '\\x1b\\[(?<shifted>\\d+)\\$(?![@-~])',
  '\\x1b\\[\\[?(?<params>[0-?]*)[ -/]*(?<final>[@-~])',
  '\\x1b[\\]PX^_][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)',
  '\\x1bO\\d*(?<ss3>[@-~])',
  '\\x1b(?:\\[\\[?[0-?]*[ -/]*|O\\d*)(?=[\\x00-\\x1f\\x7f-\\u{10ffff}]|$)',
  '(?<esc>\\x1b)(?=[\\x1b\\x03]|$)',
  '\\x1b[^]',
  '(?<text>[^\\x1b]+)',
].join('|'), 'gu');
const UNFINISHED = /\x1b(?!\[\d+\$$)(?:\[\[?[0-?]*[ -/]*|O\d*)$/;
const NOT_PRINTABLE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;
const LINE_ENDS = /^\t*(?:[\r\n]\t*){2,}$/;

type Token = Record<string, string | undefined>;

const tokensOf = (s: string): Token[] => [...s.matchAll(TOKENS)].map((m) => m.groups ?? {});
const printable = (s: string): string => s.replace(NOT_PRINTABLE, '');
const textOf = (tokens: Token[]): string => tokens.map((t) => printable(t.text ?? '')).join('');

function sequenceKey(t: Token): string | undefined {
  if (t.linux) return LINUX_KEYS[t.linux];
  if (t.shifted) return NUMBER_KEYS[Number(t.shifted)];
  if (t.ss3) return LETTER_KEYS[t.ss3];
  if (t.esc) return 'esc';
  if (!t.final) return undefined;
  if (/[~^@]/.test(t.final)) return /^\d+(;\d+)?$/.test(t.params ?? '') ? NUMBER_KEYS[parseInt(t.params ?? '', 10)] : undefined;
  return /^(1;)?\d*$/.test(t.params ?? '') ? LETTER_KEYS[t.final] : undefined;
}

function keysOf(t: Token): InputEvent[] {
  const names = t.text ? Array.from(t.text, (c) => CONTROL_KEYS[c] ?? printable(c)) : [sequenceKey(t)];
  return names.flatMap((name) => (name ? [{ type: 'key' as const, name }] : []));
}

/**
 * Turns the terminal's reads into keys and pastes. Each call of `read()` takes one whole read of the terminal, with the
 * mouse reports cut out. A read that is a lone ESC is the Esc key: the mouse reader has already waited for a longer
 * sequence.
 *
 * It has no timer. After each read the caller asks `wait()`; when that is a number and no other read comes within so
 * many milliseconds, it calls `flush()`. `now` is in milliseconds, from a clock that only goes forward.
 */
export class InputReader {
  /** The paste so far as it was read, sequences and marks included, or null when there is none. */
  private paste: string | null = null;
  /** Whether that paste has a start mark and its end mark has not come. */
  private open = false;
  /** The one key that the last read held when it was taken into a paste: a key held down goes on being held then. */
  swallowed: string | null = null;
  /** The start of an escape sequence at the end of the last read. */
  private part = '';
  private at = -Infinity;
  private pasteAt = -Infinity;

  read(data: string, now: number): InputEvent[] {
    const due = this.wait();
    const out = due !== null && now - this.at >= due ? this.flush(now) : [];
    this.swallowed = null;
    if (!data) return out;
    this.at = now;
    const all = this.part + data;
    this.part = '';
    if (this.paste !== null || this.afterPaste(now)) {
      this.hold(data, now);
      return out;
    }
    const tokens = tokensOf(all);
    const text = textOf(tokens);
    if (all.includes(PASTE_START) || Array.from(text).length > 1 || (text && text !== data) || LINE_ENDS.test(data)) {
      this.hold(all, now);
      return out;
    }
    this.part = UNFINISHED.exec(all)?.[0] ?? '';
    return [...out, ...tokens.flatMap(keysOf)];
  }

  /** The milliseconds after the last read at which `flush()` is due, or null when nothing is held. */
  wait(): number | null {
    if (this.paste !== null) return this.open ? LOST_END_MS : AFTER_PASTE_MS;
    return this.part ? PART_MS : null;
  }

  /** Gives the paste that was held for a next read that did not come. */
  flush(now: number): InputEvent[] {
    const text = textOf(tokensOf(this.paste ?? ''));
    if (this.open) this.pasteAt = now;
    this.paste = null;
    this.open = false;
    this.part = '';
    return text ? [{ type: 'paste', text }] : [];
  }

  /** Whether a piece of a paste came so short a time ago that a key, or a click, may still belong to it. */
  afterPaste(now: number): boolean {
    return now - this.pasteAt < AFTER_PASTE_MS;
  }

  private hold(data: string, now: number): void {
    const names = new Set(tokensOf(data).flatMap(keysOf).map((e) => (e.type === 'key' ? e.name : '')));
    this.swallowed = names.size === 1 ? [...names][0] : null;
    const before = this.paste ?? '';
    // A mark may be cut between two reads.
    const marks = before.slice(1 - PASTE_START.length) + data;
    const start = marks.lastIndexOf(PASTE_START);
    const end = marks.lastIndexOf(PASTE_END);
    if (start !== end) this.open = start > end;
    // The mouse reader found no sequence after a lone ESC, so it must not take the next read's first character with it.
    this.paste = data === '\x1b' && !this.open ? before : before + data;
    this.pasteAt = now;
  }
}
