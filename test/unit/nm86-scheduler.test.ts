import { beforeEach, describe, expect, it, vi } from 'vitest';

// NM86 test 11: which commits the scheduled update takes after an update that did not end well.
const st = vi.hoisted(() => ({ bot: {} as Record<string, unknown>, head: '', rebuilt: 0, onFetch: null as null | (() => void), onHead: null as null | (() => void), fault: null as string | null }));

vi.mock('../../src/docker/containerManager', () => ({
  registryFault: () => st.fault,
  getAllBots: () => (st.fault ? [] : [{ ...st.bot }]),
  getBot: () => (st.fault ? null : { ...st.bot }),
  withoutRecordSecrets: (b: unknown) => b,
  pullAndRebuild: async () => { st.rebuilt++; return { success: true }; },
}));
vi.mock('../../src/source/sourceManager', () => ({
  getSource: (id: string) => ({ id, lastCommitHash: st.head }),
  readSourceHead: async () => { st.onHead?.(); return st.head; },
  fetchSource: async () => { st.onFetch?.(); return { hasUpdates: false, behindBy: 0 }; },
}));

import { endUpdate } from '../../src/instance/updateOutcome';
import type { InstanceConfig, UpdateOutcome } from '../../src/types';

const OLD = 'a'.repeat(40);
const BAD = 'b'.repeat(40);
const FIX = 'c'.repeat(40);

async function tick(): Promise<number> {
  vi.resetModules();
  const updater = await import('../../src/instance/instanceUpdater');
  let run: () => void = () => {};
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { run = fn; return 0; }) as unknown as typeof setInterval);
  updater.startInstanceUpdater();
  spy.mockRestore();
  st.rebuilt = 0;
  run();
  await new Promise(r => setTimeout(r, 20));
  updater.stopInstanceUpdater();
  return st.rebuilt;
}
/** An Update of the bot ends so, recorded as the manager records it. */
const ended = (result: UpdateOutcome['result'], to?: string) =>
  endUpdate(st.bot as unknown as InstanceConfig, { id: 'u1', result, ...(to ? { to } : {}), startedAt: '', finishedAt: '', text: '' }, false, false);

beforeEach(() => {
  st.onFetch = null;
  st.onHead = null;
  st.fault = null;
  st.head = BAD;
  st.bot = { id: 'a', displayName: 'a', autoUpdate: true, autoUpdateInterval: 60_000, sourceType: 'git', sourceId: 's1', lastBuiltCommit: OLD };
});

describe('NM86 11. the scheduled update', () => {
  it.each(['failed', 'not-online', 'went-back'] as const)('skips a commit whose update ended %s and takes the next one', async (result) => {
    ended(result, BAD);
    expect(await tick()).toBe(0);
    st.head = FIX;
    expect(await tick()).toBe(1);
  });

  it('reads an outcome that arrived while the source was fetched', async () => {
    st.onFetch = () => { ended('failed', BAD); };
    expect(await tick()).toBe(0);
  });

  it('takes a commit when the last update ended updated, or failed before it knew its commit', async () => {
    ended('updated', OLD);
    expect(await tick()).toBe(1);
    ended('failed');
    expect(await tick()).toBe(1);
  });

  it.each(['failed', 'not-online', 'went-back'] as const)('NM92: a commit whose update ended %s is skipped also after an update that failed before it knew its commit, until one ends updated', async (result) => {
    ended(result, BAD);
    ended('failed');
    expect(await tick()).toBe(0);
    st.head = FIX;
    expect(await tick()).toBe(1);
    st.head = BAD;
    ended('updated', OLD);
    expect(await tick()).toBe(1);
  });

  it('NM92: a commit that failed and then ended updated is not skipped any more, also when the build of it was not recorded', async () => {
    ended('failed', BAD);
    expect(st.bot.skipCommit).toBe(BAD);
    ended('updated', BAD);
    expect(st.bot).not.toHaveProperty('skipCommit');
    expect(await tick()).toBe(1);
  });

  it('after a cut update that failed when it was run again, waits for a new commit and then updates', async () => {
    st.bot.lastBuiltCommit = null;
    ended('failed', BAD);
    expect(await tick()).toBe(0);
    st.head = FIX;
    expect(await tick()).toBe(1);
  });

  it('with no built commit: nothing without an earlier update, and nothing for the commit the last one updated to', async () => {
    st.bot.lastBuiltCommit = null;
    expect(await tick()).toBe(0);
    ended('updated', BAD);
    expect(await tick()).toBe(0);
  });
});

describe('NM165 a check whose instances.json stops reading', () => {
  it.each(['onFetch', 'onHead'] as const)('stopped at %s: a line names the bot and the file, and the check runs again at the first tick that reads, whatever the hour, once', async (at) => {
    vi.resetModules();
    const updater = await import('../../src/instance/instanceUpdater');
    let run: () => void = () => {};
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { run = fn; return 0; }) as unknown as typeof setInterval);
    updater.startInstanceUpdater();
    interval.mockRestore();
    const warned: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((l: unknown) => { warned.push(String(l)); });
    const next = async () => { st.rebuilt = 0; run(); await new Promise(r => setTimeout(r, 20)); return st.rebuilt; };
    try {
      const hour = new Date().getHours();
      Object.assign(st.bot, { displayName: 'Aurora', autoUpdateInterval: 86_400_000, autoUpdateHour: hour });
      st[at] = () => { st.fault = 'The registry cannot be read.'; };
      expect(await next()).toBe(0);
      expect(warned).toEqual(['[InstanceUpdater] The update check of Aurora stopped and runs again once the file reads: The registry cannot be read.']);
      expect(await next()).toBe(0);
      expect(warned[1]).toBe('[InstanceUpdater] Tick skipped: The registry cannot be read.');
      Object.assign(st, { fault: null, onFetch: null, onHead: null });
      st.bot.autoUpdateHour = (hour + 12) % 24;
      expect(await next()).toBe(1);
      expect(await next()).toBe(0);
    } finally {
      warn.mockRestore();
      updater.stopInstanceUpdater();
    }
  });

  it('a daily check cut in its hour and run again later that day leaves the next day\'s check in its hour', async () => {
    vi.resetModules();
    const updater = await import('../../src/instance/instanceUpdater');
    let run: () => void = () => {};
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => { run = fn; return 0; }) as unknown as typeof setInterval);
    updater.startInstanceUpdater();
    interval.mockRestore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['Date'] });
    const at = async (day: number, hour: number, minute: number) => {
      vi.setSystemTime(new Date(2026, 11, day, hour, minute));
      st.rebuilt = 0;
      run();
      await new Promise(r => setTimeout(r, 20));
      return st.rebuilt;
    };
    try {
      Object.assign(st.bot, { autoUpdateInterval: 86_400_000, autoUpdateHour: 4 });
      st.onFetch = () => { st.fault = 'The registry cannot be read.'; };
      expect(await at(22, 4, 10)).toBe(0);
      Object.assign(st, { fault: null, onFetch: null });
      expect(await at(22, 14, 0)).toBe(1);
      expect(await at(22, 14, 1)).toBe(0);
      expect(await at(23, 3, 59)).toBe(0);
      expect(await at(23, 4, 0)).toBe(1);
      expect(await at(23, 4, 1)).toBe(0);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
      updater.stopInstanceUpdater();
    }
  });
});
