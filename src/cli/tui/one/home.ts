import { offersDatabaseStop, offersStop } from '../app';
import { Bot, botName } from '../api';
import { page } from '../boxes';
import { textCells } from '../canvas';
import { bottomRow, button, ButtonItem, buttonRows, buttons, buttonWidth, list, noticeLine, scrollText, wrapText } from '../controls';
import type { Session } from '../session';
import { Ui, WheelDir } from '../ui';
import type { Add } from './add';
import { Place, PLACES, PresentScreen } from './places';
import { Settings } from './settings';
import { Site } from './site';
import { BotView, OtherLog, Part, partOf, Views } from './view';
import { para, Works } from './work';
import {
  Action, ACTIONS, capital, countsText, dataRows, dumpRows, lackingOf, laterText, leftWord, Need, needsOf, needText, NO_BOT, noBackupsText, NOT_READ, nothingNeedsDoing, otherLogText, ownBackupRows, Row, Said, sentence, settingRows, siteIsOff, stateLine, USE_LABELS, useLabel, workTrouble, workWord,
} from './words';

export interface HomeHooks {
  /** Opens a present screen, which comes back here. */
  open: (screen: PresentScreen, botId?: string) => void;
  /** Leaves for the present bot list. */
  back: () => void;
}

interface PartView {
  id: Part;
  /** What stands beside its name while it is open, and while it is one line. */
  info: string;
  fold: string;
  rows?: Row[];
  lines?: string[];
}

const PARTS: Part[] = ['settings', 'backups', 'activity'];
const NAMES: Record<Part, string> = { settings: 'Settings', backups: 'Backups', activity: 'Activity' };
const LINES: Record<Part, string> = { settings: 'Setting:', backups: 'Backup:', activity: 'Activity:' };
const keyOf = (part: Part) => String(PARTS.indexOf(part) + 2);
const partId = (part: Part, bot: Bot) => `${part} ${bot.id}`;

const WIDE_COLUMNS = 110;
/** From here on there are empty rows between the parts, and room for all three. */
const ROOMY_ROWS = 30;
/** From here on the row of names shows them as the buttons do, with the key in brackets. */
const WIDE_NAMES = 82;
const MANAGER_ROWS = 3;
const GUIDE = 'Click a bot to see it on the right. The key of a button stands in its brackets.';
/** The actions that this version does itself, by their keys; the others come later. */
const DONE_HERE = ['b', 'e', 's', 'x', 'u', 't'];
const ADD_ONE = { label: 'Add one', key: 'f7' };
const TAKE_OFF = 'Take it off';
const FREE_KEYS = ['g', 'i', 'j', 'o', 'p', 'w', 'y', 'n'];

/** The places whose names a need can mark. */
const MARKED: Record<Place['id'] & Need['part'], true> = { updates: true, web: true, modules: true, more: true };

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
const later = (action: Action): ButtonItem => ({ id: `do ${action.key}`, label: action.label, key: action.key, disabled: laterText(action), onPress: () => {} });
const widthOf = (items: ButtonItem[]) => items.reduce((n, b) => n + buttonWidth(b.label, b) + 1, -1);
const isPress = (key: string) => key === 'enter' || key === ' ';

/** The home: the bots on the left, the chosen one on the right, and what can be done with it at the bottom. */
export class Home {
  /** The part in use has the whole window. */
  private large = false;
  /** Everything that needs doing stands over the whole window. */
  private listing = false;
  /** The control that had the focus in the draw before. */
  private seen: string | undefined;
  /** The columns of the left side in the last draw. */
  left = 0;

  constructor(private readonly session: Session, private readonly views: Views, private readonly works: Works, private readonly settings: Settings, private readonly site: Site, private readonly add: Add, private readonly hooks: HomeHooks) {}

  /** What the screen shows, for the help about it. */
  get showing(): 'home' | 'part' | 'needs' | 'work' | 'site' {
    const bot = this.views.bot();
    if (bot && this.site.isOpen(bot)) return 'site';
    if (bot && this.works.takes(bot)) return 'work';
    return this.listing ? 'needs' : this.large ? 'part' : 'home';
  }

