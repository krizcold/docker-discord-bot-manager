import { addModuleRepo, ModuleRepo, readInstalledModules, readModuleRepos, refreshModuleRepo, removeModuleRepo, setModuleRepo } from './api';
import { readFailText, SectionContext, SectionCore, SectionExit, SettingsKey, SettingsSection, SettingsView } from './botsettings';
import { timeIn, When } from './dbtext';
import { Dialog } from './dialog';
import { editField, field, Field, showField } from './field';
import { wrap } from './install';

const LABEL = 13;

interface FormRow {
  label: string;
  field: Field;
  mask?: boolean;
}

type Stage = 'list' | 'add' | 'edit' | 'ask';

const plainUrl = (url: string): string => url.replace(/\/\/([^@]+)@/, '//');

/** Module repositories: the App Store repositories the bot installs modules from. */
export class ReposSection implements SettingsSection {
  readonly title = 'Module repositories';
  stage: Stage = 'list';
  repos: ModuleRepo[] | null = null;
  error: string | null = null;
  reading = false;
  pick = 0;
  form: FormRow[] = [];
  focus = 0;
  private editId: string | null = null;
  private dialog: Dialog | null = null;
  private seq = 0;
  private removeSeq = 0;
  private readonly core: SectionCore;
  private readonly when: When;

  constructor(ctx: SectionContext) {
    this.core = new SectionCore(ctx);
    this.when = timeIn(ctx.timeZone);
  }

  open(): void {
    this.core.shown = true;
    this.core.notice = null;
    this.stage = 'list';
    void this.read();
  }

  close(): void {
    this.core.shown = false;
    this.closeForm();
    this.dialog = null;
    this.stage = 'list';
    this.removeSeq++;
  }

  private closeForm(): void {
    for (const row of this.form) row.field = field();
    this.form = [];
    this.focus = 0;
    this.editId = null;
  }

  async read(): Promise<void> {
    const seq = ++this.seq;
    this.reading = true;
    this.core.session.changed();
    const r = await readModuleRepos(this.core.session.client, this.core.botId);
    if (seq !== this.seq) return;
    this.reading = false;
    if (r.ok === true) {
      const pickedId = this.repos?.[this.pick]?.id;
      this.repos = r.value;
      this.error = null;
      const at = pickedId === undefined ? -1 : r.value.findIndex((x) => x.id === pickedId);
      this.pick = at >= 0 ? at : Math.min(this.pick, Math.max(r.value.length - 1, 0));
    } else this.error = readFailText('module repositories', r);
    this.core.session.changed();
  }

  private picked(): ModuleRepo | undefined {
    return this.error ? undefined : this.repos?.[this.pick];
  }

  private reread = (): Promise<void> => this.read();

  private openAdd(): void {
    this.closeForm();
    this.stage = 'add';
    this.form = [
      { label: 'Name', field: field() },
      { label: 'Address', field: field() },
      { label: 'Branch', field: field('main') },
      { label: 'Token', field: field(), mask: true },
    ];
    this.core.say(null);
  }

  private openEdit(r: ModuleRepo): void {
    this.closeForm();
    this.stage = 'edit';
    this.editId = r.id;
    this.form = [
      { label: 'Name', field: field(r.name) },
      { label: 'Branch', field: field(r.branch) },
      { label: 'Token', field: field(), mask: true },
    ];
    this.core.say(null);
  }

  private value(label: string): string {
    return this.form.find((row) => row.label === label)?.field.text ?? '';
  }

