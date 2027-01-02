import { randomBytes, randomUUID } from 'crypto';
import { findAppCapabilities } from '../../../config/appCapabilities';
import { moduleReposRefusal, repoKey } from '../../../config/moduleRepos';
import {
  addBot, AddForm, addSource, Bot, BotConfig, BotConfigFile, BotEnv, botName, defaultBotName, EditorVar, EnvHint, fetchSource, isImageSource, listSources, NameCheck, Outcome, readBotConfig, readBotEnv, readSourceEnvs, recoverEnvs, Source, SourceEnvs, validateName,
} from '../api';
import { question } from '../boxes';
import type { Style } from '../canvas';
import type { ConfigFile } from '../configfiles';
import { button, ButtonItem, list, wrapText } from '../controls';
import { field } from '../fields';
import { form, formColumns } from '../form';
import { AddPart, AddParts, offeredFiles, sameUrl } from '../install';
import type { Session } from '../session';
import type { Ui } from '../ui';
import { NOT_HIDDEN, ownTicks, PASTE_NAME, plural, SavedSecrets, TICK_ROWS, tookOutText, ValueField } from './settings';
import type { Views } from './view';
import { begunBy, holdsIn, isOwn, named, namesText, NO_REASON, sentence, shortFind } from './words';

/** What is known of the code of the bot: one read of it, for one address. */
interface Code {
  readonly address: string;
  readonly state: 'none' | 'reading' | 'read' | 'failed';
  /** Why it could not be read. */
  readonly why?: string;
  /** The bot's code is on this machine, so the form can be sent. */
  readonly source?: Source;
  readonly envs?: SourceEnvs;
  /** The branch that was asked for with a new address; null for a known one. */
  readonly asked?: string | null;
  /** What the last look for more settings found. */
  readonly found?: string;
}
const NOT_READ: Code = { address: '', state: 'none' };

interface NameSaid {
  readonly name: string;
  readonly source: string;
  readonly state: 'asking' | 'fine' | 'wrong' | 'unknown';
  readonly text?: string;
  readonly answer?: NameCheck;
}

/** What came of the settings of an earlier bot with this name. */
interface Earlier {
  readonly name: string;
  readonly state: 'reading' | 'failed' | 'done';
  readonly text: string;
}

/** What the manager answered to a request: it stored the form for this bot; it refused, with the wrong values and the bot that it speaks of; or no answer came, with what the connection said. */
type Answer = { readonly added: { id: string; name: string } }
  | { readonly refused: string; readonly problems: ReadonlyArray<{ key: string; text: string }>; readonly id?: string }
  | { readonly lost: string };

/** One request of a form. It holds facts alone: `said` makes every sentence from them. Nothing writes to it: what is learned later is in a new one. */
interface Sent {
  readonly body: string;
  /** What the person had entered when it was sent. */
  readonly entered: Entered;
  /** Null while it is on its way. */
  readonly answer: Answer | null;
  /** The number of the first list that is read after the answer. */
  readonly seq: number;
  /** The bot with the id of this form that a list showed after a request without an answer. */
  readonly found?: string;
  /** The request without an answer whose form that bot has, where the list has its mark. */
  readonly holds?: Sent;
  /** It was the form of a bot that was added already. */
  readonly again: boolean;
  /** How often the form had been filled from its bot by then. */
  readonly filled: number;
  /** What the form and its requests knew of the bot with this one. */
  readonly known: readonly string[];
}
const isLost = ({ answer }: Sent) => !!answer && 'lost' in answer;
const formIn = ({ body }: Sent) => JSON.parse(body) as AddForm;

/** Something of the add of a bot that a form without it would remove: `id` tells it from the others. */
interface Part { readonly id: string; readonly name: string }
const partOf = {
  setting: (key: string): Part => ({ id: `setting ${key}`, name: key }),
  file: (path: string): Part => ({ id: `file ${path}`, name: `The settings file ${path}` }),
  repos: (repos: ReadonlyArray<{ name: string; url: string; branch: string }>, hasToken: (at: number) => boolean): Part[] => repos.flatMap((repo, at) => [
    { id: `collection ${repoKey(repo)}`, name: `The module collection ${repo.name}` }, ...(hasToken(at) ? [{ id: `token ${repoKey(repo)}`, name: `A token of the module collection ${repo.name}` }] : []),
  ]),
};
/** What the manager holds of the add that is not done. */
const partsOf = ({ adding, firstRepos = [] }: Bot): Part[] => (adding ? [...adding.vars.map(partOf.setting), ...adding.files.map(partOf.file), ...partOf.repos(firstRepos, (i) => !!firstRepos[i].hasToken)] : []);
const partsSent = ({ vars, files = [], repositories = [] }: AddForm): Part[] =>
  [...Object.keys(vars).map(partOf.setting), ...files.map((f) => partOf.file(f.path)), ...partOf.repos(repositories, (i) => !!(repositories[i].githubToken || repositories[i].keepToken))];
const idsOf = (parts: Part[]) => parts.map(({ id }) => id);

/**
 * What became of the request. After a lost answer to a new form the bot that comes into the list settles it: the bot has what is entered in the form (stored), or one of
 * several requests that were not the same and of which that is one (either), or only what was entered before (older).
 */
type Became = { is: 'unsent' | 'out' } | { is: 'added'; id: string } | { is: 'refused'; text: string; id?: string } | { is: 'lost'; text: string } | { is: 'stored' | 'either' | 'older'; id: string };

/** What each place says of the request; empty where it says nothing, and for a question that is not asked. */
interface Said {
  line: { text: string; style?: Style };
  /** On the home, of a form that was left. */
  away: string;
  quit: string;
  leave: string;
  /** At the end of the form, when the bot is not in the list. */
  end?: string;
  /** False while no request can have added the bot. */
  isAdded?: false;
}

/**
 * Where a value came from: the person typed or chose it; it was picked from the saved secrets; it is of an earlier bot, with what stood there
 * before; or the program put it there.
 */
type Origin = { readonly by: 'person' | 'saved' | 'program' } | { readonly by: 'earlier'; readonly bot: string; readonly before: Value | null };
const PERSON: Origin = { by: 'person' };
const SAVED: Origin = { by: 'saved' };
const PROGRAM: Origin = { by: 'program' };

/** A secret that the program took out of the form, since its setting is not hidden. */
interface TookOut { readonly text: string; readonly of: 'saved' | 'earlier' | 'typed' }

/** A value of the form. Its origin goes with it wherever it is moved. */
class Value {
  readonly field: ValueField;
  /** What the field of a stored value holds while nobody has changed it. */
  readonly stored: string;
  /** What the program took out here, until a person changes the value. */
  tookOut: TookOut | null = null;

  constructor(v: EditorVar, start?: string, public origin: Origin = PROGRAM, hides = origin.by === 'saved') {
    // A list is one line here, so that a form with many settings stays short.
    this.field = new ValueField({ ...v, list: false }, named(v)[0], start ?? (v.generate && !v.isSet ? secretNow() : undefined), (isPick) => {
      this.tookOut = null;
      // A picked secret that was changed and never emptied still holds a part of it.
      this.origin = isPick || (this.origin.by === 'saved' && this.field.picked) ? SAVED : PERSON;
    });
    this.field.picked = hides;
    this.stored = start === undefined ? this.field.text() : new ValueField({ ...v, list: false }, '', undefined, () => {}).text();
  }

  /** A stored value that stands as it is saved, or a hidden one whose field is empty again, is not entered. */
  get isEntered(): boolean {
    if (this.isHidden) return this.origin.by !== 'program' && !!this.field.text().trim();
    return this.origin.by !== 'program' && !(this.field.v.isSet && this.field.text() === this.stored && !this.field.secret && !this.field.picked);
  }

  /** The stored value stays as it is: the form sends its name alone. */
  get stays(): boolean {
    return !!this.field.v.isSet && !this.field.v.undecryptable && !this.isEntered;
  }

  /** The stored value can't be read any more, and none stands in its place. */
  get isLost(): boolean {
    return !!this.field.v.undecryptable && !this.field.text().trim();
  }

  /** The manager holds it as a secret, so it shows none of it. */
  get isHidden(): boolean {
    return !!this.field.v.isSet && !!this.field.v.sensitive;
  }

  /** Whether its value goes out as that of a secret: one that was picked or was a secret of an earlier bot too. Nothing tells why the manager hides a row, which can be the choice of a person. */
  get sendsSecret(): boolean {
    return (this.field.secret || this.field.picked || this.isHidden) && !!this.field.text().trim();
  }
}

/** A setting that is no row of the bot. Its name is that of its `v`. */
class Own extends Value {
  constructor(readonly id: number, readonly v: EditorVar, start?: string, origin?: Origin, hides?: boolean) {
    super(v, start, origin, hides);
    Object.assign(this.field, { own: true, covered: !v.isSet });
  }
}

/** `secret`: the person keeps it as a secret, or it is one that was picked or came from an earlier bot. */
interface EnteredValue { readonly key: string; readonly name: string; readonly text: string; readonly secret?: boolean }

/** What a person entered in the form; nothing that the program put there. */
interface Entered {
  readonly address: string;
  readonly branch: string;
  /** Undefined while the name is the one that the program proposes. */
  readonly name?: string;
  readonly values: readonly EnteredValue[];
  /** The secrets that the program took out: that they are missing is no change of the person. */
  readonly tookOut: readonly EnteredValue[];
  /** The stored plain values that nobody changed: one that was typed before stands here once it is stored and the form was filled again. */
  readonly stands: readonly EnteredValue[];
  readonly files: readonly string[];
  /** The files and the stored settings that were taken off. */
  readonly off: readonly string[];
  readonly repos: string;
}

/** The form that adds a bot, with all that is typed in it. */
interface Form {
  readonly id: string;
  /** The bot that was added by it already. */
  bot: { id: string; name: string } | null;
  /** The person left it while its request was on its way, so it waits out of sight. */
  away: boolean;
  address: string;
  branch: string;
  name: string;
  nameTyped: boolean;
  code: Code;
  check: NameSaid | null;
  rows: EditorVar[];
  values: Map<string, Value>;
  own: Own[];
  /** The stored settings that were taken off, and the files that the program put into the form, with the address that they are of. */
  off: string[];
  given: { readonly address: string; readonly paths: readonly string[] };
  readonly parts: AddParts;
  takesRepos: boolean;
  /** Whether "More settings" is open. */
  more: boolean;
  earlier: Earlier | null;
  /** The settings of an earlier bot were filled in once, so what is typed from then on stays. */
  wasFilled: boolean;
  /** Why the saved secret that was chosen last was put nowhere. */
  notPut: string | null;
  /** The files are being made ready to be sent, or the bot is read once more before that. */
  readying: boolean;
  /** Its requests, the last one at the end. */
  sent: readonly Sent[];
  /** What was read of its bot, by the ids of the parts. */
  known: readonly string[];
  /** How often it was filled from its bot. */
  filled: number;
  /** What another window stored since the form was filled and the form would replace or take off, in a sentence. */
  behind: string | null;
  /** The marks of the requests without an answer that the list has shown. */
  readonly shown: string[];
  /** It was left before its answer came, and the home has not told of that yet. */
  untold: boolean;
}

