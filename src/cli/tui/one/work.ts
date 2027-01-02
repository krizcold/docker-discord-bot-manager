import { randomUUID } from 'crypto';
import { offersDatabaseStop, offersStop } from '../app';
import { ActionResult, addAgain, backUpNow, Bot, BotChanges, botName, markWorkSeen } from '../api';
import { box, question, QuestionOptions, Step, steps } from '../boxes';
import type { Style } from '../canvas';
import { ButtonItem, buttonRows, buttons, scrollText, wrapText } from '../controls';
import type { GoneWork } from '../../../types';
import type { Session } from '../session';
import type { Ui } from '../ui';
import { BotView, stepsOf, Views } from './view';
import {
  ACTIONS, againKind, begunBy, canAddAgain, canChangeTyped, doingText, End, endTexts, itsDatabase, lineText, namesText, NO_REASON, nowText, Said, sentence, stopDatabaseText, stopText, unsavedText, untold, untoldMove, updateQuestion, waitsForOnline, workNow,
} from './words';

/** Puts a line on the screen; `onShown` is called when the window shows it, with whether that is its whole text. */
export type Say = (text: string, style: Style, onShown?: (whole: boolean) => void) => void;

export type Kind = 'start' | 'stop' | 'stop-database' | 'restart' | 'build' | 'update' | 'backup' | 'changes' | 'add';

/** What the works ask of the settings and of the form that adds a bot: a save is sent there and followed here. */
export interface Saves {
  /** Puts into use what is saved and waits; `accept` holds the questions of the manager that were answered already. */
  use: (bot: Bot, accept: BotChanges['accept']) => void;
  /** Tries the last save again. */
  again: (bot: Bot) => void;
  /** Goes to the setting that the last save changed. */
  change: (bot: Bot) => void;
  /** Opens the form that added the bot. */
  typed: (bot: Bot) => void;
  /** What is changed and not saved, in a sentence; empty for nothing. */
  unsaved: () => string;
}

/** A request of this window, until a list that was read after its end tells what came of it. */
interface Asked {
  kind: Kind;
  /** The last work that stood in the list when it was sent. */
  before: string | null;
  /** The mark of a Try again of an add, which its work has too. */
  request?: string;
  over?: { result: ActionResult; seq: number };
}

/** asked: the manager has not said yet that it began; took: it took the request, and no list can be read that tells how it ended; waits: only the bot's word that it is online is missing. */
export interface Running {
  kind: string;
  phase: 'asked' | 'took' | 'works' | 'waits';
}

interface Asking {
  name: string;
  /** The bot it is about; null for the question on leaving. */
  botId: string | null;
  options: (bot: Bot) => Omit<QuestionOptions, 'onNo'>;
}

/** The operations of the manager that are a work of the bot, which ends in an outcome. */
const WORKS = ['start', 'stop', 'restart', 'build', 'update', 'changes', 'add'];
/** A good end of these takes one line and leaves the person where they were. */
const QUIET = ['start', 'stop', 'restart', 'build', 'backup'];
const ONLY_STEP: Record<string, string | undefined> = { stop: 'Stopping', backup: 'Making the backup' };
const SEEN_MS = 15_000;
const WAITS = 'The manager waits until the bot says that it is online, 10 minutes at most.';
/** Of a new bot, whose whole form is stored when the work begins. */
const MAY_CLOSE = 'You may also close this window: the next start shows how it ended.';
const GOES_ON = 'The manager goes on by itself, and this place shows how it ends. You can look at your other bots meanwhile.';
const STYLES: Record<End['outcome'], Style> = { good: 'good', bad: 'bad', unsure: 'warn' };
const ENDED: Record<End['outcome'], string> = { good: 'done', bad: 'failed', unsure: "can't confirm how it ended" };

/** Below this many rows nothing stands between the parts of a text. */
const ROOMY_ROWS = 30;
const LOG_ROWS = 3;

