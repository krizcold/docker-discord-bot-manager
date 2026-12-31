import { describe, expect, it } from 'vitest';
import { baseOfWaiting, cutJoined, endOfWait } from '../../src/instance/work';

describe('the text of a work without the sentence that the manager waits', () => {
  it('loses that sentence at its end alone, also for a bot that is named by the same words', () => {
    const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';
    expect(baseOfWaiting(`${WAITS} was restarted. ${WAITS}`)).toBe(`${WAITS} was restarted.`);
    expect(baseOfWaiting('B1 was restarted.')).toBe('B1 was restarted.');
  });
});

describe('the end of a wait for "online"', () => {
  it('a detail of two lines is told as one sentence, with a period at its end', () => {
    const report = { state: 'held' as const, detail: '  version 1.2 has no token\nset one in the settings ', at: 1 };
    const context = { kind: 'start', boundMs: 600_000, unsure: false, state: { before: 'running', now: 'running' }, loginBlocked: false, clean: (text: string) => text };
    expect(endOfWait(report, context)).toEqual({
      outcome: 'bad', tail: 'It is not online. It says: version 1.2 has no token set one in the settings.', step: 'failed',
    });
  });
});

describe('the outcome of a work with the end of its wait', () => {
  const TAIL = 'It is online.';

  it('stays whole when both parts together have 1000 characters', () => {
    const base = 'a'.repeat(986);
    const text = cutJoined(base, TAIL);
    expect(text).toBe(`${base} ${TAIL}`);
    expect(text).toHaveLength(1000);
  });

  it('one character more: the sentence of the work is cut there and the end of the wait stays whole', () => {
    expect(cutJoined(`${'a'.repeat(986)}b`, TAIL)).toBe(`${'a'.repeat(986)}... ${TAIL}`);
  });
});