interface Block { rows: number; draw: (ui: Ui, x: number, y: number, w: number) => void }

export interface AddHooks {
  /** Opens the settings files or the module collections of the form, which come back here. */
  openParts: () => void;
  say: (text: string, style: Style) => void;
  tell: (text: string, style: Style) => void;
  changed: () => void;
}

const REST_MS = 250;
const KNOWN_ROWS = 4;
const FOLD_COLUMNS = 26;
const MAIN = 'main';
const LOST_VALUE = "The saved value can't be read any more. Enter it again";
/** What most bots need, until the manager has read what this one does. */
const USUAL: EditorVar[] = [{ key: 'DISCORD_TOKEN', sensitive: true }, { key: 'GUILD_ID' }, { key: 'CLIENT_ID' }];
/** The rows of the buttons with all of them, "Go to that bot" too. */
const MOST_BUTTON_ROWS = 3;
const ABOUT = 'The manager gets the code, builds the bot and starts it. "The application" is the one of your bot in the Discord developer portal.';
const HELP = `Fill in the address first and press Enter: the form then shows what this bot needs. Under each field stands where you find its value. A secret shows as stars.

F5  add the bot; F9  look again: read the code anew, or search all of it for more settings
F3  use a saved secret, in a setting that the manager hides or in one of your own, which is then kept as a secret
Ctrl+G  make a random one, where the form offers it
F7  add a setting of your own; F8  take one of these off
Ctrl+U  empty the field
Enter, Tab  to the next field or button
Esc  cancel`;

const isPress = (key: string) => key === 'enter' || key === ' ';
const quiet = (address: string) => address.replace(/\/\/[^/@]*@/, '//');
const addressOf = (source: Source) => quiet(source.url || source.imageRef || source.id);
const noAnswer = (text: string) => `the manager did not answer (${text})`;
const reasonOf = (r: Exclude<Outcome<unknown>, { ok: true }>) => (r.ok === null ? noAnswer(r.text) : r.text || NO_REASON);
/** Why one of the two reads of a bot gives nothing to go by; undefined when both do. */
const unreadOf = (env: Outcome<BotEnv>, config: Outcome<BotConfig>) => {
  const isRead = [env.ok === true && Array.isArray(env.value.vars), config.ok === true && Array.isArray(config.value.files)];
  return [env, config].map((r, i) => (r.ok !== true ? reasonOf(r) : r.value.success !== true ? r.value.error || NO_REASON : r.value.storeBroken ? 'the file with it is damaged' : isRead[i] ? undefined : `the answer has no list of the settings${i ? ' files' : ''}`)).find((x) => x !== undefined);
};
const asSource = ({ bodyUndecryptable, ...file }: BotConfigFile) => ({ ...file, undecryptable: bodyUndecryptable });
const sinceFilled = (what: string) => `${what} since this form was filled. Look again (F9) brings it in; what you typed stays.`;
const secretNow = () => randomBytes(32).toString('hex');
/** The screen's word for what the manager calls a module repository. */
const worded = (text: string) => text.replace(/module repository/g, 'module collection');
// The program can move a value to another key of the same name.
const isOf = (a: EnteredValue) => (b: EnteredValue) => a.key === b.key || a.name === b.name;
const isIn = (all: readonly EnteredValue[], x: EnteredValue) => all.filter(isOf(x)).some((y) => y.text === x.text && !!y.secret === !!x.secret);
/** Whether a person has entered what was entered when this was sent. What was typed since and is what the request held all the same is no change. */
function isSame({ values, name, tookOut, stands, ...now }: Entered, { entered: { values: before, name: nameBefore, tookOut: _out, stands: _stands, ...then }, body }: Sent): boolean {
  const { vars, secrets = [], keep = [], name: sent } = JSON.parse(body) as AddForm;
  return JSON.stringify(now) === JSON.stringify(then) && (name ?? sent) === (nameBefore ?? sent) && before.every((x) => isIn(values, x) || isIn(tookOut, x) || isIn(stands, x))
    && values.every((x) => tookOut.some(isOf(x)) || (before.some(isOf(x)) ? isIn(before, x) : !keep.includes(x.key) && (vars[x.key] ?? '') === x.text && secrets.includes(x.key) === !!x.secret));
}

/** The row of a setting that the code of the bot names; a choice starts on its first value. */
function rowOf(h: EnvHint): EditorVar {
  const value = h.sensitive ? '' : h.defaultValue ?? '';
  const same = h.options?.find((o) => String(o.value).trim().toLowerCase() === value.trim().toLowerCase());
  return { ...h, value: h.options?.length ? String(same?.value ?? (value || h.options[0].value)) : value };
}

const isAsked = (v: EditorVar) => !v.autoWired && !v.inactive;

/** The value in the field of another row. A saved secret, one of an earlier bot and what was typed into a hidden row of a bot (`ofBot`) do not go into a row whose value the manager shows. */
function moved(old: Value, v: EditorVar, ofBot: boolean): Value {
  const { field: f, origin } = old;
  const before = origin.by === 'earlier' && origin.before?.isEntered ? moved(origin.before, v, ofBot) : null;
  const isBare = !v.sensitive && (f.picked || (ofBot && !!old.field.v.sensitive && old.isEntered));
  if (isBare && isAsked(v)) {
    const left = before ?? new Value(v);
    if (f.text().trim()) left.tookOut = { text: f.text().trim(), of: origin.by === 'saved' || origin.by === 'earlier' ? origin.by : 'typed' };
    return left;
  }
  const next = old.isEntered ? new Value(v, f.text(), origin.by === 'earlier' ? { ...origin, before } : origin, f.picked || isBare) : new Value(v);
  next.tookOut = old.tookOut;
  return next;
}

/** The form that adds a bot, and the one request that it sends. */
export class Add {
  private form: Form | null = null;
  private known: { sources: Source[]; error?: string } | null = null;
  private asking: { text: string; onYes: () => void; title: string; yes: string } | null = null;
  private readonly saved: SavedSecrets;
  private seq = 0;
  private rest: NodeJS.Timeout | undefined;

  constructor(private readonly session: Session, private readonly views: Views, private readonly hooks: AddHooks) {
    this.saved = new SavedSecrets(session, hooks.changed);
  }

  // Opening and leaving

  /** Opens the form, or brings back the one that was left while its request was on its way. */
  open(): void {
    if (this.form) this.form.away = this.form.untold = false;
    else this.form = this.newForm(randomUUID(), null);
    void this.readKnown();
  }

  /** Opens the form that added this bot, filled with what the manager holds of it. */
  openAgain(bot: Bot): void {
    if (this.form && this.form.bot?.id !== bot.id) return this.hooks.tell(`The form for ${this.nameOf(this.form)} is not finished. Add a bot (A) has it.`, 'warn');
    if (this.form) {
      this.form.away = this.form.untold = false;
      return;
    }
    if (!bot.addForm || !bot.adding) return this.hooks.tell(`${botName(bot)} is added already. Its settings hold what can be changed.`, 'warn');
    this.form = this.newForm(bot.addForm, { id: bot.id, name: botName(bot) });
    void this.load(this.form);
  }

  private newForm(id: string, bot: Form['bot']): Form {
    const made: Form = {
      id, bot, away: false, address: '', branch: MAIN, name: '', nameTyped: false, code: NOT_READ, check: null, rows: [], values: new Map(), own: [], off: [], given: { address: '', paths: [] }, parts: new AddParts(this.session.client, () => this.session.changed()),
      takesRepos: false, more: false, earlier: null, wasFilled: false, notPut: null, readying: false, sent: [], known: [], filled: 0, behind: null, shown: [], untold: false,
    };
    made.parts.files.problemOf = (cf) => this.fileProblem(made, cf);
    if (!bot) this.setRows(made, USUAL);
    return made;
  }

  private close(): void {
    clearTimeout(this.rest);
    this.saved.close();
    this.asking = null;
    this.form = null;
    this.seq++;
  }

  /** What Esc does with the form as it stands, and what it asks before that. */
  private leaving(f: Form): { asks: boolean; leave: { title: string; text: string }; go: () => void } {
    const { leave: text, isAdded } = this.said(f);
    const isOut = this.became(f).is === 'out';
    return {
      asks: !!text, go: () => { if (isOut) f.away = true; else this.close(); },
      leave: { title: isAdded === false ? 'Leave without adding the bot?' : 'Leave this form now?', text },
    };
  }

  /** What would be lost with the program, in a sentence without any value; empty for nothing. */
  unsaved(): string {
    return this.form ? this.said(this.form).quit : '';
  }

  private nameOf(f: Form): string {
    return f.bot?.name || f.name.trim() || 'the new bot';
  }

  private isChanged(f: Form): boolean {
    const { address, branch, name, values, files, off } = this.entered(f);
    return !!address || (branch !== MAIN && !f.bot) || name !== undefined || values.length + files.length + off.length > 0 || f.parts.repos.isChanged();
  }

  private entered(f: Form): Entered {
    const values = [
      ...[...f.values].filter(([, x]) => x.isEntered).map(([key, x]) => ({ key, name: named(f.rows.find((v) => v.key === key) ?? { key })[0], text: x.field.text().trim(), secret: x.field.picked })),
      ...f.own.filter((o) => o.isEntered).map((o) => ({ key: o.v.key.trim(), name: o.v.key.trim(), text: o.field.text().trim(), secret: o.field.secret })).filter((x) => x.key || x.text),
    ];
    const tookOut = [...f.values].flatMap(([key, x]) => (x.tookOut ? [{ key, name: x.field.label, text: x.tookOut.text, secret: true }] : []));
    const stands = [...[...f.values].map(([key, x]) => ({ key, x })), ...f.own.map((o) => ({ key: o.v.key, x: o as Value }))].filter(({ x }) => !x.isEntered && x.field.v.isSet && !x.field.v.sensitive).map(({ key, x }) => ({ key, name: x.field.label, text: x.stored.trim() }));
    const { files, repos } = f.parts;
    const off = [...f.off.filter((key) => !f.own.some((o) => o.v.key.trim() === key)), ...this.filesOff(f)].sort();
    return { address: f.address.trim(), branch: f.branch.trim() || MAIN, ...(f.nameTyped ? { name: f.name.trim() } : {}), values, tookOut, stands, files: files.entered(), off, repos: JSON.stringify(repos.entries()) };
  }

  /** The files that the program put into the form and the person took off. */
  private filesOff(f: Form): string[] {
    return f.given.paths.filter((path) => !f.parts.files.files.some((cf) => cf.path.text.trim() === path));
  }

  // The code of the bot and what it needs

  private async readKnown(): Promise<Source[] | null> {
    try {
      this.known = { sources: await listSources(this.session.client) };
    } catch (err) {
      this.known = { sources: this.known?.sources ?? [], error: err instanceof Error ? err.message : String(err) };
    }
    this.hooks.changed();
    return this.known.error === undefined ? this.known.sources : null;
  }