const workOf = (kind: Kind) => (kind === 'stop-database' ? 'stop' : kind);
const requestOf = (kind: string, name: string) => (kind === 'add' ? `the adding of ${name}` : kind === 'changes' ? `the save of the settings of ${name}` : kind === 'stop-database' ? `the stop of the database of ${name}` : `the ${kind} of ${name}`);

/** Draws a text in at most `most` rows, the last one cut with its mark, and returns the rows. */
export function para(ui: Ui, x: number, y: number, w: number, text: string, style: Style = 'text', most = 3): number {
  const rows = wrapText(text, w);
  if (rows.length > most) rows.splice(most - 1, rows.length, rows.slice(most - 1).join(' '));
  rows.forEach((row, i) => ui.canvas.text(x, y + i, row, style, w));
  return rows.length;
}

/** What the manager does with each bot and how it ended: what this window asked for, and what the list tells of any other work. */
export class Works {
  private readonly asked = new Map<string, Asked>();
  /** The ends of requests of which the manager holds no outcome. */
  private readonly local = new Map<string, End & Pick<Asked, 'before' | 'request'>>();
  /** The outcomes that were seen here; the list says so only once the manager has noted it. */
  private readonly closed = new Set<string>();
  /** The outcomes whose results the window has shown. */
  private readonly read = new Set<string>();
  /** The outcomes whose line in the needs was hidden, until the program ends. */
  private readonly hid = new Set<string>();
  /** The outcome of each bot of which nothing is news any more; null before the first list. */
  private known: Map<string, string | undefined> | null = null;
  private asking: Asking | null = null;

  /** `lineFree` says whether the line in place has stood long enough, and calls follow() again when it has. */
  constructor(private readonly session: Session, private readonly views: Views, private readonly say: Say, private readonly changed: () => void, private readonly fits: (text: string) => boolean, private readonly lineFree: () => boolean, private readonly saves: Saves) {}

  /** Whether an end is told with a line. One whose text does not fit there whole, such as one with a warning, is not. */
  private isQuiet(end: End): boolean {
    return end.outcome === 'good' && QUIET.includes(end.kind) && this.fits(lineText(end.text));
  }

  /** Takes over which results the window shows now. */
  shown(ids: Iterable<string>): void {
    for (const id of ids) this.read.add(id);
  }

  // What there is to show of a bot

  /** What the manager does with the bot now. */
  running(bot: Bot): Running | null {
    const asked = this.asked.get(bot.id);
    const op = bot.activeOp;
    // A list that is not of now does not tell what goes on now.
    if (!this.session.list.error) {
      if (op && (WORKS.includes(op) || op === bot.chain?.kind)) return { kind: asked && workOf(asked.kind) === op ? asked.kind : op, phase: 'works' };
      if (!asked && waitsForOnline(bot)) return { kind: bot.lastWork?.waits ? bot.lastWork.kind : '', phase: 'waits' };
      if (bot.backupRunning && (!asked || asked.kind === 'backup')) return { kind: 'backup', phase: 'works' };
    }
    return asked ? { kind: asked.kind, phase: asked.over?.result.ok && this.session.list.error ? 'took' : 'asked' } : null;
  }

  /** How the last work of the bot ended, while it is still to be told here, and after it how the last move of its data did. */
  end(bot: Bot): End | null {
    return [this.local.get(bot.id) ?? untold(bot), untoldMove(bot, this.views.times)].find((end) => end && !this.closed.has(end.id)) ?? null;
  }

  /**
   * What stands in the bot's place. An end stands before a backup or a wait that goes on beside it, since the outcome of
   * these takes its place; one that is told with a line stands nowhere.
   */
  private inPlace(bot: Bot): { running: Running } | { end: End } | null {
    const running = this.running(bot);
    const end = this.end(bot);
    if (end && !this.isQuiet(end) && !this.holds(running)) return { end };
    return running && { running };
  }

