import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bot, EditorVar } from '../../src/cli/tui/api';
import { databaseDoubt, listChanges, numberFault, setValue } from '../../src/cli/tui/envedit';
import { filesSavedText, needsOf, type Row, stateLine, timesIn, useLabel, withoutKeys } from '../../src/cli/tui/one/words';
import { BIG, chooseRow, clickCell, clickMoved, community, enter, FINE, flat, holdChecks, home, marks, neverShown, noKeyTwice, openRow, places, pressSave, saves, says, SECRET, send, SMALL, stopClock, world } from './one-forms';
import { madeUp, OneManager } from './one-manager';
import { endPrograms, type Size, tick } from './one-terminal';
import { type How, SIZES, walkCases, type Walker } from './one-walk';
import { CHILD_TEST_MS, pollUntil } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });

afterEach(async () => {
  await endPrograms();
  vi.restoreAllMocks();
});

const USED = 'Your changes are saved and Community Bot was restarted with them. It is online.';
const RESTARTS = 'Saving restarts Community Bot. It is offline while it restarts.';
const row = (key: string, displayLabel: string, over: Record<string, unknown> = {}) => ({ key, displayLabel, description: '', required: false, sensitive: false, value: '', isSet: false, ...over });
/** Enters another language into its form. */
async function language(w: Walker, value: string): Promise<void> {
  await openRow(w, 'Language');
  await w.see('Language of Community Bot');
  await enter(w, value);
}

describe('m10-15 the plain calls of the env form', () => {
  const vars: EditorVar[] = [{ key: 'A', value: 'one', isSet: true }, { key: 'S', sensitive: true, value: '', isSet: true }, { key: 'L', list: true, value: 'x,y', isSet: true }, { key: 'N', value: 'off', isSet: false }];
  const none = { set: {}, removed: [] };

  it('set a value, and take one that is as it was saved for no change', () => {
    const one = setValue(vars, none, 'A', 'two');
    expect(one).toEqual({ set: { A: 'two' }, removed: [] });
    expect(setValue(vars, one, 'A', 'one')).toEqual(none);
    expect(setValue(vars, one, 'A', null)).toEqual({ set: {}, removed: ['A'] });
    expect(setValue(vars, { set: {}, removed: ['A'] }, 'A', 'two')).toEqual({ set: { A: 'two' }, removed: [] });
    expect(setValue(vars, none, 'N', null)).toEqual(none);
    expect(setValue(vars, none, 'L', 'x, y')).toEqual(none);
    expect(setValue(vars, none, 'N', 'off')).toEqual({ set: { N: 'off' }, removed: [] });
    expect(listChanges(vars, { set: { N: 'off' }, removed: [] })).toEqual([{ key: 'N', value: 'off' }]);
    expect(setValue(vars, none, 'S', '')).toEqual(none);
    expect(setValue(vars, none, 'NEW', '')).toEqual({ set: { NEW: '' }, removed: [] });
  });

  it('list what changed against what is saved now', () => {
    expect(listChanges(vars, { set: { A: 'one', S: 'new', NEW: 'n' }, removed: ['L', 'N', 'GONE'] })).toEqual([{ key: 'S', value: 'new' }, { key: 'NEW', value: 'n' }, { key: 'L', value: null }]);
  });

  it('check a number, and say what the test of a Database URL leaves in doubt', () => {
    const v = { key: 'N', inputType: 'number' as const, min: 1, max: 9, step: 1 };
    expect(['', ' 4 ', '0', '10', '1.5', 'x'].map((value) => numberFault(v, value))).toEqual([null, null, 'range', 'range', 'range', 'number']);
    expect(numberFault({ key: 'N' }, 'x')).toBeNull();
    expect(databaseDoubt({ ok: true, value: { success: true, ok: true } })).toBeNull();
    expect(databaseDoubt({ ok: null, text: 'x' })).toHaveLength(1);
    expect(databaseDoubt({ ok: true, value: { success: true, ok: false, error: 'no', hint: 'try' } })).toEqual(['Database connection test failed:', 'no', '', 'Hint: try']);
  });
});

walkCases({
  goal: 'T2, change a setting that is no secret',
  start: 'Community Bot',
  end: 'German',
  manager: () => { const m = world(); m.stepMs = 40; return m; },
  steps: async (w, manager) => {
    await w.see('Language');
    await openRow(w, 'Language');
    await w.see('Nothing is changed yet.');
    noKeyTwice(w);
    await enter(w, 'German');
    await says(w, RESTARTS);
    noKeyTwice(w);
    await pressSave(w, 'Save and restart');
    await says(w, 'Saving the settings of Community Bot');
    await w.program.until(() => /Saving \.+ done Restarting \.+ (working|done)/.test(flat(w)));
    await says(w, USED);
    noKeyTwice(w);
    expect(w.ui.focused).toBe('Done');
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }]);
    await w.press('Done');
    await pollUntil(() => (manager.bot('community').list.lastWork as { seen: boolean }).seen);
  },
});

walkCases({
  goal: 'T2, let a second person change the bot',
  start: 'Community Bot',
  end: '3 people',
  manager: () => world(),
  steps: async (w, manager) => {
    await w.see('Admins');
    await openRow(w, 'Admins');
    await says(w, 'It is not the list of administrators of your Discord server.');
    await w.paste('300000000000000003');
    noKeyTwice(w);
    await w.key('enter');
    await w.see('> 300000000000000003');
    await says(w, RESTARTS);
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { DEVS: '300000000000000001,300000000000000002,300000000000000003' } }]);
    await w.press('Done');
  },
});

walkCases({
  goal: 'T2, change three settings with one restart',
  start: 'Community Bot',
  end: 'Nothing needs doing.',
  manager: () => world(),
  steps: async (w, manager) => {
    await w.see('Language');
    for (const [name, value] of [['Language', 'German'], ['Server id', '5'], ['Application id', '6']]) {
      await openRow(w, name);
      await w.see(`${name} of Community Bot`);
      await enter(w, value);
      await w.press('Keep for later');
      await w.see(`Kept: ${name}.`);
    }
    await w.see('3 changes, not saved');
    expect(w.text().match(/ {2}changed, not saved/g)).toHaveLength(3);
    noKeyTwice(w);
    expect(saves(manager)).toEqual([]);
    await pressSave(w, 'Save 3 changes and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German', GUILD_ID: '5', CLIENT_ID: '6' } }]);
    await w.press('Done');
    await w.gone('not saved');
    expect(w.text()).not.toContain('(F5)');
  },
});

