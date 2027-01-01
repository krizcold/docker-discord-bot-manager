import { randomBytes, randomUUID } from 'crypto';
import { saveTexts } from '../../../instance/changeNeeds';
import { Bot, BotChanges, BotEnv, botName, ChangesCheck, ChangesRefusal, checkChanges, EditorVar, NamedChanges, saveChanges, validateDb, VaultValue, vaultValues } from '../api';
import { box, question } from '../boxes';
import type { Style } from '../canvas';
import { list } from '../controls';
import { databaseDoubt, EnvChanges, listChanges, numberFault, sameValue, setValue } from '../envedit';
import { check, choice, field, names, namesRows, radio } from '../fields';
import { form } from '../form';
import type { Session } from '../session';
import type { Ui } from '../ui';
import { pickable } from '../vaultpick';
import type { Reading, Views } from './view';
import { capital, findText, hasLostFile, isAdded, isOwn, lackingKeys, named, namesText, NO_REASON, Row, sentence, workNow } from './words';
import type { Works } from './work';

export type SiteChoice = 'on' | 'off' | 'none';

/** The key of the choice for the dev site among what is kept. No setting has it, since a name holds no space. */
export const SITE = 'dev site';

/**
 * What became of a kept value: no store of the manager was asked to take it (typed); its request is on its way (sending); a store refused a save
 * of it (unsaved); nobody can say whether it was saved (lost); or the manager refused it, with its reason. Only a typed one ends when the settings
 * show its value: they show one also when the bot does not get it.
 */
export type Fate = 'typed' | 'sending' | 'unsaved' | 'lost' | { readonly refused: string };

/** What a change is. The value is null for a setting that is taken off; a hidden one is never drawn in clear. */
interface Sent {
  readonly value: string | null;
  readonly hidden: boolean;
  /** It holds a secret that was picked from the saved ones, which goes only into a setting that the manager hides or that is kept as a secret. */
  readonly picked?: true;
  /** The person keeps it as a secret: its name goes out with it. `hidden` is also true of a value that is only covered. */
  readonly secret?: true;
}

/** All that is known of one kept change. Nothing writes to a record: another fate is a new one. */
export interface Change extends Sent {
  readonly fate: Fate;
}

/** The changes of one bot that wait in this program, by the key of the setting. */
export type Kept = ReadonlyMap<string, Change>;
const NOTHING_KEPT: Kept = new Map();

/** Why the manager refused this value. */
export const refusedFor = (change: Change | undefined) => (typeof change?.fate === 'object' ? change.fate.refused : undefined);
export const siteOf = (kept: ReadonlyMap<string, Sent>) => kept.get(SITE)?.value as SiteChoice | undefined;

/** The kept settings as the plain calls take them. */
const envOf = (kept: ReadonlyMap<string, Sent>): EnvChanges => {
  const own = [...kept].filter(([key]) => key !== SITE);
  return { set: Object.fromEntries(own.flatMap(([key, { value }]) => (value === null ? [] : [[key, value] as const]))), removed: own.filter(([, { value }]) => value === null).map(([key]) => key) };
};
const keysOf = ({ settings = [], removed = [], secrets = [], devSite }: Partial<NamedChanges>) => [...settings, ...removed, ...secrets, ...(devSite ? [SITE] : [])];

/** A form over the screen. It holds what is typed until that was kept or sent. */
export interface OpenForm {
  /** Tells it from the other forms of its bot. */
  id: string;
  /** The key of what it changes. */
  key: () => string;
  botId: string;
  title: string;
  text: string;
  /** What it changes, for the line that says so. */
  about: string;
  help: string;
  rows: () => number;
  draw: (ui: Ui, x: number, y: number, w: number) => void;
  /** Whether what is typed differs from when it opened. */
  changed: () => boolean;
  /** Why it can't be saved yet. */
  blocked: () => string | undefined;
  put: (kept: Kept) => Kept;
  /** Takes the picked secret of this setting out of its field. */
  clear?: (key: string) => void;
  /** The field that a saved or a made value goes into now. */
  secretField?: (ui: Ui) => ValueField | null;
  /** The records that the manager refused, while the form stands open again with their values. */
  refused?: Kept;
  /** Why the last save of it was not done, and the keys of the values that the manager found wrong in that one. */
  refusal?: string;
  wrong?: readonly string[];
  /** Another way to save what the form holds now, which leaves the bot as it is; `save` gives back why it did not. */
  alone?: () => { text: string; save: () => Promise<string | null> } | null;
}

/** One save on its way: what was sent, and where to go back to when the manager takes nothing of it. */
interface Sending {
  bot: Bot;
  /** The records of the kept changes that the body holds, as they stood before it was sent. */
  changes: Kept;
  body: BotChanges;
  /** What it changed first. */
  first: string;
  form: OpenForm | null;
  /** What was kept without the form. */
  before: Kept;
  databaseTested?: boolean;
  /** The bot, which does not run, is started when this save finds nothing to do. */
  starts?: boolean;
}

/** A save of which nobody could say whether it was stored: what it sent, the mark of its request, which its work has too, and why nobody could say it. */
interface Lost {
  changes: Map<string, Sent>;
  request: string;
  why: string;
  /** The first list that was read after it was given up. */
  seq: number;
  /** The work that it began, as that list tells; null for none, and then no outcome tells what became of it. */
  work?: string | null;
}

/** A question to the manager about what a save does: the changes and the state of the bot that it asks about, and the answer once that came. */
interface Question {
  of: string;
  rest?: NodeJS.Timeout;
  said?: ChangesCheck;
  text?: string;
  style?: Style;
}

interface Over {
  name: string;
  draw: (ui: Ui, name: string, done: () => void) => void;
}

interface Pick {
  /** What the setting is called for which the list was opened. */
  name: string;
  put: (value: string) => void;
  entries: VaultValue[] | null;
  /** The chosen row. */
  index: number;
  note: string;
}

const CHECK_MS = 30_000;
const SAVE_MS = 60_000;
/** Typing asks for what saving does only once it rests. */
const REST_MS = 250;
const NO_ANSWER = 'the manager did not answer';
const MOST_RADIO = 8;
const MOST_PICKS = 10;
const PICK_KEY_COLUMNS = 30;

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const NOT_HIDDEN = 'this setting is not hidden';
/** The same of a setting of the person's own. */
export const NOT_KEPT = 'this setting is not kept as a secret';
/** What a form says of a secret that it took out, which was a saved one or of an earlier bot. */
export const tookOutText = (of: 'saved' | 'earlier', name = '', why = NOT_HIDDEN) => `The ${of === 'saved' ? 'saved secret' : 'secret of the earlier bot'}${name && ` for ${name}`} was taken out, since ${why}.`;
export const HIDDEN = 'The one saved now stays hidden. What you paste here takes its place.';
const STAYS_SECRET = 'It stays a secret. To make it plain again, take it off, save that, and add it anew. One whose name says that it is a secret is always hidden.';
export const PASTE_NAME = 'A name is typed here, not pasted. A secret belongs into the value.';
const FORM_KEYS = `F5  save, and restart the bot when it runs
F6  keep it for later, to save several changes with one restart
F3  use a saved secret; Ctrl+G  make a random one, where the form offers it
Ctrl+U  empty the field
Enter, Tab  to the next field or button
Esc  cancel`;
/** The keys of a form for a setting of the person's own. */
const OWN_KEYS = `F5  save, and restart the bot when it runs
F6  keep it for later, to save several changes with one restart
F3  use a saved secret; the setting is then kept as a secret
Ctrl+U  empty the field
Enter, Tab  to the next field or button
Esc  cancel`;
export const formHelp = (text: string, keys = FORM_KEYS) => `${text}\n\n${keys}`;

