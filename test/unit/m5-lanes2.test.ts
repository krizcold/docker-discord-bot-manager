import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECKING_REFUSAL, NO_CODE_TEXT, NO_SEED_TEXT, STALE_QUESTION, STALE_RUNNING, STALE_TIP } from '../../src/cli/tui/actions';
import { innerWidth } from '../../src/cli/tui/app';
import { wrap } from '../../src/cli/tui/install';
import { noAnswer, ok, refused, Reply } from './m2-fake';
import { copyBot } from './m4-fake';
import {
  JOIN_CODE, laneAccepted, laneQuestion, laneRefused, MAIN_UP, NO_MAIN_RECORDED, OWN_CODE, rejoinStarted, SAME_HOST, SHARD_CAP, staleSameHost, staleVolume,
  STOP_FIRST, switchFrame, TAKEN_OVER, UNCHECKED_Q, UNPLANNED_Q, VOLUME, VOLUME_QUESTION,
} from './m5-fake';
import {
  bars, calls, closeAll, copyRoutes, db, END, ENTER, ESC, flat, held, mainLaneBot, mainRoutes, openDb, readWhole, RESEED_STALE, START, take, TAKEOVER, tick, toDb, V,
} from './m5-lanekit';

vi.setConfig({ testTimeout: 40_000 });
afterEach(closeAll);

const PIECE = JOIN_CODE.slice(10, 30);
const noCodeAnywhere = (v: V) => {
  for (const fr of v.frames) expect(fr).not.toContain(PIECE);
  expect(JSON.stringify(v.session.notice ?? '')).not.toContain(PIECE);
};
async function paste(v: V) {
  v.stdin.write(`${START}${JOIN_CODE.slice(0, 64)}\r${JOIN_CODE.slice(64)}${END}`);
  await tick(50);
  v.stdin.write('\r');
  await tick(50);
}
const TAKEOVER_TEXT = 'Make this copy the main database? The manager checks the old main first; if it handed over to this copy, nothing is lost.';