  draw(ui: Ui, bar: ButtonItem[]): void {
    const { list: { bots, readAt, error } } = this.session;
    const bot = this.views.bot();
    if (!bot) this.large = this.listing = false;
    if (bot && this.site.isOpen(bot)) return this.drawSite(ui, bot, bar);
    if (bot && this.works.takes(bot)) return this.drawWork(ui, bot, bar);
    const needs = bot ? this.needs(bot) : [];
    if (bot && this.listing) return this.drawNeeds(ui, bot, needs, bar);
    const none = readAt !== null && !error && !bots.length;
    ui.screen(none ? 'home with no bot' : 'home');
    if (bot && ui.focused !== this.seen) {
      this.seen = ui.focused;
      const part = PARTS.find((id) => partId(id, bot) === this.seen);
      if (part) this.views.view(bot.id).part = part;
    }
    this.titleRow(ui);
    const top = bot && !this.large ? this.topButtons(bot, needs, ui) : [];
    const taken = new Set(top.map((b) => b.key));
    const bottom = bot ? this.bottomLines(ui, bot, taken) : [];
    const items = this.large ? [{ label: 'Smaller', key: 'esc', onPress: () => this.enlarge(ui, false) }, ...bar.filter((b) => b.key !== 'q')] : bar;
    const under = bottom.reduce((n, l) => n + l.rows, 0) + buttonRows(items, ui.columns);
    const h = ui.rows - 2 - under;
    const left = this.left = this.large ? 0 : ui.columns >= WIDE_COLUMNS ? 32 : 28;
    if (left) this.leftSide(ui, 1, left, h, none);
    const title = none ? 'Your first bot' : !bot ? 'Your bots' : this.large ? `${NAMES[this.views.view(bot.id).part]} of ${botName(bot)}` : botName(bot);
    ui.canvas.box(left, 1, ui.columns - left, h, { title, style: 'muted' });
    const [x, w, inner] = [left + 2, ui.columns - left - 4, h - 2];
    if (none) this.noBot(ui, x, 2, w);
    else if (!bot) para(ui, x, 2, w, error ? `Can't read the list of your bots: ${sentence(error)} The program tries again every few seconds.` : 'Reading the list of your bots.', error ? 'warn' : 'text', 8);
    else if (this.large) this.largePart(ui, bot, x, 2, w, inner);
    else {
      const used = this.head(ui, bot, needs, top, x, 2, w) + (ui.rows >= ROOMY_ROWS ? ui.canvas.gap : 0);
      this.parts(ui, bot, needs, x, 2 + used, w, inner - used);
    }
    noticeLine(ui, 0, 1 + h);
    let y = 2 + h;
    for (const line of bottom) {
      line.draw(y);
      y += line.rows;
    }
    bottomRow(ui, items);
    ui.answer((key) => this.answer(ui, key));
  }

  /** The home with a work of the chosen bot, or how it ended, in the bot's place. */
  private drawWork(ui: Ui, bot: Bot, bar: ButtonItem[]): void {
    ui.screen(this.works.screenOf(bot));
    this.titleRow(ui);
    const line = this.works.free(bot) ? this.buttonLine(ui, bot, 'Bot:', botName(bot), this.runButtons(ui, bot)) : { rows: 0, draw: () => {} };
    const h = ui.rows - 2 - line.rows - buttonRows(bar, ui.columns);
    const left = this.left = ui.columns >= WIDE_COLUMNS ? 32 : 28;
    this.leftSide(ui, 1, left, h, false);
    ui.canvas.box(left, 1, ui.columns - left, h, { title: botName(bot), style: 'muted' });
    this.works.draw(ui, bot, left + 2, 2, ui.columns - left - 4, h - 2);
    noticeLine(ui, 0, 1 + h);
    line.draw(2 + h);
    bottomRow(ui, bar);
    ui.answer((key) => this.answer(ui, key));
  }

  /** The page of the dev site, over the whole width. */
  private drawSite(ui: Ui, bot: Bot, bar: ButtonItem[]): void {
    ui.screen('dev site');
    this.left = 0;
    this.titleRow(ui);
    const under = buttonRows(bar, ui.columns);
    this.site.draw(ui, bot, 1, ui.rows - 2 - under);
    noticeLine(ui, 0, ui.rows - 1 - under);
    bottomRow(ui, bar);
    ui.answer((key) => {
      if (key.length !== 1 || key === ' ') return false;
      ui.notice('Close this first (Esc).', 'warn');
      return true;
    });
  }

  private titleRow(ui: Ui): void {
    const { bots, readAt, error } = this.session.list;
    ui.canvas.fill(0, 0, ui.columns, 1, 'bar');
    const from = 1 + ui.canvas.text(1, 0, 'Bot manager', 'bar') + 1;
    const text = readAt === null ? '' : error ? `${bots.length === 1 ? '1 bot' : `${bots.length} bots`}, last read ${this.views.times.exact(readAt)}` : countsText(bots, Date.now());
    ui.canvas.text(Math.max(from, ui.columns - 1 - textCells(text)), 0, text, 'bar', ui.columns - 1 - from);
  }

  // What the keys do

  private goTo(ui: Ui, bot: Bot, part: Part): void {
    this.views.view(bot.id).part = part;
    ui.focus(partId(part, bot));
  }

  toSettings(ui: Ui, bot: Bot): void {
    this.goTo(ui, bot, 'settings');
  }

  private enlarge(ui: Ui, large: boolean): void {
    const bot = this.views.bot();
    if (!bot) return;
    this.large = large;
    this.goTo(ui, bot, this.views.view(bot.id).part);
  }

  private open(ui: Ui, place: Place, bot: Bot): void {
    const no = place.never(bot) ?? place.closed(bot, this.session);
    if (no) ui.notice(no, 'warn');
    else if (place.opens === 'here') this.goTo(ui, bot, 'settings');
    else this.hooks.open(place.opens, bot.id);
  }

