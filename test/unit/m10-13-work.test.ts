import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bot } from '../../src/cli/tui/api';
import { againKind, type End, endTexts, lineText, neediest, otherLogText, stopDatabaseText, stopText, timesIn, unsavedText, untold, untoldMove, updateQuestion, usersText } from '../../src/cli/tui/one/words';
import type { WorkStep } from '../../src/types';
import { clickMoved, ownerAt, places, stopClock } from './one-forms';
import { madeUp, type MadeUpBot, madeUpBots, OneManager } from './one-manager';
import { endPrograms, type Size, tick } from './one-terminal';
import { type How, SIZES, startWalker, walkCases, Walker } from './one-walk';
import { CHILD_TEST_MS, pollUntil } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });

afterEach(async () => {
  await endPrograms();
  vi.restoreAllMocks();
});

const BIG: Size = [120, 50];
const FINE = { devSite: undefined };
const WAITS = 'The manager waits until it says that it is online, 10 minutes at most.';

function world(bots: MadeUpBot[] = madeUpBots()): OneManager {
  return new OneManager({ bots, options: { borders: 'ascii' } });
}
/** The program on the first bot, whatever needs something most. */
async function home(size: Size, manager: OneManager, how: How = 'keys'): Promise<Walker> {
  const w = await startWalker(how, size, manager);
  await pollUntil(() => w.program.session.list.readAt !== null);
  while (w.program.session.one!.chosen !== manager.bots[0].id) await send(w, '\x1b[A');
  await tick(350);
  await w.settle();
  return w;
}
/** Writes a key also where the frame does not show it. */
async function send(w: Walker, bytes: string): Promise<void> {
  w.program.terminal.input.write(bytes);
  await tick(60);
  await w.settle();
}
const rightOf = (w: Walker) => w.program.terminal.lines().slice(2, -2).map((l) => l.slice(w.ui.columns >= 110 ? 33 : 29).replace(/ *\|$/, '').trimEnd());
/** The right side as one line, so that a sentence is found over the ends of its rows. */
const flat = (w: Walker) => rightOf(w).join(' ').replace(/\s+/g, ' ');
/** The text of the box over the screen as one line: the longest of the segments between the borders of each row. */
const box = (w: Walker) => w.program.terminal.lines().map((l) => l.split('|').reduce((a, b) => (b.trim().length > a.trim().length ? b : a), '')).join(' ').replace(/\s+/g, ' ');
const says = (w: Walker, text: string) => w.program.until(() => flat(w).includes(text)).then(() => w.settle());
const asks = (w: Walker, text: string) => w.program.until(() => box(w).includes(text)).then(() => w.settle());
const leftOf = (w: Walker, name: string) => {
  const lines = w.program.terminal.lines().map((l) => l.slice(1, w.ui.columns >= 110 ? 31 : 27).trim());
  return lines[lines.findIndex((l) => l.replace('> ', '') === name) + 1];
};
const noKeyTwice = (w: Walker) => {
  const keys = w.buttons().map((b) => b.key);
  expect(keys, w.text()).toEqual([...new Set(keys)]);
  expect(w.ui.problems).toEqual([]);
};
const posts = (manager: OneManager) => manager.requests.filter((r) => r.method === 'POST').map((r) => [r.path.replace('/api/bots/', ''), r.body]);
const seenOf = (manager: OneManager, id: string) => (manager.bot(id).list.lastWork as { seen: boolean }).seen;
/** Runs what the manager does on a bot to its end. */
async function finish(manager: OneManager, id: string): Promise<void> {
  while (manager.log(id).opState === 'running') manager.advance(id);
  await tick(30);
}

const bot = (list: Record<string, unknown> = {}, over: Partial<MadeUpBot> = {}): Bot => {
  const made = madeUp('a', 'A', { ...over, list });
  return { id: 'a', displayName: 'A', status: made.status, updateAvailable: made.updateAvailable, activeOp: null, statusCheckedAt: new Date().toISOString(), report: { state: 'online', at: Date.now() }, ...made.list };
};
const work = (over: Record<string, unknown> = {}) => ({ id: 'w', kind: 'start', by: 'person', outcome: 'bad', text: 'x', startedAt: '2026-12-27T09:00:00Z', endedAt: '2026-12-27T09:01:00Z', seen: false, steps: [], log: true, ...over });
const nameOf = (id: string) => ({ b: 'Test Bot', c: 'Music Bot', d: 'Third Bot' })[id] ?? id;

