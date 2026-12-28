import { Client } from '../../client';
import { help } from '../boxes';
import { bottomRow, noticeLine, wrapText } from '../controls';
import { InputEvent, InputReader } from '../input';
import { ANSWER_MS, MouseReader, MouseReport, TerminalSize } from '../mouse';
import { Ui } from '../ui';
import { FrameWriter } from '../writer';
import { Options } from './options';

export const MIN_COLUMNS = 80;
export const MIN_ROWS = 24;

const WIDE_COLUMNS = 110;
const LATER = 'Your bots come to this screen with a later version of the manager.';
const BACK = 'Q or Esc goes back to the present screen, which has them.';
const HELP = `This is the frame of the new screen. ${LATER}

F1  this text
Q or Esc  back to the present screen
F2  the options: colours, borders, spacing, pasting
F4  pause the mouse, so that you can mark text and copy it
Tab, Shift+Tab and the arrows  go from one button to the next
Enter or Space  press the button you are on; a click presses it too
Ctrl+C  leave the program at once`;

export interface OneTerminal {
  input: MouseReader;
  output: FrameWriter;
}

/** What the frame around the screen does for it. */
export interface OneHooks {
  /** Shows the present bot list. */
  back: () => void;
  quit: () => void;
  fail: (err: Error) => void;
}

/**
 * The one screen: its Ui, its options, and the way from the terminal's reads and mouse reports to them. It lives in the
 * Session, and the frame attaches it while it shows.
 */
export class OneScreen {
  readonly ui: Ui;
  /** Whether the read that Ink gets in pieces now was taken here, so that no other screen acts on it. */
  took = false;
  private readonly options: Options;
  private hooks: OneHooks | null = null;
  private keys = new InputReader();
  private timer: NodeJS.Timeout | undefined;
  private helping = false;
  private selecting = false;
  private handling = false;
  private clicksWaitTo = 0;

  constructor(client: Client, private readonly terminal: OneTerminal, private readonly changed: () => void, private readonly now: () => number = () => performance.now()) {
    const { input, output } = terminal;
    this.ui = new Ui((ui) => this.show(ui), output.columns || MIN_COLUMNS, output.rows || MIN_ROWS);
    this.options = new Options(client, (values) => this.apply(values), (text) => {
      this.ui.notice(text, 'warn');
      this.draw();
    });
    this.ui.draw(this.now());
    input.on('read', (text: string) => {
      this.took = this.hooks !== null;
      if (this.took) this.guard(() => this.read(text));
    });
    input.on('mouse', (report: MouseReport) => this.guard(() => this.mouse(report)));
    input.on('size', (size: TerminalSize) => {
      this.clicksWaitTo = 0;
      output.setSize(size.columns, size.rows);
    });
    output.on('resize', () => {
      if (this.hooks) this.guard(() => this.fit());
    });
  }

  /** Begins to take the keys and the mouse; the returned function ends it and turns the mouse off. */
  attach(hooks: OneHooks): () => void {
    const { input, output } = this.terminal;
    this.hooks = hooks;
    this.keys = new InputReader();
    const ask = () => input.askSize();
    const askAgain = () => {
      if (!this.selecting) ask();
    };
    this.clicksWaitTo = this.now() + ANSWER_MS;
    ask();
    output.once('drawn', ask);
    // The given size after a resize can be late in the same way, and an answer from before it must not be the last one.
    output.on('resize', askAgain);
    void this.options.load();
    this.guard(() => this.fit());
    return () => {
      output.off('drawn', ask);
      output.off('resize', askAgain);
      if (this.hooks === hooks) this.detach();
    };
  }

  /** The rows of the present frame. */
  rows(): string[] {
    return this.ui.canvas.styledRows();
  }

  /** Called when Ink has handed the present frame to the writer. */
  handed(): void {
    if (!this.hooks || !this.selecting) return;
    this.terminal.output.flush();
    this.terminal.output.setHold(true);
  }

  stop(): void {
    this.detach();
  }

  private detach(): void {
    clearTimeout(this.timer);
    this.hooks = null;
    this.selecting = false;
    this.terminal.input.setMouse(false);
    this.terminal.output.setHold(false);
  }