  /** What is known of the code at the address that stands in the form now. */
  private codeOf(f: Form): Code {
    return f.bot || (f.address.trim() && sameUrl(f.code.address, f.address.trim())) ? f.code : NOT_READ;
  }

  /** Reads what the bot needs: adds an address that is new, gets the code of one that is not on this machine, and then asks for its settings. */
  private async read(f: Form): Promise<void> {
    const address = f.address.trim();
    if (!address) return this.hooks.tell('Type the address of its code first.', 'warn');
    const branch = f.branch.trim() || MAIN;
    const seq = ++this.seq;
    f.notPut = null;
    f.code = { address, state: 'reading' };
    const set = (code: Omit<Code, 'address'>) => {
      if (this.form !== f || seq !== this.seq) return;
      f.code = { address, ...code };
      this.hooks.changed();
    };
    const failed = (why: string, source?: Source) => set({ state: 'failed', why, source });
    const find = (all: Source[]) => all.find((s) => sameUrl(s.url, address) || s.imageRef === address);
    let all = await this.readKnown();
    if (!all) return failed(`Can't read the addresses that the manager knows: ${sentence(this.known?.error ?? NO_REASON)}`);
    let source = find(all);
    const asked = source ? null : branch;
    if (!source) {
      const r = await addSource(this.session.client, address, branch);
      if (r.ok !== true) return failed(r.ok === null ? `Can't confirm that the manager took the address: it did not answer (${r.text}).` : `The manager did not take the address: ${sentence(r.text)}`);
      source = r.value;
      if (source.cloneError) return failed(`The code could not be fetched: ${sentence(source.cloneError)}`);
    } else if (!isImageSource(source) && !source.isCloned) {
      const { id } = source;
      const r = await fetchSource(this.session.client, id);
      if (r.ok !== true) return failed(r.ok === null ? `Can't confirm that the code was fetched: ${noAnswer(r.text)}.` : `The code could not be fetched: ${sentence(r.text)}`);
      all = await this.readKnown();
      source = all?.find((s) => s.id === id) ?? source;
    }
    const r = await readSourceEnvs(this.session.client, source.id);
    if (this.form !== f || seq !== this.seq) return;
    if (r.ok !== true || r.value.success !== true) {
      failed(`The code is here, but what the bot needs could not be read: ${sentence(r.ok === true ? r.value.error || NO_REASON : reasonOf(r))}`, source);
    } else {
      this.take(f, r.value, source, address);
      set({ state: 'read', source, envs: r.value, asked });
    }
    if (f.nameTyped) void this.checkName(f, f.name.trim());
    else {
      f.name = defaultBotName(source);
      void this.checkName(f, f.name, true);
    }
  }

  /** Takes over what the code asks for; what a person typed or changed stays. */
  private take(f: Form, envs: SourceEnvs, source: Source, address: string): void {
    const hints = Array.isArray(envs.vars) ? envs.vars : [];
    this.setRows(f, hints.length ? hints.map(rowOf) : isImageSource(source) ? [] : USUAL.slice(0, 1));
    // The name is not checked again while it is the same, so what is known of its data folder counts for the new cards too.
    this.setFiles(f, offeredFiles(envs), address, !!this.nameSaid(f, source.id)?.answer?.reuseAvailable);
    f.takesRepos = envs.moduleRepos === true;
  }

  /** Puts the files of this address into the form. One that the person took off or turned off stays so only while the address is the same. */
  private setFiles(f: Form, offered: Parameters<AddParts['files']['set']>[0], address: string, reuse = false): void {
    const { files } = f.parts;
    const isSameAddress = sameUrl(f.given.address, address);
    for (const cf of files.files) if (!isSameAddress && cf.turned === false && f.given.paths.includes(cf.path.text.trim())) Object.assign(cf, { enabled: true, turned: null });
    const kept = files.files.filter((cf) => files.isChanged(cf)).map((cf) => {
      const now = f.bot && offered.find((o) => o.path === cf.path.text.trim());
      return now ? files.renew(cf, now) : cf;
    });
    const off = isSameAddress ? this.filesOff(f) : [];
    f.given = { address, paths: offered.map((o) => o.path) };
    files.set(offered.filter((o) => !off.includes(o.path) && !kept.some((cf) => cf.path.text.trim() === o.path)));
    files.setReuse(reuse);
    files.files.push(...kept);
  }

  /**
   * The rows of the form; one that stood here before keeps its field. A value that was not put here by the program goes to the row with its
   * key, or to the one with the name that its old row has on this screen; without either it is kept and not sent.
   */
  private setRows(f: Form, rows: EditorVar[]): void {
    const all = [...f.values];
    const entered = new Map([...all.filter(([, x]) => x.isEntered), ...all.filter(([, x]) => !x.isEntered && x.tookOut)]);
    const isRow = (key: string) => rows.some((v) => v.key === key);
    const next = new Map<string, Value>();
    for (const v of rows) {
      const kept = f.rows.includes(v) ? f.values.get(v.key) : this.madeBefore(f, v);
      if (kept) {
        entered.delete(v.key);
        next.set(v.key, kept);
        continue;
      }
      const key = entered.has(v.key) ? v.key : [...entered.keys()].find((k) => !isRow(k) && entered.get(k)!.field.label === named(v)[0]);
      const old = key === undefined ? undefined : entered.get(key);
      if (key !== undefined) entered.delete(key);
      next.set(v.key, old ? moved(old, v, !!f.bot) : new Value(v));
      // What the row says of a secret that was taken out has to be seen.
      if (next.get(v.key)!.tookOut && v.advanced) f.more = true;
    }
    f.rows = rows;
    f.values = new Map([...next, ...entered]);
  }

  /** The random value that was made for this setting before, while nobody changed it. */
  private madeBefore(f: Form, v: EditorVar): Value | undefined {
    const old = f.values.get(v.key);
    if (!v.generate || v.isSet || !old || old.isEntered || !f.rows.some((row) => row.key === v.key && row.generate)) return undefined;
    const made = new Value(v, old.field.text());
    made.tookOut = old.tookOut;
    return made;
  }

  /** Searches all of the code, or the image, for settings that the form does not have yet. */
  private async lookMore(f: Form): Promise<void> {
    const { source } = f.code;
    if (!source) return;
    const image = isImageSource(source);
    const before = f.code;
    const looking: Code = f.code = { ...before, found: image ? 'Reading the image for more settings; one that is not here is fetched first.' : 'Looking through all of the code for more settings.' };
    this.looking = looking;
    this.hooks.changed();
    const r = await readSourceEnvs(this.session.client, source.id, image ? 'inspect' : 'scan');
    if (this.looking === looking) this.looking = null;
    if (this.form !== f || f.code !== looking) return;
    f.code = { ...before, found: this.foundText(f, r, image) };
    this.hooks.changed();
  }
  private looking: Code | null = null;

  private foundText(f: Form, r: Outcome<SourceEnvs>, image: boolean): string {
    const failed = (why: string) => `Can't look for more settings: ${sentence(why)}`;
    if (r.ok !== true) return failed(reasonOf(r));
    const { success, vars, error, pullError, imageReady, inspectError, sourceScan: scan } = r.value;
    if (success !== true || !Array.isArray(vars)) return failed(error || NO_REASON);
    const has = (key: string) => f.rows.some((v) => v.key === key) || f.own.some((o) => o.v.key.trim() === key);
    const fresh = vars.filter((v) => !v.autoWired && !has(v.key)).map((v) => ({ ...rowOf(v), advanced: true }));
    this.setRows(f, [...f.rows, ...fresh]);
    if (fresh.length) f.more = true;
    if (image && pullError) return failed(`the image could not be fetched: ${pullError}`);
    if (image && !imageReady) return failed('the image is not on this machine');
    if (image && inspectError) return failed(inspectError);
    const found = fresh.length ? `${plural(fresh.length, 'more setting')} found. ${fresh.length === 1 ? 'It stands' : 'They stand'} under More settings.` : 'No more settings were found.';
    return scan && scan.scanned < scan.total ? `${found} Only ${scan.scanned} of ${scan.total} files were read.` : found;
  }

  /** Fills the form of a bot that was added by it from what the manager holds: its settings, its files and the module collections that wait. What was entered here stays. */
  private async load(f: Form): Promise<void> {
    const seq = ++this.seq;
    f.notPut = null;
    f.code = { address: '', state: 'reading' };
    const before = this.session.bot(f.bot!.id);
    const id = before?.source?.id ?? before?.sourceId ?? '';
    const { client } = this.session;
    // The record of a bot from an image names its source in `adding` alone.
    const [env, config, needs] = await Promise.all([readBotEnv(client, f.bot!.id), readBotConfig(client, f.bot!.id), readSourceEnvs(client, id || (before?.adding?.source ?? ''))]);
    if (this.form !== f || seq !== this.seq) return;
    const bot = this.session.bot(f.bot!.id);
    const why = unreadOf(env, config);
    if (why || env.ok !== true || config.ok !== true || !bot) f.code = { address: '', state: 'failed', why: `What was typed for ${f.bot!.name} can't be read: ${sentence(why ?? 'it is not in the list of your bots')}` };
    else {
      const vars = env.value.vars!;
      const marks = needs.ok === true && needs.value.success === true && Array.isArray(needs.value.vars) ? needs.value.vars : [];
      const rows = vars.filter((v) => !isOwn(v)).map((v) => {
        const mark = marks.find((m) => m.key === v.key);
        return mark ? { ...v, required: mark.required, requiredWhen: mark.requiredWhen } : v;
      });
      this.takeOwn(f, rows, vars.filter((v) => isOwn(v)));
      const files = bot.adding?.files ?? [];
      this.setFiles(f, config.value.files!.filter((x) => x.fromTemplate || files.includes(x.path)).map(asSource), f.given.address);
      const known = this.knownOf(f);
      for (const repo of bot.firstRepos ?? []) f.parts.repos.take(repo, known.includes(`collection ${repoKey(repo)}`));
      // A name that the list had before the reads and that no read gave is gone. One that came during them waits for the next look.
      const { firstRepos = [] } = bot;
      f.known = idsOf([
        ...(before ? partsOf(before) : []), ...vars.filter((v) => v.isSet).map((v) => partOf.setting(v.key)), ...config.value.files!.filter((x) => files.includes(x.path)).map((x) => partOf.file(x.path)),
        ...partOf.repos(firstRepos, (i) => !!firstRepos[i].hasToken),
      ]);
      f.filled++;
      f.behind = null;
      f.takesRepos = (needs.ok === true && needs.value.moduleRepos === true) || f.parts.repos.rows.length > 0;
      f.code = { address: '', state: 'read', source: { id, url: bot.sourceUrl ?? undefined, imageRef: bot.imageRef, sourceType: bot.sourceType }, envs: {} };
      const [first] = this.asks(f);
      if (first) this.wanted = `value ${first.key}`;
    }
    this.hooks.changed();
  }
  private ownId = 0;