  /** Whether the bot is taken by a request or an operation; a backup and a wait leave it free. */
  private holds(running: Running | null): boolean {
    return !!running && running.phase !== 'waits' && (running.phase !== 'works' || running.kind !== 'backup');
  }

  takes(bot: Bot): boolean {
    return !!this.inPlace(bot);
  }

  /** Why nothing else can be done with a bot that is taken. */
  busyText(bot: Bot): string {
    const name = botName(bot);
    if (this.running(bot)?.phase === 'took') return `How the last request for ${name} ended is not known yet. Choose another bot on the left, or wait here.`;
    return `${name} is busy. Choose another bot on the left, or wait here.`;
  }

  /** The name of what stands in the bot's place, for the screen that shows it. */
  screenOf(bot: Bot): string {
    const shown = this.inPlace(bot);
    return shown && 'end' in shown ? `end ${shown.end.id}` : `work of ${bot.id}`;
  }

  /** Whether the bot can be stopped or started again while its place shows a work. */
  free(bot: Bot): boolean {
    const shown = this.inPlace(bot);
    return !!shown && 'running' in shown && !this.holds(shown.running);
  }

  ends(bot: Bot): boolean {
    const shown = this.inPlace(bot);
    return !!shown && 'end' in shown;
  }

  hidden(bot: Bot): boolean {
    return !!bot.lastWork && this.hid.has(bot.lastWork.id);
  }

  hide(bot: Bot): void {
    if (bot.lastWork) this.hid.add(bot.lastWork.id);
  }

  /** The second line of the bot on the left, when a work or its end is what it tells; else null. */
  word(bot: Bot, chosen: boolean): Said | null {
    const running = this.running(bot);
    if (running?.phase === 'asked') return { text: workNow(workOf(running.kind as Kind)), style: 'accent' };
    const end = this.end(bot);
    if (!end || bot.activeOp || (this.isQuiet(end) && (chosen || running))) return null;
    const see = end.outcome === 'unsure' ? "can't confirm, open it" : `${ENDED[end.outcome]}, click to see`;
    return { text: chosen ? see.split(',')[0] : see, style: STYLES[end.outcome] };
  }

  // What comes with each list

  /** Takes over what the newest list says, and tells what is told with a line. */
  follow(): void {
    const { list } = this.session;
    for (const [id, asked] of this.asked) if (asked.over) this.settle(id, asked, asked.over);
    if (list.readAt === null || list.error) return;
    for (const [id, end] of this.local) {
      const bot = this.session.bot(id);
      const last = bot?.lastWork;
      if (!bot || begunBy(bot, end.request) || (last && last.id !== end.before && last.kind === workOf(end.kind as Kind))) this.local.delete(id);
    }
    if (this.asking?.botId && !this.session.bot(this.asking.botId)) this.asking = null;
    const now = new Map(list.bots.map((bot) => [bot.id, this.end(bot)] as const));
    const ids = new Map([...now].map(([id, end]) => [id, end?.id]));
    const known = this.known ??= ids;
    // There is one place for a line, so each waits until the one before it has stood.
    if (!this.lineFree()) return;
    const news = list.bots.filter((bot) => bot.id !== this.views.chosen && now.get(bot.id) && now.get(bot.id)!.id !== known.get(bot.id));
    for (const id of known.keys()) if (!ids.has(id)) known.delete(id);
    for (const [id, end] of ids) if (!news.some((bot) => bot.id === id)) known.set(id, end);
    if (news.length) {
      const worst = (['bad', 'unsure', 'good'] as const).find((o) => news.some((bot) => now.get(bot.id)!.outcome === o))!;
      this.say(`${news.map((bot) => `${botName(bot)}: ${ENDED[now.get(bot.id)!.outcome]}.`).join(' ')} Choose it on the left to see.`, STYLES[worst], () => news.forEach((bot) => known.set(bot.id, ids.get(bot.id))));
      return;
    }
    if (this.tellLine()) return;
    const gone = this.session.goneWork.find((g) => this.goneInLine(g) && !this.closed.has(g.work.id));
    if (gone) this.sayEnd(gone.botId, gone.work);
  }

