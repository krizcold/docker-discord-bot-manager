import { describe, expect, it } from 'vitest';
import { InputEvent, InputReader } from '../../src/cli/tui/input';

const START = '\x1b[200~';
const END = '\x1b[201~';
const SECRET = 'made-up_Secret.0123456789-ABCDEFGHIJKLMNOPQRS';

const named = (events: InputEvent[]) => events.map((e) => (e.type === 'key' ? e.name : `paste:${e.text}`));

/** Gives each [time, data] pair to one reader and flushes when its own wait has passed, as the caller's timer would. */
function events(...reads: Array<[number, string]>): string[] {
  const r = new InputReader();
  const out: string[] = [];
  let at = 0;
  const idle = (now: number) => {
    const due = r.wait();
    if (due === null || now - at < due) return;
    out.push(...named(r.flush(at + due)));
    expect(r.wait()).toBeNull();
  };
  for (const [time, data] of reads) {
    idle(time);
    out.push(...named(r.read(data, time)));
    at = time;
  }
  idle(at + 5000);
  return out;
}

const pieces = (text: string, size: number) => text.match(new RegExp(`[^]{1,${size}}`, 'g')) ?? [];

describe('m10-3 the keys', () => {
  const CSI = '\x1b[';
  const SS3 = '\x1bO';
  const forms: Record<string, string[]> = {
    a: ['a'], Z: ['Z'], 7: ['7'], ' ': [' '], _: ['_'], '\u00e9': ['\u00e9'], '\u{1f600}': ['\u{1f600}'],
    enter: ['\r', '\n'], esc: ['\x1b'], tab: ['\t'], 'shift-tab': [`${CSI}Z`], backspace: ['\x7f', '\x08'],
    delete: [`${CSI}3~`, `${CSI}3;5~`, `${CSI}3$`, `${CSI}3^`],
    up: [`${CSI}A`, `${SS3}A`, `${CSI}1;5A`, `${CSI}a`, `${SS3}a`, `${SS3}5A`],
    down: [`${CSI}B`, `${SS3}B`, `${CSI}1;2B`, `${CSI}b`, `${SS3}b`],
    right: [`${CSI}C`, `${SS3}C`, `${CSI}1;5C`, `${CSI}c`, `${SS3}c`],
    left: [`${CSI}D`, `${SS3}D`, `${CSI}1;5D`, `${CSI}d`, `${SS3}d`],
    home: [`${CSI}H`, `${SS3}H`, `${CSI}1~`, `${CSI}7~`, `${CSI}7$`, `${CSI}7^`, `${CSI}1;5H`],
    end: [`${CSI}F`, `${SS3}F`, `${CSI}4~`, `${CSI}8~`, `${CSI}8$`, `${CSI}8^`, `${CSI}1;5F`],
    pageup: [`${CSI}5~`, `${CSI}[5~`, `${CSI}5$`, `${CSI}5^`, `${CSI}5;5~`],
    pagedown: [`${CSI}6~`, `${CSI}[6~`, `${CSI}6$`, `${CSI}6^`, `${CSI}6;5~`],
    f1: [`${SS3}P`, `${CSI}11~`, `${CSI}[A`, `${CSI}P`, `${CSI}1;2P`], f2: [`${SS3}Q`, `${CSI}12~`, `${CSI}[B`, `${CSI}Q`],
    f3: [`${SS3}R`, `${CSI}13~`, `${CSI}[C`, `${CSI}R`], f4: [`${SS3}S`, `${CSI}14~`, `${CSI}[D`, `${CSI}S`],
    f5: [`${CSI}15~`, `${CSI}[E`, `${CSI}15;2~`], f6: [`${CSI}17~`], f7: [`${CSI}18~`], f8: [`${CSI}19~`], f9: [`${CSI}20~`],
    f10: [`${CSI}21~`], f11: [`${CSI}23~`], f12: [`${CSI}24~`],
    'ctrl-c': ['\x03'], 'ctrl-e': ['\x05'], 'ctrl-g': ['\x07'], 'ctrl-u': ['\x15'],
  };
  for (const [name, reads] of Object.entries(forms)) {
    it(`${JSON.stringify(name)} in ${reads.length} form(s)`, () => {
      for (const data of reads) expect(events([0, data]), JSON.stringify(data)).toEqual([name]);
    });
  }

  it('gives every key at once, a character too', () => {
    const r = new InputReader();
    for (const [data, name] of [['\x1b', 'esc'], ['\r', 'enter'], ['q', 'q'], ['q', 'q'], ['\x1b[B', 'down']]) {
      expect(named(r.read(data, 0))).toEqual([name]);
      expect(r.wait()).toBeNull();
    }
    expect(r.flush(27)).toEqual([]);
  });

  it('gives a character and the key of the next read, however close they come', () => {
    expect(events([0, 'q'], [5, '\x1b[B'])).toEqual(['q', 'down']);
    expect(events([0, 'q'], [5, '\x03'])).toEqual(['q', 'ctrl-c']);
    expect(events([0, 'a'], [1, 'b'])).toEqual(['a', 'b']);
    expect(events([0, 'a'], [1, '\x1b[15~'])).toEqual(['a', 'f5']);
    expect(events([0, 'a'], [5, '\x1b[1'], [5, '5~'])).toEqual(['a', 'f5']);
  });

  it('reads several keys that come in one read', () => {
    expect(events([0, '\x1b[A\x1b[A'])).toEqual(['up', 'up']);
    expect(events([0, '\x1b[A\x1b[A\x1b[15~'])).toEqual(['up', 'up', 'f5']);
    expect(events([0, '\x1b[B\r'])).toEqual(['down', 'enter']);
    expect(events([0, '\x03\x03'])).toEqual(['ctrl-c', 'ctrl-c']);
    expect(events([0, '\x7f\x7f'])).toEqual(['backspace', 'backspace']);
    expect(events([0, '\x1b\x1b[A'])).toEqual(['esc', 'up']);
    expect(events([0, '\x1b\x03'])).toEqual(['esc', 'ctrl-c']);
  });

  it('gives a control key and an Enter that come in one read', () => {
    expect(events([0, '\x03\r'])).toEqual(['ctrl-c', 'enter']);
    expect(events([0, '\x7f\r'])).toEqual(['backspace', 'enter']);
    expect(events([0, '\x15\r'])).toEqual(['ctrl-u', 'enter']);
    expect(events([0, '\t\r'])).toEqual(['tab', 'enter']);
    expect(events([0, '\r\x03'])).toEqual(['enter', 'ctrl-c']);
    expect(events([0, '\x1b[B\x03\r'])).toEqual(['down', 'ctrl-c', 'enter']);
    expect(events([0, 'q'], [5, '\x7f\r'])).toEqual(['q', 'backspace', 'enter']);
    expect(events([0, '\x03\r'], [30, '\r'])).toEqual(['ctrl-c', 'enter', 'enter']);
    expect(events([0, 'ab'], [150, '\x03\r'])).toEqual(['paste:ab', 'ctrl-c', 'enter']);
  });

  it('joins a sequence that was cut between two reads', () => {
    expect(events([0, '\x1b['], [10, 'B'])).toEqual(['down']);
    expect(events([0, '\x1b[1'], [10, '5~'], [20, '\r'])).toEqual(['f5', 'enter']);
    expect(events([0, '\x1b[A\x1b[1'], [10, '5~'])).toEqual(['up', 'f5']);
    expect(events([0, '\x1bO'], [10, 'Q'])).toEqual(['f2']);
    expect(events([0, '\x1b[['], [10, 'A'])).toEqual(['f1']);
  });

  it('gives nothing for a sequence it does not know and keeps the keys after it', () => {
    const unknown = ['\x1b[2~', '\x1b[99~', '\x1b[I', '\x1b[24;80R', '\x1b[?1;2c', '\x1b[4;1$y', '\x1bOM', '\x1bx', '\x1b[201~', '\x1b]0;a title\x07'];
    for (const data of unknown) {
      expect(events([0, `${data}\r`]), JSON.stringify(data)).toEqual(['enter']);
      expect(events([0, `${data}q`]), JSON.stringify(data)).toEqual(['paste:q']);
    }
    for (const data of [...unknown, '\x00', '\x01', '\x9b']) {
      expect(events([0, data]), JSON.stringify(data)).toEqual([]);
      expect(events([0, data], [1, '\x1b[B'], [2, 'q']), JSON.stringify(data)).toEqual(['down', 'q']);
    }
  });

  it('gives nothing for Alt with a character, Enter or Backspace', () => {
    for (const data of ['\x1bx', '\x1b\r', '\x1b\x7f', '\x1b\x08']) expect(events([0, data]), JSON.stringify(data)).toEqual([]);
  });

  it('drops the start of a sequence whose rest does not come, and the next key acts', () => {
    expect(events([0, '\x1b['], [100, 'B'])).toEqual(['B']);
    expect(events([0, '\x1b[1'], [10, '\r'])).toEqual(['enter']);
    expect(events([0, '\x1b['], [10, '\x1b[A'])).toEqual(['up']);
    expect(events([0, '\x1b['], [10, '\u00e9'])).toEqual(['\u00e9']);
    for (const start of ['\x1b[1', '\x1b[1;5', '\x1b[[', '\x1bO']) {
      for (const key of ['\u00e9', '\u20ac', '\u{1f600}']) expect(events([0, start], [10, key]), JSON.stringify(start + key)).toEqual([key]);
    }
  });
});