  /** Puts the rows of a bot and its stored settings without a row into the form. What was entered stays at its name, also where that is a row now or was one before. */
  private takeOwn(f: Form, rows: EditorVar[], stored: EditorVar[]): void {
    const isNamed = (all: EditorVar[], key: string) => all.some((v) => v.key === key);
    const entered = f.own.filter((o) => o.isEntered);
    // A secret, or a value that is covered and not the one that is stored, does not go into a row whose value the manager shows: F5 then names the setting that stands twice.
    const isCovered = (o: Own, v: EditorVar) => o.field.secret || o.isHidden || (o.field.covered && o.field.text().trim() !== (v.value ?? ''));
    const toRow = entered.filter((o) => rows.some((v) => v.key === o.v.key.trim() && (v.sensitive || !isCovered(o, v)) && !f.values.get(v.key)?.isEntered));
    for (const o of toRow) f.values.set(o.v.key.trim(), o);
    // A row that only a search of the code gave stays while something is entered in it.
    const found = f.rows.filter((v) => !v.isSet && !isNamed(rows, v.key) && !isNamed(stored, v.key) && f.values.get(v.key)?.isEntered);
    const typed = new Map(stored.map((v) => [v.key, entered.find((o) => o.v.key.trim() === v.key) ?? (f.values.get(v.key)?.isEntered ? f.values.get(v.key) : undefined)]));
    for (const { key } of stored) f.values.delete(key);
    this.setRows(f, [...rows, ...found]);
    const own = (v: EditorVar, mine: Value) => {
      const next = new Own(mine instanceof Own ? mine.id : this.ownId++, v, mine.field.text(), mine.origin, mine.field.picked);
      // One that was typed while its value was hidden stays a secret when the manager shows the value now.
      Object.assign(next.field, mine.field.v.sensitive && !v.sensitive ? { secret: true, covered: true } : { secret: mine.field.secret, covered: mine.field.covered });
      return next;
    };
    f.own = [
      // One that was taken off and typed again is the person's.
      ...stored.filter((v) => !f.off.includes(v.key) || typed.get(v.key)).map((v) => (typed.get(v.key) ? own(v, typed.get(v.key)!) : new Own(this.ownId++, v))),
      ...entered.filter((o) => !toRow.includes(o) && ![...typed.values()].includes(o)).map((o) => {
        if (!o.v.isSet) return o;
        // Nothing of it is stored any more, so it is a new one, and a hidden one stays a secret.
        const next = own({ key: o.v.key }, o);
        next.field.covered = true;
        return next;
      }),
    ];
  }

  // What another window does to the same bot

  private botOf(f: Form): Bot | undefined {
    return f.bot ? this.session.bot(f.bot.id) : undefined;
  }

  /** What the newest list has of the add and neither `known` nor a request of this form has: a form that is sent now would remove it. */
  private addedElsewhere(f: Form, known: readonly string[]): Part | undefined {
    const bot = this.botOf(f);
    return bot && partsOf(bot).find(({ id }) => !known.includes(id));
  }

  /** Reads the bot once more just before its form goes out, and tells whether the form may go. What is stored between this and the request stays possible. */
  private async isCurrent(f: Form): Promise<boolean> {
    if (!f.bot) return true;
    f.readying = true;
    const { client } = this.session;
    const [env, config] = await Promise.all([readBotEnv(client, f.bot.id), readBotConfig(client, f.bot.id)]);
    f.readying = false;
    if (this.form !== f || this.session.isStopped) return false;
    const why = unreadOf(env, config);
    if (why !== undefined || env.ok !== true || config.ok !== true) this.hooks.say(`Nothing was sent: can't check what another window changed of ${f.bot.name}, since its settings can't be read: ${sentence(why ?? NO_REASON)}`, 'warn');
    else f.behind = this.passedBy(f, env.value.vars!, config.value.files!);
    this.hooks.changed();
    return why === undefined && f.behind === null;
  }

  /** What the manager holds by now that the form would replace or take off though nobody changed it here; null for nothing. */
  private passedBy(f: Form, vars: EditorVar[], stored: BotConfigFile[]): string | null {
    const now = new Map(vars.filter((v) => v.isSet).map((v) => [v.key, v]));
    const again = this.lostIn(f).find(({ key }) => now.has(key) && !now.get(key)!.undecryptable);
    if (again) return sinceFilled(`${again.key} was entered again`);
    const { vars: sent, keep = [], files: sentFiles = [] } = this.unanswered(f) ?? this.bodyOf(f);
    // No answer shows a secret, so a stored one is this form's own only when a request without an answer held it.
    const isSent = (key: string) => f.sent.some((s) => isLost(s) && s.filled === f.filled && key in formIn(s).vars);
    const isOver = (key: string, v = now.get(key)) => !!v && !this.settingOf(f, key)?.isEntered && (v.sensitive ? !isSent(key) : (v.value ?? '') !== sent[key]);
    const holds = this.holdsOf(f);
    // What is stored, what the form does not name and what nobody took off here. The manager keeps a row that showWhen hides, and one that can't be read is asked about.
    const isMissing = (key: string) => !keep.includes(key) && !f.off.includes(key) && !this.settingOf(f, key)?.isLost && f.rows.every((v) => v.key !== key || holds(v.showWhen));
    const since = [...now.keys()].find((key) => (key in sent ? isOver(key) : isMissing(key)));
    if (since !== undefined) return sinceFilled(`${since} was stored`);
    const { files, repos } = f.parts;
    const bot = this.botOf(f);
    const renamed = bot?.firstRepos?.find((repo) => repos.isBehind(repo));
    if (renamed) return sinceFilled(`The module collection ${renamed.name} was given this name`);
    const isOurs = (x: BotConfigFile) => f.sent.some((s) => formIn(s).files?.some((y) => y.path === x.path && y.body === x.body && y.readOnly === x.readOnly && (y.enabled !== false) === (x.enabled !== false)));
    const theirs = stored.filter((x) => !x.fromTemplate && !isOurs(x));
    const goesOut = ({ path }: BotConfigFile) => sentFiles.some((y) => y.path === path);
    const isOld = (x: BotConfigFile, wasStored: boolean) => files.files.some((cf) => !cf.template === wasStored && files.isBehind(cf, asSource(x)));
    const file = theirs.find((x) => goesOut(x) && isOld(x, true));
    if (file) return sinceFilled(`The settings file ${file.path} was changed in another window`);
    const taken = this.filesOff(f);
    // A repo default goes out only when it was changed here, and then with the repository's text where that was not.
    const lacking = theirs.find((x) => !!bot?.adding?.files.includes(x.path) && (goesOut(x) ? isOld(x, false) : !taken.includes(x.path)));
    return lacking ? sinceFilled(`The settings file ${lacking.path} was stored`) : null;
  }

  /** The stored secrets that can't be read any more, that are not entered again and that the manager takes off with this form. */
  private lostIn(f: Form): Array<{ key: string; name: string }> {
    return [...this.asks(f).filter((v) => f.values.get(v.key)!.isLost).map((v) => ({ key: v.key, name: named(v)[0] })), ...f.own.filter((o) => o.isLost).map(({ v }) => ({ key: v.key, name: v.key }))].filter(({ key }) => this.isTheForms(f, key));
  }

  /** What the form that is open knows of its bot: what it read, and what its own requests held. */
  private knownOf(f: Form): string[] {
    return [...new Set([...f.known, ...f.sent.flatMap((s) => s.known)])];
  }

  /** Whether the manager takes this setting off when the form does not hold it. It leaves one of another screen alone, and the address of a bot that has its database. */
  private isTheForms(f: Form, key: string): boolean {
    const bot = this.botOf(f);
    if (!bot?.adding?.vars.includes(key)) return false;
    return !(bot.fleetDb || bot.fleetJoin) || findAppCapabilities(bot.sourceUrl)?.companionDb?.env.url !== key;
  }

  /** What the form says of a stored value that can't be read any more. */
  private lostText(f: Form, key: string): string {
    return `${LOST_VALUE}${this.isTheForms(f, key) ? ', or it is taken off' : ''}.`;
  }

  // The name

  private async checkName(f: Form, name: string, proposes = false): Promise<void> {
    const source = this.codeOf(f).source?.id;
    if (!name || !source || (f.check?.name === name && f.check.source === source && f.check.state !== 'unknown')) return;
    const asking: NameSaid = f.check = { name, source, state: 'asking' };
    const r = await validateName(this.session.client, name, source);
    if (this.form !== f || f.check !== asking) return;
    if (r.ok === true && r.value.valid === true) {
      const given = r.value.displayName || name;
      const fills = proposes && !f.nameTyped;
      if (fills) f.name = given;
      f.check = { name: fills ? given : name, source, state: 'fine', answer: r.value };
      f.parts.files.setReuse(!!r.value.reuseAvailable);
    } else if (r.ok === true && Array.isArray(r.value.errors)) f.check = { name, source, state: 'wrong', text: sentence(r.value.errors.join(', ')) };
    else f.check = { name, source, state: 'unknown', text: `Can't check the name: ${sentence(r.ok === true ? r.value.error || NO_REASON : reasonOf(r))}` };
    this.hooks.changed();
  }

  /** What the manager said about the name that stands in the form now. */
  private nameSaid(f: Form, source = this.codeOf(f).source?.id): NameSaid | null {
    return f.check?.name === f.name.trim() && f.check.source === source ? f.check : null;
  }

  private nameTexts(f: Form): Array<{ text: string; style?: Style }> {
    const said = this.nameSaid(f);
    if (!said) return [];
    if (said.state === 'asking') return [{ text: 'Checking the name.', style: 'muted' }];
    if (said.text) return [{ text: said.text, style: 'warn' }];
    const { displayName, conflicts, reuseAvailable, keptSource, envsAvailable } = said.answer!;
    const other = displayName && displayName !== said.name ? `It will be called "${displayName}"${conflicts?.length ? `: ${conflicts.join('; ')}` : ''}` : '';
    const ran = !reuseAvailable ? [] : f.rows.filter((v) => v.unsetValue && f.values.get(v.key)?.field.text() !== v.unsetValue)
      .map((v) => `If the earlier bot ran on ${v.unsetValue}, choose ${v.unsetValue} under ${named(v)[0]}, or this bot will not use that data.`);
    return [
      other && sentence(other), reuseAvailable && `The data of an earlier bot${keptSource ? ` from ${quiet(keptSource)}` : ''} is still here under this name, and this bot will use it.`, ...ran,
      envsAvailable === 'unknown' && "Can't confirm whether settings of an earlier bot are kept: vault.json can't be read.",
    ].filter((text): text is string => !!text).map((text) => ({ text, style: 'accent' }));
  }

