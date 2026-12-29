/**
 * How a work of a bot (a start, stop, restart, build, update or Back up now) ended: the sentence it is told with, the
 * values that are taken out of every text it leaves, and the file with its lines.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { BuildLogEntry } from '../build/logCollector';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../config/fileModes';
import { redactSecrets } from '../config/secretText';
import { writeFileAtomic } from '../config/storeFile';
import type { LastWork, WorkOutcome } from '../types';
import type { ChainRule } from './chain';

// ─── The texts ───

export interface WorkEnd { outcome: WorkOutcome; text: string }

/** What the end of a start, stop, restart, build or update is told from. */
export interface WorkResult { success: boolean; error?: string; warning?: string; applied?: true; unsure?: true; text?: string }

/** Behind the text of an outcome that only the memory holds. */
export const NOT_SAVED = ' (this result is not saved, and a restart of the manager drops it)';

const GOOD: Record<string, (name: string) => string> = {
  start: name => `${name} was started.`,
  stop: name => `${name} was stopped.`,
  restart: name => `${name} was restarted.`,
  build: name => `${name} was built. Its next start uses the new build.`,
  update: name => `${name} was updated.`,
};
const BAD: Record<string, string> = { start: 'started', stop: 'stopped', restart: 'restarted', build: 'built', update: 'updated' };
const UNSURE: Record<string, (name: string) => string> = {
  stop: name => `Can't confirm that ${name} is stopped: docker did not say whether a part of it still runs.`,
  restart: name => `Can't confirm whether ${name} still runs: docker did not answer while it was stopped for the restart.`,
};

/** The error without what the sentence in front of it says already. */
function reasonOf(kind: string, error: string | undefined): string {
  let reason = (error ?? '').trim().replace(/^Error: /, '');
  for (const opening of [...(kind === 'stop' ? ['The stop failed: '] : []), `The ${kind} did not start: `]) if (reason.startsWith(opening)) reason = reason.slice(opening.length);
  return reason || 'unknown error';
}

