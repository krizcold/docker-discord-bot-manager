import { getEventListeners } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IN_MAINTENANCE_DETAIL, recordReport, waitForReport, WaitingRule } from '../../src/instance/botReport';
import { waitOnline } from '../../src/instance/onlineWait';

const MIN = 60_000;
const START = 5_000_000;

afterEach(() => { vi.useRealTimers(); });

describe('NMM: the wait for a report', () => {
  it('a held report with the words of a maintenance is answered as held, without the word of docker', async () => {
    vi.useFakeTimers({ now: START });
    recordReport('held', 'held', IN_MAINTENANCE_DETAIL);
    await expect(waitOnline('held', START - 1, undefined, { appRuns: async () => false }))
      .resolves.toEqual({ report: { state: 'held', detail: IN_MAINTENANCE_DETAIL, at: START }, clockMoved: false });
  });

  it('a wait whose signal is aborted already ends at once without a report, also when the bot is online', async () => {
    vi.useFakeTimers({ now: START });
    recordReport('aborted', 'online');
    const got = vi.fn();
    waitForReport('aborted', START - 1, 10 * MIN, MIN, { signal: AbortSignal.abort() }).then(got);
    waitForReport('silent', START - 1, 10 * MIN, MIN, { signal: AbortSignal.abort() }).then(got);
    await vi.advanceTimersByTimeAsync(0);
    expect(got.mock.calls).toEqual([[null], [null]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a wait that ended by a report or at its bound leaves nothing on the signal of its caller', async () => {
    vi.useFakeTimers({ now: START });
    const { signal } = new AbortController();
    const byReport = waitForReport('told', START, 10 * MIN, MIN, { signal });
    const byBound = waitForReport('untold', START, MIN, MIN, { signal });
    expect(getEventListeners(signal, 'abort')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    recordReport('told', 'online');
    await expect(byReport).resolves.toMatchObject({ state: 'online' });
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MIN);
    await expect(byBound).resolves.toBeNull();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('a rule that moves to a later time keeps a waiting report from ending the wait at the earlier one', async () => {
    vi.useFakeTimers({ now: START });
    const rule: WaitingRule = { from: START + 2 * MIN };
    const got = vi.fn();
    waitForReport('moved', START, 10 * MIN, MIN, { rule }).then(got);
    await vi.advanceTimersByTimeAsync(1000);
    recordReport('moved', 'waiting', 'no token');
    rule.from = START + 4 * MIN;
    rule.moved!();
    await vi.advanceTimersByTimeAsync(4 * MIN - 1001);
    expect(got).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(got.mock.calls).toEqual([[{ state: 'waiting', detail: 'no token', at: START + 1000 }]]);
  });

  it('a rule without a time lets a waiting report end the wait only at the bound', async () => {
    vi.useFakeTimers({ now: START });
    recordReport('unset', 'waiting', 'no token');
    const got = vi.fn();
    waitForReport('unset', START - 1, 10 * MIN, MIN, { rule: { from: null } }).then(got);
    await vi.advanceTimersByTimeAsync(10 * MIN - 1);
    expect(got).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(got.mock.calls).toEqual([[{ state: 'waiting', detail: 'no token', at: START }]]);
  });
});
