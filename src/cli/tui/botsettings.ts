import { Bot, botName, SettingsAnswer } from './api';
import { DialogKey } from './dialog';
import type { EditRequest } from './editbody';
import { FieldKey } from './field';
import { wrap } from './install';
import type { Session } from './session';

export type SettingsExit = { quit: true } | { leave: true } | undefined;
export type SectionExit = 'leave' | 'quit' | undefined;
export type SettingsKey = DialogKey & FieldKey & { escape?: boolean; return?: boolean };

export interface SettingsView {
  body: string[];
  highlight?: number;
  cursor?: { line: number; col: number };
  keys: string;
  notice?: string;
}

/** One part of the Bot settings screen; it reads what it shows each time it opens. */
export interface SettingsSection {
  readonly title: string;
  open(): void;
  /** The section is no longer shown: its forms and dialogs close and typed text is dropped. */
  close(): void;
  key(input: string, key: SettingsKey, forwardDelete: boolean): SectionExit;
  view(width: number, room: number): SettingsView;
}

/** What a section is given: the bot, and where an outcome goes while the section is not shown. */
export interface SectionContext {
  session: Session;
  botId: string;
  name: string;
  away: (text: string) => void;
  timeZone?: string;
  /** Hands a text to nano (editbody.ts); false when no editor can open now, so nothing was handed over. */
  openEditor?: (request: EditRequest) => boolean;
  options?: SettingsOptions;
}

export interface SettingsOptions {
  /** How often a running restore, download or restore from a file is read again (decision 10: every 2 s). */
  pollMs?: number;
  /** The env the host folder is read from (HOST_DATA_DIR, DATA_DIR); the dbm process's own by default. */
  env?: NodeJS.ProcessEnv;
}

export const SETTINGS_ENV_LINE = 'The token, the dev list (DEVS) and the other env values stay on the bot screen: E Env, while the bot is stopped.';

export const startSettingsText = (name: string): string => `Start ${name} to open its bot settings.`;

const bare = (text: string): string => text.replace(/[.\s]+$/, '');
export const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** The text of a write whose outcome the manager could not confirm; the section reads again after it. */
export function cantConfirmText(what: string, past: string, cause: string): string {
  return `Can't confirm whether ${what} was ${past}; read again (${bare(cause)}).`;
}

/** A notice longer than the notice line goes under the body, whole. */
export function placeNotice(view: SettingsView, width: number): SettingsView {
  if (!view.notice || view.notice.length <= width) return view;
  return { ...view, body: [...view.body, '', ...wrap(view.notice, width)], notice: undefined };
}

export interface WriteSpec<T> {
  /** The line shown while it runs. */
  busy: string;
  /** What the can't-confirm text names, and its past participle ("the keys of giveaway", "saved"). */
  what: string;
  past: string;
  /** The start of a refusal's text ("Could not save the keys of giveaway"). */
  failed: string;
  send: () => Promise<SettingsAnswer<T>>;
  done: (value: T) => string;
  /** The section's read, run after every answer so what it shows is what the bot stores. */
  reread: () => Promise<void>;
}

/** The notice, the shown state and the one-write-per-bot guard every section shares. */
export class SectionCore {
  notice: string | null = null;
  shown = false;
  readonly session: Session;
  readonly botId: string;
  readonly name: string;
  private readonly away: (text: string) => void;

  constructor(ctx: SectionContext) {
    this.session = ctx.session;
    this.botId = ctx.botId;
    this.name = ctx.name;
    this.away = ctx.away;
  }

  say(text: string | null): void {
    if (this.shown || text === null) {
      this.notice = text;
      this.session.changed();
    } else this.away(text);
  }

  busy(): string | null {
    return this.session.settingsBusy.get(this.botId) ?? null;
  }

