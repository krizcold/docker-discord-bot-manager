import { clearModuleCredentials, CredentialKey, CredentialModule, patchModuleCredentials, readModuleCredentials } from './api';
import { readFailText, SectionContext, SectionCore, SectionExit, SettingsKey, SettingsSection, SettingsView } from './botsettings';
import { Dialog } from './dialog';
import { editField, field, Field, showField } from './field';
import { wrap } from './install';

const LABEL = 13;
/** The bot's key name rule (M7 decision 6). */
const KEY_NAME = /^[A-Za-z0-9_.-]+$/;

type Stage = 'modules' | 'keys' | 'value' | 'addkey' | 'ask';

const moduleLabel = (m: CredentialModule): string => (m.displayName && m.displayName !== m.module ? `${m.displayName} (${m.module})` : m.module);

/** One line of a module in the list: how many keys are set and which required keys are missing. */
export function moduleState(m: CredentialModule): string {
  if (m.file.state === 'unreadable') return 'keys file cannot be read';
  const set = m.keys.filter((k) => k.set === true).length;
  const missing = m.missingRequired ?? [];
  return `${set} of ${m.keys.length} set${missing.length ? `, missing ${missing.join(', ')}` : ''}${m.installed ? '' : ', not installed'}`;
}

function keyState(k: CredentialKey): string {
  const set = k.set === null ? 'unknown' : k.set ? 'set' : 'not set';
  return `${set}${k.required ? ', required' : ''}${k.inManifest ? '' : ", not in this module's manifest"}`;
}

/** Module credentials: each module's keys, set or not set; a value is typed, sent and never shown. */
export class CredentialsSection implements SettingsSection {
  readonly title = 'Module credentials';
  stage: Stage = 'modules';
  modules: CredentialModule[] | null = null;
  error: string | null = null;
  reading = false;
  pick = 0;
  keyPick = 0;
  /** The module whose keys are shown, by name, so a read that reorders the list keeps it. */
  module: string | null = null;
  keyName: Field = field();
  secret: Field = field();
  focus = 0;
  private valueKey: string | null = null;
  private dialog: Dialog | null = null;
  private back: Stage = 'keys';
  private seq = 0;
  private readonly core: SectionCore;

  constructor(ctx: SectionContext) {
    this.core = new SectionCore(ctx);
  }

  open(): void {
    this.core.shown = true;
    this.core.notice = null;
    this.stage = 'modules';
    this.module = null;
    void this.read();
  }

  close(): void {
    this.core.shown = false;
    this.clearForm();
    this.dialog = null;
    this.stage = 'modules';
    this.module = null;
  }

  private clearForm(): void {
    this.keyName = field();
    this.secret = field();
    this.valueKey = null;
    this.focus = 0;
  }

  async read(): Promise<void> {
    const seq = ++this.seq;
    this.reading = true;
    this.core.session.changed();
    const r = await readModuleCredentials(this.core.session.client, this.core.botId);
    if (seq !== this.seq) return;
    this.reading = false;
    if (r.ok === true) {
      const pickedName = this.modules?.[this.pick]?.module;
      this.modules = r.value;
      this.error = null;
      const at = pickedName === undefined ? -1 : r.value.findIndex((m) => m.module === pickedName);
      this.pick = at >= 0 ? at : Math.min(this.pick, Math.max(r.value.length - 1, 0));
      const shown = this.shownModule();
      this.keyPick = Math.min(this.keyPick, Math.max((shown?.keys.length ?? 1) - 1, 0));
    } else this.error = readFailText('module credentials', r);
    this.core.session.changed();
  }

  private reread = (): Promise<void> => this.read();

  /** The open module; none after a failed read, so the keys view shows the failure and never the last read's keys. */
  private shownModule(): CredentialModule | undefined {
    if (this.module === null || this.error) return undefined;
    return this.modules?.find((m) => m.module === this.module);
  }