/** The value of one setting as a person changes it: a text, a number, a secret, a choice or a list. */
export class ValueField {
  value: string;
  private names: string[] | null = null;
  private typed = '';
  /** Hides a value of which nobody knows whether it is a secret, until the person wants to see it. */
  covered = false;
  /** It holds a secret that was picked from the saved ones, which nothing shows until the field was emptied. */
  picked = false;
  /** A setting of the person's own, which they can keep as a secret. */
  own = false;
  /** It is kept as a secret, whatever it holds: nothing shows it, and its name goes out with it. */
  secret = false;
  private readonly first: string;
  private readonly values: Array<{ value: string; label: string }> | null = null;

  constructor(readonly v: EditorVar, readonly label: string, start: string | undefined, private readonly touched: (isPick?: boolean) => void) {
    const now = v.sensitive ? '' : v.value ?? '';
    this.value = start ?? now;
    // Options and a list show what they hold, so a secret is one line of text whatever its row has.
    if (!v.sensitive && v.options?.length) {
      const options = v.options.map((o) => ({ value: String(o.value), label: o.label || String(o.value) }));
      const same = options.find((o) => o.value === this.value) ?? options.find((o) => o.value.trim().toLowerCase() === this.value.trim().toLowerCase());
      if (same) this.value = same.value;
      const carried = [now, this.value].find((x) => !options.some((o) => o.value.trim().toLowerCase() === x.trim().toLowerCase()));
      this.values = carried === undefined ? options : [...options, { value: carried, label: carried ? `${carried} (as it is now)` : 'not set' }];
    } else if (!v.sensitive && v.list) this.names = this.value.split(',').map((s) => s.trim()).filter(Boolean);
    this.first = this.text();
  }

  text(): string {
    if (!this.names) return this.value;
    const typed = this.typed.trim();
    return [...this.names, ...(typed && !this.names.includes(typed) ? [typed] : [])].join(',');
  }

  changed(): boolean {
    return this.text() !== this.first;
  }

  /** Whether what it holds stays hidden while it is kept. */
  get hides(): boolean {
    return this.picked || this.secret || !!this.v.sensitive;
  }

  get takesSecret(): boolean {
    return !this.values && !this.names;
  }

  put(value: string): void {
    this.value = value;
    this.touched();
  }

  pick(value: string): void {
    this.picked = true;
    if (this.own) this.secret = true;
    this.value = value;
    this.touched(true);
  }

  /** Keeps it as a secret or not. Turned off, it takes out what is left of a secret that the person did not type, and tells whether it did; what they typed stays covered. */
  keepSecret(on: boolean): boolean {
    const isOut = !on && this.picked;
    this.secret = on;
    this.covered = true;
    if (isOut) {
      this.value = '';
      this.picked = false;
    }
    this.touched();
    return isOut;
  }

  blocked(): string | undefined {
    const { v } = this;
    const empty = !this.text().trim();
    if (empty && (v.sensitive || this.secret)) return 'Paste the secret first.';
    if (empty && v.required) return 'Type a value first.';
    const fault = numberFault(v, this.value);
    if (fault === 'number') return `${this.label} takes a number.`;
    if (fault !== 'range') return undefined;
    const whole = v.step === 1 ? 'a whole number' : 'a number';
    return `${this.label} takes ${whole} ${v.min == null ? `up to ${v.max}` : v.max == null ? `from ${v.min} on` : `from ${v.min} to ${v.max}`}.`;
  }

  rows(): number {
    if (this.names) return namesRows(this.names.length);
    return this.values ? (this.values.length <= MOST_RADIO ? this.values.length : 1) : 2;
  }

  draw(ui: Ui, id: string, x: number, y: number, w: number, autofocus?: number, hint?: string): void {
    const { v } = this;
    const change = (value: string) => {
      this.value = value;
      if (!value) this.picked = false;
      this.touched();
    };
    if (this.names) {
      const people = v.key === 'DEVS';
      names(ui, id, x, y, w, {
        names: this.names, typed: this.typed, autofocus, noun: people ? ['person', 'people'] : ['entry', 'entries'], empty: people ? 'Nobody is in the list.' : 'The list is empty.',
        label: people ? 'Add a person by their Discord user id, then press Enter:' : 'Add an entry, then press Enter:',
        onChange: (next) => { this.names = next; this.touched(); }, onType: (typed) => { this.typed = typed; this.touched(); },
      });
    } else if (this.values && this.values.length <= MOST_RADIO) radio(ui, id, x, y, w, { values: this.values, value: this.value, onChange: change, autofocus });
    else if (this.values) choice(ui, id, x, y, w, { label: this.label, values: this.values, value: this.value, onChange: change, autofocus });
    else field(ui, id, x, y, w, { value: this.value, onChange: change, secret: this.hides || this.covered, placeholder: v.placeholder, autofocus, hint });
  }
}

/** The rows of `ownTicks`. */
export const TICK_ROWS = 2;
/** Draws what stands under the value of a setting of the person's own: whether it is kept as a secret, and whether the value shows. `tookOut` is told when a saved secret went out with the tick. */
export function ownTicks(ui: Ui, id: string, x: number, y: number, w: number, value: ValueField, tookOut: () => void): void {
  check(ui, `${id}secret`, x, y, 'Keep it as a secret', { checked: value.secret, onChange: (on) => { if (value.keepSecret(on)) tookOut(); } }, w);
  if (value.secret) ui.canvas.text(x, y + 1, 'It stays hidden, here and once it is saved.', 'muted', w);
  else check(ui, `${id}show`, x, y + 1, 'Show the value', { checked: !value.covered, onChange: (on) => { value.covered = !on; } }, w);
}

/** The list of the saved secrets over a form. It knows the key of the setting it was opened for, and `put` finds the field that this setting has when one is chosen. */
export class SavedSecrets {
  private pick: Pick | null = null;

  constructor(private readonly session: Session, private readonly changed: () => void) {}

  close(): void {
    this.pick = null;
  }

  open(key: string, name: string, put: (value: string) => void): void {
    const pick: Pick = this.pick = { name, put, entries: null, index: 0, note: 'Reading the saved secrets.' };
    void vaultValues(this.session.client).then((r) => {
      if (this.pick !== pick) return;
      if (r.ok !== true) pick.note = `Can't read the saved secrets: ${r.ok === null ? `the manager did not answer (${r.text}).` : sentence(r.text)}`;
      else {
        pick.entries = pickable(r.value.values, key);
        pick.note = [r.value.botsError ? `The values of your bots are missing here: ${sentence(r.value.botsError)}` : '', pick.entries.length ? 'Choose one. Its value goes into the field and stays hidden.' : 'No secret is saved yet.'].filter(Boolean).join(' ');
      }
      this.changed();
    });
  }

  draw(ui: Ui): void {
    if (!this.pick) return;
    const { pick } = this;
    const { name, put, entries, note } = pick;
    const close = () => this.close();
    const rows = entries?.length ? Math.max(3, Math.min(MOST_PICKS, entries.length)) : 0;
    // The list opens as a layer of its own, so that it gets the focus when it comes.
    box(ui, rows ? 'saved secrets' : 'saved secrets, none yet', { title: `Use a saved one for ${name}`, text: note, h: rows, buttons: [{ label: 'Close', key: 'esc', onPress: close }] }, (x, y, w, h) => {
      if (!rows) return;
      list(ui, 'saved', x, y, w, h, {
        rows: entries!.map((e) => `${e.key.padEnd(PICK_KEY_COLUMNS)} from ${e.source}`), index: pick.index, noun: ['saved one', 'saved ones'], clickOpens: true,
        onMove: (i) => { pick.index = i; },
        onOpen: (i) => { close(); put(entries![i].value); },
      });
    });
  }
}

