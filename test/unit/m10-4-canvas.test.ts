import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import { Canvas, CanvasOptions, Colour, textCells } from '../../src/cli/tui/canvas';

const WIDE = String.fromCharCode(0x6f22, 0x5b57);
const LINES = { across: 0x2500, down: 0x2502, topLeft: 0x250c, topRight: 0x2510, bottomLeft: 0x2514, bottomRight: 0x2518 };
const line = (name: keyof typeof LINES) => String.fromCharCode(LINES[name]);
const asPlain = (row: string) => row
  .replaceAll(line('across'), '-').replaceAll(line('down'), '|')
  .replace(new RegExp(`[${line('topLeft')}${line('topRight')}${line('bottomLeft')}${line('bottomRight')}]`, 'g'), '+');
const without = (row: string) => row.replace(/\x1b\[[\d;]*m/g, '');
const codesOf = (c: Canvas) => new Set([...c.styledRows().join('').matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => m[1].split(';').map(Number)));

describe.each([[120, 50], [80, 24]])('m10-4 canvas of %i by %i', (columns, rows) => {
  const canvas = (options: Partial<CanvasOptions> = {}) => new Canvas(columns, rows, options);

  function screen(options: Partial<CanvasOptions> = {}): Canvas {
    const c = canvas(options);
    c.box(0, 0, 30, rows, { title: 'Your bots (1)', style: 'muted' });
    c.box(30, 0, columns - 30, rows, { title: 'Community Bot', style: 'accent', fill: 'text' });
    c.text(2, 1, 'Community Bot', 'focus');
    c.text(2, 2, 'running', { fg: 'green', dim: true });
    c.rule(32, 4, columns - 34, { title: '+ Backups (3)', style: 'muted' });
    return c;
  }

  it('starts empty, with every row as wide as the window', () => {
    const c = canvas();
    expect(c.plainRows()).toEqual(Array(rows).fill(' '.repeat(columns)));
    expect(c.styledRows()).toEqual(Array(rows).fill(`\x1b[37;40m${' '.repeat(columns)}\x1b[0m`));
    expect(c.notes).toEqual([]);
  });

  it('writes a text that fits whole, up to the last cell, and notes nothing', () => {
    const c = canvas();
    expect(c.text(columns - 5, rows - 1, 'whole')).toBe(5);
    expect(c.text(3, 0, 'exactly', 'text', 7)).toBe(7);
    expect(c.plainRows()[rows - 1]).toBe(`${' '.repeat(columns - 5)}whole`);
    expect(c.plainRows()[0].slice(0, 11)).toBe('   exactly ');
    expect(c.notes).toEqual([]);
  });

  it('cuts a text that does not fit with three dots at its end, and notes it', () => {
    const c = canvas();
    expect(c.text(2, 1, 'running, update waiting', 'text', 18)).toBe(18);
    expect(c.text(columns - 8, 2, 'past the edge')).toBe(8);
    expect(c.text(0, 3, 'narrow', 'text', 2)).toBe(2);
    expect(c.text(0, 4, 'no room', 'text', 0)).toBe(0);
    const shown = c.plainRows();
    expect(shown[1].trimEnd()).toBe('  running, update...');
    expect(shown[2].slice(-9)).toBe(' past ...');
    expect(shown[3].trimEnd()).toBe('..');
    expect(shown[4].trim()).toBe('');
    expect(c.notes).toEqual([
      { kind: 'cut', x: 2, y: 1, text: 'running, update waiting' },
      { kind: 'cut', x: columns - 8, y: 2, text: 'past the edge' },
      { kind: 'cut', x: 0, y: 3, text: 'narrow' },
      { kind: 'cut', x: 0, y: 4, text: 'no room' },
    ]);
  });

  it('gives a wide character two cells, so the border after it stays in its column', () => {
    const c = canvas({ borders: 'ascii' });
    c.box(0, 0, 12, 3);
    expect(c.text(1, 1, `${WIDE} bot`)).toBe(8);
    const row = c.plainRows()[1];
    expect(row.startsWith(`|${WIDE} bot  |`)).toBe(true);
    expect(stringWidth(row.slice(0, row.lastIndexOf('|')))).toBe(11);
    expect(stringWidth(row)).toBe(columns);
  });

  it('never cuts through a wide character', () => {
    const c = canvas({ borders: 'ascii' });
    c.box(0, 0, 8, 3);
    expect(c.text(1, 1, WIDE + WIDE, 'text', 6)).toBe(5);
    expect(c.plainRows()[1].startsWith(`|${WIDE[0]}... |`)).toBe(true);
    expect(c.notes).toHaveLength(1);
  });

  it('puts a space where half of a wide character was overwritten', () => {
    const c = canvas();
    c.text(0, 0, WIDE);
    c.text(1, 0, 'x');
    c.text(0, 1, WIDE);
    c.text(2, 1, 'x');
    c.text(0, 2, WIDE);
    c.text(1, 2, WIDE);
    expect(c.plainRows().slice(0, 3).map((r) => r.trimEnd())).toEqual([` x${WIDE[1]}`, `${WIDE[0]}x`, ` ${WIDE}`]);
    for (const row of c.plainRows()) expect(stringWidth(row)).toBe(columns);
  });

  it('keeps every row at the width of the window whatever a text holds', () => {
    const texts = {
      accent: `cafe${String.fromCodePoint(0x301)}`,
      family: String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467),
      tone: String.fromCodePoint(0x1f44d, 0x1f3fd),
      heart: String.fromCodePoint(0x2764, 0xfe0f),
      flag: String.fromCodePoint(0x1f1eb, 0x1f1f7),
      joiner: `bot${String.fromCodePoint(0x200b)}`,
      control: 'a\x1b[31m\tb\r\nc',
    };
    const c = canvas({ borders: 'ascii' });
    Object.values(texts).forEach((t, i) => {
      c.text(0, i, t);
      c.text(20, i, '|');
    });
    const shown = c.plainRows();
    Object.values(texts).forEach((_, i) => {
      expect(stringWidth(shown[i].slice(0, shown[i].indexOf('|')))).toBe(20);
      expect(stringWidth(shown[i])).toBe(columns);
    });
    expect(shown[0].startsWith(`caf${String.fromCodePoint(0xe9)} `)).toBe(true);
    expect(shown[6].startsWith('a [31m b  c ')).toBe(true);
    expect(textCells(texts.tone)).toBe(2);
    expect(textCells(texts.accent)).toBe(4);
  });

  it('writes each style as a plain code around its text', () => {
    const c = canvas();
    c.text(0, 0, 'one', { bold: true, dim: true, inverse: true, fg: 'red', bg: 'brightblue' });
    c.text(3, 0, 'two', 'main');
    expect(c.styledRows()[0]).toBe(`\x1b[1;2;7;31;104mone\x1b[0m\x1b[1;97;44mtwo\x1b[0m\x1b[37;40m${' '.repeat(columns - 6)}\x1b[0m`);
  });

  it('has a code of its own for each of the 16 colours, in front and behind', () => {
    const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;
    const all: Colour[] = [...names, ...names.map((n) => `bright${n}` as const)];
    const c = canvas();
    all.forEach((colour, i) => c.text(0, i, 'x', { fg: colour, bg: colour }));
    expect(c.styledRows().slice(0, 16).map((r) => r.slice(2, r.indexOf('m')))).toEqual(
      all.map((_, i) => (i < 8 ? `${30 + i};${40 + i}` : `${82 + i};${92 + i}`)));
  });

  it('writes no colour with the colours off, and still bold and inverse', () => {
    const c = screen({ colours: false });
    c.text(2, 3, 'plain', { fg: 'red', bg: 'blue', dim: true });
    c.text(2, 5, 'bold', { fg: 'red', bold: true });
    c.text(2, 6, 'back', { bg: 'blue', inverse: true });
    c.text(2, 7, 'chosen', 'chosen');
    expect([...codesOf(c)].sort((a, b) => a - b)).toEqual([0, 1, 7]);
    const shown = c.styledRows();
    expect(shown[1]).toContain('\x1b[1;7mCommunity Bot\x1b[0m');
    expect(shown[3]).toContain(`${line('down')} plain   `);
    expect(shown[5]).toContain('\x1b[1mbold\x1b[0m');
    expect(shown[6]).toContain('\x1b[7mback\x1b[0m');
    expect(shown[7]).toContain('\x1b[1mchosen\x1b[0m');
    expect([...codesOf(screen())].some((n) => n >= 30)).toBe(true);
  });

  it('draws a box with real lines unless plain characters are chosen', () => {
    const c = canvas();
    c.box(1, 1, 5, 3);
    expect(c.plainRows().slice(1, 4).map((r) => r.slice(0, 7))).toEqual([
      ` ${line('topLeft')}${line('across').repeat(3)}${line('topRight')} `,
      ` ${line('down')}   ${line('down')} `,
      ` ${line('bottomLeft')}${line('across').repeat(3)}${line('bottomRight')} `,
    ]);
    const p = canvas({ borders: 'ascii' });
    p.box(1, 1, 5, 3);
    expect(p.plainRows().slice(1, 4).map((r) => r.slice(0, 7))).toEqual([' +---+ ', ' |   | ', ' +---+ ']);
  });

  it('gives the same layout with lines and with plain characters', () => {
    const lines = screen();
    const plain = screen({ borders: 'ascii' });
    expect(lines.plainRows()).not.toEqual(plain.plainRows());
    expect(lines.plainRows().map(asPlain)).toEqual(plain.plainRows());
    expect(lines.styledRows().map(asPlain)).toEqual(plain.styledRows());
    expect(lines.styledRows().map(without)).toEqual(lines.plainRows());
    expect([lines.notes, plain.notes]).toEqual([[], []]);
  });

  it('puts the title of a box into its top border, and cuts a longer one inside the corners', () => {
    const c = canvas({ borders: 'ascii' });
    c.box(0, 0, 20, 3, { title: 'Dev site' });
    expect(c.plainRows()[0].slice(0, 20)).toBe('+- Dev site -------+');
    expect(c.notes).toEqual([]);
    c.box(0, 4, 20, 3, { title: 'Several machines and more' });
    expect(c.plainRows()[4].slice(0, 21)).toBe('+- Several mach...-+ ');
    expect(c.notes).toEqual([{ kind: 'cut', x: 2, y: 4, text: ' Several machines and more ' }]);
  });

  it('draws a rule with its title and gives back the cells the title took', () => {
    const c = canvas({ borders: 'ascii' });
    expect(c.rule(2, 1, 24, { title: '+ Backups (3)' })).toBe(15);
    expect(c.rule(2, 2, 24)).toBe(0);
    expect(c.plainRows()[1].slice(0, 27)).toBe('  - + Backups (3) -------- ');
    expect(c.plainRows()[2].slice(0, 27)).toBe(`  ${'-'.repeat(24)} `);
    expect(c.notes).toEqual([]);
    c.rule(2, 3, 12, { title: '+ Backups (3)' });
    expect(c.plainRows()[3].slice(0, 15)).toBe('  - + Back...- ');
    expect(c.notes).toHaveLength(1);
  });

  it('clears what lies under a filled box, and nothing under an open one', () => {
    const c = canvas({ borders: 'ascii' });
    c.fill(0, 0, 10, 8, 'bar');
    c.text(2, 1, 'under');
    c.text(2, 5, 'under');
    c.box(0, 0, 10, 3, { fill: 'text' });
    c.box(0, 4, 10, 3);
    expect(c.plainRows()[1].slice(0, 10)).toBe('|        |');
    expect(c.plainRows()[5].slice(0, 10)).toBe('| under  |');
    expect(c.styledRows()[7].startsWith(`\x1b[30;47m${' '.repeat(10)}\x1b[0m`)).toBe(true);
  });

  it('ignores what is written outside the grid, and notes it', () => {
    const c = canvas();
    const empty = c.styledRows();
    c.text(-1, 0, 'left');
    c.text(columns, 0, 'right');
    c.text(0, -1, 'above');
    c.text(0, rows, 'below');
    c.fill(columns, 0, 2, 1, 'bar');
    c.rule(0, rows, 5);
    expect(c.styledRows()).toEqual(empty);
    expect(c.notes).toEqual([
      { kind: 'outside', x: -1, y: 0, text: 'left' },
      { kind: 'outside', x: columns, y: 0, text: 'right' },
      { kind: 'outside', x: 0, y: -1, text: 'above' },
      { kind: 'outside', x: 0, y: rows, text: 'below' },
      { kind: 'outside', x: columns, y: 0, text: '' },
      { kind: 'outside', x: 0, y: rows, text: '' },
    ]);
  });

  it('draws the part of a box that is inside, notes the rest, and notes a box too small to draw', () => {
    const c = canvas({ borders: 'ascii' });
    c.box(columns - 3, 0, 6, 3);
    expect(c.plainRows().slice(0, 3).map((r) => r.trim())).toEqual(['+--', '|', '+--']);
    expect(c.plainRows().every((r) => r.length === columns)).toBe(true);
    c.box(0, 5, 1, 3, { title: 'Tiny' });
    expect(c.plainRows()[5].trim()).toBe('');
    expect(c.notes).toEqual([
      { kind: 'outside', x: columns - 3, y: 0, text: '' },
      { kind: 'cut', x: 0, y: 5, text: 'Tiny' },
    ]);
  });

  it('gives an empty row between the parts unless the spacing is compact', () => {
    expect(canvas().gap).toBe(1);
    expect(canvas({ spacing: 'compact' }).gap).toBe(0);
  });
});
