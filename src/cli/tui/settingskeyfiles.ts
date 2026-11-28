import { KeyFileRow, readKeyFile, readKeyFiles, saveKeyFile } from './api';
import { readFailText, SectionContext, SectionCore, SectionExit, sentence, SettingsKey, SettingsSection, SettingsView } from './botsettings';
import { Dialog } from './dialog';
import type { EditRequest, EditResult } from './editbody';
import { wrap } from './install';

/** An edited text not saved yet: kept so a refused save can be edited again; it is never shown. */
interface HeldText {
  path: string;
  kind: KeyFileRow['kind'];
  text: string;
  sha: string;
  /** The bot refused it because the file changed after it was opened: a save of it is always refused again. */
  stale?: boolean;
}

const STALE_KEYS = 'O opens the current version of the file in nano, Enter shows the held edit again, Esc discards it.';

const kindWords = (kind: KeyFileRow['kind']): string => (kind === 'repos' ? 'a repository list' : 'a module credentials file');

const holds = (f: KeyFileRow): string => (f.kind === 'repos' ? 'module repositories' : `keys of ${f.module ?? 'a module'}`);

/** One line of a file in the list: what it holds and whether the bot reads it. */
export function keyFileState(f: KeyFileRow): string {
  if (f.state === 'none') return `${holds(f)}, no file yet`;
  if (f.state === 'unreadable') return `${holds(f)}, cannot be read`;
  return `${holds(f)}${f.problem ? ', a save of this text would be refused' : ''}`;
}

/** The picked file's state in full, with the cause the list row has no room for. */
export function keyFileDetail(f: KeyFileRow): string | null {
  if (f.state === 'unreadable') return `${f.path} cannot be read as ${kindWords(f.kind)}: ${f.error ?? 'unknown cause'}.`;
  if (f.problem) return `${f.path} is read by the bot, but a save of the same text would be refused: ${f.problem}`;
  return null;
}

/** Files that hold keys: each opens in nano; the bot checks the text on save and refuses a stale or malformed one. */
export class KeyFilesSection implements SettingsSection {
  readonly title = 'Files that hold keys';
  files: KeyFileRow[] | null = null;
  error: string | null = null;
  reading = false;
  pick = 0;
  /** The path being read for nano. */
  opening: string | null = null;
  held: HeldText | null = null;
  private dialog: Dialog | null = null;
  private seq = 0;
  private openSeq = 0;
  private readonly core: SectionCore;
  private readonly openEditor: (request: EditRequest) => boolean;

  constructor(ctx: SectionContext) {
    this.core = new SectionCore(ctx);
    this.openEditor = ctx.openEditor ?? (() => false);
  }

  open(): void {
    this.core.shown = true;
    this.core.notice = null;
    void this.read();
  }

  close(): void {
    this.core.shown = false;
    this.held = null;
    this.dialog = null;
    this.opening = null;
    this.openSeq++;
  }

  async read(): Promise<void> {
    const seq = ++this.seq;
    this.reading = true;
    this.core.session.changed();
    const r = await readKeyFiles(this.core.session.client, this.core.botId);
    if (seq !== this.seq) return;
    this.reading = false;
    if (r.ok === true) {
      const picked = this.files?.[this.pick]?.path;
      this.files = r.value;
      this.error = null;
      const at = picked === undefined ? -1 : r.value.findIndex((f) => f.path === picked);
      this.pick = at >= 0 ? at : Math.min(this.pick, Math.max(r.value.length - 1, 0));
    } else this.error = readFailText('files that hold keys', r);
    this.core.session.changed();
  }

  private reread = (): Promise<void> => this.read();

  private async openFile(f: Pick<KeyFileRow, 'path' | 'kind'>): Promise<void> {
    const seq = ++this.openSeq;
    this.opening = f.path;
    this.core.say(null);
    const r = await readKeyFile(this.core.session.client, this.core.botId, f.path);
    if (seq !== this.openSeq) return;
    this.opening = null;
    if (r.ok !== true) {
      this.core.say(`Could not open ${f.path}: ${readFailText(f.path, r)}`);
      return;
    }
    this.edit({ path: f.path, kind: f.kind, text: r.value.text, sha: r.value.sha }, false);
  }

  /** Hands the text to nano; `again` when it is the held text being edited again. */
  private edit(h: HeldText, again: boolean): void {
    const request: EditRequest = { name: h.path, body: h.text, done: (result) => this.edited(h, again, result) };
    if (!this.openEditor(request)) this.core.say(`${h.path} was read, but the editor could not be opened here; nothing was changed.`);
  }

  private edited(h: HeldText, again: boolean, result: EditResult): void {
    if (!this.core.shown) return;
    if (!result.ok) {
      this.core.say(result.text);
      return;
    }
    if (!result.changed) {
      if (again) this.core.say(`No further change to ${h.path}; the edit is still held.`);
      else if (this.held) this.core.say(`No change to the current version of ${h.path}; nothing was sent. The earlier edit is still held: ${STALE_KEYS}`);
      else this.core.say(`No change to ${h.path}; nothing was sent.`);
      return;
    }
    if (h.stale) {
      this.held = { ...h, text: result.body };
      this.core.say(`The edit of ${h.path} is held, but it cannot be saved: the file changed on the bot after it was opened. ${STALE_KEYS}`);
      return;
    }
    this.held = { ...h, text: result.body };
    this.askSave(this.held);
  }

  private askSave(h: HeldText): void {
    this.dialog = new Dialog(['Save a file that holds keys', ''], (width) => [
      ...wrap(`Save ${h.path} on ${this.core.name}?`, width),
      '',
      ...wrap(`The bot checks that the text is ${kindWords(h.kind)} and refuses it if the file changed since it was opened. A refused text stays here to edit again.`, width),
    ], 'Y Save', () => {
      this.dialog = null;
      void this.save(h);
    });
    this.core.say(null);
  }