  /** A key whose button is not on the screen goes to its part or is answered in words. */
  private answer(ui: Ui, given: string): boolean {
    const key = given.toLowerCase();
    const shown = this.views.bot();
    const taken = shown && this.works.takes(shown) ? shown : null;
    if (taken && (key === 'esc' || /^([2-4a-pr-z]|f[57-8])$/.test(key)) && !FREE_KEYS.includes(key) && key !== 'a') {
      ui.notice(this.works.ends(taken) ? 'Close this first (Esc).' : this.works.busyText(taken), 'warn');
      return true;
    }
    if (key === 'esc' || key === 'q') {
      if (this.large && !taken) this.enlarge(ui, false);
      else this.hooks.back();
      return true;
    }
    if (key === '0') {
      this.hooks.open('manager');
      return true;
    }
    const bot = this.views.bot();
    if (bot && ['f5', 'f7', 'f8'].includes(key)) {
      if (key === 'f5') this.settings.saveKept(bot);
      else if (key === 'f7' && this.views.view(bot.id).part === 'settings') this.settings.openAdd(bot);
      else this.goTo(ui, bot, 'settings');
      return true;
    }
    if (key.length !== 1 || !/[a-z\d]/.test(key) || FREE_KEYS.includes(key)) return this.answerArrow(ui, key);
    if (key === '1') {
      this.large = false;
      ui.focus('bots');
      return true;
    }
    if (key === ACTIONS.add.key) {
      this.add.open();
      return true;
    }
    if (!bot) {
      const { readAt, error } = this.session.list;
      ui.notice(readAt === null || error ? NOT_READ : NO_BOT, 'warn');
      return true;
    }
    const part = PARTS.find((id) => keyOf(id) === key);
    const place = PLACES.find((p) => p.key === key);
    const action = Object.values(ACTIONS).find((a) => a.key === key);
    if (part) this.goTo(ui, bot, part);
    else if (place) this.open(ui, place, bot);
    else if (key === 'v') this.listing = true;
    else if (key === 'z') this.enlarge(ui, !this.large);
    else if (DONE_HERE.includes(key)) this.works.press(ui, key, bot);
    else if (key === 'l') this.nextLog(ui, bot);
    else if (key === 'h') this.answerHide(ui, bot);
    else if (key === 'd') this.site.press(bot);
    else if (key === 'f') this.fill(bot);
    else if (key === 'c') this.goTo(ui, bot, 'settings');
    else if (action) ui.notice(laterText(action), 'warn');
    return true;
  }

  private answerHide(ui: Ui, bot: Bot): void {
    if (this.hide(ui, bot)) return;
    if (siteIsOff(bot)) this.site.notNeeded(bot);
    else ui.notice('Nothing in the first line can be hidden.', 'warn');
  }

  private fill(bot: Bot): void {
    if (this.settings.fill(bot) === 'files') this.hooks.open('config', bot.id);
  }

  /** The button of an action: it does it, says why it can't now, or that a later version does it. */
  private button(ui: Ui, bot: Bot, action: Action): ButtonItem {
    const { label, key } = action;
    const id = `do ${key}`;
    if (action === ACTIONS.site) return { id, label, key, onPress: () => this.site.press(bot) };
    if (action === ACTIONS.hide) return { id, label, key, onPress: () => this.site.notNeeded(bot) };
    if (action === ACTIONS.typed) return { id: 'do typed', label, key, onPress: () => this.add.openAgain(bot) };
    if (action === ACTIONS.fill) return { id, label, key, onPress: () => this.fill(bot) };
    if (action === ACTIONS.restart) return { id, label: bot.pendingApply ? useLabel(this.views.view(bot.id).check?.value) : label, key, roomFor: USE_LABELS, disabled: this.works.why(key, bot) ?? undefined, onPress: () => this.works.press(ui, key, bot) };
    if (DONE_HERE.includes(key)) return { id, label, key, disabled: this.works.why(key, bot) ?? undefined, onPress: () => this.works.press(ui, key, bot) };
    if (action === ACTIONS.log) return { id, label, key, onPress: () => this.nextLog(ui, bot) };
    if (action === ACTIONS.itsLog) {
      const { part, otherLog } = this.views.view(bot.id);
      // From the log of the work this button has to lead on, since it takes the key of Another log.
      if (part === 'activity' && otherLog && this.logsOf(bot).includes(otherLog)) return { ...this.button(ui, bot, ACTIONS.log), roomFor: [label] };
      return { id, label, key, roomFor: [ACTIONS.log.label], onPress: () => this.showLog(ui, bot, 'last') };
    }
    if (action === ACTIONS.conceal) return { id: 'do conceal', label, key, onPress: () => { this.hide(ui, bot); } };
    return later(action);
  }

  /** Takes how the last work ended out of the needs; false when nothing of it stands there. */
  private hide(ui: Ui, bot: Bot): boolean {
    if (!workTrouble(bot) || this.works.hidden(bot)) return false;
    this.works.hide(bot);
    ui.notice('Hidden until this program ends. Another log (L) in Activity still has it.');
    return true;
  }

  private showLog(ui: Ui, bot: Bot, which: OtherLog | null): void {
    this.views.view(bot.id).otherLog = which;
    this.views.follow();
    this.goTo(ui, bot, 'activity');
  }

  /** The bot's own log, that of its last work, that of the last one that failed, when it is another, and those of the bot's other parts. */
  private nextLog(ui: Ui, bot: Bot): void {
    const logs = this.logsOf(bot);
    if (logs.length === 1) return ui.notice(`There is no other log of ${botName(bot)}.`, 'warn');
    this.showLog(ui, bot, logs[(logs.indexOf(this.views.view(bot.id).otherLog) + 1) % logs.length]);
  }

  private logsOf(bot: Bot): Array<OtherLog | null> {
    const { lastWork: last, failedWork: failed } = bot;
    return [null, ...(last && !last.waits ? ['last' as const] : []), ...(failed && failed.id !== last?.id ? ['failed' as const] : []), ...this.views.view(bot.id).others.map((name) => `part ${name}` as const)];
  }

  /** Right goes from the bots to the chosen one, and Left goes back. */
  private answerArrow(ui: Ui, key: string): boolean {
    const bot = this.views.bot();
    if (!bot || this.large) return false;
    if (key === 'right' && ui.focused === 'bots') this.goTo(ui, bot, this.views.view(bot.id).part);
    else if (key === 'left' && PARTS.some((id) => partId(id, bot) === ui.focused)) ui.focus('bots');
    else return false;
    return true;
  }

