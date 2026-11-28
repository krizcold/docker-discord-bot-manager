/**
 * A files bot's own backups as archives in the manager's backups folder (webui-rework M7 decisions 11 to 13): the
 * folder `<data>/backups/<botId>/bot-backups`, its listing, and two jobs, one per bot at a time. A download runs
 * `smdb backups export <name>` in the bot's app container, writes stdout to `<name>.tar.gz.part`, and keeps it as
 * `<name>.tar.gz` with a `.sha256` file only when the bytes it wrote hash to the sha the bot printed. A restore from a
 * file streams an archive of the folder into `smdb backups restore-file` on stdin.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { startProcess } from '../docker/processStart';
import * as containerManager from '../docker/containerManager';
import { CONSOLE_STDOUT_MAX, ConsoleExit, consoleArgv, readBody, readEnvelope, runConsoleVerb, verbWordRefusal } from './botConsole';

export const BOT_BACKUPS_FOLDER = 'bot-backups';
/** The bot's own margin under its snapshots (snapshotTake.ts:25), kept free here too. */
export const FREE_MARGIN_BYTES = 256 * 1024 * 1024;
/** The bot's smdb gives up after 10 minutes without a byte; the manager waits a minute longer, so the bot's answer comes first. */
export const TRANSFER_IDLE_MS = 11 * 60_000;
export const LIST_READ_MS = 30_000;

const ARCHIVE_SUFFIX = '.tar.gz';
const PART_SUFFIX = '.part';
const ARCHIVE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/;
const STDERR_MAX = 64 * 1024;

export function botBackupsDir(botId: string): string {
  return path.join(process.env.DATA_DIR || '/data/data', 'backups', botId, BOT_BACKUPS_FOLDER);
}

/** The folder as the manager's data folder names it, for texts; the terminal turns it into the host path. */
export function botBackupsFolderText(botId: string): string {
  return `backups/${botId}/${BOT_BACKUPS_FOLDER}`;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const errCode = (err: unknown) => ((err as NodeJS.ErrnoException)?.code || errText(err));
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function sizeText(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} bytes`;
}

/** The free bytes of a folder's file system; null when it cannot be read. */
export const freeSpace = {
  async of(dir: string): Promise<number | null> {
    try {
      const s = await fs.promises.statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  },
};

export interface ArchiveEntry {
  file: string;
  bytes: number;
  modifiedAt: string;
  /** The sha256 its `.sha256` file names for it; null when there is none or it does not read as one. */
  sha256: string | null;
}

function readShaFile(dir: string, file: string): string | null {
  try {
    const text = fs.readFileSync(path.join(dir, `${file}.sha256`), 'utf8');
    const m = /^([0-9a-f]{64}) [ *](.+)\n?$/.exec(text);
    return m && m[2] === file ? m[1] : null;
  } catch {
    return null;
  }
}

/** The archives in the bot's folder: regular files named `<name>.tar.gz`, newest first. */
export function listArchives(botId: string): { ok: true; archives: ArchiveEntry[] } | { ok: false; error: string } {
  const dir = botBackupsDir(botId);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (errCode(err) === 'ENOENT') return { ok: true, archives: [] };
    return { ok: false, error: `The folder ${botBackupsFolderText(botId)} could not be read (${errCode(err)})` };
  }
  const archives: ArchiveEntry[] = [];
  for (const file of names) {
    if (!ARCHIVE_RE.test(file)) continue;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(dir, file));
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    archives.push({ file, bytes: st.size, modifiedAt: st.mtime.toISOString(), sha256: readShaFile(dir, file) });
  }
  archives.sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : a.modifiedAt > b.modifiedAt ? -1 : a.file.localeCompare(b.file)));
  return { ok: true, archives };
}

export type FileJobKind = 'download' | 'restore-file';
export type FileJobState = 'running' | 'done' | 'failed' | 'unconfirmed';

export interface FileJob {
  kind: FileJobKind;
  /** The backup's name for a download, the archive's file name for a restore from a file. */
  name: string;
  file: string;
  state: FileJobState;
  startedAt: string;
  endedAt: string | null;
  /** Bytes written to the folder (download) or sent to the bot (restore from a file) so far. */
  bytes: number;
  total: number | null;
  text: string;
}

export interface BotTarget {
  botId: string;
  botName: string;
  container: string;
  command: string[];
}

export interface StartAnswer {
  status: number;
  body: Record<string, unknown>;
}

const jobs = new Map<string, FileJob>();
const runs = new Map<string, Promise<void>>();
const starting = new Set<string>();

export function fileJob(botId: string): FileJob | null {
  const j = jobs.get(botId);
  return j ? { ...j } : null;
}

/** The running job's end; resolves at once when none runs. */
export function jobSettled(botId: string): Promise<void> {
  return runs.get(botId) ?? Promise.resolve();
}

function busyText(botId: string): string | null {
  if (starting.has(botId)) return 'Another download or restore from a file is starting for this bot; wait for it to end.';
  const j = jobs.get(botId);
  if (j?.state !== 'running') return null;
  return j.kind === 'download'
    ? `The download of ${j.name} is still running for this bot; wait for it to end.`
    : `The restore from ${j.file} is still being sent to this bot; wait for it to end.`;
}

const refusal = (status: number, error: string): StartAnswer => ({ status, body: { success: false, error } });

function log(t: BotTarget, action: string, what: string): void {
  console.log(`[Settings] ${t.botName} ${action}: ${what}`);
}

function end(t: BotTarget, job: FileJob, state: Exclude<FileJobState, 'running'>, text: string): void {
  job.state = state;
  job.text = text;
  job.endedAt = new Date().toISOString();
  log(t, job.kind === 'download' ? 'backup-download' : 'backup-restore-file', state === 'done' ? 'done' : state === 'failed' ? `failed (${text})` : `can't confirm (${text})`);
}

