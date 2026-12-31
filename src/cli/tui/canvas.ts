import stringWidth from 'string-width';

type BaseColour = 'black' | 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'white';
export type Colour = BaseColour | `bright${BaseColour}`;

/** How a text looks; `mono` replaces it while the colours are off. */
export interface CellStyle {
  fg?: Colour;
  bg?: Colour;
  bold?: boolean;
  dim?: boolean;
  inverse?: boolean;
  mono?: { bold?: boolean; inverse?: boolean };
}

export type StyleName =
  | 'text' | 'title' | 'muted' | 'good' | 'bad' | 'warn' | 'accent' | 'button' | 'main' | 'disabled' | 'focus' | 'chosen'
  | 'field' | 'fieldfocus' | 'fieldnote' | 'focusoff' | 'cursor' | 'bar';
export type Style = StyleName | CellStyle;

export interface CanvasOptions {
  colours: boolean;
  borders: 'lines' | 'ascii';
  spacing: 'roomy' | 'compact';
}

/** What did not fit: a text that was cut, or something written past the edge of the grid. */
export interface CanvasNote {
  kind: 'cut' | 'outside';
  x: number;
  y: number;
  text: string;
}

const COLOURS: BaseColour[] = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];

const STYLES: Record<StyleName, CellStyle> = {
  text: {},
  title: { fg: 'brightwhite', bold: true },
  muted: { fg: 'brightblack' },
  good: { fg: 'brightgreen' },
  bad: { fg: 'brightred', mono: { bold: true } },
  warn: { fg: 'brightyellow', mono: { bold: true } },
  accent: { fg: 'brightcyan', mono: { bold: true } },
  button: { fg: 'black', bg: 'white' },
  main: { fg: 'brightwhite', bg: 'blue', bold: true },
  disabled: { fg: 'brightblack' },
  focus: { fg: 'black', bg: 'brightcyan', mono: { bold: true, inverse: true } },
  chosen: { fg: 'brightwhite', bg: 'brightblack', mono: { bold: true } },
  field: { fg: 'brightwhite', bg: 'brightblack' },
  fieldfocus: { fg: 'black', bg: 'white', mono: { bold: true } },
  fieldnote: { fg: 'blue', bg: 'white' },
  focusoff: { fg: 'black', bg: 'brightblack', mono: { inverse: true } },
  cursor: { fg: 'brightwhite', bg: 'blue', mono: { inverse: true } },
  bar: { fg: 'black', bg: 'white', mono: { inverse: true } },
};

const BORDERS = {
  lines: String.fromCharCode(0x2500, 0x2502, 0x250c, 0x2510, 0x2514, 0x2518),
  ascii: '-|++++',
};
const [ACROSS, DOWN, TOP_LEFT, TOP_RIGHT, BOTTOM_LEFT, BOTTOM_RIGHT] = [0, 1, 2, 3, 4, 5];

const MARK = '...';
const BREAKS = /[\p{Cc}\p{Z}]/gu;
// A skin tone alone takes two cells, but none after an emoji, so a row with one would be shorter in the terminal than here.
const SKIN_TONE = /\p{Emoji_Modifier}/gu;

function colourCode(colour: Colour, base: number): number {
  const bright = colour.startsWith('bright');
  return base + (bright ? 60 : 0) + COLOURS.indexOf((bright ? colour.slice(6) : colour) as BaseColour);
}

/** The numbers of the style's code, or '' for a plain text while the colours are off. */
function styleCode(style: Style, colours: boolean): string {
  const s: CellStyle = typeof style === 'string' ? STYLES[style] : style;
  const { bold, inverse } = colours ? s : s.mono ?? s;
  const codes: number[] = [];
  if (bold) codes.push(1);
  if (colours && s.dim) codes.push(2);
  if (inverse) codes.push(7);
  if (colours) codes.push(colourCode(s.fg ?? 'white', 30), colourCode(s.bg ?? 'black', 40));
  return codes.join(';');
}

interface Glyph {
  ch: string;
  width: number;
}

const widthOf = (glyphs: Glyph[]) => glyphs.reduce((n, g) => n + g.width, 0);

// Each character is measured alone, and one that takes no cell is dropped, so a joined emoji is drawn as its parts.
function glyphsOf(text: string): Glyph[] {
  return [...text.normalize('NFC').replace(BREAKS, ' ').replace(SKIN_TONE, '')]
    .map((ch) => ({ ch, width: stringWidth(ch) }))
    .filter((g) => g.width > 0);
}

/** The cells a text takes on the canvas. */
export function textCells(text: string): number {
  return widthOf(glyphsOf(text));
}

function cutGlyphs(glyphs: Glyph[], room: number): Glyph[] {
  const mark = glyphsOf(MARK.slice(0, room));
  const kept: Glyph[] = [];
  let left = room - mark.length;
  for (const g of glyphs) {
    if (g.width > left) break;
    kept.push(g);
    left -= g.width;
  }
  return [...kept, ...mark];
}

/** The drawing surface of the one screen: a grid of cells, each with a character and a style. */
export class Canvas {
  readonly notes: CanvasNote[] = [];
  private readonly options: CanvasOptions;
  // The second cell of a wide character holds ''.
  private readonly chars: string[];
  private readonly codes: string[];

  constructor(readonly columns: number, readonly rows: number, options: Partial<CanvasOptions> = {}) {
    this.options = { colours: true, borders: 'lines', spacing: 'roomy', ...options };
    this.chars = Array<string>(columns * rows).fill(' ');
    this.codes = Array<string>(columns * rows).fill(this.code('text'));
  }