const RESTARTS = ' and restart';
/** Whether the app runs for a save: one that runs while the State is Off counts as one that does not. */
const runs = (bot: Bot) => bot.status === 'running' && bot.maintenance?.state !== 'off';
/** The words for what a save does to the bot, by the manager's answer: the end of the button that sends it, and what a kept line says. Without an answer they say no more than that it saves. */
const doing = (bot: Bot, said: ChangesCheck | undefined) => (!said?.starts || said.need === 'none' ? { button: '', line: 'saves it' } : { button: runs(bot) ? RESTARTS : ' and start', line: 'puts it into use' });

/** The settings of the bots as they are changed here: the forms, what is kept for later, and the one request that saves it. */
export class Settings {
  private readonly kept = new Map<string, Kept>();
  private open: OpenForm | null = null;
  private readonly saved: SavedSecrets;
  private readonly overs: Over[] = [];
  /** What saving the open form does. */
  private asked: Question | undefined;
  /** What saving the kept changes of each bot does. */
  private readonly told = new Map<string, Question>();
  /** The requests whose answers were lost. */
  private readonly lost = new Map<string, Lost[]>();
  /** For a bot whose save was answered with 200, its settings as they had been read by then. A later reading shows what that save left in the stores. */
  private readonly readBefore = new Map<string, Reading<BotEnv>>();
  /** The keys of what the last save of each bot sent that the manager did not refuse, and what it changed first. */
  private readonly last = new Map<string, { keys: string[]; first: string }>();

  /**
   * `say` shows news, which stays for a moment, and `tell` answers what the person just did. `site` opens the form of the dev site and is told
   * when a save turned the site on.
   */
  constructor(
    private readonly session: Session, private readonly views: Views, private readonly works: () => Works, private readonly say: (text: string, style: Style) => void,
    private readonly tell: (text: string, style: Style) => void, private readonly changed: () => void,
    private readonly site: { openForm: (bot: Bot) => void; sent: (bot: Bot) => void },
  ) {
    this.saved = new SavedSecrets(session, changed);
  }

  // What is kept

  keptOf(botId: string): Kept {
    return this.kept.get(botId) ?? NOTHING_KEPT;
  }

  env(bot: Bot): BotEnv | undefined {
    return this.views.view(bot.id).env?.value;
  }

  /** The kept values of the settings. */
  valuesOf(bot: Bot): Record<string, string> {
    return envOf(this.keptOf(bot.id)).set;
  }

  private keep(botId: string, kept: Kept): void {
    if (kept.size) this.kept.set(botId, kept);
    else this.kept.delete(botId);
  }

  /** Whether two values of a setting are the same one, as the bot takes them. */
  isSame(botId: string, key: string, a: string | null, b: string | null): boolean {
    return sameValue(this.views.view(botId).env?.value?.vars?.find((v) => v.key === key), a, b);
  }

  /**
   * The record of a value: the one that is kept, or that the open form had refused, for this very value; else a new one, which is lost when a request
   * without an answer sent the same. Whether it is a secret is what the form says now, and a refusal counts only for a value that was sent in the same way.
   */
  private recordOf(botId: string, kept: Kept, key: string, value: string | null, hides: boolean, picks: boolean, secret: boolean): Change {
    const all = [kept, this.open?.botId === botId ? this.open.refused : undefined].map((records) => records?.get(key)).filter(this.holds(botId, key, value));
    const same = all.find((r) => !!r!.secret === secret);
    if (same) return (same.hidden || !hides) && (same.picked || !picks) ? same : { ...same, hidden: same.hidden || hides, ...(picks ? { picked: true } : {}) };
    const known = all.find((r) => typeof r!.fate !== 'object');
    const lost = this.unanswered(botId, key, value);
    const before = known ?? all[0] ?? lost;
    return { value, hidden: hides || !!before?.hidden, ...(picks || before?.picked ? { picked: true } : {}), ...(secret ? { secret: true } : {}), fate: known?.fate ?? (lost ? 'lost' : 'typed') };
  }

  private holds(botId: string, key: string, value: string | null) {
    return (r: Sent | undefined) => !!r && this.isSame(botId, key, r.value, value);
  }

  /** Whether two records change a setting to the same value and both keep it as a secret, or neither does. */
  private isAlike(botId: string, key: string, a: Sent, b: Sent): boolean {
    return !!a.secret === !!b.secret && this.isSame(botId, key, a.value, b.value);
  }

  /** What an unsettled request without an answer sent for this setting, when that is this very value. */
  private unanswered(botId: string, key: string, value: string | null): (Sent & { why: string }) | undefined {
    const isIt = this.holds(botId, key, value);
    return (this.lost.get(botId) ?? []).flatMap(({ changes, why }) => {
      const sent = changes.get(key);
      return sent && isIt(sent) ? [{ ...sent, why }] : [];
    })[0];
  }

  /** Whether nobody can say that the kept value was saved, or that it was not. A refused one can have been stored by an earlier request. */
  private isUnsure(botId: string, key: string, { value, fate }: Change): boolean {
    return !!this.unanswered(botId, key, value) || fate === 'sending' || fate === 'lost';
  }

  /** The changes once a setting has this value, or is taken off (null). A value that is as it was saved is no change, unless it was typed, sent and is not known as saved, or is kept as a secret from now on. */
  change(botId: string, vars: EditorVar[], kept: Kept, key: string, value: string | null, hides = false, picks = false, secret = false): Kept {
    const isChange = secret || listChanges(vars, setValue(vars, { set: {}, removed: [] }, key, value)).length > 0;
    const record = this.recordOf(botId, kept, key, value, hides, picks, secret);
    return this.put(kept, key, isChange || (record.fate !== 'typed' && !record.picked) ? record : null);
  }

  /** The changes with this choice for the dev site; `now` is the one that holds already. */
  choose(botId: string, kept: Kept, choice: SiteChoice, now: SiteChoice | null): Kept {
    const record = this.recordOf(botId, kept, SITE, choice, false, false, false);
    return this.put(kept, SITE, choice !== now || record.fate !== 'typed' ? record : null);
  }

  /** Whether the settings show this value, or for null that none is saved. A secret is never shown: a plain row with its value does not have the choice. */
  private isShown(botId: string, key: string, { value, secret }: Sent): boolean {
    return !secret && !listChanges(this.views.view(botId).env?.value?.vars ?? [], envOf(new Map([[key, { value, hidden: false }]]))).length;
  }

  private put(kept: Kept, key: string, record: Change | null): Kept {
    const next = new Map(kept);
    next.delete(key);
    return record ? next.set(key, record) : next;
  }

  count(bot: Bot): number {
    return this.keptOf(bot.id).size;
  }

  /** The button that saves what is kept. */
  saveLabel(bot: Bot): string {
    return `Save ${plural(this.count(bot), 'change')}${doing(bot, this.saidOf(bot)).button}`;
  }

  /** The longest words of that button: the bot can start or stop, and a kept change can go, by news. */
  saveRoom(bot: Bot): string[] {
    return [`Save ${'9'.repeat(Math.max(2, String(this.count(bot)).length))} changes${RESTARTS}`];
  }

  /** What is kept for the bot, in a few words; null for nothing. */
  waiting(bot: Bot): string | null {
    const all = this.count(bot);
    if (!all) return null;
    const kept = [...this.keptOf(bot.id)];
    const sending = kept.filter(([, { fate }]) => fate === 'sending').length;
    const lost = kept.filter(([key, change]) => this.isUnsure(bot.id, key, change)).length - sending;
    if (lost === all) return `${plural(all, 'change')} sent, can't confirm`;
    const parts = ([[all - sending - lost, 'not saved'], [sending, workNow('changes')], [lost, "can't confirm"]] as const).filter(([n]) => n);
    return parts.length === 1 ? `${plural(all, 'change')}, ${parts[0][1]}` : parts.map(([n, word]) => `${n} ${word}`).join(', ');
  }

