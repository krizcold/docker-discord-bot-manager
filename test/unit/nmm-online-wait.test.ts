import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetReport, LOGIN_REFUSED_DETAIL, recordReport } from '../../src/instance/botReport';
import { waitOnline } from '../../src/instance/onlineWait';

const SEC = 1000;
const NOW = Date.parse('2026-12-28T10:00:00.000Z');

/** `clockMoved`: so that no wait asks for a schema backup. */
const wait = (appRuns: () => Promise<boolean | null>) => waitOnline('b1', NOW, undefined, { clockMoved: true, appRuns });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  forgetReport('b1');
});
afterEach(() => {
  forgetReport('b1');
  vi.useRealTimers();
});

describe('what docker says of the app during a wait for "online"', () => {
  it('no running app at the first look alone does not end the wait', async () => {
    const appRuns = vi.fn(async () => true).mockResolvedValueOnce(false);
    const answer = wait(appRuns);
    await vi.advanceTimersByTimeAsync(130 * SEC);
    expect(appRuns).toHaveBeenCalledTimes(2);
    recordReport('b1', 'online');
    expect(await answer).toEqual({ report: { state: 'online', at: NOW + 130 * SEC }, clockMoved: true, runs: true });
  });

  it('a bot that says why it stopped trying keeps that answer when its app has ended', async () => {
    const answer = wait(async () => false);
    await vi.advanceTimersByTimeAsync(5 * SEC);
    recordReport('b1', 'held', 'no token is set');
    expect(await answer).toEqual({ report: { state: 'held', detail: 'no token is set', at: NOW + 5 * SEC }, clockMoved: true });
  });

  it('a bot whose login the database refuses, and whose app is gone when that ends the wait, is told as gone', async () => {
    const answer = wait(async () => false);
    await vi.advanceTimersByTimeAsync(5 * SEC);
    recordReport('b1', 'waiting', LOGIN_REFUSED_DETAIL);
    await vi.advanceTimersByTimeAsync(56 * SEC);
    expect(await answer).toEqual({ report: { state: 'waiting', detail: LOGIN_REFUSED_DETAIL, at: NOW + 5 * SEC }, clockMoved: true, gone: true });
  });

  it('a question to docker that fails at the online does not make the app gone', async () => {
    const answer = wait(async () => { throw new Error('docker did not answer'); });
    await vi.advanceTimersByTimeAsync(5 * SEC);
    recordReport('b1', 'online');
    expect(await answer).toEqual({ report: { state: 'online', at: NOW + 5 * SEC }, clockMoved: true });
  });
});