describe('m10-15 a form for each kind of setting', () => {
  it('of a secret says where to find it, that the saved one stays hidden, and shows no secret in any frame', async () => {
    const manager = world();
    const PICKED = 'the-saved-one-that-nobody-may-see';
    manager.savedValues = [{ key: 'discord_token', value: PICKED, source: 'Old Bot' }, { key: 'OTHER', value: `other-${SECRET}`, source: 'Added by you' }];
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      manager.requests.length = 0;
      const w = await home(size, manager, how);
      await openRow(w, 'Discord token');
      await says(w, 'press Reset Token to get a new one.');
      await says(w, 'The one saved now stays hidden. What you paste here takes its place.');
      expect(flat(w)).toContain('Paste the secret first.');
      await w.paste(SECRET);
      await w.press('Use a saved one');
      await w.see('from Old Bot');
      expect(w.text()).not.toContain('OTHER');
      noKeyTwice(w);
      if (how === 'clicks') await w.press('from Old Bot');
      else await w.key('enter');
      await w.gone('from Old Bot');
      await says(w, RESTARTS);
      await w.press('Keep for later');
      await w.see('changed, not saved');
      await pressSave(w, 'Save 1 change and restart');
      await says(w, USED);
      expect(saves(manager)).toEqual([{ settings: { DISCORD_TOKEN: PICKED }, secrets: ['DISCORD_TOKEN'] }]);
      await w.press('Done');
      neverShown(w, SECRET);
      neverShown(w, PICKED);
      await endPrograms();
    }
  });

  it('takes a random value where the setting has one made: hidden on a secret, shown on a setting that is none', async () => {
    for (const sensitive of [true, false]) {
      const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { generate: true, sensitive })] })]);
      const w = await home(BIG, manager);
      await openRow(w, 'Session');
      await w.press('Make a new one');
      await says(w, RESTARTS);
      expect(/\b[0-9a-f]{64}\b/.test(w.text())).toBe(!sensitive);
      if (!sensitive) expect(flat(w)).not.toMatch(/characters?, hidden|stays hidden|Show the value/);
      await w.press('Keep for later');
      await openRow(w, 'Session');
      await w.see('Session of Community Bot');
      expect(/\b[0-9a-f]{64}\b/.test(w.text())).toBe(!sensitive);
      await pressSave(w, 'Save and restart');
      await says(w, USED);
      const [{ settings: { SESSION } }] = saves(manager) as Array<{ settings: Record<string, string> }>;
      expect(SESSION).toMatch(/^[0-9a-f]{64}$/);
      if (sensitive) neverShown(w, SESSION);
      await endPrograms();
    }
  });

  it('offers the saved secrets for a setting that the manager calls a secret, and for no other one of the list', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { generate: true })] })]);
    manager.savedValues = [{ key: 'SESSION', value: SECRET, source: 'Old Bot' }];
    const w = await home(BIG, manager);
    await openRow(w, 'Discord token');
    await w.see('Use a saved one (F3)');
    await w.press('Cancel');
    await openRow(w, 'Session');
    await w.see('Make a new one (Ctrl+G)');
    expect(w.text()).not.toContain('(F3)');
    await send(w, '\x1bOR');
    expect(w.text()).not.toContain('from Old Bot');
    expect(manager.count('GET', '/api/vault/all-values')).toBe(0);
  });

  it('of a new setting offers the saved secrets from the start, and opens a kept plain one in stars', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world();
      manager.savedValues = [{ key: 'TONGUE', value: SECRET, source: 'Old Bot' }];
      const w = await home(size, manager, how);
      await chooseRow(w, 'Language');
      await send(w, '\x1b[18~');
      const offers = async () => {
        await send(w, '\x1bOR');
        await w.see('from Old Bot');
        await w.press('Close');
        await w.gone('from Old Bot');
        expect(w.text()).toContain('[ ] Keep it as a secret');
      };
      await offers();
      await w.type('TONGUE');
      await send(w, '\t');
      await offers();
      await w.paste('German');
      await send(w, '\t');
      await send(w, '\t');
      await w.key(' ');
      await w.see('[x] Show the value');
      await w.see('[German ');
      noKeyTwice(w);
      await w.press('Help');
      await w.see('F3  use a saved secret');
      await w.see('empty the field');
      await w.press('Close');
      await w.gone('empty the field');
      await w.press('Keep for later');
      await w.see('added, not saved');
      await openRow(w, 'TONGUE');
      await w.see('TONGUE of Community Bot');
      await w.see('[****** ');
      await offers();
      await endPrograms();
    }
  });

  /** The first change of a secret setting is a picked secret, which is kept; then another window stores a plain value, and the manager calls the setting no secret any more. */
  const TOOK = 'The saved secret was taken out, since this setting is not hidden.';
  const pickedThenPlain = async (size: Size, how: How, lost = false) => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { sensitive: true })] })]);
    manager.savedValues = [{ key: 'OTHER', value: `other-${SECRET}`, source: 'Old Bot' }, { key: 'SESSION', value: SECRET, source: 'Second Bot' }];
    const w = await home(size, manager, how);
    const openHidden = async () => {
      await openRow(w, 'Session');
      await w.see('Session of Community Bot');
      await w.see('*****');
    };
    await openRow(w, 'Session');
    await w.press('Use a saved one');
    await w.see('from Second Bot');
    expect(w.text()).not.toContain('from Old Bot');
    await (how === 'clicks' ? w.press('from Second Bot') : w.key('enter'));
    noKeyTwice(w);
    await w.press('Keep for later');
    await w.see('changed, not saved');
    await openHidden();
    await w.press('Cancel');
    if (lost) {
      manager.failNext('POST /api/bots/community/changes', 'no answer');
      await pressSave(w, 'Save 1 change and restart');
      await says(w, "Can't confirm whether the changes");
      await w.press('Close');
      await openHidden();
      await w.press('Cancel');
    }
    const sentSince = await turnPlain(w, manager);
    await chooseRow(w, 'Session');
    await says(w, lost ? "Session: can't confirm" : ' Now: plai');
    return { manager, w, sentSince };
  };
  /** Another window stores a plain value, and the manager calls the setting no secret any more. Gives back what tells the bodies of every request since then, those that only ask included. */
  const turnPlain = async (w: Walker, manager: OneManager) => {
    // What was asked while the setting was a secret is out by then.
    await tick(400);
    const from = manager.requests.length;
    Object.assign(manager.bot('community').vars[1], { sensitive: false, value: 'plain', isSet: true });
    manager.bot('community').pendingApply = true;
    await w.program.session.refresh();
    await tick(400);
    await w.settle();
    return () => JSON.stringify(manager.requests.slice(from));
  };

  it('takes a picked secret out when its form is opened again after the manager calls the setting no secret any more, sends nothing of it and says so', async () => {
    for (const lost of [false, true]) for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const { manager, w, sentSince } = await pickedThenPlain(size, how, lost);
      const saved = saves(manager).length;
      // The line has one row, which ends before that behind a longer text.
      if (size[1] === BIG[1] && !lost) await says(w, ' Now: plain. The saved secret is not sent');
      await openRow(w, 'Session');
      await says(w, lost ? `${TOOK} Can't confirm whether it was saved before.` : TOOK);
      await w.see('[plain ');
      expect(w.text()).not.toContain('****');
      await w.press('Cancel');
      await w.gone('Session of Community Bot');
      await w.gone('changed, not saved');
      expect(w.text()).not.toContain('Save 1 change');
      expect(saves(manager)).toHaveLength(saved);
      expect(sentSince()).not.toContain(SECRET);
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('takes it out when the kept changes are saved from the home, and sends the others with the next press', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { sensitive: true })] })]);
    manager.savedValues = [{ key: 'SESSION', value: SECRET, source: 'Old Bot' }];
    const w = await home(BIG, manager);
    await openRow(w, 'Language');
    await enter(w, 'German');
    await w.press('Keep for later');
    await openRow(w, 'Session');
    await w.press('Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.press('Keep for later');
    await w.see('2 changes, not saved');
    const sentSince = await turnPlain(w, manager);
    await send(w, '\x1b[15~');
    await says(w, 'The saved secret for Session was taken out, since this setting is not hidden.');
    expect(saves(manager)).toEqual([]);
    await pressSave(w, 'Save 1 change and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }]);
    expect(sentSince()).not.toContain(SECRET);
  });

  it('takes it out of what is kept when the form of another setting is saved, which stays open', async () => {
    for (const label of ['Save and restart', 'Keep for later']) {
      const { manager, w, sentSince } = await pickedThenPlain(BIG, 'keys');
      await openRow(w, 'Language');
      await enter(w, 'German');
      await pressSave(w, label);
      await w.see('The saved secret for Session was taken out, since this setting is not');
      expect(saves(manager)).toEqual([]);
      await w.see('[German ');
      await pressSave(w, 'Save and restart');
      await says(w, USED);
      expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }]);
      expect(sentSince()).not.toContain(SECRET);
      await endPrograms();
    }
  });

  it('takes it out of a form that is open when the setting turns plain, and out of a save that a question holds back', async () => {
    for (const asked of [false, true]) {
      const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { sensitive: true })] })]);
      manager.savedValues = [{ key: 'SESSION', value: SECRET, source: 'Old Bot' }];
      if (asked) manager.bot('community').list.maintenance = { state: 'running', held: { state: 'no' } };
      const w = await home(BIG, manager);
      await openRow(w, 'Session');
      await w.press('Use a saved one');
      await w.see('from Old Bot');
      await w.key('enter');
      if (asked) {
        await pressSave(w, 'Save and restart');
        await w.see('Go on');
      }
      const saved = saves(manager).length;
      const sentSince = await turnPlain(w, manager);
      if (asked) await w.press('Go on');
      await says(w, TOOK);
      await w.see('[plain ');
      expect(saves(manager)).toHaveLength(saved);
      expect(sentSince()).not.toContain(SECRET);
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('puts nothing into a setting that turned plain while the list of the saved secrets stood, and says why', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { sensitive: true })] })]);
    manager.savedValues = [{ key: 'SESSION', value: SECRET, source: 'Old Bot' }];
    const w = await home(BIG, manager);
    await openRow(w, 'Session');
    await w.press('Use a saved one');
    await w.see('from Old Bot');
    await turnPlain(w, manager);
    await w.key('enter');
    await w.gone('from Old Bot');
    await w.see('The saved secret for Session was not put in, since this setting is not');
    await w.see('| hidden. ');
    expect(w.text()).not.toContain('****');
    expect(JSON.stringify(manager.requests)).not.toContain(SECRET);
  });

  it('does not take out a value made with Ctrl+G in place of a picked secret', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { sensitive: true, generate: true })] })]);
    manager.savedValues = [{ key: 'SESSION', value: SECRET, source: 'Old Bot' }];
    const w = await home(BIG, manager);
    await openRow(w, 'Session');
    await w.press('Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.press('Make a new one');
    await w.press('Keep for later');
    await turnPlain(w, manager);
    await openRow(w, 'Session');
    expect(flat(w)).not.toContain('was taken out');
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { SESSION: expect.stringMatching(/^[0-9a-f]{64}$/) } }]);
  });

  it('shows what is typed after a picked secret was emptied in a setting that is no secret any more', async () => {
    const { w } = await pickedThenPlain(SMALL, 'keys');
    await openRow(w, 'Session');
    await says(w, TOOK);
    await enter(w, 'German');
    await w.see('[German ');
    neverShown(w, SECRET);
    await w.press('Keep for later');
    await w.see('changed, not saved');
  });

  it('never shows a secret that was picked, also when its kept change is opened again', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { sensitive: true })] })]);
    manager.savedValues = [{ key: 'SESSION', value: SECRET, source: 'Old Bot' }];
    const w = await home(SMALL, manager);
    const openHidden = async () => {
      await openRow(w, 'Session');
      await w.see('Session of Community Bot');
      await w.see('********');
      neverShown(w, SECRET);
    };
    await openRow(w, 'Session');
    await w.press('Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.press('Keep for later');
    await openHidden();
    await w.press('Cancel');
    manager.failNext('POST /api/bots/community/changes', { error: 'Nothing was saved: the disk is full.' });
    await pressSave(w, 'Save 1 change and restart');
    await says(w, 'the disk is full.');
    await w.press('Close');
    await openHidden();
    await w.press('Cancel');
    manager.failNext('POST /api/bots/community/changes', 'no answer');
    await pressSave(w, 'Save 1 change and restart');
    await says(w, "Can't confirm whether the changes");
    await w.press('Close');
    await openHidden();
  });

  it('opens the saved secrets on their first row each time, and Esc closes them', async () => {
    const manager = world();
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }, { key: 'DISCORD_TOKEN', value: `second-${SECRET}`, source: 'Second Bot' }];
    const w = await home(SMALL, manager);
    await openRow(w, 'Discord token');
    const pick = async () => {
      await w.press('Use a saved one');
      await w.see('from Second Bot');
      expect(w.ui.focused).toBe('saved');
      expect(w.text()).toMatch(/> DISCORD_TOKEN +from Old Bot/);
    };
    await pick();
    await w.key('down');
    expect(w.text()).toMatch(/> DISCORD_TOKEN +from Second Bot/);
    await w.key('esc');
    await w.gone('from Old Bot');
    await w.see('Paste the secret first.');
    await pick();
    await w.key('enter');
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { DISCORD_TOKEN: SECRET }, secrets: ['DISCORD_TOKEN'] }]);
  });

  it('saves the value that the bot came with for a setting that has none saved', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('PREFIX', 'Prefix', { value: '!', defaultValue: '!' })] })]);
    const w = await home(SMALL, manager);
    await openRow(w, 'Prefix');
    await says(w, 'The bot came with: !. No value of it is saved now.');
    await says(w, RESTARTS);
    expect(w.text()).not.toContain('Nothing is changed yet.');
    await w.press('Keep for later');
    await chooseRow(w, 'Prefix');
    await says(w, "Prefix: changed, not saved. No value of it is saved now; the bot's own is !.");
    await pressSave(w, 'Save 1 change and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { PREFIX: '!' } }]);
    await w.press('Done');
    await w.gone('not saved');
    await openRow(w, 'Prefix');
    await w.see('Nothing is changed yet.');
  });

  it('of a choice sends the chosen value, and one of a number names its range', async () => {
    const manager = world([community({
      vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('MODE', 'Mode', { options: [{ value: 'a', label: 'first' }, { value: 'b', label: 'second' }], value: 'a', isSet: true }),
        row('SHARDS', 'Shards', { inputType: 'number', min: 1, max: 9, step: 1 })],
    })]);
    for (const size of SIZES) {
      const w = await home(size, manager);
      await openRow(w, 'Mode');
      await w.see('(x) first');
      await w.key('down');
      await w.press('Keep for later');
      await openRow(w, 'Shards');
      await w.paste('12');
      await says(w, 'Shards takes a whole number from 1 to 9.');
      await w.press('Save');
      expect(saves(manager)).toEqual([]);
      await send(w, '\x7f');
      await w.press('Keep for later');
      expect(w.text()).toContain('2 changes, not saved');
      noKeyTwice(w);
      await endPrograms();
    }
  });

  it('of a secret with fixed choices or a list is one hidden line from the first time on', async () => {
    const [ONE, TWO] = ['choice-number-one', 'choice-number-two'];
    for (const over of [{ options: [{ value: ONE, label: 'label-of-one' }, { value: TWO, label: 'label-of-two' }] }, { list: true }]) for (const size of SIZES) {
      const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('MODE', 'Mode', { sensitive: true, ...over })] })]);
      const w = await home(size, manager);
      await openRow(w, 'Mode');
      await w.see('Paste the secret first.');
      await enter(w, TWO);
      await w.see('*****');
      await w.press('Keep for later');
      await openRow(w, 'Mode');
      await w.see('*****');
      await pressSave(w, 'Save and restart');
      await says(w, USED);
      expect(saves(manager)).toEqual([{ settings: { MODE: TWO } }]);
      for (const text of [ONE, TWO, 'label-of-one', 'label-of-two', 'The list is empty']) neverShown(w, text);
      await endPrograms();
    }
  });

  it('opens none for a setting that is not used here, and says why', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('GATE', 'Gate', { inactive: 'This machine has no web pages' })] })]);
    const w = await home(BIG, manager, 'clicks');
    await w.click('Gate');
    await w.see('This machine has no web pages.');
    expect(w.text()).toContain('( Change it (C) )');
    expect(w.text()).not.toContain('Gate of Community Bot');
  });

  it('asks before it drops what is typed, and leaves the saved value on Cancel', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await language(w, 'German');
    await w.press('Cancel');
    await w.see('Leave without saving?');
    await w.press('Keep editing');
    await w.see('German');
    await w.press('Cancel');
    await w.press('Leave');
    await w.see('English');
    expect(w.text()).not.toContain('not saved');
    expect(saves(manager)).toEqual([]);
  });
});

describe('m10-15 what is kept for later', () => {
  it('stands on its line with the value of now, goes with Drop it, and one that is as it was is no change', async () => {
    const w = await home(BIG, world());
    await language(w, 'German');
    await w.press('Keep for later');
    await w.see('changed, not saved');
    await says(w, 'Language: changed, not saved. Now: English. Save (F5) puts it into use.');
    await openRow(w, 'Language');
    await w.see('German');
    await enter(w, 'English');
    await w.press('Keep for later');
    await w.see('Language is as it was, so nothing waits for it.');
    await language(w, 'French');
    await w.press('Keep for later');
    await w.press('Drop it');
    await w.see('That change is dropped. The value from before stays.');
    expect(w.text()).toContain('English');
    expect(w.text()).not.toContain('not saved');
  });

  it('says that the value from before stays only where there is one, and calls a stored setting without a line changed', async () => {
    const vars = [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('STORE', 'Store', { value: 'postgres', isSet: true }), row('STORE_URL', 'Store URL', { sensitive: true, isSet: true, showWhen: { key: 'STORE', equals: 'postgres' } })];
    const w = await home(BIG, world([community({ vars })]));
    await openRow(w, 'Store URL');
    await w.paste(SECRET);
    await w.press('Keep for later');
    await openRow(w, 'Store ');
    await enter(w, 'file');
    await w.press('Keep for later');
    await w.see('2 changes, not saved');
    expect(w.text().match(/ {2}changed, not saved/g)).toHaveLength(2);
    expect(w.text()).not.toContain('added, not saved');
    await chooseRow(w, 'Store URL');
    await w.press('Drop it');
    await w.see('That change is dropped. The value from before stays.');
    await send(w, '\x1b[18~');
    await w.type('TONGUE');
    await w.press('Keep for later');
    await chooseRow(w, 'TONGUE');
    await w.press('Drop it');
    await w.see('That change is dropped.');
    expect(w.text()).not.toContain('The value from before stays.');
  });

  it('says of a bot that does not run that a save only saves it, unless what is kept starts the bot', async () => {
    const site = { place: 'served', next: 'https://a.example.com', returnAddress: 'https://a.example.com/back', missing: [] };
    const w = await home(BIG, world([community({ status: 'stopped', list: { devSite: site } })]));
    await language(w, 'German');
    await w.press('Keep for later');
    await says(w, 'Language: changed, not saved. Now: English. Save (F5) saves it.');
    await send(w, 'd');
    await w.see('(x) on');
    await w.press('Keep for later');
    await chooseRow(w, 'Language');
    await says(w, 'Language: changed, not saved. Now: English. Save (F5) puts it into use.');
  });

  it('says that a save only saves it where the manager said so of a bot that runs', async () => {
    const manager = world([community({ list: { maintenance: { state: 'off' } } })]);
    const w = await home(BIG, manager);
    await language(w, 'German');
    await says(w, 'Community Bot is Off, so saving does not restart it. It uses the changes from its next start.');
    await w.press('Keep for later');
    await says(w, 'Language: changed, not saved. Now: English. Save (F5) saves it.');
    await w.see('Save 1 change (F5)');
    manager.bot('community').list.maintenance = null;
    await w.program.session.refresh();
    await says(w, 'Language: changed, not saved. Now: English. Save (F5) puts it into use.');
    await w.see('Save 1 change and restart (F5)');
    manager.bot('community').list.maintenance = { state: 'off' };
    await w.program.session.refresh();
    await says(w, 'Language: changed, not saved. Now: English. Save (F5) saves it.');
    await w.see('Save 1 change (F5)');
  });

  it('has a button that names a restart or a start only where the manager said so of these changes', async () => {
    const site = { place: 'served', next: 'https://a.example.com', returnAddress: 'https://a.example.com/back', missing: [] };
    const manager = world([community({ list: { devSite: site, maintenance: { state: 'off' } } })]);
    const w = await home(BIG, manager);
    await language(w, 'German');
    await w.press('Keep for later');
    await w.see('Save 1 change (F5)');
    await send(w, 'd');
    await says(w, 'Saving starts Community Bot.');
    await w.see('Save and start (F5)');
    await w.press('Keep for later');
    await w.see('Save 2 changes and start (F5)');
    await chooseRow(w, 'Dev site');
    await w.press('Drop it');
    await w.see('Save 1 change (F5)');
    manager.bot('community').list.maintenance = null;
    manager.failNext('POST /api/bots/community/changes/check', 'no answer');
    const asked = manager.count('POST', '/api/bots/community/changes/check');
    await w.program.session.refresh();
    await pollUntil(() => manager.count('POST', '/api/bots/community/changes/check') > asked);
    await tick(100);
    await w.settle();
    expect(w.text()).toContain('Save 1 change (F5)');
    await chooseRow(w, 'Language');
    await says(w, 'Language: changed, not saved. Now: English. Save (F5) saves it.');
    await openRow(w, 'Server id');
    await w.press('Cancel');
    await w.see('Save 1 change and restart (F5)');
    await chooseRow(w, 'Language');
    await says(w, 'Save (F5) puts it into use.');
  });

  it('is kept for each bot, and a save sends those of its own bot', async () => {
    const manager = world([community(), madeUp('other', 'Other Bot', { list: FINE })]);
    const w = await home(BIG, manager);
    await language(w, 'German');
    await w.press('Keep for later');
    await send(w, '1');
    await w.key('down');
    await w.see('- Other Bot -');
    await w.see('English');
    expect(w.text()).not.toContain('not saved');
    await openRow(w, 'Language');
    await enter(w, 'French');
    await pressSave(w, 'Save and restart');
    await says(w, 'Other Bot was restarted with them. It is online.');
    await w.press('Done');
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'French' } }]);
    await send(w, '1');
    await w.key('up');
    await w.see('1 change, not saved');
  });

  it('is named by Quit without its value, and stays when the person does', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await language(w, 'German');
    await w.press('Keep for later');
    await send(w, 'q');
    await says(w, 'Changed, not saved, and lost when you leave: Language of Community Bot.');
    expect(w.text()).not.toContain('German');
    expect(flat(w)).not.toContain('The manager still works');
    await w.press('Stay here');
    await w.see('1 change, not saved');
    await w.press('Quit');
    await w.press('Leave');
    await w.program.until('Enter Open');
  });

  it('is asked about before Q ends the program on a present screen that was opened from here', async () => {
    for (const [place, sign] of [['9', 'T State'], ['5', 'Source and updates']]) {
      const w = await home(SMALL, world());
      const { program } = w;
      const quit = async () => {
        program.terminal.input.write(place);
        await program.until(sign);
        await tick(100);
        program.terminal.input.write('q');
      };
      await language(w, 'German');
      await w.press('Keep for later');
      await quit();
      await w.see('Leave the program now?');
      await says(w, 'Changed, not saved, and lost when you leave: Language of Community Bot.');
      await w.press('Stay here');
      await w.see('1 change, not saved');
      await quit();
      await w.see('Leave the program now?');
      await w.press('Leave');
      await pollUntil(() => program.state.ended === 'quit');
      await endPrograms();
    }
    const { program } = await home(SMALL, world());
    program.terminal.input.write('9');
    await program.until('T State');
    await tick(100);
    program.terminal.input.write('q');
    await pollUntil(() => program.state.ended === 'quit');
  });

  it('is no change any more once the manager lists it as the saved value', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await language(w, 'German');
    await w.press('Keep for later');
    await w.see('1 change, not saved');
    manager.bot('community').env.LANGUAGE = 'German';
    manager.bot('community').pendingApply = true;
    await w.program.session.refresh();
    await w.gone('not saved');
    await w.see('German');
  });
});