  /** Tells of a work of the chosen bot that went well, once the person stays on that bot; false when there is none. */
  private tellLine(): boolean {
    const bot = this.views.bot();
    const end = bot && this.views.settled && !this.holds(this.running(bot)) ? this.end(bot) : null;
    if (!bot || !end || !this.isQuiet(end)) return false;
    this.sayEnd(bot.id, end);
    return true;
  }

  private goneInLine({ work }: GoneWork): boolean {
    return work.outcome === 'good' && this.fits(lineText(work.text));
  }

  /** Tells a good end with a line. It counts as seen once the window has shown the whole line, and is told again otherwise. */
  private sayEnd(botId: string, { id, text }: { id: string; text: string }): void {
    this.say(lineText(text), 'good', (whole) => { if (whole) this.mark(botId, id); });
  }

  /** A request has ended: the outcome in the list stands for it, and without one the answer itself does. */
  private settle(id: string, asked: Asked, { result, seq }: NonNullable<Asked['over']>): void {
    const { list, listSeq } = this.session;
    if (list.error ? result.ok : listSeq < seq) return;
    this.asked.delete(id);
    const bot = this.session.bot(id);
    if (!bot) return;
    const kind = workOf(asked.kind);
    const last = bot.lastWork;
    const told = !list.error && (!!begunBy(bot, asked.request) || (last && last.id !== asked.before && last.kind === kind) || (result.ok !== false && (bot.activeOp === kind || (kind === 'backup' && !!bot.backupRunning))));
    if (told) return;
    const text = result.ok ? `Can't confirm how ${requestOf(asked.kind, botName(bot))} ended: the manager took the request and holds no outcome of it.` : result.text;
    this.local.set(id, { id: `${id} ${seq}`, kind: asked.kind, outcome: result.ok === false ? 'bad' : 'unsure', text, steps: [], local: true, before: asked.before, request: asked.request });
  }

  /** Ends the telling of an outcome that the window has shown, here and in every other window. */
  private close(bot: Bot, end: End): void {
    if (!this.read.has(end.id)) return;
    if (end.local) this.local.delete(bot.id);
    else this.mark(bot.id, end.id);
  }

  /** Closes the end that a page of its own shows; false when the window has not shown it. */
  closeEnd(bot: Bot): boolean {
    const end = this.end(bot);
    if (!end || !this.read.has(end.id)) return false;
    this.close(bot, end);
    return true;
  }

  private mark(botId: string, workId: string): void {
    if (this.closed.has(workId)) return;
    this.closed.add(workId);
    void markWorkSeen(this.session.client, botId, workId, SEEN_MS).then((r) => {
      if (r.ok !== true) this.say(`The next start can show this again. ${r.ok === false ? sentence(r.text || NO_REASON) : `The manager did not answer (${r.text}).`}`, 'warn');
    });
  }

  // What a person does

  /** Why nothing can be sent for the bot now; null when it can. `beside`: for what goes on beside an operation. */
  taken(bot: Bot, beside = false): string | null {
    const block = this.session.sendBlock(bot.id);
    if (block) return block;
    if (!this.asked.has(bot.id) && !this.session.busy(bot.id) && (!bot.activeOp || beside)) return null;
    return this.running(bot)?.phase === 'took' ? this.busyText(bot) : `The manager works on ${botName(bot)} now. This can be done after that.`;
  }