describe('m10-3 the pastes', () => {
  it('takes two printable characters in one read as a paste, and one as a key', () => {
    expect(events([0, 'ab'])).toEqual(['paste:ab']);
    expect(events([0, 'a'])).toEqual(['a']);
    expect(events([0, 'a'], [100, 'b'])).toEqual(['a', 'b']);
  });

  it('takes one printable character with anything else in its read as a paste, and presses nothing', () => {
    const reads = ['a\x1b[15~', 'a\x1b[B', 'a\t', 'a\r', 'a\n', 'a\x03', 'a\x1b', 'a\x00', '\x1b[15~a', '\ta', '\ra', '\x7f\x7fa', '\x1b[15~\x03a'];
    for (const data of reads) expect(events([0, data]), JSON.stringify(data)).toEqual(['paste:a']);
    expect(events([0, 'a\x1b[1'], [10, '5~'], [200, '\r'])).toEqual(['paste:a', 'enter']);
  });

  it('presses nothing for a sequence at the start, in the middle or at the end of a paste', () => {
    expect(events([0, '\x1b[15~ab'])).toEqual(['paste:ab']);
    expect(events([0, '\x1b[Bab'])).toEqual(['paste:ab']);
    expect(events([0, 'a\x1b[15~b'])).toEqual(['paste:ab']);
    expect(events([0, 'a\x1b[Bb'])).toEqual(['paste:ab']);
    expect(events([0, 'ab\x1b[15~'])).toEqual(['paste:ab']);
    expect(events([0, 'a\x03\x1b\x1bOPb\r'])).toEqual(['paste:ab']);
  });

  it('joins a 45 character secret in pieces of 16 with the line end alone in the last, and presses nothing', () => {
    expect(SECRET.length).toBe(45);
    for (const gap of [0, 5, 24, 149]) {
      const reads = [...pieces(SECRET, 16), '\r'].map((p, i): [number, string] => [i * gap, p]);
      expect(reads).toHaveLength(4);
      expect(events(...reads)).toEqual([`paste:${SECRET}`]);
    }
    const marked = pieces(`${START}${SECRET}\r\n${END}`, 16).map((p, i): [number, string] => [i * 200, p]);
    expect(events(...marked)).toEqual([`paste:${SECRET}`]);
  });

  it('joins a 45 character secret whose third read is a lone character', () => {
    const reads = [SECRET.slice(0, 16), SECRET.slice(16, 32), SECRET.slice(32, 33), SECRET.slice(33)];
    expect(reads.map((r) => r.length)).toEqual([16, 16, 1, 12]);
    for (const gap of [0, 5, 149]) expect(events(...reads.map((p, i): [number, string] => [i * gap, p]))).toEqual([`paste:${SECRET}`]);
  });

  it('drops the line ends of a paste, wherever a read cuts it', () => {
    expect(events([0, 'made\r\n-\nup\r'])).toEqual(['paste:made-up']);
    expect(events([0, 's\r'])).toEqual(['paste:s']);
    expect(events([0, 'se'], [10, 'cret\r'])).toEqual(['paste:secret']);
    expect(events([0, 'se'], [10, '\r'])).toEqual(['paste:se']);
    expect(events([0, '\r\n\r\n'])).toEqual([]);
    expect(events([0, 'ab\u2028cd'])).toEqual(['paste:abcd']);
  });

  it('keeps Enter and Tab silent for 150 ms after a paste, and then they act', () => {
    for (const paste of ['made-up', `${START}made-up${END}`]) {
      expect(events([0, paste], [149, '\r'])).toEqual(['paste:made-up']);
      expect(events([0, paste], [149, '\t'])).toEqual(['paste:made-up']);
      expect(events([0, paste], [150, '\r'])).toEqual(['paste:made-up', 'enter']);
    }
    expect(events([0, 'made'], [100, '\r'], [249, '\r'], [399, '\r'])).toEqual(['paste:made', 'enter']);
    const r = new InputReader();
    expect(r.afterPaste(0)).toBe(false);
    r.read('made-up', 1000);
    expect(r.wait()).toBe(150);
    expect([r.afterPaste(1149), r.afterPaste(1150)]).toEqual([true, false]);
    expect(named(r.flush(1150))).toEqual(['paste:made-up']);
    expect(r.afterPaste(1150)).toBe(false);
    r.read('made', 2000);
    r.read('-up', 2100);
    expect([r.afterPaste(2249), r.afterPaste(2250)]).toEqual([true, false]);
  });

  it('takes every read within 150 ms of a piece into the paste, and hears the same read as a key after it', () => {
    const keys: Array<[string, string]> = [['\x1b[15~', 'f5'], ['\x1b[B', 'down'], ['\x1b[Z', 'shift-tab'], ['\x03', 'ctrl-c'], ['\x1b', 'esc'], ['\r', 'enter']];
    for (const [data, name] of keys) {
      for (const at of [5, 149]) expect(events([0, 'ab'], [at, data]), JSON.stringify(data)).toEqual(['paste:ab']);
      expect(events([0, 'ab'], [150, data]), JSON.stringify(data)).toEqual(['paste:ab', name]);
    }
    expect(events([0, 'made'], [40, '-'], [80, '\r'], [120, 'up\r'])).toEqual(['paste:made-up']);
    expect(events([0, 'ab'], [150, 'c'])).toEqual(['paste:ab', 'c']);
    expect(events([0, 'ab'], [40, '\x1b[15~\x03c'])).toEqual(['paste:abc']);
  });

  it('names the one key of a read that it takes into a paste, and no other', () => {
    const r = new InputReader();
    const swallowed = (data: string, now: number) => {
      r.read(data, now);
      return r.swallowed;
    };
    expect(swallowed('y', 0)).toBeNull();
    expect(swallowed('made-up', 100)).toBeNull();
    expect(swallowed('y', 200)).toBe('y');
    expect(swallowed('yy', 300)).toBe('y');
    expect(swallowed('\x1b[B', 400)).toBe('down');
    expect(swallowed('y\r', 500)).toBeNull();
    expect(swallowed('y', 900)).toBeNull();
    expect(swallowed('', 901)).toBeNull();
  });

  it('gives the paste before the next key, also when the caller was late to flush', () => {
    const r = new InputReader();
    expect(r.read('ab', 0)).toEqual([]);
    expect(named(r.read('\x1b[B', 300))).toEqual(['paste:ab', 'down']);
    expect(r.wait()).toBeNull();
  });

  it('does not count a read that held only mouse reports', () => {
    expect(events([0, 'ab'], [100, ''], [150, '\r'])).toEqual(['paste:ab', 'enter']);
    expect(events([0, ''])).toEqual([]);
  });

  it('gives only the printable text of a paste with control bytes and sequences, and presses none of them', () => {
    expect(events([0, 'ab\x03cd\x15\t\x7f'])).toEqual(['paste:abcd']);
    expect(events([0, '\x1b[15~ab\x1b[31mcd\x1bOQ\x1b\x7f\x15\x1b[H\r'])).toEqual(['paste:abcd']);
    expect(events([0, `${START}a\x03b\x1b[15~\x00\r${END}`])).toEqual(['paste:ab']);
  });

  it('presses nothing when those bytes come as reads of their own between the pieces', () => {
    expect(events([0, 'ab'], [0, '\x1b[15~'], [1, 'cd'], [1, '\x03'], [2, '\x1b'], [2, 'ef'])).toEqual(['paste:abcdef']);
    expect(events([0, START], [0, 'ab'], [300, '\x03'], [600, '\r'], [900, '\x1b[15~'], [900, 'c'], [900, END])).toEqual(['paste:abc']);
  });

  it('keeps a sequence that two reads of a paste share out of its text', () => {
    expect(events([0, 'ab\x1b[3'], [5, '1mcd'])).toEqual(['paste:abcd']);
    expect(events([0, 'ab\x1b'], [5, '[31mcd'])).toEqual(['paste:abcd']);
  });

  it('takes a marked paste and all else in its read as one paste', () => {
    expect(events([0, `a${START}b${END}\x1b[15~c`])).toEqual(['paste:abc']);
    expect(events([0, `a${START}b`], [300, '\x03'], [600, `c${END}`])).toEqual(['paste:abc']);
    expect(events([0, `\x1b[15~${START}b${END}`])).toEqual(['paste:b']);
  });

  it('presses nothing for a read of tabs and line ends with two line ends or more', () => {
    expect(events([0, '\t\r\n'])).toEqual([]);
    expect(events([0, '\r\n\t'])).toEqual([]);
    expect(events([0, '\r\t\r'])).toEqual([]);
    expect(events([0, '\r\n'], [149, '\r'])).toEqual([]);
    expect(events([0, '\t\r'])).toEqual(['tab', 'enter']);
    expect(events([0, '\x03\r'])).toEqual(['ctrl-c', 'enter']);
  });

  it('reads the marks of a paste when they are cut, and more than one paste in a read', () => {
    expect(events([0, '\x1b[20'], [10, '0~ab'], [20, 'cd\x1b'], [30, '[20'], [40, '1~'], [200, '\r'])).toEqual(['paste:abcd', 'enter']);
    expect(events([0, `${START}ab`], [500, '\x1b'], [510, '[201~'], [700, '\r'])).toEqual(['paste:ab', 'enter']);
    expect(events([0, `${START}ab${END}${START}cd${END}`])).toEqual(['paste:abcd']);
    expect(events([0, `${START}ab${END}${START}cd`], [500, `\r${END}`])).toEqual(['paste:abcd']);
    expect(events([0, `${START}ab${END}`], [150, `${START}cd${END}`])).toEqual(['paste:ab', 'paste:cd']);
    expect(events([0, `${START}ab${END}\r`])).toEqual(['paste:ab']);
    expect(events([0, `${START}${END}`], [100, '\r'])).toEqual([]);
    expect(events([0, 'q'], [5, `${START}x${END}`])).toEqual(['q', 'paste:x']);
  });

  it('ends a marked paste whose end mark never comes, so the keys act again', () => {
    expect(events([0, `${START}ab`], [999, 'c\x1b[2'], [2500, '\x03'])).toEqual(['paste:abc', 'ctrl-c']);
    const r = new InputReader();
    r.read(`${START}ab`, 0);
    expect(r.wait()).toBe(1000);
    expect(named(r.read('\r', 1001))).toEqual(['paste:ab']);
    expect(named(r.read('\r', 1200))).toEqual(['enter']);
  });
});