  private submit(): void {
    if (this.stage === 'add') {
      const name = this.value('Name').trim();
      const url = this.value('Address').trim();
      const branch = this.value('Branch').trim();
      const token = this.value('Token');
      if (!name || !url) {
        this.core.say('A repository needs a name and an address.');
        return;
      }
      void this.run(async () => this.core.write({
        busy: `Adding the repository ${name}; the bot tests the address, clones it and reads its modules.`,
        what: `the repository ${name}`,
        past: 'added',
        failed: `Could not add the repository ${name}`,
        send: () => addModuleRepo(this.core.session.client, this.core.botId, { name, url, ...(branch ? { branch } : {}), ...(token ? { githubToken: token } : {}) }),
        done: (v) => `The repository ${name} was added${v.modules === null ? '' : `; it holds ${v.modules} module${v.modules === 1 ? '' : 's'}`}.`,
        reread: this.reread,
      }));
      return;
    }
    const r = this.repos?.find((x) => x.id === this.editId);
    if (!r) return;
    const name = this.value('Name').trim();
    const branch = this.value('Branch').trim();
    const token = this.value('Token');
    const body: { name?: string; branch?: string; githubToken?: string } = {};
    if (name && name !== r.name) body.name = name;
    if (branch && branch !== r.branch) body.branch = branch;
    if (token) body.githubToken = token;
    if (!name || !branch) {
      this.core.say('A repository needs a name and a branch.');
      return;
    }
    if (Object.keys(body).length === 0) {
      this.core.say('Nothing to save: no field was changed.');
      return;
    }
    void this.run(async () => this.core.write({
      busy: `Saving the repository ${r.name}.`,
      what: `the repository ${r.name}`,
      past: 'saved',
      failed: `Could not save the repository ${r.name}`,
      send: () => setModuleRepo(this.core.session.client, this.core.botId, r.id, body),
      done: () => `The repository ${body.name ?? r.name} was saved.`,
      reread: this.reread,
    }));
  }

  // A form closes, and its typed text is dropped, once the write was sent; a refusal keeps nothing typed.
  private async run(write: () => Promise<boolean | null>): Promise<void> {
    const sent = write();
    if (this.stage === 'add' || this.stage === 'edit') {
      this.closeForm();
      this.stage = 'list';
    }
    await sent;
  }

  private toggle(r: ModuleRepo): void {
    const next = !r.enabled;
    void this.core.write({
      busy: `Turning the repository ${r.name} ${next ? 'on' : 'off'}.`,
      what: `the repository ${r.name}`,
      past: `turned ${next ? 'on' : 'off'}`,
      failed: `Could not turn the repository ${r.name} ${next ? 'on' : 'off'}`,
      send: () => setModuleRepo(this.core.session.client, this.core.botId, r.id, { enabled: next }),
      done: () => `The repository ${r.name} is ${next ? 'on' : 'off'}.`,
      reread: this.reread,
    });
  }

  private refresh(r: ModuleRepo): void {
    void this.core.write({
      busy: `Reading the repository ${r.name} again; the bot pulls it and reads its modules.`,
      what: `the repository ${r.name}`,
      past: 'read again',
      failed: `Could not read the repository ${r.name} again`,
      send: () => refreshModuleRepo(this.core.session.client, this.core.botId, r.id),
      done: (v) => `The repository ${r.name} was read again${v.modules === null ? '' : `; it holds ${v.modules} module${v.modules === 1 ? '' : 's'}`}.`,
      reread: this.reread,
    });
  }

  private ask(head: string, text: string[], yes: string, act: () => void): void {
    this.stage = 'ask';
    this.dialog = new Dialog([head, ''], (width) => text.flatMap((t) => (t ? wrap(t, width) : [''])), yes, () => {
      this.dialog = null;
      this.stage = 'list';
      act();
    });
    this.core.say(null);
  }

