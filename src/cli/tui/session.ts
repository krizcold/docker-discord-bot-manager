import { Client } from '../client';
import type { CodeField, CodeShown } from './codes';
import type { ConfigEditor } from './configedit';
import type { DatabaseScreen } from './database';
import type { EnvEditor } from './envedit';
import type { DeleteScreen } from './botdelete';
import type { FilesBusy, FilesScreen } from './files';
import type { AddParts, InstallWizard } from './install';
import type { ManagerFollow, ManagerReads, ManagerScreen } from './manager';
import type { Screen } from './app';
import type { BotSettingsScreen } from './botsettings';
import type { EditRequest } from './editbody';
import type { OneScreen } from './one/screen';
import type { SourcesScreen, SourceUpdatesScreen } from './sources';
import type { StateScreen } from './statescreen';
import type { VaultScreen } from './vaultscreen';
import type { WebAuthScreen } from './webauth';
import type { GoneWork } from '../../types';
import {
  ActionKind, actionName, ActionResult, applyFrameLine, Bot, botName, buildFrameLine, buildLogPath, endResult, followStream, lifecycleAction, Outcome, PortBind, readBotList, readOrphanBackups, readReplica,
  StopKind, StreamLines, stopBot, VERSION_READ_MS,
} from './api';

export const LIST_EVERY_MS = 5000;

/** followLostProvisioning: 20 reads of the copy's state, 3 s apart. */
export const LOST_CHECK = { reads: 20, everyMs: 3000 };
const ORPHAN_LIMIT_MS = 15_000;

export type OrphanRead = Outcome<{ folders?: Array<{ id: string; dumps: number | null; folder: string }> }>;

export interface ListState {
  bots: Bot[];
  readAt: number | null;
  error: string | null;
}

/** A bot delete that ended: its text, and the first list read that started after it, which tells whether the bot is gone. */
export interface DeleteOutcome {
  name: string;
  text: string;
  listSeq: number;
  /** The manager answered that it removed the bot. */
  removed: boolean;
}

export interface ActionRun {
  kind: ActionKind;
  botId: string;
  name: string;
  result: ActionResult | null;
  progress: StreamLines | null;
  /** The result this operation's own end frame in the log gives, once it came. */
  logResult?: ActionResult;
}

/** What outlives one Ink instance: the bot list, its timer and the actions in flight (a hand-off remounts the frame). */
export class Session {
  list: ListState = { bots: [], readAt: null, error: null };
  /** How the works ended whose bot was removed meanwhile, from the newest list read; the manager drops one once it is marked seen. */
  goneWork: GoneWork[] = [];
  runs = new Map<string, ActionRun>();
  /** The newest deployment mode a list read carried; kept when a later read has none. */
  deploymentMode: string | null = null;
  /** BOT_PORT_BIND from the last list read; replaced on each read. */
  portBind: PortBind | null = null;
  /** The zone of the manager's clock, from the newest list read that carried it; the bots' hours are read in it. */
  managerTimeZone: string | null = null;
  /** Counts the outcomes given to `notice`, so that two with the same words are told apart. */
  noticeSeq = 0;
  private noticeText: string | null = null;
  /** The open install form and editors, kept here so they outlive the remount after a hand-off. */
  held: { install?: InstallWizard; addParts?: AddParts; env?: EnvEditor; config?: ConfigEditor; vault?: VaultScreen; database?: DatabaseScreen; state?: StateScreen; files?: FilesScreen; delete?: DeleteScreen; webAuth?: WebAuthScreen; manager?: ManagerScreen; sources?: SourcesScreen; sourceUpdates?: SourceUpdatesScreen; settings?: BotSettingsScreen } = {};
  /** The new screen with its Ui, when the program was started on it. */
  one: OneScreen | null = null;
  /** The version and deployment reads the Manager screen shows (manager.ts). */
  manager: ManagerReads = {
    version: { reading: false, value: null, error: null },
    deployment: { reading: false, value: null, error: null },
    images: { reading: false, value: null, error: null },
    versionSeq: 0,
    deploySeq: 0,
    imagesSeq: 0,
    joinPending: false,
    versionRead: null,
  };
  /** The manager update this session started or joined; Esc and a reopened screen keep it. */
  managerFollow: ManagerFollow | null = null;
  /** The deployment mode a PUT is setting, so a second Y sends nothing until it answers. */
  deploymentBusy: string | null = null;
  managerTimes = { pollMs: 5000, limitMs: 15 * 60_000, readMs: VERSION_READ_MS, deployReadMs: 15_000 };
  /** How long after the last Left or Right the Manager screen saves the database image hour. */
  managerHourSaveMs = 1000;
  /** The bot delete running per bot: a second Y, a reopened dialog or another key sends nothing until it answers. */
  deleting = new Map<string, string>();
  /** The last delete outcome per bot. */
  deleteOutcomes = new Map<string, DeleteOutcome>();
  /** The web login change running per bot. */
  webAuthBusy = new Map<string, string>();
  /** Counts list reads that answered, so a read that started before an outcome is not taken as the one after it. */
  listSeq = 0;
  /** The number of the last list read that ended, also when no list came. */
  listEnded = 0;
  /** A Files screen that is opened again must send nothing while the write of the one before it runs. */
  filesBusy = new Map<string, FilesBusy>();
  /** The dump folders of removed bots, read after each successful list read. */
  orphans: OrphanRead | null = null;
  /** The Database screen's call running per bot, so a screen opened again during a held restore waits for it. */
  dbBusy = new Map<string, { text: string; escape: boolean }>();
  /** The Bot settings write running per bot, so a reopened screen sends nothing until it answers. */
  settingsBusy = new Map<string, string>();
  /** Hands an edit to nano through the mounted frame: a held screen outlives the frame that opened it. */
  openEditor: ((from: Screen, request: EditRequest) => boolean) | null = null;
  /** The code field that has focus: it takes the keys first and receives a bracketed paste. */
  codeFocus: CodeField | null = null;
  /** The bots whose last provision or re-seed got no answer and are being read again. */
  lostChecks = new Set<string>();
  lostCheck = { ...LOST_CHECK };
  /** A move code per bot that was made while its code screen could not open; dropped when that screen opens. */
  moveCodes = new Map<string, CodeShown>();
  version = 0;
  private listeners = new Set<() => void>();
  private timer: NodeJS.Timeout | null = null;
  private reading = false;
  private aborts = new Set<AbortController>();
  private stopped = false;

