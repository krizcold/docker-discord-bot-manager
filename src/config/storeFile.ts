/**
 * Existence and incident-copy helpers shared by the manager's stores. A store
 * file is absent only when lstat answers ENOENT; any other error (a permission
 * or antivirus lock, a disk error, a non-file at the path) means the store is
 * broken: it may hold data, so nothing may be written over it.
 */

import * as fs from 'fs';
import * as path from 'path';

export type StoreFileState =
  | { kind: 'absent' }
  | { kind: 'present' }
  | { kind: 'broken'; error: string };

export function storeFileState(filePath: string): StoreFileState {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile()) return { kind: 'broken', error: `${path.basename(filePath)} is not a regular file` };
    return { kind: 'present' };
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'broken', error: `${path.basename(filePath)} cannot be checked (${error?.code || error?.message || error})` };
  }
}

/** `beforeWrite` refuses by a throw. Whatever writes a bot's storage.json or configFiles.json, or puts one back, calls it right before the write. */
export const botStores: { beforeWrite: (botId: string) => void } = { beforeWrite: () => {} };

const COPY_INFIX = '.corrupt-';

/** The incident copies kept beside a store, oldest first (basenames). */
export function listCorruptCopies(filePath: string): string[] {
  const base = path.basename(filePath) + COPY_INFIX;
  try {
    return fs.readdirSync(path.dirname(filePath)).filter(n => n.startsWith(base)).sort();
  } catch {
    return [];
  }
}

const lastIncidentCopy = new Map<string, string | null>();

/**
 * Keep a timestamped copy of a damaged store, one per incident: a copy is
 * skipped only when the newest existing one holds the same bytes, so loads
 * that run continuously do not pile up duplicates, and an earlier incident's
 * copy is never replaced or removed. Returns the copy's basename, the existing
 * identical copy's basename, or null when the bytes could not be copied.
 */
export function preserveCorruptCopy(filePath: string): string | null {
  const copy = takeCorruptCopy(filePath);
  lastIncidentCopy.set(path.resolve(filePath), copy);
  return copy;
}

function takeCorruptCopy(filePath: string): string | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  const copies = listCorruptCopies(filePath);
  const newest = copies[copies.length - 1];
  if (newest) {
    try {
      if (fs.readFileSync(path.join(path.dirname(filePath), newest)).equals(bytes)) return newest;
    } catch { /* unreadable copy: take a fresh one */ }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let name = path.basename(filePath) + COPY_INFIX + stamp;
  for (let n = 1; copies.includes(name) || fs.existsSync(path.join(path.dirname(filePath), name)); n++) {
    name = `${path.basename(filePath)}${COPY_INFIX}${stamp}-${n}`;
  }
  try {
    writeFileAtomic(path.join(path.dirname(filePath), name), bytes, 0o600);
    return name;
  } catch {
    return null;
  }
}

/**
 * Sentence fragment naming where the damaged bytes are, true to what happened:
 * only the copy the latest failing load of this file produced is named, never
 * an earlier incident's copy of other bytes.
 */
export function corruptCopyNote(filePath: string): string {
  const copy = lastIncidentCopy.get(path.resolve(filePath));
  if (!copy) return `no copy of the current ${path.basename(filePath)} could be kept`;
  return `the damaged bytes are kept beside it as ${copy}`;
}

/**
 * Flush a file ('r+') or a folder ('r') to disk without holding the manager's thread while the disk takes it. A file
 * opens 'r+': Windows refuses to flush a handle opened read-only.
 */
