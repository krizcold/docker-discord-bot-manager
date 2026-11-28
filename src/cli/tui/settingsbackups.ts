import {
  BackupFileJob, BotBackups, BotSnapshot, FolderArchive, readBackupFileJob, readBotBackups, restoreBotBackup, startBackupDownload, startRestoreFromFile,
} from './api';
import { readFailText, SectionContext, SectionCore, SectionExit, sentence, SettingsKey, SettingsSection, SettingsView } from './botsettings';
import { formatBackupSize, hostDataRoot, timeIn, When } from './dbtext';
import { Dialog } from './dialog';
import { wrap } from './install';

/** Decision 10: a running restore is read again every 2 s; a download or restore from a file too. */
export const BACKUPS_POLL_MS = 2000;

type Row = { kind: 'snapshot'; s: BotSnapshot } | { kind: 'archive'; a: FolderArchive };

const size = (n: number | null): string => (n === null ? 'size unknown' : formatBackupSize(n));

/** The job's line: its progress while it runs, the manager's own outcome text once it ended. */
export function jobLine(j: BackupFileJob): string {
  if (j.state !== 'running') return j.text;
  const of = j.total !== null ? ` of ${formatBackupSize(j.total)}` : '';
  return j.kind === 'download'
    ? `Downloading ${j.name} into the backups folder: ${formatBackupSize(j.bytes)}${of} written.`
    : `Sending ${j.file} to the bot: ${formatBackupSize(j.bytes)}${of} sent.`;
}

/** Where an archive of the folder is on the host, for copying it off the machine (as hostPathLines does for dumps). */
export function archivePathLines(root: string | null, folder: string, a: FolderArchive): string[] {
  return [
    root ? `Folder on the host: ${root}/${folder}` : `In the manager's data folder: ${folder}`,
    `Archive: ${a.file}`,
    ...(a.sha256 ? [`Checksum file: ${a.file}.sha256`, 'Copy both files to keep the checksum check (sha256sum -c).'] : ['No checksum file beside it.']),
  ];
}

/** Backups of a bot that keeps its data in files: restore one, download one into the manager, restore from an archive. */
export class BackupsSection implements SettingsSection {
  readonly title = 'Backups';
  data: BotBackups | null = null;
  error: string | null = null;
  reading = false;
  pick = 0;
  private dialog: Dialog | null = null;
  private seq = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly core: SectionCore;
  private readonly when: When;
  private readonly root: string | null;
  private readonly pollMs: number;

  constructor(ctx: SectionContext) {
    this.core = new SectionCore(ctx);
    this.when = timeIn(ctx.timeZone);
    this.root = hostDataRoot(ctx.options?.env ?? process.env);
    this.pollMs = ctx.options?.pollMs ?? BACKUPS_POLL_MS;
  }

  open(): void {
    this.core.shown = true;
    this.core.notice = null;
    void this.read();
  }

  close(): void {
    this.core.shown = false;
    this.dialog = null;
    this.stopPoll();
    this.seq++;
  }

  private stopPoll(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** While a job or a restore runs and the section shows, the next read is set. */
  private schedule(): void {
    if (!this.core.shown || this.timer || !this.data) return;
    const jobRuns = this.data.job?.state === 'running';
    if (!jobRuns && !this.data.restore?.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void (jobRuns ? this.readJob() : this.read());
    }, this.pollMs);
    this.timer.unref?.();
  }

  private rows(): Row[] {
    if (!this.data || this.error || !this.data.json) return [];
    return [...this.data.snapshots.map((s): Row => ({ kind: 'snapshot', s })), ...this.data.archives.map((a): Row => ({ kind: 'archive', a }))];
  }

  private rowName(r: Row | undefined): string | undefined {
    return r ? `${r.kind}:${r.kind === 'snapshot' ? r.s.name : r.a.file}` : undefined;
  }

  async read(): Promise<void> {
    const seq = ++this.seq;
    this.stopPoll();
    this.reading = true;
    this.core.session.changed();
    const r = await readBotBackups(this.core.session.client, this.core.botId);
    if (seq !== this.seq) return;
    this.reading = false;
    if (r.ok === true) {
      const picked = this.rowName(this.rows()[this.pick]);
      this.data = r.value;
      this.error = null;
      const rows = this.rows();
      const at = picked === undefined ? -1 : rows.findIndex((x) => this.rowName(x) === picked);
      this.pick = at >= 0 ? at : Math.min(this.pick, Math.max(rows.length - 1, 0));
    } else this.error = readFailText('backups', r);
    this.core.session.changed();
    this.schedule();
  }