describe('m10-13 the words of a question', () => {
  it('Stop says what goes on and what does not, and names with the tick the other bots of the database', () => {
    const stop = (list: Record<string, unknown>, ticked: boolean) => stopText(bot(list), ticked, nameOf);
    const OFF = 'A goes offline and stays off until you start it.';
    expect(stop({}, false)).toBe(`${OFF} Its backups go on.`);
    expect(stop({}, true)).toBe(`${OFF} Its database stops too, and nothing is backed up until then.`);
    expect(stop({ fleetBackup: { main: { enabled: false } } }, false)).toBe(OFF);
    expect(stop({ fleetBackup: { main: { enabled: true, skip: 'scope' } } }, false)).toBe(OFF);
    expect(stop({ databaseUp: null }, false)).toBe(OFF);
    expect(stop({ fleetDb: null, fleetBackup: null }, false)).toBe(OFF);
    expect(stop({ databaseUsers: ['b', 'c'] }, false)).not.toContain('other bots');
    expect(stop({ databaseUsers: ['b', 'c'] }, true)).toContain('until then. 2 other bots use this database and lose it meanwhile: Test Bot and Music Bot.');
    expect(stop({ fleetDb: null, fleetDbReplica: {}, databaseUsers: [] }, true)).toBe(`${OFF} Its copy of the database stops too, and nothing is backed up until then.`);
    expect(stop({ containersLive: ['app'], status: 'stopped' }, false)).toContain('It should be stopped, but a part of it still runs, and Stop takes that down too. ');
    expect(usersText(bot({ databaseUsers: ['b'] }), nameOf)).toBe('Another bot uses this database and loses it meanwhile: Test Bot.');
    expect(usersText(bot({ databaseUsers: ['b', 'c', 'd'] }), nameOf)).toBe('3 other bots use this database and lose it meanwhile: Test Bot, Music Bot and Third Bot.');
    expect(usersText(bot({ databaseUsers: null }), nameOf)).toBe("Can't confirm whether other bots on this machine use this database too.");
  });

  it('the Stop of the database of a stopped bot is the sentence of the owner, under how it is and who else uses it', () => {
    const ASKS = 'Stop its database too? Nothing is backed up until the bot is started.';
    const stop = (list: Record<string, unknown>) => stopDatabaseText(bot({ databaseUp: true, ...list }, { status: 'stopped' }), nameOf);
    expect(stop({})).toBe(`A does not run, but its database does.\n\n${ASKS}`);
    expect(stop({ databaseUsers: ['c'] })).toBe(`A does not run, but its database does.\n\nAnother bot uses this database and loses it meanwhile: Music Bot.\n\n${ASKS}`);
    expect(stop({ databaseUp: 'restarting' })).toContain('A does not run, and docker keeps restarting its database.');
    expect(stop({ databaseUp: 'paused' })).toContain('A does not run, and its database is paused in docker.');
    expect(stop({ fleetDb: null, fleetDbReplica: {} })).toBe('A does not run, but its copy of the database does.\n\nStop its copy of the database too? Nothing is backed up until the bot is started.');
    expect(stop({ fleetDbReplica: {} })).toBe('A does not run, but a database of it does.\n\nStop its databases too? Nothing is backed up until the bot is started.');
  });

  it('names the changes that a stop, a restart or an update loses, for a bot that told of them', () => {
    const held = (state: string, over: Record<string, unknown> = {}) => bot({ maintenance: { state: 'maintenance', settled: true, held: { state, guilds: 2, files: 1 }, ...over } });
    expect(unsavedText(held('no'), 'Restarting')).toBe('A has changes it could not save yet (2 servers, 1 file). Restarting it now loses them.');
    expect(unsavedText(held('unknown'), 'Stopping')).toBe("Can't confirm that A saved every change it holds. Stopping it now loses what it has not saved.");
    for (const none of [held('yes'), held('no', { state: 'running' }), bot()]) expect(unsavedText(none, 'Stopping')).toBe('');
    expect(stopText(held('no'), false, nameOf)).toContain('\n\nA has changes it could not save yet');
    expect(updateQuestion(held('no'))).toContain('\n\nA has changes it could not save yet (2 servers, 1 file). Updating it now loses them.');
    expect(updateQuestion(held('no', { state: 'off' }))).not.toContain('could not save');
  });

  it('Update says what waits, how long the bot is offline, and that the manager goes back only for a bot that is online', () => {
    const BACK = 'the manager puts the present one back';
    const asked = updateQuestion(bot({ behindBy: 3 }, { updateAvailable: true }));
    expect(asked).toBe(`3 changes wait. A stays online while the new version is built and is offline while that one starts. If the new version does not come online, ${BACK}. Its data and settings stay.`);
    expect(updateQuestion(bot({ behindBy: 1 }, { updateAvailable: true }))).toMatch(/^1 change waits\. /);
    expect(updateQuestion(bot({ behindBy: 0 }, { updateAvailable: true }))).toMatch(/^An update waits\. /);
    expect(updateQuestion(bot({ report: undefined }))).not.toContain(BACK);
    for (const report of [undefined, { state: 'held' }, { state: 'waiting' }]) expect(updateQuestion(bot({ report }))).toContain(' A goes on as it is while the new version is built and is offline while that one starts. Its data');
    expect(updateQuestion(bot())).toMatch(/^No update is known\. The manager gets the newest version and builds it\. /);
    expect(updateQuestion(bot({ updateCantConfirm: 'x' }))).toMatch(/^Can't confirm whether an update waits\. /);
    expect(updateQuestion(bot({ report: undefined }, { status: 'stopped' }))).toContain('A is stopped and stays stopped. Its next start uses the new version.');
  });
});

describe('m10-13 the words of an end', () => {
  const step = (id: string, state: WorkStep['state']): WorkStep => ({ id, label: id, state });
  const end = (over: Partial<End>): End => ({ id: 'e', kind: 'start', outcome: 'bad', text: 'A could not be started: no room', steps: [], ...over });

  it('are the ones of the manager, and for an update a sentence of this screen with them behind it', () => {
    expect(endTexts(end({}), 'A')).toEqual({ title: 'A could not be started: no room', said: null });
    expect(endTexts(end({ kind: 'update', local: true, outcome: 'unsure', text: "can't confirm whether the update of A finished: x." }), 'A')).toEqual({ title: "Can't confirm whether the update of A finished: x.", said: null });
    const update = (over: Partial<End>) => endTexts(end({ kind: 'update', text: 'It said so.', ...over }), 'A');
    const built = [step('fetch', 'done'), step('build', 'done')];
    expect(update({ outcome: 'good', steps: [...built, step('start', 'done')] })).toEqual({ title: 'A was updated.', said: 'What the manager said: It said so.' });
    expect(update({ outcome: 'good', steps: built }).title).toBe('The new version of A is built. Its next start uses it.');
    expect(update({ outcome: 'good' }).title).toBe('The update of A ended well.');
    expect(update({ outcome: 'unsure' }).title).toBe("Can't confirm how the update of A ended.");
    expect(update({ steps: [step('online', 'failed'), step('back', 'done')] }).title).toBe('The update of A failed, and the version before it runs again.');
    expect(update({ steps: [step('online', 'failed'), step('back', 'failed')] }).title).toBe('The update of A failed.');
    expect(lineText('The backup of A is made: hourly-x.dump')).toBe('The backup of A is made.');
    expect(lineText('A was started: B. It is online.')).toBe('A was started: B. It is online.');
  });

  it('nobody has to see a good one that the manager began itself, and every other one that is not seen', () => {
    for (const by of ['schedule', 'bot']) {
      expect(untold(bot({ lastWork: work({ by, outcome: 'good' }) }))).toBeNull();
      expect(untold(bot({ lastWork: work({ by }) }))).not.toBeNull();
    }
    expect(untold(bot({ lastWork: work({ outcome: 'good' }) }))).not.toBeNull();
    for (const over of [{ seen: true }, { waits: true }]) expect(untold(bot({ lastWork: work(over) }))).toBeNull();
    expect(untold(bot())).toBeNull();
  });

  it('Try again does the work that failed, and nothing for one that cannot be done from here', () => {
    const online = { report: undefined };
    for (const kind of ['start', 'stop', 'restart', 'build', 'update', 'backup']) expect(againKind(bot({ ...online, lastWork: work({ kind }) }))).toBe(kind);
    expect(againKind(bot({ lane: { op: 'update', interrupted: true } }))).toBe('update');
    expect(againKind(bot({ cutOp: { op: 'restart', startedAt: 'x' } }))).toBe('restart');
    expect(againKind(bot({ status: 'error' }))).toBe('start');
    for (const none of [{}, { lane: { op: 'delete' }, status: 'error' }, { cutOp: { unknown: true } }, { cutOp: { op: 'migrate' } }, { ...online, lane: { op: 'delete' }, lastWork: work() }, { ...online, lastWork: work({ kind: 'refit' }) }]) expect(againKind(bot(none)), JSON.stringify(none)).toBeNull();
  });

  it('the program opens on a bot whose failure nobody saw, before one that needs something more urgent', () => {
    const urgent = { ...bot({ ...FINE, migrate: { phase: 'waiting' } }), id: 'urgent' };
    const failed = { ...bot({ ...FINE, lastWork: work({ kind: 'backup' }) }), id: 'failed' };
    const times = timesIn('UTC');
    expect(neediest([urgent, failed], Date.now(), times)?.id).toBe('failed');
    expect(neediest([urgent, { ...failed, lastWork: work({ kind: 'backup', seen: true }) } as Bot], Date.now(), times)?.id).toBe('urgent');
    expect(otherLogText(bot({ lastWork: work({ kind: 'update' }) }), 'last', times)).toBe('the last work: its update, 2026-12-27 09:01, it failed');
  });
});

const seeSteps = async (w: Walker) => {
  await says(w, 'Updating Music Bot');
  await w.program.until(() => /Getting the code \.+ (working|done)/.test(flat(w)));
};

walkCases({
  goal: 'T4 and T7, update a bot, see that it failed and why, and try it again',
  start: 'an update waits: 3 changes.',
  end: 'Nothing needs doing.',
  manager: () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE }), madeUp('music', 'Music Bot', { updateAvailable: true, list: { ...FINE, behindBy: 3 } })]);
    manager.stepMs = 40;
    manager.failNext('POST /api/bots/music/update', { error: 'npm install broke off.', atStep: 'build' });
    return manager;
  },
  steps: async (w, manager) => {
    await w.press('Update');
    await asks(w, '3 changes wait.');
    noKeyTwice(w);
    await w.press('Not now');
    await w.gone('Update Music Bot?');
    expect(posts(manager)).toEqual([]);
    await w.press('Update');
    await w.see('Update Music Bot?');
    await w.press('Update and restart');
    await seeSteps(w);
    await says(w, 'The update of Music Bot failed.');
    await says(w, 'The last lines of its log:');
    const said = flat(w);
    expect(said).toContain('What the manager said: The update to 9f8e7d6 failed: npm install broke off.');
    expect(said).toContain('Now: running and online.');
    expect(said).toMatch(/Building \.+ failed Starting \.+ not reached/);
    await says(w, 'build');
    expect(w.ui.focused).toBe('Try again');
    expect(leftOf(w, 'Music Bot')).toBe('failed');
    noKeyTwice(w);
    await w.press('Try again');
    await seeSteps(w);
    await says(w, 'Music Bot was updated.');
    expect(flat(w)).toContain('What the manager said: Updated to 9f8e7d6 on 2026-12-28 10:00 UTC.');
    noKeyTwice(w);
    expect(seenOf(manager, 'music')).toBe(false);
    await w.press('Done');
    await pollUntil(() => seenOf(manager, 'music'));
    expect(posts(manager)).toEqual([['music/update', undefined], ['music/update', undefined]]);
  },
});