export async function flushPath(target: string, flags: 'r' | 'r+'): Promise<void> {
  const handle = await fs.promises.open(target, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Run the steps that write tmp and rename it over its target. When a step
 * throws, tmp is removed (it may hold a second copy of secrets) and the step's
 * error is rethrown; a failed removal is logged, never thrown over it.
 */
function replaceViaTmp(tmp: string, steps: () => void): void {
  try {
    steps();
  } catch (err) {
    removeTmp(tmp);
    throw err;
  }
}

function removeTmp(tmp: string): void {
  try {
    fs.unlinkSync(tmp);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') console.error(`[Files] Could not remove ${tmp} after a failed write: ${err}`);
  }
}

/** Flush tmp's text, owner and mode to the disk: a rename can reach the disk before the text of the file it names. */
function flushTmp(tmp: string): void {
  const fd = fs.openSync(tmp, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** What a filesystem that has no flush of a folder answers. */
const NO_FOLDER_FLUSH = ['EINVAL', 'EPERM', 'ENOTSUP', 'ENOSYS'];

function orNoFolderFlush<T>(step: () => T): T | null {
  try {
    return step();
  } catch (err: any) {
    if (NO_FOLDER_FLUSH.includes(err?.code)) return null;
    throw err;
  }
}

/**
 * Rename a flushed tmp over its target and flush the folder, which holds the
 * rename. It throws only while the target is as it was: the folder is opened
 * before the rename, and after the rename the write has succeeded, so a folder
 * that cannot be flushed is logged. Windows cannot flush a folder.
 */
function putInPlace(tmp: string, target: string): void {
  const folder = process.platform === 'win32' ? null : orNoFolderFlush(() => fs.openSync(path.dirname(target), 'r'));
  try {
    fs.renameSync(tmp, target);
    if (folder !== null) flushFolder(folder, target);
  } finally {
    if (folder !== null) closeFolder(folder);
  }
}

function flushFolder(folder: number, target: string): void {
  try {
    orNoFolderFlush(() => fs.fsyncSync(folder));
  } catch (err: any) {
    console.warn(`[Store] ${path.basename(target)} was written, but its folder could not be flushed (${err?.code || err}): a power cut right now could lose a new file or bring back the text from before.`);
  }
}

function closeFolder(folder: number): void {
  try {
    fs.closeSync(folder);
  } catch { /* nothing was written through it, and an error here would hide how the rename ended */ }
}

/**
 * mkdir -p that flushes the entry of each level it makes in the folder above,
 * from the outermost level inward. When it throws, the levels it made are
 * removed, so the next call makes and flushes them again.
 */
export function makeFolder(dir: string, mode?: number): void {
  const missing = process.platform === 'win32' ? [] : missingLevels(dir);
  try {
    fs.mkdirSync(dir, { recursive: true, mode });
    for (const level of missing) flushEntryOf(level);
  } catch (err) {
    for (const level of missing.reverse()) {
      try {
        fs.rmdirSync(level);
      } catch { /* never made, or no longer empty */ }
    }
    throw err;
  }
}

function missingLevels(dir: string): string[] {
  const missing: string[] = [];
  for (let at = path.resolve(dir); at !== path.dirname(at) && !fs.existsSync(at); at = path.dirname(at)) missing.unshift(at);
  return missing;
}

function flushEntryOf(folder: string): void {
  const above = orNoFolderFlush(() => fs.openSync(path.dirname(folder), 'r'));
  if (above === null) return;
  try {
    orNoFolderFlush(() => fs.fsyncSync(above));
  } finally {
    closeFolder(above);
  }
}

/**
 * Atomic write: a fresh temp file, flushed to the disk, then renamed over the
 * target. An error means that the target is as it was. A stale tmp is removed
 * first: writing into it would keep its mode and follow it if it is a link.
 * With mode, the tmp is chmodded before the rename, past the umask.
 */
export function writeFileAtomic(filePath: string, data: string | Buffer, mode?: number): void {
  makeFolder(path.dirname(filePath));
  const tmp = `${filePath}.tmp`;
  replaceViaTmp(tmp, () => {
    try {
      fs.unlinkSync(tmp);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    fs.writeFileSync(tmp, data, mode === undefined ? { flag: 'wx' } : { flag: 'wx', mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    flushTmp(tmp);
    putInPlace(tmp, filePath);
  });
}

/**
 * Reads a file and answers the call that puts it back as it is now: `write` with its bytes, or no file when there is
 * none. That call throws only while the file is as it found it.
 */
export function snapshotFile(filePath: string, write: (bytes: Buffer) => void): () => void {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
    return () => fs.rmSync(filePath, { force: true });
  }
  return () => write(bytes);
}

/**
 * Replace a file whole (tmp plus rename) and keep the replaced file's owner,
 * so a root manager never takes a file away from the account that reads it.
 * The tmp file gets the owner and mode before the rename, so no moment leaves
 * the target root-owned. A symlinked path is written through to its target.
 * mode is the result's mode; omitted, the old file's mode carries over. A mode
 * that cannot be set and an owner that cannot be kept are both logged.
 */
export function writeFileKeepingOwner(filePath: string, data: string, mode?: number): void {
  stageFileKeepingOwner(filePath, data, mode).put();
}

/** A file's new text, whole and flushed to the disk beside it: `put` renames it into place, `drop` removes it. */
export interface StagedFile { put(): void; drop(): void }

/** The first half of writeFileKeepingOwner: everything that needs disk space, with the target untouched. */
export function stageFileKeepingOwner(filePath: string, data: string, mode?: number): StagedFile {
  let target = filePath;
  let before: fs.Stats | null = null;
  try {
    const link = fs.lstatSync(filePath);
    if (link.isSymbolicLink()) target = fs.realpathSync(filePath);
    before = link.isSymbolicLink() ? fs.statSync(target) : link;
  } catch { /* a new file keeps the default owner */ }
  const finalMode = mode ?? (before ? before.mode & 0o7777 : undefined);
  const tmp = `${target}.tmp`;
  replaceViaTmp(tmp, () => {
    fs.writeFileSync(tmp, data, finalMode === undefined ? undefined : { mode: finalMode });
    if (before) {
      try {
        fs.chownSync(tmp, before.uid, before.gid);
      } catch (err) {
        console.warn(`[Files] Could not keep the owner ${before.uid}:${before.gid} of ${target}: ${err}`);
      }
    }
    if (finalMode !== undefined) {
      try {
        fs.chmodSync(tmp, finalMode);
      } catch (err) {
        console.warn(`[Files] Could not set mode ${finalMode.toString(8)} on ${target}: ${err}`);
      }
    }
    flushTmp(tmp);
  });
  return { put: () => replaceViaTmp(tmp, () => putInPlace(tmp, target)), drop: () => removeTmp(tmp) };
}
