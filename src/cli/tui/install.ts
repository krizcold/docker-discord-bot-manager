import { randomBytes } from 'crypto';
import { Client } from '../client';
import {
  addSource, ConfigFileBody, defaultBotName, EnvHint, fetchSource, installBot, InstallStep, isImageSource, listSources, NameCheck,
  newInstall, readSourceEnvs, recoverEnvs, Source, SourceEnvs, sourceName, validateName, WaitingRepo,
} from './api';
import { ConfigFileList, FileLine, FileSource } from './configfiles';
import { EditRequest } from './editbody';
import { editField, Field, field, FieldKey, showField } from './field';
import { GuidedBlock } from './guided';
import { VaultPicker } from './vaultpick';
import { ModuleRepoEntry, moduleReposRefusal, repoKey } from '../../config/moduleRepos';

export type InstallScreen = 'sources' | 'addsource' | 'details' | 'detecterror' | 'form' | 'installing';

export interface WizardView {
  body: string[];
  highlight?: number;
  cursor?: { line: number; col: number };
  keys: string;
  notice?: string;
}

export type WizardKey = FieldKey & { shift?: boolean };

/** What a key asks of the frame: quit, leave Install for the bot list with a notice, or hand the terminal to the editor. */
export type WizardExit = { quit: true } | { leave: true; notice?: string; installed?: boolean } | { edit: EditRequest } | undefined;

interface EnvRow {
  id: number;
  hint: EnvHint | null;
  key: Field;
  /** The key the form listed the row with, '' for an added row; an added row's name is a stop of the walk. */
  originalKey: string;
  /** The generic token row, listed when nothing was detected: Ctrl+R moves the cursor into its name. */
  guess?: boolean;
  value: Field;
  /** A blank value is left out of the save. */
  sensitive: boolean;
  /** Shown as asterisks: the route marks it sensitive, it came from the vault, or it is the generic token row. */
  mask: boolean;
  /** The vault can fill the row: text and number rows from the route's hints, and the generic token row. */
  vault: boolean;
}

interface RepoRow {
  id: number;
  name: Field;
  url: Field;
  branch: Field;
  token: Field;
  /** What the manager holds of it: a token stays only with its address and branch. */
  saved?: { name: string; url: string; branch: string; token: boolean };
}

const REPO_PARTS: Array<{ part: 'name' | 'url' | 'branch' | 'token'; label: string }> = [
  { part: 'name', label: 'Name' },
  { part: 'url', label: 'Address' },
  { part: 'branch', label: 'Branch' },
  { part: 'token', label: 'Token' },
];

type NameState =
  | { kind: 'idle' }
  | { kind: 'checking'; name: string }
  | { kind: 'answer'; name: string; answer: NameCheck }
  | { kind: 'failed'; name: string; text: string };

type StepState = 'waiting' | 'running' | 'done' | 'skipped';

interface Line {
  text: string;
  focus?: string;
  col?: number;
}

export interface WizardOptions {
  pollMs?: number;
  pollTries?: number;
  secret?: () => string;
  flushMs?: number;
  now?: () => number;
}

const KEY_WIDTH = 26;
const STEP_TEXT: Record<InstallStep, string> = {
  create: 'Create the bot',
  env: 'Save the environment variables',
  config: 'Save the config files',
  repos: 'Save the module repositories',
};

// A mirror of the server's sanitizeName.
function namePreview(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '') || 'unnamed';
}

/** A text in lines of the width; its own line breaks are kept. */
export function wrap(text: string, width: number, indent = ''): string[] {
  const room = Math.max(width - indent.length, 10);
  const out: string[] = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    let rest = line;
    while (rest.length > room) {
      const cut = rest.lastIndexOf(' ', room);
      const at = cut > 0 ? cut : room;
      out.push(indent + rest.slice(0, at));
      rest = rest.slice(at).trimStart();
    }
    out.push(indent + rest);
  }
  return out;
}

/** The narrowest window a screen is drawn in: a frame of 20 columns, 16 of them inside. */
export const MIN_COLUMNS = 21;

const SMALL_TEXT = 'This window is too small. Make it larger.';
const SMALL_SHORT = 'Too small: grow';

/** What stands in for a screen that the window cannot hold, cut to the window. */
export function smallWindowLines(columns: number, rows: number): string[] {
  const width = Math.max(columns - 1, 1);
  const lines = wrap(SMALL_TEXT, width);
  const fits = lines.length <= rows - 1 && lines.every((l) => l.length <= width);
  return fits ? lines : [SMALL_SHORT.slice(0, width)];
}

interface NoticeView {
  body: string[];
  highlight?: number;
  cursor?: { line: number; col: number };
  notice?: string;
  /** The notice line holds the count of a notice already placed. */
  placed?: boolean;
}

/** A notice in at most `most` lines; one cut short ends with the count of the lines left out. */
export function noticeLines(notice: string, width: number, most: number): string[] {
  const lines = wrap(notice.trim(), width);
  if (lines.length <= most) return lines;
  const kept = Math.max(most, 1) - 1;
  return [...lines.slice(0, kept), `${lines.length - kept} lines hidden`];
}

// The longest count noticeOnLine puts after the text: ' (1200 lines hidden)'.
const COUNT_ROOM = 20;

/** The start of a notice of several lines and the count of its other lines, on one line; the count alone where both do not fit. */
export function noticeOnLine(notice: string, width: number): string {
  const lines = wrap(notice.trim(), width - COUNT_ROOM);
  const hidden = lines.length - 1;
  const text = `${lines[0]} (${hidden} line${hidden === 1 ? '' : 's'} hidden)`;
  return text.length <= width ? text : noticeLines(notice, width, 1)[0];
}

interface NoticePlace {
  space: number;
  tail: string[];
  /** The notice's last line, on the notice line. */
  last?: string;
}

/**
 * Where a notice that the one notice line cannot hold goes: `space` lines stay for the screen, 3 at least where the
 * window has them. With fewer than 5 body lines the notice also takes the notice line.
 */
function placeNotice(notice: string | null | undefined, width: number, room: number): NoticePlace | null {
  if (!notice || wrap(notice.trim(), width).length < 2) return null;
  if (room < 5) {
    const tail = noticeLines(notice, width, Math.max(room - 3, 0) + 1);
    const last = tail.pop();
    return { space: Math.max(room - tail.length, 0), tail, last };
  }
  const gap = room >= 6 ? [''] : [];
  const lines = noticeLines(notice, width, room - 3 - gap.length);
  return { space: room - gap.length - lines.length, tail: [...gap, ...lines] };
}

/** A view cut to `space` lines; a marked line past them stays in sight, as the last line under the title. */
function shortened<V extends NoticeView>(v: V, space: number): V {
  const mark = v.cursor?.line ?? v.highlight ?? 0;
  const top = space >= 2 ? 1 : 0;
  const skip = mark >= space && mark < v.body.length ? mark + 1 - space : 0;
  const moved = (line: number): number | undefined => {
    if (skip === 0 || line < top) return line < space ? line : undefined;
    return line >= top + skip && line <= mark ? line - skip : undefined;
  };
  const cursorLine = v.cursor && moved(v.cursor.line);
  return {
    ...v,
    body: skip === 0 ? v.body.slice(0, space) : [...v.body.slice(0, top), ...v.body.slice(top + skip, mark + 1)],
    highlight: v.highlight === undefined ? undefined : moved(v.highlight),
    cursor: v.cursor && cursorLine !== undefined ? { ...v.cursor, line: cursorLine } : undefined,
  };
}

