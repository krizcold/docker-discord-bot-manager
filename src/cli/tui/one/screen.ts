import { help } from '../boxes';
import { wrapText } from '../controls';
import { InputEvent, InputReader } from '../input';
import { MANAGER_RUNNING_NOTICE } from '../manager';
import { ANSWER_MS, MouseReader, MouseReport, TerminalSize } from '../mouse';
import { textCells } from '../canvas';
import type { Session } from '../session';
import { CLICK_HOLD_MS, Ui } from '../ui';
import { FRAME_MS, FrameWriter } from '../writer';
import { Add } from './add';
import { Home, HomeHooks } from './home';
import { Options } from './options';
import { Settings } from './settings';
import { Site } from './site';
import { Views } from './view';
import { Say, Works } from './work';

export const MIN_COLUMNS = 80;
export const MIN_ROWS = 24;
/** How long a line about something that the person did not just do stays at least. */
const NEWS_MS = 4_000;

const HELP = {
  home: `Your bots are on the left. The one you choose is on the right, and its first line says what it needs now. A button in round brackets comes with a later version, or says why it can't be used now.

0  the manager; 1  your bots; 2 3 4  settings, backups, log
5 to 9  the other places, on their present screens
S  start; X  stop; E  restart; U  update; B  back up now
C  change the line; F5  save what you kept; F7 F8  add, take off
A  add a bot
F  fill in what is missing; D  the dev site; H  hide, not needed
T  try again after a failure; L  another log
V  all that needs doing; Z  one part in the whole window
Tab, Shift+Tab, arrows  move; Enter, Space, a click  open, press
F2  the options: colours, borders, spacing, pasting
F4  pause the mouse, so that you can mark text and copy it
Q or Esc  to the present list of your bots
Ctrl+C  leave the program at once`,
  part: `This is the part you had in use, with the room of the whole window.

Up, Down, PgUp, PgDn or the wheel  move
End  go to the newest line of the log and follow it
2 3 4  the settings, the backups, the log of the bot
Z or Esc  back to the whole screen
Ctrl+C  leave the program at once`,
  work: `The manager works on this bot, or this is how its last work ended. The other bots on the left can be used meanwhile.

Up, Down, PgUp, PgDn or the wheel  move in the log
T  try again after a failure; Esc  close how it ended
C  change what you typed for a bot that could not be added
1  your bots
Ctrl+C  leave the program at once; the manager finishes the work`,
  site: `These are the two addresses of the dev site. The first one goes into the Discord application, the second one is opened in your browser.

F9  try the address again
F4  pause the mouse, so that you can mark an address and copy it
Esc  close this
Ctrl+C  leave the program at once`,
  needs: `This is everything that the bot needs, the most urgent first.

Esc  back to the bot
Ctrl+C  leave the program at once`,
};
/** The lines that present screens put there name their keys. */
const NOTICES: Record<string, string | undefined> = { [MANAGER_RUNNING_NOTICE]: 'An update of the manager is running. The manager (0) follows it.' };

export interface OneTerminal {
  input: MouseReader;
  output: FrameWriter;
}

/** What the frame around the screen does for it. */
export interface OneHooks extends HomeHooks {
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
  private readonly views: Views;
  private readonly works: Works;
  private readonly settings: Settings;
  private readonly site: Site;
  private readonly add: Add;
  private readonly home: Home;
  /** The number of the outcome in the Session that was last shown here. */
  private heard = 0;
  private telling = false;
  private news: NodeJS.Timeout | undefined;
  private turn: NodeJS.Timeout | undefined;
  private hooks: OneHooks | null = null;
  private keys = new InputReader();
  private timer: NodeJS.Timeout | undefined;
  private helping = false;
  private selecting = false;
  private handling = false;
  private clicksWaitTo = 0;