  /** Why an action cannot be done with the bot now, by its key; null when it can. */
  why(key: string, bot: Bot): string | null {
    const name = botName(bot);
    const taken = this.taken(bot, key === 'b');
    if (taken) return taken;
    const runs = bot.status === 'running';
    if (key === 's') return bot.status === 'starting' ? `${name} is starting already.` : runs && !this.paused(bot) ? `${name} is running already.` : null;
    if (key === 'x') return offersStop(bot) || offersDatabaseStop(bot, false) ? null : `${name} is stopped already.`;
    if (key === 'e') return runs ? null : `${name} is not running. Start it with S.`;
    if (key === 'u') return bot.sourceType === 'docker-image' ? `${name} runs from a finished image, so it has no code to update from.` : null;
    if (key === 't' && bot.adding?.mixed && canChangeTyped(bot)) return `Can't confirm that all of the changed form of ${name} was saved. Change what I typed (C) sends it again.`;
    if (key === 't') return this.canAgain(bot, againKind(bot)) ? null : 'Nothing has failed that can be tried again here.';
    if (!bot.fleetBackup) return bot.dataPlace === 'json' ? `${name} keeps its data in files and makes its own backups.` : `The manager makes no backups of ${name}.`;
    if (bot.backupRunning) return `A backup of ${name} is being made now.`;
    if (bot.databaseUp !== false) return null;
    return runs ? 'No backup can be made: its database does not run.' : 'No backup can be made while its database is stopped. Start the bot first (S).';
  }

  /** Does what a key or its button says, after a question where the bot goes offline. */
  press(ui: Ui, key: string, bot: Bot): void {
    const no = this.why(key, bot);
    if (no) ui.notice(no, 'warn');
    else if (key === 'e') this.askRestart(bot);
    else if (key === 'x') this.askStop(bot);
    else if (key === 'u') this.askUpdate(bot);
    else if (key === 't') this.again(bot, againKind(bot)!);
    else this.begin(bot, key === 's' ? 'start' : 'backup');
  }

  /** Asks before the person leaves the screen while the manager works; false when nothing goes on. With `quits` the program ends then, and only what is not saved is asked about. */
  askLeave(leave: () => void, quits = false): boolean {
    const taken = this.session.list.bots.map((bot) => ({ name: botName(bot), phase: this.running(bot)?.phase })).filter((b) => b.phase);
    if (!this.saves.unsaved() && (quits || !taken.length)) return false;
    const works = taken.filter((b) => b.phase !== 'took').map((b) => b.name);
    const unknown = taken.filter((b) => b.phase === 'took').map((b) => b.name);
    const goesOn = [works.length && `The manager still works on ${namesText(works)}.`, unknown.length && `Can't confirm whether the manager still works on ${namesText(unknown)}.`].filter(Boolean).join(' ');
    this.asking = {
      name: 'leave', botId: null,
      options: () => ({
        title: quits ? 'Leave the program now?' : 'Leave this screen now?', yes: 'Leave', no: 'Stay here', onYes: leave,
        text: [this.saves.unsaved(), taken.length && `${goesOn} It finishes that by itself. ${quits ? 'This' : 'The list that comes next cannot show how it ends; this'} screen shows ${quits ? 'how it ended' : 'it'} at its next start.`].filter(Boolean).join('\n\n'),
      }),
    };
    return true;
  }

  private paused(bot: Bot): boolean {
    return !!bot.maintenance && bot.maintenance.state !== 'running';
  }

  private canAgain(bot: Bot, kind: string | null): boolean {
    if (kind === 'stop' || kind === 'stop-database') return offersStop(bot) || offersDatabaseStop(bot, false);
    if (kind === 'add') return canAddAgain(bot);
    if (kind === 'backup') return !!bot.fleetBackup;
    if (kind === 'update' || kind === 'build') return kind === 'build' || bot.sourceType !== 'docker-image';
    return kind === 'start' || kind === 'restart' || kind === 'changes';
  }