  /** The job alone, read in the manager without an exec into the bot; once it ends the whole section is read. */
  private async readJob(): Promise<void> {
    const seq = this.seq;
    const r = await readBackupFileJob(this.core.session.client, this.core.botId);
    if (seq !== this.seq || !this.data) return;
    if (r.ok !== true || r.value?.state !== 'running') {
      void this.read();
      return;
    }
    this.data = { ...this.data, job: r.value };
    this.core.session.changed();
    this.schedule();
  }

  private reread = (): Promise<void> => this.read();

  private ask(head: string, text: string[], yes: string, act: () => void): void {
    this.dialog = new Dialog([head, ''], (width) => text.flatMap((t) => (t ? wrap(t, width) : [''])), yes, () => {
      this.dialog = null;
      act();
    });
    this.core.say(null);
  }

  private askRestore(s: BotSnapshot): void {
    const taken = s.takenAt !== null ? `taken ${this.when(s.takenAt)}` : 'its time is unknown';
    this.ask('Restore a backup', [
      `Restore the backup ${s.name} on ${this.core.name}?`,
      '',
      `${this.core.name} must be in Maintenance first (its State screen); a bot that runs outside Maintenance refuses the restore and nothing changes. The restore stops the bot, replaces every server's data with the data in ${s.name} (${taken}), then starts the bot again. The data it replaces is kept as a pre-restore backup.`,
    ], 'Y Restore', () => void this.core.write({
      busy: `Starting the restore of ${s.name}.`,
      what: `the restore of ${s.name}`,
      past: 'started',
      failed: `Could not restore ${s.name}`,
      send: () => restoreBotBackup(this.core.session.client, this.core.botId, s.name),
      done: (v) => {
        if (v.state !== 'running') return `The restore of ${s.name} started; its progress shows here.`;
        if (v.name === s.name) return `A restore of ${s.name} was already running; its progress shows here.`;
        const note = sentence(v.note ?? `A restore of ${v.name ?? 'another backup'} is already running`);
        return `The restore of ${s.name} did not start. ${note} Its progress shows here.`;
      },
      reread: this.reread,
    }));
  }

  private askRestoreFile(a: FolderArchive): void {
    this.ask('Restore from an archive', [
      `Restore from the archive ${a.file} (${formatBackupSize(a.bytes)}) on ${this.core.name}?`,
      '',
      `The manager sends the archive to the bot, which checks it against its manifest and adds it as a backup, then restores it. ${this.core.name} must be in Maintenance first (its State screen); a bot that runs outside Maintenance refuses the restore once the archive is sent, and says whether it kept the archive as a backup. The restore stops the bot, replaces every server's data with the data in the archive, then starts the bot again. The data it replaces is kept as a pre-restore backup.`,
    ], 'Y Restore', () => void this.core.write({
      busy: `Starting the restore from ${a.file}.`,
      what: `the restore from ${a.file}`,
      past: 'started',
      failed: `Could not restore from ${a.file}`,
      send: () => startRestoreFromFile(this.core.session.client, this.core.botId, a.file),
      done: () => `Sending ${a.file} to the bot; it checks the archive, then restores it.`,
      reread: this.reread,
    }));
  }

  private download(s: BotSnapshot): void {
    void this.core.write({
      busy: `Starting the download of ${s.name}.`,
      what: `the download of ${s.name}`,
      past: 'started',
      failed: `Could not download ${s.name}`,
      send: () => startBackupDownload(this.core.session.client, this.core.botId, s.name),
      done: () => `Downloading ${s.name} into the manager's backups folder.`,
      reread: this.reread,
    });
  }

  private jobRuns(): boolean {
    return this.data?.job?.state === 'running';
  }

