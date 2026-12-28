/**
 * The options of the terminal program. The manager keeps them in one file of its data folder, because the browser
 * terminal has a read-only disk and no data folder, and every window reads them from here.
 */

import * as fs from 'fs';
import * as path from 'path';
import { corruptCopyNote, preserveCorruptCopy, storeFileState, writeFileAtomic } from '../config/storeFile';

interface OptionRow { name: string; values: readonly string[]; default: string }

/** Every option with its allowed values and its default; the reads, the saves and the routes follow this table. */
export const TERMINAL_OPTIONS: readonly OptionRow[] = [
  { name: 'colours', values: ['on', 'off'], default: 'on' },
  { name: 'borders', values: ['lines', 'ascii'], default: 'lines' },
  { name: 'spacing', values: ['roomy', 'compact'], default: 'roomy' },
  { name: 'pasting', values: ['mouse', 'pause'], default: 'mouse' },
  { name: 'newScreen', values: ['off', 'on'], default: 'off' },
];

export type TerminalOptionValues = Record<string, string>;
/** `unreadable`: the file may hold options that this read did not see, so no save writes over it. */
export interface TerminalOptionsRead { values: TerminalOptionValues; problems: string[]; unreadable?: true }

export function terminalOptionsFile(): string {
  return path.join(process.env.DATA_DIR || '/data/data', 'terminal-options.json');
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function shown(v: unknown): string {
  const text = JSON.stringify(v) ?? String(v);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

/** What is wrong with one option, or null when the table allows it. */
function optionFault(name: string, value: unknown): string | null {
  const row = TERMINAL_OPTIONS.find(r => r.name === name);
  if (!row) return `there is no option ${shown(name)} (the options are ${TERMINAL_OPTIONS.map(r => r.name).join(', ')})`;
  if (!row.values.includes(value as string)) return `${name} can be ${row.values.join(' or ')}, not ${shown(value)}`;
  return null;
}

/** The stored options, with the default for each one that is missing or wrong; `problems` names what is wrong. It writes nothing. */
export function readTerminalOptions(): TerminalOptionsRead {
  const file = terminalOptionsFile();
  const values: TerminalOptionValues = Object.fromEntries(TERMINAL_OPTIONS.map(r => [r.name, r.default]));
  const state = storeFileState(file);
  if (state.kind === 'absent') return { values, problems: [] };
  let text: string;
  try {
    if (state.kind === 'broken') throw new Error(state.error);
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    return { values, problems: [`The terminal's options cannot be read (${messageOf(err)}), so every option has its default`], unreadable: true };
  }
  let stored: unknown;
  let why: string | null = null;
  try {
    stored = JSON.parse(text);
  } catch (err) {
    why = messageOf(err);
  }
  if (!isObject(stored)) return { values, problems: [`${path.basename(file)} is damaged (${why ?? 'it holds no object'}), so every option has its default`] };
  const problems: string[] = [];
  for (const [name, value] of Object.entries(stored)) {
    const fault = optionFault(name, value);
    if (fault) problems.push(`${path.basename(file)}: ${fault}${Object.hasOwn(values, name) ? `, so it has its default, ${values[name]}` : ''}`);
    else values[name] = value as string;
  }
  return { values, problems };
}

/** Saves one or several options, all or none. An unknown name or value is refused; throws when the file could not be written. */
export function saveTerminalOptions(change: unknown): { ok: true; values: TerminalOptionValues } | { ok: false; error: string } {
  if (!isObject(change) || Object.keys(change).length === 0) {
    return { ok: false, error: `Send one or more options with their new values. The options are ${TERMINAL_OPTIONS.map(r => r.name).join(', ')}. Nothing was saved.` };
  }
  const faults = Object.entries(change).map(([name, value]) => optionFault(name, value)).filter(f => f !== null);
  if (faults.length > 0) return { ok: false, error: `Nothing was saved: ${faults.join('; ')}.` };
  const file = terminalOptionsFile();
  const before = readTerminalOptions();
  if (before.unreadable) throw new Error(before.problems[0]);
  const values = { ...before.values, ...(change as TerminalOptionValues) };
  if (before.problems.length > 0) preserveCorruptCopy(file);
  writeFileAtomic(file, `${JSON.stringify(values, null, 2)}\n`, 0o600);
  if (before.problems.length > 0) console.warn(`[TerminalOptions] A save replaced a damaged file (${before.problems.join('; ')}); ${corruptCopyNote(file)}`);
  return { ok: true, values };
}