  private nameOf(bot: Bot, key: string): string {
    const env = this.env(bot);
    return key === SITE ? 'the dev site' : named(env?.vars?.find((v) => v.key === key) ?? { key }, env?.tokenVarName)[0];
  }

  isKept(bot: Bot, key: string): boolean {
    return this.keptOf(bot.id).has(key);
  }

  drop(bot: Bot, key: string): void {
    const kept = this.keptOf(bot.id);
    const change = kept.get(key);
    const unsure = !!change && this.isUnsure(bot.id, key, change);
    this.keep(bot.id, this.put(kept, key, null));
    const isSaved = this.env(bot)?.vars?.some((v) => v.key === key && v.isSet);
    const isShown = !!change && key !== SITE && this.isShown(bot.id, key, change);
    this.tell(`That change is dropped.${unsure ? " Can't confirm whether it was saved." : isShown ? ' The settings show it already, so the next save can still store it.' : isSaved ? ' The value from before stays.' : ''}`, 'accent');
    this.ask();
  }

  /** Ends the keeping of a choice about the dev site, since another one was stored. */
  dropSite(botId: string): void {
    this.stored(botId, [SITE]);
  }

  /** The keys of the picked secrets among these changes that are not kept as secrets and whose settings the manager does not hide any more. */
  private bareOf(bot: Bot, changes: ReadonlyMap<string, Sent>): string[] {
    const vars = this.env(bot)?.vars;
    return vars ? [...changes].filter(([key, { picked, secret }]) => picked && !secret && !vars.some((v) => v.key === key && v.sensitive)).map(([key]) => key) : [];
  }

  /** Whether no row of the bot describes this setting, so that a person added it or is about to. */
  private isOwnKey(bot: Bot, key: string): boolean {
    const env = this.env(bot);
    const v = env?.vars?.find((x) => x.key === key);
    return key !== SITE && (!v || isOwn(v, env!.tokenVarName));
  }

  /** Ends the keeping of these picked secrets, and gives back the sentences that say so. `own` is the key of the form that says them. */
  private takeOut(bot: Bot, keys: string[], own?: string): string {
    const kept = this.keptOf(bot.id);
    const isOut = (key: string) => keys.includes(key) && !!kept.get(key)?.picked;
    const unsure = [...kept].some(([key, change]) => isOut(key) && this.isUnsure(bot.id, key, change));
    this.keep(bot.id, new Map([...kept].filter(([key]) => !isOut(key))));
    return [...keys.map((key) => tookOutText('saved', key === own ? '' : this.nameOf(bot, key), this.isOwnKey(bot, key) ? NOT_KEPT : NOT_HIDDEN)), ...(unsure ? ["Can't confirm whether it was saved before."] : [])].join(' ');
  }

  /** Takes each picked secret out of the form and of what is kept whose setting the manager does not hide any more. Tells whether there was one, after it has said so. */
  private tookOut(bot: Bot, next: OpenForm | null): boolean {
    const keys = this.bareOf(bot, next ? next.put(this.keptOf(bot.id)) : this.keptOf(bot.id));
    if (!keys.length) return false;
    const inForm = next ? this.bareOf(bot, next.put(NOTHING_KEPT)) : [];
    const text = this.takeOut(bot, keys, next?.key());
    for (const key of inForm) next!.clear?.(key);
    if (next && this.open) this.refuse(this.open, text);
    else this.tell(text, 'warn');
    return true;
  }

  /** What is kept and would be lost with the program, in sentences without any value. */
  unsaved(): string {
    const named = (sent: boolean) => this.session.list.bots.flatMap((bot) => {
      const keys = [...this.keptOf(bot.id)].filter(([key, change]) => this.isUnsure(bot.id, key, change) === sent).map(([key]) => key);
      return keys.length ? [`${namesText(keys.map((key) => this.nameOf(bot, key)))} of ${botName(bot)}`] : [];
    }).join('; ');
    const [typed, sent] = [named(false), named(true)];
    return [typed && `Changed, not saved, and lost when you leave: ${typed}.`, sent && `Can't confirm whether these changes were saved: ${sent}. What you typed of them is lost when you leave.`].filter(Boolean).join(' ');
  }

  /** The rows of the settings with the marks of what is kept, and a row for each kept change that has none. */
  mark(bot: Bot, rows: Row[]): Row[] {
    const kept = this.keptOf(bot.id);
    if (!kept.size) return rows;
    const keys = [...kept.keys()].filter((key) => key !== SITE);
    const env = this.env(bot);
    const { line } = doing(bot, this.saidOf(bot));
    const bare = this.bareOf(bot, kept);
    const marked = (key: string, name: string, now: string | null): Row => {
      const v = env?.vars?.find((x) => x.key === key);
      const change = kept.get(key)!;
      const { value: to, fate, secret } = change;
      const what = to === null ? 'taken off' : !v && key !== SITE ? 'added' : 'changed';
      const choice = !secret || v?.sensitive ? '' : v ? ' to a secret' : ' as a secret';
      const saves = (what: string) => (bare.includes(key) ? `The saved secret is not sent, since ${NOT_HIDDEN}.` : `Save (F5) ${what}.`);
      const as = (value: string, about: string): Row => ({ key, kind: 'setting', name, value, style: 'warn', about });
      if (fate === 'lost') return as("sent, can't confirm", `${name.trim()}: can't confirm whether this change was saved, since ${this.unanswered(bot.id, key, to)?.why ?? NO_ANSWER}. ${saves('sends it again')}`);
      if (fate === 'sending') return as(`${what}, ${workNow('changes')}`, `${name.trim()}: ${what}, ${workNow('changes')}.`);
      if (typeof fate === 'object') return as(`${what}, refused`, sentence(fate.refused));
      if (fate === 'unsaved' && key !== SITE && this.isShown(bot.id, key, change)) return as(`${what}, not saved`, `${name.trim()}: not saved, though the settings show it. ${saves('sends it again')}`);
      const before = now === null ? '' : choice ? ' Now: not a secret.' : v?.value && !v.isSet ? ` No value of it is saved now; the bot's own is ${now}.` : ` Now: ${now}.`;
      return as(`${what}${choice}, not saved`, `${name.trim()}: ${what}${choice}, not saved.${before} ${saves(line)}`);
    };
    const out = rows.map((r) => (keys.includes(r.key) ? { ...r, ...marked(r.key, r.name, r.value) } : r));
    const fold = rows.find((r) => r.key === 'more' && r.name.startsWith('+'));
    const inside = fold ? keys.filter((key) => env?.vars?.find((v) => v.key === key)?.advanced && !rows.some((r) => r.key === key)) : [];
    if (inside.length) out[rows.indexOf(fold!)] = { ...fold!, value: `${fold!.value}, ${inside.length} changed`, style: 'warn' };
    const others = [...keys.filter((key) => !inside.includes(key) && !rows.some((r) => r.key === key)).map((key) => marked(key, this.nameOf(bot, key), null)), ...(kept.has(SITE) ? [marked(SITE, 'Dev site', null)] : [])];
    const at = out.findIndex((r) => r.key === 'files' || r.key === 'more' || r.key.startsWith('file '));
    out.splice(at < 0 ? out.length : at, 0, ...others);
    return out;
  }