  private again(bot: Bot, kind: string): void {
    if (kind === 'stop' || kind === 'stop-database') this.askStop(bot);
    else if (kind === 'changes') this.saves.again(bot);
    // A start of a bot that runs does nothing, so what gets it going again is a restart.
    else if ((kind === 'start' && bot.status === 'running' && !this.paused(bot)) || (kind === 'restart' && unsavedText(bot, 'Restarting'))) this.askRestart(bot);
    else if (kind === 'update' && unsavedText(bot, 'Updating')) this.askUpdate(bot);
    else this.begin(bot, kind as Exclude<Kind, 'changes'>);
  }

  private ask(bot: Bot, kind: Kind, options: Asking['options']): void {
    this.asking = { name: `${kind} ${bot.id}`, botId: bot.id, options };
  }

  private askRestart(bot: Bot): void {
    const check = bot.pendingApply ? this.views.view(bot.id).check?.value : undefined;
    // An empty save does nothing for a bot that counts as stopped, as one that runs while its State is Off.
    if (check && check.need !== 'none') {
      this.ask(bot, 'changes', (b) => ({
        title: `Put the saved changes of ${botName(b)} into use?`, yes: 'Do it', no: 'Not now', onYes: () => this.saves.use(b, check.asks.map((a) => a.kind)),
        text: [check.text, ...check.asks.map((a) => a.text)].filter(Boolean).join('\n\n'),
      }));
      return;
    }
    this.ask(bot, 'restart', (b) => ({
      title: `Restart ${botName(b)}?`, yes: 'Restart it', no: 'Not now', onYes: () => this.begin(b, 'restart'),
      text: [`${botName(b)} is offline until it has started again.`, unsavedText(b, 'Restarting')].filter(Boolean).join('\n\n'),
    }));
  }

  private askUpdate(bot: Bot): void {
    this.ask(bot, 'update', (b) => ({ title: `Update ${botName(b)}?`, yes: b.status === 'running' ? 'Update and restart' : 'Update', no: 'Not now', text: updateQuestion(b), onYes: () => this.begin(b, 'update') }));
  }

  private askStop(bot: Bot): void {
    const nameOf = (id: string) => botName(this.session.bot(id) ?? { id });
    if (!offersStop(bot)) {
      this.ask(bot, 'stop-database', (b) => ({ title: `Stop the database of ${botName(b)}?`, yes: 'Stop it', no: 'Leave it running', text: stopDatabaseText(b, nameOf), onYes: () => this.begin(b, 'stop-database') }));
      return;
    }
    const ticks = bot.fleetDb || bot.fleetDbReplica ? [{ id: 'database', label: `Also stop ${itsDatabase(bot)}` }] : [];
    this.ask(bot, 'stop', (b) => ({
      title: `Stop ${botName(b)}?`, yes: 'Stop it', no: 'Leave it running', ticks, text: ({ database }) => stopText(b, !!database, nameOf),
      onYes: ({ database }) => this.begin(b, 'stop', !!database),
    }));
  }

  start(bot: Bot): void {
    this.begin(bot, 'start');
  }

  private begin(bot: Bot, kind: Exclude<Kind, 'changes'>, withDatabase = false): void {
    const end = this.end(bot);
    if (end) this.close(bot, end);
    const asked: Asked = { kind, before: bot.lastWork?.id ?? null, ...(kind === 'add' ? { request: randomUUID() } : {}) };
    this.asked.set(bot.id, asked);
    void (kind === 'backup' ? this.backUp(bot) : kind === 'add' ? this.addAgain(bot, asked.request!) : this.session.act(bot, kind, withDatabase, true)).then((result) => {
      if (this.session.isStopped) return;
      asked.over = { result: result ?? { ok: false, text: `The manager works on ${botName(bot)} already, so nothing was sent.` }, seq: this.session.reread() };
      this.changed();
    });
  }

