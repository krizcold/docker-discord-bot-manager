import { beforeEach, describe, expect, it, vi } from 'vitest';

// NM86 test 11: which commits the scheduled update takes after an update that did not end well.
const st = vi.hoisted(() => ({ bot: {} as Record<string, unknown>, head: '', rebuilt: 0, onFetch: null as null | (() => void) }));

vi.mock('../../src/docker/containerManager', () => ({
  registryFault: () => null,
  getAllBots: () => [{ ...st.bot }],
  getBot: () => ({ ...st.bot }),
  withoutRecordSecrets: (b: unknown) => b,
  pullAndRebuild: async () => { st.rebuilt++; return { success: true }; },
}));
vi.mock('../../src/source/sourceManager', () => ({
  getSource: (id: string) => ({ id, lastCommitHash: st.head }),
  readSourceHead: async () => st.head,
  fetchSource: async () => { st.onFetch?.(); return { hasUpdates: false, behindBy: 0 }; },
}));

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
const last = (result: string, to?: string) => ({ id: 'u1', result, ...(to ? { to } : {}), startedAt: '', finishedAt: '', text: '' });

beforeEach(() => {
  st.onFetch = null;
  st.head = BAD;
  st.bot = { id: 'a', displayName: 'a', autoUpdate: true, autoUpdateInterval: 60_000, sourceType: 'git', sourceId: 's1', lastBuiltCommit: OLD };
});

describe('NM86 11. the scheduled update', () => {
  it.each(['failed', 'not-online'])('skips a commit whose update ended %s and takes the next one', async (result) => {
    st.bot.lastUpdate = last(result, BAD);
    expect(await tick()).toBe(0);
    st.head = FIX;
    expect(await tick()).toBe(1);
  });

  it('reads an outcome that arrived while the source was fetched', async () => {
    st.onFetch = () => { st.bot.lastUpdate = last('failed', BAD); };
    expect(await tick()).toBe(0);
  });

  it('takes a commit when the last update ended updated, or failed before it knew its commit', async () => {
    st.bot.lastUpdate = last('updated', OLD);
    expect(await tick()).toBe(1);
    st.bot.lastUpdate = last('failed');
    expect(await tick()).toBe(1);
  });

  it('after a cut update that failed when it was run again, waits for a new commit and then updates', async () => {
    Object.assign(st.bot, { lastBuiltCommit: null, lastUpdate: last('failed', BAD) });
    expect(await tick()).toBe(0);
    st.head = FIX;
    expect(await tick()).toBe(1);
  });

  it('with no built commit: nothing without an earlier update, and nothing for the commit the last one updated to', async () => {
    st.bot.lastBuiltCommit = null;
    expect(await tick()).toBe(0);
    st.bot.lastUpdate = last('updated', BAD);
    expect(await tick()).toBe(0);
  });
});