walkCases({
  goal: 'T5, make a backup now and stay at the same place',
  start: 'Community Bot',
  end: '2026-12-27 10:00',
  manager: () => { const manager = world([madeUp('community', 'Community Bot', { list: FINE })]); manager.stepMs = null; return manager; },
  steps: async (w, manager) => {
    await w.see('Discord token');
    if (w.how === 'clicks') {
      await w.press('Server id');
      await w.press('Cancel');
    }
    else {
      while (w.ui.focused !== 'settings community') await w.key('tab');
      await w.key('down');
    }
    await w.see('Setting: Server id');
    await w.press('Back up now');
    await says(w, 'Backing up Community Bot');
    await w.program.until(() => /Making the backup \.+ working/.test(flat(w)));
    noKeyTwice(w);
    manager.release('community');
    await w.see('The backup of Community Bot is made.');
    await w.see('Setting: Server id');
    expect(w.text()).not.toContain('hourly-2026');
    await pollUntil(() => seenOf(manager, 'community'));
  },
});

walkCases({
  goal: 'stop a bot and its database, and start it again',
  start: 'Community Bot',
  end: 'Community Bot was started. It is online.',
  manager: () => { const manager = world([madeUp('community', 'Community Bot', { list: { ...FINE, databaseUsers: ['music'] } }), madeUp('music', 'Music Bot', { list: FINE })]); manager.stepMs = 30; return manager; },
  steps: async (w, manager) => {
    await w.press('Stop');
    await asks(w, 'Community Bot goes offline and stays off until you start it. Its backups go on.');
    expect(box(w)).not.toContain('Music Bot.');
    expect(w.ui.focused).toBe('no');
    if (w.how === 'clicks') await w.click('Also stop its database');
    else {
      while (w.ui.focused !== 'tick database') await w.key('tab');
      await w.key(' ');
    }
    await asks(w, 'nothing is backed up until then. Another bot uses this database and loses it meanwhile: Music Bot.');
    noKeyTwice(w);
    await w.press('Stop it');
    await says(w, 'Stopping Community Bot');
    await w.see('Community Bot and its database were stopped.');
    expect(posts(manager)).toEqual([['community/stop', { database: true }]]);
    await w.see('It is stopped.');
    expect(w.buttons().map((b) => b.key)).not.toContain('x');
    await w.press('Start');
    await says(w, 'Community Bot');
  },
});

describe('m10-13 a stop', () => {
  it('without the tick leaves the database, and a second Stop asks for it and sends that the bot is stopped', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: { ...FINE, databaseUsers: null } })]);
    const w = await home([80, 24], manager);
    await w.press('Stop');
    await w.press('Stop it');
    await w.see('Community Bot was stopped. Its database keeps running.');
    await says(w, 'It is stopped. [ Start (S) ] [ Stop (X) ] Stopped, its backups go on');
    expect(posts(manager)).toEqual([['community/stop', undefined]]);
    noKeyTwice(w);
    await w.press('Stop');
    await asks(w, "Community Bot does not run, but its database does. Can't confirm whether other bots on this machine use this database too. Stop its database too? Nothing is backed up until the bot is started.");
    await w.press('Stop it');
    await w.see('The database of Community Bot was stopped.');
    await says(w, 'Stopped, nothing is backed up until you start it');
    expect(posts(manager)[1]).toEqual(['community/stop', { database: true, botStopped: true }]);
    expect(w.buttons().map((b) => b.label)).not.toContain('Stop');
  });

  it('stands beside Start for a bot whose start failed and whose database runs, and not for one whose database is unknown', async () => {
    const manager = world([madeUp('community', 'Community Bot', { status: 'stopped', list: { ...FINE, status: 'error', databaseUp: true } })]);
    const w = await home([80, 24], manager);
    await says(w, 'it is not running, and its last start or work failed.');
    expect(w.buttons().map((b) => b.key)).toEqual(expect.arrayContaining(['t', 's', 'x']));
    noKeyTwice(w);
    manager.bot('community').list.databaseUp = null;
    await w.program.session.refresh();
    await w.program.until(() => !w.buttons().some((b) => b.key === 'x'));
    expect(w.buttons().map((b) => b.key)).toContain('s');
  });

  it('has no tick for a bot without a database here, and takes a No and Enter for no', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: { ...FINE, fleetDb: null, fleetBackup: null, databaseUp: null } })]);
    const w = await home([80, 24], manager);
    expect(w.buttons().map((b) => b.key)).not.toContain('b');
    await send(w, 'b');
    await w.see('The manager makes no backups of Community Bot.');
    for (const no of ['\r', 'n', '\x1b']) {
      await w.press('Stop');
      await w.see('Stop Community Bot?');
      expect(w.text()).not.toContain('Also stop');
      await send(w, no);
      await w.gone('Stop Community Bot?');
    }
    expect(posts(manager)).toEqual([]);
  });

  it('that failed ends on a result with its log, and Try again asks again', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.failNext('POST /api/bots/community/stop', { error: 'its container app still runs.', atStep: 'stop' });
    const w = await home([80, 24], manager);
    await w.press('Stop');
    await w.press('Stop it');
    await says(w, 'Community Bot could not be stopped: its container app still runs.');
    noKeyTwice(w);
    await w.press('Try again');
    await w.see('Stop Community Bot?');
    await w.press('Stop it');
    await w.see('Community Bot was stopped.');
  });
});

describe('m10-13 a restart', () => {
  it('asks, waits for the word of the bot, and ends with a line that leaves the person where they were', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.onlineMs = null;
    const w = await home(BIG, manager);
    await w.key('3');
    await w.key('down');
    await w.see('Backup: 2026-12-27 09:00');
    await w.press('Restart');
    await asks(w, 'Community Bot is offline until it has started again.');
    await w.press('Restart it');
    await says(w, 'Waiting until Community Bot is online');
    expect(flat(w)).toContain(`Community Bot was restarted. ${WAITS}`);
    expect(flat(w)).toMatch(/Stopping \.+ done Starting \.+ done Waiting until it is online \.+ working/);
    expect(leftOf(w, 'Community Bot')).toBe('not online yet');
    // The answer of the route is no outcome yet.
    expect(w.text()).not.toMatch(/Restarted Community Bot|It is online\./);
    expect(w.buttons().map((b) => b.key)).toEqual(expect.arrayContaining(['e', 'x']));
    noKeyTwice(w);
    manager.online('community');
    await w.program.session.refresh();
    await w.see('Community Bot was restarted. It is online.');
    await w.see('Backup: 2026-12-27 09:00');
    expect(w.ui.focused).toBe('backups community');
    await pollUntil(() => seenOf(manager, 'community'));
  });

  it('whose bot does not come online ends on a result, and a restart is what tries it again', async () => {
    const manager = world([madeUp('community', 'Community Bot', { status: 'stopped', list: FINE })]);
    manager.onlineMs = null;
    const w = await home([80, 24], manager);
    await w.press('Start');
    await says(w, 'Waiting until Community Bot is online');
    manager.bot('community').list.report = { state: 'held', detail: 'the token is wrong', at: Date.now() };
    manager.online('community', 'bad', 'It is not online. It says: the token is wrong.');
    await w.program.session.refresh();
    await says(w, 'Community Bot was started. It is not online. It says: the token is wrong.');
    expect(flat(w)).toContain('Now: it runs but gave up.');
    await w.press('Try again');
    await w.see('Restart Community Bot?');
    await w.press('Restart it');
    await pollUntil(() => posts(manager).length === 2);
    expect(posts(manager)[1][0]).toBe('community/restart');
  });

  it('can be stopped while the manager waits for the word of the bot', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.onlineMs = null;
    const w = await home([80, 24], manager);
    await w.press('Restart');
    await w.press('Restart it');
    await says(w, 'Waiting until Community Bot is online');
    await w.press('Stop');
    await w.press('Stop it');
    await w.see('Community Bot was stopped.');
  });
});

