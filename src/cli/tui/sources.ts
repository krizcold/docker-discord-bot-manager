import {
  addSource, Bot, botName, fetchSource, isImageSource, listSources, Outcome, removeSource, setAutoUpdate, setBotSource, Source, sourceName,
  updateSource,
} from './api';
import { timeIn, When } from './dbtext';
import { Dialog, DialogKey } from './dialog';
import { editField, field, Field, FieldKey, showField } from './field';
import { sameUrl, wrap } from './install';
import type { Session } from './session';

export interface SourcesOptions {
  /** The source list reads after an add the manager did not answer, as the page's waitForSourceUrl. */
  pollMs?: number;
  pollTries?: number;
  timeZone?: string;
}

export type SourcesExit = { quit: true } | { leave: true } | undefined;

type ScreenKey = DialogKey & FieldKey & { escape?: boolean; return?: boolean };

interface ScreenView {
  body: string[];
  highlight?: number;
  cursor?: { line: number; col: number };
  keys: string;
  notice?: string;
}

/** The page's success texts (index.html:1856, :4986, :4998, :5044) and showNoAnswer (:1405). */
export const SOURCE_TEXT = {
  fetchUpdated: 'Source updated with new commits.',
  fetchCurrent: 'Source is up to date.',
  edited: 'Source updated.',
  removed: 'Source removed.',
  added: 'Source added.',
  changed: 'Source changed: rebuild needed.',
};

export function noAnswerText(op: string, instant: boolean): string {
  return instant
    ? `No answer from the manager, so the ${op} can't be confirmed. Check whether it took effect before trying again.`
    : `No answer from the manager; the ${op} may still be running. Check its state before trying again.`;
}

/** The page's check intervals (index.html:1644 to :1650); the hour picker applies from 24 h up (:1658). */
export const INTERVALS: Array<{ ms: number; label: string }> = [
  { ms: 1_800_000, label: '30 min' },
  { ms: 3_600_000, label: '1 h' },
  { ms: 21_600_000, label: '6 h' },
  { ms: 43_200_000, label: '12 h' },
  { ms: 86_400_000, label: '24 h' },
];
const DAY_MS = 86_400_000;
const DEFAULT_HOUR = 4;

export const intervalOf = (bot: Bot): number => bot.autoUpdateInterval || DAY_MS;
export const hourOf = (bot: Bot): number => bot.autoUpdateHour ?? DEFAULT_HOUR;
export const intervalLabel = (ms: number): string => INTERVALS.find((i) => i.ms === ms)?.label ?? `${Math.round(ms / 60_000)} min`;
export const hourLabel = (h: number): string => `${String(h).padStart(2, '0')}:00`;

const displayUrl = (url: string | undefined): string => (url ?? '').replace(/\/\/([^@]+)@/, '//');
const short = (hash: string | null | undefined): string => (hash ? hash.slice(0, 7) : '-');
const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Fetch and Edit are offered as the page's card offers them (index.html:4882): a git source that is cloned or failed to clone. */
export const canFetchSource = (s: Source): boolean => !isImageSource(s) && (!!s.isCloned || !!s.cloneError);
const canToggleSource = (s: Source): boolean => !isImageSource(s) && !!s.isCloned;

/** The state the page's card meta line gives (index.html:4875 to :4880), in one line. */
export function sourceState(s: Source): string {
  if (isImageSource(s)) return `image ${s.imageRef ?? ''}`;
  if (s.cloneError && !s.isCloned) return `clone failed: ${s.cloneError}; F Fetch tries again`;
  if (s.lastChecked && !s.lastCommitHash && !s.isCloned) return 'fetching';
  if (!s.isCloned) return 'not cloned; Install clones it';
  return `${s.branch ?? ''} @ ${short(s.lastCommitHash)}, auto-update ${s.autoUpdate ? 'on' : 'off'}`;
}