  private askDiscard(h: HeldText): void {
    this.dialog = new Dialog(['Discard an edit', ''], (width) => wrap(`Discard the edit of ${h.path}? What was changed in nano is lost; the file on the bot is not touched by this.`, width), 'Y Discard', () => {
      this.dialog = null;
      if (this.held === h) this.held = null;
      this.core.say(`Discarded the edit of ${h.path}.`);
    });
    this.core.say(null);
  }

  private async save(h: HeldText): Promise<void> {
    let stale = false;
    const ok = await this.core.write({
      busy: `Saving ${h.path}.`,
      what: h.path,
      past: 'saved',
      failed: `Could not save ${h.path}`,
      send: async () => {
        const r = await saveKeyFile(this.core.session.client, this.core.botId, { path: h.path, text: h.text, sha: h.sha });
        // The bot answers 409 only when the file changed after the sha it was opened with.
        stale = r.ok === false && r.botStatus === 409;
        return r;
      },
      done: () => `${h.path} was saved.`,
      reread: this.reread,
    });
    if (ok === true && this.held === h) this.held = null;
    else if (ok === false && this.held === h && this.core.shown && this.core.notice) {
      if (stale) this.held = { ...h, stale: true };
      this.core.say(`${sentence(this.core.notice)} The edit is held: ${stale ? STALE_KEYS : 'Enter edits it again, S saves it again, Esc discards it.'}`);
    }
  }

  key(input: string, key: SettingsKey): SectionExit {
    if (this.dialog) {
      const d = this.dialog;
      const out = d.key(input, key);
      if (out === 'yes') d.run();
      else if (out === 'cancel') {
        this.dialog = null;
        this.core.say(this.held ? `Not saved. The edit of ${this.held.path} is held: ${this.held.stale === true ? STALE_KEYS : 'Enter edits it again, S saves it, Esc discards it.'}` : 'Cancelled: nothing was changed.');
      }
      return undefined;
    }
    const k = input.toLowerCase();
    if (this.held) {
      const h = this.held;
      if (key.escape) this.askDiscard(h);
      else if (this.core.busy() || this.opening) return undefined;
      else if (key.return) this.edit(h, true);
      else if (h.stale && k === 'o' && !key.ctrl) void this.openFile(h);
      else if (!h.stale && k === 's' && !key.ctrl) this.askSave(h);
      return undefined;
    }
    if (key.escape) return 'leave';
    if (k === 'q') return 'quit';
    if (k === 'r') {
      void this.read();
      return undefined;
    }
    const list = this.error ? [] : this.files ?? [];
    if (list.length === 0) return undefined;
    const at = Math.min(this.pick, list.length - 1);
    if (key.upArrow) this.pick = (at + list.length - 1) % list.length;
    else if (key.downArrow) this.pick = (at + 1) % list.length;
    else if (key.return && !this.opening && !this.core.busy()) void this.openFile(list[at]);
    return undefined;
  }

  view(width: number, room: number): SettingsView {
    const notice = this.core.notice ?? undefined;
    if (this.dialog) return { ...this.dialog.view(width, room), notice };
    const head = [`Files that hold keys on ${this.core.name}`, ''];
    const running = this.core.busy();
    const below = [
      ...(running ? ['', ...wrap(running, width)] : []),
      ...(this.opening ? ['', ...wrap(`Reading ${this.opening}.`, width)] : []),
      ...(this.reading && this.files ? ['', 'Reading the files again.'] : []),
    ];
    if (this.held) {
      const stale = this.held.stale === true;
      const text = stale
        ? `The edit of ${this.held.path} is not saved: the file changed on the bot after it was opened, so a save of this edit is refused. Open the current version to make the change again.`
        : `The edit of ${this.held.path} is not saved yet.`;
      const keys = stale ? 'O Open the current version  Enter Show the held edit  Esc Discard' : 'Enter Edit again  S Save  Esc Discard';
      return { body: [...head, ...wrap(text, width), ...below], keys: running || this.opening ? 'Esc Discard' : keys, notice };
    }
    const readKeys = ['R Read again', 'Esc Back', 'Q Quit'];
    if (this.error) return { body: [...head, ...wrap(this.error, width), ...below], keys: readKeys.join('  '), notice };
    if (!this.files) return { body: [...head, `Reading the files that hold keys on ${this.core.name}.`], keys: 'Esc Back  Q Quit', notice };
    const tip = ['', ...wrap('Enter opens a file in nano. On save the bot checks the text; on a bot that keeps its data in Postgres it writes the database copy.', width)];
    if (this.files.length === 0) return { body: [...head, 'The bot lists no file that holds keys.', ...below], keys: readKeys.join('  '), notice };
    const at = Math.min(this.pick, this.files.length - 1);
    const rows = this.files.map((f, i) => `${i === at ? '>' : ' '} ${f.path.padEnd(44)} ${keyFileState(f)}`.slice(0, width));
    const detail = keyFileDetail(this.files[at]);
    const detailLines = detail ? ['', ...wrap(detail, width)] : [];
    const space = Math.max(room - head.length - detailLines.length - tip.length - below.length, 2);
    const first = Math.max(0, Math.min(at - space + 1, rows.length - space));
    return {
      body: [...head, ...rows.slice(first, first + space), ...detailLines, ...tip, ...below],
      highlight: head.length + at - first,
      keys: [...(running || this.opening ? [] : ['Enter Edit in nano']), 'Up/Down Pick', ...readKeys].join('  '),
      notice,
    };
  }
}