describe('nm251 a click on how a work ended, right after news', () => {
  it('does not try again where Close stood before the sentence about now took a second row', async () => {
    const made = madeUp('community', 'Community Bot', { status: 'stopped', list: { ...FINE, adding: {}, databaseUp: true } });
    const manager = world([made]);
    const steps = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].map((id): WorkStep => ({ id, label: `Step ${id}`, state: 'failed' }));
    manager.outcome('community', 'add', 'bad', `Community Bot was added, but it could not be built: ${'npm failed again and again '.repeat(8)}`, { steps });
    const w = await home([80, 24], manager);
    await says(w, 'Now: stopped, its backups go on.');
    expect(w.text()).not.toContain('The last lines of its log');
    const { from, row } = places(w, /^Close$/).Close;
    const pass = stopClock(w);
    made.list.databaseUp = false;
    await w.program.session.refresh();
    await says(w, 'Now: stopped, nothing is backed up until you start it.');
    expect(ownerAt(w, from + 2, row)).toBe('Try again');
    const tries = () => posts(manager).filter(([to]) => to === 'community/add/again').length;
    await clickMoved(w, pass, from + 2, row, tries);
    await pollUntil(() => tries() === 1);
  });
});

describe('m10-13 an update of a stopped bot', () => {
  it('ends as a new version that is built, and does not say that the bot was updated', async () => {
    for (const size of SIZES) {
      const manager = world([madeUp('community', 'Community Bot', { status: 'stopped', updateAvailable: true, list: { ...FINE, behindBy: 3 } })]);
      const w = await home(size, manager);
      await send(w, 'u');
      await asks(w, 'Community Bot is stopped and stays stopped. Its next start uses the new version.');
      await w.press('Update');
      await says(w, 'The new version of Community Bot is built. Its next start uses it.');
      expect(flat(w)).toContain('What the manager said: Built 9f8e7d6. The bot is stopped, as it was before.');
      expect(w.text()).not.toContain('was updated');
      noKeyTwice(w);
      await endPrograms();
    }
  });
});

describe('m10-13 a start or a request that the manager refuses', () => {
  it('ends on a result that Close takes away, with nothing to mark as seen', async () => {
    const manager = world([madeUp('community', 'Community Bot', { status: 'stopped', list: FINE })]);
    manager.failNext('POST /api/bots/community/start', { error: 'The disk is full', status: 409 });
    const w = await home([80, 24], manager);
    await w.press('Start');
    await says(w, 'Could not start Community Bot: The disk is full');
    expect(flat(w)).toContain('Now: stopped, nothing is backed up until you start it.');
    expect(flat(w)).not.toContain('its log');
    noKeyTwice(w);
    await w.press('Close');
    await says(w, 'It is stopped.');
    expect(manager.requests.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('of a backup too, in the words of the manager', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.failNext('POST /api/bots/community/fleet-backups/now', { error: 'Backups wait. No backup was made', status: 200 });
    const w = await home([80, 24], manager);
    await w.press('Back up now');
    await says(w, 'Community Bot: Backups wait. No backup was made.');
    await w.press('Try again');
    await w.see('The backup of Community Bot is made.');
  });

  it('is not sent at all where the screen knows better', async () => {
    const [, app] = madeUp('community', '').containers;
    const manager = world([madeUp('community', 'Community Bot', { list: FINE, containers: [app] }), madeUp('test', 'Test Bot', { status: 'stopped', list: FINE }), madeUp('image', 'Image Bot', { list: { ...FINE, sourceType: 'docker-image', fleetBackup: null, fleetDb: null, dataPlace: 'json' } })]);
    const w = await home(BIG, manager);
    const answers = async (pairs: Array<[key: string, text: string]>) => { for (const [key, text] of pairs) { await send(w, key); await w.see(text); } };
    await answers([['s', 'Community Bot is running already.'], ['t', 'Nothing has failed that can be tried again here.'], ['l', 'There is no other log of Community Bot.']]);
    await send(w, '1');
    await w.key('down');
    await answers([['x', 'Test Bot is stopped already.'], ['e', 'Test Bot is not running. Start it with S.'], ['b', 'No backup can be made while its database is stopped. Start the bot first (S).']]);
    await w.key('down');
    await answers([['u', 'Image Bot runs from a finished image, so it has no code to update from.'], ['b', 'Image Bot keeps its data in files and makes its own backups.']]);
    expect(posts(manager)).toEqual([]);
  });

  it('a backup of a running bot whose database is down says so, and not to start the bot', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: { ...FINE, databaseUp: false } })]);
    const w = await home(BIG, manager);
    await send(w, 'b');
    await w.see('No backup can be made: its database does not run.');
    expect(posts(manager)).toEqual([]);
  });
});

describe('m10-13 an answer that is lost', () => {
  it('is no failure while the work goes on: the end of the work is what is told', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.stepMs = null;
    manager.failNext('POST /api/bots/community/restart', 'lost');
    const w = await home([80, 24], manager);
    await w.press('Restart');
    await w.press('Restart it');
    await says(w, 'Its log:');
    expect(w.text()).not.toContain("can't confirm");
    await finish(manager, 'community');
    await w.see('Community Bot was restarted. It is online.');
  });

  it('of a backup says nothing while the list has the backup running', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.stepMs = null;
    manager.failNext('POST /api/bots/community/fleet-backups/now', 'lost');
    const w = await home([80, 24], manager);
    await w.press('Back up now');
    await w.program.until(() => /Making the backup \.+ working/.test(flat(w)));
    await tick(300);
    await w.program.session.refresh();
    await w.settle();
    expect(flat(w)).toContain('Backing up Community Bot');
    expect(w.text()).not.toMatch(/can't confirm/i);
    manager.release('community');
    await w.program.session.refresh();
    await w.see('The backup of Community Bot is made.');
  });

  it("ends as can't confirm when the list shows nothing of it, until an outcome comes", async () => {
    for (const [press, yes, call, text] of [
      ['Restart', 'Restart it', 'restart', "Can't confirm whether Community Bot restarted: the manager did not answer (connect ENOENT)."],
      ['Stop', 'Stop it', 'stop', "Can't confirm whether Community Bot stopped: the manager did not answer (connect ENOENT)."],
      ['Back up now', null, 'fleet-backups/now', "Can't confirm whether a backup of Community Bot was made: the manager did not answer (connect ENOENT)."],
    ] as const) {
      const manager = world([madeUp('community', 'Community Bot', { list: FINE }), madeUp('other', 'Other Bot', { list: FINE })]);
      manager.failNext(`POST /api/bots/community/${call}`, 'no answer');
      const w = await home([80, 24], manager);
      await w.press(press);
      if (yes) await w.press(yes);
      await says(w, text);
      expect(w.ui.focused).toBe('Try again');
      expect(leftOf(w, 'Community Bot')).toBe("can't confirm");
      await send(w, '1');
      await w.key('down');
      expect(leftOf(w, 'Community Bot')).toBe("can't confirm, open it");
      manager.outcome('community', call === 'fleet-backups/now' ? 'backup' : call, 'good', 'Community Bot came through.');
      await w.program.session.refresh();
      await w.program.until(() => leftOf(w, 'Community Bot') === 'done, click to see');
      await w.key('up');
      await w.see('Community Bot came through.');
      await endPrograms();
    }
  });
});