function fetchText(name: string, r: Outcome<{ hasUpdates?: boolean; copyError?: string }>): string {
  if (r.ok === true) return r.value.copyError ? r.value.copyError : `${name}: ${r.value.hasUpdates ? SOURCE_TEXT.fetchUpdated : SOURCE_TEXT.fetchCurrent}`;
  if (r.ok === false) return `Could not fetch ${name}: ${r.text}`;
  return noAnswerText(`fetch of ${name}`, false);
}

type ListStage = 'list' | 'add' | 'edit' | 'ask';

/** The page's Sources panel (index.html:4790 to :4888) and its Add and Edit forms. */
export class SourcesScreen {
  stage: ListStage = 'list';
  sources: Source[] | null = null;
  error: string | null = null;
  pick = 0;
  busy: string | null = null;
  notice: string | null = null;
  url: Field = field();
  branch: Field = field('main');
  focus: 0 | 1 = 0;
  private editId: string | null = null;
  private dialog: Dialog | null = null;
  private left = false;
  private readonly when: When;
  private readonly pollMs: number;
  private readonly pollTries: number;

  constructor(private readonly session: Session, opts: SourcesOptions = {}) {
    this.when = timeIn(opts.timeZone);
    this.pollMs = opts.pollMs ?? 2500;
    this.pollTries = opts.pollTries ?? 48;
  }

  open(): void {
    void this.read();
  }

  close(): void {
    this.left = true;
    this.dialog = null;
  }

  async read(): Promise<void> {
    try {
      this.sources = await listSources(this.session.client);
      this.error = null;
    } catch (err) {
      this.error = why(err);
    }
    this.pick = Math.min(this.pick, Math.max((this.sources?.length ?? 1) - 1, 0));
    this.session.changed();
  }

  // An outcome that lands after Esc goes to the shared notice.
  private say(text: string | null): void {
    if (this.left) this.session.notice = text;
    else this.notice = text;
    this.session.changed();
  }

  private picked(): Source | undefined {
    return this.error ? undefined : this.sources?.[this.pick];
  }

  private async run(busy: string, send: () => Promise<string>): Promise<void> {
    if (this.busy) return;
    this.busy = busy;
    this.say(null);
    let text: string;
    try {
      text = await send();
    } finally {
      this.busy = null;
    }
    await this.read();
    this.session.reread();
    this.say(text);
  }

  private fetch(s: Source): void {
    const name = sourceName(s);
    void this.run(`Fetching ${name}.`, async () => fetchText(name, await fetchSource(this.session.client, s.id)));
  }

  private toggle(s: Source): void {
    const name = sourceName(s);
    void this.run(`Changing the auto-update of ${name}.`, async () => {
      const r = await updateSource(this.session.client, s.id, { autoUpdate: !s.autoUpdate }, 'Failed to change auto-update');
      if (r.ok === true) return `Auto-update ${(r.value?.autoUpdate ?? !s.autoUpdate) ? 'on' : 'off'} for ${name}.`;
      if (r.ok === false) return `Could not change the auto-update of ${name}: ${r.text}`;
      return noAnswerText('auto-update change', true);
    });
  }

  private askRemove(s: Source): void {
    const name = sourceName(s);
    this.stage = 'ask';
    this.dialog = new Dialog(
      ['Remove a source', ''],
      (width) => wrap(`Remove the source ${name}? Its bots keep running; their screens then say their source is not in the source list.`, width),
      'Y Remove',
      () => {
        this.stage = 'list';
        this.dialog = null;
        void this.run(`Removing ${name}.`, async () => {
          const r = await removeSource(this.session.client, s.id);
          if (r.ok === true) return `${name}: ${SOURCE_TEXT.removed}`;
          if (r.ok === false) return `Could not remove ${name}: ${r.text}`;
          return noAnswerText(`removal of ${name}`, false);
        });
      },
    );
    this.say(null);
  }