  // The left side

  private leftSide(ui: Ui, y: number, w: number, h: number, none: boolean): void {
    ui.canvas.box(0, y, w, h, { title: 'Your bots (1)', style: 'muted' });
    const bottom = y + h - 1;
    const rows = none ? ui.canvas.text(1, y + 1, '  none yet', 'muted') && 1 : this.botList(ui, 1, y + 1, w - 2, h - 4 - ui.canvas.gap - MANAGER_ROWS);
    this.managerEntry(ui, 1, y + 2 + rows, w - 2);
    if (none) return;
    button(ui, 'add', 2, bottom - 1, ACTIONS.add.label, this.addBot(), w - 4);
    const guide = wrapText(GUIDE, w - 4);
    if (rows + MANAGER_ROWS + guide.length + 4 <= h - 2) guide.forEach((row, i) => ui.canvas.text(2, bottom - 2 - guide.length + i, row, 'muted'));
  }

  private addBot(): { key: string; onPress: () => void } {
    return { key: ACTIONS.add.key, onPress: () => this.add.open() };
  }

  private botList(ui: Ui, x: number, y: number, w: number, h: number): number {
    const { bots, readAt, error } = this.session.list;
    const m = ui.memory('the view of the bots', { top: 0, shown: '' });
    const per = ui.canvas.gap && bots.length * 3 - 1 <= h ? 3 : 2;
    const over = bots.length * per - (per - 2) > h;
    const shown = over ? Math.floor((h - 2) / 2) : bots.length;
    const last = Math.max(0, bots.length - shown);
    const chosen = bots.findIndex((b) => b.id === this.views.chosen);
    if (m.shown !== `${chosen} ${shown}`) m.top = clamp(m.top, chosen - shown + 1, Math.max(0, chosen));
    m.shown = `${chosen} ${shown}`;
    m.top = clamp(m.top, 0, last);
    const rows = over ? h : Math.max(1, bots.length * per - (per - 2));
    const pick = (index: number) => {
      if (!bots.length) return;
      this.views.choose(bots[clamp(index, 0, bots.length - 1)].id);
      // A bot whose work has ended has a screen of its own, which would take the focus.
      ui.focus('bots');
    };
    const wheel = (dir: WheelDir) => { m.top = clamp(m.top + (dir === 'up' ? -1 : 1), 0, last); };
    const steps: Record<string, number | undefined> = { up: -1, down: 1, pageup: -shown, pagedown: shown, home: -bots.length, end: bots.length };
    const on = ui.control('bots', {
      x, y, w, h: rows, onWheel: wheel,
      part: (dy) => (over && (dy === 0 || dy === rows - 1) ? undefined : bots[m.top + Math.floor((dy - Number(over)) / per)]?.id),
      onKey: (key) => {
        const bot = this.views.bot();
        const step = steps[key];
        // Down on the last bot goes on to the manager, which stands under it.
        if (key === 'enter' && bot) this.goTo(ui, bot, this.views.view(bot.id).part);
        else if (step === undefined || (key === 'down' && chosen === bots.length - 1)) return false;
        else pick(chosen + step);
        return true;
      },
      onClick: (_dx, dy) => {
        if (over && dy === 0) return wheel('up');
        if (over && dy === rows - 1) return wheel('down');
        const index = m.top + Math.floor((dy - Number(over)) / per);
        if (index < bots.length) pick(index);
      },
    });
    if (!bots.length) ui.canvas.text(x, y, readAt === null && !error ? '  reading them' : "  can't be read", on ? 'focus' : 'muted', w);
    bots.slice(m.top, m.top + shown).forEach((bot, i) => {
      const at = y + Number(over) + i * per;
      const said = this.stateOf(bot);
      const mark = m.top + i === chosen ? (on ? 'focus' : 'chosen') : undefined;
      if (mark) ui.canvas.fill(x, at, w, 2, mark);
      ui.canvas.text(x, at, `${mark ? '> ' : '  '}${botName(bot)}`, mark ?? 'title', w);
      ui.canvas.text(x, at + 1, `  ${said.text}`, mark ?? said.style, w);
    });
    if (over && m.top) ui.canvas.text(x, y, `^ ${m.top} more bots above`, 'accent', w);
    if (over && last > m.top) ui.canvas.text(x, y + rows - 1, `v ${last - m.top} more bots below`, 'accent', w);
    return rows;
  }

  /** While the list cannot be read, what it last said stands as what was. */
  private stateOf(bot: Bot): Said {
    const work = this.session.list.error ? null : this.works.word(bot, bot.id === this.views.chosen);
    if (work) return work;
    const said = leftWord(bot, this.session.list.error ? this.session.list.readAt! : Date.now());
    return this.session.list.error ? { text: said.text.startsWith("can't") ? said.text : `was ${said.text.replace(/ now$/, '')}`, style: 'muted' } : said;
  }