describe('m10-13 a list that cannot be read when the work has ended', () => {
  const TOOK = "The manager took the request. How it ended can't be confirmed while the list of your bots can't be read: the registry is damaged.";

  it('leaves the end open until it reads again: no answer of a route is told as the outcome', async () => {
    for (const size of SIZES) {
      const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
      manager.stepMs = null;
      manager.onlineMs = null;
      const w = await home(size, manager);
      await w.press('Restart');
      await w.press('Restart it');
      await says(w, 'Restarting Community Bot');
      manager.listFails = 'the registry is damaged';
      await finish(manager, 'community');
      await says(w, TOOK);
      await tick(300);
      await w.settle();
      expect(w.text()).not.toContain('Restarted');
      expect(w.text()).not.toContain('was restarted');
      noKeyTwice(w);
      await send(w, 's');
      await w.see('How the last request for Community Bot ended is not known yet.');
      await w.press('Quit');
      await asks(w, "Can't confirm whether the manager still works on Community Bot.");
      await w.press('Stay here');
      manager.listFails = null;
      await w.program.session.refresh();
      await says(w, 'Waiting until Community Bot is online');
      expect(w.text()).not.toContain('Restarted');
      manager.online('community');
      await w.program.session.refresh();
      await w.see('Community Bot was restarted. It is online.');
      await pollUntil(() => seenOf(manager, 'community'));
      await endPrograms();
    }
  });

  it("ends as can't confirm when the list that reads again holds no outcome", async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.stepMs = null;
    const w = await home([80, 24], manager);
    await w.press('Stop');
    await w.press('Stop it');
    await says(w, 'Stopping Community Bot');
    manager.listFails = 'the registry is damaged';
    manager.release('community');
    await says(w, TOOK);
    manager.bot('community').list.lastWork = null;
    manager.listFails = null;
    await w.program.session.refresh();
    await says(w, "Can't confirm how the stop of Community Bot ended: the manager took the request and holds no outcome of it.");
    expect(w.text()).not.toMatch(/Stopped Community Bot|was stopped/);
  });
});

describe('m10-13 two bots at once', () => {
  it('each has its own work and its own end, and the end of the other one is told with a line', async () => {
    const manager = world();
    manager.stepMs = null;
    manager.failNext('POST /api/bots/music/update', { error: 'the build broke off.', atStep: 'build' });
    const w = await startWalker('keys', BIG, manager);
    await w.see('an update waits: 3 changes.');
    await w.press('Update');
    await w.press('Update and restart');
    await says(w, 'Updating Music Bot');
    await send(w, 'x');
    await w.see('Music Bot is busy. Choose another bot on the left, or wait here.');
    while (w.program.session.one!.chosen !== 'community') await w.key('up');
    await says(w, 'Needs doing: its dev site is off.');
    expect(leftOf(w, 'Music Bot')).toBe('updating now');
    await w.press('Restart');
    await w.press('Restart it');
    await says(w, 'Restarting Community Bot');
    expect(flat(w)).not.toContain('Music Bot');

    await finish(manager, 'music');
    await w.program.session.refresh();
    await w.see('Music Bot: failed. Choose it on the left to see.');
    expect(leftOf(w, 'Music Bot')).toBe('failed, click to see');
    expect(flat(w)).toContain('Restarting Community Bot');
    await finish(manager, 'community');
    await w.see('Community Bot was restarted. It is online.');
    expect(seenOf(manager, 'music')).toBe(false);

    await new Walker(w.program, 'clicks').click('Music Bot');
    await says(w, 'The update of Music Bot failed.');
    // The bots keep the focus, so the arrows go on through them.
    expect(w.ui.focused).toBe('bots');
    expect(w.text()).toContain('Close (Esc)');
  });

  it('says no news of what ended before the program started', async () => {
    const manager = world([madeUp('a', 'First Bot', { list: FINE }), madeUp('b', 'Second Bot', { list: FINE })]);
    manager.outcome('b', 'start', 'good', 'Second Bot was started. It is online.');
    const w = await startWalker('keys', BIG, manager);
    await w.program.until(() => leftOf(w, 'Second Bot') === 'done, click to see');
    await w.see('Nothing needs doing.');
    expect(w.text()).not.toContain('Choose it on the left');
  });

  it('a good end of the other one stands on the left until that bot is opened, and passing a bot opens nothing', async () => {
    // A bot counts as opened after 300 ms; more of them, so that a slow computer still only passes it.
    const real = globalThis.setTimeout as (...given: unknown[]) => NodeJS.Timeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...given: unknown[]) => real(run, ms === 300 ? 2500 : ms, ...given)) as typeof setTimeout);
    const manager = world([madeUp('a', 'First Bot', { list: FINE }), madeUp('b', 'Second Bot', { list: FINE }), madeUp('c', 'Third Bot', { list: FINE })]);
    const w = await home(BIG, manager);
    manager.outcome('b', 'backup', 'good', 'The backup of Second Bot is made: x.dump');
    await w.program.session.refresh();
    await w.see('Second Bot: done. Choose it on the left to see.');
    expect(leftOf(w, 'Second Bot')).toBe('done, click to see');
    await send(w, '\x1b[B');
    await w.program.session.refresh();
    await tick(100);
    await send(w, '\x1b[B');
    await tick(300);
    await w.settle();
    expect(seenOf(manager, 'b')).toBe(false);
    await send(w, '\x1b[A');
    await w.see('The backup of Second Bot is made.');
    await pollUntil(() => seenOf(manager, 'b'));
    await w.program.until(() => leftOf(w, 'Second Bot') === 'running');
  });
});