  private openForm(stage: 'add' | 'edit', s?: Source): void {
    this.stage = stage;
    this.editId = s?.id ?? null;
    this.url = field(stage === 'edit' ? s?.url ?? '' : '');
    this.branch = field(stage === 'edit' ? s?.branch || 'main' : 'main');
    this.focus = 0;
    this.say(null);
  }

  private submit(): void {
    const url = this.url.text.trim();
    const branch = this.branch.text.trim() || 'main';
    if (!url) {
      this.say('URL is required.');
      return;
    }
    if (this.stage === 'add') {
      void this.add(url, branch);
      return;
    }
    const id = this.editId;
    const s = this.sources?.find((x) => x.id === id);
    if (!id) return;
    const name = s ? sourceName(s) : id;
    void this.run(`Saving ${name}.`, async () => {
      const r = await updateSource(this.session.client, id, { url, branch }, 'Failed to update source');
      if (r.ok === false) return `Could not save ${name}: ${r.text}`;
      this.stage = 'list';
      if (r.ok === null) return noAnswerText(`update of ${name}`, false);
      // A changed URL or branch wipes the clone (sourceManager.updateSource); the route clones it again after it answers.
      const recloning = !!r.value && r.value.sourceType !== 'docker-image' && !!r.value.lastChecked && !r.value.lastCommitHash;
      return `${name}: ${SOURCE_TEXT.edited}${recloning ? ' The manager clones it again in the background; R reads the list again.' : ''}`;
    });
  }

