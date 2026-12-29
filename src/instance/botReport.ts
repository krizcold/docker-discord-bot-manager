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

/** The two details with which a `waiting` says that the bot is in maintenance, word for word; Endpoints.md gives them to every bot. */
export const IN_MAINTENANCE_DETAIL = 'in maintenance';
/** Says it only while the manager itself has blocked the login. */
export const LOGIN_REFUSED_DETAIL = 'the database refuses the login of the bot';

export function saysMaintenance(report: BotReport, loginBlocked: boolean): boolean {
  return report.state === 'waiting' && (report.detail === IN_MAINTENANCE_DETAIL || (loginBlocked && report.detail === LOGIN_REFUSED_DETAIL));
}

/** What is said of a bot that reported `held` or `waiting` without a detail. */
export function silentReason(state: string): string {
  return state === 'held' ? 'it stopped trying and gave no reason' : 'it waits for something and did not say what';
}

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

/** From when a waiting report may end a wait beside its own `waitingMs` (ms); null: not before the bound. `moved`: called after `from` changed. */
export interface WaitingRule { from: number | null; moved?: () => void }

/**
 * The first online or held report that arrives after `since` (ms), or null once `boundMs` has passed or `signal` aborts.
 * A waiting report that arrived after `since` ends it too, once `waitingMs` have passed since then. With `rule` it does not
 * before the time the rule gives, and one that stands at the bound ends it there.
 */
export function waitForReport(botId: string, since: number, boundMs: number, waitingMs = 60_000, { signal, rule }: { signal?: AbortSignal; rule?: WaitingRule } = {}): Promise<BotReport | null> {
  const waitingEnds = (): number => (rule?.from === null ? Infinity : Math.max(since + waitingMs, rule?.from ?? 0));
  const ends = (report: BotReport | undefined): report is BotReport => !!report && report.at > since
    && (report.state === 'online' || report.state === 'held' || (report.state === 'waiting' && Date.now() >= waitingEnds()));
  const standing = (): BotReport | null => {
    const now = reports.get(botId);
    return now && now.at > since && now.state === 'waiting' ? now : null;
  };
  if (signal?.aborted) return Promise.resolve(null);
  const last = reports.get(botId);
  if (ends(last)) return Promise.resolve(last);
  return new Promise((resolve) => {
    const waiting = listeners.get(botId) ?? new Set();
    listeners.set(botId, waiting);
    let stands: NodeJS.Timeout | undefined;
    const finish = (report: BotReport | null): void => {
      clearTimeout(timer);
      clearTimeout(stands);
      waiting.delete(listener);
      if (waiting.size === 0 && listeners.get(botId) === waiting) listeners.delete(botId);
      signal?.removeEventListener('abort', stop);
      if (rule) delete rule.moved;
      resolve(report);
    };
    const stop = (): void => finish(null);
    const listener = (report: BotReport): void => { if (ends(report)) finish(report); };
    const timer = setTimeout(() => finish(rule ? standing() : null), boundMs);
    timer.unref?.();
    const lookAtStanding = (): void => {
      clearTimeout(stands);
      const from = waitingEnds();
      if (from === Infinity || (!rule && boundMs <= waitingMs)) return;
      stands = setTimeout(() => {
        const now = standing();
        if (now) finish(now);
      }, Math.max(0, from - Date.now()));
      stands.unref?.();
    };
    lookAtStanding();
    if (rule) rule.moved = lookAtStanding;
    signal?.addEventListener('abort', stop, { once: true });
    waiting.add(listener);
  });
}

export function forgetReport(botId: string): void {
  reports.delete(botId);
}