describe('m10-13 leaving and coming back', () => {
  it('Quit asks while the manager works, and the next start shows how it ended, on the bot that failed', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world();
      manager.stepMs = null;
      manager.failNext('POST /api/bots/community/restart', { error: 'the port is taken.', atStep: 'start' });
      let w = await home(size, manager, how);
      await w.press('Restart');
      await w.press('Restart it');
      await says(w, 'Restarting Community Bot');
      await w.press('Quit');
      await asks(w, 'The manager still works on Community Bot. It finishes that by itself.');
      noKeyTwice(w);
      await w.press('Stay here');
      await says(w, 'Restarting Community Bot');
      await w.press('Quit');
      await w.press('Leave');
      await w.program.until('+ Bot Manager - ');
      await w.program.quit();
      await finish(manager, 'community');

      w = await startWalker(how, size, manager);
      await says(w, 'Community Bot could not be restarted: the port is taken.');
      expect(flat(w)).toMatch(/Stopping \.+ done Starting \.+ failed/);
      await says(w, 'restart: start');
      expect(leftOf(w, 'Community Bot')).toBe('failed');
      // Nothing works any more, so Quit does not ask.
      await w.press('Quit');
      await w.program.until('+ Bot Manager - ');
      expect(seenOf(manager, 'community')).toBe(false);
      await endPrograms();
    }
  });

  it('shows a good end with a warning whole, as a result, where one line cannot hold it', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    const text = 'Community Bot was stopped. Its database is not running, so nothing is backed up until the bot is started.';
    manager.outcome('community', 'stop', 'good', text);
    const w = await home([80, 24], manager);
    await says(w, text);
    noKeyTwice(w);
    expect(seenOf(manager, 'community')).toBe(false);
    await w.press('Done');
    await pollUntil(() => seenOf(manager, 'community'));
  });

  it('shows a good end that nobody saw as a line, once', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.outcome('community', 'start', 'good', 'Community Bot was started. It is online.');
    let w = await startWalker('keys', [80, 24], manager);
    await w.see('Community Bot was started. It is online.');
    await pollUntil(() => seenOf(manager, 'community'));
    await endPrograms();
    w = await startWalker('keys', [80, 24], manager);
    await w.see('Nothing needs doing.');
    expect(w.text()).not.toContain('was started.');
  });

  it('picks up what the manager does, with its steps, and a backup that runs', async () => {
    const manager = world();
    manager.stepMs = null;
    await manager.client.request('POST', '/api/bots/music/update');
    manager.advance('music');
    void manager.client.request('POST', '/api/bots/community/fleet-backups/now');
    await tick();
    const w = await startWalker('keys', [80, 24], manager);
    while (w.program.session.one!.chosen !== 'music') await send(w, '\x1b[B');
    await says(w, 'Updating Music Bot');
    await w.program.until(() => /Getting the code \.+ working/.test(flat(w)));
    expect(leftOf(w, 'Community Bot')).toBe('backing up now');
    while (w.program.session.one!.chosen === 'music') await send(w, '\x1b[A');
    await send(w, '\x1b[A');
    await says(w, 'Backing up Community Bot');
    await finish(manager, 'music');
    await w.program.session.refresh();
    await w.see('Music Bot: done. Choose it on the left to see.');
    manager.release('community');
    await w.program.session.refresh();
    await w.see('The backup of Community Bot is made.');
  });

  it('says nothing of a good update that the manager made by itself, and all of one that failed', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.outcome('community', 'update', 'good', 'Updated.', { by: 'schedule' });
    const w = await home([80, 24], manager);
    await w.see('Nothing needs doing.');
    manager.outcome('community', 'update', 'bad', 'The update failed.', { by: 'schedule' });
    await w.program.session.refresh();
    await says(w, 'The update of Community Bot failed.');
  });

  it('tells how a backup ended whose bot was removed: a good one with a line, a failed one until it is closed', async () => {
    const gone = (id: string, outcome: string, text: string) => ({ botId: id, name: `Old ${id}`, work: work({ id: `w${id}`, kind: 'backup', outcome, text }) }) as OneManager['goneWork'][number];
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.goneWork = [gone('one', 'good', 'The backup of Old one is made: x.dump')];
    const w = await home([80, 24], manager);
    await w.see('The backup of Old one is made.');
    await pollUntil(() => manager.goneWork.length === 0);
    manager.goneWork = [gone('two', 'bad', 'The backup of Old two failed: no room')];
    await w.program.session.refresh();
    await w.see('The backup of Old two failed: no room');
    await tick(200);
    expect(manager.goneWork).toHaveLength(1);
    await w.key('esc');
    await w.gone('no room');
    await pollUntil(() => manager.goneWork.length === 0);
  });
});

describe('m10-13 several good ends in one list', () => {
  it('are told one after the other, and each is marked as seen only when its line is shown', async () => {
    const gone = (id: string) => ({ botId: id, name: `Old ${id}`, work: work({ id: `w${id}`, kind: 'backup', outcome: 'good', text: `The backup of Old ${id} is made: x.dump` }) }) as OneManager['goneWork'][number];
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.outcome('community', 'start', 'good', 'Community Bot was started. It is online.');
    manager.goneWork = [gone('one'), gone('two')];
    const w = await startWalker('keys', [80, 24], manager);
    await w.see('Community Bot was started. It is online.');
    await pollUntil(() => seenOf(manager, 'community'));
    await w.program.session.refresh();
    await w.settle();
    expect(w.text()).toContain('Community Bot was started. It is online.');
    expect(manager.goneWork.map((g) => g.botId)).toEqual(['one', 'two']);
    await w.see('The backup of Old one is made.');
    await pollUntil(() => manager.goneWork.length === 1);
    await w.see('The backup of Old two is made.');
    await pollUntil(() => manager.goneWork.length === 0);
  });

  it('news of another bot and the line of the chosen one are both told', async () => {
    const manager = world([madeUp('a', 'First Bot', { list: FINE }), madeUp('b', 'Second Bot', { list: FINE })]);
    const w = await home(BIG, manager);
    manager.outcome('a', 'backup', 'good', 'The backup of First Bot is made: x.dump');
    manager.outcome('b', 'backup', 'good', 'The backup of Second Bot is made: x.dump');
    await w.program.session.refresh();
    await w.see('Second Bot: done. Choose it on the left to see.');
    expect(seenOf(manager, 'a')).toBe(false);
    await w.see('The backup of First Bot is made.');
    await pollUntil(() => seenOf(manager, 'a'));
  });
});

describe('m10-13 a good end whose line still waits', () => {
  it('is told later when the person asks for something else meanwhile and the manager refuses it', async () => {
    const manager = world([madeUp('a', 'First Bot', { list: FINE }), madeUp('b', 'Second Bot', { list: FINE })]);
    const w = await home(BIG, manager);
    manager.outcome('a', 'start', 'good', 'First Bot was started. It is online.');
    manager.outcome('b', 'backup', 'good', 'The backup of Second Bot is made: x.dump');
    manager.failNext('POST /api/bots/a/fleet-backups/now', { error: 'Backups wait. No backup was made', status: 200 });
    await w.program.session.refresh();
    await w.see('Second Bot: done. Choose it on the left to see.');
    await w.press('Back up now');
    await says(w, 'First Bot: Backups wait. No backup was made.');
    expect(w.text()).not.toContain('was started.');
    expect(seenOf(manager, 'a')).toBe(false);
    await w.press('Close');
    await w.see('First Bot was started. It is online.');
    await pollUntil(() => seenOf(manager, 'a'));
  });

  it('is not told while the drawing is held for selecting text, and is told when that ends', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    const w = await home([80, 24], manager);
    await w.key('f4');
    await w.see('The mouse is paused');
    manager.outcome('community', 'start', 'good', 'Community Bot was started. It is online.');
    manager.goneWork = [{ botId: 'one', name: 'Old one', work: work({ id: 'w1', kind: 'backup', outcome: 'good', text: 'The backup of Old one is made: x.dump' }) } as OneManager['goneWork'][number]];
    await w.program.session.refresh();
    await tick(300);
    expect(seenOf(manager, 'community')).toBe(false);
    // Without another list, only the end of the pause can bring the line.
    const reads = vi.spyOn(w.program.session, 'refresh').mockResolvedValue();
    await w.key('down');
    await w.see('Community Bot was started. It is online.');
    await pollUntil(() => seenOf(manager, 'community'));
    expect(manager.goneWork).toHaveLength(1);
    reads.mockRestore();
    await w.see('The backup of Old one is made.');
    await pollUntil(() => manager.goneWork.length === 0);
  });
});