  /** Runs one write: true when done, false when refused or unconfirmed, null when nothing was sent. */
  async write<T>(w: WriteSpec<T>): Promise<boolean | null> {
    const running = this.busy();
    if (running) {
      this.say(`${running} Wait for its answer before changing another setting.`);
      return null;
    }
    const block = this.session.sendBlock(this.botId);
    if (block) {
      this.say(block);
      return null;
    }
    this.session.settingsBusy.set(this.botId, w.busy);
    this.say(null);
    let r: SettingsAnswer<T>;
    try {
      r = await w.send();
    } finally {
      this.session.settingsBusy.delete(this.botId);
    }
    if (r.ok === true) this.say(w.done(r.value));
    else if (r.ok === false) this.say(`${w.failed}: ${sentence(r.text)}`);
    else this.say(cantConfirmText(w.what, w.past, r.ok === null ? `the manager did not answer: ${r.text}` : r.text));
    await w.reread();
    return r.ok === true;
  }
}

/** The text of a read that did not answer with a list. */
export function readFailText(setting: string, r: { ok: false | 'unsure' | null; text: string }): string {
  if (r.ok === false) return sentence(r.text);
  return `can't read the ${setting}: ${r.ok === null ? `the manager did not answer (${bare(r.text)})` : bare(r.text)}.`;
}

/** K on the bot screen: the bot's settings, read and written by its own console in its running container. */
export class BotSettingsScreen {
  pick = 0;
  current: SettingsSection | null = null;
  notice: string | null = null;
  readonly name: string;
  readonly sections: SettingsSection[];
  private left = false;

  constructor(
    private readonly session: Session,
    readonly botId: string,
    opened: Bot,
    sections: (ctx: SectionContext) => SettingsSection[],
    timeZone?: string,
    extra: Pick<SectionContext, 'openEditor' | 'options'> = {},
  ) {
    this.name = botName(opened);
    this.sections = sections({ session, botId, name: this.name, away: (text) => this.away(text), timeZone, ...extra });
  }

  private away(text: string): void {
    if (this.left) {
      this.session.report(this.name, text);
      return;
    }
    this.notice = text;
    this.session.changed();
  }

  open(): void {
    this.left = false;
  }

  close(): void {
    this.left = true;
    this.current?.close();
    this.current = null;
  }

  private leave(): SettingsExit {
    this.close();
    if (this.session.held.settings === this) this.session.held.settings = undefined;
    return { leave: true };
  }

  key(input: string, key: SettingsKey, forwardDelete = false): SettingsExit {
    if (this.current) {
      const out = this.current.key(input, key, forwardDelete);
      if (out === 'quit') return { quit: true };
      if (out === 'leave') {
        this.current.close();
        this.current = null;
      }
      this.session.changed();
      return undefined;
    }
    if (key.escape) return this.leave();
    if (input.toLowerCase() === 'q') return { quit: true };
    const n = this.sections.length;
    if (n === 0) return undefined;
    if (key.upArrow) this.pick = (this.pick + n - 1) % n;
    else if (key.downArrow) this.pick = (this.pick + 1) % n;
    else if (key.return) {
      this.notice = null;
      this.current = this.sections[this.pick];
      this.current.open();
    }
    this.session.changed();
    return undefined;
  }

  view(width: number, room: number, frameNotice?: string): SettingsView {
    if (this.current) {
      const v = this.current.view(width, room);
      return placeNotice({ ...v, notice: v.notice ?? frameNotice }, width);
    }
    const head = [`Bot settings of ${this.name}`, ''];
    const rows = this.sections.map((s, i) => `${i === this.pick ? '>' : ' '} ${s.title}`);
    const running = this.session.settingsBusy.get(this.botId);
    const body = [...head, ...rows, '', ...wrap(SETTINGS_ENV_LINE, width), ...(running ? ['', ...wrap(running, width)] : [])];
    return placeNotice({
      body,
      highlight: head.length + this.pick,
      keys: 'Enter Open  Up/Down Pick  Esc Back  Q Quit',
      notice: this.notice ?? frameNotice,
    }, width);
  }
}