  private managerEntry(ui: Ui, x: number, y: number, w: number): void {
    const open = () => this.hooks.open('manager');
    const on = ui.control('manager', { x, y, w, h: MANAGER_ROWS, onClick: open, onKey: (key) => isPress(key) && (open(), true) });
    ui.canvas.rule(x, y, w, { title: 'The manager (0)', style: 'muted', titleStyle: on ? 'accent' : 'title' });
    const version = this.managerState();
    const { secrets } = this.views;
    const kept = !secrets ? 'reading its saved secrets' : secrets.error !== undefined ? "can't read saved secrets" : secrets.value === 0 ? 'no saved secrets' : secrets.value === 1 ? '1 saved secret' : `${secrets.value} saved secrets`;
    if (on) ui.canvas.fill(x, y + 1, w, 2, 'focus');
    ui.canvas.text(x, y + 1, `${on ? '> ' : '  '}${version.text}`, on ? 'focus' : version.style, w);
    ui.canvas.text(x, y + 2, `  ${kept}`, on ? 'focus' : 'muted', w);
  }

  private managerState(): Said {
    const { reading, value, error } = this.session.manager.version;
    if (value?.updateInProgress) return { text: 'updating now', style: 'accent' };
    if (value?.updateAvailable) return { text: 'update waiting', style: 'warn' };
    if (value?.supported === false) return { text: "can't update itself here", style: 'muted' };
    if (value && value.checked !== false) return { text: 'up to date', style: 'text' };
    return reading && !value ? { text: 'reading its version', style: 'muted' } : { text: error !== null || value ? "can't read its version" : 'its version is not read', style: 'warn' };
  }

  // The right side

  private noBot(ui: Ui, x: number, y: number, w: number): void {
    const needed = w >= 78 ? ['the address of its code, such as https://example.com/somebody/community-bot', 'its Discord token, its application id and the id of your Discord server']
      : ['the address of its code', 'its Discord token', 'its application id', 'the id of your Discord server'];
    ui.canvas.text(x, y, 'You have no bot yet.', 'title');
    const from = y + 1 + ui.canvas.gap;
    ui.canvas.text(x, from, 'To add one you need:');
    needed.forEach((row, i) => ui.canvas.text(x, from + 1 + i, `  ${row}`, 'text', w));
    const at = from + 1 + needed.length;
    const rows = para(ui, x, at, w, 'The form says where to find each of them, and what else that bot needs.');
    button(ui, 'add', x, at + rows + ui.canvas.gap, ACTIONS.add.label, { ...this.addBot(), safe: true }, w);
  }

  private needs(bot: Bot): Need[] {
    const { env, config } = this.views.view(bot.id);
    // A list that is not of now says nothing about what has to be done now.
    return this.session.list.error ? [] : needsOf(bot, Date.now(), this.views.times, env?.value && lackingOf(env.value, config?.value), this.works.hidden(bot));
  }

  /** What stands in place of the needs, or after them, with `most` reasons; null when the needs are all there is to say. */
  private rest(bot: Bot, needs: Need[], most?: number): Said | null {
    const { env, config, envAt, configAt } = this.views.view(bot.id);
    if (!env || !config) return { text: needs.length ? 'Its settings are still being read.' : 'Reading what it needs.', style: 'muted' };
    const { readAt, error } = this.session.list;
    return nothingNeedsDoing({ bot, now: Date.now(), listRead: readAt !== null && !error, needs, env: env.value, config: config.value, envAt, configAt, hidden: this.works.hidden(bot) }, most);
  }

  private topButtons(bot: Bot, needs: Need[], ui: Ui): ButtonItem[] {
    if (!needs.length) return [];
    const more = needs.length > 1 ? [{ id: 'all needs', label: `And ${needs.length - 1} more`, key: 'v', roomFor: ['And 99 more'], onPress: () => { this.listing = true; ui.focus('Close'); } }] : [];
    return [...needs[0].buttons.map((a) => this.button(ui, bot, a)), ...more].map((b) => ({ ...b, part: bot.id }));
  }

  /** The line with what the bot needs, and the one with how it is; returns the rows. */
  private head(ui: Ui, bot: Bot, needs: Need[], top: ButtonItem[], x: number, y: number, w: number): number {
    const { readAt, error } = this.session.list;
    const { times } = this.views;
    const rest = this.rest(bot, needs, needs.length ? 2 : 3);
    let used = 0;
    if (error) used += para(ui, x, y, w, `Can't read the list of your bots: ${sentence(error)} It was last read ${times.exact(readAt!)}; what stands here was so then.`, 'warn', 4);
    else if (!needs.length) {
      if (rest) used += para(ui, x, y, w, rest.text, rest.style, 6);
    } else {
      const text = needText(needs[0]);
      const at = Math.max(textCells(text), textCells(needText({ ...needs[0], text: needs[0].room ?? '' }))) + 2;
      if (top.length && at + widthOf(top) <= w) {
        ui.canvas.text(x, y, text, 'warn');
        used += buttons(ui, x + at, y, w - at, top);
      } else {
        used += para(ui, x, y, w, text, 'warn');
        used += buttons(ui, x, y + used, w, top);
      }
      if (rest?.style === 'warn' && !top.some((b) => b.key === 'v')) used += para(ui, x, y + used, w, rest.text, 'warn', 4);
    }
    if (ui.rows >= ROOMY_ROWS) used += ui.canvas.gap;
    const before = error ? 'It was so then: ' : '';
    const line = stateLine(bot, error ? readAt! : Date.now(), times, w - before.length);
    ui.canvas.text(x, y + used, before ? before + line.text.charAt(0).toLowerCase() + line.text.slice(1) : line.text, error ? 'muted' : line.style, w);
    return used + 1;
  }