  /** Shows a save of the bot from now on. The returned function takes how the request ended, null when the manager began nothing, and gives back the number of the first list that is read after it. */
  saving(bot: Bot): (result: ActionResult | null) => number {
    this.closeEnd(bot);
    const asked: Asked = { kind: 'changes', before: bot.lastWork?.id ?? null };
    this.asked.set(bot.id, asked);
    this.changed();
    return (result) => {
      const seq = result ? this.session.reread() : this.session.listSeq;
      if (result) asked.over = { result, seq };
      else if (this.asked.get(bot.id) === asked) this.asked.delete(bot.id);
      this.changed();
      return seq;
    };
  }

  private async addAgain(bot: Bot, request: string): Promise<ActionResult> {
    const r = await addAgain(this.session.client, bot.id, request);
    if (r.ok === null) return { ok: null, text: `Can't confirm whether the adding of ${botName(bot)} goes on: the manager did not answer (${r.text}).` };
    return { ok: r.ok, text: r.ok ? '' : sentence(r.text) };
  }

  private async backUp(bot: Bot): Promise<ActionResult> {
    const name = botName(bot);
    const r = await backUpNow(this.session.client, bot.id);
    if (r.ok === null) return { ok: null, text: `Can't confirm whether a backup of ${name} was made: the manager did not answer (${r.text}).` };
    if (r.ok && r.value.success === true) return { ok: true, text: `The backup of ${name} is made.` };
    return { ok: false, text: `${name}: ${sentence((r.ok ? r.value.error : r.text) || NO_REASON)}` };
  }

  // What is drawn

  /** The work of the bot, or how it ended, in the bot's place. */
  draw(ui: Ui, bot: Bot, x: number, y: number, w: number, h: number): void {
    const shown = this.inPlace(bot);
    if (shown && 'end' in shown) this.drawEnd(ui, bot, shown.end, x, y, w, h);
    else if (shown) this.drawRunning(ui, bot, shown.running, x, y, w, h);
  }

  private drawRunning(ui: Ui, bot: Bot, { kind, phase }: Running, x: number, y: number, w: number, h: number): void {
    const gap = ui.rows < ROOMY_ROWS ? 0 : ui.canvas.gap;
    const name = botName(bot);
    const view = this.views.view(bot.id);
    const { lastWork } = bot;
    const waited = lastWork?.waits ? lastWork : null;
    let at = y;
    ui.canvas.text(x, at++, phase === 'took' ? `You asked for ${requestOf(kind, name)}` : phase === 'waits' ? `Waiting until ${name} is online` : doingText(kind, name), 'title', w);
    at += gap;
    if (phase === 'took') {
      para(ui, x, at, w, `The manager took the request. How it ended can't be confirmed while the list of your bots can't be read: ${sentence(this.session.list.error ?? NO_REASON)} The program tries again every few seconds. You can look at your other bots meanwhile.`, 'warn', 8);
      return;
    }
    const about = phase === 'waits' ? waited?.text ?? WAITS
      : phase === 'asked' ? 'The manager was asked; waiting for its answer.'
        : kind === 'restart' ? 'It is offline until it has started again.'
          : kind === 'update' && bot.status === 'running' ? `It ${bot.report?.state === 'online' ? 'stays online' : 'goes on as it is'} until the new version starts.` : '';
    at += para(ui, x, at, w, [about, GOES_ON, kind === 'add' && phase !== 'asked' && MAY_CLOSE].filter(Boolean).join(' '), 'text', 7) + gap;
    const work = phase === 'works' && view.work?.op === bot.activeOp ? view.work : null;
    const shown = this.stepsNow(kind, phase, work, waited?.steps);
    at += steps(ui, x, at, Math.min(w, 56), shown, Date.now()) + (shown.length ? gap : 0);
    const lines = phase === 'waits' ? view.log.lines : work?.lines ?? [];
    const left = y + h - at - 1;
    if (!lines.length || left < LOG_ROWS) return;
    ui.canvas.text(x, at, phase === 'waits' ? 'What the bot writes:' : 'Its log:', 'title', w);
    scrollText(ui, 'work log', x + 2, at + 1, w - 2, left, { lines, follow: true });
  }

