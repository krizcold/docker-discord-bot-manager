import * as containerManager from '../docker/containerManager';
import type { InstanceConfig } from '../types';

/** A kind of work that a restart of the manager can cut and that the manager's start takes up again. */
export interface CutWork {
  /** What names the cut work on a bot's record; null when the record holds none. */
  mark: (inst: InstanceConfig) => string | number | null;
  takeUp: (inst: InstanceConfig) => Promise<void>;
}

export const CUT_WORK_TIMING = { tickMs: 15_000 };

/**
 * The kinds whose take-up at the start met an unreadable list of bots. `begun`: the bots whose work of the kind began in
 * this process, so no restart cut it. `left`: the marks of the cut work as the first list that read held them.
 */
const waiting = new Map<CutWork, { begun: Set<string>; left: Map<string, string | number> | null }>();
let timer: NodeJS.Timeout | null = null;

const WAITS = () => 'While the list of bots cannot be read, the manager can\'t confirm whether its restart cut a data migration, the seed of a database copy or the test restore of a backup. '
  + `One that it cut waits, and the manager takes it up within ${CUT_WORK_TIMING.tickMs / 1000} seconds after the list reads again.`;

const FOR_A_MOMENT = () => 'The list of bots could not be read for a moment while the manager started, so work that its restart cut is still open; '
  + `the manager takes it up within ${CUT_WORK_TIMING.tickMs / 1000} seconds.`;

/** What waits for the list of bots, for the Manager screen; null when nothing does or the list reads. */
export function cutWorkWaiting(): string | null {
  const fault = waiting.size > 0 ? containerManager.registryFault() : null;
  return fault && `${WAITS()} ${fault}`;
}

/** Called at the manager's start in place of a take-up that found the list of bots unreadable, or that it hid from it for a moment. A kind that waits already keeps what it knows. */
export function waitForList(work: CutWork): void {
  if (waiting.has(work)) return;
  const fault = containerManager.registryFault();
  if (waiting.size === 0) console.warn(`[Init] ${fault ? `${WAITS()} ${fault}` : FOR_A_MOMENT()}`);
  waiting.set(work, { begun: new Set(), left: null });
  timer ??= setInterval(() => { void takeUpCutWork(); }, CUT_WORK_TIMING.tickMs);
  timer.unref?.();
}

/** Work of this kind began on the bot in this process, at an operator's press or at its take-up: it is not taken up again. */
export function begun(work: CutWork, botId: string): void {
  waiting.get(work)?.begun.add(botId);
}

/** One tick: once the list reads, each cut work is taken up once; a bot that is busy, or a list that stopped reading, leaves it for the next tick. */
export async function takeUpCutWork(): Promise<void> {
  for (const [work, w] of [...waiting]) {
    const bots = containerManager.listedBots();
    if (!bots || containerManager.isShuttingDown()) return;
    if (!w.left) {
      w.left = new Map();
      for (const b of bots) {
        const mark = work.mark(b);
        if (mark !== null) w.left.set(b.id, mark);
      }
    }
    for (const [id, mark] of [...w.left]) {
      const read = (): InstanceConfig | 'over' | null => {
        const list = containerManager.listedBots();
        if (!list) return null;
        const inst = list.find(b => b.id === id);
        return inst && !w.begun.has(id) && work.mark(inst) === mark ? inst : 'over';
      };
      const inst = read();
      if (!inst || containerManager.isShuttingDown()) return;
      if (inst !== 'over') {
        if (containerManager.isBotBusy(id)) continue;
        try {
          await work.takeUp(inst);
        } catch (err) {
          console.error(`[Init] ${inst.displayName}: work that the manager's restart cut could not be taken up, and the manager tries again in ${CUT_WORK_TIMING.tickMs / 1000} seconds: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (read() === 'over') w.left.delete(id);
    }
    if (w.left.size === 0) waiting.delete(work);
  }
  if (waiting.size === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
}