describe('m10-15 a save', () => {
  it('sends only the keys that changed', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await language(w, 'German');
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }]);
  });

  it('that is refused keeps what was typed and what was kept, and marks each value that is wrong', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SHARDS', 'Shards', { inputType: 'number', min: 1, max: 9, step: 1 })], serverMax: { SHARDS: 4 } })]);
      const w = await home(size, manager, how);
      await openRow(w, 'Shards');
      await w.paste('7');
      await w.press('Keep for later');
      await language(w, 'German');
      await w.press('Save');
      await says(w, 'Shards takes a whole number from 1 to 4. Nothing was saved.');
      expect(w.text()).toContain('German');
      expect(w.text()).toContain('Language of Community Bot');
      noKeyTwice(w);
      await w.press('Keep for later');
      await w.see('2 changes, not saved');
      await chooseRow(w, 'Shards');
      await w.see('changed, refused');
      await says(w, 'Shards takes a whole number from 1 to 4.');
      expect(manager.bot('community').env.LANGUAGE).toBe('English');
      await openRow(w, 'Shards');
      await enter(w, '3');
      await pressSave(w, 'Save and restart');
      await says(w, USED);
      expect(saves(manager).at(-1)).toEqual({ settings: { SHARDS: '3', LANGUAGE: 'German' } });
      await endPrograms();
    }
  });

  it('of kept changes that is refused says why in a box, and all of them stay', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await language(w, 'German');
    await w.press('Keep for later');
    manager.failNext('POST /api/bots/community/changes', { error: 'The settings file /a was changed elsewhere since you opened it. Nothing was saved.', status: 409 });
    await pressSave(w, 'Save 1 change and restart');
    await says(w, 'was changed elsewhere since you opened it. Nothing was saved. Your changes are kept.');
    await w.press('Close');
    await w.see('1 change, not saved');
  });

  it('that a store refused keeps the changes, tells the end in the place of the bot, and Try again sends them once more', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await language(w, 'German');
    manager.failNext('POST /api/bots/community/changes', { error: 'Nothing was saved: the disk is full.' });
    await pressSave(w, 'Save and restart');
    await says(w, 'Nothing was saved: the disk is full.');
    await w.press('Try again');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, { settings: { LANGUAGE: 'German' } }]);
    await w.press('Done');
    await w.gone('not saved');
  });

  it('of which only a part was stored keeps the rest, and the end names both', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    for (const [name, value] of [['Language', 'German'], ['Server id', '5']]) {
      await openRow(w, name);
      await enter(w, value);
      await w.press('Keep for later');
    }
    const text = 'Only a part of your changes is saved. Saved: LANGUAGE. Not saved: GUILD_ID. The reason: the disk is full. Save again.';
    const { request } = manager.client;
    vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
      if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
      manager.bot('community').env.LANGUAGE = 'German';
      return Promise.resolve({ status: 500, ok: false, body: { success: false, error: text, saved: { settings: ['LANGUAGE'] }, notSaved: { settings: ['GUILD_ID'] } } });
    });
    await pressSave(w, 'Save 2 changes and restart');
    await says(w, text);
    await w.press('Close');
    await w.see('1 change, not saved');
    await pressSave(w, 'Save 1 change and restart');
  });

  it('whose answer is lost claims nothing, keeps the changes, and can be sent again', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await language(w, 'German');
    manager.failNext('POST /api/bots/community/changes', 'no answer');
    await pressSave(w, 'Save and restart');
    await says(w, "Can't confirm whether the changes of Community Bot were saved: the manager did not answer (connect ENOENT). What you typed is kept here, and you can save it again.");
    await w.press('Close');
    await w.see("1 change sent, can't confirm");
    await chooseRow(w, 'Language');
    await says(w, "Language: can't confirm whether this change was saved, since the manager did not answer.");
    await openRow(w, 'Server id');
    await enter(w, '5');
    await w.press('Keep for later');
    await w.see("1 not saved, 1 can't confirm");
    await send(w, 'q');
    await says(w, "Changed, not saved, and lost when you leave: Server id of Community Bot. Can't confirm whether these changes were saved: Language of Community Bot. What you typed of them is lost when you leave.");
    await w.press('Stay here');
    await pressSave(w, 'Save 2 changes and restart');
    await says(w, USED);
    await w.press('Done');
    await w.gone('change');
  });

  it('of a secret whose answer is lost while the manager did it is no change any more, and Quit asks nothing', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await openRow(w, 'Discord token');
    await w.paste(SECRET);
    manager.failNext('POST /api/bots/community/changes', 'lost');
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    await w.press('Done');
    await w.see('what the bot is given');
    expect(w.text()).not.toMatch(/not saved|can't confirm/);
    expect(saves(manager)).toHaveLength(1);
    neverShown(w, SECRET);
    await w.press('Quit');
    await w.program.until('Enter Open');
  });

  it('of a secret whose answer is lost stays unconfirmed when the newest work is an older one', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await language(w, 'German');
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    await w.press('Done');
    await openRow(w, 'Discord token');
    await w.paste(SECRET);
    manager.failNext('POST /api/bots/community/changes', 'no answer');
    await pressSave(w, 'Save and restart');
    await says(w, "Can't confirm whether the changes of Community Bot were saved");
    await w.press('Close');
    await w.program.session.refresh();
    await w.see("1 change sent, can't confirm");
  });

  /** Sends a new Discord token whose request never arrives, and closes the end that says so. */
  const loseToken = async (w: Walker, manager: OneManager) => {
    await openRow(w, 'Discord token');
    await w.paste(SECRET);
    manager.failNext('POST /api/bots/community/changes', 'no answer');
    await pressSave(w, 'Save and restart');
    await says(w, "Can't confirm whether the changes of Community Bot were saved");
    await w.program.session.refresh();
    await w.press('Close');
  };
  const stillLost = async (w: Walker) => {
    await w.see("1 change sent, can't confirm");
    await chooseRow(w, 'Discord token');
    await says(w, "Discord token: can't confirm whether this change was saved, since");
    await openRow(w, 'Discord token');
    await w.see('*****');
    neverShown(w, SECRET);
  };

  it('that never arrived is not settled by what another window saves later', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await loseToken(w, manager);
    await manager.client.request('POST', '/api/bots/community/changes', { body: { settings: { LANGUAGE: 'German' } } });
    await says(w, USED);
    await w.press('Done');
    await stillLost(w);
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    await w.press('Done');
    await w.gone("can't confirm");
    expect(manager.typed.get('community DISCORD_TOKEN')).toBe(SECRET);
  });

  it('that never arrived is not settled by putting a waiting change into use, whatever answer that gets', async () => {
    for (const answer of ['no answer', 'lost', null] as const) {
      const manager = world([community({ pendingApply: true })]);
      const w = await home(BIG, manager);
      await loseToken(w, manager);
      if (answer) manager.failNext('POST /api/bots/community/changes', answer);
      await w.press('Restart');
      await w.press('Do it');
      await says(w, answer === 'no answer' ? "Can't confirm whether the saved changes of Community Bot are being put into use" : USED);
      await w.press(answer === 'no answer' ? 'Close' : 'Done');
      expect(saves(manager)).toEqual([{ settings: { DISCORD_TOKEN: SECRET } }, {}]);
      await stillLost(w);
      await endPrograms();
    }
  });

  it('that never arrived stays unconfirmed when the next save is refused by the store, which names no value as saved', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await loseToken(w, manager);
    await language(w, 'German');
    manager.failNext('POST /api/bots/community/changes', { error: 'Not saved: LANGUAGE. The reason: the disk is full.' });
    await pressSave(w, 'Save and restart');
    await says(w, 'The reason: the disk is full.');
    await w.press('Close');
    await w.see("1 not saved, 1 can't confirm");
    await chooseRow(w, 'Discord token');
    await says(w, "Discord token: can't confirm whether this change was saved, since");
    await w.see('changed, not saved');
    await pressSave(w, 'Save 2 changes and restart');
    await says(w, USED);
    await w.press('Done');
    await w.gone("can't confirm");
    expect(manager.typed.get('community DISCORD_TOKEN')).toBe(SECRET);
  });

  it('that never arrived is not settled by a work that began before it was sent or after it was given up', async () => {
    for (const early of [true, false]) {
      const manager = world();
      const w = await home(BIG, manager);
      const others = (at: number) => manager.outcome('community', 'changes', 'good', USED, { startedAt: new Date(at).toISOString(), steps: [{ id: 'save', label: 'Saving', state: 'done' }] });
      const { request } = manager.client;
      vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
        if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
        if (early) others(Date.now() - 2_000);
        else manager.listFails = 'the disk is full';
        return Promise.reject(new Error('connect ENOENT'));
      });
      await openRow(w, 'Discord token');
      await w.paste(SECRET);
      await pressSave(w, 'Save and restart');
      if (!early) {
        await says(w, "Can't confirm whether the changes of Community Bot were saved");
        await tick(20);
        others(Date.now());
        manager.listFails = null;
        await w.program.session.refresh();
      }
      await says(w, USED);
      await w.press('Done');
      await stillLost(w);
      await endPrograms();
      vi.restoreAllMocks();
    }
  });

  it('that never arrived is not settled by what another window saves at the same moment', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await openRow(w, 'Discord token');
    await w.paste(SECRET);
    const { request } = manager.client;
    const spy = vi.spyOn(manager.client, 'request').mockImplementation(async (method, path, opts) => {
      if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
      spy.mockRestore();
      await request(method, path, { body: { settings: { LANGUAGE: 'German' }, request: 'another-window' } });
      throw new Error('connect ENOENT');
    });
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    await w.press('Done');
    await stillLost(w);
  });

  it('has a mark of its own with each request, which its work has too', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    for (const value of ['German', 'French']) {
      await language(w, value);
      await pressSave(w, 'Save and restart');
      await says(w, USED);
      expect((manager.bot('community').list.lastWork as { request?: string }).request).toBe(marks(manager).at(-1));
      await w.press('Done');
    }
    const [one, two] = marks(manager);
    for (const mark of [one, two]) expect(mark).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(two).not.toBe(one);
  });

  const BROKE_OFF = "Can't confirm which of your last changes to Community Bot are saved: the disk went away. Open its settings and save again what is missing.";
  /** That no text of the window calls the change saved or not saved, or its save a failed one. */
  const claimsNothing = (w: Walker) => { for (const text of [flat(w), w.text()]) expect(text).not.toMatch(/not saved|failed|did not end well|did not answer|changes are saved|ended well/i); };
  const breaksOff = (manager: OneManager, stored: string[] = []) => manager.failNext('POST /api/bots/community/changes', { store: 'breaks off', error: 'the disk went away', stored });
  const lastWorkOf = (manager: OneManager) => manager.bot('community').list.lastWork as { outcome: string; request?: string };

  it('of which the manager itself can not confirm what is stored is told as that, and what was typed is not called unsaved', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await language(w, 'German');
    breaksOff(manager);
    await pressSave(w, 'Save and restart');
    await says(w, BROKE_OFF);
    expect(lastWorkOf(manager)).toMatchObject({ outcome: 'bad', request: marks(manager)[0] });
    claimsNothing(w);
    await w.press('Close');
    await w.see("1 change sent, can't confirm");
    claimsNothing(w);
    await chooseRow(w, 'Language');
    await says(w, "Language: can't confirm whether this change was saved, since the manager could not tell.");
    claimsNothing(w);
    await pressSave(w, 'Save 1 change and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, { settings: { LANGUAGE: 'German' } }]);
    await w.press('Done');
    await w.gone('change');
  });

  it('of which the manager can not confirm what is stored keeps a plain value unconfirmed, also while the settings show it', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await language(w, 'German');
    breaksOff(manager, ['LANGUAGE']);
    await pressSave(w, 'Save and restart');
    await says(w, BROKE_OFF);
    claimsNothing(w);
    await w.press('Close');
    expect(manager.bot('community').env.LANGUAGE).toBe('German');
    await openRow(w, 'Language');
    await w.see('[German ');
    await w.press('Keep for later');
    await w.see("1 change sent, can't confirm");
    await chooseRow(w, 'Language');
    await says(w, "Language: can't confirm whether this change was saved, since the manager");
    claimsNothing(w);
    await pressSave(w, 'Save 1 change and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, { settings: { LANGUAGE: 'German' } }]);
    await w.press('Done');
    await w.gone("can't confirm");
  });

  it('of a secret of which the manager can not confirm whether it is stored keeps it hidden and unconfirmed, also when it was stored', async () => {
    for (const stored of [[], ['DISCORD_TOKEN']]) {
      const manager = world();
      const w = await home(SMALL, manager);
      await openRow(w, 'Discord token');
      await w.paste(SECRET);
      breaksOff(manager, stored);
      await pressSave(w, 'Save and restart');
      await says(w, BROKE_OFF);
      await w.press('Close');
      await w.program.session.refresh();
      await w.see("1 change sent, can't confirm");
      await chooseRow(w, 'Discord token');
      await says(w, "Discord token: can't confirm whether this change was saved, since the manager");
      expect(w.text()).not.toMatch(/not saved|failed/);
      await pressSave(w, 'Save 1 change and restart');
      await says(w, USED);
      expect(saves(manager)).toEqual([{ settings: { DISCORD_TOKEN: SECRET } }, { settings: { DISCORD_TOKEN: SECRET } }]);
      await w.press('Done');
      await w.gone("can't confirm");
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('of a stopped bot of which the manager can not confirm what is stored stands in the needs as that, and Try again sends the value again', async () => {
    const manager = world([community({ status: 'stopped' })]);
    const w = await home(BIG, manager);
    await language(w, 'German');
    breaksOff(manager);
    await says(w, 'It uses the changes from its next start.');
    await w.press('Save');
    await says(w, BROKE_OFF);
    await w.press('Close');
    await says(w, "Needs doing: the manager can't confirm how its last save ended.");
    await w.see("1 change sent, can't confirm");
    claimsNothing(w);
    await w.press('Its log');
    await w.program.until(() => /the last work: its save, [-\d]+ [:\d]+, can't confirm how /.test(w.text()));
    claimsNothing(w);
    await w.press('Try again');
    await says(w, 'Your changes are saved. Community Bot uses them from its next start.');
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, { settings: { LANGUAGE: 'German' } }]);
  });

  it('that a store refused out of its work keeps every change as not saved, and the next save sends them once more', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    manager.stepMs = null;
    await language(w, 'German');
    manager.failNext('POST /api/bots/community/changes', { store: 'refuses', error: 'the disk is full' });
    await pressSave(w, 'Save and restart');
    await says(w, 'Saving the settings of Community Bot');
    await w.program.session.refresh();
    manager.release('community');
    manager.stepMs = 10;
    await says(w, 'Nothing was saved: the disk is full.');
    await w.program.until(() => w.buttons().some((b) => b.label === 'Try again'));
    expect(lastWorkOf(manager)).toMatchObject({ outcome: 'bad', request: marks(manager)[0] });
    await w.press('Close');
    await w.see('1 change, not saved');
    await chooseRow(w, 'Language');
    await w.see('changed, not saved');
    expect(w.text()).not.toContain("can't confirm whether this change");
    await pressSave(w, 'Save 1 change and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, { settings: { LANGUAGE: 'German' } }]);
    await w.press('Done');
    await w.gone('not saved');
  });

  it('of which a store refused a part out of its work keeps that part alone, and the next save sends no saved value again', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    for (const [name, value] of [['Discord token', SECRET], ['Server id', '5'], ['Language', 'German']]) {
      await openRow(w, name);
      await enter(w, value);
      await w.press('Keep for later');
    }
    manager.failNext('POST /api/bots/community/changes', { store: 'refuses', error: 'the disk is full', env: 'new' });
    await pressSave(w, 'Save 3 changes and restart');
    await says(w, 'Only a part of your changes is saved. Saved: DISCORD_TOKEN. Not saved: GUILD_ID and LANGUAGE. The settings show the change of GUILD_ID and LANGUAGE already, but Community Bot still gets what it had before. The reason: the disk is full. Save again.');
    await pollUntil(() => lastWorkOf(manager)?.outcome === 'bad');
    await w.program.session.refresh();
    await w.press('Close');
    await w.see('2 changes, not saved');
    expect(manager.bot('community').vars.find((v) => v.key === 'GUILD_ID')!.value).toBe('5');
    expect(w.text().match(/ {2}changed, not saved/g)).toHaveLength(2);
    await openRow(w, 'Server id');
    await w.see('[5 ');
    await w.press('Keep for later');
    await w.see('2 changes, not saved');
    await chooseRow(w, 'Server id');
    await says(w, 'Server id: not saved, though the settings show it. Save (F5) sends it again.');
    await pressSave(w, 'Save 2 changes and restart');
    await says(w, USED);
    const rest = { settings: { GUILD_ID: '5', LANGUAGE: 'German' } };
    expect(saves(manager)).toEqual([{ settings: { DISCORD_TOKEN: SECRET, ...rest.settings } }, rest]);
    await w.press('Done');
    await w.gone('not saved');
    neverShown(w, SECRET);
  });

  it('of which a store refused a setting that is taken off keeps that too, and Drop it says that the settings show it', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await chooseRow(w, 'Language');
    await w.press('Take it off');
    manager.failNext('POST /api/bots/community/changes', { store: 'refuses', error: 'the disk is full', env: 'new' });
    await pressSave(w, 'Save and restart');
    await says(w, 'Your changes are not saved whole. Not saved: the removal of LANGUAGE. The settings show the change of LANGUAGE already');
    await w.press('Close');
    await w.see('1 change, not saved');
    await w.see('taken off, not saved');
    await chooseRow(w, 'LANGUAGE');
    await pressSave(w, 'Save 1 change and restart');
    await says(w, USED);
    expect(saves(manager)).toEqual([{ removed: ['LANGUAGE'] }, { removed: ['LANGUAGE'] }]);
    await w.press('Done');
    await w.gone('not saved');
    await openRow(w, 'Server id');
    await enter(w, '5');
    manager.failNext('POST /api/bots/community/changes', { store: 'refuses', error: 'the disk is full', env: 'new' });
    await pressSave(w, 'Save and restart');
    await says(w, 'Not saved: GUILD_ID.');
    await w.press('Close');
    await chooseRow(w, 'Server id');
    await w.press('Drop it');
    await w.see('That change is dropped. The settings show it already, so the next save can still store it.');
    expect(w.text()).not.toContain('changed, not saved');
  });

  it('of another value over a shown one that is not known as saved never calls the shown one saved', async () => {
    for (const how of ['unconfirmed', 'not saved']) {
      const manager = world();
      const w = await home(BIG, manager);
      await language(w, 'German');
      if (how === 'unconfirmed') breaksOff(manager, ['LANGUAGE']);
      else manager.failNext('POST /api/bots/community/changes', { store: 'refuses', error: 'the disk is full', env: 'new' });
      await pressSave(w, 'Save and restart');
      await says(w, how === 'unconfirmed' ? BROKE_OFF : 'Not saved: LANGUAGE.');
      await w.press('Close');
      await openRow(w, 'Language');
      await w.see('[German ');
      await enter(w, 'French');
      await w.press('Keep for later');
      await chooseRow(w, 'Language');
      await says(w, 'Language: changed, not saved. Now: German. Save (F5) puts it into use.');
      expect(flat(w)).not.toContain('Saved now');
      await w.press('Drop it');
      await w.see('That change is dropped. The value from before stays.');
      expect(flat(w)).not.toContain('saved value');
      await endPrograms();
    }
  });

  it('of which a store refused a part ends once the waiting change is put into use, unless the settings then show another value', async () => {
    for (const other of [null, 'French']) {
      const manager = world();
      const w = await home(BIG, manager);
      const kept = () => (w.program.session.one as unknown as { settings: { keptOf: (id: string) => Map<string, { value: string; fate: string }>; unsaved: () => string } }).settings;
      await language(w, 'German');
      manager.failNext('POST /api/bots/community/changes', { store: 'refuses', error: 'the disk is full', env: 'new' });
      await pressSave(w, 'Save and restart');
      await says(w, 'Not saved: LANGUAGE.');
      await pollUntil(() => lastWorkOf(manager)?.outcome === 'bad');
      await w.program.session.refresh();
      await w.press('Close');
      await w.see('1 change, not saved');
      expect(kept().unsaved()).toContain('Changed, not saved');
      await w.press('Hide this');
      await says(w, 'a saved change waits for a restart.');
      // Another window stored it, and nothing in the list tells of that.
      if (other) manager.bot('community').env.LANGUAGE = other;
      await w.press('Restart');
      await w.see('Put the saved changes of Community Bot into use?');
      await w.press('Do it');
      await says(w, USED);
      await w.press('Done');
      expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, {}]);
      if (other) {
        await says(w, 'changed, not saved');
        expect([...kept().keptOf('community')]).toEqual([['LANGUAGE', { value: 'German', hidden: false, fate: 'unsaved' }]]);
      } else {
        await w.gone('not saved');
        expect(w.text()).toContain('German');
        expect(kept().unsaved()).toBe('');
        await w.press('Quit');
        await w.program.until('Enter Open');
      }
      await endPrograms();
    }
  });

  it('whose answer is lost while the manager did it is told by the work, and is no change any more', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await language(w, 'German');
    manager.failNext('POST /api/bots/community/changes', 'lost');
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    await w.press('Done');
    await w.gone('not saved');
    await w.see('German');
  });

  it('asks for the changes that a restart loses, in the words of the manager, and No goes back to the form', async () => {
    const manager = world([community({ list: { maintenance: { state: 'maintenance', settled: true, held: { state: 'no', guilds: 2, files: 1 } } } })]);
    const w = await home(SMALL, manager);
    await language(w, 'German');
    await pressSave(w, 'Save and restart');
    await says(w, 'Community Bot has changes it could not save yet (2 servers, 1 file). Restarting it now loses them. Go on?');
    await w.press('Go back');
    await w.see('Language of Community Bot');
    expect(w.text()).toContain('German');
    await pressSave(w, 'Save and restart');
    await w.see('Go on?');
    await w.press('Go on');
    await says(w, 'Your changes are saved');
    const only = { settings: { LANGUAGE: 'German' } };
    expect(saves(manager)).toEqual([only, only, { ...only, accept: ['unsaved'] }]);
  });

  it('of a stopped bot does not start it, and says so before and after', async () => {
    const manager = world([community({ status: 'stopped' })]);
    const w = await home(SMALL, manager);
    await language(w, 'German');
    await says(w, 'Community Bot does not run. It uses the changes from its next start.');
    await w.press('Save');
    await says(w, 'Your changes are saved. Community Bot uses them from its next start.');
    expect(manager.bot('community').status).toBe('stopped');
  });

  it('says when the manager does not tell what saving does, and can be sent all the same', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    manager.failNext('POST /api/bots/community/changes/check', 'no answer');
    await language(w, 'German');
    await says(w, "Can't say what saving does: the manager did not answer (connect ENOENT).");
    expect(w.buttons().map((b) => b.label)).toContain('Save');
    await w.press('Save');
    await says(w, USED);
  });

  it('of a new Database URL is tested first: only a test that failed asks, and No goes back to the form', async () => {
    const vars = [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('DATA_BACKEND_URL', 'Database URL', { sensitive: true, semantic: 'db-dsn' })];
    const manager = world([community({ vars })]);
    manager.database = { ok: false, error: 'connection refused', hint: 'Is it running?' };
    const w = await home(SMALL, manager);
    await openRow(w, 'Database URL');
    await w.paste(`postgresql://u:${SECRET}@h/d`);
    await pressSave(w, 'Save and restart');
    await w.see('Save this Database URL all the same?');
    await says(w, 'connection refused Hint: Is it running?');
    expect(saves(manager)).toEqual([]);
    await w.press('Go back');
    await w.see('Database URL of Community Bot');
    manager.database = { ok: true };
    await pressSave(w, 'Save and restart');
    await says(w, USED);
    expect(manager.count('POST', '/api/bots/community/validate-db')).toBe(2);
    neverShown(w, SECRET);
  });
});

