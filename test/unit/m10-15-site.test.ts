import { afterEach, describe, expect, it, vi } from 'vitest';
import { SITE_TIMES } from '../../src/cli/tui/one/site';
import { BIG, clickMoved, clickNow, enter, flat, holdChecks, home, neverShown, noKeyTwice, openRow, ownerAt, places, pressSave, saves, says, SECRET, send, SMALL, stopClock } from './one-forms';
import { MOVED_TEXT } from '../../src/cli/tui/ui';
import { madeUp, type MadeUpBot, OneManager } from './one-manager';
import { endPrograms, tick } from './one-terminal';
import { type How, SIZES, walkCases, type Walker } from './one-walk';
import { CHILD_TEST_MS, pollUntil } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });

const times = { ...SITE_TIMES };
afterEach(async () => {
  await endPrograms();
  Object.assign(SITE_TIMES, times);
  vi.restoreAllMocks();
});

const URL = 'https://community.dev.example.com';
const BACK = `${URL}/auth/discord/callback`;
const LOGIN = `The address ${URL} answers and asks for the server's login. What Community Bot shows behind the login was not tried.`;
const UNSURE = "Can't confirm that the dev site of Community Bot opens: the server has no valid certificate for its address yet.";
const CLAIMS_ON = /dev site (of Community Bot )?is on/i;
const TRY = '/api/bots/community/dev-site/try';

const world = (bots: MadeUpBot[] = [madeUp('community', 'Community Bot')]) => new OneManager({ bots, options: { borders: 'ascii' } });
/** A bot whose dev site stands. */
const withSite = (over: Partial<MadeUpBot> = {}) => {
  const bot = madeUp('community', 'Community Bot', { ...over, list: { ...over.list, devSite: { place: 'served', url: URL, next: URL, returnAddress: BACK, missing: [] } } });
  Object.assign(bot.vars[4], { isSet: true });
  return bot;
};
/** Both addresses stand whole and alone on their rows, from the first column on. */
const addressesAlone = (w: Walker) => {
  const lines = w.program.terminal.lines();
  expect(lines, w.text()).toContain(URL);
  expect(lines, w.text()).toContain(BACK);
};
const choices = (manager: OneManager) => manager.requests.filter((r) => r.path.endsWith('/dev-site-choice')).map((r) => r.body);

walkCases({
  goal: 'T2, turn on the dev site with the client secret and get both addresses',
  start: 'its dev site is off.',
  end: 'Nothing needs doing.',
  manager: () => { const m = world(); m.stepMs = 40; return m; },
  steps: async (w, manager) => {
    await w.see('Discord client secret');
    await w.press('Turn on the dev site');
    await says(w, "In the Discord developer portal, open the bot's application, then OAuth2. Copy the value of Client Secret.");
    expect(w.ui.typing).toBe(true);
    noKeyTwice(w);
    await w.paste(SECRET);
    await says(w, 'Saving builds Community Bot again and then restarts it.');
    noKeyTwice(w);
    await pressSave(w, 'Save and restart');
    await says(w, 'Saving the settings of Community Bot');
    await w.program.until(() => /Saving \.+ done Getting the code \.+ (working|done) Building/.test(flat(w)));
    await w.see('The dev site of Community Bot');
    await says(w, `Your changes are saved and Community Bot was restarted with them. The address of its dev site is ${URL}. It is online.`);
    await says(w, LOGIN);
    addressesAlone(w);
    noKeyTwice(w);
    for (const text of ['Three things are left for you.', 'Under Redirects, add this address, then press Save Changes:', 'sign in there with the account devs.', 'Then sign in with Discord']) expect(flat(w)).toContain(text);
    expect(flat(w)).not.toMatch(CLAIMS_ON);
    expect(saves(manager)).toEqual([{ settings: { DISCORD_CLIENT_SECRET: SECRET }, devSite: 'on' }]);
    await w.press('Done');
    await w.see('Your bots (1)');
    await pollUntil(() => (manager.bot('community').list.lastWork as { seen: boolean }).seen);
    neverShown(w, SECRET);
  },
});

