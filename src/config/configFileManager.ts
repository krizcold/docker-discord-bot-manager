/**
 * Config File Manager
 * Stores per-bot config files (e.g. config.json, config.yml) the user supplies
 * in the install wizard for bots that are configured by a file rather than env.
 * Bodies are encrypted at rest (they may contain tokens) and delivered at deploy
 * time as bind-mounted files under /DATA/AppData/<app>/config.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { getEnvPath } from '../git/repoManager';
import { encrypt, decryptOrNull, fingerprint } from '../env/manager';
import { botStores, storeFileState, preserveCorruptCopy, makeFolder, snapshotFile, writeFileAtomic } from './storeFile';

export interface BotConfigFile {
  path: string;       // in-container mount path, e.g. /app/config.json
  body: string;       // verbatim file contents
  readOnly?: boolean; // true mounts the file read-only, false writable; unset keeps the mode of a bind the repo compose declares, and a bind the manager adds is read-only
  enabled?: boolean;  // default true; false = keep the user's choice but do not deliver/override (bot uses its baked-in copy)
  defaultHash?: string; // textHash of the repository's text the wizard or editor offered for this path
}

interface ConfigFileStorage {
  files: Array<{ path: string; body: string; readOnly?: boolean; enabled?: boolean; defaultHash?: string }>;   // body encrypted
}

export function textHash(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

/** True while a stored file still holds the text the repository offered for it. */
export function isRepoText(f: BotConfigFile): boolean {
  return !!f.defaultHash && f.defaultHash === textHash(f.body);
}

function offeredHash(hash: unknown): { defaultHash?: string } {
  return typeof hash === 'string' && hash ? { defaultHash: hash } : {};
}

/** The operator's Writable choice, kept only when it is one: anything else stays unset. */
function writableChoice(f: { readOnly?: unknown }): { readOnly?: boolean } {
  return typeof f.readOnly === 'boolean' ? { readOnly: f.readOnly } : {};
}

function storageFile(botId: string): string {
  return path.join(getEnvPath(botId), 'configFiles.json');
}

/** True when the bot has a config-file store on disk, empty or not. */
export function hasConfigStore(botId: string): boolean {
  return fs.existsSync(storageFile(botId));
}

/**
 * Load the store. Only a definitely missing file (ENOENT) is legitimately
 * empty; a file that cannot be checked, read, parsed, or does not have the
 * store's shape is reported corrupt (with a timestamped copy kept beside it)
 * so delivery and saves refuse instead of writing nothing over the bot's real
 * configs or overwriting the only copy of the ciphertext.
 */
function load(botId: string): { storage: ConfigFileStorage; corrupt: boolean } {
  const p = storageFile(botId);
  const state = storeFileState(p);
  if (state.kind === 'broken') {
    console.error(`[ConfigFiles] Failed to load for bot ${botId}: ${state.error}`);
    return { storage: { files: [] }, corrupt: true };
  }
  try {
    if (state.kind === 'present') {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || !Array.isArray(parsed.files)
        || !parsed.files.every((f: unknown) => !!f && typeof f === 'object'
          && typeof (f as { path?: unknown }).path === 'string'
          && typeof (f as { body?: unknown }).body === 'string')) {
        throw new Error('configFiles.json is not a config-file store');
      }
      return { storage: { files: parsed.files }, corrupt: false };
    }
  } catch (error) {
    console.error(`[ConfigFiles] Failed to load for bot ${botId}:`, error);
    preserveCorruptCopy(p);
    return { storage: { files: [] }, corrupt: true };
  }
  return { storage: { files: [] }, corrupt: false };
}

/**
 * Get a bot's config files with per-file health: bodies whose stored ciphertext
 * no longer decrypts are reported by mount path instead of silently reading as
 * ''. Delivery refuses on those; the editor renders '' and offers re-entry.
 */