  /** Takes over a newer list and newer settings: a kept value that they show is no change any more when it was never sent, or when a save after its refused one brought the stores in line. */
  follow(): void {
    const { list: { readAt, error } } = this.session;
    if (readAt !== null && !error) {
      for (const all of [this.kept, this.told, this.lost, this.last, this.readBefore]) for (const id of all.keys()) if (!this.session.bot(id)) all.delete(id);
      if (this.open && !this.session.bot(this.open.botId)) this.close();
      this.settleLost();
    }
    for (const [id, kept] of this.kept) {
      const read = this.views.view(id).env;
      const env = read?.value;
      if (!env?.vars || env.storeBroken || this.sending.has(id)) continue;
      const inLine = this.readBefore.has(id) && this.readBefore.get(id) !== read;
      if (inLine) this.readBefore.delete(id);
      this.stored(id, [...kept].filter(([key, change]) => key !== SITE && (change.fate === 'typed' || (inLine && change.fate === 'unsaved')) && this.isShown(id, key, change)).map(([key]) => key));
    }
    const bot = this.open && this.session.bot(this.open.botId);
    if (bot && !this.env(bot)?.storeBroken && this.bareOf(bot, this.open!.put(NOTHING_KEPT)).length) this.tookOut(bot, this.open);
    this.ask();
  }

  /** The work that the request began, open or ended, as the list tells; null for none. */
  private begunBy({ request }: Lost, { chain, lastWork }: Bot): string | null {
    return [chain, lastWork].find((work) => work?.request === request)?.id ?? null;
  }

  /** Ends the keeping of what a save without an answer sent, once the work that it began says that the changes are stored and nothing that the manager shows speaks against it. */
  private settleLost(): void {
    for (const [id, all] of this.lost) for (const sent of all) {
      const bot = this.session.bot(id)!;
      const { changes } = sent;
      if (sent.work === undefined && this.session.listSeq >= sent.seq) {
        sent.work = this.begunBy(sent, bot);
        // An older one that began a work may have been stored, and only that work tells.
        if (sent.work === null) this.unlose(id, [...changes.keys()], (other) => other !== sent && other.work === null);
      }
      const { work } = sent;
      const { lastWork: last } = bot;
      const env = this.env(bot);
      if (this.sending.has(id) || !env?.vars || env.storeBroken || !work || last?.id !== work || !last.steps.some((s) => s.id === 'save' && s.state === 'done')) continue;
      const isHidden = (key: string) => env.vars!.some((v) => v.key === key && v.sensitive && v.isSet);
      const shown = listChanges(env.vars, envOf(changes)).every(({ key, value }) => value !== null && isHidden(key)) && [...changes].every(([key, { secret }]) => !secret || isHidden(key));
      const site = siteOf(changes);
      if (!shown || (site && (bot.devSiteChoice ?? 'on') !== site)) continue;
      this.keep(id, new Map([...this.keptOf(id)].flatMap(([key, change]): Array<[string, Change]> => {
        const what = changes.get(key);
        if (!what || !this.isSame(id, key, what.value, change.value)) return [[key, change]];
        // The same value with the other tick is another change, and nothing has sent that one yet.
        return this.isAlike(id, key, what, change) ? [] : [[key, { ...change, fate: change.fate === 'lost' ? 'typed' : change.fate }]];
      })));
      this.unlose(id, [...changes.keys()], (other) => other.seq <= sent.seq);
      if (site === 'on') this.site.sent(bot);
    }
  }

  /** Ends what is held of changes that are stored: their keeping, and what lost requests sent for the same settings before. */
  private stored(botId: string, keys: string[]): void {
    if (!keys.length) return;
    this.keep(botId, new Map([...this.keptOf(botId)].filter(([key]) => !keys.includes(key))));
    this.unlose(botId, keys, () => true);
  }

  /** Hides these settings in what was read before they were stored as secrets, until the next reading has them so. */
  private cover(bot: Bot, keys: string[]): void {
    for (const v of this.env(bot)?.vars ?? []) if (keys.includes(v.key)) Object.assign(v, { sensitive: true, isSet: true, value: '' });
  }

  /** Marks what a refused store left of the sent changes as not saved. One of which an earlier request can have been stored stays unsure, unless the manager names it. */
  private unstored(botId: string, sent: Kept, named: string[]): void {
    this.readBefore.delete(botId);
    this.keep(botId, new Map([...this.keptOf(botId)].map(([key, change]) => [key, sent.has(key) && (change.fate === 'typed' || named.includes(key)) ? { ...change, fate: 'unsaved' } : change])));
    for (const key of named) if (sent.has(key)) this.unlose(botId, [key], ({ changes }) => this.holds(botId, key, sent.get(key)!.value)(changes.get(key)));
  }

  /** Takes these settings out of the lost requests: what they sent for them is no longer what a value typed anew can be. */
  private unlose(botId: string, keys: string[], of: (lost: Lost) => boolean): void {
    const without = (lost: Lost): Lost[] => {
      if (of(lost)) for (const key of keys) lost.changes.delete(key);
      return lost.changes.size ? [lost] : [];
    };
    this.lost.set(botId, (this.lost.get(botId) ?? []).flatMap(without));
  }

  // The forms

  /** Why the settings of the bot can't be changed now. */
  private why(bot: Bot): string | null {
    const env = this.views.view(bot.id).env;
    return this.works().taken(bot) ?? (env?.value ? null : env ? `The settings of ${botName(bot)} can't be read now: ${sentence(env.error)}` : `The settings of ${botName(bot)} are still being read.`);
  }

  show(next: OpenForm): void {
    this.open = next;
    this.saved.close();
    clearTimeout(this.asked?.rest);
    this.asked = undefined;
    this.touched();
  }

  private close(): void {
    this.open = null;
    this.saved.close();
    clearTimeout(this.asked?.rest);
  }

  private cancel(next: OpenForm): void {
    this.close();
    this.askAgain(next.botId);
  }

  /** What a form calls when something in it was changed. */
  readonly touched = (): void => {
    if (this.open) this.open.refusal = undefined;
    this.ask();
  };

  private refuse(form: OpenForm, text: string | undefined, wrong: string[] = []): void {
    form.refusal = text;
    form.wrong = wrong;
  }

  openSetting(bot: Bot, key: string): void {
    const no = this.why(bot);
    if (no) return this.tell(no, 'warn');
    if (key === SITE) return this.site.openForm(bot);
    this.showSetting(bot, key);
  }

  private showSetting(bot: Bot, key: string): void {
    const env = this.env(bot)!;
    const stored = env.vars?.find((v) => v.key === key);
    const bare = this.bareOf(bot, this.keptOf(bot.id)).filter((k) => k === key);
    const took = bare.length ? this.takeOut(bot, bare, key) : undefined;
    // One that is no row yet was added here, or is one that the manager needs and does not describe.
    const next = this.valueForm(bot, stored ?? { key, required: !!env.missing?.includes(key) }, env);
    this.show(next);
    if (took) this.refuse(next, took);
  }

