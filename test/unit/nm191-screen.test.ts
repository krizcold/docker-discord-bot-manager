import { afterEach, describe, expect, it, vi } from 'vitest';
import { takeOverQuestion } from '../../src/cli/tui/actions';
import { replicaLines, takeOverEnvCaution } from '../../src/cli/tui/dbtext';
import { replicaBody } from './m4-fake';
import { copyRecorded, laneAccepted } from './m5-fake';
import { calls, closeAll, copyRoutes, take, TAKEOVER, tick, toDb } from './m5-lanekit';

vi.setConfig({ testTimeout: 40_000 });
afterEach(closeAll);

const answer = (requiredEnv?: unknown, over: Record<string, unknown> = {}) => ({ ok: true, value: { replica: copyRecorded(undefined, over), ...(requiredEnv ? { requiredEnv } : {}) } }) as never;
const lines = (requiredEnv?: unknown, over: Record<string, unknown> = {}) => replicaLines(answer(requiredEnv, over), String).map((l) => l.text);

const LINE = "After a take-over the bot can't serve here: its required variables CLIENT_ID and GUILD_ID are not set. Enter them with E Env on the bot screen; when the bot runs, press S Stop before that and S Start after it.";
const CAUTION = "The bot can't serve here yet: its required variables CLIENT_ID and GUILD_ID are not set. You can take over now and enter them later, with E Env on the bot screen; when the bot runs, press S Stop before that and S Start after it.";
const UNREAD = "Can't confirm the variables of the bot on this machine: the bot's env store could not be read.";
const both = { missing: ['CLIENT_ID', 'GUILD_ID'] };
const unread = { missing: [], unread: "the bot's env store could not be read" };

describe('NM191: the copy screen', () => {
  it('names the variables in one line, also while the copy is seeded again', () => {
    expect(lines(both).filter((t) => t === LINE)).toHaveLength(1);
    expect(lines(both, { provisioning: { purpose: 'reseed', phase: 'seeding', forSeconds: 3 } })).toContain(LINE);
  });

  it('writes one name and three names as a reader expects', () => {
    expect(lines({ missing: ['CLIENT_ID'] })).toContain("After a take-over the bot can't serve here: its required variable CLIENT_ID is not set. Enter it with E Env on the bot screen; when the bot runs, press S Stop before that and S Start after it.");
    expect(lines({ missing: ['A', 'B', 'C'] }).join(' ')).toContain('its required variables A, B and C are not set.');
  });

  it('shows nothing when none is missing, and says so when they could not be read', () => {
    expect(lines({ missing: [] })).toEqual(lines());
    expect(lines(unread)).toEqual([UNREAD, ...lines()]);
  });
});

describe('NM191: the question of Take over', () => {
  it('has the caution between its text and the start toggle', () => {
    const plain = takeOverQuestion(true);
    expect(takeOverQuestion(true, takeOverEnvCaution(answer(both)))).toEqual([plain[0], plain[1], CAUTION, plain[2]]);
    expect(takeOverEnvCaution(answer({ missing: ['CLIENT_ID'] }))[0]).toContain('its required variable CLIENT_ID is not set. You can take over now and enter it later');
  });

  it('has none when none is missing, and says when they are not read', () => {
    expect(takeOverEnvCaution(answer({ missing: [] }))).toEqual([]);
    expect(takeOverEnvCaution(answer())).toEqual([]);
    expect(takeOverEnvCaution(answer(unread))).toEqual([UNREAD]);
    const cant = "Can't confirm the variables of the bot on this machine: ";
    expect(takeOverEnvCaution(null)).toEqual([`${cant}the manager has not answered yet.`]);
    expect(takeOverEnvCaution({ ok: null, text: 'timeout' })).toEqual([`${cant}no answer from the manager (timeout).`]);
    expect(takeOverEnvCaution({ ok: false, text: 'Error: boom' })).toEqual([`${cant}the manager refused the reading (Error: boom).`]);
  });

  it('shows on the screen and still takes over on Y', async () => {
    const f = copyRoutes({ replica: replicaBody(copyRecorded(), { requiredEnv: both }) })
      .on('POST', TAKEOVER, laneAccepted('op-1'));
    const v = await toDb(f, { columns: 120, rows: 50 });
    await v.until(LINE);
    await take(v, 'Take over');
    await v.until(CAUTION);
    await v.until('Y Take over');
    await tick(100);
    await v.press('y');
    await v.untilFn(() => calls(f, 'POST', TAKEOVER).length === 1);
    expect(calls(f, 'POST', TAKEOVER)[0].body).toEqual({ start: true });
  });
});