  /** Fills in what an earlier bot of this name was given, once what the last fill put in is taken back. */
  private async useEarlier(f: Form): Promise<void> {
    const name = f.name.trim();
    const reading: Earlier = f.earlier = { name, state: 'reading', text: 'Reading the settings of the earlier bot.' };
    const r = await recoverEnvs(this.session.client, name, this.codeOf(f).source?.id);
    if (this.form !== f || f.earlier !== reading) return;
    if (f.name.trim() !== name) {
      f.earlier = null;
      return;
    }
    const envs = r.ok === true && r.value.success === true ? r.value.envs ?? [] : null;
    const broken = r.ok === true && r.value.vaultBroken ? " vault.json can't be read, so what was kept there is missing here." : '';
    if (!envs) f.earlier = { name, state: 'failed', text: `Can't read the settings of the earlier bot: ${sentence(r.ok === true ? r.value.error || NO_REASON : reasonOf(r))}` };
    else {
      this.takeBack(f);
      const rowFor = (key: string) => f.rows.find((v) => v.key === key);
      const auto = envs.filter((e) => rowFor(e.key)?.autoWired).map((e) => e.key);
      const could = envs.filter((e) => isAsked(rowFor(e.key) ?? e) && (rowFor(e.key) || !e.sensitive || e.value.trim()));
      const stays = f.wasFilled ? could.filter((e) => this.settingOf(f, e.key)?.isEntered) : [];
      const fits = could.filter((e) => !stays.includes(e));
      // One without a row comes in as a setting of the person's own that is kept as a secret.
      const bare = fits.filter((e) => e.sensitive && rowFor(e.key) && !rowFor(e.key)!.sensitive);
      const used = fits.filter((e) => !bare.includes(e));
      const over = used.filter((e) => {
        const now = this.settingOf(f, e.key);
        return !!now?.isEntered && now.field.text() !== e.value;
      });
      const nameOf = ({ key }: { key: string }) => named(rowFor(key) ?? { key })[0];
      const by = (origin: Origin['by']) => stays.filter((e) => this.settingOf(f, e.key)!.origin.by === origin).map(nameOf);
      const [theirs, picked, replaced] = [by('person'), by('saved'), over.map(nameOf)];
      for (const { key, value, sensitive } of used) {
        const row = rowFor(key);
        const before = this.settingOf(f, key) ?? null;
        const origin: Origin = { by: 'earlier', bot: name, before };
        if (row) f.values.set(key, new Value(row, value, origin, !!sensitive));
        else {
          const old = before as Own | null;
          const own = new Own(old?.id ?? this.ownId++, { key }, value, origin, !!sensitive);
          own.field.secret = !!sensitive || !!old?.field.secret;
          f.own = before ? f.own.map((o) => (o === before ? own : o)) : [...f.own, own];
        }
      }
      f.wasFilled = true;
      const text = `${used.length ? `${plural(used.length, 'setting')} of the earlier bot ${used.length === 1 ? 'is' : 'are'} filled in. Look at ${used.length === 1 ? 'it' : 'them'} before you add the bot.` : envs.length ? 'No setting of the earlier bot is filled in.' : 'No setting of an earlier bot was found.'}${bare.length ? ` ${plural(bare.length, 'setting')} ${bare.length === 1 ? 'was left out, since it was a secret there and is' : 'were left out, since they were secrets there and are'} not hidden here: ${namesText(bare.map(nameOf))}.` : ''}${auto.length ? ` The manager sets ${namesText(auto)} itself.` : ''}${theirs.length ? ` What you changed stays: ${namesText(theirs)}.` : ''}${picked.length ? ` The saved secret that you chose stays: ${namesText(picked)}.` : ''}${replaced.length ? ` What you had entered for ${namesText(replaced)} was replaced.` : ''}${broken}`;
      f.earlier = { name, state: 'done', text };
    }
    this.hooks.changed();
  }

  /** What stands in the form for this setting, in its row or as one of the person's own. */
  private settingOf(f: Form, key: string): Value | undefined {
    return f.rows.some((v) => v.key === key) ? f.values.get(key) : f.own.find((o) => o.v.key.trim() === key);
  }

  /** Takes back every value of an earlier bot, wherever it stands now, and puts back what stood there before. */
  private takeBack(f: Form): void {
    for (const [key, { origin }] of [...f.values]) {
      if (origin.by !== 'earlier') continue;
      const row = f.rows.find((v) => v.key === key);
      const before = origin.before ?? (row && new Value(row));
      if (before && (row || before.isEntered)) f.values.set(key, before);
      else f.values.delete(key);
    }
    f.own = f.own.flatMap((o) => (o.origin.by !== 'earlier' ? [o] : o.origin.before ? [o.origin.before as Own] : []));
  }

  // What the form holds

  /** The rows that ask for something now, by the values that stand in the form. */
  private asks(f: Form): EditorVar[] {
    const holds = this.holdsOf(f);
    return f.rows.filter((v) => isAsked(v) && holds(v.showWhen));
  }

  private holdsOf(f: Form): ReturnType<typeof holdsIn> {
    return holdsIn(f.rows.map((v) => ({ ...v, value: f.values.get(v.key)?.field.text() })));
  }

  /** Whether the bot can't be added without a value of this row, and none stands here or in the manager. */
  private lacks(f: Form, v: EditorVar): boolean {
    const needed = v.requiredWhen ? this.holdsOf(f)(v.requiredWhen) : v.required;
    return !!needed && !f.values.get(v.key)!.field.text().trim() && !(v.sensitive && v.isSet && !v.undecryptable);
  }

  private bodyOf(f: Form): AddForm {
    const vars: Record<string, string> = {};
    const guessed = USUAL.filter((v) => f.rows.includes(v)).map((v) => v.key);
    const secrets: string[] = [];
    const keep: string[] = [];
    const all = [...this.asks(f).map((v) => ({ v, key: v.key, of: f.values.get(v.key)! })), ...f.own.map((o) => ({ v: o.v, key: o.v.key.trim(), of: o as Value }))];
    for (const { v, key, of } of all.filter((x) => x.key)) {
      if (f.bot && of.stays) {
        keep.push(key);
        continue;
      }
      const value = of.field.text().trim();
      if (value || !(v.sensitive || v.undecryptable || guessed.includes(key))) vars[key] = value;
      if (of.sendsSecret) secrets.push(key);
    }
    const files = f.parts.files.collect();
    const repositories = f.parts.repos.entries();
    const form: AddForm = {
      form: f.id, sourceId: this.codeOf(f).source?.id ?? '', name: f.name.trim() || f.bot?.name || '', vars, ...(keep.length ? { keep } : {}), ...(secrets.length ? { secrets } : {}), ...(files.length ? { files } : {}),
      ...(f.takesRepos && (repositories.length || f.bot) ? { repositories } : {}),
    };
    // One mark for one content: it then says that this was stored, whichever of two requests with it arrived.
    const same = f.sent.map(formIn).find(({ request: _request, ...sent }) => JSON.stringify(sent) === JSON.stringify(form));
    return { ...form, request: same?.request ?? randomUUID() };
  }

  /** The body of a request without an answer, while the person has entered nothing else since and the form was not filled from its bot again: it goes out again as it was, without what the program changed meanwhile. One with a secret that the program took out since does not go out again, nor one that lacks what another window added. */
  private unanswered(f: Form): AddForm | null {
    const last = f.sent.at(-1);
    if (!last || !isLost(last) || last.found) return null;
    const now = this.entered(f);
    const same = [...f.sent].reverse().find((s) => isLost(s) && s.filled === f.filled && isSame(now, s) && !now.tookOut.some((x) => isIn(s.entered.values, x)) && !this.addedElsewhere(f, s.known));
    return same ? formIn(same) : null;
  }

  /** Why F5 sends nothing now; null when it sends the form. */
  private f5(f: Form): string | null {
    const { is } = this.became(f);
    const code = this.codeOf(f);
    if (is === 'out') return 'The form is on its way to the manager.';
    if (is === 'added') return `${this.sentName(f)} is added already.`;
    if (f.readying) return 'The form is being made ready.';
    if (f.bot && this.isGone(f.bot.id)) return `${f.bot.name} was removed meanwhile, so nothing of it can be changed.`;
    const isFilled = code.state !== 'reading' && (code.state !== 'failed' || !!code.source);
    const added = isFilled ? this.addedElsewhere(f, this.knownOf(f)) : undefined;
    if (added) return sinceFilled(`${added.name} was added in another window`);
    if (f.behind !== null) return f.behind;
    if (this.unanswered(f)) return null;
    if (code.state === 'none') return f.address.trim() ? 'Press Enter after the address first: the manager then reads what the bot needs.' : 'Type the address of its code first.';
    if (code.state === 'reading') return f.bot ? 'What was typed is still being read.' : 'What this bot needs is still being read.';
    if (!code.source) return 'The code of the bot is not here yet. Look again (F9) tries it again.';
    if (!f.bot && (!/[a-z0-9]/i.test(f.name) || this.nameSaid(f)?.state === 'wrong')) return this.nameSaid(f)?.text ?? 'Give the bot a name with at least one letter or digit.';
    const rows = this.asks(f);
    const lacking = rows.find((v) => this.lacks(f, v));
    if (lacking) return `${lacking.sensitive ? 'Paste' : 'Fill in'} the ${named(lacking)[0]} first.`;
    for (const v of rows) {
      const { field: x, stays } = f.values.get(v.key)!;
      const fault = !(f.bot && stays) && x.text().trim() ? x.blocked() : undefined;
      if (fault) return fault;
    }
    const names = f.own.map((o) => o.v.key.trim());
    if (f.own.some((o, i) => !names[i] && o.field.text().trim())) return 'A value has no name: type its name first, or take it off.';
    const wrong = names.find((n) => /[\s=]/.test(n)) ?? names.find((n, i) => n && (names.indexOf(n) !== i || f.rows.some((v) => v.key === n)));
    if (wrong) return /[\s=]/.test(wrong) ? 'The name of a setting holds no space and no =.' : `${wrong} is in the form twice.`;
    const blank = f.own.findIndex((o, i) => names[i] && o.field.secret && !o.isHidden && !o.field.text().trim());
    if (blank >= 0) return `${names[blank]} is kept as a secret, so it needs a value. Paste it, or take the setting off.`;
    const collections = f.takesRepos ? moduleReposRefusal(f.parts.repos.entries()) : null;
    return f.parts.files.unfinished(!!f.bot) ?? (collections && worded(collections));
  }

  private isGone(botId: string): boolean {
    const { readAt, error } = this.session.list;
    return readAt !== null && !error && !this.session.bot(botId);
  }

  // The request