  private openValue(k: CredentialKey): void {
    this.clearForm();
    this.valueKey = k.key;
    this.stage = 'value';
    this.core.say(null);
  }

  private openAddKey(): void {
    this.clearForm();
    this.stage = 'addkey';
    this.core.say(null);
  }

  private save(module: string, key: string, value: string): void {
    this.clearForm();
    this.stage = 'keys';
    void this.core.write({
      busy: `Saving the key ${key} of ${module}.`,
      what: `the key ${key} of ${module}`,
      past: 'saved',
      failed: `Could not save the key ${key} of ${module}`,
      send: () => patchModuleCredentials(this.core.session.client, this.core.botId, module, { [key]: value }),
      done: () => `The key ${key} of ${module} was saved.`,
      reread: this.reread,
    });
  }

  private submit(): void {
    const module = this.module;
    if (module === null) return;
    if (this.stage === 'value') {
      if (!this.valueKey) return;
      if (!this.secret.text) {
        this.core.say('Type a value, or press Esc to keep the key as it is.');
        return;
      }
      this.save(module, this.valueKey, this.secret.text);
      return;
    }
    const key = this.keyName.text.trim();
    if (!KEY_NAME.test(key)) {
      this.core.say('A key name holds only letters, digits, _, . and -.');
      return;
    }
    if (!this.secret.text) {
      this.core.say('Type a value for the key, or press Esc.');
      return;
    }
    this.save(module, key, this.secret.text);
  }

  private ask(head: string, text: string[], yes: string, act: () => void): void {
    this.back = this.stage;
    this.stage = 'ask';
    this.dialog = new Dialog([head, ''], (width) => text.flatMap((t) => (t ? wrap(t, width) : [''])), yes, () => {
      this.dialog = null;
      this.stage = this.back;
      act();
    });
    this.core.say(null);
  }

  private askRemoveKey(module: string, k: CredentialKey): void {
    this.ask('Remove a key', [
      `Remove the key ${k.key} of the module ${module} on ${this.core.name}?`,
      '',
      `The module then runs without it${k.required ? '; it is a required key, so the module may not work until it is set again' : ''}. The other keys of ${module} stay.`,
    ], 'Y Remove', () => void this.core.write({
      busy: `Removing the key ${k.key} of ${module}.`,
      what: `the key ${k.key} of ${module}`,
      past: 'removed',
      failed: `Could not remove the key ${k.key} of ${module}`,
      send: () => patchModuleCredentials(this.core.session.client, this.core.botId, module, { [k.key]: null }),
      done: () => `The key ${k.key} of ${module} was removed.`,
      reread: this.reread,
    }));
  }