function launch(t: BotTarget, job: FileJob, work: () => Promise<void>): StartAnswer {
  jobs.set(t.botId, job);
  const run = work().catch(err => {
    if (job.state === 'running') end(t, job, job.kind === 'download' ? 'failed' : 'unconfirmed', `the job stopped (${errText(err)})`);
  }).finally(() => runs.delete(t.botId));
  runs.set(t.botId, run);
  return { status: 200, body: { success: true, job: { ...job } } };
}

function syncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* a folder sync is not supported on every platform */ }
}

/** Removes every `.part` file of the folder; the names it could not remove, with why. */
function removeParts(dir: string): string[] {
  const left: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return left; }
  for (const file of names) {
    if (!file.endsWith(PART_SUFFIX)) continue;
    try {
      fs.rmSync(path.join(dir, file), { force: true });
    } catch (err) {
      left.push(`${file} (${errCode(err)})`);
    }
  }
  return left;
}

interface SnapshotRow { name?: unknown; state?: unknown; bytes?: unknown; cause?: unknown }

/** POST settings/backups/download: checks, then starts the download job. Every refusal copies nothing. */
export async function startDownload(t: BotTarget, name: unknown): Promise<StartAnswer> {
  if (containerManager.isShuttingDown()) return refusal(503, containerManager.SHUTDOWN_REFUSAL);
  const word = verbWordRefusal('name', name);
  if (word) return refusal(400, `${word}. Nothing was copied.`);
  const snap = name as string;
  if (!ARCHIVE_RE.test(`${snap}${ARCHIVE_SUFFIX}`)) return refusal(400, `${snap} is not a backup name. Nothing was copied.`);
  const busy = busyText(t.botId);
  if (busy) return refusal(409, busy);
  starting.add(t.botId);
  try {
    const listed = await runConsoleVerb({ container: t.container, command: t.command, verb: ['backups', 'list', '--json'], timeoutMs: LIST_READ_MS });
    const read = readBody(listed, LIST_READ_MS);
    if (read.kind === 'outdated') return refusal(409, "This bot's version has no backups yet; update the bot.");
    if (read.kind !== 'done') return refusal(502, `The bot's backups could not be read: ${'error' in read ? read.error : 'no answer'}. Nothing was copied.`);
    if (read.body.json === false) return refusal(409, `${t.botName} keeps its data in Postgres; its backups are on the Database screen (D).`);
    const rows = Array.isArray(read.body.snapshots) ? (read.body.snapshots as SnapshotRow[]) : [];
    const row = rows.find(r => isObject(r) && r.name === snap);
    if (!row) return refusal(404, `The bot has no backup named ${snap}. Nothing was copied.`);
    if (row.state !== 'complete' || typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 0) {
      const cause = typeof row.cause === 'string' && row.cause ? ` (${row.cause})` : '';
      return refusal(409, `The backup ${snap} is damaged on the bot${cause}, so it cannot be downloaded. Nothing was copied.`);
    }
    const dir = botBackupsDir(t.botId);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      return refusal(500, `The folder ${botBackupsFolderText(t.botId)} could not be made (${errCode(err)}). Nothing was copied.`);
    }
    const left = removeParts(dir);
    if (left.length) return refusal(500, `A leftover partial download could not be removed: ${left.join(', ')}. Nothing was copied; remove it, then download again.`);
    const free = await freeSpace.of(dir);
    const need = row.bytes + FREE_MARGIN_BYTES;
    if (free === null) {
      return refusal(503, `The free disk space under the manager's data folder can't be read, so the download of ${snap} did not start (the backup is ${sizeText(row.bytes)} and could fill that disk). Nothing was copied.`);
    }
    if (free < need) {
      return refusal(507, `Not enough free disk space for ${snap}: ${sizeText(free)} free under the manager's data folder, and the download needs ${sizeText(need)} (the backup's ${sizeText(row.bytes)} and 256 MiB kept free). Nothing was copied.`);
    }
    const job: FileJob = {
      kind: 'download', name: snap, file: `${snap}${ARCHIVE_SUFFIX}`, state: 'running', startedAt: new Date().toISOString(),
      endedAt: null, bytes: 0, total: row.bytes, text: `Downloading ${snap}.`,
    };
    return launch(t, job, () => runDownload(t, job, dir));
  } finally {
    starting.delete(t.botId);
  }
}

