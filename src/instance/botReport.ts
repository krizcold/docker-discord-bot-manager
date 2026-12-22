/**
 * What each bot last said about itself through its status hook. Kept in memory only.
 */

export const REPORT_STATES = ['starting', 'online', 'waiting', 'held'] as const;
export type ReportState = typeof REPORT_STATES[number];

export interface BotReport {
  state: ReportState;
  detail?: string;
  /** When it arrived (ms). */
  at: number;
}

export const REPORT_STALE_MS = 3 * 60_000;

const reports = new Map<string, BotReport>();
const listeners = new Map<string, Set<(report: BotReport) => void>>();

export function recordReport(botId: string, state: ReportState, detail?: string): void {
  const report: BotReport = { state, ...(detail ? { detail } : {}), at: Date.now() };
  reports.set(botId, report);
  for (const listener of [...(listeners.get(botId) ?? [])]) listener(report);
}

/** The bot's last report; state null once it is too old to confirm how the bot is; null for a bot that never reported. */
export function current(botId: string): BotReport | { state: null; at: number } | null {
  const report = reports.get(botId);
  if (!report) return null;
  return Date.now() - report.at > REPORT_STALE_MS ? { state: null, at: report.at } : report;
}

/**
 * The first online or held report that arrives after `since` (ms), or null once `boundMs` has passed. A waiting report
 * that arrived after `since` ends it too, once `waitingMs` have passed since then.
 */
export function waitForReport(botId: string, since: number, boundMs: number, waitingMs = 60_000): Promise<BotReport | null> {
  const ends = (report: BotReport | undefined): report is BotReport => !!report && report.at > since
    && (report.state === 'online' || report.state === 'held' || (report.state === 'waiting' && Date.now() - since >= waitingMs));
  const last = reports.get(botId);
  if (ends(last)) return Promise.resolve(last);
  return new Promise((resolve) => {
    const waiting = listeners.get(botId) ?? new Set();
    listeners.set(botId, waiting);
    const finish = (report: BotReport | null): void => {
      clearTimeout(timer);
      clearTimeout(standing);
      waiting.delete(listener);
      if (waiting.size === 0 && listeners.get(botId) === waiting) listeners.delete(botId);
      resolve(report);
    };
    const listener = (report: BotReport): void => { if (ends(report)) finish(report); };
    const timer = setTimeout(() => finish(null), boundMs);
    const standing = boundMs <= waitingMs ? undefined : setTimeout(() => {
      const now = reports.get(botId);
      if (now && now.at > since && now.state === 'waiting') finish(now);
    }, Math.max(0, since + waitingMs - Date.now()));
    waiting.add(listener);
  });
}

export function forgetReport(botId: string): void {
  reports.delete(botId);
}
