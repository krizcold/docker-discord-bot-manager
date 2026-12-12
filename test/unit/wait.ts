import { vi } from 'vitest';

/** The factor test/vitest.config.ts puts on its test and hook limits. */
export const TIME_SCALE = Math.max(1, Number(process.env.SMDB_TEST_TIME_SCALE) || 1);

/** How long a wait for a condition may take: well under the config's test limit (5 s times the scale), so a wait that never holds fails its own assertion first. */
export const TEST_WAIT_MS = 3_000 * TIME_SCALE;

/** How early a real timer can fire against Date.now(). */
export const TIMER_EARLY_MS = 10;

const realNow = performance.now.bind(performance);

/** The limit of a case whose own work starts node or loads Stryker cold, which a loaded machine can stretch past the config's 5 s. */
export const CHILD_TEST_MS = 30_000 * TIME_SCALE;

/** Polls `cond` every `intervalMs` until it holds, and throws once `withinMs` of real time (a clock fake timers do not replace) has passed without it; a file that sets a longer test limit passes its own bound. */
export async function pollUntil(cond: () => unknown, intervalMs = 10, withinMs = TEST_WAIT_MS): Promise<void> {
  const end = realNow() + withinMs;
  while (!cond()) {
    if (realNow() >= end) throw new Error(`[Wait] the condition did not hold within ${Math.round(withinMs)} ms: ${cond.toString()}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Runs `run` with setTimeout, setInterval and Date faked, advancing to the next due timer after one real event-loop turn, so it is only for runs that do no real I/O. */
export async function onFakeClock<T>(run: () => Promise<T>, maxSteps = 100_000): Promise<T> {
  const turnedOn = !vi.isFakeTimers();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    let settled = false;
    const done = run().finally(() => { settled = true; });
    done.catch(() => {});
    for (let step = 0; !settled; step++) {
      if (step >= maxSteps) throw new Error(`[Wait] the run did not end within the step limit of ${maxSteps} steps of the fake clock`);
      if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
      else await new Promise((r) => setImmediate(r));
    }
    return await done;
  } finally {
    if (turnedOn) vi.useRealTimers();
  }
}