interface Streamed { code: number | null; stderr: string; timedOut: boolean; startError?: string; writeError?: string }

function lastJsonLine(text: string): Record<string, unknown> | null {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const v = JSON.parse(lines[i]);
      return isObject(v) ? v : null;
    } catch {
      return null;
    }
  }
  return null;
}

function smdbReason(stderr: string): string | null {
  const own = stderr.split('\n').map(l => l.trim()).filter(l => l.startsWith('smdb: '));
  return own.length ? own[own.length - 1].slice('smdb: '.length) : null;
}

/** Runs the export with its stdout written to `part`, hashing what is written. */
function streamExport(t: BotTarget, job: FileJob, part: string, hash: ReturnType<typeof createHash>): Promise<Streamed> {
  return new Promise(resolve => {
    let out: fs.WriteStream;
    try {
      out = fs.createWriteStream(part, { flags: 'wx', mode: 0o600 });
    } catch (err) {
      resolve({ code: null, stderr: '', timedOut: false, writeError: errCode(err) });
      return;
    }
    const started = startProcess('docker', consoleArgv({ container: t.container, command: t.command, verb: ['backups', 'export', job.name] }));
    if (!started.child) {
      out.destroy();
      resolve({ code: null, stderr: '', timedOut: false, startError: started.error });
      return;
    }
    const child = started.child;
    let stderr = '';
    let timedOut = false;
    let writeError: string | undefined;
    let idle: NodeJS.Timeout;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, TRANSFER_IDLE_MS);
    };
    arm();
    out.on('error', err => {
      if (writeError) return;
      writeError = errCode(err);
      child.kill('SIGKILL');
      // An errored stream emits no 'drain'; a stdout left paused never ends, and 'close' never comes.
      child.stdout?.resume();
    });
    child.stdout?.on('data', (d: Buffer | string) => {
      if (writeError) return;
      const buf = typeof d === 'string' ? Buffer.from(d) : d;
      arm();
      hash.update(buf);
      job.bytes += buf.length;
      if (!out.write(buf)) {
        child.stdout?.pause();
        out.once('drain', () => child.stdout?.resume());
      }
    });
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr += String(d);
      if (stderr.length > STDERR_MAX) stderr = stderr.slice(-STDERR_MAX);
    });
    let settled = false;
    const finish = (code: number | null, startError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      const done = () => resolve({ code, stderr, timedOut, ...(startError ? { startError } : {}), ...(writeError ? { writeError } : {}) });
      if (writeError || out.destroyed) {
        out.destroy();
        done();
        return;
      }
      out.end(() => done());
    };
    child.on('error', err => finish(null, err.message));
    child.on('close', code => finish(code));
  });
}

