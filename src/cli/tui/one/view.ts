import {
  applyLine, BackupEntry, Bot, BotBackups, BotConfig, BotEnv, botName, buildFrameLine, buildLogPath, containerLogPath, Frame, readBotBackups, readBotConfig, readBotEnv, readContainers, readFleetBackups, readVault,
  StreamLines,
} from '../api';
import type { Style } from '../canvas';
import { layoutOf } from '../dbtext';
import { STATUS_CHECK_STALE_MS } from '../format';
import type { Session } from '../session';
import { neediest, NO_REASON, noBackupsText, sentence, Times, timesIn } from './words';

export type Part = 'settings' | 'backups' | 'activity';

/** What a read gave; null before the first one ended. A value stays until a newer read has ended. */
export type Reading<T> = { value: T; error?: undefined } | { value?: undefined; error: string } | null;

const READ_MS = 30_000;
/** The settings of the bot that stays chosen are read again so early that the answer comes, or its read fails, before the one before is too old. */
const RENEW_MS = STATUS_CHECK_STALE_MS - READ_MS;
/** How often the screen looks whether what it shows has become too old, also when no list comes. */
const LOOK_MS = 5_000;
/** Walking down the list of bots reads nothing and opens no log for the ones in between. */
const SETTLE_MS = 300;
const MAX_LINES = 5_000;
// Codes for colours and cursor moves, whose rest would else stand in the text.
const CODES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|$)|.)/g;

/** The lines of a bot's log, gathered over several streams of it: each stream begins with lines of the one before. */
export class Log {
  readonly lines: string[] = [];
  private last: string | null = null;
  private again = false;
  private met = false;

  /** A new stream begins. */
  begin(): void {
    this.again = this.last !== null;
    this.met = false;
  }

  /** `at` is the time that docker keeps with the line: in UTC and always of one length, so two of them compare as texts. */
  add(text: string, at: string | null, times: Times): void {
    if (this.again) {
      if (at === null) return;
      if (at <= this.last!) {
        this.met = true;
        return;
      }
      this.again = false;
      if (!this.met) this.put('(Lines may be missing here.)');
    }
    if (at !== null) this.last = at;
    this.put(`${at === null ? '' : `${times.clock(Date.parse(at))}  `}${text.replace(CODES, '').trimEnd()}`);
  }

  put(line: string): void {
    this.lines.push(line);
    if (this.lines.length > MAX_LINES) this.lines.shift();
  }
}

/** The operation the manager does on a bot now, as its log tells of it. */
export interface Work {
  op: string;
  lines: string[];
  steps: string[];
}

/** What is kept of one bot while the program runs: what was read, the part in use, the chosen rows and its log. */
export class BotView {
  part: Part = 'settings';
  /** The key of the chosen row of each list. */
  readonly rows: Partial<Record<Part, string>> = {};
  readonly opened = new Set<string>();
  env: Reading<BotEnv> = null;
  config: Reading<BotConfig> = null;
  /** When the answers about the settings and the settings files came; one that a newer read has not replaced yet keeps its time. */
  envAt: number | null = null;
  configAt: number | null = null;
  /** When both were last asked for. */
  askedAt = 0;
  dumps: Reading<BackupEntry[]> = null;
  own: Reading<BotBackups> = null;
  readonly log = new Log();
  /** Whether the log of the bot has answered, with lines or without. */
  logRead = false;
  /** Why the log of the bot cannot be read now. */
  logError: string | null = null;
  work: Work | null = null;
  /** The operation that runs and has no log of its own. */
  silentOp: string | null = null;
  readFor = '';
}

interface Live {
  key: string;
  stop: () => void;
  /** The number of the newest list when the stream ended. */
  endedAt: number | null;
}

type Answer<T> = { ok: true; value: T } | { ok: false | null | 'unsure'; text: string };
const settled = <T>(r: Answer<T>): Reading<T> => (r.ok === true ? { value: r.value } : { error: r.text || NO_REASON });
/** For an answer whose body still says whether it is one. */
function checked<T extends { success?: boolean; error?: string }>(r: Answer<T>): Reading<T> {
  return r.ok === true && r.value.success !== true ? { error: r.value.error || NO_REASON } : settled(r);
}