  private names(ui: Ui, bot: Bot, bad: (id: string) => boolean, x: number, y: number, w: number): number {
    const wide = w >= WIDE_NAMES;
    let at = x;
    let row = 0;
    for (const place of PLACES.filter((p) => p.never(bot) === null)) {
      const active = place.opens === 'here';
      const text = wide ? (active ? `[${place.name} (${place.key})]` : ` ${place.name} (${place.key}) `) : `${place.key} ${place.name}`;
      const mark = bad(place.id);
      const cells = textCells(text) + Number(!wide && place.id in MARKED);
      if (at + cells > x + w) {
        at = x;
        row++;
      }
      const press = () => this.open(ui, place, bot);
      const on = ui.control(`place ${place.id}`, { x: at, y: y + row, w: cells, h: 1, part: () => bot.id, onClick: press, onKey: (key) => isPress(key) && (press(), true) });
      ui.canvas.text(at, y + row, mark ? `${text.trimEnd()}!` : text, on ? 'focus' : mark ? 'warn' : active ? 'chosen' : 'title');
      at += cells + 1;
    }
    return row + 1;
  }

  /** The row of names, and under it all three parts where the window has the rows for them, else the one in use. */
  private parts(ui: Ui, bot: Bot, needs: Need[], x: number, top: number, w: number, height: number): void {
    const bad = (id: string) => needs.some((n) => n.part === id && !n.plain);
    const used = this.names(ui, bot, bad, x, top, w) + (ui.rows >= ROOMY_ROWS ? ui.canvas.gap : 0);
    let y = top + used;
    const h = height - used;
    const view = this.views.view(bot.id);
    const parts = PARTS.map((id) => this.partOf(ui, bot, view, id));
    const [settings, backups] = parts.map((p) => Math.max(1, p.rows?.length ?? 1));
    const size: Record<Part, number> = { settings: 0, backups: 0, activity: 0 };
    let gap = ui.canvas.gap;
    let about = 1;
    const room = h - PARTS.length - 2 * gap;
    const least = { settings: Math.min(settings + 1, 10), backups: Math.min(backups, 5), activity: 4 };
    if (room >= least.settings + least.backups + least.activity) {
      size.settings = Math.min(settings + 1, room - least.backups - least.activity);
      const rest = room - size.settings;
      size.backups = Math.min(backups, Math.max(least.backups, Math.round(rest * 0.42)));
      size.activity = rest - size.backups;
    } else {
      if (ui.rows < ROOMY_ROWS) gap = 0;
      const left = h - PARTS.length - 2 * gap;
      const rows = { settings, backups, activity: left }[view.part];
      about = clamp(left - rows, 1, w < 60 ? 2 : 1);
      size[view.part] = Math.min(left, rows + (view.part === 'activity' ? 0 : about));
    }
    for (const part of parts) {
      const rows = size[part.id];
      this.heading(ui, bot, part, x, y++, w, rows > 0, bad(part.id));
      if (!rows) continue;
      this.openPart(ui, bot, view, part, x, y, w, rows, part.id === view.part && !(part.id === 'backups' && size.settings) ? about : 0);
      y += rows + gap;
    }
  }

  private heading(ui: Ui, bot: Bot, part: PartView, x: number, y: number, w: number, open: boolean, bad: boolean): void {
    const go = () => this.goTo(ui, bot, part.id);
    // Overview has the key 2 in a wide row of names, and a key stands on one button only.
    const twice = part.id === 'settings' && w >= WIDE_NAMES;
    const on = !open && ui.control(`line ${part.id}`, { x, y, w, h: 1, part: () => bot.id, onClick: go, onKey: (key) => isPress(key) && (go(), true) });
    if (open && !twice) ui.area({ x, y, w, h: 1, part: () => bot.id, owner: `line ${part.id}`, onClick: go });
    const title = `${open ? '' : '+ '}${NAMES[part.id]}${twice && !open ? '' : ` (${keyOf(part.id)})`}${bad ? ' !' : ''}`;
    const style = on ? 'focus' : bad ? 'warn' : part.id === this.views.view(bot.id).part ? 'accent' : 'title';
    const used = 1 + ui.canvas.rule(x, y, w, { title, style: 'muted', titleStyle: style });
    ui.canvas.text(x + used, y, `- ${open ? part.info : part.fold} `, 'muted', w - used - 1);
  }

  private openPart(ui: Ui, bot: Bot, view: BotView, { id, rows, lines }: PartView, x: number, y: number, w: number, h: number, about: number): void {
    if (lines || !rows) {
      scrollText(ui, partId(id, bot), x + 2, y, w - 2, h, { lines: lines ?? [], follow: true });
      return;
    }
    let shown = Math.min(rows.length, h - about);
    if (shown < rows.length && shown < 3) shown = Math.min(rows.length, h);
    const column = clamp(Math.max(0, ...rows.filter((r) => r.value).map((r) => textCells(r.name) + 2)), w < 60 ? 23 : 25, w < 60 ? 25 : 28);
    const textOf = (r: Row) => (r.value === '' ? r.name : `${r.name}${' '.repeat(Math.max(2, column - textCells(r.name)))}${r.value}`);
    const chosen = this.chosenRow(view, id, rows);
    list(ui, partId(id, bot), x, y, w, shown, {
      rows: rows.map((r) => ({ text: textOf(r), style: r.style })), ids: rows.map((r) => r.key), index: rows.indexOf(chosen), noun: ['line', 'lines'], clickOpens: true, markInFocusOnly: view.part !== id,
      onMove: (i) => { view.rows[id] = rows[i].key; },
      onOpen: (i) => {
        const [first] = this.rowButtons(ui, bot, view, rows[i]);
        if (first?.disabled) ui.notice(first.disabled, 'warn');
        else first?.onPress();
      },
    });
    if (view.part !== id || h - shown < 1) return;
    const text = chosen.about ?? (textCells(textOf(chosen)) > w - 2 ? `${chosen.name.trim()}: ${chosen.value}` : '');
    if (text) para(ui, x + 2, y + shown, w - 2, text, 'muted', h - shown);
  }