  private valueForm(bot: Bot, v: EditorVar, env: BotEnv): OpenForm {
    const [name, about] = named(v, env.tokenVarName);
    const { value: start, hidden: hides = false, picked: wasPicked, secret: wasSecret = false } = this.keptOf(bot.id).get(v.key) ?? {};
    const own = wasSecret || this.isOwnKey(bot, v.key);
    const hasTicks = own && !v.sensitive;
    // It can be hidden for its old value alone, and then only its name in the request keeps a new one hidden.
    const staysSecret = isAdded(v, env.tokenVarName) && !!v.sensitive && !!v.isSet;
    let isPicked = !!wasPicked;
    const value: ValueField = new ValueField(hides ? { ...v, options: undefined, list: false } : v, name, start ?? undefined, (isPick) => {
      isPicked = isPick || (isPicked && value.picked);
      this.touched();
    });
    value.picked = own ? isPicked : hides;
    // The value of a setting that is no row of the list may be a secret.
    Object.assign(value, { own, secret: wasSecret, covered: hasTicks && (hides || !v.isSet) });
    const text = [
      capital(sentence(about)), findText(name), v.defaultValue && !v.sensitive ? `The bot came with: ${v.defaultValue}.` : null, v.value && !v.isSet && !v.sensitive ? 'No value of it is saved now.' : null,
      v.undecryptable ? "The saved value can't be read any more. Enter it again." : v.sensitive && v.isSet ? HIDDEN : null, staysSecret ? STAYS_SECRET : null,
    ];
    return {
      id: `set ${v.key}`, key: () => v.key, botId: bot.id, title: `${name} of ${botName(bot)}`, text: text.filter(Boolean).join('\n'), about: name,
      help: formHelp('Type or paste the new value, then press the Save button. Nothing changes before that. A secret shows as stars.', own ? OWN_KEYS : FORM_KEYS),
      rows: () => value.rows() + (hasTicks ? TICK_ROWS : 0),
      draw: (ui, x, y, w) => {
        value.draw(ui, 'value', x, y, w, 2);
        if (hasTicks) ownTicks(ui, '', x, y + value.rows(), w, value, this.toldTookOut);
      },
      changed: () => value.changed() || value.secret !== wasSecret, blocked: () => value.blocked(),
      put: (kept) => this.change(bot.id, env.vars ?? [], kept, v.key, value.text(), value.hides || value.covered, isPicked, value.secret || (staysSecret && !!value.text().trim())), clear: () => this.showSetting(bot, v.key), secretField: () => (value.takesSecret ? value : null),
    };
  }

  /** The open form says that the tick took a saved secret out. */
  private readonly toldTookOut = () => this.open && this.refuse(this.open, tookOutText('saved', '', NOT_KEPT));

  openAdd(bot: Bot): void {
    const no = this.why(bot);
    if (no) return this.tell(no, 'warn');
    const env = this.env(bot)!;
    let key = '';
    const value = new ValueField({ key: '' }, 'the new setting', '', this.touched);
    Object.assign(value, { own: true, covered: true });
    const taken = () => env.vars?.some((v) => v.key === key.trim()) || this.isKept(bot, key.trim());
    this.show({
      id: 'add', key: () => key.trim(), botId: bot.id, title: `Add a setting to ${botName(bot)}`, about: 'the new setting',
      text: 'For a setting that is not in the list. The bot reads it by its name, so type the name as the bot expects it.',
      help: formHelp('To give a setting another name, keep Take it off (F8) for the old one and add one with the new name: both go in one save. The program does not know a saved secret, so that one has to be entered again, with the tick "Keep it as a secret". A setting with that tick is never shown again, here or in the list, whatever it is called.', OWN_KEYS),
      rows: () => 5 + TICK_ROWS,
      draw: (ui, x, y, w) => {
        ui.canvas.text(x, y, 'Its name:', 'title', w);
        field(ui, 'name', x, y + 1, w, { value: key, hint: false, noPaste: PASTE_NAME, autofocus: 2, onChange: (next) => { key = next; this.touched(); } });
        ui.canvas.text(x, y + 2, 'Its value:', 'title', w);
        value.draw(ui, 'value', x, y + 3, w);
        ownTicks(ui, '', x, y + 5, w, value, this.toldTookOut);
      },
      changed: () => key !== '' || value.changed() || value.secret,
      blocked: () => (!key.trim() ? 'Type its name first.' : /[\s=]/.test(key.trim()) ? 'A name holds no space and no =.' : taken() ? `${key.trim()} is in the list already. Change it there.` : value.blocked()),
      put: (kept) => this.change(bot.id, [], kept, key.trim(), value.text(), value.hides || value.covered, value.picked, value.secret),
      clear: () => {
        value.picked = false;
        value.put('');
      },
      secretField: () => value,
    });
  }

  openOff(bot: Bot, key: string): void {
    const no = this.why(bot);
    if (no) return this.tell(no, 'warn');
    const env = this.env(bot)!;
    const v = env.vars?.find((x) => x.key === key);
    const name = this.nameOf(bot, key);
    this.show({
      id: `off ${key}`, key: () => key, botId: bot.id, title: `Take ${name} off ${botName(bot)}?`, about: name,
      text: `Its saved value is deleted.${v?.sensitive ? ' This program does not know the value, so it can only be entered anew.' : ''}${v?.required ? ' The bot needs this setting.' : ''}`,
      help: formHelp('The setting goes when you press the Save button. Cancel leaves it as it is.'),
      rows: () => 0, draw: () => {}, changed: () => false, blocked: () => undefined, put: (kept) => this.change(bot.id, env.vars ?? [], kept, key, null),
    });
  }

  /** Opens the first needed setting that is missing or can't be read; 'files' when only a settings file is. */
  fill(bot: Bot): 'files' | void {
    const no = this.why(bot);
    if (no) return this.tell(no, 'warn');
    const { missing, lost } = lackingKeys(this.env(bot)!);
    const keys = [...missing, ...lost];
    const key = keys.find((k) => !this.isKept(bot, k)) ?? keys[0];
    if (key) return this.openSetting(bot, key);
    if (hasLostFile(this.views.view(bot.id).config?.value)) return 'files';
    this.tell(`Nothing that ${botName(bot)} needs is missing in its settings.`, 'accent');
  }

  /** Opens again what the last save changed; false when that is not known here. */
  changeAgain(bot: Bot): boolean {
    const key = this.last.get(bot.id)?.first;
    if (!key || this.why(bot)) return false;
    this.openSetting(bot, key);
    return true;
  }

  // What saving does

  private body(bot: Bot, kept: Kept): BotChanges {
    const bare = this.bareOf(bot, kept);
    const sent = [...kept].filter(([key, change]) => !bare.includes(key) && (change.fate !== 'typed' || !this.isShown(bot.id, key, change)));
    const { set, removed } = envOf(new Map(sent));
    // A picked one is named too: its row can be hidden for its old value alone, and the manager would store the new one in plain.
    const secrets = sent.filter(([, { secret, picked }]) => secret || picked).map(([key]) => key);
    const site = siteOf(kept);
    return { ...(Object.keys(set).length ? { settings: set } : {}), ...(secrets.length ? { secrets } : {}), ...(removed.length ? { removed } : {}), ...(site ? { devSite: site } : {}) };
  }

  /** What the manager's answer on a save holds for: the changes, and the bot as it stands. */
  private askedOf(bot: Bot, body: BotChanges): string {
    return JSON.stringify([bot.id, bot.status, bot.maintenance?.state, bot.pendingApply, bot.activeOp, body]);
  }

  /** What the manager said of these changes and of the bot, both as they stand now. */
  private fitting(asked: Question | undefined, bot: Bot, kept: Kept): Question | undefined {
    return asked?.of === this.askedOf(bot, this.body(bot, kept)) ? asked : undefined;
  }

  private saidOf(bot: Bot): ChangesCheck | undefined {
    return this.fitting(this.told.get(bot.id), bot, this.keptOf(bot.id))?.said;
  }

  /** Asks the manager what saving the open form does, or without one the kept changes of the chosen bot, when that was not asked for them as they stand. */
  private ask(): void {
    const { open } = this;
    const bot = this.session.bot(open?.botId ?? this.views.chosen ?? undefined);
    if (!bot) return;
    const now = () => this.keptOf(bot.id);
    if (open) {
      if (open.blocked() || open.alone?.()) {
        clearTimeout(this.asked?.rest);
        this.asked = undefined;
      } else this.asked = this.question(this.asked, bot, () => (this.open === open ? open.put(now()) : null));
    } else if (this.env(bot) && !this.sending.has(bot.id)) {
      const told = this.fitting(this.asked, bot, now());
      this.told.set(bot.id, told?.said ? told : this.question(this.told.get(bot.id), bot, now));
    }
  }