describe('m10-15 what is known of a kept value', () => {
  const [FIRST, SECOND, PICKED] = ['first-value-typed', 'second-value-typed', 'picked-value-saved'];
  const [WHY, WHY_NOW] = ['the first reason.', 'the second reason.'];
  type Fate = 'typed' | 'sending' | 'unsaved' | 'lost' | { refused: string };
  type Known = { value: string | null; hidden: boolean; picked?: true; fate: Fate };
  const settingsOf = (w: Walker) => (w.program.session.one as unknown as { settings: { keptOf: (id: string) => Map<string, Known>; mark: (bot: Bot, rows: Row[]) => Row[]; waiting: (bot: Bot) => string | null; env: (bot: Bot) => { vars?: EditorVar[] } | undefined } }).settings;
  const recordsOf = (w: Walker) => settingsOf(w).keptOf('community');
  const kindOf = (fate: Fate) => (typeof fate === 'object' ? 'refused' : fate);

  /** The next save gets this answer and does nothing. */
  const answerNext = (manager: OneManager, status: number, body: Record<string, unknown>) => {
    const { request } = manager.client;
    const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
      if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
      spy.mockRestore();
      return Promise.resolve({ status, ok: status < 400, body: { success: status < 400, ...body } });
    });
  };
  const refuses = (manager: OneManager, key: string, text: string) => answerNext(manager, 400, { error: 'Nothing was saved.', problems: [{ key, text }] });
  const asks = (manager: OneManager) => answerNext(manager, 409, { error: 'Go on?', asks: [{ kind: 'unsaved', text: 'Go on?' }] });
  const place = (over: Partial<Parameters<typeof community>[0]> = {}) => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SESSION', 'Session', { sensitive: true, generate: true, isSet: true }), row('GUILD_ID', 'Guild Id')], ...over })]);
    manager.savedValues = [{ key: 'SESSION', value: PICKED, source: 'Old Bot' }];
    return manager;
  };
  const NAMES = { SESSION: 'Session', LANGUAGE: 'Language' };
  type Key = keyof typeof NAMES;
  const type = async (w: Walker, key: Key, value: string) => {
    await openRow(w, NAMES[key]);
    await w.see(`${NAMES[key]} of Community Bot`);
    await enter(w, value);
    await w.see(key === 'SESSION' ? `[${'*'.repeat(value.length)} ` : `[${value} `);
  };
  const keep = async (w: Walker, key: Key, value: string) => {
    await type(w, key, value);
    await w.press('Keep for later');
    await w.gone(`${NAMES[key]} of Community Bot`);
  };
  const save = async (w: Walker) => {
    await w.see('and restart (F5)');
    await w.press(w.buttons().find((b) => b.key === 'f5')!.label);
  };
  const done = async (w: Walker) => {
    await says(w, USED);
    await w.press('Done');
  };
  const leaveForm = async (w: Walker) => {
    await w.press('Cancel');
    await w.press('Leave');
  };
  /** The ways in which a kept value came to its fate: typed, refused by the manager, named as not saved by a store that refused, sent without an answer, and sent with the answer that nobody can confirm it. */
  const KINDS = ['typed', 'refused', 'unsaved', 'lost', 'unsure'];
  const isUnsure = (kind: string) => kind === 'lost' || kind === 'unsure';
  const fateOf = (kind: string): Fate => (kind === 'refused' ? { refused: WHY } : isUnsure(kind) ? 'lost' : kind as Fate);
  /** Keeps the first value and brings it to this fate. */
  const begin = async (w: Walker, manager: OneManager, key: Key, kind: string) => {
    await keep(w, key, FIRST);
    await bring(w, manager, key, kind);
  };
  const bring = async (w: Walker, manager: OneManager, key: Key, kind: string) => {
    if (kind === 'typed') return;
    if (kind === 'lost') manager.failNext('POST /api/bots/community/changes', 'no answer');
    else if (kind === 'unsure') answerNext(manager, 500, { error: "Can't confirm which of your changes are saved: the disk went away." });
    else if (kind === 'unsaved') answerNext(manager, 500, { error: 'The disk is full.', saved: { settings: [] }, notSaved: { settings: [key] } });
    else refuses(manager, key, WHY);
    await save(w);
    await says(w, kind === 'lost' ? "Can't confirm whether the changes" : kind === 'unsure' ? "Can't confirm which of your changes" : kind === 'unsaved' ? 'The disk is full.' : 'Not saved: Community Bot');
    await w.press('Close');
  };
  /** The record and the words of its row, and the words over the list, which name a lost answer exactly when a record has that fate, or (`sentBefore`) when the refused value was sent before without an answer. */
  const stands = async (w: Walker, key: Key, next: Known | null, sentBefore = false) => {
    await pollUntil(() => JSON.stringify(recordsOf(w).get(key) ?? null) === JSON.stringify(next)).catch(() => expect(recordsOf(w).get(key) ?? null).toEqual(next));
    await tick(60);
    await w.settle();
    const line = w.program.terminal.lines().find((l) => l.includes(` ${NAMES[key]}  `)) ?? w.text();
    const words = { typed: 'changed, not saved', sending: 'changed, saving now', unsaved: 'changed, not saved', lost: "sent, can't confirm", refused: 'changed, refused' };
    if (next) expect(line).toContain(words[kindOf(next.fate)]);
    else expect(line).not.toMatch(/not saved|can't confirm|refused/);
    const lost = [...recordsOf(w).values()].filter((r) => r.fate === 'lost').length;
    const over = w.program.terminal.lines().find((l) => l.includes('- Settings (2)'))!;
    expect(over.includes("can't confirm"), over).toBe(lost > 0 || sentBefore);
    if (next && typeof next.fate === 'object') await chooseRow(w, NAMES[key]).then(() => says(w, (next.fate as { refused: string }).refused));
  };

  interface Event {
    name: string;
    key?: Key;
    over?: Parameters<typeof place>[0];
    act: (w: Walker, manager: OneManager, kind: string) => Promise<void>;
    /** The next record for the one before it; null when nothing is kept any more. */
    next: (before: Known) => Known | null;
  }
  const same = (r: Known) => r;
  const gone = () => null;
  const anew = (value: string) => (): Known => ({ value, hidden: true, fate: 'typed' });
  const events: Event[] = [
    { name: 'another value typed', act: (w) => keep(w, 'SESSION', SECOND), next: anew(SECOND) },
    { name: 'the same value typed again', act: (w) => keep(w, 'SESSION', FIRST), next: same },
    {
      name: 'a saved secret picked with F3', next: () => ({ value: PICKED, hidden: true, picked: true, fate: 'typed' }),
      act: async (w) => {
        await openRow(w, 'Session');
        await w.press('Use a saved one');
        await w.see('from Old Bot');
        await w.key('enter');
        await w.press('Keep for later');
      },
    },
    {
      name: 'a value made with Ctrl+G', next: anew('made'),
      act: async (w) => {
        await openRow(w, 'Session');
        await w.press('Make a new one');
        await w.press('Keep for later');
        const made = recordsOf(w).get('SESSION')!;
        expect(made.value).toMatch(/^[0-9a-f]{64}$/);
        Object.assign(made, { value: 'made' });
      },
    },
    { name: 'opened and kept for later', act: async (w) => { await openRow(w, 'Session'); await w.press('Keep for later'); }, next: same },
    { name: 'another value typed, then Cancel', act: async (w) => { await type(w, 'SESSION', SECOND); await leaveForm(w); }, next: same },
    { name: 'sent, and 200 names it as saved', act: async (w) => { await save(w); await done(w); }, next: gone },
    { name: 'sent, and 200 does not name it', act: async (w, manager) => { answerNext(manager, 200, { need: 'none', saved: {} }); await save(w); await tick(100); }, next: same },
    {
      name: 'sent, and 400 has a problem for it', next: (r) => ({ ...r, fate: { refused: WHY_NOW } }),
      act: async (w, manager) => { refuses(manager, 'SESSION', WHY_NOW); await save(w); await says(w, 'Not saved: Community Bot'); await w.press('Close'); },
    },
    {
      name: 'sent, and 400 has a problem for another setting only', next: same,
      act: async (w, manager) => {
        await openRow(w, 'Server id');
        await enter(w, '5');
        await w.press('Keep for later');
        refuses(manager, 'GUILD_ID', WHY_NOW);
        await save(w);
        await says(w, 'Not saved: Community Bot');
        await w.press('Close');
        expect(recordsOf(w).get('GUILD_ID')!.fate).toEqual({ refused: WHY_NOW });
      },
    },
    { name: 'sent, asked about with 409, and Go back', act: async (w, manager) => { asks(manager); await save(w); await w.see('Go on?'); await w.press('Go back'); }, next: same },
    { name: 'sent, asked about with 409, and Yes', act: async (w, manager) => { asks(manager); await save(w); await w.see('Go on?'); await w.press('Go on'); await done(w); }, next: gone },
    {
      name: 'sent, and 500 names it as saved', next: gone,
      act: async (w, manager) => { answerNext(manager, 500, { error: 'Only a part is saved.', saved: { settings: ['SESSION'] } }); await save(w); await says(w, 'Only a part is saved.'); await w.press('Close'); },
    },
    { name: 'sent, and 500 does not name it', act: async (w, manager) => { answerNext(manager, 500, { error: 'The disk is full.' }); await save(w); await says(w, 'The disk is full.'); await w.press('Close'); }, next: (r) => (r.fate === 'typed' ? { ...r, fate: 'unsaved' } : r) },
    {
      name: 'sent, and 500 names it as not saved', next: (r) => ({ ...r, fate: 'unsaved' }),
      act: async (w, manager) => { answerNext(manager, 500, { error: 'Only a part is saved.', saved: { settings: [] }, notSaved: { settings: ['SESSION'] } }); await save(w); await says(w, 'Only a part is saved.'); await w.press('Close'); },
    },
    {
      name: 'sent, and the answer is lost', next: (r) => ({ ...r, fate: 'lost' }),
      act: async (w, manager) => { manager.failNext('POST /api/bots/community/changes', 'no answer'); await save(w); await says(w, "Can't confirm whether the changes"); await w.press('Close'); },
    },
    { name: 'sent, and the answer is lost while the manager did it', act: async (w, manager) => { manager.failNext('POST /api/bots/community/changes', 'lost'); await save(w); await done(w); }, next: gone },
    {
      name: 'the list shows it as the saved value', key: 'LANGUAGE', next: (r) => (r.fate === 'typed' ? null : r),
      act: async (w, manager) => { manager.bot('community').env.LANGUAGE = FIRST; manager.bot('community').pendingApply = true; await w.program.session.refresh(); },
    },
    {
      name: 'the list shows another value as the saved one', key: 'LANGUAGE', next: same,
      act: async (w, manager) => {
        manager.bot('community').env.LANGUAGE = SECOND;
        manager.bot('community').pendingApply = true;
        await w.program.session.refresh();
        await pollUntil(() => settingsOf(w).env(w.program.session.bot('community')!)?.vars?.find((v) => v.key === 'LANGUAGE')?.value === SECOND);
      },
    },
    {
      name: 'Drop it', next: gone,
      act: async (w, _manager, kind) => { await chooseRow(w, 'Session'); await w.press('Drop it'); await w.see(`That change is dropped. ${isUnsure(kind) ? "Can't confirm whether it was saved." : 'The value from before stays.'}`); },
    },
    {
      name: 'another window saves another setting', next: same,
      act: async (w, manager) => { await manager.client.request('POST', '/api/bots/community/changes', { body: { settings: { LANGUAGE: 'German' } } }); await done(w); },
    },
  ];

  for (const { name, key = 'SESSION', act, next } of events) {
    it(`after: ${name}`, async () => {
      for (const kind of KINDS) {
        const manager = place();
        const w = await home(BIG, manager);
        await begin(w, manager, key, kind);
        const before: Known = { value: FIRST, hidden: key === 'SESSION', fate: fateOf(kind) };
        await stands(w, key, before);
        await act(w, manager, kind);
        const after = next(before);
        await stands(w, key, after, isUnsure(kind) && typeof after?.fate === 'object');
        if (key === 'SESSION') for (const secret of [FIRST, SECOND, PICKED]) neverShown(w, secret);
        await endPrograms();
      }
    });
  }

  it('after: its own work ends with the step save done, failed or without it: only the first settles the change', async () => {
    for (const answer of ['lost', 'unsure', 'unsaved']) for (const state of ['done', 'failed', null] as const) for (const isShown of [true, false]) {
      if (answer === 'unsaved' && state === 'done') continue;
      const manager = place();
      const w = await home(BIG, manager);
      await keep(w, 'LANGUAGE', FIRST);
      const { request } = manager.client;
      const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
        if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
        spy.mockRestore();
        const mark = (opts!.body as { request: string }).request;
        if (isShown) manager.bot('community').env.LANGUAGE = FIRST;
        manager.outcome('community', 'changes', state === 'done' ? 'good' : 'bad', 'The end of its work.', { request: mark, steps: state ? [{ id: 'save', label: 'Saving', state }] : [] });
        if (answer === 'lost') return Promise.reject(new Error('connect ENOENT'));
        const error = answer === 'unsure' ? "Can't confirm which of your changes are saved: the disk went away." : 'Not saved: LANGUAGE.';
        return Promise.resolve({ status: 500, ok: false, body: { success: false, error, ...(answer === 'unsaved' ? { saved: { settings: [] }, notSaved: { settings: ['LANGUAGE'] } } : {}) } });
      });
      await save(w);
      await says(w, 'The end of its work.');
      await w.press(state === 'done' ? 'Done' : 'Close');
      await w.program.session.refresh();
      await stands(w, 'LANGUAGE', state === 'done' && isShown ? null : { value: FIRST, hidden: false, fate: answer === 'unsaved' ? 'unsaved' : 'lost' });
      await endPrograms();
    }
  });

  /** The manager stores the first value and its answer is lost; the damaged file keeps the program from taking that over before mend(). */
  const lostAndDone = async (value = FIRST, over: Record<string, unknown> = {}) => {
    const manager = place({ envAnswer: { storeBroken: true } });
    Object.assign(manager.bot('community').vars[1], over);
    const w = await home(BIG, manager);
    await type(w, 'SESSION', value);
    manager.failNext('POST /api/bots/community/changes', 'lost');
    await pressSave(w, 'Save and restart');
    await done(w);
    await stands(w, 'SESSION', { value, hidden: true, fate: 'lost' });
    const mend = async () => {
      Object.assign(manager.bot('community'), { envAnswer: {}, pendingApply: true });
      await w.program.session.refresh();
      await w.gone('damaged');
    };
    return { manager, w, mend };
  };

  it('after: the lost request is settled by its own work, which takes only the value that it sent', async () => {
    for (const kind of ['lost', 'typed', 'refused']) {
      const { manager, w, mend } = await lostAndDone();
      if (kind !== 'lost') await keep(w, 'SESSION', SECOND);
      if (kind === 'refused') {
        refuses(manager, 'SESSION', WHY);
        await save(w);
        await says(w, 'Not saved: Community Bot');
        await w.press('Close');
      }
      await mend();
      await stands(w, 'SESSION', kind === 'lost' ? null : { value: SECOND, hidden: true, fate: kind === 'refused' ? { refused: WHY } : 'typed' });
      await endPrograms();
    }
  });

  it('a value that was stored while a question about the next one stood is not kept again by Go back', async () => {
    const { manager, w, mend } = await lostAndDone();
    await type(w, 'SESSION', SECOND);
    asks(manager);
    await pressSave(w, 'Save and restart');
    await w.see('Go on?');
    await mend();
    await w.press('Go back');
    await w.see('Session of Community Bot');
    await leaveForm(w);
    await stands(w, 'SESSION', null);
  });

  it('lost X, then Y refused, then Cancel: X stands as lost, and Y kept for later as refused', async () => {
    for (const way of ['Cancel', 'Keep for later']) {
      const manager = place();
      const w = await home(BIG, manager);
      await begin(w, manager, 'SESSION', 'lost');
      await type(w, 'SESSION', SECOND);
      refuses(manager, 'SESSION', WHY);
      await pressSave(w, 'Save and restart');
      await says(w, WHY);
      if (way === 'Cancel') await leaveForm(w);
      else await w.press(way);
      await stands(w, 'SESSION', way === 'Cancel' ? { value: FIRST, hidden: true, fate: 'lost' } : { value: SECOND, hidden: true, fate: { refused: WHY } });
      await endPrograms();
    }
  });

  it('lost X, then Y asked about, Go back and Cancel: X stands as lost', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await begin(w, manager, 'SESSION', 'lost');
    await type(w, 'SESSION', SECOND);
    asks(manager);
    await pressSave(w, 'Save and restart');
    await w.see('Go on?');
    await w.press('Go back');
    await leaveForm(w);
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'lost' });
  });

  it('a lost value that was dropped, or replaced by another one, is still a lost one when it is typed again', async () => {
    for (const way of ['Drop it', 'replaced']) {
      const manager = place();
      const w = await home(BIG, manager);
      await begin(w, manager, 'SESSION', 'lost');
      if (way === 'replaced') await keep(w, 'SESSION', SECOND);
      else {
        await chooseRow(w, 'Session');
        await w.press(way);
      }
      await keep(w, 'SESSION', FIRST);
      await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'lost' });
      await endPrograms();
    }
  });

  it('a lost value is a new one again once a later value of that setting was saved', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await begin(w, manager, 'SESSION', 'lost');
    await type(w, 'SESSION', SECOND);
    await pressSave(w, 'Save and restart');
    await done(w);
    await keep(w, 'SESSION', FIRST);
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'typed' });
  });

  it('7 refused, then 3 sent and lost: the row says that 3 was sent, and no reason of 7', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('SHARDS', 'Shards', { inputType: 'number', min: 1, max: 9, step: 1 })], serverMax: { SHARDS: 4 } })]);
    const w = await home(BIG, manager);
    await openRow(w, 'Shards');
    await w.paste('7');
    await w.press('Keep for later');
    await w.press('Save 1 change');
    await says(w, 'Shards takes a whole number from 1 to 4. Nothing was saved. Your changes are kept.');
    await w.press('Close');
    await w.see('changed, refused');
    await openRow(w, 'Shards');
    await enter(w, '3');
    manager.failNext('POST /api/bots/community/changes', 'no answer');
    await pressSave(w, 'Save and restart');
    await says(w, "Can't confirm whether the changes");
    await w.press('Close');
    await w.see("1 change sent, can't confirm");
    await chooseRow(w, 'Shards');
    await says(w, "Shards: can't confirm whether this change was saved, since");
    expect(w.text()).not.toMatch(/refused|from 1 to 4/);
  });

  it('pick, keep, a plain value from another window, open, empty and type, 400, Cancel, open again: the picked one is gone, and was never shown', async () => {
    const manager = place();
    manager.savedValues = [{ key: 'SESSION', value: SECRET, source: 'Old Bot' }];
    const w = await home(BIG, manager);
    await openRow(w, 'Session');
    await w.press('Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.press('Keep for later');
    await w.see('changed, not saved');
    Object.assign(manager.bot('community').vars[1], { sensitive: false, value: 'plain' });
    manager.bot('community').pendingApply = true;
    await w.program.session.refresh();
    await chooseRow(w, 'Session');
    await says(w, ' Now: plain.');
    expect(recordsOf(w).get('SESSION')).toEqual({ value: SECRET, hidden: true, picked: true, fate: 'typed' });
    await openRow(w, 'Session');
    await says(w, 'The saved secret was taken out, since this setting is not hidden.');
    await enter(w, 'German');
    await w.see('[German');
    refuses(manager, 'SESSION', WHY);
    await pressSave(w, 'Save and restart');
    await says(w, WHY);
    await leaveForm(w);
    expect(recordsOf(w).get('SESSION')).toBeUndefined();
    await openRow(w, 'Session');
    await w.see('[plain ');
    expect(JSON.stringify(saves(manager))).not.toContain(SECRET);
    neverShown(w, SECRET);
  });

  /** Keeps a secret picked with F3 and brings it to this fate. */
  const beginPicked = async (w: Walker, manager: OneManager, kind: string) => {
    await openRow(w, 'Session');
    await w.press('Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.press('Keep for later');
    await w.gone('Session of Community Bot');
    await bring(w, manager, 'SESSION', kind);
  };

  it('a picked secret has the fate that a typed one has, and with each of them goes with the next press once its setting is hidden no more', async () => {
    const LOST = "Session: can't confirm whether this change was saved, since the manager";
    const NOT_SENT = 'The saved secret is not sent, since this setting is not hidden.';
    for (const isShown of [false, true]) for (const kind of KINDS) {
      const manager = place();
      const w = await home(BIG, manager);
      await beginPicked(w, manager, kind);
      const before: Known = { value: PICKED, hidden: true, picked: true, fate: fateOf(kind) };
      await stands(w, 'SESSION', before);
      neverShown(w, PICKED);
      await tick(400);
      const from = manager.requests.length;
      Object.assign(manager.bot('community').vars[1], { sensitive: false, value: isShown ? PICKED : 'plain' });
      manager.bot('community').pendingApply = true;
      await w.program.session.refresh();
      const bot = () => w.program.session.bot('community')!;
      await pollUntil(() => settingsOf(w).env(bot())?.vars?.find((v) => v.key === 'SESSION')?.sensitive === false);
      if (isShown && kind === 'typed') {
        await stands(w, 'SESSION', null);
        await endPrograms();
        continue;
      }
      await stands(w, 'SESSION', before);
      const [{ about }] = settingsOf(w).mark(bot(), [{ key: 'SESSION', kind: 'setting', name: 'Session', value: 'now' }]);
      expect(about).toBe({
        typed: `Session: changed, not saved. Now: now. ${NOT_SENT}`, refused: WHY, lost: `${LOST} did not answer. ${NOT_SENT}`, unsure: `${LOST} could not tell. ${NOT_SENT}`,
        unsaved: isShown ? `Session: not saved, though the settings show it. ${NOT_SENT}` : `Session: changed, not saved. Now: now. ${NOT_SENT}`,
      }[kind]);
      const saved = saves(manager).length;
      await send(w, '\x1b[15~');
      await says(w, `The saved secret for Session was taken out, since this setting is not hidden.${isUnsure(kind) ? " Can't confirm whether it was saved before." : ''}`);
      await stands(w, 'SESSION', null);
      expect(saves(manager)).toHaveLength(saved);
      expect(JSON.stringify(manager.requests.slice(from))).not.toContain(PICKED);
      await endPrograms();
    }
  });

  it('the form of a setting that shows a picked secret, of which nobody could say whether it was saved, takes it out once and saves or keeps the other changes', async () => {
    for (const label of ['Save and restart', 'Keep for later']) for (const kind of ['lost', 'unsure']) {
      const manager = place();
      const w = await home(BIG, manager);
      await beginPicked(w, manager, kind);
      await keep(w, 'LANGUAGE', FIRST);
      Object.assign(manager.bot('community').vars[1], { sensitive: false, value: PICKED });
      manager.bot('community').pendingApply = true;
      await w.program.session.refresh();
      await pollUntil(() => settingsOf(w).env(w.program.session.bot('community')!)?.vars?.find((v) => v.key === 'SESSION')?.sensitive === false);
      await stands(w, 'SESSION', { value: PICKED, hidden: true, picked: true, fate: 'lost' });
      const saved = saves(manager).length;
      await openRow(w, 'Session');
      await says(w, "The saved secret was taken out, since this setting is not hidden. Can't confirm whether it was saved before.");
      await w.see(`[${PICKED} `);
      await pressSave(w, label);
      await w.gone('Session of Community Bot');
      if (label === 'Save and restart') await done(w);
      else await pollUntil(() => recordsOf(w).size === 1);
      expect(recordsOf(w).get('SESSION')).toBeUndefined();
      expect(recordsOf(w).has('LANGUAGE')).toBe(label === 'Keep for later');
      expect(saves(manager).slice(saved)).toEqual(label === 'Keep for later' ? [] : [{ settings: { LANGUAGE: FIRST } }]);
      await endPrograms();
    }
  });

  it('a picked secret goes out again after a store that refused it or an answer that was lost, and stays a picked one when it is typed after Drop it', async () => {
    for (const kind of ['unsaved', 'lost', 'unsure']) {
      const manager = place();
      const w = await home(BIG, manager);
      await beginPicked(w, manager, kind);
      if (isUnsure(kind)) {
        await chooseRow(w, 'Session');
        await w.press('Drop it');
        await stands(w, 'SESSION', null);
        await keep(w, 'SESSION', PICKED);
      }
      await stands(w, 'SESSION', { value: PICKED, hidden: true, picked: true, fate: fateOf(kind) });
      await save(w);
      await done(w);
      await stands(w, 'SESSION', null);
      // An answer that the case gives itself does not reach the made-up manager.
      expect(saves(manager)).toEqual(Array(kind === 'lost' ? 2 : 1).fill({ settings: { SESSION: PICKED }, secrets: ['SESSION'] }));
      neverShown(w, PICKED);
      await endPrograms();
    }
  });

  it('a picked secret whose answer is lost is settled by its own work when the step save of that is done, and by no other end of it', async () => {
    for (const state of ['done', 'failed', null] as const) {
      const manager = place();
      const w = await home(BIG, manager);
      await beginPicked(w, manager, 'typed');
      const { request } = manager.client;
      const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
        if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
        spy.mockRestore();
        manager.outcome('community', 'changes', state === 'done' ? 'good' : 'bad', 'The end of its work.', { request: (opts!.body as { request: string }).request, steps: state ? [{ id: 'save', label: 'Saving', state }] : [] });
        return Promise.reject(new Error('connect ENOENT'));
      });
      await save(w);
      await says(w, 'The end of its work.');
      await w.press(state === 'done' ? 'Done' : 'Close');
      await w.program.session.refresh();
      await stands(w, 'SESSION', state === 'done' ? null : { value: PICKED, hidden: true, picked: true, fate: 'lost' });
      neverShown(w, PICKED);
      await endPrograms();
    }
  });

  it('a value typed into a secret stays hidden when the manager lists that setting as none', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await keep(w, 'SESSION', SECRET);
    Object.assign(manager.bot('community').vars[1], { sensitive: false, value: 'plain' });
    manager.bot('community').pendingApply = true;
    await w.program.session.refresh();
    await chooseRow(w, 'Session');
    await says(w, ' Now: plain.');
    await openRow(w, 'Session');
    await w.see('*****');
    neverShown(w, SECRET);
    await enter(w, 'German');
    await w.see('[German ');
    neverShown(w, SECRET);
  });

  it('after: sent, and no answer came yet: the row says that it is being saved, and Quit that nobody can confirm it', async () => {
    for (const kind of ['typed', 'lost', 'refused']) {
      const manager = place();
      const w = await home(BIG, manager);
      await begin(w, manager, 'SESSION', kind);
      const before = recordsOf(w).get('SESSION')!;
      const { request } = manager.client;
      let answer = (_: unknown) => {};
      const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => (method === 'POST' && path.endsWith('/changes') ? new Promise((resolve) => { answer = resolve as typeof answer; }) : request(method, path, opts)));
      await save(w);
      await says(w, 'Saving the settings of Community Bot');
      expect(recordsOf(w).get('SESSION')).toEqual({ value: FIRST, hidden: true, fate: 'sending' });
      const bot = w.program.session.bot('community')!;
      expect(settingsOf(w).waiting(bot)).toBe('1 change, saving now');
      expect(settingsOf(w).mark(bot, [{ key: 'SESSION', kind: 'setting', name: 'Session', value: 'saved, hidden' }])).toMatchObject([{ value: 'changed, saving now', about: 'Session: changed, saving now.' }]);
      await send(w, 'q');
      await says(w, "Can't confirm whether these changes were saved: Session of Community Bot. What you typed of them is lost when you leave.");
      expect(flat(w)).not.toMatch(/not saved/i);
      await w.press('Stay here');
      spy.mockRestore();
      answer({ status: 200, ok: true, body: { success: true, need: 'none', saved: {} } });
      await stands(w, 'SESSION', before);
      neverShown(w, FIRST);
      await endPrograms();
    }
  });

  it('X lost and sent again, stored while a question stood, then Go back and Keep for later: X is a new one', async () => {
    const { manager, w, mend } = await lostAndDone();
    await openRow(w, 'Session');
    await w.see('Session of Community Bot');
    asks(manager);
    await pressSave(w, 'Save and restart');
    await w.see('Go on?');
    await mend();
    await w.press('Go back');
    await w.see('Session of Community Bot');
    await w.press('Keep for later');
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'typed' });
  });

  it('while a question of the manager stands, what it asks about is not on its way any more', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await begin(w, manager, 'SESSION', 'typed');
    asks(manager);
    await save(w);
    await w.see('Go on?');
    expect(recordsOf(w).get('SESSION')).toEqual({ value: FIRST, hidden: true, fate: 'typed' });
  });

  it('X sent and lost, X sent again and refused, Drop it, X typed anew: X is a lost one, without the old reason', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await begin(w, manager, 'SESSION', 'lost');
    refuses(manager, 'SESSION', WHY);
    await save(w);
    await says(w, 'Not saved: Community Bot');
    await w.press('Close');
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: { refused: WHY } }, true);
    await chooseRow(w, 'Session');
    await w.press('Drop it');
    await keep(w, 'SESSION', FIRST);
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'lost' });
    await chooseRow(w, 'Session');
    await says(w, "Session: can't confirm whether this change was saved, since");
    expect(flat(w)).not.toContain(WHY);
  });

  it('X sent and lost, X sent again and refused for its key: the line over the list, Quit and Drop it can not confirm it', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await begin(w, manager, 'SESSION', 'lost');
    refuses(manager, 'SESSION', WHY);
    await save(w);
    await says(w, 'Not saved: Community Bot');
    await w.press('Close');
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: { refused: WHY } }, true);
    expect(settingsOf(w).waiting(w.program.session.bot('community')!)).toBe("1 change sent, can't confirm");
    await send(w, 'q');
    await says(w, "Can't confirm whether these changes were saved: Session of Community Bot. What you typed of them is lost when you leave.");
    expect(flat(w)).not.toMatch(/not saved/i);
    await w.press('Stay here');
    await chooseRow(w, 'Session');
    await w.press('Drop it');
    await w.see("That change is dropped. Can't confirm whether it was saved.");
    expect(flat(w)).not.toContain('The value from before stays.');
  });

  it('sent, and no answer came yet, while the list shows the value of a plain setting as the saved one: it is still being saved', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await begin(w, manager, 'LANGUAGE', 'typed');
    const { request } = manager.client;
    let answer = (_: unknown) => {};
    const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => (method === 'POST' && path.endsWith('/changes') ? new Promise((resolve) => { answer = resolve as typeof answer; }) : request(method, path, opts)));
    await save(w);
    await says(w, 'Saving the settings of Community Bot');
    Object.assign(manager.bot('community').env, { LANGUAGE: FIRST });
    manager.bot('community').pendingApply = true;
    await w.program.session.refresh();
    const bot = () => w.program.session.bot('community')!;
    await pollUntil(() => settingsOf(w).env(bot())?.vars?.find((v) => v.key === 'LANGUAGE')?.value === FIRST);
    await w.program.session.refresh();
    await tick(60);
    expect(recordsOf(w).get('LANGUAGE')).toEqual({ value: FIRST, hidden: false, fate: 'sending' });
    expect(settingsOf(w).waiting(bot())).toBe('1 change, saving now');
    expect(settingsOf(w).mark(bot(), [{ key: 'LANGUAGE', kind: 'setting', name: 'Language', value: FIRST }])).toMatchObject([{ value: 'changed, saving now' }]);
    spy.mockRestore();
    answer({ status: 200, ok: true, body: { success: true, need: 'none', saved: {} } });
    await stands(w, 'LANGUAGE', null);
  });

  it('a refused value that was dropped is a new one when it is typed again', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await begin(w, manager, 'SESSION', 'refused');
    await chooseRow(w, 'Session');
    await w.press('Drop it');
    await keep(w, 'SESSION', FIRST);
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'typed' });
  });

  it('X1 lost, X2 lost and settled as saved or as one that began no work, X1 typed again: X1 is a new one', async () => {
    for (const answer of ['lost', 'no answer'] as const) {
      const manager = place();
      const w = await home(BIG, manager);
      await begin(w, manager, 'SESSION', 'lost');
      await type(w, 'SESSION', SECOND);
      manager.failNext('POST /api/bots/community/changes', answer);
      await pressSave(w, 'Save and restart');
      if (answer === 'lost') await done(w);
      else {
        await says(w, "Can't confirm whether the changes");
        await w.press('Close');
      }
      await stands(w, 'SESSION', answer === 'lost' ? null : { value: SECOND, hidden: true, fate: 'lost' });
      await keep(w, 'SESSION', FIRST);
      await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'typed' });
      await endPrograms();
    }
  });

  it('X1 lost with a work of its own, X2 lost without one, X1 typed again: X1 is still a lost one, and its work settles it', async () => {
    const { manager, w, mend } = await lostAndDone();
    await type(w, 'SESSION', SECOND);
    manager.failNext('POST /api/bots/community/changes', 'no answer');
    await pressSave(w, 'Save and restart');
    await says(w, "Can't confirm whether the changes");
    await w.press('Close');
    await keep(w, 'SESSION', FIRST);
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: 'lost' });
    await mend();
    await stands(w, 'SESSION', null);
  });

  it('a list that was lost is the same change when its form is opened and kept, or when it is typed again without its spaces', async () => {
    const site = { place: 'served', next: 'https://a.example.com', returnAddress: 'https://a.example.com/back', missing: ['the dev list (DEVS)'] };
    const manager = world([community({ list: { devSite: site } })]);
    Object.assign(manager.bot('community').vars[3], { value: '', isSet: false });
    const w = await home(BIG, manager);
    await send(w, 'd');
    await w.see('(x) on');
    await enter(w, '1, 2');
    await w.see('[1, 2 ');
    manager.failNext('POST /api/bots/community/changes', 'no answer');
    await pressSave(w, 'Save and restart');
    await says(w, "Can't confirm whether the changes");
    await w.press('Close');
    await w.see("2 changes sent, can't confirm");
    const admins = async () => {
      await openRow(w, 'Admins');
      await w.see('Admins of Community Bot');
    };
    await admins();
    await w.press('Keep for later');
    await w.gone('Admins of Community Bot');
    expect(recordsOf(w).get('DEVS')).toEqual({ value: '1, 2', hidden: false, fate: 'lost' });
    expect(w.text()).toContain("2 changes sent, can't confirm");
    await chooseRow(w, 'Admins');
    await w.press('Drop it');
    await admins();
    for (const id of ['1', '2']) {
      await w.paste(id);
      await w.key('enter');
      await w.see(`> ${id}`);
    }
    await w.press('Keep for later');
    await w.gone('Admins of Community Bot');
    expect(recordsOf(w).get('DEVS')).toEqual({ value: '1,2', hidden: false, fate: 'lost' });
  });

  it('a list that is a secret and was lost is settled by its own work, also when it was typed again without its spaces', async () => {
    const { w, mend } = await lostAndDone('entry-one, entry-two', { list: true });
    await chooseRow(w, 'Session');
    await w.press('Drop it');
    await keep(w, 'SESSION', 'entry-one,entry-two');
    await stands(w, 'SESSION', { value: 'entry-one,entry-two', hidden: true, fate: 'lost' });
    await mend();
    await stands(w, 'SESSION', null);
    neverShown(w, 'entry-one');
  });

  it('refused for its key, saved again, and refused without naming it: the form has the second reason', async () => {
    const manager = place();
    const w = await home(BIG, manager);
    await type(w, 'SESSION', FIRST);
    refuses(manager, 'SESSION', WHY);
    await pressSave(w, 'Save and restart');
    await says(w, WHY);
    const NOW = 'Another window saved these settings since. Nothing was saved.';
    answerNext(manager, 409, { error: NOW });
    await pressSave(w, 'Save and restart');
    await says(w, NOW);
    expect(flat(w)).not.toContain(WHY);
    await w.press('Keep for later');
    await stands(w, 'SESSION', { value: FIRST, hidden: true, fate: { refused: WHY } });
  });

  it('what saving does is still said of the kept changes after another form was cancelled, without asking again', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await language(w, 'German');
    await w.press('Keep for later');
    await w.see('Save 1 change and restart');
    await openRow(w, 'Server id');
    await enter(w, '5');
    await says(w, RESTARTS);
    const asked = manager.count('POST', '/api/bots/community/changes/check');
    await leaveForm(w);
    expect(w.text()).toContain('Save 1 change and restart (F5)');
    await tick(400);
    expect(manager.count('POST', '/api/bots/community/changes/check')).toBe(asked);
  });
});