describe('m10-15 the form of the dev site', () => {
  it('turns it off and on again without the client secret a second time', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world([withSite()]);
      const w = await home(size, manager, how);
      await send(w, 'd');
      await w.see('Check again');
      await w.press('Change it');
      await w.see('(x) on');
      await says(w, 'The dev site is turned on for this bot already.');
      expect(flat(w)).not.toMatch(CLAIMS_ON);
      if (how === 'clicks') await w.press('( ) off');
      else await w.key('down');
      await says(w, 'Saving restarts Community Bot.');
      noKeyTwice(w);
      await pressSave(w, 'Save and restart');
      await says(w, 'Its dev site is off. It is online.');
      await w.press('Done');
      await w.press('Turn on the dev site');
      await w.see('(x) on');
      expect(w.text()).not.toContain('Client Secret');
      await says(w, 'Saving builds Community Bot again');
      await pressSave(w, 'Save and restart');
      await w.see('Three things are left for you.');
      addressesAlone(w);
      expect(saves(manager)).toEqual([{ devSite: 'off' }, { devSite: 'on' }]);
      await endPrograms();
    }
  });

  it('has a field for each of three missing values, and says which is wrong', async () => {
    for (const size of SIZES) {
      const bot = madeUp('community', 'Community Bot', { list: { devSite: { place: 'served', next: URL, returnAddress: BACK, missing: ['the Discord client secret', 'the dev list (DEVS)', "the bot's application id (CLIENT_ID)"] } } });
      for (const i of [2, 3]) Object.assign(bot.vars[i], { value: '', isSet: false });
      const manager = world([bot]);
      const w = await home(size, manager);
      await w.press('Turn on the dev site');
      noKeyTwice(w);
      await w.paste(SECRET);
      await w.key('enter');
      await says(w, 'Fill in the Admins first.');
      await w.paste('1, 2');
      await w.key('enter');
      await w.paste('77');
      await says(w, 'Saving builds Community Bot again');
      noKeyTwice(w);
      manager.failNext('POST /api/bots/community/changes', { error: 'x', status: 400 });
      await pressSave(w, 'Save and restart');
      await says(w, 'x.');
      expect(w.text()).toContain('77');
      await w.press('Keep for later');
      await w.see('4 changes, not saved');
      await w.see('Save 4 changes and restart');
      await w.press('Save 4 changes and restart');
      await w.see('Three things are left for you.');
      expect(saves(manager).at(-1)).toEqual({ settings: { DISCORD_CLIENT_SECRET: SECRET, DEVS: '1, 2', CLIENT_ID: '77' }, devSite: 'on' });
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('names a wrong value on its field only while the last refusal names it', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await w.press('Turn on the dev site');
    await w.paste(SECRET);
    const { request } = manager.client;
    const answers = [{ status: 400, error: 'x', problems: [{ key: 'DISCORD_CLIENT_SECRET', text: 'Discord does not know it.' }] }, { status: 409, error: 'Another window saved these settings since.' }];
    vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
      if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
      const { status, ...body } = answers.shift()!;
      return Promise.resolve({ status, ok: false, body: { success: false, ...body } });
    });
    await pressSave(w, 'Save and restart');
    await says(w, 'Discord client secret: Discord does not know it.');
    await pressSave(w, 'Save and restart');
    await says(w, 'Another window saved these settings since.');
    expect(flat(w)).not.toContain('Discord does not know it.');
    neverShown(w, SECRET);
  });

  it('asks when the version would change: No goes back to the form, Yes sends the same with the answer', async () => {
    const manager = world([madeUp('community', 'Community Bot', { noCommit: true })]);
    const w = await home(SMALL, manager);
    await w.press('Turn on the dev site');
    await w.paste(SECRET);
    await pressSave(w, 'Save and restart');
    await says(w, "The manager can't tell which version Community Bot has. Saving these changes builds the newest one, so Community Bot is updated too. Go on?");
    noKeyTwice(w);
    await w.key('enter');
    await w.see('*****');
    expect(w.text()).toContain('The dev site of Community Bot');
    await pressSave(w, 'Save and restart');
    await w.see('Go on?');
    await w.press('Go on');
    await w.see('Three things are left for you.');
    const body = { settings: { DISCORD_CLIENT_SECRET: SECRET }, devSite: 'on' };
    expect(saves(manager)).toEqual([body, body, { ...body, accept: ['version'] }]);
    neverShown(w, SECRET);
  });

  it('is known as saved when the answer to the save is lost, and its page opens', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await w.press('Turn on the dev site');
    await w.paste(SECRET);
    manager.failNext('POST /api/bots/community/changes', 'lost');
    await pressSave(w, 'Save and restart');
    await w.see('Three things are left for you.');
    addressesAlone(w);
    await w.press('Done');
    await w.see('what the bot is given');
    expect(w.text()).not.toMatch(/not saved|can't confirm/);
    expect(saves(manager)).toHaveLength(1);
    neverShown(w, SECRET);
  });

  it('keeps a choice that nobody can confirm, also when the bot shows it already and its form is kept for later', async () => {
    const manager = world([withSite()]);
    const w = await home(BIG, manager);
    await send(w, 'd');
    await w.press('Change it');
    await w.see('(x) on');
    await w.key('down');
    manager.failNext('POST /api/bots/community/changes', { store: 'breaks off', error: 'the disk went away' });
    await pressSave(w, 'Save and restart');
    await says(w, "Can't confirm which of your last changes to Community Bot are saved: the disk went away.");
    manager.bot('community').list.devSiteChoice = 'off';
    await w.program.session.refresh();
    await w.press('Close');
    await openRow(w, 'Dev site');
    await w.see('(x) off');
    await w.press('Keep for later');
    await w.see("1 change sent, can't confirm");
    await pressSave(w, 'Save 1 change and restart');
    await says(w, 'Its dev site is off. It is online.');
    expect(saves(manager)).toEqual([{ devSite: 'off' }, { devSite: 'off' }]);
    await w.press('Done');
    await w.gone("can't confirm");
  });

  it('lets go of a saved secret, in the open form and once it is kept, when the manager hides that setting no more', async () => {
    for (const isKept of [false, true]) {
      const manager = world();
      manager.savedValues = [{ key: 'DISCORD_CLIENT_SECRET', value: SECRET, source: 'Old Bot' }];
      const w = await home(BIG, manager);
      await send(w, 'd');
      await w.press('Use a saved one');
      await w.see('from Old Bot');
      await w.key('enter');
      await w.see('*****');
      if (isKept) {
        await w.press('Keep for later');
        await w.see('2 changes, not saved');
      }
      await tick(400);
      const from = manager.requests.length;
      Object.assign(manager.bot('community').vars[4], { sensitive: false, value: 'plain', isSet: true });
      manager.bot('community').pendingApply = true;
      await w.program.session.refresh();
      await tick(400);
      if (isKept) await send(w, '\x1b[15~');
      await says(w, 'The saved secret for Discord client secret was taken out, since this setting is not hidden.');
      expect(w.text()).not.toContain('****');
      expect(saves(manager)).toEqual([]);
      expect(JSON.stringify(manager.requests.slice(from))).not.toContain(SECRET);
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('names the start of a stopped bot on the button that saves what is kept', async () => {
    const w = await home(BIG, world([madeUp('community', 'Community Bot', { status: 'stopped' })]));
    await send(w, 'd');
    await w.paste(SECRET);
    await w.press('Keep for later');
    await w.see('Save 2 changes and start');
  });

  it('starts a stopped bot, and says so', async () => {
    const manager = world([madeUp('community', 'Community Bot', { status: 'stopped' })]);
    const w = await home(SMALL, manager);
    await send(w, 'd');
    await w.paste(SECRET);
    await says(w, 'Saving builds Community Bot again and starts it.');
    await pressSave(w, 'Save and start');
    await says(w, 'Community Bot was started with them.');
  });

  it('is not opened where no dev site can stand, with the reason', async () => {
    for (const [devSite, text] of [[undefined, 'Community Bot has no dev site.'], [{ place: 'casaos', missing: [] }, 'The manager serves no dev site on CasaOS.'], [{ place: 'no-web-pages', missing: [] }, 'The dev site needs web pages, and this server has no web pages.'],
      [{ place: null, missing: [] }, "Can't confirm whether a dev site can stand here"]] as const) {
      const w = await home(BIG, world([madeUp('community', 'Community Bot', { list: { devSite } })]));
      await send(w, 'd');
      await w.see(text);
      await endPrograms();
    }
  });
});

describe('m10-15 Not needed', () => {
  it('only stores the choice while no site stands: nothing is restarted, and the line goes', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world();
      const w = await home(size, manager, how);
      await w.press('Not needed');
      await w.see('Community Bot is marked as needing no dev site.');
      await w.gone('its dev site is off');
      expect(choices(manager)).toEqual([{ choice: 'none' }]);
      expect(saves(manager)).toEqual([]);
      expect(manager.steps('community')).toEqual([]);
      await endPrograms();
    }
  });

  it('and off in the form are stored alone too, and a choice that was not stored goes back to the form', async () => {
    const manager = world([madeUp('community', 'Community Bot')]);
    const w = await home(SMALL, manager);
    await w.press('Turn on the dev site');
    await send(w, '\x1b[Z');
    await w.key('down');
    await w.key('down');
    await says(w, 'Only this choice is stored. The bot goes on as it is.');
    manager.failNext('PUT /api/bots/community/dev-site-choice', 'no answer');
    await w.press('Save');
    await says(w, "Can't confirm that this was saved: the manager did not answer (connect ENOENT).");
    await w.see('(x) this bot needs no dev site');
    await w.press('Save');
    await w.see('is marked as needing no dev site.');
    expect(choices(manager)).toEqual([{ choice: 'none' }, { choice: 'none' }]);
    expect(saves(manager)).toEqual([]);
    await send(w, 'd');
    await send(w, '\x1b[Z');
    await w.key('down');
    await w.key('down');
    await says(w, 'This bot is marked as needing no dev site already.');
  });

  it('leaves off to be chosen for a site that is off only because nothing was built yet, and offers no way to keep it', async () => {
    const list = { devSite: { place: 'served', next: URL, returnAddress: BACK, missing: [] } };
    for (const keptOn of [false, true]) {
      const manager = world([madeUp('community', 'Community Bot', { list })]);
      const w = await home(SMALL, manager);
      await send(w, 'd');
      await w.see('(x) on');
      if (keptOn) {
        await w.press('Keep for later');
        await w.see('1 change, not saved');
        await send(w, 'd');
        await w.see('(x) on');
      }
      await w.key('down');
      await w.see('(x) off');
      await says(w, 'Only this choice is stored. The bot goes on as it is.');
      expect(w.text()).not.toContain('Keep for later');
      await w.press('Save');
      await w.see('The dev site of Community Bot stays off.');
      expect(choices(manager)).toEqual([{ choice: 'off' }]);
      expect(saves(manager)).toEqual([]);
      expect(w.text()).not.toContain('not saved');
      await send(w, 'd');
      await w.key('down');
      await says(w, 'The dev site is turned off for this bot already.');
      await endPrograms();
    }
  });

  it('of a site that stands opens the form, which says that the bot restarts', async () => {
    const bot = withSite();
    Object.assign(bot.list.devSite as object, { missing: ['the Discord client secret'] });
    const manager = world([bot]);
    const w = await home(SMALL, manager);
    await w.press('Not needed');
    await w.see('(x) this bot needs no dev site');
    await says(w, 'Saving restarts Community Bot.');
    expect(choices(manager)).toEqual([]);
    await pressSave(w, 'Save and restart');
    await says(w, 'Its dev site is off.');
    expect(saves(manager)).toEqual([{ devSite: 'none' }]);
  });
});