/** The chosen bot, what is kept of each bot, and the one log stream. It reads only while the one screen shows. */
export class Views {
  chosen: string | null = null;
  /** How many secrets the manager keeps apart from the bots. */
  secrets: Reading<number> = null;
  private chosenName = '';
  private readonly views = new Map<string, BotView>();
  private shows = false;
  /** Counts the times a bot came to the screen, since each time it is read again. */
  private visit = 0;
  private live: Live | null = null;
  private timer: NodeJS.Timeout | undefined;
  private look: NodeJS.Timeout | undefined;
  /** The operations whose end was told. */
  private readonly told = new Set<string>();

  constructor(private readonly session: Session, private readonly changed: () => void, private readonly say: (text: string, style: Style) => void) {}

  get times(): Times {
    return timesIn(this.session.managerTimeZone);
  }

  bot(): Bot | undefined {
    return this.session.bot(this.chosen ?? undefined);
  }

  view(botId: string): BotView {
    const view = this.views.get(botId) ?? new BotView();
    this.views.set(botId, view);
    return view;
  }

  show(): void {
    this.shows = true;
    this.visit++;
    void this.readSecrets();
    this.follow();
    clearInterval(this.look);
    this.look = setInterval(() => {
      this.follow();
      this.changed();
    }, LOOK_MS);
    this.look.unref?.();
  }

  /** Closes the log stream; nothing is read until the screen shows again. */
  hide(): void {
    this.shows = false;
    clearInterval(this.look);
    this.close();
  }

