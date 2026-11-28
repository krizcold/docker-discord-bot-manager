
import { afterEach, describe, expect, it, vi } from 'vitest';
import { actionRows, LANE_NOT_CONFIRMED, laneOutcome, RUN_AGAIN_LIMIT_MS } from '../../src/cli/tui/actions';
import { laneCall } from '../../src/cli/tui/api';
import { dumpTiming, restoreCountTiming, tocTiming } from '../../src/instance/fleetBackup';
import { START_DB_READY } from '../../src/docker/containerManager';
import { refused, Reply } from './m2-fake';
import { switchBody } from './m4-fake';
import { laneAccepted, switchFrame } from './m5-fake';
import { B, bars, calls, closeAll, mainLaneBot, mainRoutes, take, tick, toDb, wsFake } from './m5-lanekit';

vi.setConfig({ testTimeout: 40_000 });
afterEach(closeAll);

const ALONE = { mode: 'stream', phase: 'stopped', machine: 'copy.example', at: '2026-11-20T10:00:00.000Z' };
const WAITING = { ...ALONE, phase: 'waiting' };
const F = 'pre-receive-2026-11-20T11-00-00-000Z.dump';

const RUN_AGAIN = `${B}/fleet-run-again`;
const question = (error: string, confirmDump: string): Reply => refused(409, { success: false, error, needsConfirm: true, confirmDump });
const alonePage = (fleetDb: Record<string, unknown> = {}) => mainRoutes({
  bot: mainLaneBot({ handover: ALONE, ...fleetDb }, { noAddress: true, takeBack: true }),
  switch: switchBody({ handover: ALONE, noAddress: true, takeBack: true, runAgain: true, generation: null }),
});

describe('NM42 row 15b: the terminal', () => {
  it('actionRows offers runagain from the served runAgain flag alone', () => {
    const kinds = (fleetDb: Record<string, unknown>, runAgain: boolean) => actionRows('main', { switch: { ok: true, value: { lines: [], copies: [], noAddress: true, runAgain } } as never }, mainLaneBot(fleetDb) as never).map(r => r.kind);
    expect(kinds({ handover: ALONE }, true)).toContain('runagain');
    expect(kinds({ handover: WAITING }, true)).toContain('runagain');
    expect(kinds({ handover: ALONE }, false)).not.toContain('runagain');
    expect(kinds({ handover: ALONE, receive: { expiresAt: 'x' } }, false)).not.toContain('runagain');
    expect(kinds({ handover: { ...ALONE, host: 'copy.example' } }, false)).not.toContain('runagain');
  });

  it('laneOutcome and the not-confirmed text name running the main here again', () => {
    expect(laneOutcome('run-again', { kind: 'refused', text: '' })).toEqual({ ok: false, text: 'Running the main here again was refused' });
    expect(laneOutcome('run-again', { kind: 'ended', ok: true, text: '' })).toEqual({ ok: true, text: 'Running the main here again finished.' });
    expect(LANE_NOT_CONFIRMED['run-again']).toBe('Cancelled: nothing was changed.');
  });

  it('laneCall keeps confirmDump, \'\' included, and its can\'t confirm names the op', async () => {
    const f = wsFake();
    f.on('POST', RUN_AGAIN, question('Q', ''));
    expect(await laneCall(f.client, 'b1', 'POST', RUN_AGAIN, {}, { op: 'run-again', limitMs: 5000 })).toEqual({ kind: 'question', text: 'Q', confirmDump: '' });
    f.on('POST', RUN_AGAIN, laneAccepted('op-1'));
    expect(await laneCall(f.client, 'b1', 'POST', RUN_AGAIN, {}, { op: 'run-again', limitMs: 200 })).toEqual({
      kind: 'unconfirmed', text: "Can't confirm running the main here again: no result came within 200 ms; it may still be running. The Move lines show what stands.",
    });
  });

  it('the row sends the route; Y Confirm sends confirm with confirmDump; another key sends nothing more', async () => {
    const answers: Reply[] = [question('Q1', F), laneAccepted('op-1')];
    const f = alonePage().on('POST', RUN_AGAIN, () => answers.shift()!);
    const v = await toDb(f);
    await take(v, 'Run the main here again');
    await v.until('Y Confirm');
    await v.press('n');
    await v.until(LANE_NOT_CONFIRMED['run-again']);
    expect(calls(f, 'POST', RUN_AGAIN).map(c => c.body)).toEqual([undefined]);
    answers.unshift(question('Q1', F));
    await take(v, 'Run the main here again');
    await v.until('Y Confirm');
    await v.press('y');
    await v.until('Working on mybot');
    expect(calls(f, 'POST', RUN_AGAIN).map(c => c.body)).toEqual([undefined, undefined, { confirm: true, confirmDump: F }]);
    f.emit('bot:switch', switchFrame('op-1', true, 'DONE TEXT'));
    await v.until('DONE TEXT');
  });

  it('a question after a confirm asks again with "The question changed; read it again:"', async () => {
    const answers: Reply[] = [question('Q1', ''), question('Q2', F), laneAccepted('op-1')];
    const f = alonePage().on('POST', RUN_AGAIN, () => answers.shift()!);
    const v = await toDb(f);
    await take(v, 'Run the main here again');
    await v.until('Y Confirm');
    await v.press('y');
    await v.until('The question changed; read it again:');
    await v.until('Y Confirm');
    await v.press('y');
    await v.until('Working on mybot');
    expect(calls(f, 'POST', RUN_AGAIN).map(c => c.body)).toEqual([undefined, { confirm: true, confirmDump: '' }, { confirm: true, confirmDump: F }]);
    await tick(30);
    expect(bars(v.frame())).not.toContain('Y Confirm');
  });
});

describe('NM42 row 21: the terminal\'s limit', () => {
  it('RUN_AGAIN_LIMIT_MS is at least the named sum of the restore\'s bounds', () => {
    const sum = dumpTiming.snapshotTimeoutMs + dumpTiming.dumpTimeoutMs + dumpTiming.conflictBudgetMs
      + dumpTiming.dumpTimeoutMs
      + dumpTiming.dumpTimeoutMs + 30_000
      + restoreCountTiming.ms
      + 2 * tocTiming.backstopMs
      + 2 * START_DB_READY.deadlineMs;
    expect(RUN_AGAIN_LIMIT_MS).toBeGreaterThanOrEqual(sum);
    expect(RUN_AGAIN_LIMIT_MS).toBe(60 * 60_000);
  });
});