  private askClear(m: CredentialModule): void {
    this.ask('Remove all keys of a module', [
      `Remove every key of the module ${m.module} on ${this.core.name}?`,
      '',
      `The bot removes its credentials file. ${m.module} then runs with no keys until they are set again.`,
    ], 'Y Remove all', () => void this.core.write({
      busy: `Removing every key of ${m.module}.`,
      what: `every key of ${m.module}`,
      past: 'removed',
      failed: `Could not remove the keys of ${m.module}`,
      send: () => clearModuleCredentials(this.core.session.client, this.core.botId, m.module),
      done: () => `Every key of ${m.module} was removed.`,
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
        this.stage = this.back;
        this.core.say('Cancelled: nothing was changed.');
      }
      return undefined;
    }
    if (this.stage === 'value' || this.stage === 'addkey') {
      if (key.escape) {
        this.clearForm();
        this.stage = 'keys';
        this.core.say(null);
        return undefined;
      }
      if (this.stage === 'addkey' && (key.tab || key.upArrow || key.downArrow)) this.focus = this.focus === 0 ? 1 : 0;
      else if (key.return) this.submit();
      else if (this.stage === 'addkey' && this.focus === 0) {
        const next = editField(this.keyName, input, key, forwardDelete);
        if (next) this.keyName = next;
      } else {
        const next = editField(this.secret, input, key, forwardDelete);
        if (next) this.secret = next;
      }
      return undefined;
    }
    const k = input.toLowerCase();
    if (this.stage === 'keys') {
      if (key.escape) {
        this.stage = 'modules';
        this.module = null;
        this.core.say(null);
        return undefined;
      }
      if (k === 'q') return 'quit';
      if (k === 'r') {
        void this.read();
        return undefined;
      }
      const m = this.shownModule();
      if (!m || this.core.busy()) return undefined;
      if (k === 'a') {
        this.openAddKey();
        return undefined;
      }
      if (k === 'd' && (m.file.state !== 'none' || m.keys.some((x) => x.set === true))) {
        this.askClear(m);
        return undefined;
      }
      if (m.keys.length === 0) return undefined;
      const at = Math.min(this.keyPick, m.keys.length - 1);
      const picked = m.keys[at];
      if (key.upArrow) this.keyPick = (at + m.keys.length - 1) % m.keys.length;
      else if (key.downArrow) this.keyPick = (at + 1) % m.keys.length;
      else if (key.return && m.file.state !== 'unreadable') this.openValue(picked);
      else if (k === 'x' && picked.set === true) this.askRemoveKey(m.module, picked);
      return undefined;
    }
    if (key.escape) return 'leave';
    if (k === 'q') return 'quit';
    if (k === 'r') {
      void this.read();
      return undefined;
    }
    const list = this.error ? [] : this.modules ?? [];
    if (list.length === 0) return undefined;
    const at = Math.min(this.pick, list.length - 1);
    if (key.upArrow) this.pick = (at + list.length - 1) % list.length;
    else if (key.downArrow) this.pick = (at + 1) % list.length;
    else if (key.return) {
      this.module = list[at].module;
      this.keyPick = 0;
      this.stage = 'keys';
      this.core.say(null);
    }
    return undefined;
  }

  private keyDetails(k: CredentialKey, width: number): string[] {
    const rows: Array<[string, string]> = [
      ['Key', k.key],
      ['State', keyState(k)],
      ...(k.type ? [['Type', k.type] as [string, string]] : []),
      ...(k.description ? [['About', k.description] as [string, string]] : []),
    ];
    return rows.flatMap(([label, value]) => wrap(value, Math.max(width - LABEL, 10)).map((l, i) => (i === 0 ? label.padEnd(LABEL) : ' '.repeat(LABEL)) + l));
  }

  view(width: number, room: number): SettingsView {
    const notice = this.core.notice ?? undefined;
    const running = this.core.busy();
    const busyLines = running ? ['', ...wrap(running, width)] : [];
    const readLines = this.reading && this.modules ? ['', 'Reading the keys again.'] : [];
    if (this.stage === 'ask' && this.dialog) return { ...this.dialog.view(width, room), notice };
    if (this.stage === 'value' || this.stage === 'addkey') {
      const w = Math.max(width - LABEL, 12);
      const value = showField(this.secret, w, true);
      const lines = [`${this.stage === 'value' ? 'Set a key' : 'Add a key'} of ${this.module ?? ''}`, ''];
      let cursor: { line: number; col: number };
      if (this.stage === 'value') {
        lines.push(`${'Key'.padEnd(LABEL)}${this.valueKey ?? ''}`, `${'Value'.padEnd(LABEL)}${value.text}`);
        cursor = { line: 3, col: LABEL + value.col };
      } else {
        const name = showField(this.keyName, w);
        lines.push(`${'Key'.padEnd(LABEL)}${name.text}`, `${'Value'.padEnd(LABEL)}${value.text}`);
        cursor = this.focus === 0 ? { line: 2, col: LABEL + name.col } : { line: 3, col: LABEL + value.col };
      }
      lines.push('', ...wrap('The value is sent to the bot and never shown again; the bot stores it in the module\'s credentials file.', width));
      return { body: lines, cursor, keys: `Enter Save  ${this.stage === 'addkey' ? 'Tab Next field  ' : ''}Esc Cancel`, notice };
    }
    if (this.stage === 'keys') {
      const m = this.shownModule();
      if (!m) {
        const why = this.error ?? (this.modules ? `${this.module ?? 'The module'} is no longer in the list.` : 'Reading the keys.');
        return { body: [`Module credentials of ${this.core.name}`, '', ...wrap(why, width)], keys: 'R Read again  Esc Back  Q Quit', notice };
      }
      const head = [`Keys of ${moduleLabel(m)}`, ''];
      const top: string[] = [];
      if (m.file.state === 'unreadable') {
        top.push(...wrap(`The keys file of ${m.module} cannot be read: ${m.file.error ?? 'unknown cause'}. Its keys show as unknown. D removes every key of ${m.module}; its file can also be fixed in Files that hold keys.`, width), '');
      } else if (m.missingRequired && m.missingRequired.length) {
        top.push(...wrap(`Required keys not set: ${m.missingRequired.join(', ')}.`, width), '');
      }
      const canClear = m.file.state !== 'none' || m.keys.some((x) => x.set === true);
      const tailKeys = ['A Add a key', ...(canClear ? ['D Remove all'] : []), 'R Read again', 'Esc Back', 'Q Quit'];
      if (m.keys.length === 0) {
        return { body: [...head, ...top, 'This module has no keys yet.', ...busyLines, ...readLines], keys: (running ? ['R Read again', 'Esc Back', 'Q Quit'] : tailKeys).join('  '), notice };
      }
      const at = Math.min(this.keyPick, m.keys.length - 1);
      const k = m.keys[at];
      const rows = m.keys.map((x, i) => `${i === at ? '>' : ' '} ${x.key.padEnd(28)} ${keyState(x)}`.slice(0, width));
      const below = ['', ...this.keyDetails(k, width), ...busyLines, ...readLines];
      const space = Math.max(room - head.length - top.length - below.length, 2);
      const first = Math.max(0, Math.min(at - space + 1, rows.length - space));
      const keys = running
        ? ['R Read again', 'Esc Back', 'Q Quit']
        : [...(m.file.state !== 'unreadable' ? ['Enter Set value'] : []), ...(k.set === true ? ['X Remove key'] : []), 'Up/Down Pick', ...tailKeys];
      return {
        body: [...head, ...top, ...rows.slice(first, first + space), ...below],
        highlight: head.length + top.length + at - first,
        keys: keys.join('  '),
        notice,
      };
    }
    const head = [`Module credentials of ${this.core.name}`, ''];
    const readKeys = ['R Read again', 'Esc Back', 'Q Quit'];
    if (this.error) return { body: [...head, ...wrap(this.error, width), ...busyLines], keys: readKeys.join('  '), notice };
    if (!this.modules) return { body: [...head, `Reading the module credentials of ${this.core.name}.`], keys: 'Esc Back  Q Quit', notice };
    if (this.modules.length === 0) return { body: [...head, ...wrap('No module asks for keys, and no module has stored keys.', width), ...busyLines], keys: readKeys.join('  '), notice };
    const at = Math.min(this.pick, this.modules.length - 1);
    const rows = this.modules.map((m, i) => `${i === at ? '>' : ' '} ${moduleLabel(m).padEnd(28)} ${moduleState(m)}`.slice(0, width));
    const below = [...busyLines, ...readLines];
    const space = Math.max(room - head.length - below.length, 2);
    const first = Math.max(0, Math.min(at - space + 1, rows.length - space));
    return {
      body: [...head, ...rows.slice(first, first + space), ...below],
      highlight: head.length + at - first,
      keys: ['Enter Open', 'Up/Down Pick', ...readKeys].join('  '),
      notice,
    };
  }
}