describe('m10-13 an outcome is seen only in a frame that the window shows', () => {
  const STARTED = 'Community Bot was started. It is online.';
  const marks = (manager: OneManager) => manager.requests.filter((r) => r.method === 'PUT' && r.path.endsWith('/last-work/seen')).length;
  const gone = (id: string, text: string) => ({ botId: id, name: `Old ${id}`, work: work({ id: `w${id}`, kind: 'backup', outcome: 'good', text }) }) as OneManager['goneWork'][number];
  const resize = async (w: Walker, [columns, rows]: Size) => {
    const { terminal } = w.program;
    terminal.answers = false;
    Object.assign(terminal, { columns, rows });
    terminal.emit('resize');
    await w.program.until(() => w.ui.columns === columns && w.ui.rows === rows);
    await w.settle();
  };

  it('a window under 80 by 24 marks nothing, and once it is large enough each line is drawn and marked in its turn', async () => {
    for (const small of [[79, 24], [80, 23]] as Size[]) {
      const manager = world([madeUp('community', 'Community Bot', { list: FINE }), madeUp('music', 'Music Bot', { list: FINE })]);
      const w = await home([120, 50], manager);
      await resize(w, small);
      await w.see('This window is');
      manager.outcome('music', 'backup', 'good', 'The backup of Music Bot is made: x.dump');
      manager.outcome('community', 'start', 'good', STARTED);
      manager.goneWork = [gone('one', 'The backup of Old one is made: x.dump')];
      await w.program.session.refresh();
      // A line that never showed is told again when another one took its place.
      w.ui.notice('Something else.');
      // Longer than a line stands, so that each of them had its turn.
      await tick(4300);
      await w.program.session.refresh();
      await tick(100);
      expect(w.text()).not.toMatch(/was started|Choose it/);
      expect(marks(manager)).toBe(0);
      await resize(w, [80, 24]);
      await w.see('Music Bot: done. Choose it on the left to see.');
      expect(marks(manager)).toBe(0);
      await w.see(STARTED);
      await pollUntil(() => seenOf(manager, 'community'));
      expect(manager.goneWork).toHaveLength(1);
      await w.see('The backup of Old one is made.');
      await pollUntil(() => manager.goneWork.length === 0);
      expect(seenOf(manager, 'music')).toBe(false);
      expect(marks(manager)).toBe(2);
      await endPrograms();
    }
  });

  it('a good end that comes in a window under 80 by 24 is not marked there', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    const w = await home([120, 50], manager);
    await resize(w, [79, 24]);
    manager.outcome('community', 'start', 'good', STARTED);
    await w.program.session.refresh();
    await tick(300);
    expect(marks(manager)).toBe(0);
    await resize(w, [80, 24]);
    await w.see(STARTED);
    await pollUntil(() => seenOf(manager, 'community'));
    expect(marks(manager)).toBe(1);
  });

  it('a result that came in a small window waits there, and is marked once when it was opened and closed', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    const w = await home([120, 50], manager);
    await resize(w, [79, 24]);
    manager.outcome('community', 'backup', 'bad', 'The backup of Community Bot failed: no room');
    await w.program.session.refresh();
    await send(w, '\x1b');
    expect(marks(manager)).toBe(0);
    await resize(w, [80, 24]);
    await says(w, 'The backup of Community Bot failed: no room');
    await w.program.session.refresh();
    await w.settle();
    expect(marks(manager)).toBe(0);
    await w.press('Close');
    await says(w, 'Needs doing: its last backup failed.');
    await pollUntil(() => seenOf(manager, 'community'));
    await w.program.session.refresh();
    await w.settle();
    expect(marks(manager)).toBe(1);
  });

  it('a result that came under a question is not marked by the answer, and is told after it', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    const w = await home(BIG, manager);
    await w.press('Restart');
    await w.see('Restart Community Bot?');
    manager.outcome('community', 'backup', 'bad', 'The backup of Community Bot failed: no room');
    manager.failNext('POST /api/bots/community/restart', { error: 'The disk is full', status: 409 });
    await w.program.session.refresh();
    await w.program.until(() => w.text().includes('failed'));
    await w.settle();
    await w.press('Restart it');
    await says(w, 'The disk is full');
    expect(marks(manager)).toBe(0);
    await w.press('Close');
    await says(w, 'The backup of Community Bot failed: no room');
    expect(marks(manager)).toBe(0);
    await w.press('Close');
    await pollUntil(() => seenOf(manager, 'community'));
  });

  it('a line that a box over the screen cuts is marked once the box is closed and the line stands there whole', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    const w = await home([80, 24], manager);
    await w.press('Help');
    await w.see('Your bots are on the left.');
    const text = 'Community Bot was started from the version of yesterday. It is online.';
    manager.outcome('community', 'start', 'good', text);
    await w.program.session.refresh();
    await w.see('Community Bot was started from the version');
    await tick(200);
    expect(w.text()).not.toContain(text);
    expect(marks(manager)).toBe(0);
    await w.press('Close');
    await w.see(text);
    await pollUntil(() => seenOf(manager, 'community'));
  });

  it('a good end of a removed bot that is too long for a line stands in a box until it is closed', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    const w = await home([80, 24], manager);
    manager.goneWork = [gone('one', 'The backup of Old one is made: x.dump. The disk is nearly full, so the next one may find no room.'), gone('two', 'The backup of Old two is made: x.dump')];
    manager.goneWork[0].work.text = manager.goneWork[0].work.text.replace(': x.dump', '');
    await w.program.session.refresh();
    await asks(w, 'so the next one may find no room.');
    await pollUntil(() => manager.goneWork.length === 1);
    expect(manager.goneWork[0].botId).toBe('one');
    await w.key('esc');
    await pollUntil(() => manager.goneWork.length === 0);
  });
});

describe('m10-13 how the last work ended, after it was closed', () => {
  const failing = () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.outcome('community', 'backup', 'bad', 'The backup of Community Bot failed: no room', {}, ['made to fail', 'no room']);
    return manager;
  };

  it('stands in the needs with Try again, its log and Hide this', async () => {
    for (const size of SIZES) {
      const manager = failing();
      manager.write('community', 'a line of the bot');
      const w = await home(size, manager);
      await says(w, 'The backup of Community Bot failed: no room');
      expect(w.ui.focused).toBe('Try again');
      await send(w, 'c');
      await w.see('Close this first (Esc).');
      await w.key('esc');
      await says(w, 'Needs doing: its last backup failed.');
      noKeyTwice(w);
      await w.press('Its log');
      await w.see('the last work: its backup');
      await w.see('made to fail');
      noKeyTwice(w);
      await send(w, 'l');
      await w.see('a line of community-db-1');
      expect(w.text()).toContain('what its part');
      expect(w.text()).not.toContain('made to fail');
      await send(w, 'l');
      await w.see('a line of the bot');
      await w.press('Its log');
      await w.see('made to fail');
      await w.press('Hide this');
      await w.gone('Needs doing');
      await says(w, "Can't confirm that nothing needs doing: its last backup failed.");
      await endPrograms();
    }
  });

  it('its log leads on to that of the failure before it and back to the bot', async () => {
    const manager = failing();
    manager.write('community', 'a line of the bot');
    manager.outcome('community', 'stop', 'unsure', "The stop of Community Bot was cut off: can't confirm how it ended.", { seen: true }, ['the stop was cut']);
    const w = await home([80, 24], manager);
    for (const line of ['the stop was cut', 'made to fail', 'a line of community-db-1', 'a line of the bot', 'the stop was cut']) {
      await send(w, 'l');
      await w.see(line);
    }
  });

  it('is said to come again when the manager could not note that it was seen', async () => {
    const manager = failing();
    const w = await home(BIG, manager);
    manager.failNext('PUT /api/bots/community/last-work/seen', { error: 'The mark could not be saved: no room' });
    await w.press('Close');
    await w.see('The next start can show this again. The mark could not be saved: no room.');
    await says(w, 'Needs doing: its last backup failed.');
    expect(seenOf(manager, 'community')).toBe(false);
  });

  it("L goes from the bot's log to the last work, to the last failure after a later start, and back", async () => {
    const manager = world([madeUp('community', 'Community Bot', { status: 'stopped', list: FINE })]);
    manager.write('community', 'a line of the bot');
    manager.outcome('community', 'build', 'bad', 'Community Bot could not be built: x', { seen: true }, ['the build broke off here']);
    const w = await home(BIG, manager);
    await w.press('Start');
    await w.see('Community Bot was started. It is online.');
    await w.key('4');
    await w.see('a line of the bot');
    await w.press('Another log');
    await says(w, 'the last work: its start');
    await w.see('start: start');
    expect(flat(w)).toContain('it ended well');
    await w.press('Another log');
    await says(w, 'the last failure: its build');
    await w.see('the build broke off here');
    expect(w.text()).not.toContain('start: start');
    await w.press('Another log');
    await w.see('a line of community-db-1');
    await w.press('Another log');
    await w.see('a line of the bot');
    expect(w.text()).not.toContain('the build broke off here');
  });

  it('says why its lines cannot be shown', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: FINE })]);
    manager.outcome('community', 'stop', 'unsure', "The stop of Community Bot was cut off: can't confirm how it ended.", { log: false });
    let w = await home([80, 24], manager);
    await says(w, 'The lines of this work were not kept.');
    await endPrograms();
    manager.outcome('community', 'stop', 'bad', 'Community Bot could not be stopped: x');
    manager.failNext('GET /api/bots/community/work-log?which=last', { error: 'the file is damaged' });
    w = await home([80, 24], manager);
    await says(w, "Can't read its log: the file is damaged");
  });

  it('is shown before a backup that runs beside it', async () => {
    const manager = failing();
    manager.outcome('community', 'start', 'bad', 'Community Bot could not be started: x');
    manager.bot('community').list.backupRunning = { id: 'b', startedAt: 'x' };
    const w = await home([80, 24], manager);
    await says(w, 'Community Bot could not be started: x');
    await w.key('esc');
    await says(w, 'Backing up Community Bot');
  });
});