  choose(id: string): void {
    const bot = this.session.bot(id);
    if (!bot || id === this.chosen) return;
    this.chosenName = botName(bot);
    this.close();
    this.chosen = id;
    this.visit++;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.follow();
    }, SETTLE_MS);
    this.timer.unref?.();
  }

  /** Brings the chosen bot, what is read of it and its log up to the newest list. */
  follow(): void {
    if (!this.shows) return;
    this.pick();
    const bot = this.bot();
    if (!bot) return;
    this.chosenName = botName(bot);
    if (this.timer) return;
    this.readParts(bot);
    this.followLog(bot);
  }

  private pick(): void {
    const { list } = this.session;
    if (list.readAt === null || list.error || this.bot()) return;
    if (this.chosen !== null) {
      this.close();
      // The outcome of a confirmed removal that no list with the bot followed says why it is gone, and must stay readable.
      const removal = this.session.deleteOutcomes.get(this.chosen);
      if (!removal?.removed) this.say(`${this.chosenName} is no longer in the list.`, 'warn');
    }
    this.chosen = neediest(list.bots, Date.now(), this.times)?.id ?? null;
    this.visit++;
  }

  private close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { live } = this;
    this.live = null;
    live?.stop();
  }

  private readParts(bot: Bot): void {
    const view = this.view(bot.id);
    const { main, copy } = bot.fleetBackup ?? {};
    const now = [this.visit, bot.status, bot.pendingApply, bot.activeOp, main?.lastFile, copy?.lastFile].join(' ');
    const same = view.readFor === now;
    if (same && Date.now() - view.askedAt < RENEW_MS) return;
    view.readFor = now;
    view.askedAt = Date.now();
    const put = async <T>(read: Promise<Reading<T>>, set: (r: Reading<T>) => void) => {
      const r = await read;
      if (view.readFor !== now) return;
      set(r);
      this.changed();
    };
    const { client } = this.session;
    void put(readBotEnv(client, bot.id, READ_MS).then(checked), (r) => { view.env = r; view.envAt = Date.now(); });
    void put(readBotConfig(client, bot.id, READ_MS).then(checked), (r) => { view.config = r; view.configAt = Date.now(); });
    if (same || noBackupsText(bot) !== null) return;
    if (layoutOf(bot) !== 'none') void put(readFleetBackups(client, bot.id, READ_MS).then((r) => settled(r.ok === true ? { ok: true, value: r.value.backups ?? [] } : r)), (r) => { view.dumps = r; });
    else void put(readBotBackups(client, bot.id).then(settled), (r) => { view.own = r; });
  }

  private async readSecrets(): Promise<void> {
    const list = checked(await readVault(this.session.client));
    const broken = list?.error ?? (list?.value?.vaultBroken ? list.value.vaultError || NO_REASON : undefined);
    // Only the number is kept: the answer holds the values.
    this.secrets = broken !== undefined ? { error: broken } : { value: (list?.value?.groups ?? []).filter((g) => g.type !== 'instance').reduce((n, g) => n + g.entries.length, 0) };
    this.changed();
  }

  /** One stream: the log of the work while the manager does any on the bot, else the log of the bot itself. */
  private followLog(bot: Bot): void {
    const view = this.view(bot.id);
    if (view.silentOp !== (bot.activeOp || null)) view.silentOp = null;
    const work = !!bot.activeOp && view.silentOp === null;
    const key = `${work ? 'work' : 'bot'} ${bot.status} ${bot.lastStartAt}`;
    if (this.live?.key === key) {
      // A log that ended under a bot that runs is asked for again, once with each newer list.
      const { endedAt } = this.live;
      if (endedAt === null || this.session.listSeq <= endedAt || (bot.status !== 'running' && !work)) return;
    }
    this.close();
    const live: Live = { key, stop: () => {}, endedAt: null };
    this.live = live;
    if (work) this.watchWork(live, view, bot, bot.activeOp!);
    else void this.watchBot(live, view, bot);
  }

  private open(live: Live, path: string, parse: Parameters<Session['watch']>[1], ended: (error: string | null) => void): void {
    const state: StreamLines = { lines: [], end: null };
    live.stop = this.session.watch(path, parse, state, () => {
      if (this.live !== live) return;
      if (state.end && live.endedAt === null) {
        live.endedAt = this.session.listSeq;
        ended(state.end.ok ? null : state.end.text);
      }
      this.changed();
    });
  }

  private async watchBot(live: Live, view: BotView, bot: Bot): Promise<void> {
    view.work = null;
    const r = await readContainers(this.session.client, bot.id, READ_MS);
    if (this.live !== live) return;
    const databases = [bot.fleetDb?.containerName, bot.fleetDbReplica?.containerName];
    const containers = r.ok === true ? r.value.filter((c) => !databases.includes(c.name)) : [];
    const own = containers.find((c) => c.app) ?? containers.find((c) => c.state === 'running') ?? containers[0];
    view.logError = r.ok !== true ? r.text || NO_REASON : null;
    if (!own) {
      view.logRead = true;
      live.endedAt = this.session.listSeq;
      this.changed();
      return;
    }
    view.log.begin();
    this.open(live, containerLogPath(bot, own.name), ({ event, data }: Frame) => {
      view.logRead = true;
      const d = (data ?? {}) as { log?: unknown; timestamp?: unknown; notice?: unknown; code?: unknown; error?: unknown };
      if (event === 'log' && typeof d.log === 'string') view.log.add(d.log, typeof d.timestamp === 'string' ? d.timestamp : null, this.times);
      if (event === 'damaged' && typeof d.notice === 'string') view.log.put(d.notice);
      if (event !== 'end') return {};
      return { end: d.code === 0 ? { ok: true, text: '' } : { ok: false, text: typeof d.error === 'string' ? d.error : `docker logs ended with code ${String(d.code)}` } };
    }, (error) => { view.logError = error; });
  }

  private watchWork(live: Live, view: BotView, bot: Bot, op: string): void {
    const work: Work = { op, lines: [], steps: [] };
    // Until a status frame says that something runs, the lines are those of an operation that ended earlier.
    let runs = false;
    const keys = new Map<string, number>();
    this.open(live, buildLogPath(bot), (frame: Frame) => {
      const d = (frame.data ?? {}) as { type?: string; opId?: string; steps?: Array<{ label: string; state: string }> };
      if (d.type === 'status') {
        runs = true;
        view.work = work;
      }
      if (d.type === 'steps') work.steps = (d.steps ?? []).map((s) => `${s.label}: ${s.state.replace('-', ' ')}`);
      const { line, key, end } = buildFrameLine(frame);
      applyLine({ lines: work.lines, end: null }, keys, { line: line?.replace(CODES, ''), key });
      if (!end) return {};
      if (runs && d.opId && !this.told.has(d.opId)) {
        this.told.add(d.opId);
        this.say(`${botName(bot)}: ${sentence(end.text)}`, end.ok ? 'good' : 'bad');
      }
      return { end: { ok: true, text: '' } };
    }, () => {
      if (runs) return;
      view.silentOp = op;
      this.follow();
    });
  }
}