/** A warning as a sentence of its own. */
function asSentence(warning: string): string {
  const text = warning.trim().replace(/^[a-z]+\b/, word => word.charAt(0).toUpperCase() + word.slice(1));
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** `chainText`: the sentence of a chain's outcome, from the rule of its kind. */
export function endOfWork(kind: string, name: string, result: WorkResult, chainText?: ChainRule['text']): WorkEnd {
  const outcome: WorkOutcome = result.unsure ? 'unsure' : result.success ? 'good' : 'bad';
  const warned = (text: string) => (result.warning ? `${text} ${asSentence(result.warning)}` : text);
  if (chainText) {
    const text = chainText(outcome, name, outcome === 'bad' || result.error ? reasonOf(kind, result.error) : undefined);
    return { outcome, text: outcome === 'bad' ? text : warned(text) };
  }
  if ((kind === 'update' || kind === 'stop') && result.text) return { outcome, text: outcome === 'bad' ? result.text : warned(result.text) };
  if (outcome === 'unsure' && UNSURE[kind]) return { outcome, text: UNSURE[kind](name) };
  const change = kind === 'start' && result.applied;
  if (outcome !== 'bad') return { outcome, text: warned(change ? `The waiting change was applied to ${name}.` : GOOD[kind](name)) };
  const failed = change ? `The waiting change could not be applied to ${name}` : `${name} could not be ${BAD[kind]}`;
  return { outcome, text: `${failed}: ${reasonOf(kind, result.error)}` };
}

/** `result`: null when the database does not run, so that no backup was tried. */
export function endOfBackup(name: string, result: { file: string } | { error: string } | null): WorkEnd {
  if (!result) return { outcome: 'bad', text: `No backup of ${name} was made: its database is not running.` };
  if ('file' in result) return { outcome: 'good', text: `The backup of ${name} is made: ${result.file}` };
  return { outcome: 'bad', text: `The backup of ${name} failed: ${reasonOf('backup', result.error)}` };
}

/** The end of a work that ran until the manager stopped. */
export const cutOff = (kind: string, name: string): WorkEnd => ({ outcome: 'unsure', text: `The ${kind} of ${name} was cut off: can't confirm how it ended.` });

/** The end of a work that ended before the manager stopped, and whose log file does not read. */
export const unreadEnd = (kind: string, name: string): WorkEnd => ({ outcome: 'unsure', text: `Can't confirm how the ${kind} of ${name} ended: the file with its result could not be read.` });

// ─── The cleaning ───

/** The secrets known while a work runs. A value stays known after it was replaced. */
export class HiddenValues {
  private values = new Set<string>();

  add(values: Array<string | null | undefined>): void {
    for (const value of values) {
      if (!value) continue;
      this.values.add(value);
      this.values.add(JSON.stringify(value).slice(1, -1));
      // Docker's lines and the end of an error are trimmed before they are cleaned.
      if (value.trim()) this.values.add(value.trim());
      if (!/[\r\n]/.test(value)) continue;
      const lines = value.split(/[\r\n]+/).map(line => line.trim()).filter(line => line);
      // Docker's output is kept without empty lines, and an update's text has a blank for each line end.
      for (const form of [lines.join('\n'), lines.join(' ')]) this.values.add(form);
      // A log can show a value's lines one by one.
      for (const line of lines) if (line.length >= 16 && !line.startsWith('-----')) this.values.add(line);
    }
  }

  /** The text with *** in place of each value but `shown` and of the user part of every URL. */
  clean(text: string, shown?: string): string {
    return redactSecrets(text, [...this.values].filter(value => value !== shown)).replace(/:\/\/[^\s/?#"'<>]*@/g, '://***@');
  }
}

const MAX_CHARS = 1000;
/** Only for a cleaned text: a cut through a secret would leave its first half. */
export function cutText(text: string): string {
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}...` : text;
}

// ─── The log file ───

const MAX_LINES = 2000;
export interface WorkLine { message: string; type: string; timestamp: number }
export type WorkLogRead = { work: LastWork; before?: string; lines: WorkLine[] } | { missing: true } | { fault: string };

const workLogRoot = path.join(process.env.DATA_DIR || '/data/data', 'work-logs');
const folderOf = (botId: string): string => path.join(workLogRoot, botId);
const fileOf = (botId: string, workId: string): string => path.join(folderOf(botId), `${workId}.json`);

/** `text`: how the work ended, cleaned and not cut. `before`: the cut work whose mark stood when this one began. Throws when the file cannot be written. */
export function writeWorkLog(botId: string, work: LastWork, text: string, entries: BuildLogEntry[], hidden: HiddenValues, before?: string): void {
  const lines: WorkLine[] = entries.flatMap(e => hidden.clean(e.message).split(/\r?\n/).map(message => ({ message: cutText(message), type: e.type, timestamp: e.timestamp })));
  if (work.outcome !== 'good') lines.push({ message: text, type: work.outcome === 'bad' ? 'error' : 'warning', timestamp: Date.parse(work.endedAt) });
  ensurePrivateDir(folderOf(botId));
  writeFileAtomic(fileOf(botId, work.id), JSON.stringify({ work, before, lines: lines.slice(-MAX_LINES) }), PRIVATE_FILE_MODE);
}

const OUTCOMES: WorkOutcome[] = ['good', 'bad', 'unsure'];
/** Whether the file holds what a stored outcome is made of. */
const isWork = (work: any): work is LastWork =>
  OUTCOMES.includes(work.outcome) && ['kind', 'by', 'text', 'startedAt', 'endedAt'].every(field => typeof work[field] === 'string') && Array.isArray(work.steps);

export function readWorkLog(botId: string, workId: string): WorkLogRead {
  // The id comes from a file on the disk, and one with a path in it would leave the bot's folder.
  if (!/^[\w-]+$/.test(workId)) return { missing: true };
  let text: string;
  try {
    text = fs.readFileSync(fileOf(botId, workId), 'utf-8');
  } catch (err: any) {
    return err?.code === 'ENOENT' ? { missing: true } : { fault: String(err?.code || err?.message || err) };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed?.work?.id === workId && isWork(parsed.work) && Array.isArray(parsed.lines)) return { work: parsed.work, before: parsed.before, lines: parsed.lines };
  } catch { /* answered as damaged below */ }
  return { fault: 'its file is damaged' };
}

/** Removes every file of the bot's folder but those of the works named. A file that stays is logged and goes with the next call. */
export function removeOtherWorkLogs(botId: string, keep: Array<string | undefined>): void {
  try {
    const names = fs.existsSync(folderOf(botId)) ? fs.readdirSync(folderOf(botId)) : [];
    for (const name of names) if (!keep.some(id => name === `${id}.json`)) fs.rmSync(path.join(folderOf(botId), name), { recursive: true, force: true });
  } catch (err) {
    console.error(`[Error] ${botId}: the log files of earlier works could not be removed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Throws when the folder cannot be removed. */
export function removeWorkLogs(botId: string): void {
  fs.rmSync(folderOf(botId), { recursive: true, force: true });
}