  /** The question for these changes, which is the last one while they and the bot are the same. An answer counts only when it still fits both as it arrives. */
  private question(last: Question | undefined, bot: Bot, changes: () => Kept | null): Question {
    const body = this.body(bot, changes() ?? NOTHING_KEPT);
    const next: Question = { of: this.askedOf(bot, body) };
    if (last?.of === next.of) return last;
    clearTimeout(last?.rest);
    if (!Object.keys(body).length) return next;
    next.rest = setTimeout(() => {
      void checkChanges(this.session.client, bot.id, body, CHECK_MS).then((r) => {
        const [bot2, kept] = [this.session.bot(bot.id), changes()];
        if (!bot2 || !kept || !this.fitting(next, bot2, kept)) {
          next.of = '';
          return;
        }
        Object.assign(next, r.ok === true ? { said: r.value, text: r.value.text } : { style: 'warn', text: r.ok === null ? `Can't say what saving does: the manager did not answer (${r.text}).` : sentence(r.text) });
        this.changed();
      });
    }, REST_MS);
    next.rest.unref?.();
    return next;
  }

  /** Asks about the kept changes once more where the last question got no answer. */
  private askAgain(botId: string): void {
    const told = this.told.get(botId);
    if (told?.text && !told.said) this.told.delete(botId);
    this.ask();
  }

  // The save

  /** The bots with a save on its way, also while a question about it stands: until then nothing of what is kept is settled. */
  private readonly sending = new Set<string>();

  /** Saves the open form with all that is kept for its bot. */
  private saveOpen(next: OpenForm): void {
    const bot = this.session.bot(next.botId);
    if (!bot) return;
    const no = this.why(bot);
    if (no) {
      this.refuse(next, no);
      return;
    }
    const alone = next.alone?.();
    if (alone) {
      this.close();
      void alone.save().then((failure) => {
        if (failure === null || this.open) return failure !== null && this.say(failure, 'warn');
        this.open = next;
        this.refuse(next, failure);
        this.changed();
      });
      return;
    }
    if (this.tookOut(bot, next)) return;
    const before = this.keptOf(bot.id);
    const kept = next.put(before);
    this.close();
    // From here on what was typed is kept, whatever becomes of the request.
    this.keep(bot.id, kept);
    if (!kept.size) return this.tell(`${capital(next.about)} is as it was, so nothing was saved.`, 'accent');
    this.sendKept(bot, next.key(), next, before);
  }

  /** Sends all that is kept for the bot. */
  private sendKept(bot: Bot, first: string, form: OpenForm | null, before: Kept): void {
    const kept = this.keptOf(bot.id);
    const body = this.body(bot, kept);
    const sent = keysOf({ settings: Object.keys(body.settings ?? {}), removed: body.removed, devSite: body.devSite });
    void this.send({ bot, changes: new Map([...kept].filter(([key]) => sent.includes(key))), body, first, form, before });
  }

  /** Saves all that is kept for the bot. */
  saveKept(bot: Bot): void {
    const no = this.works().taken(bot);
    if (no) return this.tell(no, 'warn');
    const kept = this.keptOf(bot.id);
    if (!kept.size) return this.tell(`No change of ${botName(bot)} is kept, so there is nothing to save.`, 'accent');
    if (!this.env(bot)) return this.tell(this.why(bot) ?? NO_REASON, 'warn');
    if (this.tookOut(bot, null)) return;
    const keys = [...kept.keys()];
    this.sendKept(bot, keys.find((key) => key !== SITE && kept.get(key)!.value !== null) ?? (kept.has(SITE) ? SITE : keys[0]), null, kept);
  }

  /** Puts into use what is saved and waits. */
  use(bot: Bot, accept: BotChanges['accept'] = []): void {
    this.sendEmpty(bot, accept.length ? { accept } : {});
  }

  /** Sends a request that holds none of the kept changes. */
  private sendEmpty(bot: Bot, body: BotChanges, starts = false): void {
    void this.send({ bot, changes: NOTHING_KEPT, body, first: '', form: null, before: this.keptOf(bot.id), starts });
  }

  /**
   * Tries the last save again: when a setting that it sent is still kept, with whatever value, all that is kept is sent, else what is stored is put
   * into use, with a start of the bot where the last save was to start it.
   */
  again(bot: Bot): void {
    const kept = this.keptOf(bot.id);
    const { lastWork: last, devSite: site } = bot;
    const starts = !runs(bot) && last?.kind === 'changes' && last.outcome !== 'good' && last.steps.some((s) => s.id === 'start');
    // An empty save starts no bot that does not run. The choice "on" for a dev site that is on does, and builds first where that is needed.
    const on = starts && site?.place === 'served' && !site.unread && !site.missing.length && !bot.devSiteChoice;
    if (this.last.get(bot.id)?.keys.some((key) => kept.has(key))) this.saveKept(bot);
    else this.sendEmpty(bot, on ? { devSite: 'on' } : {}, starts);
  }

  /** Gives the kept changes of the request that is on its way this fate, or without one the fate that each had before. */
  private answered(botId: string, before: Kept, fate?: Fate): void {
    this.keep(botId, new Map([...this.keptOf(botId)].map(([key, change]) => [key, change.fate === 'sending' ? { ...change, fate: fate ?? before.get(key)!.fate } : change])));
  }

  private async send(s: Sending): Promise<void> {
    const { bot, changes, body } = s;
    const name = botName(bot);
    const { client } = this.session;
    const ended = this.works().saving(bot);
    this.sending.add(bot.id);
    const database = this.env(bot)?.vars?.find((v) => v.semantic === 'db-dsn')?.key;
    const url = database && body.settings?.[database]?.trim();
    if (url && !s.databaseTested) {
      const doubt = databaseDoubt(await validateDb(client, bot.id, url));
      if (this.session.isStopped) return;
      if (doubt) {
        ended(null);
        return this.askOver(`database of ${bot.id}`, 'Save this Database URL all the same?', doubt.filter(Boolean).join('\n'), 'Save it', () => { void this.send({ ...s, databaseTested: true }); }, () => this.goBack(s));
      }
    }
    // The settings can have been read anew while a question or the test of the database stood.
    if (this.bareOf(bot, changes).length) {
      ended(null);
      this.goBack(s);
      this.tookOut(bot, this.open === s.form ? s.form : null);
      return;
    }
    this.keep(bot.id, new Map([...this.keptOf(bot.id)].map(([key, change]) => [key, changes.has(key) ? { ...change, fate: 'sending' } : change])));
    const request = randomUUID();
    const r = await saveChanges(client, bot.id, { ...body, request }, SAVE_MS);
    if (this.session.isStopped) return;
    this.answered(bot.id, changes, r.ok === null || (r.ok === false && r.unsure) ? 'lost' : undefined);
    /** What the answer names as saved of the changes that were sent, whole: a value without the choice to keep it as a secret is not. */
    const savedOf = (saved: Partial<NamedChanges> = {}, notSaved: Partial<NamedChanges> = {}) => keysOf({ ...saved, secrets: [] }).filter((key) => changes.has(key) && !keysOf(notSaved).includes(key));
    const store = (saved: string[]) => {
      this.stored(bot.id, saved);
      this.cover(bot, saved.filter((key) => changes.get(key)!.secret));
    };
    if (r.ok !== false || (r.status >= 500 && !r.asks.length)) {
      this.sending.delete(bot.id);
      if (changes.size) this.last.set(bot.id, { keys: [...changes.keys()], first: s.first });
    }
    if (r.ok === true) {
      const saved = savedOf(r.value.saved);
      store(saved);
      this.readBefore.set(bot.id, this.views.view(bot.id).env);
      if (saved.includes(SITE) && siteOf(changes) === 'on') this.site.sent(bot);
      ended(r.value.opId ? { ok: true, text: '' } : null);
      if (!r.value.opId && s.starts) return this.works().start(this.session.bot(bot.id) ?? bot);
      if (!r.value.opId) this.say(`Nothing was left to save or to put into use, so ${name} goes on as it is.`, 'accent');
      this.views.renew(bot.id);
    } else if (r.ok === null || r.unsure) {
      const doubt = r.ok === null ? `Can't confirm whether ${changes.size ? `the changes of ${name} were saved` : `the saved changes of ${name} are being put into use`}: ${NO_ANSWER} (${r.text}).` : sentence(r.text);
      const seq = ended({ ok: null, text: `${doubt}${changes.size ? ' What you typed is kept here, and you can save it again.' : ''}` });
      if (changes.size) this.lost.set(bot.id, [...(this.lost.get(bot.id) ?? []), { changes: new Map([...changes].map(([key, { fate: _fate, ...what }]) => [key, what])), request, why: r.ok === null ? NO_ANSWER : 'the manager could not tell', seq }]);
      this.views.renew(bot.id);
    } else if (r.asks.length) {
      ended(null);
      this.askAll(s, r.asks);
    } else if (r.status >= 500) {
      // A store that refused can have stored a part; the rest stays, and the end says which is which.
      store(savedOf(r.saved, r.notSaved));
      this.unstored(bot.id, changes, keysOf(r.notSaved ?? {}));
      ended({ ok: false, text: r.text });
      this.views.renew(bot.id);
    } else {
      ended(null);
      this.goBack(s, r);
    }
    this.askAgain(bot.id);
    this.changed();
  }

