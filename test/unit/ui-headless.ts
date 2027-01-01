import { CanvasOptions, textCells } from '../../src/cli/tui/canvas';
import { MOVED_HOLD_MS, Ui, UiEvent, WheelDir } from '../../src/cli/tui/ui';

export interface Spot {
  x: number;
  y: number;
}

/** A screen without Ink and without a terminal: events and time go in, the last frame comes out as text. */
export class Headless {
  readonly ui: Ui;
  now = 0;

  constructor(show: (ui: Ui) => void, columns = 120, rows = 50, options: Partial<CanvasOptions> = {}) {
    this.ui = new Ui(show, columns, rows, { borders: 'ascii', ...options });
    this.ui.draw(this.now);
  }

  /** Sends one event at the present time, a click also while clicks are ignored. */
  send(event: UiEvent): this {
    this.ui.handle(event, this.now);
    return this;
  }

  /** Keys by the names that `tui/input.ts` gives them. */
  key(...names: string[]): this {
    for (const name of names) this.send({ type: 'key', name });
    return this;
  }

  /** Holds a key down for so long: it repeats after `delay`, and then `every` so many milliseconds. */
  hold(name: string, ms: number, { delay = 500, every = 30 } = {}): this {
    const end = this.now + ms;
    this.key(name);
    for (let at = this.now + delay; at <= end; at += every) this.wait(at - this.now).key(name);
    return this.wait(end - this.now);
  }

  paste(text: string): this {
    return this.send({ type: 'paste', text });
  }

  wheel(dir: WheelDir, x: number, y: number): this {
    return this.send({ type: 'wheel', dir, x, y });
  }

  wait(ms: number): this {
    this.now += ms;
    this.ui.draw(this.now);
    return this;
  }

  resize(columns: number, rows: number): this {
    this.ui.resize(columns, rows, this.now);
    return this;
  }

  /** A person looks at a new screen before clicking on it, so the time in which clicks are ignored or not taken passes first. */
  click(x: number, y: number): this {
    this.look();
    if (this.ui.moved(x, y, this.now)) this.wait(MOVED_HOLD_MS);
    return this.send({ type: 'click', x, y });
  }

  doubleClick(x: number, y: number): this {
    return this.click(x, y).send({ type: 'click', x, y });
  }

  /** Clicks where this text stands on something that takes a click, and throws when it does not. */
  clickText(text: string): this {
    const { x, y } = this.spotOf(text);
    return this.click(x, y);
  }

  doubleClickText(text: string): this {
    const { x, y } = this.spotOf(text);
    return this.doubleClick(x, y);
  }

  lines(): string[] {
    return this.ui.canvas.plainRows().map((row) => row.trimEnd());
  }

  text(): string {
    return this.lines().join('\n');
  }

  has(text: string): boolean {
    return this.text().includes(text);
  }

  /** Every cell at which this text starts. */
  find(text: string): Spot[] {
    return this.lines().flatMap((row, y) => {
      const spots: Spot[] = [];
      for (let at = row.indexOf(text); at >= 0; at = row.indexOf(text, at + 1)) spots.push({ x: textCells(row.slice(0, at)), y });
      return spots;
    });
  }

  problems(): string[] {
    return this.ui.problems;
  }

  private look(): void {
    if (this.now < this.ui.clicksFrom) this.wait(this.ui.clicksFrom - this.now);
  }

  private spotOf(text: string): Spot {
    this.look();
    const spot = this.find(text).find(({ x, y }) => this.ui.takesClick(x, y));
    if (!spot) throw new Error(`Nothing to click shows "${text}".\n${this.text()}`);
    return spot;
  }
}