describe('m10-15 a save that does not end well', () => {
  const failing = async (step: string, silent = false) => {
    const manager = world([community({ needsBuild: true })]);
    manager.dockerSilent = silent;
    manager.failNext('POST /api/bots/community/changes', { error: 'it broke off.', atStep: step });
    const w = await home(SMALL, manager);
    await language(w, 'German');
    await says(w, 'Saving builds Community Bot again');
    await pressSave(w, 'Save and restart');
    return { manager, w };
  };

  it('has the text of the manager for each of the three, and Try again uses what is stored', async () => {
    for (const [step, silent, text] of [
      ['build', false, 'Your changes are saved, but Community Bot still runs with the old ones. The build failed: it broke off.'], ['start', false, 'Your changes are saved, but Community Bot is not running. The start failed: it broke off.'],
      ['start', true, "Your changes are saved. Can't confirm whether Community Bot runs: docker did not answer. The start failed: it broke off."],
    ] as const) {
      const { manager, w } = await failing(step, silent);
      await says(w, text);
      noKeyTwice(w);
      expect(w.ui.focused).toBe('Try again');
      expect(w.buttons().map((b) => b.key)).not.toContain('c');
      if (step === 'start') Object.assign(manager.bot('community'), { status: 'running' });
      manager.dockerSilent = false;
      await w.press('Try again');
      await says(w, USED);
      expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, {}]);
      await endPrograms();
    }
  });

  it('is tried again with a plain start when the bot does not run any more, since an empty save starts no bot', async () => {
    const { manager, w } = await failing('start');
    await says(w, 'Your changes are saved, but Community Bot is not running. The start failed: it broke off.');
    await w.press('Try again');
    await w.see('Community Bot was started.');
    expect(manager.count('POST', '/api/bots/community/start')).toBe(1);
    expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' } }, {}]);
    expect(manager.bot('community').status).toBe('running');
  });

  it('sends with Try again the value that took the place of one that was refused or lost', async () => {
    for (const failure of ['no answer', { error: 'Nothing was saved: the disk is full.' }] as const) {
      const { manager, w } = await failing('build');
      await says(w, 'The build failed');
      await w.press('Close');
      await language(w, 'French');
      manager.failNext('POST /api/bots/community/changes', failure);
      await pressSave(w, 'Save and restart');
      await says(w, failure === 'no answer' ? "Can't confirm whether the changes" : 'the disk is full.');
      await w.press('Close');
      await language(w, 'Spanish');
      await w.press('Keep for later');
      await w.see('1 change, not saved');
      await w.press('Try again');
      await says(w, USED);
      expect(saves(manager).at(-1)).toEqual({ settings: { LANGUAGE: 'Spanish' } });
      await endPrograms();
    }
  });

  it('offers Change it for a bot that is not online, which opens the setting that was changed', async () => {
    const manager = world();
    manager.onlineMs = null;
    const w = await home(SMALL, manager);
    await language(w, 'German');
    await pressSave(w, 'Save and restart');
    await says(w, 'Waiting until Community Bot is online');
    manager.online('community', 'unsure', "Can't confirm that it is online: it has not said so within 10 minutes.");
    await w.program.session.refresh();
    await says(w, "Your changes are saved and Community Bot was restarted with them. Can't confirm that it is online");
    noKeyTwice(w);
    await w.press('Change it');
    await w.see('Language of Community Bot');
    await w.see('German');
  });

  it('stands in the needs after it was closed, with Try again', async () => {
    const { manager, w } = await failing('build');
    await says(w, 'The build failed');
    await w.press('Close');
    await says(w, 'Needs doing: its last save of settings did not end well.');
    await w.press('Try again');
    await says(w, USED);
    expect(saves(manager)).toHaveLength(2);
  });
});

