import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The wait for the end of a bot's schema backup, on a clock the test moves; what the slot of the backups answers is h.dump.
const h = vi.hoisted(() => ({ id: '1793097000123456|16384', dump: null as any }));

vi.mock('../../src/docker/containerManager', () => ({
  getBot: () => ({ fleetDb: { containerName: 'bot-a-postgres', db: 'app' } }),
  scrubbedRecordText: (_botId: string, text: string) => text,
}));
vi.mock('../../src/instance/dbLogin', () => ({
  workPsql: () => ({}),
  runCall: async () => ({ ok: true, stdout: `${h.id}\n`, stderr: '' }),
}));
vi.mock('../../src/instance/fleetBackup', () => ({ recentDumpOfChange: () => null, schemaDump: () => h.dump }));

import { firstEndAfter, schemaBackup } from '../../src/instance/schemaBackup';

const SEC = 1000;
const MIN = 60 * SEC;
const NOW = Date.UTC(2026, 11, 31, 12);

const ask = (botId: string) => schemaBackup(botId, { from: 10, to: 12, database: h.id, ask: 'ask-one-0001' });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The bot asks while an hourly dump holds the slot. */
async function asksForTheSlot(botId: string): Promise<void> {
  h.dump = { waits: true };
  expect(await ask(botId)).toEqual({ state: 'running' });
}
/** The bot asks and its dump starts; the answer ends that dump. */
async function dumpStarts(botId: string): Promise<() => void> {
  let end: () => void = () => {};
  h.dump = { ended: new Promise(resolve => { end = () => resolve({ file: 'x.dump' }); }) };
  expect(await ask(botId)).toEqual({ state: 'running' });
  return end;
}
/** A wait, and what it ended with: 'waits' until then. */
function waitFrom(botId: string, since: number, signal?: AbortSignal): { answer: number | null | 'waits' } {
  const wait: { answer: number | null | 'waits' } = { answer: 'waits' };
  void firstEndAfter(botId, since, signal).then(end => { wait.answer = end; });
  return wait;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
});
afterEach(() => { vi.useRealTimers(); });

describe('the first end of a schema backup after a moment', () => {
  it('none runs and the bot asked for none: null at once', async () => {
    const wait = waitFrom('none', NOW);
    await pass(0);
    expect(wait.answer).toBeNull();
  });

  it('a backup runs: the wait ends with it, and answers when it ended', async () => {
    const end = await dumpStarts('runs');
    const wait = waitFrom('runs', NOW);
    await pass(5 * MIN);
    expect(wait.answer).toBe('waits');
    end();
    await pass(0);
    expect(wait.answer).toBe(NOW + 5 * MIN);
  });

  it('the backup ended a few seconds after the bot had to wait for the slot: its end is answered at once', async () => {
    await asksForTheSlot('ended');
    await pass(5 * SEC);
    const end = await dumpStarts('ended');
    await pass(2 * SEC);
    end();
    await pass(SEC);
    const wait = waitFrom('ended', NOW);
    await pass(0);
    expect(wait.answer).toBe(NOW + 7 * SEC);
  });

  it('the signal was aborted before the wait began, while the bot waits for the slot: null at once', async () => {
    await asksForTheSlot('aborted');
    const wait = waitFrom('aborted', NOW, AbortSignal.abort());
    await pass(0);
    expect(wait.answer).toBeNull();
  });

  it('the slot does not come free while the bot goes on asking: the wait ends after 20 minutes with null', async () => {
    await asksForTheSlot('slot');
    const wait = waitFrom('slot', NOW);
    for (let asked = 0; asked < 59; asked++) {
      await pass(20 * SEC);
      await asksForTheSlot('slot');
    }
    await pass(19 * SEC);
    expect(wait.answer).toBe('waits');
    await pass(SEC);
    expect(wait.answer).toBeNull();
  });
});