  private largePart(ui: Ui, bot: Bot, x: number, y: number, w: number, h: number): void {
    const view = this.views.view(bot.id);
    const part = this.partOf(ui, bot, view, view.part);
    ui.canvas.text(x, y, capital(part.info), 'muted', w);
    this.openPart(ui, bot, view, part, x, y + 1, w, h - 1, part.lines ? 0 : 2);
  }

  private partOf(ui: Ui, bot: Bot, view: BotView, id: Part): PartView {
    if (id === 'activity') return this.activity(bot, view);
    const info = (key: string, name: string, about?: string): Row => ({ key, kind: 'info', name, value: '', ...(about ? { about: sentence(about), style: 'warn' } : { style: 'muted' }) });
    if (id === 'settings') {
      const { env, config, opened } = view;
      if (!env) return { id, info: 'what the bot is given', fold: 'being read', rows: [info('reading', 'Reading its settings.')] };
      if (env.error !== undefined) return { id, info: 'what the bot is given', fold: "can't be read", rows: [info('failed', "Can't read its settings.", env.error)] };
      const rows = this.settings.mark(bot, settingRows(env.value, config?.value ?? config?.error ?? null, ui.columns >= WIDE_COLUMNS, opened.has('more'), this.settings.valuesOf(bot)));
      const waits = this.settings.waiting(bot);
      return { id, info: waits ?? 'what the bot is given', fold: waits ?? `${rows.length} of them`, rows: rows.length ? rows : [info('none', 'This bot is given no settings.')] };
    }
    const none = noBackupsText(bot);
    const { dumps, own, opened } = view;
    const read = dumps ?? own;
    const { times } = this.views;
    const rows = none !== null ? [info('none', none)] : !read ? [info('reading', 'Reading its backups.')] : read.error !== undefined ? [info('failed', "Can't read its backups.", read.error)]
      : dumps?.value ? dumpRows(bot, dumps.value, times, opened) : ownBackupRows(own!.value!, times, opened);
    const newest = rows.find((r) => r.kind === 'backup');
    const fold = none !== null ? 'none' : !read ? 'being read' : read.error !== undefined ? "can't be read" : newest ? `newest ${newest.name}` : 'none yet';
    return { id, info: 'the newest first', fold, rows: [...rows, ...dataRows(bot)] };
  }

  private activity(bot: Bot, { work, log, logError, logRead, otherLog, partLogs, partError }: BotView): PartView {
    if (work) {
      const steps = work.steps.map((s) => `${s.label}: ${s.state}`);
      const info = `what the manager does with it now: ${workWord(work.op)}`;
      return { id: 'activity', info, fold: steps.find((s) => s.endsWith(': working')) ?? info, lines: [...work.lines, ...(steps.length ? ['', ...steps] : [])] };
    }
    const part = partOf(otherLog);
    if (part !== null) {
      const info = `what its part ${part} writes${partError === null ? '' : `; it can't be read now: ${partError}`}`;
      const lines = partLogs.get(part)?.lines ?? [];
      return { id: 'activity', info, fold: info, lines: lines.length ? lines : [partError === null ? 'Nothing of it is read yet.' : "Can't read its log."] };
    }
    if ((otherLog === 'last' || otherLog === 'failed') && this.logsOf(bot).includes(otherLog)) {
      const info = otherLogText(bot, otherLog, this.views.times);
      return { id: 'activity', info, fold: info, lines: this.views.workLines(bot, otherLog) };
    }
    const info = logError !== null ? `can't be read now: ${logError}` : bot.status === 'running' ? 'what the bot is doing, the newest at the end' : 'what the bot wrote last';
    const none = logError !== null ? "Can't read its log." : logRead ? 'It has written nothing that is kept.' : 'Reading its log.';
    return { id: 'activity', info, fold: logError !== null ? info : log.lines.at(-1) ?? none, lines: log.lines.length ? log.lines : [none] };
  }

  // The two rows at the bottom: what can be done with the bot, and with the chosen line

  private chosenRow(view: BotView, id: Part, rows: Row[]): Row {
    return rows.find((r) => r.key === view.rows[id]) ?? rows[0];
  }

  private rowButtons(ui: Ui, bot: Bot, view: BotView, row: Row): ButtonItem[] {
    const part = `${bot.id} ${row.key}`;
    if (row.kind === 'setting') return row.key === 'schedule' ? [{ ...later(ACTIONS.change), part }] : this.settingButtons(ui, bot, view, row, part);
    if (row.kind === 'backup') return [{ ...later(ACTIONS.restore), part }, { ...later(ACTIONS.file), part }];
    if (row.kind === 'info') return [];
    const open = view.opened.has(row.key);
    return [{ id: 'do c', part, label: open ? 'Close it' : 'Open it', key: 'c', onPress: () => { if (!view.opened.delete(row.key)) view.opened.add(row.key); } }, ...(row.inner ? [this.addButton(bot)] : [])];
  }

  private addButton(bot: Bot): ButtonItem {
    return { id: 'do f7', ...ADD_ONE, onPress: () => this.settings.openAdd(bot) };
  }