  constructor(readonly client: Client, private now: () => number = Date.now) {}

  clock(): number {
    return this.now();
  }

  get notice(): string | null {
    return this.noticeText;
  }

  set notice(text: string | null) {
    this.noticeText = text;
    this.noticeSeq++;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  snapshot = (): number => this.version;

  changed(): void {
    this.version++;
    for (const fn of [...this.listeners]) fn();
  }

  start(everyMs = LIST_EVERY_MS): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), everyMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const a of this.aborts) a.abort();
    this.aborts.clear();
    this.held.database?.close();
    this.held.state?.close();
    this.held.files?.close();
    this.held.delete?.close();
    this.held.webAuth?.close();
    this.held.manager?.close();
    this.held.settings?.close();
    this.one?.stop();
    this.managerFollow?.stop();
    this.codeFocus = null;
    this.moveCodes.clear();
  }

  /**
   * followLostProvisioning: reads the copy's state until a seed run or a stopped one shows, or the
   * reads run out; `end` gets true when one showed, false when none did. One check per bot at a time.
   */
  async followLost(botId: string, limitMs: number, end: (started: boolean) => void): Promise<void> {
    if (this.lostChecks.has(botId)) return;
    this.lostChecks.add(botId);
    this.changed();
    void this.refresh();
    try {
      for (let i = 0; i < this.lostCheck.reads; i++) {
        const r = await readReplica(this.client, botId, limitMs);
        if (this.stopped) return;
        const rep = r.ok === true ? r.value.replica : null;
        if (rep && (rep.provisioning || rep.parkedSeed)) {
          void this.refresh();
          end(true);
          return;
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.lostCheck.everyMs);
          t.unref?.();
        });
        if (this.stopped) return;
      }
      end(false);
    } finally {
      this.lostChecks.delete(botId);
      this.changed();
    }
  }

  focusCode(f: CodeField | null): void {
    this.codeFocus = f;
    this.changed();
  }

  async refresh(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    const seq = ++this.listStarts;
    try {
      const { bots, goneWork, deploymentMode, portBind, timeZone } = await readBotList(this.client);
      this.list = { bots, readAt: this.now(), error: null };
      this.goneWork = goneWork;
      this.held.state?.listRead();
      if (deploymentMode) this.deploymentMode = deploymentMode;
      if (timeZone) this.managerTimeZone = timeZone;
      this.portBind = portBind;
      this.listSeq = seq;
      void this.readOrphans();
    } catch (err) {
      this.list = { ...this.list, error: err instanceof Error ? err.message : String(err) };
    } finally {
      this.reading = false;
      this.listEnded = seq;
      this.changed();
      if (this.rereadQueued) {
        this.rereadQueued = false;
        void this.refresh();
      }
    }
  }

  private orphanSeq = 0;
  private listStarts = 0;
  // A delete or web login outcome needs a read that starts after it; one already running started before.
  private rereadQueued = false;

  /** An outcome that reaches the shared notice with its bot's name; the list is read again after it. */
  report(name: string, text: string): void {
    this.notice = `${name}: ${text}`;
    this.changed();
    this.reread();
  }

  /** A list read that starts after now; one already running is followed by another. Returns its number, which `listSeq` reaches when it has answered. */
  reread(): number {
    if (this.reading) {
      this.rereadQueued = true;
      return this.listStarts + 1;
    }
    void this.refresh();
    return this.listStarts;
  }

  /** A delete's outcome, kept per bot; a read that starts after it tells whether the bot is gone. */
  endDelete(botId: string, name: string, text: string, removed: boolean): void {
    this.deleteOutcomes.set(botId, { name, text, listSeq: this.listStarts + 1, removed });
    this.report(name, text);
  }

  /** True once a list read that started after this bot's delete ended no longer lists the bot. */
  deletedGone(botId: string): boolean {
    const out = this.deleteOutcomes.get(botId);
    return !!out && this.listSeq >= out.listSeq && !this.list.error && !this.bot(botId);
  }

  private async readOrphans(): Promise<void> {
    const seq = ++this.orphanSeq;
    const r = await readOrphanBackups(this.client, ORPHAN_LIMIT_MS);
    if (seq !== this.orphanSeq) return;
    this.orphans = r;
    this.changed();
  }

  bot(id: string | undefined): Bot | undefined {
    return id === undefined ? undefined : this.list.bots.find((b) => b.id === id);
  }

  /** Why nothing may be sent on this bot now: its delete is running. Every screen that sends on a bot asks this. */
  sendBlock(botId: string): string | null {
    const name = this.deleting.get(botId);
    return name === undefined ? null : `The delete of ${name} is running, so nothing was sent.`;
  }

  busy(botId: string): boolean {
    if (this.deleting.has(botId)) return true;
    const run = this.runs.get(botId);
    return !!run && run.result === null;
  }

  /** `withDatabase`: a stop that stops the bot's database too. `quiet`: for a caller that follows the work itself and tells how it ended. */
  async act(bot: Bot, kind: ActionKind, withDatabase = false, quiet = false): Promise<ActionResult | null> {
    if (this.busy(bot.id)) return null;
    const run: ActionRun = { kind, botId: bot.id, name: actionName(kind, bot), result: null, progress: null };
    this.runs.set(bot.id, run);
    this.changed();
    let result: ActionResult;
    if (kind === 'stop' || kind === 'stop-database') {
      result = await stopBot(this.client, bot, withDatabase, kind);
    } else {
      result = await lifecycleAction(this.client, bot, kind, (opId) => (quiet ? void this.reread() : this.follow(run, bot, kind, opId)));
    }
    run.result = result;
    if (quiet) {
      this.changed();
      return result;
    }
    this.notice = result.text;
    this.takeLogResult(run);
    this.changed();
    void this.refresh();
    return run.result;
  }

  private follow(run: ActionRun, bot: Bot, kind: Exclude<ActionKind, StopKind>, opId: string): void {
    const progress: StreamLines = { lines: [], end: null };
    run.progress = progress;
    const abort = new AbortController();
    this.aborts.add(abort);
    const lineOf = kind === 'apply' ? applyFrameLine : buildFrameLine;
    const parse: typeof buildFrameLine = (frame) => {
      const said = endResult(kind, run.name, opId, frame);
      if (said) {
        run.logResult = said;
        this.takeLogResult(run);
      }
      return lineOf(frame);
    };
    void followStream(this.client, buildLogPath(bot), parse, progress, () => this.changed(), abort.signal)
      .finally(() => this.aborts.delete(abort));
  }

  /** An outcome the event channel could not confirm is the one the operation's own log ended with. */
  private takeLogResult(run: ActionRun): void {
    if (!run.logResult || !run.result || run.result.ok !== null) return;
    if (this.notice === run.result.text && this.runs.get(run.botId) === run) this.notice = run.logResult.text;
    run.result = run.logResult;
  }

  /** Follows a stream for a view; the returned function stops it. */
  watch(path: string, parse: Parameters<typeof followStream>[2], state: StreamLines, onChange: () => void = () => this.changed()): () => void {
    const abort = new AbortController();
    this.aborts.add(abort);
    void followStream(this.client, path, parse, state, onChange, abort.signal)
      .finally(() => this.aborts.delete(abort));
    return () => {
      abort.abort();
      this.aborts.delete(abort);
    };
  }
}