describe('m5 Take over', () => {
  it('the dialog with the start toggle on Space; another key sends nothing', async () => {
    const f = copyRoutes().on('POST', TAKEOVER, laneAccepted('op-1'));
    const v = await toDb(f);
    await take(v, 'Take over');
    await v.until(TAKEOVER_TEXT);
    await v.until('[x] Start the bot here when done (Space changes it)');
    expect(bars(v.frame())).toContain('Y Take over  Space Start on/off  any other key Cancel');
    await v.press(' ');
    await v.until('[ ] Start the bot here when done');
    await v.press(' ');
    await v.until('[x] Start the bot here when done');
    await v.press('n');
    await v.until('Cancelled: nothing was sent.');
    expect(calls(f, 'POST', TAKEOVER)).toEqual([]);
  });

  it('at 80x24 the unchecked question is shown whole before Y, and confirmUnchecked goes only with its own Y', async () => {
    const answers: Reply[] = [laneQuestion(UNCHECKED_Q, 'confirmUnchecked'), laneAccepted('op-7')];
    const f = copyRoutes().on('POST', TAKEOVER, () => answers.shift()!);
    const v = await toDb(f, { columns: 80, rows: 24 });
    await take(v, 'Take over');
    await v.until('Y Take over');
    await v.press(' ', 'y');
    await v.untilFn(() => calls(f, 'POST', TAKEOVER).length === 1);
    expect(calls(f, 'POST', TAKEOVER)[0].body).toEqual({ start: false });
    await v.until('Down More');
    // Y before the last line was on screen does nothing.
    await v.press('y', 'Y');
    await tick(100);
    expect(calls(f, 'POST', TAKEOVER)).toHaveLength(1);
    const seen = await readWhole(v, 'Y Confirm', 80);
    const want = wrap(UNCHECKED_Q, innerWidth(80));
    expect(want.length).toBeGreaterThan(24);
    for (const l of want) expect(seen).toContain(l);
    expect(calls(f, 'POST', TAKEOVER)).toHaveLength(1);
    await v.press('y', 'y');
    await v.until('Working on mybot');
    expect(calls(f, 'POST', TAKEOVER).map((c) => c.body)).toEqual([{ start: false }, { start: false, confirm: true, confirmUnchecked: true }]);
    f.emit('bot:switch', switchFrame('op-7', true, TAKEN_OVER));
    await v.until('This machine is the main now (generation 5, 2026-11-14 10:00 UTC).');
    expect(v.session.notice).toBe(`mybot: ${TAKEN_OVER}`);
  });

  it('another key on the question sends nothing more; a question without a flag sends confirm alone', async () => {
    const answers: Reply[] = [laneQuestion(UNCHECKED_Q, 'confirmUnchecked'), laneQuestion(UNPLANNED_Q), laneAccepted('op-2')];
    const f = copyRoutes().on('POST', TAKEOVER, () => answers.shift()!);
    const v = await toDb(f);
    await take(v, 'Take over');
    await v.until('Y Take over');
    await v.press('y');
    await readWhole(v, 'Y Confirm', 120);
    await v.press('n');
    await v.until('Cancelled: this copy was not made the main.');
    expect(calls(f, 'POST', TAKEOVER)).toHaveLength(1);
    await take(v, 'Take over');
    await v.until('Y Take over');
    await v.press('y');
    await v.until('Take over now?');
    await readWhole(v, 'Y Confirm', 120);
    await v.press('y');
    await v.until('Working on mybot');
    expect(calls(f, 'POST', TAKEOVER).map((c) => c.body)).toEqual([{ start: true }, { start: true }, { start: true, confirm: true }]);
  });

  it('NM48: a question bound to its reads goes back with them, and a changed one is asked again', async () => {
    const bound = (error: string, confirmRead: string): Reply => refused(409, { success: false, error, needsConfirm: true, confirmRead });
    const answers: Reply[] = [bound('Take over now? (first read)', 'a'), bound('Take over now? (second read)', 'b'), laneAccepted('op-9')];
    const f = copyRoutes().on('POST', TAKEOVER, () => answers.shift()!);
    const v = await toDb(f);
    await take(v, 'Take over');
    await v.until('Y Take over');
    await v.press('y');
    await v.until('Take over now? (first read)');
    await v.press('y');
    await v.until('The question changed; read it again:');
    await v.until('Take over now? (second read)');
    await v.press('y');
    await v.until('Working on mybot');
    expect(calls(f, 'POST', TAKEOVER).map((c) => c.body)).toEqual([{ start: true }, { start: true, confirm: true, confirmRead: 'a' }, { start: true, confirm: true, confirmRead: 'b' }]);
  });

  it('the shard cap refusal comes in the frame; a refusal before admit; no answer', async () => {
    let next: Reply = laneAccepted('op-3');
    const f = copyRoutes().on('POST', TAKEOVER, () => next);
    const v = await toDb(f);
    await take(v, 'Take over');
    await v.until('Y Take over');
    await v.press('y');
    await v.until('Working on mybot');
    f.emit('bot:switch', switchFrame('op-3', false, SHARD_CAP));
    await v.until('row-level security is forced on smdb_data.guild_shards, so Take over fails the same way until it is lifted.');
    await v.until('Then press Take over again.');
    expect(v.session.notice).toBe(`mybot: ${SHARD_CAP}`);
    next = laneRefused(MAIN_UP);
    await take(v, 'Take over');
    await v.until('Y Take over');
    await v.press('y');
    await v.until(MAIN_UP);
    next = noAnswer();
    await take(v, 'Take over');
    await v.until('Y Take over');
    await v.press('y');
    await v.until('the take-over may still be running');
    expect(calls(f, 'POST', TAKEOVER)).toHaveLength(3);
  });

  it('a promoted copy whose switch read failed still offers Take over', async () => {
    const promoted = { present: true, record: { primaryHost: 'db.example.net', primaryPort: 15432 }, live: { running: true, inRecovery: false } };
    const f = copyRoutes({ replica: ok({ success: true, replica: promoted, copyBackup: null, join: null, rebuild: null }), switch: { status: 500, ok: false, body: { success: false, error: 'boom' } } })
      .on('POST', TAKEOVER, laneAccepted('op-4'));
    const v = await toDb(f);
    await v.until('Could not read the move state (boom); retrying.');
    await take(v, 'Take over');
    await v.until('Y Take over');
  });
});

