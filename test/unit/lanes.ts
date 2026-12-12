import { afterEach, expect, vi } from 'vitest';
import * as fleetBackupGuards from '../../src/instance/fleetBackupGuards';

const FAKE_CLOCK_END_MS = 120_000;
const FAKE_CLOCK_STEP_MS = 1_000;
const realSetTimeout = globalThis.setTimeout;

export function trackLanes() {
  const running = new Set<Promise<unknown>>();
  const tracked = <T>(run: Promise<T>): Promise<T> => {
    running.add(run);
    run.then(() => running.delete(run), () => running.delete(run));
    return run;
  };
  const wrap = <F extends (...args: any[]) => Promise<any>>(fn: F): F => ((...args: Parameters<F>) => tracked(fn(...args))) as F;
  const untilFree = (botId: string, limitMs = 60_000): Promise<void> => tracked(new Promise<void>(resolve => {
    let polls = Math.ceil(limitMs / 10);
    const poll = (): void => {
      if (!fleetBackupGuards.isFleetBackupBusy(botId) || --polls <= 0) resolve();
      else realSetTimeout(poll, 10);
    };
    poll();
  }));
  // One per file, at the top level: vitest skips the later afterEach hooks of a file once one throws.
  const settleAfterEach = (botIds: readonly string[], opts: { openGate?: () => unknown; after?: () => unknown } = {}): void => {
    afterEach(async () => {
      const errors: unknown[] = [];
      try {
        await opts.openGate?.();
        for (let ms = 0; running.size > 0 && vi.isFakeTimers() && ms < FAKE_CLOCK_END_MS; ms += FAKE_CLOCK_STEP_MS) {
          await vi.advanceTimersByTimeAsync(FAKE_CLOCK_STEP_MS);
        }
      } catch (e) { errors.push(e); }
      if (vi.isFakeTimers()) vi.useRealTimers();
      await Promise.allSettled([...running]);
      const busy = botIds.filter(id => fleetBackupGuards.isFleetBackupBusy(id));
      for (const id of botIds) fleetBackupGuards.releaseFleetBackupBusy(id);
      try { await opts.after?.(); } catch (e) { errors.push(e); }
      if (errors.length > 0) throw errors[0];
      expect(busy).toEqual([]);
    });
  };
  return { tracked, wrap, untilFree, settleAfterEach };
}