  constructor(private readonly session: Session, private readonly terminal: OneTerminal, private readonly now: () => number = () => performance.now()) {
    const { input, output } = terminal;
    const say: Say = (text, style, onShown) => {
      this.ui.notice(text, style, NEWS_MS, onShown);
      this.drawSoon();
    };
    this.views = new Views(session, () => { this.follow(); this.drawSoon(); }, say, () => this.works.follow());
    this.works = new Works(session, this.views, say, () => { this.site.follow(); this.drawSoon(); }, (text) => textCells(text) <= this.ui.columns, () => this.lineFree(), {
      use: (bot, accept) => this.settings.use(bot, accept), again: (bot) => this.settings.again(bot), typed: (bot) => this.add.openAgain(bot),
      unsaved: () => [this.settings.unsaved(), this.add.unsaved()].filter(Boolean).join(' '),
      change: (bot) => { if (!this.settings.changeAgain(bot)) this.home.toSettings(this.ui, bot); },
    });
    this.settings = new Settings(session, this.views, () => this.works, say, (text, style) => { this.ui.notice(text, style); this.drawSoon(); }, () => this.drawSoon(), { openForm: (bot) => this.site.openForm(bot), sent: (bot) => this.site.sent(bot) });
    this.site = new Site(session, this.views, () => this.works, () => this.settings, say, () => this.drawSoon());
    this.add = new Add(session, this.views, {
      openParts: () => this.hooks?.open('addparts'), say, tell: (text, style) => { this.ui.notice(text, style); this.drawSoon(); }, changed: () => this.drawSoon(),
    });
    this.home = new Home(session, this.views, this.works, this.settings, this.site, this.add, { open: (screen, botId) => this.hooks?.open(screen, botId), back: () => this.goBack() });
    this.ui = new Ui((ui) => this.show(ui), output.columns || MIN_COLUMNS, output.rows || MIN_ROWS);
    this.options = new Options(session.client, (values) => this.apply(values), (text) => {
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
    session.subscribe(() => {
      if (this.telling || !this.hooks) return;
      this.hear();
      this.views.follow();
      this.works.follow();
      this.follow();
      this.drawSoon();
    });
  }

  private follow(): void {
    this.settings.follow();
    this.site.follow();
    this.add.follow();
  }

  /** Shows an outcome that came to the Session, also one of a present screen that was left. */
  private hear(): void {
    const { notice, noticeSeq } = this.session;
    if (noticeSeq === this.heard) return;
    this.heard = noticeSeq;
    if (notice) this.ui.notice(NOTICES[notice] ?? notice, 'accent', NEWS_MS);
  }

  /** Whether the notice in place has stood long enough for the next line; if not, the works are followed again once it has. */
  private lineFree(): boolean {
    const left = this.ui.noticeLeft(this.now());
    clearTimeout(this.turn);
    if (left > 0 && this.hooks) this.turn = setTimeout(() => this.works.follow(), Math.ceil(left));
    return left <= 0;
  }

  /** News can come in many pieces at once, such as the lines of a log. */
  private drawSoon(): void {
    if (this.news || !this.hooks) return;
    this.news = setTimeout(() => {
      this.news = undefined;
      this.draw();
    }, FRAME_MS);
  }

  /** Begins to take the keys and the mouse, with what a present screen said when it was left; the returned function ends it and turns the mouse off. */
  attach(hooks: OneHooks, said?: string): () => void {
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
    this.hear();
    if (said) this.ui.notice(said, 'accent', NEWS_MS);
    this.site.attach();
    this.views.show();
    this.works.follow();
    this.follow();
    this.guard(() => this.fit());
    return () => {
      output.off('drawn', ask);
      output.off('resize', askAgain);
      if (this.hooks === hooks) this.detach();
    };
  }

  /** The bot that is shown. */
  get chosen(): string | null {
    return this.views.chosen;
  }

  /**
   * The rows of the present frame, each as its left and its right side. Ink never forgets a text it was given, and a log
   * that moves up gives each line to every row in turn: whole rows would be a new text each time, the right sides are not.
   */
  rows(): string[][] {
    const { canvas } = this.ui;
    const { left } = this.home;
    const right = canvas.styledRows(left);
    return left ? canvas.styledRows(0, left).map((row, i) => [row, right[i]]) : right.map((row) => [row]);
  }

  /** Called when Ink has handed the present frame to the writer. */
  handed(): void {
    if (!this.hooks) return;
    const { held } = this.ui;
    this.terminal.output.whenShown(() => {
      this.works.shown(held.ids);
      this.ui.shown(held, this.now());
    });
    if (!this.selecting) return;
    this.terminal.output.flush();
    this.terminal.output.setHold(true);
  }

  stop(): void {
    this.detach();
  }

  private detach(): void {
    clearTimeout(this.timer);
    clearTimeout(this.news);
    clearTimeout(this.turn);
    this.news = undefined;
    this.views.hide();
    this.site.detach();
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

  /** To the present list, after a question while the manager works. */
  private goBack(): void {
    if (!this.works.askLeave(() => this.leave('back'))) this.leave('back');
  }

  /** Asks here, once this screen shows again, before a present screen ends the program with changes that are not saved; false when there are none. */
  askQuit(): boolean {
    return this.works.askLeave(() => this.leave('quit'), true);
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
      const { layout } = this.ui;
      const now = this.now();
      this.ui.draw(now);
      // News can move a line away under the pointer, and a click meant for it would act on another one.
      if (this.ui.layout !== layout) this.ui.clicksFrom = Math.max(this.ui.clicksFrom, now + CLICK_HOLD_MS);
      this.drawn();
    });
  }

  private drawn(): void {
    if (!this.hooks) return;
    this.terminal.input.setMouse(!this.selecting && !(this.ui.mousePauses && this.ui.typing));
    this.telling = true;
    this.session.changed();
    this.telling = false;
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
    this.home.draw(ui, [
      { label: 'Help', key: 'f1', onPress: () => { this.helping = true; } },
      { label: 'Quit', key: 'q', onPress: () => this.goBack() },
      { label: 'Options', key: 'f2', onPress: () => this.options.toggle() },
      { label: 'Select text', key: 'f4', onPress: () => this.select() },
    ]);
    this.settings.drawOver(ui);
    this.add.drawOver(ui);
    this.works.drawOver(ui);
    if (this.helping) help(ui, 'help', { title: 'Help', text: HELP[this.home.showing], onClose: () => { this.helping = false; } });
    if (this.options.open) this.options.draw(ui);
    if (!this.selecting) return;
    ui.canvas.fill(0, ui.rows - 1, ui.columns, 1, 'bar');
    ui.canvas.text(0, ui.rows - 1, ' The mouse is paused: mark text and copy it. Press any key to go on.', 'bar');
  }

  private showSmall(ui: Ui): void {
    ui.screen('small');
    // A notice waits for the frame that has a place for it.
    ui.takeNotice(0);
    wrapText(`This window is ${ui.columns} by ${ui.rows}. Make it at least ${MIN_COLUMNS} by ${MIN_ROWS} to go on. Ctrl+C leaves.`, ui.columns)
      .slice(0, ui.rows).forEach((row, i) => ui.canvas.text(0, i, row));
  }
}