describe('m10-15 a needed setting', () => {
  it('that is missing is opened by Fill it in, then one that can no longer be read', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const bot = community({ missing: ['DISCORD_TOKEN'] });
      Object.assign(bot.vars[0], { isSet: false });
      Object.assign(bot.vars[4], { isSet: true, undecryptable: true });
      const manager = world([bot]);
      const w = await home(size, manager, how);
      await w.press('Fill it in');
      await w.see('Discord token of Community Bot');
      await w.paste(SECRET);
      await w.press('Keep for later');
      await w.press('Fill it in');
      await w.see('Discord client secret of Community Bot');
      await says(w, "The saved value can't be read any more. Enter it again.");
      await w.paste(SECRET);
      await pressSave(w, 'Save and restart');
      await says(w, USED);
      expect(saves(manager)).toEqual([{ settings: { DISCORD_TOKEN: SECRET, DISCORD_CLIENT_SECRET: SECRET } }]);
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('of which none is missing is answered in words', async () => {
    const w = await home(SMALL, world());
    await send(w, 'f');
    await w.see('Nothing that Community Bot needs is missing in its settings.');
  });
});

describe('m10-15 a setting that is added, taken off or renamed', () => {
  it('goes in one save: taken off under the old name and added under the new one', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world();
      const w = await home(size, manager, how);
      await chooseRow(w, 'Language');
      await w.press('Take it off');
      await w.see('Take Language off Community Bot?');
      noKeyTwice(w);
      await says(w, RESTARTS);
      await w.press('Keep for later');
      await w.see('taken off, not saved');
      await chooseRow(w, '+ More settings');
      await w.press('Add one');
      await w.see('Add a setting to Community Bot');
      noKeyTwice(w);
      await w.type('GUILD_ID');
      await says(w, 'GUILD_ID is in the list already. Change it there.');
      await send(w, '\x15');
      await w.type('TONGUE');
      await send(w, '\t');
      await w.paste('German');
      expect(w.text()).not.toContain('German');
      await send(w, '\t');
      await send(w, '\t');
      await w.key(' ');
      await w.see('German');
      await w.press('Keep for later');
      await w.see('added, not saved');
      await pressSave(w, 'Save 2 changes and restart');
      await says(w, USED);
      expect(saves(manager)).toEqual([{ settings: { TONGUE: 'German' }, removed: ['LANGUAGE'] }]);
      expect(manager.bot('community').env).toEqual({ TONGUE: 'German' });
      await endPrograms();
    }
  });

  it('F7 and F8 act by their keys, and F8 has nothing to take off where no value is saved', async () => {
    const w = await home(BIG, world());
    await chooseRow(w, 'Discord client secret');
    expect(w.text()).not.toContain('(F8)');
    await send(w, '\x1b[18~');
    await w.see('Add a setting to Community Bot');
    await w.press('Cancel');
    await chooseRow(w, 'Language');
    await send(w, '\x1b[19~');
    await w.see('Take Language off Community Bot?');
  });
});