/** A view whose body fits `space` lines; one cut to fit ends with the count of the lines left out, and a marked line stays in sight. One line alone is the marked line, with no count. */
export function fitLines<V extends NoticeView>(v: V, space: number): V {
  if (v.body.length <= space) return shortened(v, space);
  const mark = v.cursor?.line ?? v.highlight ?? v.body.length;
  if (space === 1 && mark < v.body.length) return shortened(v, space);
  const cut = shortened(v, Math.max(space - 1, 0));
  return { ...cut, body: [...cut.body, `${v.body.length - cut.body.length} more lines do not fit: make the window taller.`] };
}

/** A screen with its notice; one that the notice line cannot hold takes the last body lines. */
export function noticeAtBottom<V extends NoticeView>(notice: string | null | undefined, width: number, room: number, draw: (room: number, notice?: string) => V): V {
  const at = placeNotice(notice, width, room);
  if (!at) return draw(room, notice?.trim());
  const drawn = fitLines(draw(Math.max(at.space, 1)), at.space);
  const pad = Array<string>(at.space - drawn.body.length).fill('');
  const v = { ...drawn, body: [...drawn.body, ...pad, ...at.tail] };
  return at.last === undefined ? v : { ...v, notice: at.last, placed: true };
}

/** A drawn screen whose own notice goes right under its body when the notice line cannot hold it. */
export function noticeUnderBody<V extends NoticeView>(width: number, room: number, draw: (room: number) => V): V {
  const v = draw(room);
  if (v.placed) return v;
  const at = placeNotice(v.notice, width, room);
  if (!at) return v.notice ? { ...v, notice: v.notice.trim() } : v;
  const drawn = v.body.length <= at.space ? v : draw(Math.max(at.space, 1));
  // The notice line cannot take a second text once it holds the count of the first.
  if (drawn.placed) return v;
  const above = fitLines(drawn, at.space);
  const pad = at.last === undefined ? 0 : at.space - above.body.length;
  return { ...above, body: [...above.body, ...Array<string>(pad).fill(''), ...at.tail], notice: at.last };
}

export function sameUrl(a: string | undefined, b: string): boolean {
  const norm = (u: string | undefined) => String(u || '').replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/\/([^@]+)@/, '//');
  return norm(a) === norm(b);
}

export function matches(equals: string | string[], value: string): boolean {
  return (Array.isArray(equals) ? equals : String(equals).split(',')).includes(value);
}

/** The settings files that the code of a bot offers. They start with no saved mode, on, and with the repo's mode when the route knows it. */
export const offeredFiles = (envs: SourceEnvs): FileSource[] => (Array.isArray(envs.configFiles) ? envs.configFiles : []).map((cf) => ({
  path: cf.inContainerPath, body: cf.rawBody || '', enabled: true, manifest: cf.manifest, format: cf.format, parsed: cf.parsed,
  defaultHash: cf.defaultHash, ...(cf.repoReadOnly !== undefined ? { repoReadOnly: cf.repoReadOnly } : {}),
}));

const LOST_TOKEN = 'The saved token was for the address and branch before. Enter it again for a private one.';

/** The module repositories of a form, each with four fields; `repo:<part>:<id>` and `addrepo` are its stops. */
export class RepoList {
  rows: RepoRow[] = [];
  private next = 0;

  /** `saved`: the manager holds this one, with a token or without. */
  add({ name = '', url = '', branch = 'main' } = {}, saved?: { token: boolean }): string {
    const row: RepoRow = { id: this.next++, name: field(name), url: field(url), branch: field(branch), token: field(), ...(saved ? { saved: { name, url, branch, ...saved } } : {}) };
    this.rows.push(row);
    return `repo:name:${row.id}`;
  }

  private rowOf(repo: { url: string; branch: string }): RepoRow | undefined {
    return this.rows.find((r) => r.saved && repoKey(r.saved) === repoKey(repo)) ?? this.rows.find((r) => keyOf(r) === repoKey(repo));
  }

  /** Takes over a collection that the manager holds. What was typed for it stays, and one that the form had before (`isKnown`) and has no more was taken off. */
  take({ name, url, branch, hasToken }: WaitingRepo, isKnown: boolean): void {
    const saved = { name, url, branch, token: !!hasToken };
    const row = this.rowOf(saved);
    if (row && this.isBehind(saved)) row.name = field(name);
    if (row) row.saved = saved;
    else if (!isKnown) this.add(saved, saved);
  }

  /** Whether the manager has another name for this collection by now, while nobody changed the name here. */
  isBehind(repo: { name: string; url: string; branch: string }): boolean {
    const row = this.rowOf(repo);
    return !!row?.saved && row.saved.name !== repo.name && row.name.text.trim() === row.saved.name;
  }

  entries(): Array<ModuleRepoEntry & { keepToken?: true }> {
    return this.rows.map((r) => ({
      name: r.name.text.trim(), url: r.url.text.trim(), branch: r.branch.text.trim() || 'main', ...(r.token.text ? { githubToken: r.token.text } : this.keeps(r) ? { keepToken: true as const } : {}),
    }));
  }

  /** Whether anything stands here that the manager does not hold. */
  isChanged(): boolean {
    return this.rows.some((r) => !r.saved || !!r.token.text || r.name.text.trim() !== r.saved.name || r.url.text.trim() !== r.saved.url || r.branch.text.trim() !== r.saved.branch);
  }

  /** Whether the token that the manager holds for this address and branch stays in use. */
  private keeps(r: RepoRow): boolean {
    return !!r.saved?.token && !r.token.text && repoKey(r.saved) === keyOf(r);
  }

  stops(): string[] {
    return [...this.rows.flatMap((r) => REPO_PARTS.map(({ part }) => `repo:${part}:${r.id}`)), 'addrepo'];
  }

  private at(focus: string): { row: RepoRow; part: (typeof REPO_PARTS)[number]['part'] } | undefined {
    const [kind, part, id] = focus.split(':');
    const row = kind === 'repo' ? this.rows.find((r) => r.id === Number(id)) : undefined;
    const known = REPO_PARTS.find((p) => p.part === part);
    return row && known ? { row, part: known.part } : undefined;
  }

  owns(focus: string): boolean {
    return focus === 'addrepo' || !!this.at(focus);
  }

  /** One key on a stop of this list: the stop after it, or null when the caller takes the key. */
  key(focus: string, input: string, key: FieldKey, forwardDelete: boolean): string | null {
    if (focus === 'addrepo') return key.return ? this.add() : focus;
    const at = this.at(focus);
    const c = key.ctrl ? input.toLowerCase() : '';
    if (at && c === 'd') {
      const place = this.stops().indexOf(`repo:name:${at.row.id}`);
      this.rows = this.rows.filter((r) => r !== at.row);
      return this.stops()[place];
    }
    if (!at || c || key.return) return null;
    const next = editField(at.row[at.part], input, key, forwardDelete);
    if (next) at.row[at.part] = next;
    return focus;
  }

  lines(inner: number, add: string): FileLine[] {
    const labelWidth = 13;
    const width = Math.max(inner - 2 - labelWidth, 12);
    return [
      ...this.rows.flatMap((r) => [
        ...REPO_PARTS.map(({ part, label }) => {
          const shown = showField(r[part], width, part === 'token');
          return { text: `  ${label.padEnd(labelWidth)}${shown.text}`, focus: `repo:${part}:${r.id}`, col: 2 + labelWidth + shown.col };
        }),
        ...(this.keeps(r) ? ['    A token is saved and stays hidden. What you type takes its place.'] : r.saved?.token && !r.token.text ? wrap(LOST_TOKEN, inner, '    ')
          : ['    The token is for a private repository; leave it empty for a public one.']).map((text) => ({ text })),
      ]),
      { text: add, focus: 'addrepo' },
    ];
  }
}

