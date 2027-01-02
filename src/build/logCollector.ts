/**
 * Build Log Collector
 * EventEmitter-based log collector for real-time build log streaming.
 *
 * Holds one operation session per bot: beginOp() clears the buffer and marks
 * the session running; endOp() records the outcome so late-connecting SSE
 * clients can replay history and still receive the terminal frame.
 * Progress entries (keyed) are coalesced in place so redraw-style docker
 * output occupies one entry instead of flooding the ring buffer.
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import type { WorkStep, WorkStepState } from '../types';

export const LOG_BOOT_ID = randomUUID();

export interface BuildLogEntry {
  message: string;
  type: 'system' | 'info' | 'warning' | 'error' | 'success' | 'progress';
  timestamp: number;
  key?: string;
}

export type OpState = 'idle' | 'running' | 'done' | 'failed';

/** Takes the secrets out of a line before it is kept or sent. `step`: a step begins, after which other values may be in use. */
export interface LineCleaner {
  clean(botId: string, text: string): string;
  step(botId: string): void;
}

const STEP_LABELS: Record<string, string> = {
  fetch: 'Getting the code',
  build: 'Building',
  ready: 'Getting ready to run',
  stop: 'Stopping',
  start: 'Starting',
  online: 'Waiting until it is online',
  save: 'Saving',
  back: 'Going back to the version before',
  check: 'Checking the backup',
  off: 'Stopping the bot',
  aside: 'Making a new database',
  backup: 'Backing up what it has now',
  restore: 'Restoring the backup',
  return: 'Putting the bot back as it was',
};
export const stepLabel = (id: string): string => STEP_LABELS[id] ?? id;

export class LogCollector extends EventEmitter {
  private logs: BuildLogEntry[] = [];
  private maxLogs = 2000;
  private progressIndex = new Map<string, BuildLogEntry>();
  private workSteps: WorkStep[] = [];
  public botId: string;

  public opState: OpState = 'idle';
  public opName: string | null = null;
  public opId: string | null = null;
  public opStartedAt = 0;
  public opEndedAt = 0;
  public opError: string | null = null;
  public opWarning: string | null = null;
  public opEndStatus: string | null = null;
  public lastActivityAt = 0;

  constructor(botId: string, private cleaner: () => LineCleaner | null = () => null) {
    super();
    this.botId = botId;
    this.setMaxListeners(50);
  }

  beginOp(op: string, opId?: string): void {
    this.logs = [];
    this.workSteps = [];
    this.progressIndex.clear();
    this.opState = 'running';
    this.opName = op;
    this.opId = opId || null;
    this.opStartedAt = Date.now();
    this.opEndedAt = 0;
    this.opError = null;
    this.opWarning = null;
    this.opEndStatus = null;
    this.lastActivityAt = this.opStartedAt;
    this.emit('op');
  }

  /** Gives every step its last state; endOp does it too, for a caller that does not need the steps before the end frame. */
  endSteps(outcome: 'done' | 'failed'): void {
    const closed = this.endWorking(outcome);
    const waiting = this.workSteps.filter(s => s.state === 'waiting');
    for (const s of waiting) s.state = outcome === 'done' ? 'not-needed' : 'not-reached';
    if (closed || waiting.length > 0) this.emitSteps();
  }

  endOp(outcome: 'done' | 'failed', error?: string, endStatus?: string, warning?: string): void {
    this.endSteps(outcome);
    this.opState = outcome;
    this.opEndStatus = endStatus || null;
    this.opEndedAt = Date.now();
    this.opError = error || null;
    this.opWarning = warning || null;
    this.emit('op');
  }

  /** Lists the steps that are not listed yet: ahead, or in the state in which an earlier run of the manager passed them. */
  steps(ids: string[], state: WorkStepState = 'waiting', labels: Record<string, string> = {}): void {
    if (!this.stepsOpen()) return;
    const added = ids.filter(id => !this.workSteps.some(s => s.id === id));
    if (added.length === 0) return;
    for (const id of added) this.workSteps.push({ id, label: labels[id] ?? stepLabel(id), state });
    this.emitSteps();
  }