  /** Each question of the manager in its turn; the yes to the last one sends the same changes again. */
  private askAll(s: Sending, [first, ...rest]: ChangesRefusal['asks'], accept = s.body.accept ?? []): void {
    const said = [...accept, first.kind];
    const name = botName(s.bot);
    const title = s.changes.size ? `Save the changes of ${name}?` : `Put the saved changes of ${name} into use?`;
    this.askOver(`${first.kind} of ${s.bot.id}`, title, first.text, 'Go on', () => {
      if (rest.length) this.askAll(s, rest, said);
      else void this.send({ ...s, body: { ...s.body, accept: said } });
    }, () => this.goBack(s));
  }

  private askOver(name: string, title: string, text: string, yes: string, onYes: () => void, onNo: () => void): void {
    this.overs.push({ name, draw: (ui, id, done) => question(ui, id, { title, text, yes, no: 'Go back', onYes: () => { done(); onYes(); }, onNo: () => { done(); onNo(); } }) });
    this.changed();
  }

  /** The manager took nothing: back to the form with all that was typed, or a box with the reason when there is no form to go back to. */
  private goBack({ bot, changes, form: from, before }: Sending, refusal?: ChangesRefusal): void {
    this.sending.delete(bot.id);
    const problems = new Map((refusal?.problems ?? []).map(({ key, text }) => [key, text]));
    const withReasons = (records: Kept): Kept => new Map([...records].map(([key, change]) => {
      const [refused, sent] = [problems.get(key), changes.get(key)];
      return [key, refused !== undefined && sent && this.isAlike(bot.id, key, sent, change) ? { ...change, fate: { refused } } : change];
    }));
    const isBack = from && !this.open && this.views.chosen === bot.id;
    this.keep(bot.id, withReasons(isBack ? before : this.keptOf(bot.id)));
    if (isBack) {
      this.open = from;
      from.refused = new Map([...withReasons(changes)].filter(([, { fate }]) => typeof fate === 'object'));
      this.refuse(from, refusal && sentence(refusal.text), [...problems.keys()]);
      this.asked = undefined;
    } else if (refusal) {
      this.overs.push({ name: `refused ${bot.id}`, draw: (ui, id, done) => box(ui, id, { title: `Not saved: ${botName(bot)}`, text: `${sentence(refusal.text)}${this.count(bot) ? ' Your changes are kept.' : ''}`, buttons: [{ label: 'Close', key: 'esc', safe: true, onPress: done }] }) });
    }
    this.follow();
  }

  private keepOpen(next: OpenForm): void {
    const bot = this.session.bot(next.botId);
    if (bot && this.tookOut(bot, next)) return;
    const kept = next.put(this.keptOf(next.botId));
    this.keep(next.botId, kept);
    this.close();
    this.tell(kept.has(next.key()) ? `Kept: ${next.about}. Save (F5) saves every kept change at once.` : `${capital(next.about)} is as it was, so nothing waits for it.`, 'good');
    this.askAgain(next.botId);
  }

  // What is drawn

  private drawForm(ui: Ui, next: OpenForm): void {
    const bot = this.session.bot(next.botId);
    if (!bot) return;
    const kept = next.put(this.keptOf(bot.id));
    const blocked = next.blocked() ?? (kept.size || this.isKept(bot, next.key()) ? undefined : 'Nothing is changed yet.');
    const value = next.secretField?.(ui) ?? null;
    // The manager shows the value of every setting that it does not call a secret. One of the person's own becomes one with what is put in.
    const isSecret = () => !!value?.own || !!this.env(bot)?.vars?.some((v) => v.key === value?.v.key && v.sensitive);
    const put = (secret: string) => (isSecret() ? value!.pick(secret) : this.refuse(next, `The saved secret for ${value!.label} was not put in, since ${NOT_HIDDEN}.`));
    const more = Math.max(0, this.count(bot) - Number(this.isKept(bot, next.key())));
    const alsoText = (n: number) => ` ${n === 1 ? 'The change' : `The ${n} changes`} you kept ${n === 1 ? 'is' : 'are'} saved with it.`;
    const also = more ? alsoText(more) : '';
    const own = next.wrong?.includes(next.key()) ? refusedFor(next.refused?.get(next.key())) : undefined;
    const alone = next.alone?.();
    const asked = this.fitting(this.asked, bot, kept);
    const { text, style } = alone ? { text: alone.text, style: undefined } : asked ?? {};
    const effect = next.refusal ? { text: own ? sentence(own) : next.refusal, style: 'warn' as const } : { text: blocked ? '' : `${text ?? 'Asking the manager what saving does.'}${style ? '' : also}`, style };
    // A refusal comes with the person's own save, so it gets its own rows; it does not scroll.
    const effectRoom = [...saveTexts(botName(bot)).map((said) => said + alsoText(99)), ...(next.refusal ? [effect.text] : [])];
    form(ui, `form ${next.botId} ${next.id}`, {
      title: next.title, text: next.text, h: next.rows(), effect, effectRoom, changed: next.changed(), blocked, save: `Save${alone ? '' : doing(bot, asked?.said).button}`, saveRoom: [`Save${RESTARTS}`],
      onSave: () => this.saveOpen(next), onKeep: alone ? undefined : () => this.keepOpen(next), onClose: () => this.cancel(next), help: { title: 'Help', text: next.help },
      more: value ? [
        ...(isSecret() ? [{ label: 'Use a saved one', key: 'f3', onPress: () => this.saved.open(value.own ? next.key() : value.v.key, value.label, put) }] : []),
        ...(value.v.generate ? [{ label: 'Make a new one', key: 'ctrl-g', onPress: () => { value.picked = false; value.put(randomBytes(32).toString('hex')); } }] : []),
      ] : [],
    }, (x, y, w) => next.draw(ui, x, y, w));
  }

  drawOver(ui: Ui): void {
    if (this.open) this.drawForm(ui, this.open);
    this.saved.draw(ui);
    const [over] = this.overs;
    over?.draw(ui, over.name, () => { this.overs.shift(); });
  }
}