  private guard(run: () => void): void {
    if (!this.hooks) return;
    try {
      run();
    } catch (err) {
      const { fail } = this.hooks ?? {};
      this.detach();
      fail?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private leave(to: 'back' | 'quit'): void {
    const hooks = this.hooks;
    this.detach();
    hooks?.[to]();
  }

  private fit(): void {
    const { columns, rows } = this.terminal.output;
    this.ui.resize(columns || MIN_COLUMNS, rows || MIN_ROWS, this.now());
    this.drawn();
  }

  /** Draws for news that no event of the person brought. */
  private draw(): void {
    if (this.handling) return;
    this.guard(() => {
      this.ui.draw(this.now());
      this.drawn();
    });
  }

  private drawn(): void {
    if (!this.hooks) return;
    this.terminal.input.setMouse(!this.selecting && !(this.ui.mousePauses && this.ui.typing));
    this.changed();
  }

  private apply(values: Record<string, string>): void {
    Object.assign(this.ui.options, {
      colours: values.colours !== 'off', borders: values.borders === 'ascii' ? 'ascii' : 'lines', spacing: values.spacing === 'compact' ? 'compact' : 'roomy',
    });
    this.ui.mousePauses = values.pasting === 'pause';
    this.draw();
  }

  // What comes from the terminal

  private read(text: string): void {
    clearTimeout(this.timer);
    this.take(this.keys.read(text, this.now()));
    if (this.keys.swallowed !== null) this.ui.keepKey(this.keys.swallowed, this.now());
    const wait = this.keys.wait();
    if (wait !== null && this.hooks) this.timer = setTimeout(() => this.guard(() => this.take(this.keys.flush(this.now()))), wait);
  }

  /** Acts on what a read held. While text is selected any read ends the pause, also one whose key has no name here. */
  private take(events: InputEvent[]): void {
    if (!events.length && this.selecting && this.keys.wait() === null) this.resume();
    for (const event of events) {
      if (!this.hooks) return;
      if (this.selecting) this.resume();
      else this.act(event);
    }
  }

  private act(event: InputEvent): void {
    const key = event.type === 'key' ? event.name : null;
    if (key === 'ctrl-c') return this.leave('quit');
    if (this.small()) return;
    const own = key === 'f2' ? () => this.options.toggle() : key === 'f4' ? () => this.select() : undefined;
    this.handle(event, own);
  }

  private mouse(report: MouseReport): void {
    const now = this.now();
    if (this.selecting || this.small() || now < this.clicksWaitTo || this.keys.afterPaste(now)) return;
    const at = { x: report.column - 1, y: report.row - 1 };
    if (report.action === 'left') this.handle({ type: 'click', ...at });
    else if (report.action === 'wheelup') this.handle({ type: 'wheel', dir: 'up', ...at });
    else if (report.action === 'wheeldown') this.handle({ type: 'wheel', dir: 'down', ...at });
  }

  private handle(event: Parameters<Ui['handle']>[0], own?: () => void): void {
    this.handling = true;
    try {
      this.ui.handle(event, this.now(), own);
    } finally {
      this.handling = false;
    }
    this.drawn();
  }

  private select(): void {
    this.selecting = true;
  }

  private resume(): void {
    this.selecting = false;
    this.terminal.output.setHold(false);
    this.draw();
  }

  // What is drawn

  private small(): boolean {
    return this.ui.columns < MIN_COLUMNS || this.ui.rows < MIN_ROWS;
  }

  private show(ui: Ui): void {
    if (this.small()) return this.showSmall(ui);
    this.showHome(ui);
    if (this.helping) help(ui, 'help', { title: 'Help', text: HELP, onClose: () => { this.helping = false; } });
    if (this.options.open) this.options.draw(ui);
    if (!this.selecting) return;
    ui.canvas.fill(0, ui.rows - 1, ui.columns, 1, 'bar');
    ui.canvas.text(0, ui.rows - 1, ' The mouse is paused: mark text and copy it. Press any key to go on.', 'bar');
  }

  private showSmall(ui: Ui): void {
    ui.screen('small');
    // A notice waits for the frame that has a place for it.
    ui.takeNotice();
    wrapText(`This window is ${ui.columns} by ${ui.rows}. Make it at least ${MIN_COLUMNS} by ${MIN_ROWS} to go on. Ctrl+C leaves.`, ui.columns)
      .slice(0, ui.rows).forEach((row, i) => ui.canvas.text(0, i, row));
  }

  private showHome(ui: Ui): void {
    ui.screen('home');
    ui.canvas.fill(0, 0, ui.columns, 1, 'bar');
    ui.canvas.text(1, 0, 'Bot manager', 'bar');
    const bottom = bottomRow(ui, [
      { label: 'Help', key: 'f1', onPress: () => { this.helping = true; } },
      { label: 'Quit', key: 'q', onPress: () => this.leave('back') },
      { label: 'Options', key: 'f2', onPress: () => this.options.toggle() },
      { label: 'Select text', key: 'f4', onPress: () => this.select() },
    ]);
    const left = ui.columns >= WIDE_COLUMNS ? 32 : 28;
    const h = ui.rows - 2 - bottom;
    ui.canvas.box(0, 1, left, h, { title: 'Your bots (1)', style: 'muted' });
    ui.canvas.box(left, 1, ui.columns - left, h, { title: 'The chosen bot', style: 'muted' });
    let y = 2;
    for (const text of [LATER, BACK]) {
      const rows = wrapText(text, ui.columns - left - 4);
      rows.forEach((row, i) => ui.canvas.text(left + 2, y + i, row));
      y += rows.length + ui.canvas.gap;
    }
    noticeLine(ui, 0, ui.rows - 1 - bottom);
    ui.answer((key) => {
      if (key === 'esc') this.leave('back');
      return key === 'esc';
    });
  }
}