describe('m10-15 a change that is saved and waits', () => {
  it('is put into use by the button in the first line, with the text of the manager and an empty save', async () => {
    for (const [needsBuild, label, text] of [[false, 'Restart', RESTARTS], [true, 'Put it into use', 'Saving builds Community Bot again and then restarts it.']] as const) {
      const manager = world([community({ pendingApply: true, needsBuild })]);
      const w = await home(SMALL, manager);
      await says(w, 'a saved change waits for a restart.');
      await w.program.until(() => w.buttons().some((b) => b.label === label));
      noKeyTwice(w);
      await w.press(label);
      await w.see('Put the saved changes of Community Bot into use?');
      await says(w, text);
      await w.press('Do it');
      await says(w, USED);
      expect(saves(manager)).toEqual([{}]);
      await endPrograms();
    }
    expect(useLabel(undefined)).toBe('Restart');
  });

  it('is put into use with a plain restart when the manager does not say what it needs', async () => {
    const manager = world([community({ pendingApply: true })]);
    manager.failNext('POST /api/bots/community/changes/check', { error: 'Not found', status: 404 });
    const w = await home(SMALL, manager);
    await w.press('Restart');
    await w.press('Restart it');
    await w.see('Community Bot was restarted. It is online.');
    expect(saves(manager)).toEqual([]);
  });

  it('is put into use with a plain restart when an empty save would do nothing for it, as under Off', async () => {
    const manager = world([community({ pendingApply: true, list: { maintenance: { state: 'off', settled: true } } })]);
    const w = await home(SMALL, manager);
    await pollUntil(() => manager.count('POST', '/api/bots/community/changes/check') > 0);
    await tick(100);
    await w.press('Restart');
    await w.see('Restart Community Bot?');
    expect(flat(w)).not.toContain('Nothing changed.');
    await w.press('Restart it');
    await w.see('Community Bot was restarted.');
    expect(saves(manager)).toEqual([]);
    expect(manager.bot('community').pendingApply).toBe(false);
  });

  it('comes from the old form of a settings file, which opens on a running bot and comes back here', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world();
      const w = await home(size, manager, how);
      await openRow(w, 'welcome.json');
      await w.program.until('Config Files: Community Bot');
      for (let i = 0; !/Enter Save/.test(w.text()); i++) {
        if (i > 20) throw new Error(w.text());
        w.program.terminal.input.write('\t');
        await tick(60);
      }
      w.program.terminal.input.write('\r');
      await w.see('The settings files of Community Bot are saved. The running bot uses them');
      expect(w.text()).not.toMatch(/Apply|Press Start/);
      await says(w, 'a saved change waits for a restart.');
      await w.press('Restart');
      await w.press('Do it');
      await says(w, USED);
      await endPrograms();
    }
  });

  it('has a sentence for each answer of that form, without a key of the present program', () => {
    const DONE = 'The settings files of A are saved';
    expect([{}, { notApplied: true }, { notApplied: true, warning: 'press Apply' }, { mountsUnknown: true }, { needsUpdate: true }].map((a) => filesSavedText('A', a))).toEqual([
      `${DONE}. The bot uses them from its next start.`, `${DONE}. The running bot uses them after a restart.`, `${DONE}, but can't confirm whether the bot runs with them.`,
      `${DONE}. Can't confirm that a restart is enough to use them.`, `${DONE}. They come into use once the bot is built again.`,
    ]);
  });
});