function downloadFault(s: Streamed, written: number): string {
  if (s.startError) return `the export could not start (${s.startError})`;
  if (s.writeError) return `the file could not be written in the manager's data folder (${s.writeError})`;
  if (s.timedOut) return `the bot sent nothing for ${Math.round(TRANSFER_IDLE_MS / 60_000)} minutes, so the download was stopped after ${sizeText(written)}`;
  if (s.code === 2 && /unknown command/.test(s.stderr)) return "this bot's version cannot send a backup as an archive yet; update the bot";
  const tail = lastJsonLine(s.stderr);
  const why = smdbReason(s.stderr);
  if (tail && typeof tail.status === 'number') {
    const body = isObject(tail.body) ? tail.body : null;
    const error = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${tail.status}`;
    return `the bot did not send it: ${error}`;
  }
  if (tail && tail.status === null) return `the archive stream was cut after ${sizeText(written)}${why ? ` (${why})` : ''}`;
  return `the export ended with exit code ${s.code ?? 'none'}${why ? ` (${why})` : ''}`;
}

async function runDownload(t: BotTarget, job: FileJob, dir: string): Promise<void> {
  const part = path.join(dir, `${job.file}${PART_SUFFIX}`);
  const final = path.join(dir, job.file);
  const shaFile = `${final}.sha256`;
  const hash = createHash('sha256');
  const streamed = await streamExport(t, job, part, hash);
  const discard = (why: string) => {
    let text = `The download of ${job.name} failed: ${why}. Nothing was kept`;
    try {
      fs.rmSync(part, { force: true });
      text += '.';
    } catch (err) {
      text += `, but the partial file ${path.basename(part)} could not be removed (${errCode(err)}); the next download removes it.`;
    }
    end(t, job, 'failed', text);
  };
  if (streamed.code !== 0 || streamed.startError || streamed.writeError || streamed.timedOut) return discard(downloadFault(streamed, job.bytes));
  const ours = hash.digest('hex');
  const said = lastJsonLine(streamed.stderr);
  const sha = said && typeof said.sha256 === 'string' && /^[0-9a-f]{64}$/.test(said.sha256) ? said.sha256 : null;
  const bytes = said && typeof said.bytes === 'number' ? said.bytes : null;
  if (!sha || bytes === null) return discard('the bot named no sha256 for the archive, so it cannot be checked');
  try {
    const fd = fs.openSync(part, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (err) {
    return discard(`the file could not be synced to disk (${errCode(err)})`);
  }
  let size: number;
  try {
    size = fs.statSync(part).size;
  } catch (err) {
    return discard(`the file could not be read back (${errCode(err)})`);
  }
  if (bytes !== job.bytes || size !== job.bytes) return discard(`the bot sent ${sizeText(bytes)}, and ${sizeText(size)} reached the file`);
  if (sha !== ours) return discard("the archive's sha256 differs from the one the bot computed while sending it");
  try {
    fs.rmSync(shaFile, { force: true });
    fs.renameSync(part, final);
    syncDir(dir);
  } catch (err) {
    return discard(`the file could not be put in place (${errCode(err)})`);
  }
  const placed = `Downloaded ${job.name} as ${job.file} (${sizeText(size)}) in the manager's ${botBackupsFolderText(t.botId)} folder`;
  const shaPart = `${shaFile}${PART_SUFFIX}`;
  try {
    const fd = fs.openSync(shaPart, 'w', 0o600);
    try {
      fs.writeSync(fd, `${ours}  ${job.file}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(shaPart, shaFile);
    syncDir(dir);
  } catch (err) {
    try { fs.rmSync(shaPart, { force: true }); } catch { /* the next download removes it */ }
    end(t, job, 'done', `${placed}; its sha256 matched the bot's, but ${path.basename(shaFile)} could not be written (${errCode(err)}). The sha256 is ${ours}.`);
    return;
  }
  end(t, job, 'done', `${placed}, with its sha256 in ${path.basename(shaFile)}; it matched the bot's.`);
}

/** POST settings/backups/restore-file: checks the archive in the folder, then starts sending it to the bot. */
export function startRestoreFile(t: BotTarget, file: unknown): StartAnswer {
  if (containerManager.isShuttingDown()) return refusal(503, containerManager.SHUTDOWN_REFUSAL);
  if (typeof file !== 'string' || !ARCHIVE_RE.test(file) || file.includes('..')) {
    return refusal(400, `file must name an archive (<name>.tar.gz) in the ${botBackupsFolderText(t.botId)} folder. Nothing was restored.`);
  }
  const busy = busyText(t.botId);
  if (busy) return refusal(409, busy);
  const p = path.join(botBackupsDir(t.botId), file);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return refusal(404, `There is no archive named ${file} in the ${botBackupsFolderText(t.botId)} folder. Nothing was restored.`);
  }
  if (!st.isFile()) return refusal(404, `${file} in the ${botBackupsFolderText(t.botId)} folder is not a regular file. Nothing was restored.`);
  const job: FileJob = {
    kind: 'restore-file', name: file, file, state: 'running', startedAt: new Date().toISOString(),
    endedAt: null, bytes: 0, total: st.size, text: `Sending ${file} to the bot.`,
  };
  return launch(t, job, () => runRestoreFile(t, job, p));
}

function sendArchive(t: BotTarget, job: FileJob, p: string): Promise<ConsoleExit & { readError?: string }> {
  return new Promise(resolve => {
    const started = startProcess('docker', ['exec', '-i', t.container, ...t.command, 'backups', 'restore-file']);
    if (!started.child) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, capped: false, startError: started.error });
      return;
    }
    const child = started.child;
    const out: Buffer[] = [];
    let outSize = 0;
    let stderr = '';
    let timedOut = false;
    let capped = false;
    let readError: string | undefined;
    let idle: NodeJS.Timeout;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, TRANSFER_IDLE_MS);
    };
    arm();
    const input = fs.createReadStream(p);
    input.on('data', (d: Buffer | string) => {
      job.bytes += typeof d === 'string' ? Buffer.byteLength(d) : d.length;
      arm();
    });
    input.on('error', err => {
      readError = errCode(err);
      child.kill('SIGKILL');
    });
    child.stdin?.on('error', () => { /* the child's exit reports the outcome */ });
    if (child.stdin) input.pipe(child.stdin);
    else input.destroy();
    child.stdout?.on('data', (d: Buffer | string) => {
      if (capped) return;
      const buf = typeof d === 'string' ? Buffer.from(d) : d;
      arm();
      outSize += buf.length;
      if (outSize > CONSOLE_STDOUT_MAX) {
        capped = true;
        child.kill('SIGKILL');
        return;
      }
      out.push(buf);
    });
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr += String(d);
      if (stderr.length > STDERR_MAX) stderr = stderr.slice(-STDERR_MAX);
    });
    let settled = false;
    const finish = (code: number | null, startError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      input.destroy();
      resolve({
        code, stdout: Buffer.concat(out).toString('utf8'), stderr, timedOut, capped,
        ...(startError ? { startError } : {}), ...(readError ? { readError } : {}),
      });
    };
    child.on('error', err => finish(null, err.message));
    child.on('close', code => finish(code));
  });
}