  private stepsNow(kind: string, phase: Running['phase'], work: BotView['work'], waited: Parameters<typeof stepsOf>[0] | undefined): Step[] {
    if (phase === 'waits') return waited ? stepsOf(waited) : [{ label: 'Waiting until it is online', state: 'working' }];
    if (work?.steps.length) return work.steps;
    const only = phase === 'works' && ONLY_STEP[workOf(kind as Kind)];
    return only ? [{ label: only, state: 'working' }] : [];
  }

  private drawEnd(ui: Ui, bot: Bot, end: End, x: number, y: number, w: number, h: number): void {
    ui.hold(end.id);
    const gap = ui.rows < ROOMY_ROWS ? 0 : ui.canvas.gap;
    const { title, said } = endTexts(end, botName(bot));
    const close = () => this.close(bot, end);
    const good = end.outcome === 'good';
    const again = !good && this.canAgain(bot, end.kind);
    // A value that keeps the bot from coming online stays in place, so the way on is to change it.
    const offline = !good && end.kind === 'changes' && end.steps.some((step) => step.id === 'online' && step.state !== 'done');
    // Of an add, what was typed can be changed as long as the manager calls it not done.
    const typed = !good && end.kind === 'add' && canChangeTyped(bot);
    const items: ButtonItem[] = [
      ...(again ? [{ ...ACTIONS.again, main: true, safe: true, onPress: () => this.again(bot, end.kind) }] : []),
      ...(offline ? [{ label: ACTIONS.change.label, key: ACTIONS.change.key, onPress: () => { if (this.closeEnd(bot)) this.saves.change(bot); } }] : []),
      ...(typed ? [{ ...ACTIONS.typed, main: !again, safe: !again, onPress: () => this.saves.typed(bot) }] : []),
      { label: good ? 'Done' : 'Close', key: 'esc', main: !again && !typed, safe: !again && !typed, onPress: close },
    ];
    const under = buttonRows(items, w);
    let at = y;
    at += para(ui, x, at, w, title, STYLES[end.outcome], said ? 3 : 5) + gap;
    if (said) at += para(ui, x, at, w, said, 'text', 5) + gap;
    at += para(ui, x, at, w, nowText(bot, Date.now()), 'text', 2) + gap;
    if (end.steps.length) at += steps(ui, x, at, Math.min(w, 56), stepsOf(end.steps), 0) + gap;
    const left = y + h - at - under - gap - 1;
    // The log that the manager keeps is that of the last work, not of a move of the data.
    if (!good && !end.local && end.kind !== 'migrate' && left >= LOG_ROWS) {
      ui.canvas.text(x, at, 'The last lines of its log:', 'title', w);
      scrollText(ui, 'end log', x + 2, at + 1, w - 2, left, { lines: this.views.workLines(bot, 'last'), follow: true });
      at += 1 + left + gap;
    }
    buttons(ui, x, at, w, items);
  }

  /** The question that is open, or the work of a bot that was removed meanwhile, when it failed or a line can't hold its end. */
  drawOver(ui: Ui): void {
    const { asking } = this;
    const bot = asking?.botId ? this.session.bot(asking.botId) : undefined;
    if (asking && (bot || !asking.botId)) {
      const done = () => { this.asking = null; };
      const { onYes, ...options } = asking.options(bot!);
      question(ui, asking.name, { ...options, onNo: done, onYes: (ticks) => { done(); onYes(ticks); } });
      return;
    }
    const gone = this.session.goneWork.find((g) => !this.goneInLine(g) && !this.closed.has(g.work.id));
    if (!gone) return;
    const { botId, name, work: { id, text } } = gone;
    box(ui, `gone ${id}`, { title: `${name}, which was removed`, text, buttons: [{ label: 'Close', key: 'esc', safe: true, onPress: () => { if (this.read.has(id)) this.mark(botId, id); } }] });
    ui.hold(id);
  }
}