  key(input: string, key: SettingsKey): SectionExit {
    if (this.dialog) {
      const d = this.dialog;
      const out = d.key(input, key);
      if (out === 'yes') d.run();
      else if (out === 'cancel') {
        this.dialog = null;
        this.core.say('Cancelled: nothing was changed.');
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
    const rows = this.rows();
    if (rows.length === 0) return undefined;
    const at = Math.min(this.pick, rows.length - 1);
    const row = rows[at];
    if (key.upArrow) this.pick = (at + rows.length - 1) % rows.length;
    else if (key.downArrow) this.pick = (at + 1) % rows.length;
    else if (this.core.busy() || this.data?.restore?.running) return undefined;
    else if (row.kind === 'snapshot' && row.s.state === 'complete') {
      if (key.return) this.askRestore(row.s);
      else if (k === 'd' && !this.jobRuns()) this.download(row.s);
    } else if (row.kind === 'archive' && key.return && !this.jobRuns()) this.askRestoreFile(row.a);
    return undefined;
  }

  private snapshotRow(s: BotSnapshot, mark: string, width: number): string {
    if (s.state === 'damaged') return `${mark} ${s.name.padEnd(30)} damaged${s.cause ? `: ${s.cause}` : ''}`.slice(0, width);
    const taken = s.takenAt !== null ? this.when(s.takenAt) : 'time unknown';
    const test = s.test === 'passed' ? 'test passed' : s.test === 'failed' ? 'test failed' : 'not tested';
    return `${mark} ${s.name.padEnd(30)} ${taken.padEnd(24)} ${size(s.bytes).padEnd(10)} ${test}`.slice(0, width);
  }

  private archiveRow(a: FolderArchive, mark: string, width: number): string {
    const at = Date.parse(a.modifiedAt);
    return `${mark} ${a.file.padEnd(38)} ${(Number.isFinite(at) ? this.when(at) : 'time unknown').padEnd(24)} ${formatBackupSize(a.bytes)}`.slice(0, width);
  }

  view(width: number, room: number): SettingsView {
    const notice = this.core.notice ?? undefined;
    if (this.dialog) return { ...this.dialog.view(width, room), notice };
    const head = [`Backups of ${this.core.name}`, ''];
    const running = this.core.busy();
    const busyLines = running ? ['', ...wrap(running, width)] : [];
    const readKeys = ['R Read again', 'Esc Back', 'Q Quit'];
    if (this.error) return { body: [...head, ...wrap(this.error, width), ...busyLines], keys: readKeys.join('  '), notice };
    const d = this.data;
    if (!d) return { body: [...head, `Reading the backups of ${this.core.name}.`], keys: 'Esc Back  Q Quit', notice };
    if (!d.json) {
      return { body: [...head, ...wrap(`${this.core.name} keeps its data in Postgres; its backups are on the Database screen (D).`, width)], keys: readKeys.join('  '), notice };
    }
    const top: string[] = [];
    if (d.restore?.line) top.push(...wrap(d.restore.line, width), '');
    if (d.job) top.push(...wrap(jobLine(d.job), width), '');
    const rows = this.rows();
    const at = Math.min(this.pick, Math.max(rows.length - 1, 0));
    const lines: string[] = ['Backups on the bot'];
    let highlight: number | undefined;
    if (d.snapshots.length === 0) lines.push('  None yet.');
    d.snapshots.forEach((s, i) => {
      if (i === at) highlight = lines.length;
      lines.push(this.snapshotRow(s, i === at ? '>' : ' ', width));
    });
    lines.push('', 'Archives in the backups folder');
    if (d.archivesError) lines.push(...wrap(d.archivesError, width));
    else if (d.archives.length === 0) lines.push('  None. A download puts one here; an archive copied into the folder shows here too.');
    d.archives.forEach((a, i) => {
      const n = d.snapshots.length + i;
      if (n === at) highlight = lines.length;
      lines.push(this.archiveRow(a, n === at ? '>' : ' ', width));
    });
    const row = rows[at];
    const details = row?.kind === 'archive'
      ? archivePathLines(this.root, d.folder, row.a)
      : [this.root ? `Backups folder on the host: ${this.root}/${d.folder}` : `Backups folder, in the manager's data folder: ${d.folder}`];
    const below = ['', ...details.flatMap((l) => wrap(l, width)), ...d.notes.flatMap((n) => ['', ...wrap(n, width)]), ...busyLines, ...(this.reading ? ['', 'Reading the backups again.'] : [])];
    const space = Math.max(room - head.length - top.length - below.length, 3);
    const hl = highlight ?? 0;
    const first = Math.max(0, Math.min(hl - space + 1, lines.length - space));
    const blocked = !!running || !!d.restore?.running;
    const keys: string[] = [];
    if (!blocked && row?.kind === 'snapshot' && row.s.state === 'complete') keys.push('Enter Restore', ...(this.jobRuns() ? [] : ['D Download']));
    if (!blocked && row?.kind === 'archive' && !this.jobRuns()) keys.push('Enter Restore from it');
    if (rows.length > 1) keys.push('Up/Down Pick');
    return {
      body: [...head, ...top, ...lines.slice(first, first + space), ...below],
      highlight: highlight === undefined ? undefined : head.length + top.length + highlight - first,
      keys: [...keys, ...readKeys].join('  '),
      notice,
    };
  }
}
