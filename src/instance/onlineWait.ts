/**
 * The wait for a bot's report that it is online, after a start: the check of an Update inside its operation, and the wait
 * after a work, which holds no lock. It stores nothing: containerManager keeps the waits of the works and their ends.
 */

import { BotReport, saysMaintenance, waitForReport, WaitingRule } from './botReport';

/** How long the wait lasts, and how long a waiting report may stand after the start. */
export const UPDATE_CHECK = { boundMs: 10 * 60_000, waitingMs: 60_000 };
/** How long a waiting report may stand after the save that settled an order Running out of Maintenance or Off. */
export const LEFT_MAINTENANCE_MS = 180_000;
const LOOK_MS = 60_000;

export interface WaitOptions {
  /** A schema backup moved the bounds before, and no second one does. */
  clockMoved?: boolean;
  /** Called with the end of the backup from which both bounds count again. */
  onBackup?: (end: number) => void;
  rule?: WaitingRule;
  /** Whether docker shows the app running, null when it did not answer. Asked at a report that can end the wait well and every 60 s. */
  appRuns?: () => Promise<boolean | null>;
}

/** `report`: null when none ended the wait. `gone`: docker showed no running app at a report that would end it well, or at two looks in a row. `runs`: docker showed it running at that report. */
export interface WaitAnswer { report: BotReport | null; clockMoved: boolean; gone?: true; runs?: true }

/**
 * The report after `since` (ms) that ends the wait; an abort of `signal` ends it without one. Both bounds count once more
 * from the end of the first schema backup the bot asked for after `since`.
 */
export async function waitOnline(botId: string, since: number, signal?: AbortSignal, options: WaitOptions = {}): Promise<WaitAnswer> {
  const { appRuns } = options;
  if (!appRuns) return reported(botId, since, signal, options);
  const wait = new AbortController();
  const stop = (): void => wait.abort();
  let missed = false;
  let gone = false;
  const looks = setInterval(() => {
    void appRuns().catch(() => null).then((runs) => {
      if (runs === false && missed) {
        gone = true;
        stop();
      }
      missed = runs === false;
    });
  }, LOOK_MS);
  looks.unref?.();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const answer = await reported(botId, since, wait.signal, options);
    if (gone) return { ...answer, gone: true };
    const { report } = answer;
    if (!report || (report.state !== 'online' && !saysMaintenance(report, true))) return answer;
    const runs = await appRuns().catch(() => null);
    return { ...answer, ...(runs === null ? {} : runs ? { runs } : { gone: true as const }) };
  } finally {
    clearInterval(looks);
    signal?.removeEventListener('abort', stop);
  }
}

async function reported(botId: string, since: number, signal: AbortSignal | undefined, { clockMoved = false, onBackup, rule }: WaitOptions): Promise<WaitAnswer> {
  const { boundMs, waitingMs } = UPDATE_CHECK;
  const report = await waitForReport(botId, since, boundMs, waitingMs, { signal, rule });
  if (clockMoved || signal?.aborted || (report && report.state !== 'waiting')) return { report, clockMoved };
  // Imported here: schemaBackup imports containerManager.
  const backupEnd = await (await import('./schemaBackup')).firstEndAfter(botId, since, signal);
  if (backupEnd === null) return { report, clockMoved };
  onBackup?.(backupEnd);
  // A clock set back since then must not make this wait longer than the bound.
  const left = Math.min(boundMs, Math.max(0, backupEnd + boundMs - Date.now()));
  return { report: await waitForReport(botId, backupEnd, left, waitingMs, { signal, rule }), clockMoved: true };
}