/** The part of a list of lines that is in view, with the line of the focus marked. */
function shownLines(all: Line[], focus: string, room: number): Pick<WizardView, 'body' | 'highlight' | 'cursor'> {
  const at = Math.max(all.findIndex((l) => l.focus?.split('|').includes(focus)), 0);
  const first = Math.max(0, Math.min(at - Math.floor(room / 2), all.length - room));
  const { col } = all[at];
  const line = at - first;
  return { body: all.slice(first, first + room).map((l) => l.text), ...(col !== undefined ? { cursor: { line, col } } : { highlight: line }) };
}

const keyOf = ({ url, branch }: RepoRow) => repoKey({ url: url.text, branch: branch.text.trim() || 'main' });

export type AddPart = 'files' | 'collections';

const PART_TEXT: Record<AddPart, { title: string; about: string; add: string }> = {
  files: { title: 'Settings files of the new bot', about: "Files that the bot reads, filled with what its code has. Each one is delivered into the bot's container and persists across updates.", add: '  Add a settings file' },
  collections: { title: 'Module collections of the new bot', about: "The bot's admins can install modules only from these addresses and the official one.", add: '  Add a module collection' },
};
const KEPT_COPIES = 'A data folder kept under this name may hold edited copies of these files, so they start off and the kept copies stay. Turn a file on only after moving its kept copy away: a build keeps a file it did not deliver and stops, naming it.';

const LOST_TEXT = "The saved text of this file can't be read any more, and this form can't keep it. Enter the text again, or remove the file.";

/** The settings files and the module collections of the form that adds a bot on the new screen, which opens each of them as a screen of its own. */
export class AddParts {
  readonly files: ConfigFileList;
  readonly repos = new RepoList();
  private part: AddPart = 'files';
  private focus = 'done';
  private notice: string | null = null;

  constructor(client: Client, private readonly changed: () => void, flushMs?: number) {
    this.files = new ConfigFileList(client, changed, (text) => { this.notice = text; this.changed(); }, 'add the bot', flushMs, LOST_TEXT);
  }

  open(part: AddPart): void {
    this.part = part;
    this.notice = null;
    [this.focus] = this.stops();
  }

  private stops(): string[] {
    return [...(this.part === 'files' ? [...this.files.focusables(), 'addcf'] : this.repos.stops()), 'done'];
  }

  private go(to: string): undefined {
    if (to !== this.focus) this.files.leave(this.focus);
    this.focus = to;
    this.changed();
    return undefined;
  }

  key(input: string, key: WizardKey, forwardDelete = false): WizardExit | Promise<WizardExit> {
    if (this.files.waiting) return undefined;
    if (key.escape || (this.focus === 'done' && key.return)) {
      this.files.leave(this.focus);
      return { leave: true };
    }
    const before = this.stops();
    const at = before.indexOf(this.focus);
    const step = key.upArrow || (key.tab && key.shift) ? -1 : key.tab || key.downArrow ? 1 : 0;
    if (step) return this.go(before[Math.min(Math.max(at + step, 0), before.length - 1)]);
    if (this.focus === 'done') return undefined;
    if (this.focus === 'addcf') return key.return ? this.go(this.files.add()) : undefined;
    if (this.repos.owns(this.focus)) return this.go(this.repos.key(this.focus, input, key, forwardDelete) ?? (key.return ? before[at + 1] : this.focus));
    /** The stop after one that is gone. */
    const near = () => {
      const after = this.stops();
      return after.includes(this.focus) ? this.focus : before.slice(0, at).reverse().find((f) => after.includes(f)) ?? after[0];
    };
    if (!this.files.guidedFocus(this.focus) && key.ctrl && input.toLowerCase() === 'd') {
      this.files.remove(this.focus);
      this.focus = this.stops()[0];
      return this.go(this.focus);
    }
    const out = this.files.key(this.focus, input, key, forwardDelete);
    if (out && 'edit' in out) return out.edit.then((edit) => (edit ? { edit } : undefined));
    return this.go(out && 'next' in out ? before[at + 1] : near());
  }

  view(inner: number, room: number): WizardView {
    return noticeAtBottom(this.files.waiting ?? this.notice, inner, room, (space, notice) => {
      const { title, about, add } = PART_TEXT[this.part];
      const all: Line[] = [title, ...wrap(about, inner), ...(this.part === 'files' && this.files.files.some((f) => f.reuseOff) ? wrap(KEPT_COPIES, inner) : []), ''].map((text) => ({ text }));
      if (this.part === 'files') all.push(...this.files.lines(inner, this.focus), { text: add, focus: 'addcf' });
      else all.push(...this.repos.lines(inner, add));
      all.push({ text: '' }, { text: '  Back to the form, which sends this with the bot', focus: 'done' });
      return { ...shownLines(all, this.focus, space), keys: this.files.waiting ? 'Waiting for the manager' : this.keys(), notice };
    });
  }

  private keys(): string {
    const own = this.focus === 'done' ? 'Enter Back' : this.focus === 'addcf' || this.focus === 'addrepo' ? 'Enter Add' : this.repos.owns(this.focus) ? 'Ctrl+D Take it off' : this.files.keys(this.focus);
    return [own, 'Tab Next', 'Esc Back to the form'].filter(Boolean).join('  ');
  }
}

/** The install wizard, screen by screen; the frame shows its view and passes it every key. */
export class InstallWizard {
  screen: InstallScreen = 'sources';
  notice: string | null = null;
  sources: Source[] | null = null;
  sourcesError: string | null = null;
  pick = 0;
  busy: string | null = null;
  addUrl = field();
  addBranch = field('main');
  addFocus: 0 | 1 = 0;
  adding = false;
  source: Source | undefined;
  detectError: string | null = null;
  interactive: { reason?: string; advice?: string } | null = null;
  name = field();
  defaultName = 'My Bot';
  nameState: NameState = { kind: 'idle' };
  reuseText: string | null = null;
  envsLoaded = false;
  loadingEnvs = false;
  rows: EnvRow[] = [];
  imageNote = false;
  readonly cfg: ConfigFileList;
  /** The app takes module repositories at its first start; without the mark the form has no such section. */
  takesRepos = false;
  readonly repos = new RepoList();
  focus = 'name';
  scanning = false;
  private progress = newInstall();
  lastFailure: string | null = null;
  steps: Record<InstallStep, StepState> = { create: 'waiting', env: 'waiting', config: 'waiting', repos: 'waiting' };
  private seq = 0;
  private nextRow = 0;
  private readonly pollMs: number;
  private readonly pollTries: number;
  private readonly secret: () => string;
  confirm: { text: string; run: () => Promise<WizardExit> } | null = null;
  private installingSeq: number | null = null;
  readonly picker: VaultPicker;

  constructor(private client: Client, private changed: () => void, opts: WizardOptions = {}) {
    this.picker = new VaultPicker(client, changed, (text) => this.say(text), opts.now);
    this.cfg = new ConfigFileList(client, changed, (text) => this.say(text), 'install', opts.flushMs ?? 10_000);
    this.pollMs = opts.pollMs ?? 2500;
    this.pollTries = opts.pollTries ?? 48;
    this.secret = opts.secret ?? (() => randomBytes(32).toString('hex'));
  }

  open(): void {
    this.screen = 'sources';
    void this.readSources();
  }

  private say(text: string | null): void {
    this.notice = text;
    this.changed();
  }

  async readSources(): Promise<void> {
    try {
      this.sources = await listSources(this.client);
      this.sourcesError = null;
    } catch (err) {
      this.sourcesError = err instanceof Error ? err.message : String(err);
    }
    this.pick = Math.min(this.pick, Math.max((this.sources?.length ?? 1) - 1, 0));
    this.changed();
  }

  private picked(): Source | undefined {
    return this.sourcesError ? undefined : this.sources?.[this.pick];
  }