  private async submit(f: Form): Promise<void> {
    f.readying = true;
    const ready = !!this.unanswered(f) || await f.parts.files.settle();
    f.readying = false;
    if (this.form !== f || this.session.isStopped) return;
    this.hooks.changed();
    if (!ready) return this.hooks.say('A change could not be written into its settings file, so nothing was sent. Settings files says why.', 'warn');
    if (!await this.isCurrent(f) || this.f5(f) !== null) return;
    const same = this.unanswered(f);
    if (same) return this.send(f, same);
    const clears = f.parts.files.blocks().flatMap((b) => b.erasures());
    const lost = this.lostIn(f).map(({ name }) => name);
    const [it, value, is] = lost.length === 1 ? ['it', 'value', 'is'] : ['them', 'values', 'are'];
    const questions = [
      ...(lost.length ? [{
        title: `Take ${it} off?`, yes: `Take ${it} off and add the bot`,
        text: `The saved ${value} of ${namesText(lost)} can't be read any more and ${is} not entered again. Adding the bot takes ${it} off.`,
      }] : []),
      ...(clears.length ? [{
        title: 'Clear these values in the files?', yes: 'Clear them and add the bot',
        text: `Adding the bot clears the value that stands in the file for ${namesText(clears.map((e) => `${e.label} (now read from ${e.envVar})`))}.`,
      }] : []),
    ];
    const isAsked = questions.length > 0;
    const next = async (): Promise<void> => {
      const question = questions.shift();
      if (question) this.asking = { ...question, onYes: () => { void next(); } };
      // Another window can have stored something while the question stood.
      else if (this.f5(f) === null && (!isAsked || (await this.isCurrent(f) && this.f5(f) === null))) void this.send(f, this.bodyOf(f));
    };
    await next();
  }

  private async send(f: Form, body: AddForm): Promise<void> {
    const request: Sent = { body: JSON.stringify(body), entered: this.entered(f), answer: null, seq: Infinity, again: !!f.bot, filled: f.filled, known: [...new Set([...this.knownOf(f), ...idsOf(partsSent(body))])] };
    f.sent = [...f.sent, request];
    this.hooks.changed();
    const r = await addBot(this.session.client, body);
    if (this.session.isStopped) return;
    const answer: Answer = r.ok === true ? { added: { id: r.value.id, name: r.value.name || body.name } } : r.ok === null ? { lost: r.text } : { refused: worded(sentence(r.text)), problems: r.problems, id: r.id };
    this.learn(f, { ...request, answer, seq: this.session.reread() });
    if (f.away && r.ok === true) this.hooks.say(this.said(f).away, 'good');
    else f.untold = f.away;
    this.follow();
    this.hooks.changed();
  }

  /** Puts what is known now of the last request in place of what was known before. */
  private learn(f: Form, last: Sent): void {
    f.sent = [...f.sent.slice(0, -1), last];
  }

  /** Takes over what the newest list says of the request: whether the bot with this form is there. */
  follow(): void {
    const f = this.form;
    const last = f?.sent.at(-1);
    if (!f || !last?.answer) return;
    const { list, listEnded } = this.session;
    const there = list.readAt === null || list.error ? null : this.settle(f, last, last.answer);
    // Before that list came, nobody knows whether the form still waits.
    if (f.away && !('added' in last.answer) && (there || (f.untold && listEnded >= last.seq))) {
      f.untold = false;
      this.hooks.say(this.said(f, !!there).away, there ? 'good' : 'warn');
    }
    if (there) this.arrive(f, there);
  }

  /** The request without an answer whose form the bot has, by the mark on its work. One that was told already counts again only when it is the last one. */
  private markedIn(f: Form, last: Sent, bot: Bot): Sent | undefined {
    const waiting = [...f.sent].reverse().filter((s) => isLost(s) && (s === last || !f.shown.includes(formIn(s).request!)));
    // The chain is the newer work of the two: that of an add can hold another form than the last work did.
    const { chain } = bot;
    return waiting.find((s) => (chain?.kind === 'add' ? chain.request === formIn(s).request : begunBy(bot, formIn(s).request)));
  }

  /** Learns from the list what became of the last request. Gives back the id of the bot that has all that the form holds, once. */
  private settle(f: Form, last: Sent, answer: Answer): string | null {
    const { list, listSeq } = this.session;
    if ('added' in answer) return listSeq >= last.seq ? answer.added.id : null;
    const bot = list.bots.find((b) => b.addForm === f.id);
    const held = bot && this.markedIn(f, last, bot);
    const isTold = !!last.holds && formIn(last.holds).request === formIn(last).request;
    if (!bot || (last.found && (held !== last || isTold))) return null;
    // Without a mark the list can't tell which form a bot has that was there before: a work of another window looks the same.
    if (!held && (f.bot || !f.sent.some(isLost))) return null;
    const isStored = !!held && isSame(this.entered(f), held);
    // An older list does not show what the last request did.
    if (held && held !== last && listSeq < last.seq) return null;
    f.bot ??= { id: bot.id, name: botName(bot) };
    // A refusal that names the bot says what goes on with it, so it stands, but for a changed form that is stored.
    const names = 'refused' in answer && answer.id !== undefined;
    if (!names || (isStored && held.again)) {
      if (held) f.shown.push(formIn(held).request!);
      this.learn(f, { ...last, found: bot.id, holds: held });
    }
    return (held ? isStored : this.standsIn(f) === 'stored') && (!names || answer.id === bot.id) ? bot.id : null;
  }

  /** The bot has what the form holds: the form goes, and the bot is chosen when the person waited for it. */
  private arrive(f: Form, id: string): void {
    const { end } = this.said(f);
    this.close();
    if (!this.session.bot(id)) return end ? this.hooks.say(end, 'warn') : undefined;
    if (f.away) return;
    this.views.choose(id);
    this.views.renew(id);
    this.wanted = 'bots';
  }
  /** The control that the next draw moves the focus to. */
  private wanted: string | null = null;

  /** How what is entered now compares with the requests without an answer, any of which can be the one that the bot has. */
  private standsIn(f: Form): 'stored' | 'either' | 'older' {
    const now = this.entered(f);
    const held = f.sent.at(-1)?.holds;
    if (held) return isSame(now, held) ? 'stored' : 'older';
    const same = f.sent.filter(isLost).map((s) => isSame(now, s));
    return same.every(Boolean) ? 'stored' : same.includes(true) ? 'either' : 'older';
  }

  /** What became of the request, from its record and from what stands in the form now. */
  private became(f: Form): Became {
    const last = f.sent.at(-1);
    if (!last) return { is: 'unsent' };
    const { answer, found } = last;
    if (!answer) return { is: 'out' };
    if ('added' in answer) return { is: 'added', id: answer.added.id };
    if (found) return { is: this.standsIn(f), id: found };
    return 'refused' in answer ? { is: 'refused', text: answer.refused, id: answer.id } : { is: 'lost', text: answer.lost };
  }

  /** The name of the bot that the last request was about. */
  private sentName(f: Form): string {
    const last = f.sent.at(-1);
    return last?.answer && 'added' in last.answer ? last.answer.added.name : f.bot?.name ?? (last ? formIn(last).name : this.nameOf(f));
  }

  /** Every sentence about the request, for each place that speaks of it. `goes`: the form goes now, since the bot has all of it. */
  private said(f: Form, goes = false): Said {
    const now = this.became(f);
    const last = f.sent.at(-1);
    const { error } = this.session.list;
    const name = this.sentName(f);
    const isChanged = this.isChanged(f);
    const typed = (text: string) => (isChanged ? text : '');
    const LOST = 'If you leave, what you typed is lost.';
    const waits = (...said: string[]) => [...said, goes ? '' : 'Add a bot (A) has what you typed.'].filter(Boolean).join(' ');
    const unsure = `Can't confirm whether ${f.bot ? `the changed form of ${name} was saved` : `${name} was added`}`;
    const unsureQuit = `${unsure}. What you typed of it is lost when you leave.`;
    const unsureLeave = typed(`${unsure}; the list of your bots shows that. ${LOST}`);
    const notSent = typed(`The form for ${this.nameOf(f)} is not sent, and lost when you leave.`);
    const isAdded = f.bot ? undefined : false;
    if (now.is === 'unsent') {
      const text = this.botOf(f)?.adding?.mixed ? `Can't confirm that all of the changed form of ${name} was saved, so what stands here can be of two forms. Look at it, then add it again: that saves this form whole, and builds and starts the bot.`
        : f.bot ? 'Adding it again saves this form in place of the one before, and builds and starts the bot.' : 'The manager goes on with it when you close this window. It can take some minutes.';
      return { line: { text }, away: '', quit: notSent, leave: typed(LOST), isAdded };
    }
    if (now.is === 'out') {
      return {
        line: { text: 'Sending the form to the manager.', style: 'accent' }, away: '', quit: unsureQuit,
        leave: `The manager was asked to add ${name} and has not answered yet. This form waits with what you typed: Add a bot (A) brings it back.`,
      };
    }
    if (now.is === 'added') {
      const text = `${name} is stored and is being added. ${error ? `The list of your bots can't be read now: ${sentence(error)}` : 'Waiting for it in the list of your bots.'}`;
      return { line: { text, style: 'accent' }, away: `${name} is being added.`, quit: '', leave: '', end: `${name} was added, and it is not in the list of your bots any more.` };
    }
    if (now.is === 'lost') {
      const there = f.bot ? ' Adding it again sends the form once more.' : this.session.listSeq >= last!.seq ? ' It is not in the list of your bots now. Add the bot (F5) sends the form again and makes no second bot.' : ' Looking for it in the list of your bots.';
      return { line: { text: `${unsure}: ${noAnswer(now.text)}.${there}`, style: 'warn' }, away: waits(`${unsure}.`), quit: unsureQuit, leave: unsureLeave };
    }
    if (now.is === 'refused') {
      const { text, id } = now;
      const line = (id && !last!.again) || isSame(this.entered(f), last!) ? { text, style: 'warn' as const } : { text: f.bot ? `What the manager answered before your last change: ${text}` : 'The form was changed since the manager refused it.' };
      // A refusal can also mean that the bot is there, or that a part was saved, so only the manager's own words say what it did.
      const away = waits(text.startsWith(name) ? text : `${name}: ${text}`, id && this.session.bot(id) ? 'The bot is in the list of your bots.' : '');
      if (f.bot || id) return { line, away, quit: typed(`What you typed for ${name} is lost when you leave. The manager answered: ${text}`), leave: typed(`The manager answered: ${text} ${LOST}`) };
      return f.sent.some(isLost) ? { line, away, quit: unsureQuit, leave: unsureLeave } : { line, away, quit: typed(`What you typed for ${this.nameOf(f)} is lost when you leave. The manager answered: ${text}`), leave: typed(LOST), isAdded };
    }
    const isForm = !!last!.holds?.again;
    if (now.is === 'stored' && isForm) return { line: { text: `The changed form of ${name} was saved.`, style: 'accent' }, away: waits(`The changed form of ${name} was saved.`), quit: '', leave: '' };
    if (now.is === 'stored') return { line: { text: `${name} was added with what stands here.`, style: 'accent' }, away: waits(`${name} was added.`), quit: '', leave: '' };
    // The home has one row for its line, so what a narrow window cuts off there must not change what is left.
    if (now.is === 'either') {
      const which = `${name} was added, but can't confirm which of the forms that you sent it has.`;
      const shows = this.session.bot(now.id) ? ' "Go to that bot" shows its settings.' : '';
      return { line: { text: which + shows, style: 'warn' }, away: waits(`Can't confirm which of the forms that you sent ${name} was added with.`), quit: `${which} What you typed is lost when you leave.`, leave: `${which} ${LOST}` };
    }
    const before = isForm ? `The form of ${name} that you sent before was saved.` : `${name} was added with what was sent before.`;
    const lacks = `${before} What you changed since then is not in it.`;
    return { line: { text: lacks, style: 'warn' }, away: waits(isForm ? `Your last changes are not in ${name}, which has the form that you sent before.` : `Your last changes are not in ${name}, which was added with what you sent before.`), quit: `${before} What you changed since then is lost when you leave.`, leave: `${before} If you leave, what you changed since then is lost.` };
  }