  // addSource on the page; after a lost answer it watches the list for the URL, as waitForSourceUrl does.
  private async add(url: string, branch: string): Promise<void> {
    if (this.busy) return;
    this.busy = 'Adding the source; the manager clones it before it answers.';
    this.say(null);
    const r = await addSource(this.session.client, url, branch);
    if (r.ok !== null) {
      this.busy = null;
      if (r.ok === true) this.stage = 'list';
      await this.read();
      this.session.reread();
      this.say(r.ok === true ? SOURCE_TEXT.added : `Could not add the source: ${r.text}`);
      return;
    }
    this.say(`No answer from the manager (${r.text}); the source add may still be running. Watching the source list for it.`);
    for (let i = 0; i < this.pollTries; i++) {
      await this.read();
      if (this.sources?.some((s) => sameUrl(s.url, url))) {
        this.busy = null;
        this.stage = 'list';
        this.say(SOURCE_TEXT.added);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollMs));
    }
    this.busy = null;
    this.say(`can't confirm the source was added: the manager did not answer (${r.text}), and the source is not in the list. Check the list before adding it again.`);
  }

  private leave(): SourcesExit {
    this.close();
    if (this.session.held.sources === this) this.session.held.sources = undefined;
    return { leave: true };
  }

  key(input: string, key: ScreenKey, forwardDelete = false): SourcesExit {
    const k = input.toLowerCase();
    if (this.stage === 'ask' && this.dialog) {
      const d = this.dialog;
      const out = d.key(input, key);
      if (out === null) {
        this.session.changed();
        return undefined;
      }
      if (out === 'yes') {
        d.run();
        return undefined;
      }
      this.dialog = null;
      this.stage = 'list';
      this.say('Cancelled: the source was not removed.');
      return undefined;
    }
    if (this.stage === 'add' || this.stage === 'edit') {
      if (key.escape) {
        this.stage = 'list';
        if (!this.busy) this.say(null);
        else this.session.changed();
        return undefined;
      }
      if (this.busy) return undefined;
      if (key.tab || key.upArrow || key.downArrow) this.focus = this.focus === 0 ? 1 : 0;
      else if (key.return) this.submit();
      else {
        const next = editField(this.focus === 0 ? this.url : this.branch, input, key, forwardDelete);
        if (next && this.focus === 0) this.url = next;
        else if (next) this.branch = next;
      }
      this.session.changed();
      return undefined;
    }
    if (key.escape) return this.leave();
    if (k === 'q') return { quit: true };
    if (this.busy) return undefined;
    if (k === 'a') {
      this.openForm('add');
      return undefined;
    }
    if (k === 'r') {
      void this.read();
      return undefined;
    }
    const list = this.error ? [] : this.sources ?? [];
    if (list.length === 0) return undefined;
    const s = list[this.pick];
    if (key.upArrow) this.pick = (this.pick + list.length - 1) % list.length;
    else if (key.downArrow) this.pick = (this.pick + 1) % list.length;
    else if (k === 'f' && canFetchSource(s)) this.fetch(s);
    else if (k === 'e' && canFetchSource(s)) this.openForm('edit', s);
    else if (k === 'x') this.askRemove(s);
    else if (input === ' ' && canToggleSource(s)) this.toggle(s);
    this.session.changed();
    return undefined;
  }

  private details(s: Source, width: number): string[] {
    const bots = this.session.list.bots.filter((b) => b.sourceId === s.id);
    const behind = bots.filter((b) => b.updateAvailable).length;
    const rows: Array<[string, string]> = isImageSource(s)
      ? [['Image', s.imageRef ?? '-']]
      : [
        ['URL', displayUrl(s.url) || '-'],
        ...(s.composeName ? [['Compose', s.composeName] as [string, string]] : []),
        ['Branch', s.branch || '-'],
        ['Commit', short(s.lastCommitHash)],
        ['Checked', s.lastChecked ? this.when(Date.parse(s.lastChecked)) : 'Not cloned'],
        ['Auto-update', s.isCloned ? (s.autoUpdate ? 'on' : 'off') : 'set once the source is cloned'],
        ...(s.cloneError && !s.isCloned ? [['Clone', `failed: ${s.cloneError}`] as [string, string]] : []),
      ];
    rows.push(['Bots', `${bots.length}${behind ? `, ${behind} with an update` : ''}`]);
    return rows.flatMap(([label, value]) => {
      const lines = wrap(value, Math.max(width - 13, 10));
      return lines.map((l, i) => (i === 0 ? label.padEnd(13) : ' '.repeat(13)) + l);
    });
  }

  view(width: number, room: number, frameNotice?: string): ScreenView {
    const notice = this.notice ?? frameNotice;
    if (this.stage === 'ask' && this.dialog) return { ...this.dialog.view(width, room), notice };
    if (this.stage === 'add' || this.stage === 'edit') {
      const w = Math.max(width - 13, 12);
      const url = showField(this.url, w);
      const branch = showField(this.branch, w);
      const s = this.sources?.find((x) => x.id === this.editId);
      const title = this.stage === 'add' ? 'Add a source' : `Edit the source ${s ? sourceName(s) : this.editId ?? ''}`;
      const body = [title, '', `URL          ${url.text}`, `Branch       ${branch.text}`];
      if (this.busy) body.push('', ...wrap(this.busy, width));
      return {
        body,
        ...(this.busy ? {} : { cursor: { line: this.focus === 0 ? 2 : 3, col: 13 + (this.focus === 0 ? url.col : branch.col) } }),
        keys: this.busy ? 'Esc Back' : `Enter ${this.stage === 'add' ? 'Add' : 'Save'}  Tab Next field  Esc Back`,
        notice,
      };
    }
    if (this.error) return { body: ['Sources', '', ...wrap(`can't read the sources: ${this.error}`, width)], keys: 'A Add  R Read again  Esc Back  Q Quit', notice };
    if (!this.sources) return { body: ['Sources', '', 'Reading the sources.'], keys: 'Esc Back  Q Quit', notice };
    if (this.sources.length === 0) return { body: ['Sources', '', 'No sources yet. Press A to add a git repository.'], keys: 'A Add  R Read again  Esc Back  Q Quit', notice };
    const s = this.sources[Math.min(this.pick, this.sources.length - 1)];
    const below = ['', ...this.details(s, width), ...(this.busy ? ['', ...wrap(this.busy, width)] : [])];
    const rows = this.sources.map((x, i) => `${i === this.pick ? '>' : ' '} ${sourceName(x).padEnd(24)} ${sourceState(x)}`.slice(0, width));
    const space = Math.max(room - 2 - below.length, 2);
    const first = Math.max(0, Math.min(this.pick - space + 1, rows.length - space));
    const keys = this.busy
      ? ['Esc Back', 'Q Quit']
      : [
        ...(canFetchSource(s) ? ['F Fetch', 'E Edit'] : []),
        'X Remove',
        ...(canToggleSource(s) ? [`Space Auto-update ${s.autoUpdate ? 'off' : 'on'}`] : []),
        'A Add', 'R Read again', 'Up/Down Pick', 'Esc Back', 'Q Quit',
      ];
    return {
      body: ['Sources', '', ...rows.slice(first, first + space), ...below],
      highlight: this.pick - first + 2,
      keys: keys.join('  '),
      notice,
    };
  }
}