  // cloneAndInstallSource: a source that is not cloned is fetched (cloned) first.
  private async installFrom(source: Source): Promise<void> {
    if (isImageSource(source) || source.isCloned) {
      void this.openSource(source);
      return;
    }
    const name = sourceName(source);
    this.busy = `Cloning ${name}.`;
    this.say(null);
    const r = await fetchSource(this.client, source.id);
    this.busy = null;
    if (r.ok === true) {
      await this.readSources();
      if (this.screen === 'sources') void this.openSource(this.sources?.find((s) => s.id === source.id) ?? source);
      return;
    }
    await this.readSources();
    this.say(r.ok === false ? `Could not clone ${name}: ${r.text}` : `No answer from the manager; the clone of ${name} may still be running (${r.text}). Check its state before trying again.`);
  }

  private async fetch(source: Source): Promise<void> {
    const name = sourceName(source);
    this.busy = `Fetching ${name}.`;
    this.say(null);
    const r = await fetchSource(this.client, source.id);
    this.busy = null;
    await this.readSources();
    if (r.ok === true) this.say(r.value.copyError ? r.value.copyError : r.value.hasUpdates ? `${name}: source updated with new commits.` : `${name}: source is up to date.`);
    else if (r.ok === false) this.say(`Could not fetch ${name}: ${r.text}`);
    else this.say(`No answer from the manager; the fetch of ${name} may still be running (${r.text}). Check its state before trying again.`);
  }