  /** Change it, then what F8 takes off: the change that is kept, else the saved value. */
  private settingButtons(ui: Ui, bot: Bot, view: BotView, row: Row, part: string): ButtonItem[] {
    const isFile = row.key.startsWith('file ');
    const { label, key } = ACTIONS.change;
    const change = { id: 'do c', part, label, key, disabled: row.closed ?? undefined, onPress: () => (isFile ? this.openFiles(ui, bot) : this.settings.openSetting(bot, row.key)) };
    const kept = this.settings.isKept(bot, row.key);
    const off = kept ? [{ id: 'do f8', part: `${part} kept`, label: 'Drop it', key: 'f8', roomFor: [TAKE_OFF], onPress: () => this.settings.drop(bot, row.key) }]
      : row.saved && !row.closed ? [{ id: 'do f8', part, label: TAKE_OFF, key: 'f8', onPress: () => this.settings.openOff(bot, row.key) }] : [];
    // Where no line "More settings" stands, a setting is added from any other one.
    const add = row.inner || !this.settings.env(bot)?.vars?.some((v) => v.advanced) ? [this.addButton(bot)] : [];
    return [change, ...off, ...add];
  }

  private openFiles(ui: Ui, bot: Bot): void {
    const no = this.works.taken(bot);
    if (no) ui.notice(no, 'warn');
    else this.hooks.open('config', bot.id);
  }

  /** A row of the bottom: what it is about, and the buttons for it, which act on the bot where they name nothing else. */
  private buttonLine(ui: Ui, bot: Bot, label: string, text: string, given: ButtonItem[]): { rows: number; draw: (y: number) => void } {
    const items = given.map((b) => ({ part: bot.id, ...b }));
    const full = label.length + textCells(text) + 4;
    const width = widthOf(items);
    const at = [...(ui.columns >= WIDE_COLUMNS ? [32] : []), full, Math.min(full, label.length + 14)].find((c) => c + width <= ui.columns - 1);
    if (at === undefined) return { rows: buttonRows(items, ui.columns - 2), draw: (y: number) => { buttons(ui, 1, y, ui.columns - 2, items); } };
    return {
      rows: 1,
      draw: (y: number) => {
        ui.canvas.text(1, y, label, 'title');
        ui.canvas.text(label.length + 2, y, text, 'text', at - label.length - 3);
        buttons(ui, at, y, ui.columns - at, items);
      },
    };
  }

  private runButtons(ui: Ui, bot: Bot): ButtonItem[] {
    const { restart, stop, start } = ACTIONS;
    const run = offersStop(bot) ? [stop] : [start, ...(offersDatabaseStop(bot, false) ? [stop] : [])];
    return [...(bot.status === 'running' ? [restart] : []), ...run].map((a) => this.button(ui, bot, a));
  }

  private bottomLines(ui: Ui, bot: Bot, taken: Set<string | undefined>): Array<{ rows: number; draw: (y: number) => void }> {
    const line = (label: string, text: string, all: ButtonItem[]) => this.buttonLine(ui, bot, label, text, all.filter((b) => !taken.has(b.key)));
    const view = this.views.view(bot.id);
    const { id, rows } = this.partOf(ui, bot, view, view.part);
    const row = rows && this.chosenRow(view, id, rows);
    const larger = { label: 'Fill the window', key: 'z', onPress: () => this.enlarge(ui, true) };
    const kept = id === 'settings' && this.settings.count(bot) ? [{ id: 'save kept', label: this.settings.saveLabel(bot), roomFor: this.settings.saveRoom(bot), key: 'f5', main: true, onPress: () => this.settings.saveKept(bot) }] : [];
    const ofLine = row ? line(LINES[id], row.name.trim().replace(/^[+-] /, ''), [...kept, ...this.rowButtons(ui, bot, view, row)]) : line(LINES[id], 'the wheel scrolls it', [this.button(ui, bot, ACTIONS.log), ...(this.large ? [] : [larger])]);
    if (this.large) return [ofLine];
    // A bot that keeps its data in files makes its own backups, and nothing can ask it for one.
    return [line('Bot:', botName(bot), [...(bot.fleetBackup ? [this.button(ui, bot, ACTIONS.backup)] : []), ...this.runButtons(ui, bot)]), ofLine];
  }

  // Everything that needs doing

  private drawNeeds(ui: Ui, bot: Bot, needs: Need[], bar: ButtonItem[]): void {
    ui.screen('all needs');
    this.titleRow(ui);
    const { readAt, error } = this.session.list;
    const rest = this.rest(bot, needs);
    const lines: Array<string | Said> = error ? [{ text: `Can't read the list of your bots: ${sentence(error)} It was last read ${this.views.times.exact(readAt!)}, so what ${botName(bot)} needs now is not known.`, style: 'warn' }]
      : [...(needs.length ? ['The most urgent stands first.', ...needs.map((n): Said => ({ text: capital(n.text), style: n.plain ? 'text' : 'warn' }))] : []), ...(rest ? [rest] : [])];
    const close = { label: 'Close', key: 'esc', safe: true, onPress: () => { this.listing = false; } };
    const under = buttonRows(bar, ui.columns);
    page(ui, 'all needs', 1, ui.rows - 2 - under, { title: `What ${botName(bot)} needs`, lines, buttons: [close] });
    noticeLine(ui, 0, ui.rows - 1 - under);
    bottomRow(ui, bar);
  }
}