type UpdRow = 'source' | 'fetch' | 'auto' | 'interval' | 'hour';
type UpdStage = 'rows' | 'pick' | 'ask';

interface Picker {
  row: 'source' | 'interval' | 'hour';
  options: Array<{ label: string; value: string | number; current: boolean }>;
  at: number;
}

/** The page's source select, Fetch, auto-update toggle and its two selects on a bot card (index.html:1564, :1640 to :1671, :1717). */
export class SourceUpdatesScreen {
  stage: UpdStage = 'rows';
  sources: Source[] | null = null;
  error: string | null = null;
  pick = 0;
  busy: string | null = null;
  notice: string | null = null;
  picker: Picker | null = null;
  private dialog: Dialog | null = null;
  private left = false;
  readonly name: string;

  constructor(private readonly session: Session, readonly botId: string, private readonly opened: Bot) {
    this.name = botName(opened);
  }

  private bot(): Bot {
    return this.session.bot(this.botId) ?? this.opened;
  }

  open(): void {
    void this.read();
  }

  close(): void {
    this.left = true;
    this.dialog = null;
  }

  async read(): Promise<void> {
    try {
      this.sources = await listSources(this.session.client);
      this.error = null;
    } catch (err) {
      this.error = why(err);
    }
    this.session.changed();
  }

  private say(text: string | null): void {
    if (this.left) this.session.notice = text === null ? null : `${this.name}: ${text}`;
    else this.notice = text;
    this.session.changed();
  }

  private source(): Source | undefined {
    const id = this.bot().sourceId;
    return id ? this.sources?.find((s) => s.id === id) : undefined;
  }

  rows(): UpdRow[] {
    return ['source', ...(this.source() ? ['fetch' as const] : []), 'auto', 'interval', 'hour'];
  }

  private async run(busy: string, send: () => Promise<string>): Promise<void> {
    if (this.busy) return;
    const block = this.session.sendBlock(this.botId);
    if (block) {
      this.say(block);
      return;
    }
    this.busy = busy;
    this.say(null);
    let text: string;
    try {
      text = await send();
    } finally {
      this.busy = null;
    }
    this.session.reread();
    await this.read();
    this.say(text);
  }

  private fetch(s: Source): void {
    const name = sourceName(s);
    void this.run(`Fetching ${name}.`, async () => fetchText(name, await fetchSource(this.session.client, s.id)));
  }

  private sendAuto(body: { enabled: boolean; interval?: number; hour?: number }, fallback: string, done: string): void {
    void this.run('Asked the manager to change the auto-update; waiting for the answer.', async () => {
      const r = await setAutoUpdate(this.session.client, this.botId, body, fallback);
      if (r.ok === true) return r.value.message ? r.value.message : done;
      if (r.ok === false) return r.text;
      return noAnswerText('auto-update change', true);
    });
  }