  // After a lost answer it watches the source list for the URL.
  private async add(): Promise<void> {
    const url = this.addUrl.text.trim();
    const branch = this.addBranch.text.trim();
    if (!url) {
      this.say('URL is required.');
      return;
    }
    this.adding = true;
    this.say(null);
    const r = await addSource(this.client, url, branch);
    if (r.ok === true) {
      this.adding = false;
      if (this.screen === 'addsource') this.screen = 'sources';
      await this.readSources();
      this.say('Source added.');
      return;
    }
    if (r.ok === false) {
      this.adding = false;
      this.say(`Could not add the source: ${r.text}`);
      return;
    }
    this.say(`No answer from the manager (${r.text}); the source add may still be running. Watching the source list for it.`);
    for (let i = 0; i < this.pollTries; i++) {
      await this.readSources();
      if (this.sources?.some((s) => sameUrl(s.url, url))) {
        this.adding = false;
        if (this.screen === 'addsource') this.screen = 'sources';
        this.say('Source added.');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollMs));
    }
    this.adding = false;
    this.say(`can't confirm the source was added: the manager did not answer (${r.text}), and the source is not in the list. Check the list before adding it again.`);
  }

  async openSource(source: Source): Promise<void> {
    const seq = ++this.seq;
    this.source = source;
    this.screen = 'details';
    this.detectError = null;
    this.interactive = null;
    this.progress = newInstall();
    this.lastFailure = null;
    this.envsLoaded = false;
    this.reuseText = null;
    this.nameState = { kind: 'idle' };
    this.defaultName = defaultBotName(source);
    this.say(null);
    const r = await readSourceEnvs(this.client, source.id);
    if (seq !== this.seq) return;
    let envs: SourceEnvs = {};
    if (r.ok === null) this.detectError = `the source could not be reached (${r.text})`;
    else if (r.ok === false) this.detectError = r.text;
    else if (r.value.success !== true) this.detectError = r.value.error || 'the source could not be read';
    else envs = r.value;
    this.buildForm(envs);
    this.screen = this.detectError ? 'detecterror' : 'form';
    this.changed();
    if (!this.detectError) void this.checkName();
  }

  private buildForm(envs: SourceEnvs): void {
    const hints = Array.isArray(envs.vars) ? envs.vars : [];
    this.interactive = envs.interactiveSetup || null;
    this.name = field(this.defaultName);
    this.rows = [];
    this.imageNote = false;
    if (hints.length > 0) for (const h of hints) this.rows.push(this.hintRow(h));
    else if (isImageSource(this.source)) this.imageNote = true;
    else this.rows.push({ ...this.plainRow('DISCORD_TOKEN', '', { key: 'DISCORD_TOKEN', label: 'Discord Bot Token', required: true }, true, true), guess: true });
    for (const row of this.rows) {
      if (row.hint?.generate && !row.value.text.trim()) row.value = field(this.secret());
    }
    this.cfg.set(offeredFiles(envs));
    this.takesRepos = envs.moduleRepos === true;
    this.repos.rows = [];
    this.focus = 'name';
  }

  private hintRow(h: EnvHint): EnvRow {
    const current = h.defaultValue || '';
    let value = h.sensitive ? '' : current;
    if (h.options && h.options.length) {
      const norm = value.trim().toLowerCase();
      const hit = h.options.find((o) => String(o.value) === value) || h.options.find((o) => String(o.value).trim().toLowerCase() === norm);
      value = hit ? String(hit.value) : value !== '' ? value : String(h.options[0].value);
    }
    const vault = !(h.options && h.options.length) && !h.list && !h.autoWired && !h.inactive;
    return { id: this.nextRow++, hint: h, key: field(h.key), originalKey: h.key, value: field(value), sensitive: !!h.sensitive, mask: !!h.sensitive, vault };
  }

  private plainRow(key: string, value: string, hint: EnvHint | null = null, mask = false, vault = false): EnvRow {
    return { id: this.nextRow++, hint, key: field(key), originalKey: key, value: field(value), sensitive: false, mask, vault };
  }

  // A row built from a hint looks up the vault by the hint's key, not the key as typed.
  private pickInto(row: EnvRow): void {
    const key = row.hint?.key ?? row.key.text.trim();
    void this.picker.open(key, (value) => {
      if (!this.rows.includes(row)) return;
      row.value = field(value);
      row.mask = true;
      this.changed();
    });
  }

  private rowValue(key: string): string {
    const row = this.rows.find((r) => r.key.text.trim() === key);
    return row ? row.value.text.trim() : '';
  }

  private shown(row: EnvRow): boolean {
    const when = row.hint?.showWhen;
    return !when || matches(when.equals, this.rowValue(when.key));
  }

  private editable(row: EnvRow): boolean {
    return !row.hint?.autoWired && !row.hint?.inactive;
  }

  private focusables(): string[] {
    const out = ['name'];
    for (const row of this.rows) {
      if (!this.editable(row) || !this.shown(row)) continue;
      const name = `k${row.id}`;
      if (!row.originalKey || this.focus === name) out.push(name);
      out.push(`v${row.id}`);
    }
    out.push(...this.cfg.focusables(), 'addcf');
    if (this.takesRepos) out.push(...this.repos.stops());
    out.push('install');
    return out;
  }

  private moveFocus(step: number): void {
    const list = this.focusables();
    const at = Math.max(list.indexOf(this.focus), 0);
    const next = list[Math.min(Math.max(at + step, 0), list.length - 1)];
    const leaving = this.focus === 'name' && next !== 'name';
    if (next !== this.focus) this.leaveGuided();
    this.focus = next;
    if (leaving) void this.checkName();
    this.changed();
  }

  private leaveGuided(): void {
    this.cfg.leave(this.focus);
  }

  private focusedRow(): EnvRow | undefined {
    const m = /^[kv](\d+)$/.exec(this.focus);
    return m ? this.rows.find((r) => r.id === Number(m[1])) : undefined;
  }

  // onNameInput: the live check, run when the cursor leaves the name field.
  async checkName(): Promise<void> {
    if (this.progress.botId) return;
    const name = this.name.text.trim();
    if ((this.nameState.kind === 'checking' || this.nameState.kind === 'answer') && this.nameState.name === name) return;
    this.envsLoaded = false;
    if (!name) {
      this.nameState = { kind: 'idle' };
      this.reuseText = null;
      this.changed();
      return;
    }
    this.nameState = { kind: 'checking', name };
    this.changed();
    const r = await validateName(this.client, name, this.source?.id);
    if (this.name.text.trim() !== name || this.nameState.kind !== 'checking' || this.nameState.name !== name) return;
    if (r.ok === null) this.nameState = { kind: 'failed', name, text: `can't check the name: the manager did not answer (${r.text}).` };
    else if (r.ok === false) this.nameState = { kind: 'failed', name, text: `can't check the name: ${r.text}` };
    else if (r.value.valid !== true && !Array.isArray(r.value.errors)) this.nameState = { kind: 'failed', name, text: `can't check the name: ${r.value.error || 'the answer held no verdict'}` };
    else this.nameState = { kind: 'answer', name, answer: r.value };
    const answer = this.nameState.kind === 'answer' ? this.nameState.answer : null;
    if (answer && answer.valid === true) {
      this.reuseText = answer.reuseAvailable || answer.envsAvailable === true || answer.envsAvailable === 'unknown' ? reuseDetail(answer) : null;
      this.cfg.setReuse(!!answer.reuseAvailable);
    } else {
      this.reuseText = null;
      if (answer) this.cfg.setReuse(false);
    }
    this.changed();
  }

  private reuseOn(): boolean {
    return this.nameState.kind === 'answer' && this.nameState.answer.valid === true && !!this.nameState.answer.reuseAvailable;
  }

  private envsOffered(): boolean {
    return this.nameState.kind === 'answer' && this.nameState.answer.valid === true && this.nameState.answer.envsAvailable === true && !this.envsLoaded;
  }

  private async loadEnvs(): Promise<void> {
    const name = this.name.text.trim();
    if (!name || this.loadingEnvs) return;
    const seq = this.seq;
    this.loadingEnvs = true;
    this.reuseText = 'Loading the envs of the earlier install.';
    this.changed();
    const r = await recoverEnvs(this.client, name, this.source?.id);
    this.loadingEnvs = false;
    if (seq !== this.seq) return;
    if (r.ok !== true) {
      this.reuseText = r.ok === null ? `can't confirm the earlier envs: the manager did not answer (${r.text}).` : `Failed to load previous envs: ${r.text}`;
      this.changed();
      return;
    }
    const res = r.value;
    if (res.success !== true) {
      this.reuseText = res.error || 'Failed to load previous envs';
      this.changed();
      return;
    }
    const envs = Array.isArray(res.envs) ? res.envs : [];
    if (envs.length === 0) {
      this.reuseText = res.vaultBroken
        ? 'vault.json cannot be read, so envs kept from a removed bot could not be checked. Repair vault.json and try again.'
        : 'No recoverable envs found for this name.';
      if (!res.vaultBroken) this.envsLoaded = true;
      this.changed();
      return;
    }
    const applied = { vault: 0, compose: 0 };
    const count = (key: string) => {
      const env = envs.find((e) => e.key === key);
      if (env && (env.source === 'vault' || env.source === 'compose')) applied[env.source]++;
    };
    const seen = new Set<string>();
    const autoKept: string[] = [];
    for (const row of this.rows) {
      if (row.hint?.inactive) continue;
      const key = row.key.text.trim();
      const env = envs.find((e) => e.key === key);
      if (!key || !env) continue;
      seen.add(key);
      if (row.hint?.autoWired) {
        autoKept.push(key);
        continue;
      }
      row.value = field(env.value);
      if (env.sensitive) row.mask = true;
      count(key);
    }
    for (const env of envs) {
      if (seen.has(env.key)) continue;
      this.rows.push(this.plainRow(env.key, env.value, null, !!env.sensitive));
      count(env.key);
    }
    const parts = [...(applied.vault ? [`${applied.vault} from vault`] : []), ...(applied.compose ? [`${applied.compose} from compose`] : [])];
    this.reuseText = `Loaded ${applied.vault + applied.compose} env(s) into the form${parts.length ? ` (${parts.join(', ')})` : ''}. Review before saving.`
      + (autoKept.length ? ` Not loaded, set automatically by the manager: ${autoKept.join(', ')}.` : '')
      + (res.vaultBroken ? ' vault.json cannot be read, so envs kept from a removed bot were not checked.' : '');
    this.envsLoaded = true;
    this.changed();
  }

  // scanInstallEnvs and inspectInstallImage: new keys from the route join the form as plain rows.
  private async scan(): Promise<void> {
    if (!this.source || this.scanning) return;
    const image = isImageSource(this.source);
    const failText = image ? 'Image inspect failed' : 'Scan failed';
    const seq = this.seq;
    this.scanning = true;
    this.say(image ? 'Inspecting the image; a missing image is pulled first.' : 'Scanning the source code for variables.');
    const r = await readSourceEnvs(this.client, this.source.id, image ? 'inspect' : 'scan');
    this.scanning = false;
    if (seq !== this.seq) return;
    if (r.ok !== true) {
      this.say(r.ok === null ? `${failText}: the manager did not answer (${r.text}).` : `${failText}: ${r.text}`);
      return;
    }
    const res = r.value;
    if (res.success !== true || !Array.isArray(res.vars)) {
      this.say(res.error ? `${failText}: ${res.error}` : failText);
      return;
    }
    const existing = new Set(this.rows.map((row) => row.key.text.trim()).filter(Boolean));
    let added = 0;
    for (const v of res.vars) {
      if (v.autoWired || existing.has(v.key)) continue;
      this.rows.push(this.plainRow(v.key, v.defaultValue || '', null, !!v.sensitive));
      existing.add(v.key);
      added++;
    }
    if (added > 0) this.imageNote = false;
    if (image) {
      if (res.pullError) return this.say(`Image pull failed: ${res.pullError}`);
      if (!res.imageReady) return this.say('The image is not present locally, so its variables could not be read.');
      if (res.inspectError) return this.say(`Image inspect failed: ${res.inspectError}`);
      return this.say(added > 0 ? `Found ${added} variable(s) from the image.` : 'No new variables found in the image.');
    }
    const found = added > 0 ? `Found ${added} additional variable(s)` : 'No new variables found';
    const sc = res.sourceScan;
    this.say(sc && sc.scanned < sc.total
      ? `${found}. Scanned ${sc.scanned} of ${sc.total} source files; variables used only in the rest were not checked.`
      : `${found}.`);
  }

  // The form's checks, then its calls in order. One install per opened form; Esc during its wait closes the form.
  private async install(): Promise<WizardExit> {
    if (this.installingHere()) return undefined;
    const seq = this.seq;
    this.installingSeq = seq;
    try {
      return await this.checkAndSend(seq);
    } finally {
      if (this.installingSeq === seq) this.installingSeq = null;
    }
  }

  private installingHere(): boolean {
    return this.installingSeq !== null && this.installingSeq === this.seq;
  }

  private async checkAndSend(seq: number): Promise<WizardExit> {
    const name = this.name.text.trim();
    if (!name) {
      this.say('Name is required.');
      return undefined;
    }
    const nameless = this.rows.find((r) => this.editable(r) && !r.key.text.trim() && r.value.text.trim() !== '');
    if (nameless) {
      this.focus = `k${nameless.id}`;
      this.say('A value has no name: type its name first, or remove the row. Nothing was sent to the manager.');
      return undefined;
    }
    const vars: Record<string, string> = {};
    const badNumbers: string[] = [];
    const outOfBounds: string[] = [];
    for (const row of this.rows) {
      if (!this.editable(row)) continue;
      const key = row.key.text.trim();
      if (!key) continue;
      const h = row.hint;
      const raw = row.value.text.trim();
      if (h?.inputType === 'number') {
        if (raw !== '' && !Number.isFinite(Number(raw))) {
          badNumbers.push(key);
          continue;
        }
        const bounded = (h.min !== undefined && h.min !== null) || (h.max !== undefined && h.max !== null);
        if (bounded && this.shown(row) && raw !== '') {
          const n = Number(raw);
          const bad = (h.step === 1 && !/^[0-9]+$/.test(raw)) || (h.min != null && n < h.min) || (h.max != null && n > h.max);
          if (bad) {
            outOfBounds.push(`${h.label || h.displayLabel || key} takes a whole number from ${h.min}${h.max != null ? ` to ${h.max}` : ''}.`);
            continue;
          }
        }
      }
      if (row.sensitive && raw === '') continue;
      vars[key] = raw;
    }
    if (badNumbers.length) {
      this.say(`Not a number: ${badNumbers.join(', ')}. Fix the value, then create. Nothing was created.`);
      return undefined;
    }
    if (outOfBounds.length) {
      this.say(`${outOfBounds.join(' ')} Nothing was created.`);
      return undefined;
    }
    const badRepo = moduleReposRefusal(this.repos.entries());
    if (badRepo) {
      this.say(`${badRepo} Nothing was created.`);
      return undefined;
    }
    // guidedReadyToSave: every form change must be in its file, and a value the save would clear is confirmed first.
    const blocks = this.cfg.blocks();
    if (!(await this.cfg.settle())) {
      if (seq === this.seq || this.screen === 'sources') this.say('A form change could not be written into its file (see the warning on the file). Nothing was saved.');
      return undefined;
    }
    if (seq !== this.seq) {
      // Another form may be open by now; the text belongs only on the Sources screen the Esc went to.
      if (this.screen === 'sources') this.say('The install form was closed before installing. Nothing was created.');
      return undefined;
    }
    const erasing = blocks.flatMap((b) => b.erasures());
    if (erasing.length) {
      this.confirm = {
        text: `Saving clears the value stored in the file for: ${erasing.map((e) => `${e.label} (now read from ${e.envVar})`).join(', ')}. Continue?`,
        run: () => this.send(name, vars),
      };
      this.say(null);
      return undefined;
    }
    return this.send(name, vars);
  }

  private async send(name: string, vars: Record<string, string>): Promise<WizardExit> {
    const configFiles: ConfigFileBody[] = this.cfg.collect();
    const source = this.source!;
    this.screen = 'installing';
    this.steps = { create: 'waiting', env: 'waiting', config: 'waiting', repos: 'waiting' };
    this.say(null);
    const result = await installBot(this.client, { sourceId: source.id, name, vars, configFiles, ...(this.takesRepos ? { repos: this.repos.entries() } : {}) }, this.progress, (step, state) => {
      this.steps[step] = state;
      this.changed();
    });
    if (result.ok === true) return { leave: true, notice: result.text, installed: true };
    this.lastFailure = result.text;
    this.screen = 'form';
    this.say(result.botId ? `${result.text} Move to Install and press Enter to retry.` : result.text);
    return undefined;
  }

  /** One key from the frame; `forwardDelete` is true when the raw input was the Delete key. */
  key(input: string, key: WizardKey, forwardDelete = false): WizardExit | Promise<WizardExit> {
    const k = input.toLowerCase();
    switch (this.screen) {
      case 'sources': {
        if (key.escape) return { leave: true };
        if (k === 'q' && !key.ctrl) return { quit: true };
        if (this.busy) return undefined;
        const list = this.sourcesError ? [] : this.sources ?? [];
        if (k === 'a') {
          this.screen = 'addsource';
          this.addUrl = field();
          this.addBranch = field('main');
          this.addFocus = 0;
          this.say(null);
          return undefined;
        }
        if (k === 'r') {
          void this.readSources();
          return undefined;
        }
        if (list.length === 0) return undefined;
        if (key.upArrow) this.pick = (this.pick + list.length - 1) % list.length;
        else if (key.downArrow) this.pick = (this.pick + 1) % list.length;
        else if (key.return) void this.installFrom(list[this.pick]);
        else if (k === 'f' && !isImageSource(list[this.pick])) void this.fetch(list[this.pick]);
        this.changed();
        return undefined;
      }
      case 'addsource': {
        if (key.escape) {
          this.screen = 'sources';
          this.say(this.adding ? this.notice : null);
          return undefined;
        }
        if (this.adding) return undefined;
        if (key.tab || key.upArrow || key.downArrow) this.addFocus = this.addFocus === 0 ? 1 : 0;
        else if (key.return) void this.add();
        else {
          const f = this.addFocus === 0 ? this.addUrl : this.addBranch;
          const next = editField(f, input, key, forwardDelete);
          if (next && this.addFocus === 0) this.addUrl = next;
          else if (next) this.addBranch = next;
        }
        this.changed();
        return undefined;
      }
      case 'details':
        if (key.escape) {
          this.seq++;
          this.screen = 'sources';
          this.say(null);
        }
        return undefined;
      case 'detecterror':
        if (key.escape) {
          this.screen = 'sources';
          this.say(null);
        } else if (k === 'r' && this.source) void this.openSource(this.source);
        else if (k === 'c') {
          this.detectError = null;
          this.screen = 'form';
          this.say(null);
          void this.checkName();
        }
        return undefined;
      case 'installing':
        return undefined;
      case 'form':
        return this.formKey(input, key, forwardDelete);
    }
  }

  private formKey(input: string, key: WizardKey, forwardDelete: boolean): WizardExit | Promise<WizardExit> {
    if (this.cfg.waiting) return undefined;
    if (this.picker.active) {
      this.picker.key(key);
      return undefined;
    }
    if (this.confirm) {
      const run = this.confirm.run;
      this.confirm = null;
      if (input.toLowerCase() === 'y' && !key.ctrl) return run();
      this.say('Cancelled: nothing was created.');
      return undefined;
    }
    if (this.installingHere() && !key.escape) return undefined;
    if (key.escape) {
      this.seq++;
      this.screen = 'sources';
      const left = this.progress.botId && this.lastFailure ? this.lastFailure : null;
      this.say(left);
      return undefined;
    }
    if (key.tab) {
      this.moveFocus(key.shift ? -1 : 1);
      return undefined;
    }
    if (key.upArrow || key.downArrow) {
      this.moveFocus(key.upArrow ? -1 : 1);
      return undefined;
    }
    const c = key.ctrl ? input.toLowerCase() : '';
    if (this.cfg.guidedFocus(this.focus)) {
      const before = this.focusables();
      const out = this.cfg.key(this.focus, input, key, forwardDelete);
      if (out && 'done' in out) {
        const after = this.focusables();
        if (!after.includes(this.focus)) {
          const at = before.indexOf(this.focus);
          const prev = before[at - 1];
          this.focus = prev && after.includes(prev) ? prev : after[Math.min(Math.max(at, 0), after.length - 1)];
          this.changed();
        }
        return undefined;
      }
      if (key.return) this.moveFocus(1);
      else if (c === 'f') void this.scan();
      return undefined;
    }
    if (this.focus === 'addcf') {
      if (key.return) {
        this.focus = this.cfg.add();
        this.changed();
      }
      return undefined;
    }
    const inRepos = this.repos.owns(this.focus) ? this.repos.key(this.focus, input, key, forwardDelete) : null;
    if (inRepos !== null) {
      this.focus = inRepos;
      this.changed();
      return undefined;
    }
    if (this.cfg.owns(this.focus) && c === 'd') {
      const list = this.focusables();
      const at = list.indexOf(this.focus);
      this.cfg.remove(this.focus);
      const after = this.focusables();
      const prev = list.slice(0, Math.max(at, 0)).reverse().find((f) => after.includes(f) && !/^[pwbg]/.test(f));
      this.focus = prev ?? after[0];
      this.changed();
      return undefined;
    }
    if (this.cfg.owns(this.focus) && !c) {
      const out = this.cfg.key(this.focus, input, key, forwardDelete);
      if (out && 'next' in out) this.moveFocus(1);
      else if (out && 'edit' in out) return out.edit.then((edit) => (edit ? { edit } : undefined));
      return undefined;
    }
    const row = this.focusedRow();
    if (c === 'n') {
      const added = this.plainRow('', '');
      this.rows.push(added);
      this.imageNote = false;
      this.focus = `k${added.id}`;
      this.changed();
      return undefined;
    }
    if (c === 'f') {
      void this.scan();
      return undefined;
    }
    if (c === 'd') {
      if (row) {
        const list = this.focusables();
        // From a value the cursor goes to the next row; an added row has one more stop, its name, before the value.
        const at = list.indexOf(this.focus) - (row.originalKey ? 0 : 1);
        this.rows = this.rows.filter((r) => r !== row);
        const after = this.focusables();
        this.focus = after[Math.min(Math.max(at, 0), after.length - 1)];
      }
      this.changed();
      return undefined;
    }
    if (c === 'p' && row?.vault && this.focus.startsWith('v')) {
      this.pickInto(row);
      return undefined;
    }
    if (c === 'r' && row?.guess) {
      this.focus = `k${row.id}`;
      this.changed();
      return undefined;
    }
    if (c === 'g' && row?.hint?.generate) {
      row.value = field(this.secret());
      this.changed();
      return undefined;
    }
    if (this.focus === 'name' && c === 'r' && !this.progress.botId) {
      this.name = field(this.defaultName);
      void this.checkName();
      this.changed();
      return undefined;
    }
    if (this.focus === 'name' && c === 'l' && this.envsOffered()) {
      void this.loadEnvs();
      return undefined;
    }
    if (this.focus === 'install') {
      if (key.return) return this.install();
      return undefined;
    }
    if (key.return) {
      this.moveFocus(1);
      return undefined;
    }
    if (this.focus === 'name') {
      const next = editField(this.name, input, key, forwardDelete);
      if (next && (!this.progress.botId || next.text === this.name.text)) this.name = next;
      this.changed();
      return undefined;
    }
    if (!row) return undefined;
    const options = row.hint?.options;
    if (this.focus.startsWith('v') && options && options.length) {
      if (key.leftArrow || key.rightArrow) {
        const at = options.findIndex((o) => String(o.value) === row.value.text);
        const next = at < 0 ? 0 : (at + (key.rightArrow ? 1 : options.length - 1)) % options.length;
        row.value = field(String(options[next].value));
        this.changed();
      }
      return undefined;
    }
    const target = this.focus.startsWith('k') ? row.key : row.value;
    const next = editField(target, input, key, forwardDelete);
    if (next && this.focus.startsWith('k')) row.key = next;
    else if (next) row.value = next;
    this.changed();
    return undefined;
  }

  /** The screen; a notice longer than the notice line is wrapped onto the last body lines instead of being cut. */
  view(inner: number, room: number): WizardView {
    return noticeAtBottom(this.notice, inner, room, (space, notice) => this.screenView(inner, space, notice));
  }

  private screenView(inner: number, room: number, notice: string | undefined): WizardView {
    switch (this.screen) {
      case 'sources':
        return this.sourcesView(inner, room, notice);
      case 'addsource': {
        const w = Math.max(inner - 13, 12);
        const url = showField(this.addUrl, w);
        const branch = showField(this.addBranch, w);
        const body = ['Add a source', '', `URL          ${url.text}`, `Branch       ${branch.text}`];
        if (this.adding) body.push('', 'Adding the source; the manager clones it before it answers.');
        return {
          body,
          ...(this.adding ? {} : { cursor: { line: this.addFocus === 0 ? 2 : 3, col: 13 + (this.addFocus === 0 ? url.col : branch.col) } }),
          keys: this.adding ? 'Esc Back' : 'Enter Add  Tab Next field  Esc Back',
          notice,
        };
      }
      case 'details':
        return { body: [`Reading the details of ${this.source ? sourceName(this.source) : 'the source'}.`], keys: 'Esc Back', notice };
      case 'detecterror':
        return {
          body: [
            `Install from Source: ${this.source ? sourceName(this.source) : ''}`,
            '',
            ...wrap(`Could not read this source's variables and config files: ${this.detectError}. Nothing below was detected.`, inner),
          ],
          keys: 'R Retry  C Continue manually  Esc Back',
          notice,
        };
      case 'installing':
        return {
          body: [
            `Installing ${this.progress.name || this.name.text.trim()} from ${this.source ? sourceName(this.source) : ''}`,
            '',
            ...(['create', 'env', 'config', ...(this.takesRepos ? ['repos'] : [])] as InstallStep[]).map((s) => `${STEP_TEXT[s].padEnd(34)}${this.stepText(s)}`),
          ],
          keys: 'Waiting for the manager',
          notice,
        };
      case 'form':
        if (this.picker.active) return { ...this.picker.view(inner, room), notice };
        if (this.cfg.waiting) return { ...this.formView(inner, room, undefined), keys: 'Waiting for the manager', notice: this.cfg.waiting };
        return this.formView(inner, room, notice);
    }
  }

  private stepText(step: InstallStep): string {
    const st = this.steps[step];
    if (st === 'running') return 'running';
    if (st === 'done') return 'done';
    if (st === 'skipped') return step === 'create' ? 'created before' : 'nothing to save';
    return '';
  }

  private sourcesView(inner: number, room: number, notice: string | undefined): WizardView {
    const keys = 'Enter Install  A Add  F Fetch  R Reread  Esc Back  Q Quit';
    if (this.sourcesError) return { body: [`can't read the sources: ${this.sourcesError}`], keys: 'A Add  R Reread  Esc Back  Q Quit', notice };
    if (!this.sources) return { body: ['Reading the sources.'], keys: 'Esc Back  Q Quit', notice };
    if (this.sources.length === 0) return { body: ['No sources yet. Press A to add a git repository.'], keys: 'A Add  R Reread  Esc Back  Q Quit', notice };
    const rows = this.sources.map((s, i) => {
      const what = isImageSource(s)
        ? `image ${s.imageRef ?? ''}`
        : `${s.branch ?? ''}${s.isCloned ? '' : s.cloneError ? `, clone failed: ${s.cloneError}` : ', not cloned'}`;
      return `${i === this.pick ? '>' : ' '} ${sourceName(s).padEnd(28)} ${what}`.slice(0, inner);
    });
    const below = this.busy ? ['', this.busy] : [];
    const space = Math.max(room - 2 - below.length, 1);
    const first = Math.max(0, Math.min(this.pick - space + 1, rows.length - space));
    const shown = rows.slice(first, first + space);
    return {
      body: ['Sources', '', ...shown, ...below],
      highlight: this.pick - first + 2,
      keys: this.busy ? 'Esc Back  Q Quit' : keys,
      notice,
    };
  }

  private nameLines(inner: number): string[] {
    const name = this.name.text.trim();
    const pad = ' '.repeat(13);
    if (!name) return [];
    const st = this.nameState;
    if (st.kind === 'answer' && st.name === name) {
      const a = st.answer;
      if (a.valid !== true) return wrap((a.errors ?? []).join(', '), inner, pad);
      const why = Array.isArray(a.conflicts) && a.conflicts.length ? `: ${a.conflicts.join('; ')}` : '';
      const note = a.adjusted ? ` (saved as "${a.displayName}"${why})` : '';
      return [
        ...wrap(`Compose name: ${a.sanitizedName}${note}`, inner, pad),
        ...(this.reuseText ? wrap(this.reuseText, inner, pad) : []),
        ...(this.envsOffered() ? [`${pad}Ctrl+L loads them.`] : []),
        ...(a.reuseAvailable ? this.earlierDefaultLines(inner, pad) : []),
      ];
    }
    const lines = [`${pad}Compose name: ${namePreview(name)}`];
    if (st.kind === 'checking' && st.name === name) lines.push(`${pad}Checking the name.`);
    if (st.kind === 'failed' && st.name === name) lines.push(...wrap(st.text, inner, pad));
    return lines;
  }

  /** A kept folder may come from a bot that ran on the value the app takes when the key is not stored. */
  private earlierDefaultLines(inner: number, pad: string): string[] {
    return this.rows.flatMap((row) => {
      const h = row.hint;
      if (!h?.unsetValue || row.value.text === h.unsetValue) return [];
      return wrap(`If the earlier bot ran on ${h.unsetValue}, choose ${h.unsetValue} under ${h.label || h.displayLabel || h.key}, or this bot will not use that data.`, inner, pad);
    });
  }

  private rowLines(row: EnvRow, inner: number): Line[] {
    const h = row.hint;
    const lines: Line[] = [];
    const label = h ? h.label || h.displayLabel || '' : '';
    const required = !!h?.required || (!!h?.requiredWhen && matches(h.requiredWhen.equals, this.rowValue(h.requiredWhen.key)));
    if (label) lines.push({ text: `  ${label}${required ? ' (required)' : ''}` });
    const keyText = row.key.text;
    if (h?.autoWired) {
      lines.push({ text: `  ${keyText.padEnd(KEY_WIDTH)} Auto-configured` });
      return lines;
    }
    if (h?.inactive) {
      lines.push({ text: `  ${keyText.padEnd(KEY_WIDTH)} not used` }, ...wrap(h.inactive, inner, '    ').map((text) => ({ text })));
      return lines;
    }
    const keyField = showField(row.key, KEY_WIDTH);
    const valueWidth = Math.max(inner - KEY_WIDTH - 3, 12);
    const options = h?.options;
    let valueText: string;
    let valueCol: number | undefined;
    if (options && options.length) {
      const hit = options.find((o) => String(o.value) === row.value.text);
      valueText = `< ${hit ? hit.label || hit.value : `${row.value.text} (current)`} >`;
    } else {
      const v = showField(row.value, valueWidth, row.mask || !keyText.trim());
      valueText = v.text;
      valueCol = v.col;
    }
    const text = `  ${keyField.text} ${valueText}`;
    const kf = `k${row.id}`;
    const vf = `v${row.id}`;
    if (this.focus === kf) lines.push({ text, focus: kf, col: 2 + keyField.col });
    else if (this.focus === vf) lines.push({ text, focus: vf, col: valueCol === undefined ? undefined : 3 + KEY_WIDTH + valueCol });
    else lines.push({ text, focus: `${kf}|${vf}` });
    if (h?.description) lines.push(...wrap(h.description, inner, '    ').map((t) => ({ text: t })));
    if (h?.generate) lines.push({ text: '    Ctrl+G generates a new random secret.' });
    return lines;
  }

  private repoLines(inner: number): Line[] {
    const text = "The bot's devs can install modules only from these repositories and the official one. You can change the list later: open the bot, K, Module repositories.";
    return [
      { text: '' },
      { text: 'Module repositories' },
      ...wrap(text, inner, '  ').map((t) => ({ text: t })),
      ...this.repos.lines(inner, '  Add a module repository'),
    ];
  }

  private formView(inner: number, room: number, notice: string | undefined): WizardView {
    if (this.confirm) return { body: wrap(this.confirm.text, inner), keys: 'Y Continue  any other key Cancel', notice };
    const all: Line[] = [];
    const push = (text: string, extra: Partial<Line> = {}) => all.push({ text, ...extra });
    push(`Install from Source: ${this.source ? sourceName(this.source) : ''}`);
    if (this.interactive) for (const t of wrap(`Heads up: ${this.interactive.reason ?? ''} ${this.interactive.advice ?? ''}`.trim(), inner)) push(t);
    push('');
    const nameField = showField(this.name, Math.max(inner - 13, 12));
    push(`Name         ${nameField.text}`, { focus: 'name', col: 13 + nameField.col });
    for (const t of this.nameLines(inner)) push(t);
    if (this.progress.botId) for (const t of wrap(`The bot was created as ${this.progress.name}. Its name can't be changed in this form.`, inner, ' '.repeat(13))) push(t);
    push('');
    push('Environment variables');
    if (this.imageNote) for (const t of wrap('Prebuilt image: add the environment variables it needs (see its docs), or press Ctrl+F to inspect the image for them.', inner, '  ')) push(t);
    let group: string | undefined;
    for (const row of this.rows) {
      if (!this.shown(row)) continue;
      const g = row.hint?.group;
      if (g && g !== group) {
        push(`  ${g}`);
        const help = this.rows.find((r) => r.hint?.group === g && r.hint.groupHelp)?.hint?.groupHelp;
        if (help) for (const t of wrap(help, inner, '  ')) push(t);
      }
      group = g;
      all.push(...this.rowLines(row, inner));
    }
    if (this.rows.length === 0 && !this.imageNote) push('  No variables. Ctrl+N adds one.');
    push('');
    push('Config files');
    for (const t of wrap('Config files this bot reads, prefilled from its template. Tweak them here before installing; each is delivered into the container and persists across updates.', inner, '  ')) push(t);
    if (this.reuseOn() && this.cfg.files.length) {
      for (const t of wrap('A data folder kept under this name may hold edited copies of these files, so they start off and the kept copies stay. Turn a file on only after moving its kept copy away: a build keeps a file it did not deliver and stops, naming it.', inner, '  ')) push(t);
    }
    if (this.cfg.files.length === 0) push('  None.');
    all.push(...this.cfg.lines(inner, this.focus));
    push('  Add config file', { focus: 'addcf' });
    if (this.takesRepos) all.push(...this.repoLines(inner));
    push('');
    push('  Install', { focus: 'install' });

    return { ...shownLines(all, this.focus, room), keys: this.formKeys(), notice };
  }

  private formKeys(): string {
    const row = this.focusedRow();
    const scan = isImageSource(this.source) ? 'Ctrl+F Inspect' : 'Ctrl+F Scan';
    if (this.focus === 'name') return ['Tab Next', ...(this.progress.botId ? [] : ['Ctrl+R Default name']), ...(this.envsOffered() ? ['Ctrl+L Load envs'] : []), 'Esc Back'].join('  ');
    if (this.focus === 'install') return 'Enter Install  Up Previous  Esc Back';
    if (this.focus === 'addcf') return 'Enter Add config file  Tab Next  Esc Back';
    if (this.focus === 'addrepo') return 'Enter Add a module repository  Tab Next  Esc Back';
    if (this.repos.owns(this.focus)) return 'Ctrl+D Remove repository  Tab Next  Esc Back';
    if (this.cfg.owns(this.focus)) return [this.cfg.keys(this.focus), 'Tab Next', 'Esc Back'].filter(Boolean).join('  ');
    const choose = this.focus.startsWith('v') && row?.hint?.options?.length ? ['Left/Right Choose'] : [];
    // Ctrl+G is named on the line under a generate row, so the bar keeps to 75 columns with the vault key; the generic token row's bar, with Ctrl+R, takes a second line.
    const vault = this.focus.startsWith('v') && row?.vault ? ['Ctrl+P Vault'] : [];
    const rename = this.focus.startsWith('v') && row?.guess ? ['Ctrl+R Name'] : [];
    return [...choose, 'Tab Next', ...vault, ...rename, 'Ctrl+N Add', 'Ctrl+D Remove', scan, 'Esc Back'].join('  ');
  }
}

function reuseDetail(res: NameCheck): string {
  const parts: string[] = [];
  if (res.reuseAvailable) {
    parts.push(res.keptSource
      ? `A data folder kept from an earlier install of ${res.keptSource} exists under this name; this install will use it.`
      : 'A data folder from an earlier install exists under this name; this install will use it.');
  }
  if (res.envsAvailable === true) parts.push('Envs from an earlier install are available.');
  else if (res.envsAvailable === 'unknown') parts.push('vault.json cannot be read, so envs kept from a removed bot could not be checked.');
  return parts.join(' ');
}