describe('m10-15 the page of the dev site', () => {
  it('opens with D while the site stands, tries the address, and closes back to the bot', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world([withSite()]);
      const w = await home(size, manager, how);
      await send(w, 'd');
      await says(w, LOGIN);
      addressesAlone(w);
      noKeyTwice(w);
      await send(w, 'x');
      await w.see('Close this first (Esc).');
      manager.siteTry = 'unsure';
      await w.press('Check again');
      await says(w, UNSURE);
      expect(manager.count('GET', TRY)).toBe(2);
      await w.press('Close');
      await w.see('Your bots (1)');
      await endPrograms();
    }
  });

  it('keeps its buttons in their places when the try of the address answers', async () => {
    for (const size of SIZES) for (const [answer, text] of [['login', LOGIN], ['unsure', UNSURE]] as const) {
      const manager = world([withSite()]);
      manager.siteTry = answer;
      const go = holdChecks(manager, /\/dev-site\/try$/);
      const w = await home(size, manager);
      await send(w, 'd');
      await w.see('Trying the address.');
      const BUTTONS = /^(Close|Check again|Change it)$/;
      const before = places(w, BUTTONS);
      expect(Object.keys(before)).toHaveLength(3);
      go();
      await says(w, text);
      expect(places(w, BUTTONS), `${size} ${answer}`).toEqual(before);
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('takes no click on a button that a long answer moved there, and a click where it stood does nothing', async () => {
    for (const size of SIZES) {
      const manager = world([withSite()]);
      const go = holdChecks(manager, /\/dev-site\/try$/);
      manager.failNext(`GET ${TRY}`, { error: 'The address answers with an error of its server. '.repeat(size === BIG ? 12 : 6).trim(), status: 409 });
      const w = await home(size, manager);
      await send(w, 'd');
      await w.see('Trying the address.');
      const old = places(w, /^Change it$/)['Change it'];
      const pass = stopClock(w);
      go();
      await says(w, 'The address answers with an error of its server.');
      const now = places(w, /^Change it$/)['Change it'];
      expect(now.row, String(size)).toBeGreaterThan(old.row);
      expect(ownerAt(w, old.from, old.row)).toBeUndefined();
      await clickNow(w, old.from, old.row);
      expect(w.text()).not.toContain(MOVED_TEXT);
      await clickMoved(w, pass, now.from, now.row, () => [manager.requests.length, w.text().includes('Cancel (Esc)')]);
      await w.see('Cancel (Esc)');
      await endPrograms();
    }
  });

  it('tries again by itself until the login answers, and not once it is closed or its time is over', async () => {
    Object.assign(SITE_TIMES, { everyMs: 40, forMs: 60_000 });
    const manager = world([withSite()]);
    manager.siteTry = 'unsure';
    const w = await home(SMALL, manager);
    await send(w, 'd');
    await pollUntil(() => manager.count('GET', TRY) >= 3);
    await says(w, UNSURE);
    manager.siteTry = 'login';
    await says(w, LOGIN);
    let tries = manager.count('GET', TRY);
    await tick(200);
    expect(manager.count('GET', TRY)).toBe(tries);
    await w.press('Close');
    manager.siteTry = 'unsure';
    await send(w, 'd');
    await pollUntil(() => manager.count('GET', TRY) > tries);
    await w.press('Close');
    tries = manager.count('GET', TRY);
    await tick(200);
    expect(manager.count('GET', TRY)).toBe(tries);
    Object.assign(SITE_TIMES, { forMs: 0 });
    await send(w, 'd');
    await says(w, UNSURE);
    await tick(200);
    expect(manager.count('GET', TRY)).toBe(tries + 1);
  });

  it('says of a refused try why, and of an answer that is lost that it can not confirm', async () => {
    const manager = world([withSite()]);
    manager.failNext(`GET ${TRY}`, 'no answer');
    const w = await home(SMALL, manager);
    await send(w, 'd');
    await says(w, "Can't confirm that the dev site of Community Bot opens: the manager did not answer (connect ENOENT).");
    manager.failNext(`GET ${TRY}`, { error: 'The dev site of Community Bot is off, so there is no address to try.', status: 409 });
    await w.press('Check again');
    await says(w, 'The dev site of Community Bot is off, so there is no address to try.');
  });

  it('closes when the bot has no dev site any more, and does not come back by itself', async () => {
    const manager = world([withSite()]);
    const w = await home(SMALL, manager);
    await send(w, 'd');
    await w.see('Check again');
    const { list } = manager.bot('community');
    const { devSite } = list;
    list.devSite = undefined;
    await w.program.session.refresh();
    await w.see('Your bots (1)');
    expect(w.program.state.ended).toBeUndefined();
    list.devSite = devSite;
    await w.program.session.refresh();
    await tick(200);
    await w.settle();
    expect(w.text()).toContain('Your bots (1)');
    await send(w, 'd');
    await w.see('Check again');
  });

  it('does not come after a save that turned the site on and did not end well', async () => {
    const manager = world();
    manager.failNext('POST /api/bots/community/changes', { error: 'npm install broke off.', atStep: 'build' });
    const w = await home(SMALL, manager);
    await w.press('Turn on the dev site');
    await w.paste(SECRET);
    await pressSave(w, 'Save and restart');
    await says(w, 'Your changes are saved, but Community Bot still runs with the old ones. The build failed: npm install broke off.');
    expect(w.text()).not.toContain(BACK);
    await w.press('Try again');
    await w.see('Three things are left for you.');
    expect(saves(manager).at(-1)).toEqual({});
  });
});

describe('m10-15 Try again after the start of a stopped bot failed', () => {
  it('sends the choice for the dev site again, since an empty save starts no bot, and its page opens then', async () => {
    const manager = world([madeUp('community', 'Community Bot', { status: 'stopped' })]);
    const w = await home(SMALL, manager);
    await send(w, 'd');
    await w.paste(SECRET);
    manager.failNext('POST /api/bots/community/changes', { error: 'the port is taken.', atStep: 'start' });
    await pressSave(w, 'Save and start');
    await says(w, 'Community Bot is not running. The start failed: the port is taken.');
    await w.press('Try again');
    await w.see('Three things are left for you.');
    expect(saves(manager)).toEqual([{ settings: { DISCORD_CLIENT_SECRET: SECRET }, devSite: 'on' }, { devSite: 'on' }]);
    expect(manager.count('POST', '/api/bots/community/start')).toBe(0);
    neverShown(w, SECRET);
  });

  it('leaves another choice for the dev site that is kept here', async () => {
    const manager = world([madeUp('community', 'Community Bot', { status: 'stopped', list: { devSite: { place: 'served', next: URL, returnAddress: BACK, missing: [] } } })]);
    manager.outcome('community', 'changes', 'bad', 'Your changes are saved, but Community Bot is not running. The start failed: the port is taken.', { seen: true, steps: [{ id: 'start', label: 'Starting', state: 'failed' }] });
    const w = await home(BIG, manager);
    await openRow(w, 'Language');
    await enter(w, 'German');
    await w.press('Keep for later');
    await send(w, 'd');
    await w.see('(x) on');
    await w.key('down');
    await w.press('Keep for later');
    await w.see('2 changes, not saved');
    await w.press('Try again');
    await says(w, 'Community Bot was started with them. It is online.');
    await w.press('Done');
    await w.see('2 changes, not saved');
    expect(saves(manager)).toEqual([{ devSite: 'on' }]);
  });
});

it('m10-15 a bot that is not online after its site was turned on shows that end and not the page', async () => {
  const manager = world();
  manager.onlineMs = null;
  const w = await home(SMALL, manager);
  await w.press('Turn on the dev site');
  await w.paste(SECRET);
  await pressSave(w, 'Save and restart');
  await says(w, 'Waiting until Community Bot is online');
  manager.online('community', 'unsure', "Can't confirm that it is online: it has not said so within 10 minutes.");
  await w.program.session.refresh();
  await says(w, "Can't confirm that it is online: it has not said so within 10 minutes.");
  expect(w.text()).not.toContain('Three things are left for you.');
  expect(w.buttons().map((b) => b.key)).toContain('c');
});

it('m10-15 another setting is kept with the dev site and saved with it', async () => {
  const manager = world();
  const w = await home(BIG, manager);
  await openRow(w, 'Language');
  await enter(w, 'German');
  await w.press('Keep for later');
  await w.press('Turn on the dev site');
  await w.paste(SECRET);
  await says(w, 'The change you kept is saved with it.');
  await pressSave(w, 'Save and restart');
  await w.see('Three things are left for you.');
  expect(saves(manager)).toEqual([{ settings: { LANGUAGE: 'German', DISCORD_CLIENT_SECRET: SECRET }, devSite: 'on' }]);
});