  /** What the manager found wrong with the setting or the settings file of this key, while that stands here as it was sent. */
  private problemOf(f: Form, key: string, isAsSent: (form: AddForm) => boolean): string | undefined {
    const last = f.sent.at(-1);
    if (!last?.answer || !('refused' in last.answer)) return undefined;
    const problem = last.answer.problems.find((p) => p.key === key);
    return problem && isAsSent(formIn(last)) ? problem.text : undefined;
  }

  private valueProblem(f: Form, key: string, value: Value): string | undefined {
    return this.problemOf(f, key, ({ vars, secrets = [], keep = [] }) => (keep.includes(key) ? value.stays : (vars[key] ?? '') === value.field.text().trim() && secrets.includes(key) === value.sendsSecret));
  }

  private fileProblem(f: Form, { path, body }: ConfigFile): string | undefined {
    const at = path.text.trim();
    return this.problemOf(f, at, ({ files }) => !!files?.some((x) => x.path === at && x.body === body));
  }

  // What is drawn

  /** What the form says of the code: that it is read, why it can't be, or which branch of it is used. */
  private codeText(f: Form): Array<{ text: string; style?: Style }> {
    const { state, why, source, asked, found } = this.codeOf(f);
    if (state === 'none') return [];
    if (state === 'reading') return [{ text: f.bot ? 'Reading what was typed for this bot.' : 'Reading what this bot needs.', style: 'accent' }];
    const out: Array<{ text: string; style?: Style }> = [];
    if (state === 'failed') out.push({ text: `${why} Look again (F9) tries it again.${source ? ' You can add the bot with the usual settings below.' : ''}`, style: 'warn' });
    if (source && !f.bot) {
      const { branch } = source;
      const image = isImageSource(source);
      out.push(image ? { text: `It runs from the finished image ${source.imageRef}.${f.rows.length ? '' : ' Look again (F9) reads which settings the image names.'}`, style: 'muted' }
        : asked && branch && asked !== branch ? { text: `There is no branch "${asked}" at this address, so the manager took "${branch}".`, style: 'warn' }
          : { text: `${asked === null && f.branch.trim() !== MAIN && f.branch.trim() !== branch ? 'The manager knows this address already. ' : ''}The branch "${branch ?? MAIN}" is used.`, style: 'muted' });
    }
    const { interactiveSetup: setup } = this.codeOf(f).envs ?? {};
    if (setup) out.push({ text: [setup.reason, setup.advice].filter(Boolean).join(' '), style: 'warn' });
    if (found) out.push({ text: found, style: 'accent' });
    const unused = [...f.values].filter(([key, x]) => x.isEntered && !!x.field.text().trim() && !f.rows.some((v) => v.key === key && isAsked(v)))
      .map(([key, { origin }]) => named(f.rows.find((v) => v.key === key) ?? { key })[0] + (origin.by === 'earlier' ? ` of the earlier bot ${origin.bot}` : ''));
    if (state === 'read' && unused.length) out.push({ text: `This bot does not ask for the ${namesText(unused)}, so that is not sent.`, style: 'muted' });
    return out;
  }

  /** What became of a saved secret that is not in the form, where no row says so. */
  private secretTexts(f: Form): string[] {
    const shown = this.asks(f);
    const outOfSight = f.rows.filter((v) => isAsked(v) && !v.sensitive && !shown.includes(v)).flatMap((v) => {
      const out = f.values.get(v.key)?.tookOut;
      return out ? [tookOutText(out.of, named(v)[0])] : [];
    });
    return [...outOfSight, ...(f.notPut ? [f.notPut] : [])];
  }

  private blocks(ui: Ui, f: Form, w: number): Block[] {
    const out: Block[] = [];
    const say = (text: string, style: Style = 'text') => {
      const rows = wrapText(text, w);
      out.push({ rows: rows.length, draw: (_ui, x, y) => rows.forEach((row, i) => ui.canvas.text(x, y + i, row, style, w)) });
    };
    const line = (id: string, text: string, press: () => void) => out.push({
      rows: 1,
      draw: (_ui, x, y) => {
        const on = ui.control(id, { x, y, w, h: 1, onClick: press, onKey: (key) => isPress(key) && (press(), true) });
        if (on) ui.canvas.fill(x, y, w, 1, 'focus');
        ui.canvas.text(x, y, (on ? '> ' : '  ') + text, on ? 'focus' : 'text', w);
      },
    });
    const code = this.codeOf(f);
    if (f.bot) say(`The name ${f.bot.name} and the address of its code stay as they are.`, 'muted');
    else {
      out.push({
        rows: 3,
        draw: (_ui, x, y) => {
          ui.canvas.text(x, y, 'Address of its code', 'title', w);
          field(ui, 'address', x, y + 1, w, {
            value: f.address, autofocus: 2, placeholder: 'https://example.com/somebody/poll-bot', hint: 'The web address where the code of the bot is. Press Enter after it.',
            onChange: (value) => { f.address = value; }, onEnter: () => { void this.read(f); ui.focus('name'); },
          });
        },
      });
      if (!code.source && code.state !== 'reading') this.knownBlock(ui, f, w, out, say);
    }
    for (const { text, style } of this.codeText(f)) say(text, style);
    for (const text of this.secretTexts(f)) say(text, 'warn');
    if (!f.bot) {
      out.push({
        rows: 3,
        draw: (_ui, x, y) => {
          ui.canvas.text(x, y, 'Name', 'title', w);
          field(ui, 'name', x, y + 1, w, { value: f.name, hint: code.source ? 'What the bot is called here.' : 'The manager proposes one when it has read the code.', onChange: (value) => this.typeName(f, value) });
        },
      });
      for (const { text, style } of this.nameTexts(f)) say(text, style);
      const earlier = f.earlier?.name === f.name.trim() ? f.earlier : null;
      if (earlier) say(earlier.text, earlier.state === 'failed' ? 'warn' : 'accent');
      if ((!earlier || earlier.state === 'failed') && this.nameSaid(f)?.answer?.envsAvailable === true) line('earlier', '+ Fill in the settings of the earlier bot', () => { void this.useEarlier(f); });
    }
    if (f.bot && !code.source) return out;
    const rows = this.asks(f);
    let group: string | undefined;
    for (const v of rows.filter((x) => !x.advanced)) {
      if (v.group && v.group !== group) {
        say(v.group, 'accent');
        const help = f.rows.find((x) => x.group === v.group && x.groupHelp)?.groupHelp;
        if (help) say(help, 'muted');
      }
      group = v.group;
      this.valueBlock(ui, f, v, w, out);
    }
    this.moreBlocks(ui, f, rows.filter((x) => x.advanced), w, out, line);
    if (code.state === 'none' || code.state === 'reading') {
      say(code.state === 'none' ? 'What else this bot needs stands here once the address is read.' : 'The rest that it needs comes here in a moment.', 'muted');
      return out;
    }
    const open = (part: AddPart) => () => {
      f.parts.open(part);
      this.session.held.addParts = f.parts;
      this.hooks.openParts();
    };
    const { files, repos } = f.parts;
    const names = files.files.map((cf) => `${cf.path.text.trim().split('/').pop() || 'one without a path'}${cf.enabled ? '' : ' (off)'}`);
    line('files', `${'+ Settings files'.padEnd(FOLD_COLUMNS - 2)}${names.length ? `${names.length}: ${names.join(', ')}` : 'none'}`, open('files'));
    for (const problem of files.files.map((cf) => this.fileProblem(f, cf))) if (problem) say(problem, 'warn');
    if (f.takesRepos) line('collections', `${'+ Module collections'.padEnd(FOLD_COLUMNS - 2)}${repos.rows.length ? `${repos.rows.length}: ${repos.entries().map((r) => r.name || 'one without a name').join(', ')}` : 'none, and none is needed'}`, open('collections'));
    return out;
  }

  private knownBlock(ui: Ui, f: Form, w: number, out: Block[], say: (text: string, style?: Style) => void): void {
    if (!this.known) return;
    if (this.known.error !== undefined) return say(`Can't read the known addresses: ${sentence(this.known.error)}`, 'warn');
    if (!this.known.sources.length) return;
    const typed = f.address.trim().toLowerCase();
    const sources = this.known.sources.filter((s) => addressOf(s).toLowerCase().includes(typed));
    out.push({
      rows: 1 + KNOWN_ROWS,
      draw: (_ui, x, y) => {
        ui.canvas.text(x, y, 'Known addresses, choose one to use it:', 'title', w);
        list(ui, 'known', x, y + 1, w, KNOWN_ROWS, {
          rows: sources.map((s) => `${addressOf(s)}${isImageSource(s) ? ', an image' : s.isCloned ? '' : ', not on this machine yet'}`), ids: sources.map(addressOf), noun: ['address', 'addresses'], empty: 'None of them has this in it.', clickOpens: true, markInFocusOnly: true,
          onOpen: (i) => {
            f.address = addressOf(sources[i]);
            void this.read(f);
            ui.focus('name');
          },
        });
      },
    });
  }

  private typeName(f: Form, value: string): void {
    f.name = value;
    f.nameTyped = true;
    clearTimeout(this.rest);
    this.rest = setTimeout(() => { if (this.form === f) void this.checkName(f, f.name.trim()); }, REST_MS);
    this.rest.unref?.();
  }

  private valueBlock(ui: Ui, f: Form, v: EditorVar, w: number, out: Block[]): void {
    const of = f.values.get(v.key)!;
    const { field: value, tookOut: secret } = of;
    const [name] = named(v);
    const tookOut = secret && !v.sensitive ? wrapText(tookOutText(secret.of), w) : [];
    const about = v.undecryptable ? this.lostText(f, v.key) : shortFind(name) ?? v.description ?? '';
    const stored = !!v.sensitive && !!v.isSet && !v.undecryptable;
    const problem = this.valueProblem(f, v.key, of);
    const under = wrapText(stored ? 'What you type takes the place of the saved one.' : sentence(about || `The bot reads it as ${v.key}`), w);
    const plain = value.takesSecret;
    // The line under a field says how to paste while it is in use, so a longer text gets rows of its own.
    const below = plain && under.length === 1 ? [] : under;
    const lines = value.rows();
    const needed = v.requiredWhen ? this.holdsOf(f)(v.requiredWhen) : v.required;
    out.push({
      rows: 1 + lines + below.length + tookOut.length,
      draw: (_ui, x, y) => {
        ui.canvas.text(x, y, problem ? `${name}: ${problem}` : `${name}${stored && !value.text() ? ': saved, hidden' : needed ? ', needed' : ''}`, problem ? 'warn' : 'title', w);
        value.draw(ui, `value ${v.key}`, x, y + 1, w, undefined, below.length ? undefined : under[0]);
        below.forEach((row, i) => ui.canvas.text(x, y + 1 + lines + i, row, 'muted', w));
        tookOut.forEach((row, i) => ui.canvas.text(x, y + 1 + lines + below.length + i, row, 'warn', w));
      },
    });
  }