  private changeSource(next: Source): void {
    const old = this.source();
    const oldName = old ? sourceName(old) : 'a source that is not in the source list';
    const nextName = sourceName(next);
    this.stage = 'ask';
    this.dialog = new Dialog(
      [`Source of ${this.name}`, ''],
      (width) => wrap(`Change the source of ${this.name} from ${oldName} to ${nextName}? The bot keeps its current build until it is built again from the new source.`, width),
      'Y Change source',
      () => {
        this.stage = 'rows';
        this.dialog = null;
        void this.run(`Asked the manager to change the source of ${this.name}; waiting for the answer.`, async () => {
          const r = await setBotSource(this.session.client, this.botId, next.id);
          if (r.ok === true) return SOURCE_TEXT.changed;
          if (r.ok === false) return r.text;
          return noAnswerText('source change', false);
        });
      },
    );
    this.say(null);
  }

  private enter(row: UpdRow): void {
    const b = this.bot();
    const on = b.autoUpdate === true;
    if (row === 'source') {
      if (!this.sources) {
        this.say(this.error ? `can't read the sources: ${this.error}` : 'Reading the sources.');
        return;
      }
      const git = this.sources.filter((s) => !isImageSource(s));
      if (git.length === 0) {
        this.say('No git source is in the source list.');
        return;
      }
      const options = git.map((s) => ({ label: sourceName(s), value: s.id, current: s.id === b.sourceId }));
      this.picker = { row, options, at: Math.max(options.findIndex((o) => o.current), 0) };
      this.stage = 'pick';
    } else if (row === 'fetch') {
      const s = this.source();
      if (s) this.fetch(s);
    } else if (row === 'auto') {
      const enabled = !on;
      this.sendAuto({ enabled }, 'Failed to toggle auto-update', `Auto-update ${enabled ? 'on' : 'off'}.`);
    } else if (!on) {
      this.say('Turn auto-update on first.');
    } else if (row === 'interval') {
      const options = INTERVALS.map((i) => ({ label: i.label, value: i.ms, current: i.ms === intervalOf(b) }));
      this.picker = { row, options, at: Math.max(options.findIndex((o) => o.current), 0) };
      this.stage = 'pick';
    } else if (intervalOf(b) < DAY_MS) {
      this.say('The preferred hour applies only to the 24 h interval.');
    } else {
      const options = Array.from({ length: 24 }, (_, h) => ({ label: hourLabel(h), value: h, current: h === hourOf(b) }));
      this.picker = { row: 'hour', options, at: hourOf(b) };
      this.stage = 'pick';
    }
    this.session.changed();
  }

  private chose(p: Picker): void {
    const o = p.options[p.at];
    this.picker = null;
    this.stage = 'rows';
    if (o.current) {
      this.session.changed();
      return;
    }
    const enabled = this.bot().autoUpdate === true;
    if (p.row === 'source') {
      const next = this.sources?.find((s) => s.id === o.value);
      if (next) this.changeSource(next);
    } else if (p.row === 'interval') {
      this.sendAuto({ enabled, interval: Number(o.value) }, 'Failed to set interval', `Check interval set to ${o.label}.`);
    } else {
      this.sendAuto({ enabled, hour: Number(o.value) }, 'Failed to set hour', `Preferred hour set to ${o.label}.`);
    }
    this.session.changed();
  }

  private leave(): SourcesExit {
    this.close();
    if (this.session.held.sourceUpdates === this) this.session.held.sourceUpdates = undefined;
    return { leave: true };
  }