export function getConfigFilesWithStatus(botId: string): { files: BotConfigFile[]; undecryptable: string[]; corrupt: boolean } {
  const { storage, corrupt } = load(botId);
  const undecryptable: string[] = [];
  const files = storage.files.map(f => {
    const body = decryptOrNull(f.body);
    if (body === null) undecryptable.push(f.path);
    return { path: f.path, body: body ?? '', ...writableChoice(f), enabled: f.enabled !== false, ...offeredHash(f.defaultHash) };
  });
  return { files, undecryptable, corrupt };
}

/** The fingerprint of the paths and texts of these files; null for none. */
export function fingerprintOf(files: BotConfigFile[]): string | null {
  if (files.length === 0) return null;
  return fingerprint(JSON.stringify(files.map(f => [f.path, f.body]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

/** The fingerprint of the stored files that are on; null when none is, or when the store or one of them does not read, so that none can be delivered. */
export function filesFingerprint(botId: string): string | null {
  const { files, undecryptable, corrupt } = getConfigFilesWithStatus(botId);
  const on = files.filter(f => f.enabled !== false);
  if (corrupt || on.some(f => undecryptable.includes(f.path))) return null;
  return fingerprintOf(on);
}

/**
 * Get a bot's config files with decrypted bodies (tolerant: an undecryptable
 * body reads as '' so the editor can render and offer re-entry).
 */
export function getConfigFiles(botId: string): BotConfigFile[] {
  return getConfigFilesWithStatus(botId).files;
}

/**
 * Get a bot's config files for DELIVERY (writing real files to disk / binding
 * them over the bot's configs). Throws on a corrupt store or an undecryptable
 * ENABLED body: delivering an empty file over the bot's real config is worse
 * than refusing the operation.
 */
export function getConfigFilesStrict(botId: string): BotConfigFile[] {
  const { files, undecryptable, corrupt } = getConfigFilesWithStatus(botId);
  if (corrupt) {
    throw new Error(`The config-file store for bot ${botId} cannot be read (a copy of the damaged file is kept beside it as configFiles.json.corrupt-<time> when it could be read), so its files cannot be delivered. Repair or replace configFiles.json, or delete it to deliberately start with an empty store and re-enter the files.`);
  }
  const blocking = files.filter(f => f.enabled !== false && undecryptable.includes(f.path)).map(f => f.path);
  if (blocking.length > 0) {
    throw new Error(`Stored config file bodies no longer decrypt (${blocking.join(', ')}), so they cannot be delivered. Re-enter them in the config editor, or restore the original encryption key.`);
  }
  return files;
}

/**
 * Replace a bot's config files. Empty paths or non-string bodies are dropped.
 * Refuses on a corrupt store: a save would atomically replace it with a valid
 * store, disarming the corrupt refusal and destroying the preserved ciphertext's
 * only healthy sibling. The remedy is deliberate: repair/replace the file, or
 * delete it to start empty on purpose. A file sent without a defaultHash keeps
 * the one stored for its path.
 */
export function setConfigFiles(botId: string, files: BotConfigFile[]): void {
  const current = loadToChange(botId);

  const envPath = getEnvPath(botId);
  makeFolder(envPath);

  // An undecryptable stored body must survive saves that do not deliberately
  // replace it: the editor renders it as '' (and drops emptied rows), so a
  // zero-edit save would otherwise destroy the ciphertext's only home while a
  // restored key could still recover it. A non-empty incoming body is a real
  // re-entry and wins; removing such an entry entirely is a deliberate
  // operator file action (delete configFiles.json).
  const broken = new Map(current.files.filter(f => decryptOrNull(f.body) === null).map(f => [f.path, f]));

  const offered = new Map(current.files.map(f => [f.path, f.defaultHash]));

  const nextFiles = (files || [])
    .filter(f => f && typeof f.path === 'string' && f.path.trim() && typeof f.body === 'string')
    .map(f => {
      const p = f.path.trim();
      const keep = f.body === '' ? broken.get(p) : undefined;
      return { path: p, body: keep ? keep.body : encrypt(f.body), ...writableChoice(f), enabled: f.enabled !== false, ...offeredHash(f.defaultHash || offered.get(p)) };
    });
  const present = new Set(nextFiles.map(f => f.path));
  for (const [p, old] of broken) {
    if (!present.has(p)) nextFiles.push({ path: p, body: old.body, ...writableChoice(old), enabled: old.enabled !== false, ...offeredHash(old.defaultHash) });
  }
  save(botId, { files: nextFiles });
}

function loadToChange(botId: string): ConfigFileStorage {
  const { storage, corrupt } = load(botId);
  if (corrupt) {
    throw new Error(`The config-file store for bot ${botId} exists but cannot be read; refusing to overwrite it. Repair or replace configFiles.json (a copy of the damaged file is kept beside it as configFiles.json.corrupt-<time> when it could be read), or delete configFiles.json to deliberately start with an empty store and re-enter the files.`);
  }
  botStores.beforeWrite(botId);
  return storage;
}

function save(botId: string, storage: ConfigFileStorage): void {
  botStores.beforeWrite(botId);
  // Atomic: this file is the only home of the bodies, so a kill mid-save must
  // not leave it truncated.
  writeFileAtomic(storageFile(botId), JSON.stringify(storage, null, 2));
  console.log(`[ConfigFiles] Saved ${storage.files.length} config file(s) for bot ${botId}`);
}

/** Answers the call that puts the stored files back as they are now, byte for byte, or removes the store when there is none. */
export function snapshotConfigFiles(botId: string): () => void {
  const putBack = snapshotFile(storageFile(botId), bytes => writeFileAtomic(storageFile(botId), bytes));
  return () => {
    botStores.beforeWrite(botId);
    putBack();
  };
}

/** What a save sends of one file: a field that is absent stays as it is stored. */
export type ConfigFileChange = Partial<BotConfigFile> & { path: string };

/**
 * Changes, adds and removes the files named, in one write. Every other file keeps its entry, and so does the text of one
 * that is changed without a `body`, also when it no longer decrypts. A named one is removed whether it decrypts or not.
 * `whole`: each changed file takes the place of its entry, of which the hash of the repository's text alone stays when none is sent.
 */
export function mergeConfigFiles(botId: string, changed: ConfigFileChange[], removed: string[], { whole = false } = {}): void {
  const { files } = loadToChange(botId);
  const kept = (f: ConfigFileStorage['files'][number]) => (whole ? { path: f.path, body: f.body, enabled: true, ...offeredHash(f.defaultHash) } : f);
  const change = (f: ConfigFileStorage['files'][number], { body, readOnly, enabled, defaultHash }: ConfigFileChange) => ({
    ...f, ...(body === undefined ? {} : { body: encrypt(body) }), ...writableChoice({ readOnly }), ...(enabled === undefined ? {} : { enabled }), ...offeredHash(defaultHash),
  });
  const known = new Set(files.map(f => f.path));
  const left = files.filter(f => !removed.includes(f.path)).map((f) => {
    const sent = changed.find(c => c.path === f.path);
    return sent ? change(kept(f), sent) : f;
  });
  const added = changed.filter(c => !known.has(c.path)).map((c) => {
    if (c.body === undefined) throw new Error(`The settings file ${c.path} is not stored, so it cannot be changed without a text`);
    return change({ path: c.path, body: '', enabled: true }, c);
  });
  save(botId, { files: [...left, ...added] });
}

function builtMountsFile(botId: string): string {
  return path.join(getEnvPath(botId), 'builtMounts.json');
}

/** A config file's mount as the build authors it: 'path:ro', 'path:rw', or 'path:default' when the Writable choice is unset. */
export function mountKey(f: { path: string; readOnly?: boolean }): string {
  return `${f.path}:${f.readOnly === true ? 'ro' : f.readOnly === false ? 'rw' : 'default'}`;
}

const OUTSIDE_KEY = /^(.*:(?:ro|rw|default)) \((?:repo|own) text\)$/s;

/**
 * The mounts of a build. A path the repo compose binds from outside the bot's folder also says whose text the
 * file held: an edit there changes which file is mounted.
 */
export function mountKeys(files: BotConfigFile[], outside: Iterable<string> = []): string[] {
  const marked = new Set(outside);
  return files.map(f => (marked.has(f.path) ? `${mountKey(f)} (${isRepoText(f) ? 'repo' : 'own'} text)` : mountKey(f)));
}

/** True when a build of these files would author the mounts recorded in built. unreadable names the paths whose body does not decrypt: only their mode is compared. */
export function mountsMatch(built: string[], files: BotConfigFile[], unreadable: string[] = []): boolean {
  const outside: string[] = [];
  const recorded = built.map(k => {
    const key = OUTSIDE_KEY.exec(k)?.[1];
    if (key === undefined) return k;
    const p = key.slice(0, key.lastIndexOf(':'));
    if (unreadable.includes(p)) return key;
    outside.push(p);
    return k;
  });
  return mountKeys(files.filter(f => f.enabled !== false), outside).sort().join('\n') === recorded.sort().join('\n');
}

/** The paths of mountsMatch whose text decides the mount and does not decrypt, so that this is not compared. */
export function mountsUnread(built: string[], files: BotConfigFile[], unreadable: string[]): string[] {
  const on = files.filter(f => f.enabled !== false).map(f => f.path);
  const outside = built.flatMap(k => { const key = OUTSIDE_KEY.exec(k)?.[1]; return key === undefined ? [] : [key.slice(0, key.lastIndexOf(':'))]; });
  return outside.filter(p => unreadable.includes(p) && on.includes(p));
}

/** The config file mounts the last finished build authored; null when no build recorded them. Throws when the record is unreadable. */
export function getBuiltMounts(botId: string): string[] | null {
  let raw: string;
  try { raw = fs.readFileSync(builtMountsFile(botId), 'utf-8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some(k => typeof k !== 'string')) throw new Error('the record is not a list of mounts');
  return parsed;
}

export function clearBuiltMounts(botId: string): void {
  fs.rmSync(builtMountsFile(botId), { force: true });
}

export function setBuiltMounts(botId: string, mounts: string[]): void {
  writeFileAtomic(builtMountsFile(botId), JSON.stringify([...mounts].sort(), null, 2));
}

function deliveredFile(botId: string): string {
  return path.join(getEnvPath(botId), 'deliveredConfig.json');
}

/**
 * The override files the manager last wrote over repo-declared binds, as local
 * path -> body hash. A build restores the repo template only on a file that
 * still holds exactly that body; an unreadable record restores nothing.
 */
export function getDeliveredOverrides(botId: string): Record<string, string> {
  return readDeliveredOverrides(botId).record;
}

/** `unknown`: the files whose text is not known, because the record before this one was lost. */
export interface DeliveredRecord { record: Record<string, string>; unknown: string[]; state: 'reads' | 'missing' | 'damaged' }

export function readDeliveredOverrides(botId: string): DeliveredRecord {
  const none = (state: DeliveredRecord['state']): DeliveredRecord => ({ record: {}, unknown: [], state });
  try {
    const parsed = JSON.parse(fs.readFileSync(deliveredFile(botId), 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return none('damaged');
    const texts = Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
    const unknown = Object.keys(parsed).filter(file => parsed[file] === null);
    return { record: Object.fromEntries(texts), unknown, state: texts.length + unknown.length === Object.keys(parsed).length ? 'reads' : 'damaged' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return none('missing');
    console.error(`[ConfigFiles] Could not read the delivered-file record for bot ${botId}: ${err}`);
    return none('damaged');
  }
}

/** Null for a file whose text is not known. */
export function setDeliveredOverrides(botId: string, record: Record<string, string | null>): void {
  writeFileAtomic(deliveredFile(botId), JSON.stringify(record, null, 2));
}