describe('m5 Rejoin as a copy', () => {
  const REJOIN_TEXT = "Rebuild this machine's database as a copy of yundera? A dump of it is kept with the backups first; it holds every change this machine has that yundera lacks.";

  /** A hand-over with an address: its rejoin takes no code. */
  const recordedBot = () => mainLaneBot({ handover: { mode: 'stream', phase: 'stopped', machine: 'yundera', host: 'y.example.net' } });
  /** A push whose stored join code does not read: its rejoin needs one. */
  const codeBot = () => mainLaneBot({ handover: { mode: 'push', phase: 'done', machine: 'yundera', host: 'y.example.net', hasCode: false } });

  it('recorded: the dialog, Y once with {replaced: true}, the outcome texts', async () => {
    let next: Reply = rejoinStarted();
    const f = mainRoutes({ bot: recordedBot() }).on('POST', RESEED_STALE, () => next);
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy');
    await v.until(REJOIN_TEXT);
    await v.press('n');
    await v.until('Cancelled: nothing was started.');
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y', 'y', 'y');
    await v.until('Rejoining as a copy; the Database screen shows its progress');
    expect(calls(f, 'POST', RESEED_STALE).map((c) => c.body)).toEqual([{ replaced: true }]);
    next = ok({ success: false, error: NO_MAIN_RECORDED });
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until(NO_MAIN_RECORDED);
    next = ok({ success: false, error: '' });
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until('The rejoin was refused');
  });

  it('recorded, no answer: the no-answer text, then the check refuses a second rejoin until it ends', async () => {
    const f = mainRoutes({ bot: recordedBot() }).on('POST', RESEED_STALE, () => noAnswer());
    const v = await toDb(f, { check: { reads: 20, everyMs: 300 } });
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until('No answer from the manager (connect ECONNREFUSED 127.0.0.1:8080); the rejoin may still be running.');
    await v.untilFn(() => v.session.lostChecks.has('b1'));
    await v.press(ESC);
    await v.until('Name mybot');
    await openDb(v);
    await take(v, 'Rejoin as a copy');
    await v.until(CHECKING_REFUSAL);
    expect(db(v).confirm).toBeNull();
    expect(calls(f, 'POST', RESEED_STALE)).toHaveLength(1);
    await v.untilFn(() => !v.session.lostChecks.has('b1'));
    await v.until(NO_SEED_TEXT);
  });

  it('with a pasted code: the prompt, Enter opens the dialog with no code in it, Y sends {joinCode}; a refusal keeps the code', async () => {
    let next: Reply = ok({ success: false, error: OWN_CODE });
    const f = mainRoutes({ bot: codeBot() }).on('POST', RESEED_STALE, () => next);
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy');
    await v.until("Paste yundera's join code to rebuild this machine's database as its copy.");
    expect(bars(v.frame())).toContain('Enter Rejoin  Esc Back');
    await v.press(ENTER);
    await v.until(NO_CODE_TEXT);
    await paste(v);
    await v.until("Rebuild this machine's database as a copy of yundera from the pasted join code?");
    expect(calls(f, 'POST', RESEED_STALE)).toEqual([]);
    await v.press('y');
    await v.until(OWN_CODE);
    expect(calls(f, 'POST', RESEED_STALE).map((c) => c.body)).toEqual([{ joinCode: JOIN_CODE }]);
    expect(db(v).joinForm?.code.text).toBe(JOIN_CODE);
    next = rejoinStarted();
    await v.press(ENTER);
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until('Rejoining as a copy; the Database screen shows its progress');
    expect(db(v).joinForm).toBeNull();
    expect(v.session.codeFocus).toBeNull();
    expect(calls(f, 'POST', RESEED_STALE)).toHaveLength(2);
    noCodeAnywhere(v);
  });

  describe.each([['a replacement', { replacedBy: { machine: 'yundera', generation: 5 } }], ['a second main', { mainConflict: { machine: 'yundera' } }]])('NM155: beside %s the form takes a join code', (_n, db_) => {
    it('left empty, it follows the recorded machine: the dialog names it, Y sends {replaced: true}, and a question keeps the form', async () => {
      const answers: Reply[] = [staleVolume(), rejoinStarted()];
      const f = mainRoutes({ bot: mainLaneBot(db_) }).on('POST', RESEED_STALE, () => answers.shift()!);
      const v = await toDb(f);
      await take(v, 'Rejoin as a copy');
      await v.until("yundera is recorded here as a main. Leave this empty to rebuild this machine's database as a copy of yundera. When another machine took over from yundera since, paste that machine's join code to follow it instead.");
      await v.press(ENTER);
      await v.until(REJOIN_TEXT);
      await v.press('n');
      await v.until('Cancelled: nothing was started.');
      expect(calls(f, 'POST', RESEED_STALE)).toEqual([]);
      await v.press(ENTER);
      await v.until('Y Rejoin');
      await v.press('y');
      await v.until(`Clear ${VOLUME} and rejoin?`);
      await v.press('y');
      await v.until('Rejoining as a copy; the Database screen shows its progress');
      expect(calls(f, 'POST', RESEED_STALE).map((c) => c.body)).toEqual([{ replaced: true }, { replaced: true, confirmVolume: VOLUME }]);
      expect(db(v).joinForm).toBeNull();
    });
    it('a pasted code is sent alone, and the dialog names neither the code nor the recorded machine; a refusal keeps it', async () => {
      let next: Reply = ok({ success: false, error: OWN_CODE });
      const f = mainRoutes({ bot: mainLaneBot(db_) }).on('POST', RESEED_STALE, () => next);
      const v = await toDb(f);
      await take(v, 'Rejoin as a copy');
      await v.until('yundera is recorded here as a main.');
      await paste(v);
      await v.until("Rebuild this machine's database as a copy of the main in the pasted join code? A dump of it is kept with the backups first; it holds every change this machine has that the other main lacks.");
      expect(db(v).confirm).not.toBeNull();
      await v.press('y');
      await v.until(OWN_CODE);
      expect(db(v).joinForm?.code.text).toBe(JOIN_CODE);
      next = rejoinStarted();
      await v.press(ENTER);
      await v.until('Y Rejoin');
      await v.press('y');
      await v.until('Rejoining as a copy; the Database screen shows its progress');
      expect(calls(f, 'POST', RESEED_STALE).map((c) => c.body)).toEqual([{ joinCode: JOIN_CODE }, { joinCode: JOIN_CODE }]);
      noCodeAnywhere(v);
    });
  });

  it('NM84, recorded: each question is shown, another key starts nothing, and each Y sends what was asked', async () => {
    const answers: Reply[] = [staleVolume(), staleVolume(), staleSameHost(), rejoinStarted()];
    const f = mainRoutes({ bot: recordedBot() }).on('POST', RESEED_STALE, () => answers.shift()!);
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until(`${VOLUME_QUESTION} Clear ${VOLUME} and rejoin?`);
    await v.press('n');
    await v.until('Cancelled: nothing was started.');
    expect(calls(f, 'POST', RESEED_STALE)).toHaveLength(1);
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until('Y Clear and rejoin');
    await v.press('y');
    await v.until(`${SAME_HOST} Rejoin it here anyway?`);
    await v.press('y');
    await v.until('Rejoining as a copy; the Database screen shows its progress');
    expect(calls(f, 'POST', RESEED_STALE).map((c) => c.body)).toEqual([
      { replaced: true }, { replaced: true }, { replaced: true, confirmVolume: VOLUME }, { replaced: true, confirmVolume: VOLUME, confirm: true },
    ]);
  });

  it('NM84: after three rounds the answer is shown and nothing more is asked', async () => {
    const f = mainRoutes({ bot: recordedBot() }).on('POST', RESEED_STALE, () => staleSameHost());
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y');
    for (let round = 1; round <= 3; round++) {
      await v.untilFn(() => calls(f, 'POST', RESEED_STALE).length === round && db(v).confirm !== null);
      await v.press('y');
    }
    await v.untilFn(() => calls(f, 'POST', RESEED_STALE).length === 4 && !db(v).busy);
    await v.until(SAME_HOST);
    expect(db(v).confirm).toBeNull();
  });

  it('NM84, a pasted code: the question keeps the code, and Y sends it again with the yes', async () => {
    const answers: Reply[] = [staleVolume(), rejoinStarted()];
    const f = mainRoutes({ bot: codeBot() }).on('POST', RESEED_STALE, () => answers.shift()!);
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy');
    await v.until("Paste yundera's join code");
    await paste(v);
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until(`Clear ${VOLUME} and rejoin?`);
    expect(db(v).joinForm?.code.text).toBe(JOIN_CODE);
    await v.press('y');
    await v.until('Rejoining as a copy; the Database screen shows its progress');
    expect(calls(f, 'POST', RESEED_STALE).map((c) => c.body)).toEqual([{ joinCode: JOIN_CODE }, { joinCode: JOIN_CODE, confirmVolume: VOLUME }]);
    expect(db(v).joinForm).toBeNull();
    noCodeAnywhere(v);
  });

  it('NM180: Y sends nothing once a check for a lost answer runs, for the recorded machine, a pasted code and a question of the manager', async () => {
    // A check started from another screen of this bot, as in m5-copy.
    const refuses = async (v: V, f: Parameters<typeof calls>[0], sent: number) => {
      void v.session.followLost('b1', 2000, () => undefined);
      await v.untilFn(() => v.session.lostChecks.has('b1'));
      await v.press('y');
      await v.until(CHECKING_REFUSAL);
      expect(calls(f, 'POST', RESEED_STALE)).toHaveLength(sent);
      closeAll();
    };
    const check = { reads: 200, everyMs: 300 };
    const f = mainRoutes({ bot: recordedBot() }).on('POST', RESEED_STALE, () => rejoinStarted());
    const v = await toDb(f, { check });
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await refuses(v, f, 0);

    const g = mainRoutes({ bot: codeBot() }).on('POST', RESEED_STALE, () => rejoinStarted());
    const w = await toDb(g, { check });
    await take(w, 'Rejoin as a copy');
    await w.until("Paste yundera's join code");
    await paste(w);
    await w.until('Y Rejoin');
    await refuses(w, g, 0);

    const h = mainRoutes({ bot: recordedBot() }).on('POST', RESEED_STALE, () => staleVolume());
    const x = await toDb(h, { check });
    await take(x, 'Rejoin as a copy');
    await x.until('Y Rejoin');
    await x.press('y');
    await x.until('Y Clear and rejoin');
    await refuses(x, h, 1);
  });

  it('NM84: a question that lands after the screen closed is not asked, and the bot screen says nothing was started', async () => {
    const q = held();
    const f = mainRoutes({ bot: recordedBot() }).on('POST', RESEED_STALE, q.answer);
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy');
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until('Starting the rejoin.');
    await v.press(ESC);
    await v.until('Name mybot');
    q.release(staleVolume());
    await v.until(`mybot: Nothing was started: the manager asked to confirm after the Database screen was closed (${VOLUME_QUESTION}).`);
    expect(calls(f, 'POST', RESEED_STALE)).toHaveLength(1);
  });
});

