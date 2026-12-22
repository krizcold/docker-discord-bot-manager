/**
 * The store id a companion database carries and the one the app's data folder records, where the app's capability
 * record says it keeps both: a restore compares them, and clears the recorded one after a store of another install was
 * restored on purpose.
 */
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { CompanionStoreSpec, findAppCapabilities } from '../config/appCapabilities';
import { writeFileKeepingOwner } from '../config/storeFile';
import { InstanceConfig } from '../types';
import * as fleetReplica from './fleetReplica';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface RecordedStore { spec: CompanionStoreSpec; file: string; id: string }

function readRecord(file: string, spec: CompanionStoreSpec): { record: Record<string, unknown>; id: string | null } | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('it does not hold a JSON object');
  const id = (value as Record<string, unknown>)[spec.idField];
  return { record: value as Record<string, unknown>, id: typeof id === 'string' && id ? id : null };
}

/** The store id the app's data folder records; store null when the app declares none, or none is recorded yet. */
export async function recordedStore(instance: InstanceConfig): Promise<{ ok: true; store: RecordedStore | null } | { ok: false; error: string }> {
  const spec = findAppCapabilities(instance.sourceUrl)?.companionDb?.store;
  if (!spec) return { ok: true, store: null };
  let file = spec.recordFile;
  try {
    file = path.join(await fleetReplica.instanceDataDir(instance), spec.recordFile);
    const read = readRecord(file, spec);
    return { ok: true, store: read?.id ? { spec, file, id: read.id } : null };
  } catch (err) {
    return { ok: false, error: `${file} could not be read (${errText(err)})` };
  }
}

/** Clears the recorded store id and keeps the rest of the file; the reason it could not, or null. */
export function clearRecordedStore(store: RecordedStore): string | null {
  try {
    const read = readRecord(store.file, store.spec);
    if (!read?.id) return null;
    writeFileKeepingOwner(store.file, JSON.stringify({ ...read.record, [store.spec.idField]: null }, null, 2));
    return readRecord(store.file, store.spec)?.id == null ? null : `${store.file} still records the earlier store after the write`;
  } catch (err) {
    return `${store.file} could not be written (${errText(err)})`;
  }
}

const TEXT_CAP = 16 * 1024 * 1024;
const COPY_ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const copyValue = (text: string) => text.replace(/\\(.)/g, (_m, c: string) => COPY_ESCAPES[c] ?? c);

function jsonOf(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

export type DumpStore = { ok: true; id: string | null; lineage: string[] } | { ok: false; error: string };

/** The store id and its lineage in a dump, from the text `pg_restore --data-only -t <table> -f -` prints. */
export class StoreIdReader {
  private decoder = new StringDecoder('utf8');
  private text = '';
  private tooLong = false;

  constructor(private spec: CompanionStoreSpec) {}

  push(chunk: Buffer): void {
    if (this.tooLong) return;
    this.text += this.decoder.write(chunk);
    if (this.text.length > TEXT_CAP) { this.tooLong = true; this.text = ''; }
  }

  end(): DumpStore {
    const { schema, table } = this.spec;
    if (this.tooLong) return { ok: false, error: `its table ${schema}.${table} is longer than 16 MB` };
    const lines = this.text.split('\n');
    const start = lines.findIndex(l => l.startsWith(`COPY ${schema}.${table} (`));
    if (start < 0) return { ok: true, id: null, lineage: [] };
    const columns = (/\(([^)]*)\) FROM stdin;$/.exec(lines[start])?.[1] ?? '').split(', ');
    const key = columns.indexOf('key');
    const value = columns.indexOf('value');
    const end = lines.indexOf('\\.', start);
    if (key < 0 || value < 0 || end < 0) return { ok: false, error: `its table ${schema}.${table} could not be read` };
    const rows = new Map(lines.slice(start + 1, end).map(l => l.split('\t').map(copyValue)).map(r => [r[key], r[value]] as [string, string]));
    const id = jsonOf(rows.get(this.spec.idKey));
    if (rows.has(this.spec.idKey) && typeof id !== 'string') return { ok: false, error: 'its store id could not be read' };
    const lineage = jsonOf(rows.get(this.spec.lineageKey));
    return { ok: true, id: typeof id === 'string' ? id : null, lineage: Array.isArray(lineage) ? lineage.filter((x): x is string => typeof x === 'string') : [] };
  }
}

/** Whether the app takes the dump's store for its own: the same id, or a store a migration made from the recorded one. */
export const sameStore = (recorded: RecordedStore, dump: { id: string | null; lineage: string[] }): boolean =>
  dump.id !== null && (dump.id === recorded.id || dump.lineage.includes(recorded.id));