async function runRestoreFile(t: BotTarget, job: FileJob, p: string): Promise<void> {
  const exit = await sendArchive(t, job, p);
  const unconfirmed = (why: string) =>
    end(t, job, 'unconfirmed', `Can't confirm whether the restore from ${job.file} started: ${why}. Read the backups again to see what the bot shows.`);
  if (exit.readError) return unconfirmed(`the archive could not be read in the manager's data folder after ${sizeText(job.bytes)} were sent (${exit.readError})`);
  const outcome = readEnvelope(exit, TRANSFER_IDLE_MS);
  if (outcome.kind === 'done') {
    const imported = typeof outcome.body.imported === 'string' ? outcome.body.imported : null;
    const reused = outcome.body.reused === true ? ' (the same backup was already on the bot)' : '';
    end(t, job, 'done', imported
      ? `The bot took ${job.file} as the backup ${imported}${reused} and started its restore.`
      : `The bot took ${job.file} and started its restore.`);
  } else if (outcome.kind === 'refused') {
    end(t, job, 'failed', `The bot refused ${job.file}: ${outcome.error}`);
  } else if (outcome.kind === 'outdated') {
    end(t, job, 'failed', "This bot's version cannot restore from a file yet; update the bot. Nothing was restored.");
  } else {
    unconfirmed(outcome.error);
  }
}