  /** The settings that most people leave alone, with the branch and the ones that a person adds. */
  private moreBlocks(ui: Ui, f: Form, rows: EditorVar[], w: number, out: Block[], line: (id: string, text: string, press: () => void) => void): void {
    const code = this.codeOf(f);
    const lacking = rows.filter((v) => this.lacks(f, v)).length;
    const count = rows.length + f.own.length;
    const branch = !f.bot && !code.source;
    const holds = lacking ? `${plural(count, 'setting')}, ${lacking} needed` : count ? `${plural(count, 'setting')}, all may stay as they are` : branch ? 'the branch of the code' : 'none; one of your own can be added';
    line('more', `${`${f.more ? '-' : '+'} More settings`.padEnd(FOLD_COLUMNS - 2)}${holds}`, () => { f.more = !f.more; });
    const add = () => {
      const own = new Own(this.ownId++, { key: '' }, '', PERSON);
      f.own.push(own);
      f.more = true;
      ui.focus(`own ${own.id} name`);
    };
    if (!f.more) {
      out.push({ rows: 0, draw: () => ui.key('f7', add) });
      return;
    }
    if (branch) {
      out.push({
        rows: 3,
        draw: (_ui, x, y) => {
          ui.canvas.text(x, y, 'Branch', 'title', w);
          field(ui, 'branch', x, y + 1, w, { value: f.branch, hint: 'The branch of a new address. A known one keeps the branch it has.', onChange: (value) => { f.branch = value; } });
        },
      });
    }
    for (const v of rows) this.valueBlock(ui, f, v, w, out);
    for (const own of f.own) this.ownBlock(ui, f, own, w, out);
    const focused = this.focusOf(ui, f);
    const canGo = (o: Own) => !o.v.isSet || !!this.botOf(f)?.adding?.vars.includes(o.v.key);
    const target = f.own.find((o) => focused?.startsWith(`own ${o.id} `)) ?? f.own.filter(canGo).at(-1) ?? f.own.at(-1);
    const inUse = f.own.length === 1 || !!target && !!focused?.startsWith(`own ${target.id} `);
    const items: ButtonItem[] = [
      { id: 'add own', label: 'Add one', key: 'f7', onPress: add },
      ...(target ? [{ id: 'take off', label: inUse ? 'Take it off' : 'Take the last one off', key: 'f8', disabled: canGo(target) ? undefined : `${target.v.key} was stored under Settings (2). Take it off there.`, onPress: () => {
        f.own = f.own.filter((o) => o !== target);
        // One that a request held can be stored by now.
        if (target.v.isSet || f.sent.some((s) => target.v.key.trim() in formIn(s).vars)) f.off = [...f.off, target.v.key.trim()];
      } }] : []),
    ];
    out.push({ rows: 1, draw: (_ui, x, y) => { items.reduce((at, item) => at + 1 + button(ui, item.id!, x + at, y, item.label, item, w - at), 0); } });
  }

  private ownBlock(ui: Ui, f: Form, own: Own, w: number, out: Block[]): void {
    const { v, field: value, isHidden } = own;
    const problem = this.valueProblem(f, v.key.trim(), own);
    const lost = v.undecryptable ? wrapText(this.lostText(f, v.key), w) : [];
    const isStored = !!v.isSet;
    // A sentence with a row of its own would move the buttons under it.
    const said = own.tookOut ? 'the saved secret was taken out, since the tick is off.' : problem;
    out.push({
      rows: 5 + lost.length + (isHidden ? 0 : TICK_ROWS),
      draw: (_ui, x, y) => {
        ui.canvas.text(x, y, !isStored ? 'Name of a setting of your own' : isHidden && !v.undecryptable && !value.text() ? `${v.key}: saved, hidden` : v.key, 'title', w);
        if (isStored) ui.canvas.text(x, y + 1, 'It was added by a person.', 'muted', w);
        else field(ui, `own ${own.id} name`, x, y + 1, w, { value: v.key, hint: false, noPaste: PASTE_NAME, onChange: (key) => { v.key = key; } });
        lost.forEach((row, i) => ui.canvas.text(x, y + 2 + i, row, 'muted', w));
        const at = y + 2 + lost.length;
        ui.canvas.text(x, at, said ? `Its value: ${said}` : 'Its value', said ? 'warn' : 'title', w);
        value.draw(ui, `own ${own.id} value`, x, at + 1, w, undefined, isHidden && !lost.length ? 'What you type takes the place of the saved one.' : undefined);
        if (!isHidden) {
          ownTicks(ui, `own ${own.id} `, x, at + 3, w, value, () => {
            own.tookOut = { text: '', of: 'saved' };
            if (isStored) Object.assign(value, { value: own.stored, covered: false });
          });
        }
      },
    });
  }

  /** What has the focus in the form, also while the list of the saved secrets or the help is over it. */
  private focusOf(ui: Ui, f: Form): string | undefined {
    return ui.focusIn(`add ${f.id}`);
  }

  /** What the button that uses a saved secret does now: it goes into the setting of the person's own that is in use, else into a hidden row. A plain row takes none, since the manager shows its value. */
  private useSaved(ui: Ui, f: Form): (() => void) | undefined {
    const focused = this.focusOf(ui, f);
    const own = f.own.find((o) => focused?.startsWith(`own ${o.id} `));
    if (own) {
      const key = own.v.key.trim();
      const name = key || 'the new setting';
      return () => this.saved.open(key, name, (secret) => this.pickOwn(f, own.id, name, secret));
    }
    if (f.rows.some((v) => !v.sensitive && focused === `value ${v.key}`)) return undefined;
    const row = this.secretField(ui, f, (v) => !!v.sensitive);
    return row && (() => this.saved.open(row.v.key, row.label, (secret) => this.pickInto(f, row.v.key, row.label, secret)));
  }

  /** Puts a saved secret into the setting of the person's own that the list was opened for, which is then kept as a secret. */
  private pickOwn(f: Form, id: number, name: string, secret: string): void {
    if (this.form !== f) return;
    const own = f.own.find((o) => o.id === id);
    f.notPut = own ? null : `The saved secret for ${name} was not put in, since that setting is not in the form any more.`;
    own?.field.pick(secret);
  }

  /** The field that a secret goes into: the one in use, else the first one. */
  private secretField(ui: Ui, f: Form, takes: (v: EditorVar) => boolean): ValueField | undefined {
    const rows = this.asks(f).filter((v) => takes(v) && f.values.get(v.key)!.field.takesSecret && (!v.advanced || f.more));
    const focused = this.focusOf(ui, f);
    const row = rows.find((v) => focused === `value ${v.key}`) ?? rows[0];
    return row && f.values.get(row.key)!.field;
  }

  /** Puts a saved secret into the row that the list was opened for, as the form has it now. */
  private pickInto(f: Form, key: string, name: string, secret: string): void {
    if (this.form !== f) return;
    const row = this.asks(f).find((v) => v.key === key);
    f.notPut = row?.sensitive ? null : `The saved secret for ${name} was not put in, since ${row ? NOT_HIDDEN : 'this bot does not ask for it'}.`;
    if (row?.sensitive) f.values.get(key)!.field.pick(secret);
  }

  private lookAgain(f: Form): ButtonItem {
    const { state, source } = this.codeOf(f);
    const busy = this.became(f).is === 'out' || state === 'reading' || (this.looking && this.looking === f.code);
    // What the bot has can be another one than the form shows.
    const isBehind = !!f.bot && (f.sent.length > 0 || f.behind !== null || !!this.addedElsewhere(f, this.knownOf(f)));
    const press = () => { void (state === 'read' && source && !isBehind ? this.lookMore(f) : f.bot ? this.load(f) : this.read(f)); };
    return { label: 'Look again', key: 'f9', disabled: busy ? 'The manager is reading already.' : undefined, onPress: press };
  }

  /** Goes to the bot that the manager named, after a question while something typed would be lost. */
  private goTo(f: Form, id: string): void {
    const bot = this.session.bot(id);
    if (!bot) return this.hooks.tell('That bot is not in the list that was read last.', 'warn');
    const go = () => {
      this.close();
      this.views.choose(id);
      this.wanted = 'bots';
    };
    if (this.said(f).leave) this.asking = { title: `Go to ${botName(bot)}?`, text: 'What you typed in this form is lost.', yes: 'Go there', onYes: go };
    else go();
  }

  drawOver(ui: Ui): void {
    if (this.wanted) ui.focus(this.wanted);
    this.wanted = null;
    const f = this.form;
    if (!f || f.away) return;
    // Whoever goes on to another field is done with the address.
    if (!this.asking && !f.bot && f.address.trim() && this.codeOf(f).state === 'none' && /^(name$|value )/.test(ui.focused ?? '')) void this.read(f);
    const blocks = this.blocks(ui, f, formColumns(ui) - 4);
    const blocked = this.f5(f) ?? undefined;
    const { asks, leave, go } = this.leaving(f);
    const useSaved = this.useSaved(ui, f);
    const made = this.secretField(ui, f, (v) => !!v.generate);
    const now = this.became(f);
    const theirs = 'id' in now && now.is !== 'added' && now.id ? this.session.bot(now.id) : undefined;
    const { text, style } = this.said(f).line;
    form(ui, `add ${f.id}`, {
      title: f.bot ? `Change what was typed for ${f.bot.name}` : 'Add a bot', text: ABOUT, h: blocks.reduce((n, b) => n + b.rows, 0), scrolls: true, effect: { text, style }, changed: asks, leave, blocked, save: 'Add the bot',
      leastButtonRows: MOST_BUTTON_ROWS, onSave: () => { void this.submit(f); }, onClose: go, help: { title: 'Help: add a bot', text: HELP },
      more: [
        this.lookAgain(f),
        ...(useSaved ? [{ label: 'Use a saved one', key: 'f3', onPress: useSaved }] : []),
        ...(made ? [{ label: 'Make a new one', key: 'ctrl-g', onPress: () => { made.picked = false; made.put(secretNow()); } }] : []),
        ...(theirs ? [{ label: 'Go to that bot', onPress: () => this.goTo(f, theirs.id) }] : []),
      ],
    }, (x, y, w) => {
      let at = y;
      for (const block of blocks) {
        block.draw(ui, x, at, w);
        at += block.rows;
      }
    });
    this.saved.draw(ui);
    if (!this.asking) return;
    const { title, text: asked, yes, onYes } = this.asking;
    const done = () => { this.asking = null; };
    question(ui, `add ${title}`, { title, text: asked, yes, no: 'Go back', onNo: done, onYes: () => { done(); onYes(); } });
  }
}