  key(input: string, key: ScreenKey): SourcesExit {
    if (this.stage === 'ask' && this.dialog) {
      const d = this.dialog;
      const out = d.key(input, key);
      if (out === null) {
        this.session.changed();
        return undefined;
      }
      if (out === 'yes') {
        d.run();
        return undefined;
      }
      this.dialog = null;
      this.stage = 'rows';
      this.say(`Cancelled: the source of ${this.name} was not changed.`);
      return undefined;
    }
    if (this.stage === 'pick' && this.picker) {
      const p = this.picker;
      const n = p.options.length;
      if (key.escape) {
        this.picker = null;
        this.stage = 'rows';
      } else if (key.upArrow) p.at = (p.at + n - 1) % n;
      else if (key.downArrow) p.at = (p.at + 1) % n;
      else if (key.return) {
        this.chose(p);
        return undefined;
      }
      this.session.changed();
      return undefined;
    }
    if (key.escape) return this.leave();
    if (input.toLowerCase() === 'q') return { quit: true };
    if (this.busy) return undefined;
    const rows = this.rows();
    this.pick = Math.min(this.pick, rows.length - 1);
    if (key.upArrow) this.pick = (this.pick + rows.length - 1) % rows.length;
    else if (key.downArrow) this.pick = (this.pick + 1) % rows.length;
    else if (key.return) {
      this.enter(rows[this.pick]);
      return undefined;
    } else if (input.toLowerCase() === 'r') void this.read();
    this.session.changed();
    return undefined;
  }

  private rowText(row: UpdRow): string {
    const b = this.bot();
    const on = b.autoUpdate === true;
    const s = this.source();
    if (row === 'source') {
      const value = s ? sourceName(s) : this.error ? `can't read the sources: ${this.error}` : this.sources ? 'not in the source list' : 'reading the sources';
      return `Source         ${value}`;
    }
    if (row === 'fetch') return `Fetch now      check ${s ? sourceName(s) : 'the source'} for new commits`;
    if (row === 'auto') return `Auto-update    ${on ? 'on' : 'off'}`;
    if (row === 'interval') return `Check every    ${intervalLabel(intervalOf(b))}${on ? '' : ' (auto-update is off)'}`;
    const daily = intervalOf(b) >= DAY_MS;
    return `Preferred hour ${hourLabel(hourOf(b))}${!on ? ' (auto-update is off)' : daily ? '' : ' (only for the 24 h interval)'}`;
  }

  view(width: number, room: number, frameNotice?: string): ScreenView {
    const notice = this.notice ?? frameNotice;
    if (this.stage === 'ask' && this.dialog) return { ...this.dialog.view(width, room), notice };
    const head = [`Source and updates of ${this.name}`, ''];
    if (this.stage === 'pick' && this.picker) {
      const p = this.picker;
      const title = p.row === 'source' ? 'Pick the source' : p.row === 'interval' ? 'Pick the check interval' : 'Pick the preferred hour';
      const lines = p.options.map((o, i) => `${i === p.at ? '>' : ' '} ${o.label}${o.current ? '  (current)' : ''}`.slice(0, width));
      const space = Math.max(room - head.length - 2, 2);
      const first = Math.max(0, Math.min(p.at - space + 1, lines.length - space));
      return {
        body: [...head, title, '', ...lines.slice(first, first + space)],
        highlight: head.length + 2 + p.at - first,
        keys: `${p.options[p.at]?.current ? '' : 'Enter Pick  '}Up/Down Move  Esc Back`,
        notice,
      };
    }
    const rows = this.rows();
    const pick = Math.min(this.pick, rows.length - 1);
    const tail = [
      '',
      ...wrap('Auto-update rebuilds this bot when its source has new commits, checked at the interval above.', width),
      ...(this.busy ? ['', ...wrap(this.busy, width)] : []),
    ];
    return {
      body: [...head, ...rows.map((r, i) => `${i === pick ? '>' : ' '} ${this.rowText(r)}`.slice(0, width)), ...tail],
      highlight: head.length + pick,
      keys: this.busy ? 'Esc Back  Q Quit' : 'Enter Change  Up/Down Move  R Read again  Esc Back  Q Quit',
      notice,
    };
  }
}