const MOVED_AT = '2026-12-12T09:16:00.000Z';
const LEFT = (n: number) => ` The copy left out ${n} item(s) it could not place; they stay in the old store, and the bot's migration status lists them.`;
const move = (over: Record<string, unknown> = {}) => ({ to: 'postgres', outcome: 'done', jobId: 'mgr-a', text: 'Moved to Postgres.', at: MOVED_AT, ...over });
/** The end of a move whose order Running was not confirmed on that day. */
const UNSURE_THEN = `The data moved to db:5432/smdb (migration mgr-a), and the bot's Data Backend is now Postgres. The JSON files stay in the bot's data folder.${LEFT(3)} Running is not confirmed: its database login is restored, but the bot did not confirm it left maintenance (no answer within 30 seconds), so it may still answer with the maintenance message. The manager sends the order again every 30 seconds while the bot runs.`;
const RUNNING = { state: 'running', settled: true, hook: 'confirmed', login: 'open', savedByBot: 'running' };
const moveSeen = (manager: OneManager) => (manager.bot('community').list.migrateLast as { seen?: boolean }).seen === true;

describe('nm225 the words of the end of a move of the data', () => {
  const times = timesIn('UTC');
  const told = (over: Record<string, unknown> = {}, list: Record<string, unknown> = {}) => untoldMove(bot({ migrateLast: move(over), ...list }), times);

  it('name the bot, the direction, the time and what was left out, and quote nothing of the stored text', () => {
    const DONE = 'The data of A was moved to a database on 2026-12-12 09:16.';
    expect(told()).toEqual({ id: MOVED_AT, kind: 'migrate', outcome: 'good', steps: [], text: `${DONE} More (9) has the whole text.` });
    expect(told({ text: LEFT(1) })?.text).toBe(`${DONE} 1 item could not be placed there and stays where it was. More (9) has the whole text.`);
    expect(told({ text: LEFT(3) })?.text).toBe(`${DONE} 3 items could not be placed there and stay where they were. More (9) has the whole text.`);
    expect(told({ to: 'file' })?.text).toBe('The data of A was moved to files on 2026-12-12 09:16. More (9) has the whole text.');
    expect(told({ outcome: 'failed' })).toMatchObject({ outcome: 'bad', text: 'The move of the data of A to a database failed on 2026-12-12 09:16. More (9) has the reason.' });
    expect(told({ outcome: 'failed', to: 'file' })?.text).toBe('The move of the data of A to files failed on 2026-12-12 09:16. More (9) has the reason.');
    expect(untoldMove(bot({ migrateLast: move() }), timesIn('America/Sao_Paulo'))?.text).toContain('on 2026-12-12 06:16.');
  });

  it('there are none for one that was seen, for one without a time and while a move is open', () => {
    for (const none of [told({ seen: true }), told({ at: undefined }), told({}, { migrate: { phase: 'following' } }), untoldMove(bot(), times), untoldMove(bot({ migrateLast: null }), times)]) expect(none).toBeNull();
  });

  it('the program opens on a bot whose failed move nobody saw', () => {
    const urgent = { ...bot({ ...FINE, migrate: { phase: 'waiting' } }), id: 'urgent' };
    const failed = (over: Record<string, unknown>) => ({ ...bot({ ...FINE, migrateLast: move({ outcome: 'failed', ...over }) }), id: 'failed' });
    expect(neediest([urgent, failed({})], Date.now(), times)?.id).toBe('failed');
    for (const over of [{ seen: true }, { outcome: 'done' }]) expect(neediest([urgent, failed(over)], Date.now(), times)?.id).toBe('urgent');
  });
});

walkCases({
  goal: 'see once how a move of the data ended',
  start: 'The data of Community Bot was moved',
  end: 'Nothing needs doing.',
  manager: () => world([madeUp('community', 'Community Bot', { list: { ...FINE, maintenance: RUNNING, migrateLast: move({ text: UNSURE_THEN }) } })]),
  steps: async (w, manager) => {
    await says(w, 'The data of Community Bot was moved to a database on 2026-12-12 09:16. 3 items could not be placed there and stay where they were. More (9) has the whole text.');
    expect(flat(w)).toContain('Now: running and online.');
    expect(flat(w)).not.toMatch(/Running is not confirmed|30 seconds|Data Backend/);
    expect(leftOf(w, 'Community Bot')).toBe('done');
    noKeyTwice(w);
    expect(moveSeen(manager)).toBe(false);
    await w.press('Done');
    await pollUntil(() => moveSeen(manager));
    await w.see('Nothing needs doing.');
    expect(w.text()).not.toContain('last migration');
  },
});

describe('nm225 the end of a move of the data', () => {
  const failedMove = (list: Record<string, unknown> = {}) => world([madeUp('community', 'Community Bot', {
    list: { ...FINE, maintenance: { ...RUNNING, state: 'maintenance' }, migrateLast: move({ outcome: 'failed', text: 'The migration did not start: no room. Nothing was copied, and the bot stays in Maintenance; press Migrate again.' }), ...list },
  })]);

  it('is not told again at a second start of the program', async () => {
    const manager = world([madeUp('community', 'Community Bot', { list: { ...FINE, migrateLast: move({ text: UNSURE_THEN }) } })]);
    let w = await home([80, 24], manager);
    await says(w, 'was moved to a database');
    await w.press('Done');
    await pollUntil(() => moveSeen(manager));
    await endPrograms();
    w = await home([80, 24], manager);
    await w.see('Nothing needs doing.');
    expect(flat(w)).not.toContain('was moved');
  });

  it('names no key of the present program for one that failed and shows no log and no Try again, and what the bot needs now stands after Close', async () => {
    for (const size of SIZES) {
      const manager = failedMove();
      manager.outcome('community', 'start', 'good', 'Community Bot was started. It is online.', { seen: true }, ['a line of the start']);
      const w = await home(size, manager);
      await says(w, 'The move of the data of Community Bot to a database failed on 2026-12-12 09:16. More (9) has the reason.');
      await tick(200);
      await w.settle();
      expect(flat(w)).toContain('Now: in maintenance.');
      expect(flat(w)).not.toMatch(/Migrate|no room|its log|a line of the start/);
      expect(w.buttons().map((b) => b.label)).not.toContain('Try again');
      noKeyTwice(w);
      await w.press('Close');
      await says(w, 'Needs doing: it is in maintenance.');
      await pollUntil(() => moveSeen(manager));
      await endPrograms();
    }
  });

  it('comes after that of the last work, and each is marked by its own Close', async () => {
    const manager = failedMove({ maintenance: RUNNING });
    manager.outcome('community', 'backup', 'bad', 'The backup of Community Bot failed: no room');
    const w = await home([80, 24], manager);
    await says(w, 'The backup of Community Bot failed: no room');
    expect(flat(w)).not.toContain('The move of the data');
    await w.press('Close');
    await says(w, 'The move of the data of Community Bot to a database failed');
    await pollUntil(() => seenOf(manager, 'community'));
    expect(moveSeen(manager)).toBe(false);
    await w.press('Close');
    await pollUntil(() => moveSeen(manager));
    await says(w, 'Needs doing: its last backup failed.');
  });
});
