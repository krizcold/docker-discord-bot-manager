/**
 * How a work of a bot (a start, stop, restart, build, update or Back up now) ended: the sentence it is told with, the
 * values that are taken out of every text it leaves, and the file with its lines.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { BuildLogEntry } from '../build/logCollector';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../config/fileModes';
import { MIN_SECRET_LENGTH, redactSecrets } from '../config/secretText';
import { writeFileAtomic } from '../config/storeFile';
import type { ContainerRun } from '../docker/dockerClient';
import type { ChainBefore, LastWork, WorkOutcome, WorkQuestion, WorkStep, WorkStepState } from '../types';
import { BotReport, saysMaintenance, silentReason } from './botReport';
import type { ChainRule } from './chain';

// ─── The texts ───

/** `onlineText`: the text without what an "online" of the bot disproves, when it holds such a part. */
export interface WorkEnd { outcome: WorkOutcome; text: string; onlineText?: string; asks?: WorkQuestion; left?: ChainBefore }

/** What the end of a start, stop, restart, build or update is told from. */
export interface WorkResult { success: boolean; error?: string; warning?: string; notApplied?: string[]; applied?: true; unsure?: true; text?: string }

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
export function asSentence(warning: string): string {
  const text = warning.trim().replace(/^[a-z]+\b/, word => word.charAt(0).toUpperCase() + word.slice(1));
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** `chainText`: the sentence of a chain's outcome, from the rule of its kind, for a result without a text of its own. */
export function endOfWork(kind: string, name: string, result: WorkResult, chainText?: ChainRule['text']): WorkEnd {
  const outcome: WorkOutcome = result.unsure ? 'unsure' : result.success ? 'good' : 'bad';
  const warned = (text: string) => (result.warning ? `${text} ${asSentence(result.warning)}` : text);
  if (result.text) return { outcome, text: outcome === 'bad' ? result.text : warned(result.text) };
  if (chainText) {
    const text = chainText(outcome, name, outcome === 'bad' || result.error ? reasonOf(kind, result.error) : undefined);
    return { outcome, text: outcome === 'bad' ? text : warned(text) };
  }
  if (outcome === 'unsure' && UNSURE[kind]) return { outcome, text: UNSURE[kind](name) };
  const change = kind === 'start' && result.applied;
  const applied = result.notApplied?.length ? `Not every waiting change was applied to ${name}.` : `The waiting change was applied to ${name}.`;
  if (outcome !== 'bad') return { outcome, text: warned(change ? applied : GOOD[kind](name)) };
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

// ─── The wait for "online" ───

/** How a wait ended: `tail` stands behind the sentence of its work, `step` is the end of the step "online". */
export interface WaitEnd { outcome: WorkOutcome; tail: string; step: WorkStepState }

/** In the sentence of an update whose end docker did not answer for. */
export const RUNS_UNKNOWN = "Can't confirm whether the bot runs: docker did not answer.";

const minutes = (ms: number): string => `${Math.round(ms / 60_000)} minutes`;
export const waitsTail = (boundMs: number): string => `The manager waits until it says that it is online, ${minutes(boundMs)} at most.`;
/** The sentence of a work, out of the text it has while its bot is waited for. */
export const baseOfWaiting = (text: string): string => text.replace(/ ?The manager waits until it says that it is online, \d+ minutes at most\.$/, '');

const unconfirmed = (why: string): WaitEnd => ({ outcome: 'unsure', tail: `Can't confirm that it is online: ${why}`, step: 'not-reached' });
/** `word`: the operation that began. */
export const waitCutBy = (word: string): WaitEnd => unconfirmed(`its ${word} began before it said so.`);
export const waitCutOff = (): WaitEnd => unconfirmed('the manager restarted while it waited for that.');
export const waitFailed = (why: string): WaitEnd => unconfirmed(`the wait for that failed (${why}).`);
export const APP_GONE: WaitEnd = { outcome: 'bad', tail: 'It does not run now: docker shows no running container of it.', step: 'failed' };

/** What the end of a wait is told from. `unsure`: docker did not confirm the work itself. `state`: of the bot before the work, and now. `clean`: takes the secrets out of the detail. */
export interface WaitContext { kind: string; boundMs: number; unsure: boolean; state: { before: string; now: string }; loginBlocked: boolean; clean: (text: string) => string }

/** `report`: the one that ended the wait, null when none came in time. */
export function endOfWait(report: BotReport | null, { kind, boundMs, unsure, state, loginBlocked, clean }: WaitContext): WaitEnd {
  if (!report || report.state === 'starting') return unconfirmed(`it has not said so within ${minutes(boundMs)}.`);
  const detail = report.detail && clean(report.detail).trim().replace(/\s*\n\s*/g, ' ');
  if (report.state === 'online') return { outcome: 'good', tail: detail ? `It is online. ${asSentence(detail)}` : 'It is online.', step: 'done' };
  const says = detail ? `It says: ${/[.!?]$/.test(detail) ? detail : `${detail}.`}` : asSentence(silentReason(report.state));
  if (report.state === 'held' || state.now !== 'maintenance') return { outcome: 'bad', tail: `It is not online. ${says}`, step: 'failed' };
  // The text of an update names the maintenance already.
  if (state.before === 'maintenance' && saysMaintenance(report, loginBlocked)) return { outcome: unsure ? 'unsure' : 'good', tail: kind === 'update' ? '' : 'It is in maintenance, as before.', step: 'not-needed' };
  return { outcome: 'unsure', tail: `It is set to maintenance, so it does not go online. ${says}`, step: 'not-reached' };
}

const times = (count: number): string => (count === 1 ? 'once' : `${count} times`);

/** The app's container at a look at docker; `run` is null when docker did not say how it runs. */
export interface AppLook { id: string; run: ContainerRun | null }
/** How often docker restarted a container; `least`: it can be more. */
export interface Restarts { count: number; least?: true }

/**
 * How often docker's restart policy restarted the app's container since a work, from the looks before and after it; null
 * when that is not known. `before`: null for no container, undefined when docker did not answer.
 */
export function restartsSince(before: AppLook | null | undefined, after: { id: string; run: ContainerRun }): Restarts | null {
  const { run } = after;
  const exact = (count: number): Restarts => ({ count: count === 0 && run.restarting ? 1 : count });
  if (before === null || (before && before.id !== after.id)) return exact(run.count);
  if (!before?.run) return run.count === 0 ? exact(0) : null;
  const was = before.run;
  // Docker's policy starts no container that has ended, and only a start by hand lowers the count.
  if (!was.running || run.count < was.count) return exact(run.count);
  if (run.startedAt === was.startedAt) return exact(run.count - was.count);
  // Docker raises the count when the container ends, so a restart that was pending before is in both counts.
  if (run.count === was.count && !was.restarting) return exact(run.count);
  return { count: Math.max(1, run.count - was.count), least: true };
}

/** The end of a work whose bot never reports. `restarts`: how often docker restarted its container since the work, null when that is not known; `total` is then docker's whole count, when docker gave that. */
export function endUnseen(base: string, restarts: Restarts | null, total = 0): WorkEnd {
  if (restarts?.count === 0) return { outcome: 'good', text: `${base} The manager can't see whether it answers in Discord.` };
  if (restarts === null && total > 0) return { outcome: 'unsure', text: `${base} Docker has restarted its container ${times(total)}. Can't confirm whether that was since: docker did not give the count from before.` };
  if (restarts === null) return { outcome: 'unsure', text: `${base} Can't confirm that it still runs: docker did not answer.` };
  return { outcome: 'unsure', text: `${base} Docker has restarted it ${restarts.least ? 'at least ' : ''}${times(restarts.count)} since.` };
}

export const joined = (base: string, tail: string): string => [base, tail].filter(Boolean).join(' ');

/** The steps with the end of the step "online". */
export const endOnlineStep = (steps: WorkStep[], state: WorkStepState, endedAt: string): WorkStep[] =>
  steps.map(s => (s.id === 'online' && s.state === 'working' ? { ...s, state, endedAt: Date.parse(endedAt) } : s));

// ─── The cleaning ───

/** What docker and the manager put in front of a line that a build prints. */
const LINE_START = /^\s*(?:\[[^\]]*\] )?(?:#\d+ )?(?:\d+\.\d+ )?/;
/** A line of a value from this length on is hidden wherever it stands. */
const LONG_LINE = 16;
/** Not between two letters or digits, so that 2026 is left in a longer number. */
const NOT_INSIDE = '(?!(?<=[A-Za-z0-9])[A-Za-z0-9])';
const isLong = (line: string): boolean => line.length >= LONG_LINE && !line.startsWith('-----');

/** The secrets known while a work runs. A value stays known after it was replaced. */
export class HiddenValues {
  private values = new Set<string>();
  /** Short lines of typed texts. One with a digit, = or : is hidden wherever it stands, any other only where it ends a line of the log: it can be an ordinary word. */
  private shortLines = new Set<string>();
  private noWords: RegExp | null = null;
  private longest = 0;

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
      for (const line of lines) if (isLong(line)) this.values.add(line);
    }
  }

  /** The values of a request and the texts of its files, which are hidden line by line, short lines too. */
  addTyped(values: string[]): void {
    this.add(values);
    for (const line of values.filter(value => /[\r\n]/.test(value)).flatMap(value => value.split(/[\r\n]+/)).map(part => part.trim())) {
      if (line.length < MIN_SECRET_LENGTH || isLong(line)) continue;
      this.shortLines.add(line);
      this.longest = Math.max(this.longest, line.length);
    }
    const forms = [...this.shortLines].filter(line => /[\d=:]/.test(line)).sort((a, b) => b.length - a.length).map(line => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (forms.length > 0) this.noWords = new RegExp(`${NOT_INSIDE}(?:${forms.join('|')})${NOT_INSIDE}`, 'g');
  }

  /** The line without a short line of a typed text that is all of it, or stands behind what docker puts first or behind a colon. */
  private withoutShortLine(line: string): string {
    const from = (at: number) => (this.shortLines.has(line.slice(at).trim()) ? `${line.slice(0, at)}***` : null);
    const found = from(0) ?? from(LINE_START.exec(line)![0].length);
    if (found !== null) return found;
    for (let at = line.indexOf(': ', Math.max(0, line.trimEnd().length - this.longest - 2)); at >= 0; at = line.indexOf(': ', at + 1)) {
      const cut = from(at + 2);
      if (cut !== null) return cut;
    }
    return line;
  }

  /** The text with *** in place of each value but `shown` and of the user part of every URL. */
  clean(text: string, shown?: string): string {
    const cleaned = redactSecrets(text, [...this.values].filter(value => value !== shown)).replace(/:\/\/[^\s/?#"'<>]*@/g, '://***@');
    return this.shortLines.size === 0 ? cleaned : (this.noWords ? cleaned.replace(this.noWords, '***') : cleaned).split('\n').map(line => this.withoutShortLine(line)).join('\n');
  }
}

const MAX_CHARS = 1000;
/** Only for a cleaned text: a cut through a secret would leave its first half. */
export function cutText(text: string): string {
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}...` : text;
}

/** joined() for an outcome, both parts cleaned: a sentence too long for both is cut and the tail stays whole. */
export function cutJoined(base: string, tail: string): string {
  const room = MAX_CHARS - tail.length - 1;
  return joined(tail && base.length > room ? `${base.slice(0, room)}...` : cutText(base), tail);
}

// ─── The log file ───

const MAX_LINES = 2000;
export interface WorkLine { message: string; type: string; timestamp: number }
export type WorkLogRead = { work: LastWork; before?: string; lines: WorkLine[] } | { missing: true } | { fault: string };

const workLogRoot = path.join(process.env.DATA_DIR || '/data/data', 'work-logs');
const folderOf = (botId: string): string => path.join(workLogRoot, botId);
const fileOf = (botId: string, workId: string): string => path.join(folderOf(botId), `${workId}.json`);

/** `text`: how the work ended, cleaned and not cut; one that still waits is not told in the lines. `before`: the cut work whose mark stood when this one began. Throws when the file cannot be written. */
export function writeWorkLog(botId: string, work: LastWork, text: string, entries: BuildLogEntry[], hidden: HiddenValues, before?: string): void {
  const lines: WorkLine[] = entries.flatMap(e => hidden.clean(e.message).split(/\r?\n/).map(message => ({ message: cutText(message), type: e.type, timestamp: e.timestamp })));
  if (work.outcome !== 'good' && !work.waits) lines.push({ message: text, type: work.outcome === 'bad' ? 'error' : 'warning', timestamp: Date.parse(work.endedAt) });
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