  /** Owner ruling on M7 question 1: the dialog names each module installed from the repository, which stays. */
  private async askRemove(r: ModuleRepo): Promise<void> {
    const seq = ++this.removeSeq;
    this.core.say(`Reading which modules on ${this.core.name} were installed from ${r.name}.`);
    const got = await readInstalledModules(this.core.session.client, this.core.botId);
    if (seq !== this.removeSeq || !this.core.shown || this.stage !== 'list') return;
    const separate = 'Uninstalling a module is a separate step.';
    let modules: string;
    if (got.ok !== true) {
      const cause = got.ok === null ? `the manager did not answer (${got.text.replace(/[.\s]+$/, '')})` : got.text.replace(/[.\s]+$/, '');
      modules = `Can't read which modules were installed from it: ${cause}. Any module installed from it stays installed and keeps working, but gets no more updates until a repository holding it is added again. ${separate}`;
    } else {
      const names = got.value.filter((m) => m.installedFrom === r.id).map((m) => m.name);
      if (names.length === 0) modules = 'No installed module came from it, so none stays behind without updates.';
      else if (names.length === 1) modules = `The module ${names[0]} was installed from it. It stays installed and keeps working, but gets no more updates until a repository holding it is added again. ${separate}`;
      else modules = `These modules were installed from it: ${names.join(', ')}. They stay installed and keep working, but get no more updates until a repository holding them is added again. ${separate}`;
    }
    this.ask('Remove a module repository', [
      `Remove the repository ${r.name} (${plainUrl(r.url)}) from ${this.core.name}?`,
      '',
      `The bot removes its entry and its copy of the repository. ${modules}`,
    ], 'Y Remove', () => void this.core.write({
      busy: `Removing the repository ${r.name}.`,
      what: `the repository ${r.name}`,
      past: 'removed',
      failed: `Could not remove the repository ${r.name}`,
      send: () => removeModuleRepo(this.core.session.client, this.core.botId, r.id),
      done: () => `The repository ${r.name} was removed. Modules installed from it stay installed.`,
      reread: this.reread,
    }));
  }

  private askClearToken(r: ModuleRepo): void {
    this.ask('Clear a GitHub token', [
      `Clear the GitHub token of the repository ${r.name}?`,
      '',
      'The bot then reads the repository without a token; a private repository can no longer be read.',
    ], 'Y Clear', () => void this.core.write({
      busy: `Clearing the GitHub token of ${r.name}.`,
      what: `the GitHub token of ${r.name}`,
      past: 'cleared',
      failed: `Could not clear the GitHub token of ${r.name}`,
      send: () => setModuleRepo(this.core.session.client, this.core.botId, r.id, { githubToken: null }),
      done: () => `The GitHub token of ${r.name} was cleared.`,
      reread: this.reread,
    }));
  }

  key(input: string, key: SettingsKey, forwardDelete: boolean): SectionExit {
    if (this.stage === 'ask' && this.dialog) {
      const d = this.dialog;
      const out = d.key(input, key);
      if (out === 'yes') d.run();
      else if (out === 'cancel') {
        this.dialog = null;
        this.stage = 'list';
        this.core.say('Cancelled: nothing was changed.');
      }
      return undefined;
    }
    if (this.stage === 'add' || this.stage === 'edit') {
      if (key.escape) {
        this.closeForm();
        this.stage = 'list';
        this.core.say(null);
        return undefined;
      }
      const n = this.form.length;
      if (key.tab || key.downArrow) this.focus = (this.focus + 1) % n;
      else if (key.upArrow) this.focus = (this.focus + n - 1) % n;
      else if (key.return) this.submit();
      else {
        const row = this.form[this.focus];
        const next = editField(row.field, input, key, forwardDelete);
        if (next) row.field = next;
      }
      return undefined;
    }
    if (key.escape) return 'leave';
    const k = input.toLowerCase();
    if (k === 'q') return 'quit';
    if (k === 'r') {
      void this.read();
      return undefined;
    }
    if (this.core.busy()) return undefined;
    if (k === 'a') {
      this.openAdd();
      return undefined;
    }
    const list = this.error ? [] : this.repos ?? [];
    if (list.length === 0) return undefined;
    const r = list[Math.min(this.pick, list.length - 1)];
    if (key.upArrow) this.pick = (this.pick + list.length - 1) % list.length;
    else if (key.downArrow) this.pick = (this.pick + 1) % list.length;
    else if (k === 'e') this.openEdit(r);
    else if (input === ' ') this.toggle(r);
    else if (k === 'f') this.refresh(r);
    else if (k === 'x') void this.askRemove(r);
    else if (k === 't' && r.githubToken) this.askClearToken(r);
    return undefined;
  }