  /** The empty rows between two parts of a screen. */
  get gap(): number {
    return this.options.spacing === 'compact' ? 0 : 1;
  }

  /** Writes a text into at most `max` cells and returns the cells it took. */
  text(x: number, y: number, text: string, style: Style = 'text', max = this.columns - x): number {
    let glyphs = glyphsOf(text);
    if (!glyphs.length) return 0;
    if (!this.inside(x, y, 1, 1)) {
      this.notes.push({ kind: 'outside', x, y, text });
      return 0;
    }
    const room = Math.max(0, Math.min(max, this.columns - x));
    if (widthOf(glyphs) > room) {
      this.notes.push({ kind: 'cut', x, y, text });
      glyphs = cutGlyphs(glyphs, room);
    }
    const code = this.code(style);
    let at = x;
    for (const g of glyphs) {
      this.put(at, y, g.ch, code);
      if (g.width > 1) this.put(at + 1, y, '', code);
      at += g.width;
    }
    return at - x;
  }

  fill(x: number, y: number, w: number, h: number, style: Style = 'text'): void {
    this.checkArea(x, y, w, h);
    this.paint(x, y, w, h, ' ', this.code(style));
  }

  /** A box with its title in the top border; `fill` also clears what lies under it. */
  box(x: number, y: number, w: number, h: number, o: { title?: string; style?: Style; fill?: Style } = {}): void {
    if (w < 2 || h < 2) {
      this.notes.push({ kind: 'cut', x, y, text: o.title ?? '' });
      return;
    }
    this.checkArea(x, y, w, h, o.title);
    if (o.fill !== undefined) this.paint(x, y, w, h, ' ', this.code(o.fill));
    const code = this.code(o.style ?? 'text');
    const right = x + w - 1;
    const bottom = y + h - 1;
    this.paint(x + 1, y, w - 2, 1, this.border(ACROSS), code);
    this.paint(x + 1, bottom, w - 2, 1, this.border(ACROSS), code);
    this.paint(x, y + 1, 1, h - 2, this.border(DOWN), code);
    this.paint(right, y + 1, 1, h - 2, this.border(DOWN), code);
    this.paint(x, y, 1, 1, this.border(TOP_LEFT), code);
    this.paint(right, y, 1, 1, this.border(TOP_RIGHT), code);
    this.paint(x, bottom, 1, 1, this.border(BOTTOM_LEFT), code);
    this.paint(right, bottom, 1, 1, this.border(BOTTOM_RIGHT), code);
    if (o.title) this.text(x + 2, y, ` ${o.title} `, 'title', w - 4);
  }

  /** A line across with its title near the left end; returns the cells the title took. */
  rule(x: number, y: number, w: number, o: { title?: string; style?: Style; titleStyle?: Style } = {}): number {
    this.checkArea(x, y, w, 1, o.title);
    this.paint(x, y, w, 1, this.border(ACROSS), this.code(o.style ?? 'text'));
    return o.title ? this.text(x + 1, y, ` ${o.title} `, o.titleStyle ?? 'title', w - 2) : 0;
  }

  /** Takes over rows of another canvas of the same width, `w` cells of each. */
  copy(from: Canvas, x: number, fromY: number, y: number, w: number, h: number): void {
    for (let r = 0; r < h; r++) for (let c = x; c < x + w; c++) {
      const [to, at] = [(y + r) * this.columns + c, (fromY + r) * this.columns + c];
      this.chars[to] = from.chars[at];
      this.codes[to] = from.codes[at];
    }
  }

  /** Each row, from a column up to another, with its style codes in the text; every run of one style ends with a reset. */
  styledRows(first = 0, end = this.columns): string[] {
    return this.eachRow((start) => {
      const [from, to] = [start + first, start + end];
      let row = '';
      for (let i = from; i < to;) {
        const code = this.codes[i];
        let run = '';
        for (; i < to && this.codes[i] === code; i++) run += this.chars[i];
        row += code ? `\x1b[${code}m${run}\x1b[0m` : run;
      }
      return row;
    });
  }

  plainRows(): string[] {
    return this.eachRow((from, to) => this.chars.slice(from, to).join(''));
  }

  private eachRow(row: (from: number, to: number) => string): string[] {
    return Array.from({ length: this.rows }, (_, y) => row(y * this.columns, (y + 1) * this.columns));
  }

  private code(style: Style): string {
    return styleCode(style, this.options.colours);
  }

  private border(part: number): string {
    return BORDERS[this.options.borders][part];
  }

  private inside(x: number, y: number, w: number, h: number): boolean {
    return x >= 0 && y >= 0 && x + w <= this.columns && y + h <= this.rows;
  }

  private checkArea(x: number, y: number, w: number, h: number, text = ''): void {
    if (!this.inside(x, y, w, h)) this.notes.push({ kind: 'outside', x, y, text });
  }

  private paint(x: number, y: number, w: number, h: number, ch: string, code: string): void {
    for (let r = y; r < y + h; r++) for (let c = x; c < x + w; c++) this.put(c, r, ch, code);
  }

  private put(x: number, y: number, ch: string, code: string): void {
    if (!this.inside(x, y, 1, 1)) return;
    const i = y * this.columns + x;
    // Half of a wide character cannot be shown: what is left of an overwritten one becomes a space.
    if (ch !== '' && this.chars[i] === '') this.chars[i - 1] = ' ';
    if (this.chars[i + 1] === '') this.chars[i + 1] = ' ';
    this.chars[i] = ch;
    this.codes[i] = code;
  }
}