it('m10-15 the made-up manager names after a refused store what the real one names', async () => {
  const manager = world([community({ list: { devSite: { place: 'served', missing: [] }, devSiteChoice: 'off' } })]);
  manager.stepMs = null;
  const send500 = async (body: Record<string, unknown>) => {
    manager.failNext('POST /api/bots/community/changes', { store: 'refuses', error: 'the disk is full', env: 'new' });
    const { status, body: said } = await manager.client.request('POST', '/api/bots/community/changes', { body });
    manager.release('community');
    await tick(20);
    expect(status).toBe(500);
    return said;
  };
  const named = (settings: string[], removed: string[] = [], over = {}) => ({ settings, removed, files: [], ...over });
  const SHOWN = 'already, but Community Bot still gets what it had before. The reason: the disk is full. Save again.';
  for (let i = 0; i < 2; i++) {
    expect(await send500({ settings: { DISCORD_TOKEN: SECRET, GUILD_ID: '5' }, removed: ['LANGUAGE'], devSite: 'off' })).toEqual({
      success: false, saved: named(['DISCORD_TOKEN'], [], { devSite: 'off' }), notSaved: named(['GUILD_ID'], ['LANGUAGE']),
      error: `Only a part of your changes is saved. Saved: DISCORD_TOKEN and the choice for the dev site. Not saved: GUILD_ID and the removal of LANGUAGE. The settings show the change of GUILD_ID and LANGUAGE ${SHOWN}`,
    });
  }
  expect(await send500({ settings: { CLIENT_ID: '6' }, devSite: 'none' })).toEqual({
    success: false, saved: named([]), notSaved: named(['CLIENT_ID'], [], { devSite: 'none' }),
    error: `Your changes are not saved whole. Not saved: CLIENT_ID and the choice for the dev site. The settings show the change of CLIENT_ID ${SHOWN}`,
  });
  expect(manager.bot('community').list.devSiteChoice).toBe('off');
});

it('m10-15 the made-up manager tells of a save only what the real one has', async () => {
  const manager = world([community({ vars: [row('SHARDS', 'Shards', { inputType: 'number', min: 1, max: 9 })], serverMax: { SHARDS: 4 } })]);
  manager.stepMs = null;
  const { client } = manager;
  const events: string[] = [];
  client.openWs((msg) => events.push(msg.type));
  await tick(20);
  const { opId } = (await client.request('POST', '/api/bots/community/changes', { body: { settings: { LANGUAGE: 'German' } } })).body as { opId: string };
  const listed = async () => ((await client.request('GET', '/api/bots')).body as { bots: Bot[] }).bots[0];
  expect(await listed()).toMatchObject({ activeOp: 'changes', chain: { id: opId, kind: 'changes', step: 'save' } });
  while ((await listed()).activeOp) manager.advance('community');
  expect(await listed()).toMatchObject({ chain: null, lastWork: { id: opId, kind: 'changes' } });
  expect(events).toEqual(['bot:updated']);
  const { vars } = (await client.request('GET', '/api/bots/community/env')).body as { vars: EditorVar[] };
  expect(vars.flatMap((v) => Object.keys(v))).not.toContain('serverMax');
});

describe('m10-15 the buttons keep their places when news changes their words', () => {
  const VARS = [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('GUILD_ID', '', { value: '1', isSet: true }), row('SESSION', 'Session', { sensitive: true, generate: true })];
  const FORM = /^(form |Use a saved one$|Make a new one$)/;
  const BAR = /^(save kept|do )/;
  /** A bot of which every answer about a save is held back. A save starts one that does not run only with the choice for the dev site, which is kept then. */
  const held = async (size: Size, isRunning: boolean) => {
    const manager = world([isRunning ? community({ vars: VARS, needsBuild: true }) : madeUp('community', 'Community Bot', { status: 'stopped', vars: VARS, list: { devSiteChoice: 'off', devSite: { place: 'served', missing: [] } } })]);
    const go = holdChecks(manager);
    const w = await home(size, manager);
    if (!isRunning) {
      await send(w, 'd');
      await w.see('The dev site of Community Bot');
      await w.press('Keep for later');
      await w.see('Kept: the dev site.');
    }
    return { manager, go, w, words: isRunning ? ' and restart (F5)' : ' and start (F5)' };
  };
  const cases = [true, false].flatMap((isRunning) => SIZES.map((size) => ({ isRunning, size })));
  const fill = async (w: Walker, name: string) => {
    await openRow(w, name);
    await w.see(`${name} of Community Bot`);
    if (name === 'Session') await w.press('Make a new one');
    else await enter(w, 'German');
    await says(w, 'Asking the manager what saving does.');
    await w.see('Save (F5)');
  };

  it('every button of the form of a setting, and a click where Keep for later stood keeps the change', async () => {
    for (const { isRunning, size } of cases) for (const name of ['Language', 'Session']) {
      const { manager, go, w, words } = await held(size, isRunning);
      await fill(w, name);
      const before = places(w, FORM);
      expect(Object.keys(before)).toEqual(['form save', 'form keep', ...(name === 'Session' ? ['Use a saved one', 'Make a new one'] : []), 'form cancel', 'form help']);
      go();
      await w.see(`Save${words}`);
      // The answer has two rows, and the sentence before it one.
      await says(w, isRunning ? 'It stays online while it is built and is offline while it restarts.' : 'The change you kept is saved with it.');
      expect(places(w, FORM), `${size} ${words} ${name}`).toEqual(before);
      noKeyTwice(w);
      await clickCell(w, before['form keep'].from, before['form keep'].row);
      await w.see(`Kept: ${name}.`);
      expect(saves(manager)).toEqual([]);
      await endPrograms();
    }
  });

  it('every button of the form, when the manager says at length why it can not tell', async () => {
    const why = `${'The manager can not read a file that it needs for this. '.repeat(8)}That was the end.`;
    for (const size of SIZES) {
      const { manager, go, w } = await held(size, true);
      manager.failNext('POST /api/bots/community/changes/check', { error: why, status: 409 });
      await fill(w, 'Session');
      const before = places(w, FORM);
      go();
      await w.see('The manager can not read a file');
      expect(places(w, FORM), String(size)).toEqual(before);
      expect(w.ui.problems).toEqual([]);
      for (let i = 0; !w.text().includes('That was the end.'); i++) {
        if (i > 9) throw new Error(`the end never came:\n${w.text()}`);
        await w.wheel('The manager can not read a file', 'down').catch(() => w.wheel('for this.', 'down'));
      }
      await endPrograms();
    }
  });

  it('the line of a setting still names it at 120 columns with the room of its buttons', async () => {
    const manager = world([community({ vars: [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('CLIENT_ID', '', { value: '1', isSet: true })] })]);
    const w = await home(BIG, manager);
    await openRow(w, 'Application id');
    await w.see('Application id of Community Bot');
    await enter(w, '77');
    await w.press('Keep for later');
    await w.see('Save 1 change and restart (F5)');
    const line = w.program.terminal.lines()[places(w, BAR)['save kept'].row];
    expect(line).toMatch(/^ Setting: Applic.*Save 1 change and restart \(F5\).*Change it \(C\).*Drop it \(F8\).*Add one \(F7\)/);
    expect(w.ui.problems).toEqual([]);
  });

  it('the whole room of the Save button saves, right of its words too', async () => {
    for (const { isRunning, size } of cases) {
      const { manager, go, w, words } = await held(size, isRunning);
      await fill(w, 'Language');
      if (!isRunning) {
        go();
        await w.see(`Save${words}`);
      }
      const { to, row: at } = places(w, FORM)['form save'];
      expect(w.program.terminal.lines()[at].slice(to - 4, to + 1)).toBe('     ');
      await clickCell(w, to, at);
      await pollUntil(() => saves(manager).length > 0);
      expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German' }, ...(isRunning ? {} : { devSite: 'on' }) }]);
      await endPrograms();
    }
  });

  it('the line that saves what is kept, and a click where Change it stood opens the form', async () => {
    for (const { isRunning, size } of cases) {
      const { manager, go, w, words } = await held(size, isRunning);
      await fill(w, 'Language');
      await w.press('Keep for later');
      const label = `Save ${isRunning ? '1 change' : '2 changes'}`;
      await w.see(`${label} (F5)`);
      const before = places(w, BAR);
      expect(Object.keys(before)).toEqual(expect.arrayContaining(['save kept', 'do c', 'do f8', 'do f7']));
      go();
      await w.see(label + words);
      expect(places(w, BAR), `${size} ${words}`).toEqual(before);
      noKeyTwice(w);
      await clickCell(w, before['do c'].from, before['do c'].row);
      await w.see('Language of Community Bot');
      expect(saves(manager)).toEqual([]);
      await endPrograms();
    }
  });

  it('the same line when another window saves one of two kept changes', async () => {
    for (const size of SIZES) {
      const manager = world([community({ vars: VARS })]);
      const w = await home(size, manager);
      for (const [name, value] of [['Server id', '5'], ['Language', 'German']]) {
        await openRow(w, name);
        await w.see(`${name} of Community Bot`);
        await enter(w, value);
        await w.press('Keep for later');
        await w.see(`Kept: ${name}.`);
      }
      await w.see('Save 2 changes and restart (F5)');
      await w.see('Drop it (F8)');
      const LINE = /^(save kept|do c|do f[78])$/;
      const before = places(w, LINE);
      expect(Object.keys(before)).toEqual(['save kept', 'do c', 'do f8', 'do f7']);
      manager.bot('community').env.LANGUAGE = 'German';
      manager.bot('community').pendingApply = true;
      await w.program.session.refresh();
      await w.see('Save 1 change and restart (F5)');
      await w.see('Take it off (F8)');
      expect(places(w, LINE)).toEqual(before);
      await endPrograms();
    }
  });

  it('the same line when the chosen change goes, and a click where Drop it stood does not drop another one', async () => {
    const vars = [row('DISCORD_TOKEN', '', { sensitive: true, isSet: true }), row('STORE', 'Store', { value: 'postgres', isSet: true }), row('STORE_NAME', 'Name of store', { value: 'one', isSet: true, showWhen: { key: 'STORE', equals: 'postgres' } })];
    for (const size of SIZES) {
      const manager = world([community({ vars: structuredClone(vars) })]);
      const w = await home(size, manager);
      for (const [name, value] of [['Discord token', SECRET], ['Name of store', 'two']]) {
        await openRow(w, name);
        await w.see(`${name} of Community Bot`);
        if (name === 'Name of store') await enter(w, value);
        else await w.paste(value);
        await w.press('Keep for later');
        await w.see(`Kept: ${name}.`);
      }
      await w.see('Save 2 changes and restart (F5)');
      const LINE = /^(save kept|do c|do f[78])$/;
      const before = places(w, LINE);
      const pass = stopClock(w);
      const [, store, name] = manager.bot('community').vars;
      store.value = 'file';
      name.value = 'two';
      manager.bot('community').pendingApply = true;
      await w.program.session.refresh();
      await w.see('Save 1 change and restart (F5)');
      await w.see('> Discord token');
      await w.see('Drop it (F8)');
      expect(places(w, LINE), String(size)).toEqual(before);
      const { now } = w.program.session.one as unknown as { now(): number };
      expect(Object.keys(before).filter((id) => w.ui.moved(before[id].from, before[id].row, now()))).toEqual(['do c', 'do f8']);
      await clickMoved(w, pass, before['do f8'].from, before['do f8'].row, () => w.text().includes('Save 1 change'));
      await w.see('That change is dropped.');
      await w.gone('Save 1 change');
      await endPrograms();
    }
  });

  it('the button that puts a waiting change into use, in the first line and beside Stop', async () => {
    for (const size of SIZES) for (const isFirst of [true, false]) {
      const manager = world([community({ needsBuild: true, pendingApply: isFirst, updateAvailable: true, missing: isFirst ? [] : ['GUILD_ID'] })]);
      const go = holdChecks(manager);
      const w = await home(size, manager);
      await w.see('Restart (E)');
      const ids = isFirst ? /^(do [ebx]|all needs)$/ : /^do [ebx]$/;
      const before = places(w, ids);
      expect(Object.keys(before)).toEqual(isFirst ? ['do e', 'all needs', 'do b', 'do x'] : ['do b', 'do e', 'do x']);
      manager.bot('community').pendingApply = true;
      await w.program.session.refresh();
      await w.settle();
      expect(places(w, ids)).toEqual(before);
      go();
      await w.see('Put it into use (E)');
      expect(places(w, ids), `${size} ${isFirst}`).toEqual(before);
      noKeyTwice(w);
      await endPrograms();
    }
  });
});

describe('m10-15 points of NM224', () => {
  const listed = (list: Record<string, unknown>): Bot => ({ id: 'a', displayName: 'A', status: 'running', activeOp: null, statusCheckedAt: new Date().toISOString(), ...madeUp('a', 'A', { list: { ...FINE, ...list } }).list });

  it('names no key of the present program from what a bot says about itself', () => {
    const detail = 'The token is wrong. Press S Stop, then E Env.';
    expect(withoutKeys(detail)).toBe('The token is wrong. More (9) has the whole text.');
    expect(withoutKeys('A bot with no key.')).toBe('A bot with no key.');
    expect(needsOf(listed({ report: { state: 'held', detail, at: 1 } }), Date.now(), timesIn('UTC'))[0].text).toBe('it gave up: The token is wrong. More (9) has the whole text. Put that right, then restart it.');
    expect(stateLine(listed({ report: { state: 'waiting', detail, at: 1 } }), Date.now(), timesIn('UTC'), 200).text).not.toContain('E Env');
  });

  it('opens the other places while the place of the bot shows a work or its end', async () => {
    const manager = world();
    manager.stepMs = null;
    const w = await home(SMALL, manager);
    await language(w, 'German');
    await pressSave(w, 'Save and restart');
    await says(w, 'Saving the settings of Community Bot');
    await send(w, '2');
    await w.see('Community Bot is busy.');
    w.program.terminal.input.write('9');
    await w.program.until('T State');
    w.program.terminal.input.write('\x1b');
    await w.see('Your bots (1)');
  });

  it('a list that is never answered ends as one that can not be read', async () => {
    const { readBotList } = await import('../../src/cli/tui/api');
    const manager = new OneManager();
    manager.failNext('GET /api/bots', 'hangs');
    await expect(readBotList(manager.client, 50)).rejects.toThrow('the manager did not answer within 50 ms');
  });
});