  /** Begins a step and ends the one that works. A step that already began is left alone. */
  step(id: string, label?: string): void {
    this.cleaner()?.step(this.botId);
    if (!this.stepsOpen()) return;
    let next = this.workSteps.find(s => s.id === id);
    if (next && next.state !== 'waiting') return;
    if (!next) {
      const working = this.workSteps.findIndex(s => s.state === 'working');
      const waiting = this.workSteps.findIndex(s => s.state === 'waiting');
      next = { id, label: stepLabel(id), state: 'waiting' };
      this.workSteps.splice(working >= 0 ? working + 1 : waiting >= 0 ? waiting : this.workSteps.length, 0, next);
    }
    this.endWorking('done');
    for (const s of this.workSteps.slice(0, this.workSteps.indexOf(next))) if (s.state === 'waiting') s.state = 'not-needed';
    if (label) next.label = label;
    next.state = 'working';
    next.startedAt = Date.now();
    this.emitSteps();
  }

  /** Ends the step that works, or only the one named: a build can run inside another step. After the end of an operation none works. */
  closeStep(state: 'done' | 'failed' | 'not-needed', id?: string): void {
    if (id && !this.workSteps.some(s => s.id === id && s.state === 'working')) return;
    if (this.endWorking(state)) this.emitSteps();
  }

  /** The step that works failed, and only the waiting ones of `next` can still come: those that put back what the operation did. */
  failStep(next: string[]): void {
    const closed = this.endWorking('failed');
    const passed = this.workSteps.filter(s => s.state === 'waiting' && !next.includes(s.id));
    for (const s of passed) s.state = 'not-reached';
    if (closed || passed.length > 0) this.emitSteps();
  }

  getSteps(): WorkStep[] {
    return this.workSteps.map(s => ({ ...s }));
  }

  /** The build and the start inside "Going back" are parts of it, so nothing is listed or begun while it works. */
  private stepsOpen(): boolean {
    return this.opState === 'running' && !this.workSteps.some(s => s.id === 'back' && s.state === 'working');
  }

  private endWorking(state: 'done' | 'failed' | 'not-needed'): boolean {
    const working = this.workSteps.find(s => s.state === 'working');
    if (!working) return false;
    working.state = state;
    working.endedAt = Date.now();
    return true;
  }

  /** A stream that cannot take the list must not change how the operation ends. */
  private emitSteps(): void {
    try {
      this.emit('steps');
    } catch (err) {
      console.error(`[Error] ${this.botId}: the steps of its ${this.opName} could not be sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  addLog(line: string, type: BuildLogEntry['type'] = 'info', lineKey?: string): void {
    const clean = (text: string) => this.cleaner()?.clean(this.botId, text) ?? text;
    const message = clean(line);
    // A progress key repeats a part of its line, and the stream sends it too.
    const key = lineKey && clean(lineKey);
    const timestamp = Date.now();
    this.lastActivityAt = timestamp;

    if (key) {
      const existing = this.progressIndex.get(key);
      if (existing) {
        existing.message = message;
        existing.timestamp = timestamp;
        this.emit('log', existing);
        return;
      }
      const entry: BuildLogEntry = { message, type: 'progress', timestamp, key };
      this.progressIndex.set(key, entry);
      this.pushEntry(entry);
      return;
    }

    this.pushEntry({ message, type, timestamp });
  }

  private pushEntry(entry: BuildLogEntry): void {
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      const evicted = this.logs.splice(0, this.logs.length - this.maxLogs);
      for (const old of evicted) {
        if (old.key && this.progressIndex.get(old.key) === old) {
          this.progressIndex.delete(old.key);
        }
      }
    }
    this.emit('log', entry);
  }

  getLogs(): BuildLogEntry[] {
    return [...this.logs];
  }

  clear(): void {
    this.logs = [];
    this.progressIndex.clear();
  }

  destroy(): void {
    this.removeAllListeners();
    this.logs = [];
    this.progressIndex.clear();
  }
}

/**
 * Global registry of per-bot log collectors.
 */
class LogCollectorRegistry {
  private collectors = new Map<string, LogCollector>();
  /** Set by containerManager, which knows the secrets of a bot. */
  cleaner: LineCleaner | null = null;

  /**
   * Get or create a log collector for a bot.
   */
  get(botId: string): LogCollector {
    let collector = this.collectors.get(botId);
    if (!collector) {
      collector = new LogCollector(botId, () => this.cleaner);
      this.collectors.set(botId, collector);
    }
    return collector;
  }

  /**
   * Get collector only if it exists (for SSE endpoint; don't create empty ones)
   */
  getIfExists(botId: string): LogCollector | undefined {
    return this.collectors.get(botId);
  }

  /**
   * Remove a collector (on bot deletion)
   */
  remove(botId: string): void {
    const collector = this.collectors.get(botId);
    if (collector) {
      collector.destroy();
      this.collectors.delete(botId);
    }
  }
}

/** Singleton registry */
export const logCollectors = new LogCollectorRegistry();