  private details(r: ModuleRepo, width: number): string[] {
    const rows: Array<[string, string]> = [
      ['Address', plainUrl(r.url) || '-'],
      ['Branch', r.branch || '-'],
      ['On', r.enabled ? 'yes' : 'no'],
      ['Token', r.githubToken ? 'set' : 'not set'],
      ['Last read', r.lastRefreshed ? this.when(Date.parse(r.lastRefreshed)) : 'never'],
    ];
    return rows.flatMap(([label, value]) => wrap(value, Math.max(width - LABEL, 10)).map((l, i) => (i === 0 ? label.padEnd(LABEL) : ' '.repeat(LABEL)) + l));
  }

  view(width: number, room: number): SettingsView {
    const notice = this.core.notice ?? undefined;
    const running = this.core.busy();
    const busyLines = running ? ['', ...wrap(running, width)] : [];
    if (this.stage === 'ask' && this.dialog) return { ...this.dialog.view(width, room), notice };
    if (this.stage === 'add' || this.stage === 'edit') {
      const w = Math.max(width - LABEL, 12);
      const shown = this.form.map((row) => showField(row.field, w, row.mask));
      const r = this.repos?.find((x) => x.id === this.editId);
      const title = this.stage === 'add' ? 'Add a module repository' : `Edit the repository ${r?.name ?? ''}`;
      const hint = this.stage === 'add'
        ? 'The token is for a private GitHub repository; leave it empty for a public one. It is never shown again.'
        : `Name and branch change as typed. ${r?.githubToken ? 'The token is set; type a new one to replace it, or leave it empty to keep it.' : 'No token is set; type one to set it.'}`;
      const body = [title, '', ...this.form.map((row, i) => `${row.label.padEnd(LABEL)}${shown[i].text}`), '', ...wrap(hint, width)];
      return {
        body,
        cursor: { line: 2 + this.focus, col: LABEL + shown[this.focus].col },
        keys: `Enter ${this.stage === 'add' ? 'Add' : 'Save'}  Tab Next field  Esc Cancel`,
        notice,
      };
    }
    const head = [`Module repositories of ${this.core.name}`, ''];
    const readKeys = ['R Read again', 'Esc Back', 'Q Quit'];
    if (this.error) return { body: [...head, ...wrap(this.error, width), ...busyLines], keys: ['A Add', ...readKeys].join('  '), notice };
    if (!this.repos) return { body: [...head, `Reading the module repositories of ${this.core.name}.`], keys: 'Esc Back  Q Quit', notice };
    if (this.repos.length === 0) return { body: [...head, 'No module repositories. Press A to add one.', ...busyLines], keys: ['A Add', ...readKeys].join('  '), notice };
    const pick = Math.min(this.pick, this.repos.length - 1);
    const r = this.repos[pick];
    const below = ['', ...this.details(r, width), ...busyLines, ...(this.reading ? ['', 'Reading the list again.'] : [])];
    const rows = this.repos.map((x, i) => `${i === pick ? '>' : ' '} ${x.name.padEnd(24)} ${(x.branch || '-').padEnd(12)} ${x.enabled ? 'on ' : 'off'}  ${x.githubToken ? 'token set' : 'no token'}`.slice(0, width));
    const space = Math.max(room - head.length - below.length, 2);
    const first = Math.max(0, Math.min(pick - space + 1, rows.length - space));
    const keys = running
      ? readKeys
      : ['E Edit', `Space Turn ${r.enabled ? 'off' : 'on'}`, 'F Fetch modules', 'X Remove', ...(r.githubToken ? ['T Clear token'] : []), 'A Add', 'Up/Down Pick', ...readKeys];
    return {
      body: [...head, ...rows.slice(first, first + space), ...below],
      highlight: head.length + pick - first,
      keys: keys.join('  '),
      notice,
    };
  }
}