describe('m5 the stale-primary rejoin', () => {
  it('while the bot runs: the running-bot lines and no form', async () => {
    const f = mainRoutes({ bot: mainLaneBot({}, { status: 'running' }) });
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy (join code)');
    await v.until(STALE_RUNNING);
    expect(db(v).joinForm).toBeNull();
    expect(calls(f, 'POST', RESEED_STALE)).toEqual([]);
  });

  it('the form with the replication host and port, the whole dialog, and postProvision\'s rounds with the re-seed verb', async () => {
    const answers: Reply[] = [staleVolume(), staleSameHost(), rejoinStarted()];
    const f = mainRoutes().on('POST', RESEED_STALE, () => answers.shift()!);
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy (join code)');
    await v.until(STALE_TIP.slice(0, 60));
    await v.until('[db.example.net');
    await v.until('[15432');
    expect(bars(v.frame())).toContain('Up/Down/Tab Field  Enter Rejoin  Esc Back');
    await v.press(ENTER);
    await v.until(NO_CODE_TEXT);
    await paste(v);
    for (const p of STALE_QUESTION) await v.until(p);
    expect(calls(f, 'POST', RESEED_STALE)).toEqual([]);
    await v.press('y');
    await v.until(`${VOLUME_QUESTION} Clear ${VOLUME} and re-seed?`);
    await v.until('Y Clear and re-seed');
    await v.press('y');
    await v.until(`${SAME_HOST} Re-seed it here anyway?`);
    await v.until('Y Re-seed');
    await v.press('y');
    await v.until('Rejoining as a copy started');
    const base = { joinCode: JOIN_CODE, publicHost: 'db.example.net', hostPort: 15432 };
    expect(calls(f, 'POST', RESEED_STALE).map((c) => c.body)).toEqual([base, { ...base, confirmVolume: VOLUME }, { ...base, confirmVolume: VOLUME, confirm: true }]);
    expect(db(v).joinForm).toBeNull();
    noCodeAnywhere(v);
  });

  it('a bad port before the code, a refusal keeping the form, another key on a round', async () => {
    let next: Reply = ok({ success: false, error: STOP_FIRST });
    const f = mainRoutes().on('POST', RESEED_STALE, () => next);
    const v = await toDb(f);
    await take(v, 'Rejoin as a copy (join code)');
    await v.until('[15432');
    await v.press('\t', '\t', 'x', ENTER);
    await v.until('Not a number: port. Fix it, then try again. Nothing was sent.');
    await v.press('\x7f', '\t');
    await paste(v);
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until(STOP_FIRST);
    expect(db(v).joinForm?.code.text).toBe(JOIN_CODE);
    next = staleSameHost();
    await v.press(ENTER);
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until('Y Re-seed');
    await v.press('n');
    await v.until('Cancelled: nothing was started.');
    expect(calls(f, 'POST', RESEED_STALE)).toHaveLength(2);
    expect(db(v).joinForm?.code.text).toBe(JOIN_CODE);
  });

  it('no answer starts the check: the form\'s Enter and a reopened screen refuse, then the end text', async () => {
    const f = mainRoutes().on('POST', RESEED_STALE, () => noAnswer());
    const v = await toDb(f, { check: { reads: 20, everyMs: 300 } });
    await take(v, 'Rejoin as a copy (join code)');
    await v.until('[15432');
    await paste(v);
    await v.until('Y Rejoin');
    await v.press('y');
    await v.until('the re-seed may still be running');
    await v.untilFn(() => v.session.lostChecks.has('b1'));
    await v.press(ENTER);
    await v.until(CHECKING_REFUSAL);
    await v.press(ESC, ESC);
    await v.until('Name mybot');
    await openDb(v);
    await take(v, 'Rejoin as a copy (join code)');
    await v.until(CHECKING_REFUSAL);
    expect(db(v).joinForm).toBeNull();
    expect(calls(f, 'POST', RESEED_STALE)).toHaveLength(1);
    await v.untilFn(() => !v.session.lostChecks.has('b1'));
    await v.until(NO_SEED_TEXT);
    expect(flat(v.frame())).not.toContain(PIECE);
  });

  it('a copy bot without fleetDb offers no rejoin row', async () => {
    const f = copyRoutes({ bot: copyBot() });
    const v = await toDb(f);
    await v.untilFn(() => db(v).actionRows().length > 0);
    expect(db(v).actionRows().map((r) => r.kind)).not.toContain('stale');
  });
});
