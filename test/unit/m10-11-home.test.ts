import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bot, BotBackups } from '../../src/cli/tui/api';
import { DELETE_NO_ANSWER } from '../../src/cli/tui/botdelete';
import { ASK_SIZE } from '../../src/cli/tui/mouse';
import { CLICK_HOLD_MS, MOVED_HOLD_MS, MOVED_TEXT } from '../../src/cli/tui/ui';
import { WEB_AUTH_SAVED } from '../../src/cli/tui/webauth';
import { Log } from '../../src/cli/tui/one/view';
import { dataRows, lackingOf, leftWord, needsOf, noBackupsText, nothingNeedsDoing, ownBackupRows, type Row, settingRows, stateLine, timesIn } from '../../src/cli/tui/one/words';
import { clickMoved, clickNow, ownerAt, places, stopClock } from './one-forms';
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
const SMALL: Size = [80, 24];
const LATER = 'this comes with a later version.';
const LINES = ['Saved the scores of 14 members', 'Somebody used /poll in #events', 'Checked the reminders: none is due'];

function world(o: { bots?: MadeUpBot[]; options?: Record<string, string> } = {}): OneManager {
  const manager = new OneManager({ bots: o.bots, options: { borders: 'ascii', ...o.options } });
  if (manager.bots.some((b) => b.id === 'community')) manager.write('community', ...LINES);
  return manager;
}
/** The program with the chosen bot read: its settings show, or a list or a bot that gives none was drawn. */
async function home(size: Size, manager = world(), how: How = 'keys', until = manager.bots.length ? 'Discord token' : 'You have no bot yet.'): Promise<Walker> {
  const w = await startWalker(how, size, manager);
  await w.see(until);
  // The program opens on the bot that needs something most; these cases begin on the first one.
  while (manager.listFails === null && manager.bots.length && w.program.session.one!.chosen !== manager.bots[0].id) await w.key('up');
  manager.streams.splice(0, manager.streams.length, ...manager.streams.filter((s) => !s.closed));
  await w.see(until);
  // The answers about the settings and about the settings files come one after the other.
  if (until !== 'Reading its settings.') await w.gone('Reading what it needs.');
  return w;
}
const notice = (w: Walker) => w.program.terminal.lines()[w.ui.rows - 1 - bottoms(w)];
const bottoms = (w: Walker) => w.program.terminal.lines().slice(-4).filter((l) => /^ (Bot|Setting|Backup|Activity):/.test(l)).length + 1;
/** The rows of the right side, without its borders. */
const right = (w: Walker) => w.program.terminal.lines().slice(2, -2).map((l) => l.slice(w.ui.columns >= 110 ? 33 : 29).replace(/ *\|$/, '').trimEnd());
/** The right side as one line, so that a sentence is found over the ends of its rows. */
const flat = (w: Walker) => right(w).join(' ').replace(/\s+/g, ' ');
const keysOf = (w: Walker) => w.buttons().map((b) => b.key);
const logPath = (id: string) => `/api/bots/${id}/containers/${id}-app-1/logs/stream?lines=200`;

const HOME_80 = `
 Bot manager                     3 bots: 2 running, 1 stopped, 1 update waiting
+- Your bots (1) ----------++- Community Bot ----------------------------------+
|> Community Bot           || Needs doing: its dev site is off.                |
|  running                 || [ Turn on the dev site (D) ] [ Not needed (H) ]  |
|                          || Running and online, version 1a2b3c4, up to date  |
|  Test Bot                || 2 Overview 5 Updates  6 Web pages! 7 Modules     |
|  stopped                 || 8 Files 9 More                                   |
|                          || - Settings (2) - what the bot is given --------- |
|  Music Bot               || > Discord token          saved, hidden           |
|  running, update waiting ||   Server id              100000000000000001      |
|                          ||   Application id         200000000000000001      |
|- The manager (0) --------||   Admins                 2 people                |
|  up to date              ||   Discord client secret  not set                 |
|  no saved secrets        ||   Language               English                 |
|                          ||   welcome.json           a settings file         |
|                          ||   + More settings        3 of them               |
|                          ||   Discord token: the bot signs in to Discord ... |
|                          || - + Backups (3) - newest 2026-12-27 09:00 ------ |
| [ Add a bot (A) ]        || - + Activity (4) - 09:58:02  Checked the rem...- |
+--------------------------++--------------------------------------------------+

 Bot: Community Bot  [ Back up now (B) ] [ Restart (E)         ] [ Stop (X) ]
 Setting: Discord token  [ Change it (C) ] [ Take it off (F8) ]
[ Help (F1) ] [ Quit (Q) ] [ Options (F2) ] [ Select text (F4) ]`.slice(1);

const empty = (rows: string[], w: number, height: number, left: number) => {
  const inner = w - left - 4;
  const lefts = ['  none yet', '', `- The manager (0) ${'-'.repeat(left - 20)}`, '  up to date', '  no saved secrets'];
  const body = Array.from({ length: height - 5 }, (_, i) => `|${(lefts[i] ?? '').padEnd(left - 2)}|| ${(rows[i] ?? '').padEnd(inner)} |`);
  const box = (title: string, columns: number) => `+- ${title} ${'-'.repeat(columns - title.length - 5)}+`;
  return [
    ` Bot manager${'no bot yet'.padStart(w - 13)}`, box('Your bots (1)', left) + box('Your first bot', w - left), ...body,
    `+${'-'.repeat(left - 2)}++${'-'.repeat(w - left - 2)}+`, '', '[ Help (F1) ] [ Quit (Q) ] [ Options (F2) ] [ Select text (F4) ]',
  ].join('\n');
};

describe('m10-11 the layout', () => {
  it('is the home of the plan at 80 by 24: one part open, the other two one line each', async () => {
    const w = await home(SMALL);
    await w.see('version 1a2b3c4, up to date');
    await w.see('no saved secrets');
    await w.see(`+ Activity (4) - 09:58:02  Checked`);
    await w.see('newest 2026');
    expect(w.text()).toBe(HOME_80);
    expect(w.ui.problems).toEqual([]);
  });

  it('has all three parts open at 120 by 50 and 110 by 40, with the row of names above them', async () => {
    for (const size of [BIG, [110, 40]] as Size[]) {
      const w = await home(size);
      await w.see(LINES[2]);
      await w.see('9 more of 2026-12-27');
      const rows = right(w).map((l) => l.trim()).filter(Boolean);
      const at = (text: string) => rows.findIndex((l) => l.startsWith(text));
      expect(rows[0]).toBe('Needs doing: its dev site is off.  [ Turn on the dev site (D) ] [ Not needed (H) ]'.slice(0, size[0] === 120 ? 100 : 33));
      expect(rows.some((l) => l.startsWith('Running and online, version 1a2b3c4, up to date'))).toBe(true);
      const names = size[0] === 120 ? '[Overview (2)]  Updates (5)   Web pages (6)!  Modules (7)   Files (8)   More (9)' : '2 Overview 5 Updates  6 Web pages! 7 Modules  8 Files 9 More';
      const order = [at(names), at('- Settings (2) - what the bot is given'), at('- Backups (3) - the newest first'), at('- Activity (4) - what the bot is doing, the newest at the end')];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order.every((i) => i > 0)).toBe(true);
      expect(w.text()).not.toMatch(/\+ (Settings|Backups|Activity)/);
      expect(rows.findIndex((l) => l.endsWith(LINES[2]))).toBe(order[3] + 3);
      expect(w.program.terminal.lines()[1]).toBe(`+- Your bots (1) ${'-'.repeat(14)}++- Community Bot ${'-'.repeat(size[0] - 32 - 18)}+`);
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('has one part open at 100 by 30, with a left side of 28 columns', async () => {
    const w = await home([100, 30]);
    await w.see('newest 2026-12-27 09:00');
    expect(w.program.terminal.lines()[1]).toBe(`+- Your bots (1) ${'-'.repeat(10)}++- Community Bot ${'-'.repeat(54)}+`);
    expect(w.text()).toContain('- Settings (2) - ');
    expect(w.text()).toContain('- + Backups (3) - newest 2026-12-27 09:00 ');
    expect(w.text()).toContain('- + Activity (4) - ');
    expect(w.ui.problems).toEqual([]);
  });

  it('with no bot is the first screen of the plan at each size', async () => {
    const wide = ['  the address of its code, such as https://example.com/somebody/community-bot', '  its Discord token, its application id and the id of your Discord server',
      'The form says where to find each of them, and what else that bot needs.'];
    const low = ['  the address of its code', '  its Discord token', '  its application id', '  the id of your Discord server', 'The form says where to find each of them, and', 'what else that bot needs.'];
    for (const [columns, rows] of [BIG, [110, 40], [100, 30], SMALL] as Size[]) {
      const w = await home([columns, rows], world({ bots: [] }));
      await w.see('no saved secrets');
      await w.see('  up to date');
      const lines = columns === 120 ? wide : columns === 110 ? [...low.slice(0, 4), wide[2]] : columns === 100 ? [...low.slice(0, 4), 'The form says where to find each of them, and what else that bot', 'needs.'] : low;
      const want = ['You have no bot yet.', '', 'To add one you need:', ...lines, '', '> Add a bot (A) <'];
      expect(w.text()).toBe(empty(want, columns, rows, columns >= 110 ? 32 : 28));
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('cuts nothing without a mark, with long names, many bots and a long log, at each size', async () => {
    const long = 'A bot with a name that is far too long for any place on this screen, whatever its size';
    for (const size of [BIG, [110, 40], [100, 30], SMALL] as Size[]) {
      const many = Array.from({ length: 30 }, (_, i) => madeUp(`b${i}`, `Bot ${i}`));
      const manager = world({ bots: [madeUp('community', long, { pendingApply: true, updateAvailable: true, list: { maintenance: { state: 'maintenance', settled: true } } }), ...many] });
      manager.write('community', `${long} ${long} ${long}`, ...Array.from({ length: 90 }, (_, i) => `line ${i}`));
      const w = await home(size, manager);
      for (const key of ['3', '4', '2']) {
        await w.program.terminal.input.write(key);
        await tick(60);
        await w.settle();
        expect(w.ui.problems, `${size} ${key}`).toEqual([]);
      }
      expect(w.text()).toMatch(/v \d+ more bots below/);
      expect(w.program.terminal.lines()[1]).toContain('...');
      await endPrograms();
    }
  });
});

describe('m10-11 the buttons keep their places when news changes their words', () => {
  it('the names of the places, when one is marked', async () => {
    for (const size of [BIG, [110, 40], SMALL] as Size[]) {
      // Two other needs stand before the update, so that the first line stays as it is.
      const manager = world({ bots: [madeUp('community', 'Community Bot', { missing: ['GUILD_ID'], pendingApply: true, list: { devSite: undefined } })] });
      const w = await home(size, manager);
      await w.see('And 1 more');
      const before = places(w, /^place /);
      expect(Object.keys(before)).toHaveLength(6);
      expect(w.text()).not.toMatch(/Updates( \(5\))?!/);
      manager.bot('community').updateAvailable = true;
      await w.program.session.refresh();
      await w.program.until(() => /Updates( \(5\))?!/.test(w.text()));
      await w.settle();
      expect(places(w, /^place /)).toEqual(before);
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('the first line, when the count of the changes in an update comes and grows', async () => {
    for (const size of [BIG, [110, 40], SMALL] as Size[]) {
      const manager = world({ bots: [madeUp('community', 'Community Bot', { updateAvailable: true })] });
      const { list } = manager.bot('community');
      const w = await home(size, manager);
      await w.see('an update waits.');
      const before = places(w, /^(do u|all needs)$/);
      expect(Object.keys(before)).toEqual(['do u', 'all needs']);
      for (const [behindBy, text] of [[1, '1 change.'], [2, '2 changes.'], [120, '120 changes.']] as const) {
        list.behindBy = behindBy;
        await w.program.session.refresh();
        await w.see(`an update waits: ${text}`);
        expect(places(w, /^(do u|all needs)$/), `${size} ${text}`).toEqual(before);
      }
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('the count of what else needs doing, from 9 to 10', async () => {
    for (const size of SIZES) {
      const manager = world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined } })] });
      const bot = manager.bot('community');
      const file = (i: number) => ({ path: `/app/config/f${i}.json`, body: 'no json', enabled: true, format: 'json', manifest: {}, parsed: null });
      bot.files = Array.from({ length: 10 }, (_, i) => file(i));
      const w = await home(size, manager);
      await w.see('And 9 more (V)');
      const before = places(w, /^all needs$/);
      bot.files.push(file(10));
      Object.assign((bot.list.fleetBackup as { main: object }).main, { lastFile: 'a-newer-one.dump' });
      await w.program.session.refresh();
      await w.see('And 10 more (V)');
      expect(places(w, /^all needs$/)).toEqual(before);
      await endPrograms();
    }
  });

  it('the button for the log of a work, when the log that is shown is no longer kept', async () => {
    for (const size of SIZES) {
      const manager = world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined } })] });
      manager.outcome('community', 'backup', 'bad', 'The backup of Community Bot failed: no room', { seen: true }, ['made to fail']);
      manager.outcome('community', 'stop', 'unsure', "The stop of Community Bot was cut off: can't confirm how it ended.", { seen: true }, ['the stop was cut']);
      const w = await home(size, manager);
      await w.press('Its log');
      await w.see('the stop was cut');
      await w.press('Another log');
      await w.see('made to fail');
      const before = places(w, /^do ([tl]|conceal)$/);
      expect(Object.keys(before)).toEqual(['do t', 'do l', 'do conceal']);
      manager.bot('community').list.failedWork = null;
      await w.program.session.refresh();
      await w.see('Its log (L)');
      expect(places(w, /^do ([tl]|conceal)$/)).toEqual(before);
      await endPrograms();
    }
  });
});

describe('m10-11 what the parts show', () => {
  it('names each setting in plain words, shows no secret, and opens the settings most people leave alone in their place', async () => {
    const manager = world();
    manager.bot('community').vars.push(
      { key: 'API_KEY', displayLabel: 'Api Key', description: 'The key of the song service.', required: true, sensitive: true, value: '', isSet: false },
      { key: 'OLD_KEY', displayLabel: '', description: '', required: false, sensitive: true, value: '', isSet: true, undecryptable: true },
      { key: 'ONLY_WITH', displayLabel: 'Only with', description: '', required: false, sensitive: false, value: 'x', isSet: true, showWhen: { key: 'LANGUAGE', equals: 'German' } },
    );
    const w = await home(BIG, manager);
    const row = (name: string) => right(w).find((l) => l.replace(/^[ >]+/, '').startsWith(name))?.replace(/^[ >]+/, '').replace(/ {2,}/g, ': ');
    expect(row('Discord token')).toBe('Discord token: saved, hidden');
    expect(row('Server id')).toBe('Server id: 100000000000000001');
    expect(row('Admins')).toBe('Admins: 2 people');
    expect(row('Discord client secret')).toBe('Discord client secret: not set');
    await w.key('2');
    await w.program.terminal.input.write('\x1b[F');
    await w.see('More settings: what most people leave alone.');
    const visible = right(w).join('\n');
    expect(visible).toContain('welcome.json');
    expect(visible).not.toContain('Only with');
    expect(w.text()).not.toContain('Command sign');
    await w.key('c');
    await w.see('- More settings');
    await w.program.terminal.input.write('\x1b[F');
    await w.see('Daily message at');
  });

  it('says of a needed setting that it is missing, in its row and in the top line, and of one that is unreadable', async () => {
    const manager = world();
    const bot = manager.bot('community');
    bot.vars[0] = { ...bot.vars[0], isSet: false };
    bot.missing = ['DISCORD_TOKEN'];
    const w = await home(BIG, manager);
    await w.see('Needs doing: its Discord token is missing.  [ Fill it in (F) ] [ And 1 more (V)  ]');
    expect(w.text()).toContain('not set, needed');
    expect(w.text()).toContain('- Settings (2) ! - ');
  });

  it('says of a value that no longer decrypts, and of a damaged file of settings, that they cannot be read', () => {
    const env = { tokenVarName: 'TOKEN', missing: ['TOKEN'], undecryptable: ['TOKEN', 'DEVS'], storeBroken: true, vars: [{ key: 'TOKEN', sensitive: true, isSet: true, undecryptable: true, required: true }] };
    expect(lackingOf(env)).toEqual({ missing: [], lost: ['Discord token', 'Admins'] });
    expect(needsOf(listed(madeUp('a', 'A')), Date.now(), times, lackingOf(env))[0].text).toBe("its Discord token can't be read any more, and 1 other setting too. Enter it again.");
    expect(settingRows(env, 'the disk is full', true, false).map((r) => `${r.name} | ${r.value} | ${r.about ?? ''}`)).toEqual([
      'The file with these settings is damaged: values may be missing. |  | ', "Discord token | can't be read any more | Discord token: the bot signs in to Discord with it.", "Can't read its settings files. |  | the disk is full.",
    ]);
  });

  it('lists the backups by day, opens a day in its place, and says which one was tried out', async () => {
    const manager = world();
    const { fleetBackup } = manager.bot('community').list as { fleetBackup: { main: Record<string, unknown> } };
    fleetBackup.main.test = { file: manager.bot('community').backups[13].file, result: 'passed' };
    const w = await home([120, 60], manager);
    await w.see('+ 9 more of 2026-12-27');
    expect(right(w).filter((l) => /^ +(When|\+? ?\d)/.test(l)).slice(0, 6).map((l) => l.trim().replace(/ {2,}/g, ' | '))).toEqual([
      'When backups are made | every hour, and every night at 04:00', '2026-12-27 09:00 | 18.0 MB, every hour', '+ 9 more of 2026-12-27',
      '2026-12-26 04:00 | 18.0 MB, every night, tried out: it works', '+ 3 more of 2026-12-26', '2026-12-25 04:00 | 18.0 MB, every night',
    ]);
    await w.key('3');
    await w.key('down');
    await w.key('down');
    expect(w.text()).toMatch(/Backup: 9 more of 2026-12-27 +\[ Open it \(C\) \]/);
    await w.key('enter');
    await w.see('- 9 more of 2026-12-27');
    await w.see('2026-12-27 08:00');
  });

  it('says when a part cannot be read, and why, and reads it again for the next visit', async () => {
    const manager = world();
    manager.failNext('GET /api/bots/community/env', { error: 'the disk is full' });
    manager.failNext('GET /api/bots/community/fleet-backups', 'no answer');
    manager.failNext('GET /api/bots/community/containers', { error: 'Docker did not answer', status: 503 });
    manager.bots.pop();
    const w = await home(BIG, manager, 'keys', "Can't read its settings.");
    await w.see('the disk is full');
    await w.see("Can't read its backups.");
    await w.see("can't be read now: Docker did not answer");
    expect(w.text()).toContain("Can't confirm that nothing else needs doing: its settings could not be read.");
    await w.key('down');
    await w.see('- Test Bot -');
    await w.key('up');
    await w.see(LINES[2]);
    await w.gone("Can't read its settings.");
    expect(w.text()).toContain('Discord token');
    await w.see('+ 9 more of 2026-12-27');
  });

  it('shows the backups that a bot with its data in files made itself, and why it has none to show', () => {
    const snapshot = (name: string, takenAt: number | null, over: object = {}) => ({ name, takenAt, kind: null, files: 1, bytes: 2048, test: null, state: 'complete' as const, cause: null, ...over });
    const own = { snapshots: [snapshot('a', Date.UTC(2026, 11, 27, 9), { test: 'passed' }), snapshot('b', Date.UTC(2026, 11, 27, 8)), snapshot('c', null, { state: 'damaged', cause: 'a file is gone' })] } as BotBackups;
    const said = (rows: Row[]) => rows.map((r) => `${r.name} | ${r.value}`);
    expect(said(ownBackupRows(own, times, new Set()))).toEqual(['2026-12-27 09:00 | 2.0 KB, made by the bot, tried out: it works', '+ 1 more of 2026-12-27 | ', 'c | damaged: a file is gone']);
    expect(said(ownBackupRows({ ...own, snapshots: [] }, times, new Set()))).toEqual(['The bot has made no backup yet. | ']);
    const files = { id: 'f', dataPlace: 'json', botSettings: true, status: 'running' } as Bot;
    expect(noBackupsText(files)).toBeNull();
    expect(noBackupsText({ ...files, status: 'stopped' })).toBe('Its own backups can be read only while it runs.');
    expect(noBackupsText({ ...files, dataPlace: 'outside' })).toBe('The manager makes no backups of this bot.');
    expect([files, { ...files, dataPlace: 'outside' }, { ...files, dataPlace: null }, { ...files, fleetDb: {} }, { ...files, dataPlace: undefined }].map((b) => said(dataRows(b as Bot)).join())).toEqual([
      'Where the data is | in files on this machine', 'Where the data is | in a database that this manager does not run', "Where the data is | can't confirm: its settings could not be read", 'Where the data is | in a database on this machine', '',
    ]);
  });

  it('shows the steps and the lines of the work that the manager does on the bot, then the log of the bot again', async () => {
    const manager = world();
    manager.stepMs = null;
    const w = await home(BIG, manager);
    await w.see(LINES[2]);
    await manager.client.request('POST', '/api/bots/community/restart');
    await w.program.session.refresh();
    await w.see('restarting now');
    await w.see('Restarting Community Bot');
    manager.advance('community');
    await w.see('restart: stop');
    expect(flat(w)).toMatch(/Stopping \.+ working/);
    expect(manager.open()).toEqual(['/api/bots/community/build-logs']);
    while (manager.log('community').opState === 'running') manager.advance('community');
    await w.see('Community Bot was restarted. It is online.');
    await w.see('what the bot is doing');
    await pollUntil(() => manager.open().includes(logPath('community')));
    expect(manager.open()).toEqual([logPath('community')]);
    expect(w.text().split(LINES[2])).toHaveLength(2);
  });

  it('shows the log of the bot while the manager works on something that keeps no log', async () => {
    const manager = world();
    manager.bot('community').list.activeOp = 'replication';
    const w = await home(BIG, manager);
    await w.see('busy with its data');
    await w.see(LINES[2]);
    expect(manager.open()).toEqual([logPath('community')]);
  });

  it('opens on the bot that needs something most, and on the first when none does', async () => {
    const fine = { list: { devSite: undefined } };
    const calm = [madeUp('community', 'Community Bot', fine), madeUp('b', 'Second Bot', fine)];
    let w = await home(SMALL, world({ bots: calm }));
    expect(w.text()).toContain('- Community Bot -');
    expect(w.text()).toContain('Nothing needs doing.');
    await endPrograms();
    w = await startWalker('keys', SMALL, world({ bots: [calm[0], madeUp('b', 'Second Bot', { pendingApply: true, list: { devSite: undefined } })] }));
    expect(w.text()).toContain('- Second Bot -');
  });

  it('gives a part the whole window with Z and goes back with Z, Esc and the button', async () => {
    const w = await home(SMALL);
    await w.key('4');
    await w.see('[ Fill the window (Z) ]');
    for (const back of ['z', 'esc']) {
      await w.key('z');
      await w.see('- Activity of Community Bot -');
      expect(w.program.terminal.lines()[1]).toHaveLength(80);
      expect(w.text()).not.toContain('Your bots');
      expect(w.ui.problems).toEqual([]);
      if (back === 'z') await w.program.terminal.input.write('z');
      else await w.key('esc');
      await w.see('Your bots (1)');
    }
  });

  it('shows all that a bot needs as a page', async () => {
    const w = await home(SMALL, world({ bots: [madeUp('community', 'Community Bot', { updateAvailable: true, list: { behindBy: 1, maintenance: { state: 'maintenance', settled: true } } })] }));
    await w.press('And 2 more');
    await w.see('What Community Bot needs');
    const text = w.text();
    const at = ['It is in maintenance.', 'An update waits: 1 change.', 'Its dev site is off.'].map((t) => text.indexOf(t));
    expect(at.every((i, n) => i > (at[n - 1] ?? 0))).toBe(true);
    expect(w.ui.problems).toEqual([]);
    await w.press('Close');
    await w.see('Your bots (1)');
  });

  it('says on that page that nothing needs doing only when the list and the settings were read', async () => {
    const calm = () => world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined } })] });
    const page = async (manager: OneManager, until?: string) => {
      const w = await home(BIG, manager, 'keys', until);
      w.program.terminal.input.write('v');
      await w.see('What Community Bot needs');
      return w;
    };
    const said = (w: Walker) => w.text().replace(/\s+/g, ' ');
    const NOTHING = 'Nothing needs doing.';

    let manager = calm();
    let w = await page(manager);
    expect(w.text()).toContain(NOTHING);
    manager.listFails = 'the registry is damaged';
    await w.program.session.refresh();
    await w.gone(NOTHING);
    expect(said(w)).toContain(`Can't read the list of your bots: the registry is damaged. It was last read ${times.exact(w.program.session.list.readAt!)}, so what Community Bot needs now is not known.`);
    manager.listFails = null;
    await w.program.session.refresh();
    await w.see(NOTHING);
    await endPrograms();

    manager = calm();
    manager.failNext('GET /api/bots/community/env', 'hangs');
    w = await page(manager, 'Reading its settings.');
    expect(w.text()).toContain('Reading what it needs.');
    expect(w.text()).not.toContain(NOTHING);
    await endPrograms();

    manager = calm();
    manager.failNext('GET /api/bots/community/env', { error: 'the disk is full' });
    w = await page(manager, "Can't read its settings.");
    expect(w.text()).toContain("Can't confirm that nothing needs doing: its settings could not be read.");
    expect(w.text()).not.toContain(NOTHING);
    await endPrograms();

    manager = calm();
    manager.bot('community').updateAvailable = true;
    manager.failNext('GET /api/bots/community/env', { error: 'the disk is full' });
    w = await page(manager, "Can't read its settings.");
    expect(w.text()).toContain('An update waits.');
    expect(w.text()).toContain("Can't confirm that nothing else needs doing: its settings could not be read.");
    expect(w.ui.problems).toEqual([]);
  });

  it('does not say that nothing needs doing of a bot whose state or whose update the manager cannot confirm', async () => {
    const OLD = new Date(Date.now() - 200_000).toISOString();
    const START = "Can't confirm that nothing needs doing: ";
    const cases: Array<[why: string, list: Record<string, unknown>, over?: Partial<MadeUpBot>, envFails?: boolean]> = [
      ["the manager can't say whether it runs.", { statusCheckedAt: OLD }, { status: 'stopped' }],
      ["the manager can't say whether it runs.", { statusCheckedAt: null }],
      ["the manager can't say whether an update waits.", { updateCantConfirm: 'x' }],
      ["its settings could not be read, and the manager can't say whether it runs or whether an update waits.", { statusCheckedAt: OLD, updateCantConfirm: 'x' }, {}, true],
    ];
    for (const size of SIZES) for (const [why, list, over, envFails] of cases) {
      const manager = world({ bots: [madeUp('community', 'Community Bot', { ...over, list: { devSite: undefined, ...list } })] });
      if (envFails) manager.failNext('GET /api/bots/community/env', { error: 'the disk is full' });
      const w = await home(size, manager, 'keys', envFails ? "Can't read its settings." : undefined);
      const said = () => right(w).join(' ').replace(/\s+/g, ' ');
      expect(said(), `${size}`).toContain(START + why);
      expect(w.text()).not.toContain('Nothing needs doing.');
      w.program.terminal.input.write('v');
      await w.see('What Community Bot needs');
      expect(w.program.terminal.lines().map((l) => l.replace(/^\||\|$/g, '')).join(' ').replace(/\s+/g, ' '), `${size}`).toContain(START + why);
      expect(w.text()).not.toContain('Nothing needs doing.');
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('says beside a need that the state is not known, and asks no update of a bot that was never built', async () => {
    let w = await home(BIG, world({ bots: [madeUp('community', 'Community Bot', { list: { statusCheckedAt: null } })] }));
    expect(w.text()).toContain('Needs doing: its dev site is off.');
    expect(w.text()).toContain("Can't confirm that nothing else needs doing: the manager can't say whether it runs.");
    await endPrograms();
    w = await home(BIG, world({ bots: [madeUp('community', 'Community Bot', { status: 'stopped', list: { devSite: undefined, lastBuiltCommit: null, hasBeenStarted: false, updateCantConfirm: 'x' } })] }));
    expect(w.text()).toContain('It is stopped.');
    expect(w.text()).toContain('not built yet');
    expect(w.text()).not.toContain("Can't confirm");
  });

  it('does not say that nothing needs doing while a work runs or when the file with the settings is damaged, on the home and on the page', async () => {
    const OLD = new Date(Date.now() - 200_000).toISOString();
    const cases: Array<[why: string, over: Partial<MadeUpBot>]> = [
      ['the file with its settings is damaged, so values may be missing.', { envAnswer: { storeBroken: true, missing: [] } }],
      ['the work on it has not ended (being removed now).', { list: { statusCheckedAt: OLD, activeOp: 'delete' } }],
      ['the work on it has not ended (busy with its data).', { list: { activeOp: 'replication' } }],
    ];
    for (const size of SIZES) for (const [why, over] of cases) {
      const w = await home(size, world({ bots: [madeUp('community', 'Community Bot', { ...over, list: { devSite: undefined, ...over.list } })] }));
      expect(right(w).join(' ').replace(/\s+/g, ' '), `${size}`).toContain(`Can't confirm that nothing needs doing: ${why}`);
      expect(w.text()).not.toContain('Nothing needs doing.');
      w.program.terminal.input.write('v');
      await w.see('What Community Bot needs');
      expect(w.program.terminal.lines().map((l) => l.replace(/^\||\|$/g, '')).join(' ').replace(/\s+/g, ' '), `${size}`).toContain(`Can't confirm that nothing needs doing: ${why}`);
      expect(w.text()).not.toContain('Nothing needs doing.');
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('says that nothing needs doing only when each answer that it rests on says so', () => {
    const env = { tokenVarName: 'TOKEN', missing: [], undecryptable: [], storeBroken: false, vars: [{ key: 'TOKEN', required: true, sensitive: true, isSet: true }] };
    const files = { files: [], storeBroken: false };
    const NOTHING = { text: 'Nothing needs doing.', style: 'good' };
    const said = (list: Record<string, unknown> = {}, envOver: object | null = {}, filesOver: object | null = {}, over: Partial<MadeUpBot> = {}, listRead = true) => {
      const bot = listed(madeUp('a', 'A', { ...over, list: { devSite: undefined, ...list } }));
      const [settings, config] = [envOver ? { ...env, ...envOver } : undefined, filesOver ? { ...files, ...filesOver } : undefined];
      return nothingNeedsDoing({ bot, now: Date.now(), listRead, needs: needsOf(bot, Date.now(), times, settings && lackingOf(settings, config)), env: settings, config, envAt: Date.now(), configAt: Date.now() });
    };
    const why = (...given: Parameters<typeof said>) => said(...given)?.text.replace(/^Can't confirm that nothing (else )?needs doing: /, '');
    const STRANGE = 'the manager gave an answer about it that this program does not know.';
    const cantSay = (what: string) => `the manager can't say whether ${what}.`;
    const optional = { key: 'A', label: 'Song key' };

    expect(said()).toEqual(NOTHING);
    expect(why({}, {}, {}, {}, false)).toBe('the list of your bots could not be read.');
    expect(why({ report: { state: 'starting', at: 1 } })).toBe('it is not online yet.');
    expect(why({ report: { state: 'waiting', at: 1 } })).toBe('it waits and is not online yet.');
    expect(why({ report: { state: 'dreaming', at: 1 } })).toBe(STRANGE);
    // A need stands in the list, and nothing else is open.
    expect(said({ report: { state: 'held', at: 1 } })).toBeNull();
    expect(said({ report: undefined }, {}, {}, { status: 'stopped' })).toBeNull();
    expect(why({ status: 'frozen' })).toBe('its state is "frozen", which this program does not know.');
    for (const status of ['starting', 'stopping', 'building']) expect(said({ status })).toEqual({ text: `Can't confirm that nothing needs doing: the work on it has not ended (${status} now).`, style: 'warn' });
    for (const field of ['activeOp', 'pendingApply', 'lane', 'cutOp', 'keptOp', 'migrate', 'maintenance', 'maintenanceDrift', 'fenceStuck', 'fleetBackup']) expect(why({ [field]: undefined }), field).toBe(STRANGE);
    for (const field of ['storeBroken', 'missing', 'undecryptable', 'vars']) expect(why({}, { [field]: undefined }), field).toBe(STRANGE);
    for (const field of ['storeBroken', 'files']) expect(why({}, {}, { [field]: undefined }), field).toBe(STRANGE);
    expect(why({ updateAvailable: undefined })).toContain("can't say whether an update waits");
    expect(why({ lane: { op: 'update' } })).toBe('the work on it has not ended (updating now).');
    expect(why({ lane: { op: 'update', ended: true } })).toBe('the manager still keeps a record of its last update.');
    expect(said({ maintenance: { state: 'running', settled: true } })).toEqual(NOTHING);
    for (const state of ['off', undefined]) expect(why({ maintenance: { state, settled: true } })).toBe(STRANGE);
    expect(why({ fleetBackup: { main: { enabled: true, lastError: 'the disk is full' } } })).toBe('its last backup failed.');
    expect(why({ fleetBackup: { main: { down: { since: 1, error: null } } } })).toBe('its database does not run.');
    expect(why({ fleetDbReplica: { copyCleared: true } })).toBe('the copy of its database on this machine was deleted and is not made again yet.');
    for (const report of [undefined, { state: null, at: 1 }]) expect(why({ report })).toBe(cantSay('it is online'));

    expect(why({}, null, null)).toBe('its settings could not be read.');
    for (const broken of [null, { storeBroken: true }]) expect(why({}, {}, broken)).toBe('its settings files could not be read.');
    expect(why({}, { tokenVarName: undefined })).toBe("the manager doesn't know which settings it needs.");
    expect(why({}, { vars: [...env.vars, { ...optional, required: true }, { key: 'B', required: true }] })).toBe('no value is saved for its Song key, and 1 other setting too.');
    expect(why({}, { vars: [...env.vars, { ...optional, requiredWhen: { key: 'M', equals: 'on' } }, { key: 'M', value: 'on' }] })).toBe('no value is saved for its Song key.');
    for (const v of [optional, { ...optional, required: true, value: 'x' }, { ...optional, required: true, inactive: 'Not here' }, { ...optional, required: true, showWhen: { key: 'M', equals: 'on' } }]) expect(said({}, { vars: [...env.vars, v] })).toEqual(NOTHING);
    expect(said({}, { missing: ['TOKEN'], vars: [{ key: 'TOKEN', required: true, sensitive: true, isSet: false }] })).toBeNull();

    expect(why({ lastBuiltCommit: null })).toBe(cantSay('an update waits'));
    // The manager looks for no newer version of an image.
    expect(why({ lastBuiltCommit: null, sourceType: 'docker-image' })).toBe(cantSay('an update waits'));
    expect(why({ fleetBackup: { main: { listError: 'the disk is full' } } })).toBe(cantSay('its backups work'));
    for (const devSite of [{ place: 'served', missing: [], unread: 'x' }, { place: null, missing: [] }]) {
      expect(why({ devSite })).toBe(cantSay('its dev site is on'));
      expect(said({ devSite, devSiteChoice: 'none' })).toEqual(NOTHING);
    }
    expect(said({ devSite: { place: 'no-web-pages', missing: [] } })).toEqual(NOTHING);
    for (const list of [{ migrate: { phase: 'following' } }, { fleetDbReplicaSeed: { phase: 'seeding' } }]) expect(why(list)).toBe('the work on it has not ended (busy with its data).');
    expect(said({ migrate: { phase: 'waiting' } })).toBeNull();
    // A stopped copy is a need, and no work that goes on.
    expect(said({ fleetDbReplicaSeed: { phase: 'seeding', parked: true, lastError: 'x' } })).toBeNull();
    expect([said({ activeOp: 'stop' })!.style, said({ activeOp: 'stop' }, null)!.style, said({ activeOp: 'stop', updateCantConfirm: 'x' })!.style]).toEqual(['accent', 'warn', 'warn']);
  });

  it('does not say that nothing needs doing of a bot between two states, in one that is not known or with no report, on the home and on the page', async () => {
    const cases: Array<[why: string, list: Record<string, unknown>]> = [
      ...['starting', 'stopping', 'building'].map((status): [string, Record<string, unknown>] => [`the work on it has not ended (${status} now).`, { status, activeOp: null }]),
      ['its state is "frozen", which this program does not know.', { status: 'frozen' }],
      ["the manager can't say whether it is online.", { report: undefined }],
      ["the manager can't say whether it is online.", { report: { state: null, at: 1 } }],
    ];
    for (const size of SIZES) for (const [why, list] of cases) {
      const w = await home(size, world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined, ...list } })] }));
      const START = "Can't confirm that nothing needs doing: ";
      expect(right(w).join(' ').replace(/\s+/g, ' '), `${size}`).toContain(START + why);
      expect(w.text()).not.toContain('Nothing needs doing.');
      w.program.terminal.input.write('v');
      await w.see('What Community Bot needs');
      expect(w.program.terminal.lines().map((l) => l.replace(/^\||\|$/g, '')).join(' ').replace(/\s+/g, ' '), `${size}`).toContain(START + why);
      expect(w.text()).not.toContain('Nothing needs doing.');
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('says of a copy that is being made that the work goes on, and of one that stopped that it needs somebody', async () => {
    const seed = { purpose: 'reseed-standby', phase: 'seeding', startedAt: 1 };
    const texts = (list: Record<string, unknown>) => needsOf(listed(madeUp('a', 'A', { list: { devSite: undefined, ...list } })), Date.now(), times).map((n) => n.text);
    expect(texts({ fleetDbReplicaSeed: seed })).toEqual([]);
    expect(texts({ fleetDbReplicaSeed: { ...seed, parked: true, lastError: 'the main did not answer' } })).toEqual(['re-seeding the standby stopped during seeding: the main did not answer.']);
    expect(texts({ fleetDbReplicaSeed: { ...seed, auto: true, rebuildCause: 'slot', parked: true } })).toEqual(['rebuilding the copy (the main no longer kept its place) stopped during seeding.']);
    for (const size of SIZES) {
      const run = async (list: Record<string, unknown>) => {
        const w = await home(size, world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined, ...list } })] }));
        const text = right(w).join(' ').replace(/\s+/g, ' ');
        expect(w.text()).not.toContain('Nothing needs doing.');
        expect(w.ui.problems).toEqual([]);
        await endPrograms();
        return text;
      };
      expect(await run({ fleetDbReplicaSeed: seed })).toContain("Can't confirm that nothing needs doing: the work on it has not ended (busy with its data).");
      const parked = await run({ fleetDbReplicaSeed: { ...seed, parked: true, lastError: 'the main did not answer' } });
      expect(parked).toContain('Needs doing: re-seeding the standby stopped during seeding: the main did not answer.');
      expect(parked).not.toContain('has not ended');
    }
  });

  it('says in the words of the manager that the live copy needs somebody, once for each trouble', async () => {
    const HELD = "The live database copy on this-pc needs a rebuild from the main, and it was not rebuilt automatically: the main changed. Open that machine's manager to press Re-seed.";
    const STOPPED = 'A Re-seed of the live database copy on this-pc stopped after the old copy was deleted: the disk is full. That machine holds no copy of the database until a Re-seed in its manager finishes.';
    const alert = (text: string) => ({ text, since: 1, dm: 'sent' });
    const texts = (list: Record<string, unknown>) => needsOf(listed(madeUp('a', 'A', { list: { devSite: undefined, ...list } })), Date.now(), times).map((n) => n.text);
    const low = (text: string) => text[0].toLowerCase() + text.slice(1);
    expect(texts({ fleetCopyAlerts: { held: alert(HELD) } })).toEqual([low(HELD)]);
    expect(texts({ fleetCopyAlerts: { stopped: alert(STOPPED) } })).toEqual([low(STOPPED)]);
    expect(texts({ fleetCopyAlerts: { rebuilt: alert('It was rebuilt.') } })).toEqual([]);
    const parked = { purpose: 'reseed-standby', phase: 'seeding', parked: true, lastError: 'the disk is full' };
    expect(texts({ fleetCopyAlerts: { stopped: alert(STOPPED) }, fleetDbReplicaSeed: parked })).toEqual([low(STOPPED)]);
    expect(texts({ fleetCopyAlerts: { held: alert(HELD) }, fleetDbReplicaSeed: parked })).toHaveLength(2);
    for (const size of SIZES) for (const [key, text] of [['held', HELD], ['stopped', STOPPED]]) {
      const w = await home(size, world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined, fleetCopyAlerts: { [key]: alert(text) } } })] }));
      expect(right(w).join(' ').replace(/\s+/g, ' ')).toContain(`Needs doing: ${low(text).slice(0, 80)}`);
      expect(w.text()).not.toContain('Nothing needs doing.');
      w.program.terminal.input.write('v');
      await w.see('What Community Bot needs');
      expect(w.program.terminal.lines().map((l) => l.replace(/^\||\|$/g, '')).join(' ').replace(/\s+/g, ' ')).toContain(text);
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('does not go on with an old answer about the settings when a newer read never ends', async () => {
    const real = globalThis.setTimeout as (...given: unknown[]) => NodeJS.Timeout;
    const limits: number[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...given: unknown[]) => {
      if (ms === 30_000) limits.push(ms);
      return real(run, ms === 30_000 ? 700 : ms, ...given);
    }) as typeof setTimeout);
    for (const [what, why, row] of [['env', 'its settings could not be read.', 'the manager did not answer within 30 s'], ['config', 'its settings files could not be read.', "Can't read its settings files."]]) {
      const manager = world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined } }), madeUp('other', 'Other Bot', { list: { devSite: undefined } })] });
      const w = await home(BIG, manager);
      expect(w.text()).toContain('Nothing needs doing.');
      await w.key('down');
      await w.see('- Other Bot -');
      const asked = manager.count('GET', `/api/bots/community/${what}`);
      manager.failNext(`GET /api/bots/community/${what}`, 'hangs');
      await w.key('up');
      await pollUntil(() => manager.count('GET', `/api/bots/community/${what}`) > asked);
      await w.see(`Can't confirm that nothing needs doing: ${why}`);
      expect(w.text()).not.toContain('Nothing needs doing.');
      expect(w.text()).toContain(row);
      await endPrograms();
    }
    expect(limits.length).toBeGreaterThan(0);
  });

  it('reads the settings and the settings files of the bot that stays chosen again before they are too old', async () => {
    let ahead = 0;
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
    for (const [what, damage, why] of [
      ['env', { envAnswer: { storeBroken: true, missing: [] } }, 'the file with its settings is damaged, so values may be missing.'], ['config', { filesAnswer: { storeBroken: true } }, 'its settings files could not be read.'],
    ] as Array<[string, Partial<MadeUpBot>, string]>) {
      ahead = 0;
      const manager = world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined } })] });
      const w = await home(BIG, manager);
      expect(w.text()).toContain('Nothing needs doing.');
      const asked = manager.count('GET', `/api/bots/community/${what}`);
      Object.assign(manager.bot('community'), damage);
      ahead = 40_000;
      await w.program.session.refresh();
      await tick(100);
      expect(manager.count('GET', `/api/bots/community/${what}`)).toBe(asked);
      ahead = 65_000;
      await w.program.session.refresh();
      await w.program.until(() => flat(w).includes(`Can't confirm that nothing needs doing: ${why}`));
      expect(manager.count('GET', `/api/bots/community/${what}`)).toBe(asked + 1);
      expect(w.text()).not.toContain('Nothing needs doing.');
      await endPrograms();
    }
  });

  it('does not rest on an answer about the settings that is too old, also when the bot changed twice while the manager did not answer', async () => {
    let ahead = 0;
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
    for (const [what, why] of [['env', 'its settings were last read more than 90 s ago.'], ['config', 'its settings files were last read more than 90 s ago.']]) {
      ahead = 0;
      const manager = world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined } })] });
      const w = await home(BIG, manager);
      const path = `/api/bots/community/${what}`;
      const { main } = (manager.bot('community').list as { fleetBackup: { main: Record<string, unknown> } }).fleetBackup;
      const change = async (file: string) => {
        const asked = manager.count('GET', path);
        manager.failNext(`GET ${path}`, 'hangs');
        main.lastFile = file;
        await w.program.session.refresh();
        await pollUntil(() => manager.count('GET', path) > asked);
      };
      ahead = 25_000;
      await change('one.dump');
      ahead = 50_000;
      await change('two.dump');
      await tick(100);
      await w.settle();
      expect(w.text()).toContain('Nothing needs doing.');
      ahead = 95_000;
      await w.program.session.refresh();
      await w.program.until(() => flat(w).includes(`Can't confirm that nothing needs doing: ${why}`));
      expect(w.text()).not.toContain('Nothing needs doing.');
      await endPrograms();
    }
  });

  it('looks at the age of what it shows also when no list comes', async () => {
    let ahead = 0;
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
    const manager = world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined } })] });
    const w = await home(BIG, manager);
    expect(w.text()).toContain('Nothing needs doing.');
    manager.failNext('GET /api/bots', 'hangs');
    void w.program.session.refresh();
    await pollUntil(() => manager.requests.at(-1)?.path === '/api/bots');
    ahead = 95_000;
    await w.program.until(() => flat(w).includes("the manager can't say whether it runs"));
    expect(w.text()).not.toContain('Nothing needs doing.');
  });

  it('says on the home and on the page that a Disable of replication did not finish, and that the bot did not confirm its new list', async () => {
    const cases: Array<[text: string, list: Record<string, unknown>]> = [
      ['a Disable of replication started on 2026-12-27 09:00 did not finish: some of its steps may already have run', { fleetDb: { replication: { publicHost: 'h', hostPort: 5433, slotWalKeepMb: 1024, disablingSince: '2026-12-27T09:00:00Z' } } }],
      ["the manager can't confirm that the running bot took its new database list (no answer); it sends the list again every minute until the bot answers.", { addressesPush: { state: 'pending', error: 'no answer', at: '2026-12-27T09:00:00Z' } }],
    ];
    for (const size of SIZES) for (const [text, list] of cases) {
      const w = await home(size, world({ bots: [madeUp('community', 'Community Bot', { list: { devSite: undefined, ...list } })] }));
      expect(flat(w), `${size}`).toContain(`Needs doing: ${text.slice(0, 80)}`);
      expect(w.text()).not.toContain('Nothing needs doing.');
      w.program.terminal.input.write('v');
      await w.see('What Community Bot needs');
      expect(w.program.terminal.lines().map((l) => l.replace(/^\||\|$/g, '')).join(' ').replace(/\s+/g, ' ')).toContain(text.slice(1));
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('names as many reasons as the home has room for, and all of them on the page', async () => {
    const list = { activeOp: 'replication', updateCantConfirm: 'x', devSite: { place: 'served', missing: [], unread: 'x' }, fleetBackup: { enabled: true, main: { listError: 'x' } } };
    const envAnswer = { storeBroken: true };
    const work = 'the file with its settings is damaged, so values may be missing, ';
    let w = await home(SMALL, world({ bots: [madeUp('community', 'Community Bot', { envAnswer, filesAnswer: { storeBroken: true }, list })] }));
    const said = () => right(w).join(' ').replace(/\s+/g, ' ');
    expect(said()).toContain(`nothing needs doing: ${work}its settings files could not be read, the work on it has not ended (busy with its data), and 3 more reasons (V).`);
    expect(w.ui.problems).toEqual([]);
    w.program.terminal.input.write('v');
    await w.see('What Community Bot needs');
    expect(w.program.terminal.lines().map((l) => l.replace(/^\||\|$/g, '')).join(' ').replace(/\s+/g, ' ')).toContain("and the manager can't say whether an update waits, whether its backups work or whether its dev site is on.");
    expect(w.ui.problems).toEqual([]);
    await endPrograms();
    w = await home(SMALL, world({ bots: [madeUp('community', 'Community Bot', { envAnswer, pendingApply: true, list: { ...list, activeOp: null } })] }));
    expect(said()).toContain(`nothing else needs doing: ${work}the manager can't say whether an update waits, and 2 more reasons (V).`);
    expect(w.ui.problems).toEqual([]);
  });

  it('says of every stored value and settings file that can no longer be read that it has to be entered again', () => {
    const env = { tokenVarName: 'TOKEN', missing: [], undecryptable: [], vars: [{ key: 'TOKEN' }, { key: 'DEVS', undecryptable: true }] };
    const file = { path: '/app/config/welcome.json', bodyUndecryptable: true };
    expect(lackingOf(env, { files: [file, { ...file, path: 'off.json', enabled: false }, { ...file, path: 'unused.json', inactive: 'x' }, { path: 'fine.json' }] })).toEqual({ missing: [], lost: ['Admins', 'welcome.json'] });
  });

  it('says of a stopped bot whose containers still run that a part of it runs, with Stop', async () => {
    for (const size of SIZES) {
      const w = await home(size, world({ bots: [madeUp('community', 'Community Bot', { status: 'stopped', list: { devSite: undefined, containersLive: ['app'] } })] }));
      expect(right(w).join(' ').replace(/\s+/g, ' ')).toContain('It is stopped, but a part of it still runs. [ Stop (X) ]');
      expect(keysOf(w).filter((k) => k === 'x')).toHaveLength(1);
      expect(w.text()).not.toContain('Nothing needs doing.');
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });
});

/** One bot for each item of the top line, in the order of the plan, the later ones true for each as well. */
const TROUBLE: Array<[text: RegExp, key: string | null, list: Record<string, unknown>, over?: Partial<MadeUpBot>]> = [
  [/^the move of its data waits for you/, null, { migrate: { phase: 'waiting', text: 'the copy was refused' } }],
  [/^its database does not run/, null, { fleetBackup: { enabled: true, main: { alerts: { down: { text: 'x' }, dumps: { text: 'y' } }, failingSince: Date.UTC(2026, 11, 27), lastError: 'the disk is full', down: { since: 1, error: 'no such volume' } } } }],
  [/^its last update did not finish/, 't', { lane: { op: 'update', interrupted: true } }],
  [/^its Discord token is missing/, 'f', {}, { missing: ['DISCORD_TOKEN'] }],
  [/^a saved change waits for a restart/, 'e', {}, { pendingApply: true }],
  [/^no backup has worked since 2026-12-27 00:00: the disk is full/, 'b', { fleetBackup: { enabled: true, main: { alerts: { dumps: { text: 'y' } }, failingSince: Date.UTC(2026, 11, 27), lastError: 'the disk is full' } } }],
  [/^it is in maintenance/, 's', { maintenance: { state: 'maintenance', settled: true } }],
  [/^an update waits: 3 changes/, 'u', { behindBy: 3 }, { updateAvailable: true }],
  [/^one module collection of the first form is not in the bot yet/, null, { firstRepos: [{ id: 'r', name: 'quiz-pack', url: 'u', branch: 'main' }] }],
  [/^its dev site is off/, 'd', {}],
];
/** A bot that has the item with this number and every later one. */
const troubled = (from: number): MadeUpBot => {
  const items = TROUBLE.slice(from).reverse();
  return madeUp('community', 'Community Bot', { ...Object.assign({}, ...items.map(([, , , over]) => over)), list: Object.assign({}, ...items.map(([, , list]) => list)) });
};
const listed = (bot: MadeUpBot): Bot => ({
  id: bot.id, displayName: bot.displayName, status: bot.status, pendingApply: bot.pendingApply, updateAvailable: bot.updateAvailable, sourceType: 'git', activeOp: null, statusCheckedAt: new Date().toISOString(),
  report: { state: 'online', at: Date.now() }, ...bot.list,
});
const times = timesIn('UTC');

describe('m10-11 every marker that the manager sends with a bot', () => {
  const AT = '2026-12-27T09:00:00Z';
  const MS = Date.parse(AT);
  const env = { tokenVarName: 'TOKEN', valid: true, missing: [], undecryptable: [], storeBroken: false, corruptCopies: [], secretKeyProblem: null, vars: [{ key: 'TOKEN', required: true, sensitive: true, isSet: true }] };
  const files = { files: [], storeBroken: false, corruptCopies: [], secretKeyProblem: null };
  const judge = (list: Record<string, unknown>, envOver = {}, filesOver = {}) => {
    const bot = listed(madeUp('a', 'A', { list: { devSite: undefined, ...list } }));
    const [settings, config] = [{ ...env, ...envOver }, { ...files, ...filesOver }];
    const needs = needsOf(bot, Date.now(), times, lackingOf(settings, config));
    return { needs: needs.map((n) => n.text), said: nothingNeedsDoing({ bot, now: Date.now(), listRead: true, needs, env: settings, config, envAt: Date.now(), configAt: Date.now() })?.text };
  };
  const main = (over: object) => ({ fleetBackup: { enabled: true, scoped: true, main: { family: 'main', enabled: true, hour: 4, lastFile: 'x.dump', lastAt: MS, ...over } } });
  const copy = { copyCleared: false, primaryHost: 'far', primaryPort: 5432 };
  const joined = { host: 'far', port: 5432, machine: 'far-pc' };
  const order = { state: 'running', settled: true, hook: 'confirmed', login: 'open', savedByBot: 'running' };
  const JOIN = "press Join with the current main's join code on the Database screen.";

  const NEEDS: Array<[marker: string, list: Record<string, unknown>, text: string]> = [
    ['replication.disablingSince', { fleetDb: { replication: { slotWalKeepMb: 1, disablingSince: AT } } }, "a Disable of replication started on 2026-12-27 09:00 did not finish: some of its steps may already have run (the join login and the machines' logins may be closed, the copies' slots dropped). Press Disable replication to finish it."],
    ['replication without slotWalKeepMb', { fleetDb: { replication: {} } }, 'setting up its database for copies on other machines did not finish, so a new machine may not be able to join it.'],
    ['fleetDb.retiringAt', { fleetDb: { retiringAt: AT } }, 'a removal of this database began on 2026-12-27 09:00 and has not finished.'],
    ['fleetDb.noStart', { fleetDb: { noStart: true } }, 'this database could not start when a restore set it aside.'],
    ['fleetDb.keptPlain', { fleetDb: { keptPlain: ['1.2.3.4'] } }, 'the database keeps admitting connections without TLS from 1 address(es) that the bot may still use on its old URL, until a start finds none of them connected that way.'],
    ['replication.keptPlain', { fleetDb: { replication: { slotWalKeepMb: 1, keptPlain: ['1.2.3.4', '1.2.3.5'] } } }, 'the database keeps admitting connections without TLS from 2 address(es) that the bot may still use on its old URL, until a start finds none of them connected that way.'],
    ['handover stopped', { fleetDb: { handover: { mode: 'stream', phase: 'stopped', machine: 'far-pc', at: AT } } }, 'handed over to far-pc on 2026-12-27 09:00 UTC. This machine rejoins as its copy once far-pc is the main; last check: not checked yet.'],
    ['handover of a push, done', { fleetDb: { handover: { mode: 'push', phase: 'done', machine: 'far-pc' } } }, 'a move is recorded: a push to far-pc.'],
    ['handover of a file, done', { fleetDb: { handover: { mode: 'file', phase: 'done' } } }, 'a move is recorded: a backup made for a move.'],
    ['handover.lastError', { fleetDb: { handover: { mode: 'push', phase: 'stopped', lastError: 'The push stopped: no room.' } } }, 'the push stopped: no room.'],
    ['handover.rejoinError', { fleetDb: { handover: { mode: 'push', phase: 'done', machine: 'far-pc', rejoinOwed: true, rejoinError: 'Rebuilding this machine stopped: no room.' } } }, 'rebuilding this machine stopped: no room.'],
    ['handover.rejoinOwed', { fleetDb: { handover: { mode: 'push', phase: 'done', machine: 'far-pc', rejoinOwed: true } } }, 'the rebuild of this machine as a copy of far-pc has not started. The manager tries it once 30 minutes have passed since the push finished, or press Rejoin as a copy.'],
    ['fleetDb.receive', { fleetDb: { receive: { expiresAt: AT } } }, 'waiting for a push until 2026-12-27 09:00 UTC.'],
    ['replacedBy.blockError', { fleetDb: { replacedBy: { machine: 'far-pc', blockError: 'no answer' } } }, 'the login could not be blocked (no answer); the manager tries again every 5 minutes.'],
    ['replacedBy.off failed', { fleetDb: { replacedBy: { machine: 'far-pc', off: { state: 'failed', error: 'no answer' } } } }, "the manager could not put the bot in Off yet (no answer); it tries again every minute, and the bot's database login stays blocked."],
    ['replacedBy.off held', { fleetDb: { replacedBy: { machine: 'far-pc', off: { state: 'held', held: { state: 'no', guilds: 2, files: 1 } } } } }, 'the bot runs in Maintenance here with its login blocked: it reports 2 guild(s) and 1 file(s) of changes it could not save, and Off would drop them. The manager asks it again every 5 minutes and puts it in Off once nothing is left.'],
    ['replacedBy.off held, unknown', { fleetDb: { replacedBy: { machine: 'far-pc', off: { state: 'held' } } } }, 'the bot runs in Maintenance here with its login blocked: it could not confirm that it saved every change it holds, and Off would drop what it holds. The manager asks it again every 5 minutes and puts it in Off once it confirms.'],
    ['replacedBy.off with no answer', { fleetDb: { replacedBy: { machine: 'far-pc', off: { state: 'off' } } } }, "the bot is Off here. Its build has no maintenance hook, so the manager can't confirm whether it held changes it could not save; any it held were dropped at the stop."],
    ['replacedBy.dm failed', { fleetDb: { replacedBy: { machine: 'far-pc', dm: { state: 'failed', error: 'no answer' } } } }, 'the message to the owner was not posted (no answer); the manager tries again every hour.'],
    ['mainConflict.blockError', { fleetDb: { mainConflict: { machine: 'far-pc', blockError: 'no answer' } } }, "the bot's login here could not be blocked (no answer), so bots may still write to this database."],
    ['mainConflict.dm unknown', { fleetDb: { mainConflict: { machine: 'far-pc', dm: { state: 'unknown' } } } }, "whether the message to the owner was posted can't be confirmed (no reason given); the manager sends it again within an hour, and the bot drops a repeat."],
    ['mainConflict.dm unsupported', { fleetDb: { mainConflict: { machine: 'far-pc', dm: { state: 'unsupported' } } } }, "this bot's build cannot message the owner, so the owner was not told."],
    ['switchNotice.waiting', { fleetDb: { switchNotice: { generation: 2, state: 'pending', waiting: true } } }, 'the switch notice waits until the bot runs and its state is Running.'],
    ['switchNotice pending', { fleetDb: { switchNotice: { generation: 2, state: 'pending' } } }, 'the switch notice for generation 2 is not sent yet (not tried yet).'],
    ['switchNotice refused', { fleetDb: { switchNotice: { generation: 2, state: 'refused', error: 'no owner' } } }, 'the bot did not post the switch notice for generation 2 (no owner).'],
    ['switchNotice unknown', { fleetDb: { switchNotice: { generation: 2, state: 'unknown', error: 'no answer' } } }, "whether the switch notice for generation 2 was posted can't be confirmed (no answer)."],
    ['switchNotice unsupported', { fleetDb: { switchNotice: { generation: 2, state: 'unsupported' } } }, "this bot's build has no switch-notice hook, so the owner got no message about this switch."],
    ['switchNotice.tie', { fleetDb: { switchNotice: { generation: 2, state: 'sent', tie: true, triedAt: MS, error: 'Two machines are the main.' } } }, 'the bot answered the request for a switch notice for generation 2 on 2026-12-27 09:00: Two machines are the main.'],
    ['switchNotice.channel failed', { fleetDb: { switchNotice: { generation: 2, state: 'sent', channel: 'failed', triedAt: MS, note: 'The channel took no copy' } } }, 'the owner was sent a switch notice for generation 2 on 2026-12-27 09:00. The channel took no copy.'],
    ['formerMain.checkError cert', { fleetDb: { formerMain: { machine: 'far-pc', checkError: { kind: 'cert', reason: 'another key' } } } }, "the manager can't check the old main far-pc any more: it shows another certificate than the join code kept here (another key), as it does after it was rebuilt as a copy or its certificate was replaced. If far-pc runs again as a main, choose Off for the bot in its manager."],
    ['formerMain.checkError code', { fleetDb: { formerMain: { machine: 'far-pc', checkError: { kind: 'code', reason: 'x' } } } }, "the manager can't check the old main far-pc: the join code kept from it does not read (it no longer decrypts or decodes). If far-pc runs again as a main, choose Off for the bot in its manager."],
    ['fleetDbReplica.takeover', { fleetDbReplica: { ...copy, takeover: {} } }, 'the move of its main database did not finish.'],
    ['fleetDbReplica with no join', { fleetDb: null, fleetDbReplica: copy }, `this machine holds a live copy of far:5432's database and no join code, so the manager has no database list for the bot and does not start it; ${JOIN}`],
    ['fleetDbReplica.autoRebuildHeldAt', { fleetDbReplica: { ...copy, autoRebuildHeldAt: AT } }, 'automatic rebuilding is off for this copy since a rebuild was cancelled or dismissed on 2026-12-27.'],
    ['fleetDbReplica.rebuildDumps', { fleetDbReplica: { ...copy, rebuildDumps: [MS, MS + 1, MS + 2] } }, '3 automatic rebuilds took a safety dump of this copy since 2026-12-27, and no more start until a Re-seed in its manager.'],
    ['fleetJoin.pending', { fleetJoin: { ...joined, pending: { since: AT, error: 'no answer.' } } }, `this machine's own database was replaced by the one on far-pc (far:5432), and the bot's database list is not written yet (no answer), so the bot does not start; ${JOIN}`],
    ['fleetJoin.addressesError', { fleetJoin: { ...joined, addressesError: 'The list of the other databases could not be read from the main (no answer)' } }, 'the list of the other databases could not be read from the main (no answer).'],
    ['fleetJoin.readFrom', { fleetJoin: { ...joined, addressesReadAt: MS, readFrom: { host: 'new', port: 1, machine: 'new-pc' } } }, "the list of the databases was last read from new-pc (new:1) on 2026-12-27 09:00, which answered as the main. The join code still names far:5432; Join with the current main's join code changes that."],
    ['fleetJoin.readFrom, same address', { fleetJoin: { ...joined, addressesReadAt: MS, readFrom: joined } }, "the list of the databases was last read from far:5432 on 2026-12-27 09:00, which answered as the main with another certificate than the join code names. Join with the current main's join code changes the code."],
    ['addressesPush pending', { addressesPush: { state: 'pending', error: 'no answer', at: AT } }, "the manager can't confirm that the running bot took its new database list (no answer); it sends the list again every minute until the bot answers."],
    ['addressesPush refused', { addressesPush: { state: 'refused', error: 'a bad address', at: AT } }, 'the bot refused its new database list (a bad address); it uses the list from its next start (Apply or Restart on the bot screen).'],
    ['addressesPush unsupported', { addressesPush: { state: 'unsupported', at: AT }, lastStartAt: MS - 1 }, "this bot's build does not take a new database list while it runs, so it uses the list from its next start (Apply or Restart on the bot screen)."],
    ['fleetDbPinsWarning', { fleetDbPinsWarning: 'The database env pins could not be removed from x.yml' }, 'the database env pins could not be removed from x.yml.'],
    ['fleetRestoreError', { fleetRestoreError: { text: 'no room' } }, 'its last restore did not finish: no room.'],
    ['fleetFenceStuck', { fleetFenceStuck: { db: { text: 'a fence was left' } } }, 'its database takes no changes: a fence was left.'],
    ['fleetBackupAlerts', { fleetBackupAlerts: { 'copy:test': { since: MS, dm: 'sent' } } }, 'its newest backup was tried out and does not work.'],
    ['fleetBackup.scoped false', { fleetBackup: { enabled: true, scoped: false } }, 'scheduled dumps are skipped: the stored database URL does not point at the database this manager provisioned.'],
    ['fleetBackup.scoped null', { fleetBackup: { enabled: true, scoped: null } }, 'scheduled dumps are paused: the stored database URL could not be read, so its scope cannot be checked.'],
    ['skip kept', main({ skip: 'kept' }), "backups wait until this bot's Start on a new database or Put back finishes."],
    ['skip aside', main({ skip: 'aside' }), "backups wait until a dump is restored into the new database, which does not hold the bot's data yet."],
    ['skip notice', main({ skip: 'notice' }), 'backups wait while the notice of the last restore stands: restore a dump again, or dismiss the notice to keep the database as it is now.'],
    ['paused', main({ paused: true }), 'the database container is not running, so no backup is taken; nothing can change in it while it is stopped.'],
    ['test.text', main({ test: { file: 'x.dump', result: 'passed', finishedAt: MS, tables: 2, rows: 3, text: '; the throwaway volume could not be removed' } }), 'test restore of x.dump passed at 2026-12-27 09:00: 2 tables and 3 rows matched the counts recorded when it was taken; the throwaway volume could not be removed.'],
    ['alert dm failed', main({ alerts: { test: { since: MS, dm: 'failed', dmError: 'no answer' } } }), 'the owner could not be messaged: no answer.'],
    ['alert dm unknown', { fleetCopyAlerts: { held: { text: 'x', since: MS, dm: 'unknown', dmError: 'no answer' } } }, "whether the owner was messaged can't be confirmed: no answer."],
    ['alert dm unsupported', main({ alerts: { test: { since: MS, dm: 'unsupported' } } }), 'the owner could not be messaged: this app has no notify-owner hook.'],
    ['rebuilt dm failed', { fleetCopyAlerts: { rebuilt: { text: 'x', since: MS, dm: 'failed', dmError: 'no answer' } } }, 'the copy was rebuilt automatically (the run started 2026-12-27 09:00). The owner could not be messaged: no answer.'],
    ['maintenance.hook not-sent', { maintenance: { ...order, hook: 'not-sent', savedByBot: null } }, 'the bot was stopped when its state was set to Running, so nothing was sent to it; its data folder says maintenance, so it boots in maintenance and leaves it when you choose Running again while it runs.'],
    ['maintenance.held', { maintenance: { ...order, held: { state: 'no', guilds: 2, files: 1 } } }, 'the bot reports changes it could not save: 2 guild(s), 1 file(s). Its log names them.'],
    ['keptLast', { keptLast: { outcome: 'failed', at: AT, text: 'Put back stopped' } }, 'kept data, last, at 2026-12-27 09:00 UTC: Put back stopped.'],
    ...['failed', 'not-online', 'went-back'].map((result): [string, Record<string, unknown>, string] => [`lastUpdate ${result}`, { lastUpdate: { result, finishedAt: AT, text: 'The update failed.' } }, 'last update: 2026-12-27 09:00 UTC: The update failed.']),
    ['devSite.next', { devSite: { place: 'served', missing: [], url: 'https://a', next: 'https://b' } }, 'dev site: its address changes to https://b at the next Build.'],
  ];

  const FACTS: Array<[marker: string, list: Record<string, unknown>, why: string]> = [
    ['fleetDb.restartOwed', { fleetDb: { restartOwed: 'the replication settings' } }, 'its next start makes its database container again (the replication settings)'],
    ['fleetDbReplica.restartOwed', { fleetDbReplica: { ...copy, restartOwed: 'the replication settings' } }, 'its next start makes its database container again (the replication settings)'],
    ['fleetDbReplicaKept.held', { fleetDbReplicaKept: [{ volume: 'v1', held: 'unknown' }] }, "the manager can't confirm what the volume v1 held when Remove replica left it"],
    ['projectVolumesUnverified', { projectVolumesUnverified: true }, 'the manager could not read a compose file of it, so its record of the volumes of this bot may lack some'],
    ['laneStoppedAt', { laneStoppedAt: AT }, 'a hand-over, a move by file or Receive stopped it, and the manager still keeps a record of that'],
    ['skipCommit', { skipCommit: 'abcdef0123' }, 'the update to abcdef0 did not end well, and the automatic update skips it'],
    ['ownerMessage.sent', { ownerMessage: { key: 'k', text: 'x', sent: false } }, "the manager can't confirm that the owner was told how its last update ended"],
    ['webUiReady', { webUiReady: false }, 'its web pages have not reported reachable yet'],
    ['dataPlace', { dataPlace: null }, "the manager can't confirm where it keeps its data"],
    ['test failed', main({ test: { result: 'failed' } }), 'its newest backup was tried out and does not work'],
    ['fleetBackupTests failed', { fleetBackupTests: { copy: { last: { result: 'failed' } } } }, 'its newest backup was tried out and does not work'],
    ['test running', main({ test: { result: 'running' } }), 'the test of its newest backup has not ended'],
    ['test interrupted', main({ test: { result: 'interrupted' } }), 'the test of its newest backup was cut short by a restart of the manager'],
    ['no backup', main({ lastFile: null, lastAt: null }), 'it has no backup yet'],
    ['lastError with backups off', main({ enabled: false, lastError: 'x' }), 'its last backup failed'],
    ['skip seed', main({ skip: 'seed' }), 'the backups of its copy wait for the end of a seed'],
    ['rebuilt dm pending', { fleetCopyAlerts: { rebuilt: { since: MS, dm: 'pending' } } }, 'a message to the owner is being sent'],
    ['maintenance.hook', { maintenance: { ...order, hook: 'unconfirmed' } }, "the manager can't confirm that it left maintenance"],
    ['maintenance.login', { maintenance: { ...order, login: 'unconfirmed' } }, "the manager can't confirm that it left maintenance"],
    ['maintenance.login blocked', { maintenance: { ...order, login: 'blocked' } }, "the manager can't confirm that it left maintenance"],
    ['maintenance.savedByBot', { maintenance: { ...order, savedByBot: 'maintenance' } }, "the manager can't confirm that it left maintenance"],
    ['maintenance.lastError', { maintenance: { ...order, lastError: 'the database is not running.' } }, 'the last change of its state ended with a warning (the database is not running)'],
    ['maintenance.hookError', { maintenance: { ...order, hookError: 'no answer' } }, 'the last change of its state ended with a warning (no answer)'],
    ['maintenance.noStart', { maintenance: { ...order, noStart: 'no volume' } }, 'the last change of its state ended with a warning (no volume)'],
    ['maintenance.fleet.verdict', { maintenance: { ...order, fleet: { verdict: { kind: 'uncovered', text: 'one bot did not save' } } } }, 'the last change of its state ended with a warning (one bot did not save)'],
    ['maintenance.fleet.orderError', { maintenance: { ...order, fleet: { orderError: { reason: 'no answer' } } } }, 'the last change of its state ended with a warning (no answer)'],
    ['maintenance.noAdmin', { maintenance: { ...order, noAdmin: true } }, "its database has no dbm_admin role, so the manager can't block the bot's login in it"],
  ];

  const GREEN = 'Nothing needs doing.';
  const work = (over: Record<string, unknown>) => ({ lastWork: { id: 'w', kind: 'start', by: 'person', outcome: 'good', text: 'x', startedAt: AT, endedAt: AT, seen: true, steps: [], log: true, ...over } });
  NEEDS.push(
    ['lastWork bad', work({ kind: 'update', outcome: 'bad' }), 'its last update failed.'],
    ['lastWork unsure', work({ kind: 'stop', outcome: 'unsure' }), "the manager can't confirm how its last stop ended."],
    ['lastWork of a kind that is not known', work({ kind: 'refit', outcome: 'bad' }), 'its last work failed.'],
    ['cutOp of a newer work than lastWork', { ...work({ kind: 'backup' }), cutOp: { op: 'start', startedAt: '2026-12-27T10:00:00Z' } }, "the manager restarted during its last start, so it can't confirm how that ended."],
  );
  FACTS.push(
    ['lastWork.waits', work({ outcome: 'unsure', waits: true }), 'it has not said since its last work that it is online'],
    ['onlineWait', { onlineWait: { id: 'w' } }, 'it has not said since its last work that it is online'],
    ['backupRunning', { backupRunning: { id: 'b', startedAt: AT } }, 'a backup of it is being made'],
    ['chain', { chain: { id: 'c', kind: 'save', step: 'one' } }, 'a work of several steps on it has not ended'],
    ['databaseUp false', { databaseUp: false }, 'its database does not run'],
    ['databaseUp restarting', { databaseUp: 'restarting' }, 'docker keeps restarting its database'],
    ['databaseUp paused', { databaseUp: 'paused' }, 'its database is paused in docker'],
    ['databaseUp null', { databaseUp: null }, "the manager can't say whether its database runs"],
  );

  it('says that the version of an unsure update may not stay up until the bot is online', () => {
    const unsure = { lastUpdate: { result: 'updated', text: 'Updated.', unsure: true } };
    expect(judge({ ...unsure, report: { state: 'starting', at: MS } }).said).toContain("the manager can't confirm that the version of its last update stays up");
    expect(judge(unsure).said).toBe(GREEN);
  });

  it('is told as a need where a present screen has words for it', () => {
    expect(judge({})).toEqual({ needs: [], said: GREEN });
    for (const [marker, list, text] of NEEDS) {
      const { needs, said } = judge(list);
      expect(needs, marker).toContain(text);
      expect(said, marker).not.toBe(GREEN);
    }
    // A Disable that did not finish is told alone.
    expect(judge({ fleetDb: { replication: { disablingSince: AT } } }).needs).toEqual([expect.stringMatching(/^a Disable of replication started/)]);
  });

  it('is told as what the manager cannot confirm where no screen has words for it', () => {
    for (const [marker, list, why] of FACTS) {
      expect(judge(list), marker).toEqual({ needs: [], said: `Can't confirm that nothing needs doing: ${why}.` });
    }
  });

  it('is told of the answers about the settings and the settings files too', () => {
    const file = { path: '/app/a.json', body: '{', enabled: true };
    const problem = 'secrets cannot be saved: the key file is damaged. Fix the key file and restart the manager.';
    expect(judge({}, { secretKeyProblem: 'the key file is damaged' }).needs).toEqual([problem]);
    expect(judge({}, {}, { secretKeyProblem: 'the key file is damaged' }).needs).toEqual([problem]);
    expect(judge({}, { corruptCopies: ['a', 'b'] }).needs).toEqual(['copies of damaged storage.json kept beside it: a, b.']);
    expect(judge({}, {}, { corruptCopies: ['a'] }).needs).toEqual(['copies of damaged configFiles.json kept beside it: a.']);
    expect(judge({}, {}, { files: [{ ...file, manifest: {}, parsed: null }] }).needs).toEqual(['a.json: the file does not parse, so its guided form is paused.']);
    for (const unused of [{ enabled: false }, { inactive: 'Not here' }]) {
      expect(judge({}, {}, { files: [{ ...file, bodyUndecryptable: true, ...unused }] })).toEqual({ needs: [], said: "Can't confirm that nothing needs doing: a.json, a settings file that is not in use, can't be read any more." });
    }
    expect(judge({}, { valid: false }).said).toBe("Can't confirm that nothing needs doing: the manager gave an answer about it that this program does not know.");
    for (const fine of [{ manifest: {}, parsed: {} }, { manifest: null, parsed: null }, { manifest: {}, parsed: null, body: ' ' }]) expect(judge({}, {}, { files: [{ ...file, ...fine }] }).said).toBe(GREEN);
  });

  it('leaves the line alone where the same records say that all ended well', () => {
    const fine: Array<Record<string, unknown>> = [
      { fleetDb: { replication: { slotWalKeepMb: 1, keptPlain: [] } } }, { fleetDb: { switchNotice: { generation: 1, state: 'not-owed' } } }, { fleetDb: { switchNotice: { generation: 2, state: 'sent', channel: 'posted', triedAt: MS } } },
      { fleetDb: { switchNotice: { generation: 2, state: 'already' } } }, { fleetDb: { formerMain: { machine: 'far-pc' } } }, { fleetDb: null, fleetDbReplica: copy, fleetJoin: joined }, { fleetDbReplica: { ...copy, rebuildDumps: [MS, MS + 1, MS + 90_000_000] } },
      { fleetDbReplicaKept: [{ volume: 'v1', held: 'standby' }] }, { addressesPush: { state: 'refused', at: AT }, lastStartAt: MS + 1 }, { fleetCopyAlerts: { rebuilt: { since: MS, dm: 'sent' } } }, main({ test: { result: 'passed' } }),
      { fleetBackup: { enabled: false, scoped: false, main: { enabled: false, paused: true, lastFile: null, skip: 'scope' } } }, { lastUpdate: { result: 'updated', text: 'Updated.' }, ownerMessage: { sent: true } },
      { migrateLast: { outcome: 'done' }, keptLast: { outcome: 'done' } },
      // How a move of the data ended is told once, in the bot's place.
      { migrateLast: { to: 'postgres', outcome: 'failed', at: AT, text: 'The copy stopped' } }, { migrateLast: { to: 'postgres', outcome: 'done', at: AT, text: 'Moved. The copy left out 2 item(s) it could not place.' } },
      { maintenance: order }, { maintenance: { ...order, hook: 'missing', login: 'not-managed', savedByBot: null, held: { state: 'yes' }, fleet: { verdict: { kind: 'confirmed', text: 'x' } } } },
      // The bot came online since, which settles how these ended.
      work({ outcome: 'bad' }), work({ kind: 'restart', outcome: 'unsure' }), work({ kind: 'update', outcome: 'unsure' }),
      // The outcome of the cut work tells of it.
      { ...work({ outcome: 'unsure' }), cutOp: { op: 'start', startedAt: AT } },
      // The manager stored that outcome at its start, so a backup that ended after it does not bring the cut work back.
      { ...work({ kind: 'backup' }), cutOp: { op: 'start', startedAt: '2026-12-27T08:00:00Z' } }, { databaseUp: null, fleetDb: null },
      { webUiReady: false, publicUrl: undefined }, { devSite: { place: 'served', missing: [], url: 'https://a', next: 'https://a' } }, { keptSets: [{ id: 'x', by: 'restore', db: { noStart: true } }] },
    ];
    for (const list of fine) expect(judge(list), JSON.stringify(list)).toEqual({ needs: [], said: GREEN });
    // What an operation has only begun is no trouble while it runs.
    expect(judge({ activeOp: 'replication', fleetDb: { retiringAt: AT, replication: { disablingSince: AT } } }).needs).toEqual([]);
  });
});

describe('m10-11 the top line', () => {
  it('names the first that holds, in the order of the plan, and lists the others after it', () => {
    TROUBLE.forEach(([text, key], i) => {
      const bot = troubled(i);
      const list = needsOf(listed(bot), Date.now(), times, { missing: bot.missing.map(() => 'Discord token'), lost: [] });
      expect(list[0].text).toMatch(text);
      expect(list[0].buttons[0]?.key ?? null).toBe(key);
      // A change that waits can leave the site of before standing, so whether it is off can't be told then.
      expect(list).toHaveLength(TROUBLE.length - i - Number(bot.pendingApply));
    });
  });

  it('says of a stopped bot that it is stopped, with Start, and does not call that something to do', async () => {
    const stopped = listed(madeUp('t', 'T', { status: 'stopped', list: { devSite: undefined } }));
    expect(needsOf(stopped, Date.now(), times)).toMatchObject([{ plain: true, text: 'It is stopped.', buttons: [{ key: 's' }] }]);
    const w = await home(BIG);
    await w.key('down');
    await w.see('It is stopped.  [ Start (S) ] [ And 1 more (V)  ]');
    expect(w.text()).toContain('Stopped, nothing is backed up until you start it');
  });

  it('does not say that a bot is not running when its state is not known', () => {
    const failed = (over: Record<string, unknown>) => needsOf(listed(madeUp('a', 'A', { list: { devSite: undefined, status: 'error', ...over } })), Date.now(), times).map((n) => n.text);
    expect(failed({})).toEqual(['it is not running, and its last start or work failed.']);
    for (const statusCheckedAt of [null, new Date(Date.now() - 200_000).toISOString()]) {
      expect(failed({ statusCheckedAt })).toEqual(["its last start or work failed or was cut off, and the manager can't confirm whether it runs."]);
    }
  });

  it('claims no dev site to turn on where the machine has no web pages, where it is not needed and where it cannot be told', () => {
    for (const list of [{ devSite: { place: 'no-web-pages', missing: [] } }, { devSiteChoice: 'none' }, { devSite: { place: 'served', missing: [], unread: 'x' } }, { devSite: { place: 'served', missing: [], url: 'https://x' } }]) {
      expect(needsOf(listed(madeUp('a', 'A', { list })), Date.now(), times)).toEqual([]);
    }
  });

  for (const size of SIZES) {
    it(`puts no key on two buttons, for each item of it and each part in use, at ${size.join(' by ')}`, async () => {
      for (let i = 0; i < TROUBLE.length; i++) {
        const w = await home(size, world({ bots: [troubled(i), madeUp('other', 'Other Bot')] }));
        await w.program.until(() => TROUBLE[i][0].test(w.text().replace(/\s*\|\n\|[^|]*\|\| /g, ' ').split('Needs doing: ')[1] ?? ''));
        for (const part of ['2', '3', '4']) {
          await w.program.terminal.input.write(part);
          await tick(40);
          await w.settle();
          const keys = keysOf(w);
          expect(keys, `${TROUBLE[i][0]} with ${part}:\n${w.text()}`).toEqual([...new Set(keys)]);
          for (const key of ['b', 'e', 'x']) expect(keys, `${TROUBLE[i][0]} with ${part}`).toContain(key);
          expect(w.ui.problems).toEqual([]);
        }
        await endPrograms();
      }
    });
  }
});

describe('m10-11 the words of a state', () => {
  const now = Date.now();
  const bot = (list: Record<string, unknown>, over: Partial<MadeUpBot> = {}) => listed(madeUp('a', 'A', { ...over, list: { devSite: undefined, ...list } }));
  const cases: Array<[Bot, left: string, line: RegExp]> = [
    [bot({}), 'running', /^Running and online, version 1a2b3c4, up to date, last backup 2026-12-27 09:00$/],
    [bot({ report: undefined }), 'running', /^Running, version/],
    [bot({ report: { state: 'starting', at: now } }), 'starting', /^Started, not online yet, /],
    [bot({ report: { state: 'waiting', detail: 'no answer from Discord', at: now } }), 'waiting', /^It runs but waits: no answer from Discord, /],
    [bot({ report: { state: 'held', detail: 'the token is wrong', at: now } }), 'needs you', /^It runs but gave up, /],
    [bot({ report: { state: null, at: now } }), 'running, not heard from', /^Running; can't confirm that it is online, /],
    [bot({ statusCheckedAt: null }), "can't confirm", /^Can't confirm whether it runs, /],
    [bot({ statusCheckedAt: new Date(now - 200_000).toISOString() }), "can't confirm", /^Can't confirm whether it runs, /],
    [bot({ maintenance: { state: 'maintenance', settled: true } }), 'in maintenance', /^In maintenance, /],
    [bot({}, { status: 'stopped' }), 'stopped', /^Stopped, nothing is backed up until you start it, /],
    [bot({ databaseUp: true, fleetBackup: { enabled: true, main: { enabled: true, lastAt: null } } }, { status: 'stopped' }), 'stopped', /^Stopped, its backups go on, .*no backup yet$/],
    // M10-12 12: what the last due dump found is up to an hour old.
    [bot({ databaseUp: true, fleetBackup: { enabled: true, main: { enabled: true, paused: true, lastAt: null } } }, { status: 'stopped' }), 'stopped', /^Stopped, its backups go on, /],
    [bot({ databaseUp: false, fleetBackup: { enabled: true, main: { enabled: true, paused: false, lastAt: null } } }, { status: 'stopped' }), 'stopped', /^Stopped, nothing is backed up until you start it, /],
    [bot({ databaseUp: true, fleetBackup: { enabled: true, copy: { enabled: true, lastAt: null } } }, { status: 'stopped' }), 'stopped', /^Stopped, its backups go on, /],
    ...[{ databaseUp: null }, { databaseUp: undefined }, { databaseUp: 'restarting' as const }, { databaseUp: 'paused' as const }, { databaseUp: true, enabled: false }, { databaseUp: true, skip: 'scope' }].map(({ databaseUp, ...main }): [Bot, string, RegExp] =>
      [bot({ databaseUp, fleetBackup: { enabled: true, main: { enabled: true, paused: true, lastAt: null, ...main } } }, { status: 'stopped' }), 'stopped', /^Stopped, version /]),
    [bot({ status: 'error' }), 'failed', /^Not running: its last start or work failed, /],
    [bot({ containersLive: ['app'] }, { status: 'stopped' }), 'partly running', /^Stopped, but a part of it still runs, /],
    [bot({ activeOp: 'update' }), 'updating now', /^Updating now, /],
    [bot({ activeOp: 'migrate' }), 'busy with its data', /^Busy with its data, /],
    [bot({ report: { state: 'starting', at: now }, onlineWait: { id: 'w' } }), 'not online yet', /^Started, not online yet, /],
    [bot({ report: { state: 'starting', at: now }, lastWork: { waits: true } }), 'not online yet', /^Started, not online yet, /],
    [bot({ backupRunning: { id: 'b' } }), 'backing up now', /^Running and online, /],
    [bot({ updateCantConfirm: 'x' }), 'running', /can't confirm whether an update waits/],
    [bot({ lastBuiltCommit: null, updateCantConfirm: 'x' }), 'running', /^Running and online, can't confirm its version, can't confirm whether an update waits, last backup/],
    [bot({ lastBuiltCommit: null, updateCantConfirm: 'x' }, { status: 'stopped' }), 'stopped', /, can't confirm its version, can't confirm whether an update waits, /],
    [bot({ lastBuiltCommit: null, hasBeenStarted: false, updateCantConfirm: 'x' }, { status: 'stopped' }), 'stopped', /start it, not built yet, last backup/],
    // A build or an update that was cut off takes the commit from the record, also of a bot that was never started.
    ...[{ lane: { op: 'update', interrupted: true } }, { lane: { op: 'build', interrupted: true } }, { cutOp: { op: 'build' } }, { cutOp: { unknown: true } }, { lastUpdate: { text: 'It failed.' } }].map((sign): [Bot, string, RegExp] =>
      [bot({ lastBuiltCommit: null, hasBeenStarted: false, updateCantConfirm: 'x', ...sign }, { status: 'stopped' }), 'stopped', /start it, can't confirm its version, can't confirm whether an update waits, /]),
    ...[{ lane: { op: 'restart', interrupted: true } }, { cutOp: { op: 'stop' } }].map((sign): [Bot, string, RegExp] =>
      [bot({ lastBuiltCommit: null, hasBeenStarted: false, updateCantConfirm: 'x', ...sign }, { status: 'stopped' }), 'stopped', /start it, not built yet, last backup/]),
    [bot({ sourceType: 'docker-image', imageRef: 'some/bot:1' }), 'running', /, image some\/bot:1/],
    [bot({}, { updateAvailable: true }), 'running, update waiting', /version 1a2b3c4, last backup/],
  ];
  it('says each state that the manager gives, on the left and in the state line', () => {
    for (const [b, left, line] of cases) {
      expect(leftWord(b, now).text).toBe(left);
      expect(stateLine(b, now, times, 200).text).toMatch(line);
    }
  });

  it('leaves out of the state line what does not fit, whole', () => {
    expect(stateLine(cases[0][0], now, times, 48).text).toBe('Running and online, version 1a2b3c4, up to date');
  });
});

describe('m10-11 the home with no bot', () => {
  it('answers in words to the keys of a bot, and to A with the form that adds one', async () => {
    const w = await home(SMALL, world({ bots: [] }));
    for (const key of ['2', '3', '4', '5', '6', '7', '8', '9', 'b', 'c', 'd', 'e', 'f', 'h', 'k', 'l', 'm', 'r', 's', 't', 'u', 'v', 'x', 'z']) {
      w.program.terminal.input.write('\t');
      await w.program.until(() => notice(w) === '');
      await tick(30);
      w.program.terminal.input.write(key);
      await w.program.until(() => notice(w) !== '');
      expect(notice(w), key).toBe('You have no bot yet. Add one with A.');
    }
    await w.press('Add a bot');
    await w.see('Address of its code');
  });
});

describe('m10-11 what a later version does', () => {
  it('is answered in words to its button and its key, and sends the manager nothing', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await w.see('+ 9 more of 2026-12-27');
    for (const [part, label, key] of [['3', 'Change it', 'c']] as const) {
      await w.key(part);
      const frames: string[] = [];
      for (const how of ['clicks', 'keys'] as How[]) {
        const by = new Walker(w.program, how);
        expect(w.buttons().find((b) => b.label === label)?.key).toBe(key);
        await by.press(label);
        await w.see(`${label}: ${LATER}`);
        // A click also gives its button the focus.
        frames.push(w.text().replace(/[<>()[\]]/g, ' '));
        await w.key('tab');
        await w.gone(LATER);
        await w.key(part);
      }
      expect(frames[0], label).toBe(frames[1]);
    }
    await w.key('3');
    await w.key('down');
    await w.press('Restore it');
    await w.see(`Restore it: ${LATER}`);
    for (const key of ['k', 'm']) {
      w.program.terminal.input.write('\t');
      await w.gone(LATER);
      w.program.terminal.input.write(key);
      await w.see(LATER);
    }
    expect([...new Set(manager.requests.map((r) => r.method))]).toEqual(['GET']);
  });

  it('answers in words to a click on the line that says when backups are made', async () => {
    const w = await home(SMALL, world(), 'clicks');
    await w.click('+ Backups');
    await w.click('When backups are made');
    await w.see(`Change it: ${LATER}`);
    expect(w.text()).toContain('Backup: When backups are made');
    await w.key('tab');
    await w.gone(LATER);
  });
});

describe('m10-11 news under the pointer', () => {
  it('takes no click for a moment after news moved the lines, so that it does not act on another line', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await w.see('newest 2026-12-27');
    const row = () => w.program.terminal.lines().findIndex((l) => l.includes('+ Activity (4)'));
    const before = row();
    expect(before).toBeGreaterThan(0);
    await tick(CLICK_HOLD_MS);
    const bot = manager.bot('community');
    bot.vars.splice(1, 4);
    bot.updateAvailable = true;
    bot.pendingApply = true;
    await w.program.session.refresh();
    await w.program.until(() => row() !== before && row() > 0);
    const click = () => w.program.terminal.input.write(`\x1b[<0;40;${row() + 1}M`);
    click();
    await w.see(MOVED_TEXT);
    expect(w.text()).toContain('+ Activity (4)');
    await tick(MOVED_HOLD_MS);
    click();
    await w.see('- Activity (4) - ');
    await w.gone('+ Activity (4)');
  });
});

describe('nm251 a click on the home right after news', () => {
  it('on the first line does not press the button of another need that became the first', async () => {
    for (const size of SIZES) {
      const manager = world();
      const w = await home(size, manager);
      await w.see('Turn on the dev site');
      const old = places(w, /^do [dh]$/);
      const pass = stopClock(w);
      manager.bot('community').pendingApply = true;
      await w.program.session.refresh();
      await w.see('a saved change waits for a restart.');
      const { from, to, row } = places(w, /^do e$/)['do e'];
      const cell = Object.values(old).flatMap((p) => Array.from({ length: p.to - p.from + 1 }, (_, i) => p.from + i)).find((x) => x >= from && x <= to)!;
      expect([Object.values(old)[0].row, ownerAt(w, cell, row)], String(size)).toEqual([row, 'do e']);
      await clickMoved(w, pass, cell, row, () => [manager.requests.filter((r) => r.method !== 'GET').length, w.text().includes('into use?')]);
      await w.see('Put the saved changes of Community Bot into use?');
      await endPrograms();
    }
  });

  it('acts at once on a button that the news did not move', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await w.see('Turn on the dev site');
    const before = w.ui.layout;
    const pass = stopClock(w);
    manager.bot('community').pendingApply = true;
    await w.program.session.refresh();
    await w.see('a saved change waits for a');
    expect(w.ui.layout).not.toBe(before);
    pass(100);
    await clickNow(w, 3, 23);
    await w.see('- Help -');
  });

  it('does not start the bot that took the place of the chosen one', async () => {
    for (const size of SIZES) {
      const manager = world({ bots: [madeUp('one', 'Bot one', { status: 'stopped', missing: ['GUILD_ID'] }), madeUp('two', 'Bot two', { status: 'stopped', missing: ['GUILD_ID'] })] });
      const w = await home(size, manager);
      const before = places(w, /^do [sb]$/);
      const { from, row } = before['do s'];
      const pass = stopClock(w);
      manager.bots.shift();
      await w.program.session.refresh();
      await w.see('Bot one is no longer in the list.');
      await w.see('Discord token');
      await w.gone('Reading what it needs.');
      expect([w.program.session.one!.chosen, places(w, /^do [sb]$/)], String(size)).toEqual(['two', before]);
      const all = places(w, /^(do|place|line|all) /);
      expect(Object.keys(all)).toEqual(expect.arrayContaining(['do f', 'all needs', 'do s', 'do c', 'do f8', 'place updates', ...(size[0] === 80 ? ['line backups'] : [])]));
      const { now } = w.program.session.one as unknown as { now(): number };
      expect(Object.keys(all).filter((id) => !w.ui.moved(all[id].from, all[id].row, now())), String(size)).toEqual([]);
      const sent = () => manager.requests.filter((r) => r.method !== 'GET').map((r) => r.path);
      await clickMoved(w, pass, from, row, sent);
      await pollUntil(() => sent().length > 0);
      expect(sent()[0]).toBe('/api/bots/two/start');
      await endPrograms();
    }
  });

  it('does not hide what failed where Not needed stood', async () => {
    const size: Size = [110, 40];
    const manager = world();
    const w = await home(size, manager);
    await w.see('Not needed (H)');
    const { from, to, row } = places(w, /^do h$/)['do h'];
    const pass = stopClock(w);
    manager.outcome('community', 'backup', 'bad', 'The backup failed', { seen: true });
    await w.program.session.refresh();
    await w.see('Hide this (H)');
    const [hide] = Object.values(places(w, /^do (h|conceal)$/));
    const cell = Math.max(from, hide.from);
    expect([hide.row, cell <= Math.min(to, hide.to)]).toEqual([row, true]);
    await clickMoved(w, pass, cell, row, () => w.text().includes('Hide this (H)'));
    await w.see('Hidden until this program ends.');
  });

  it.each([['', false], [', with a timer for a draw running already', true]])('holds what news put there also when the answer to a key shows it first%s', async (_title, runs) => {
    const manager = world();
    const w = await home(BIG, manager);
    await w.see('Not needed (H)');
    const old = places(w, /^do [dh]$/);
    const pass = stopClock(w);
    manager.bot('community').pendingApply = true;
    const one = w.program.session.one as unknown as { news?: NodeJS.Timeout; handle(event: object): void };
    clearTimeout(one.news);
    one.handle({ type: 'key', name: 'f24' });
    one.news = runs ? setTimeout(() => { one.news = undefined; }, 60_000) : undefined;
    await new Promise<void>((resolve) => {
      const stop = w.program.session.subscribe(() => {
        if (!w.program.session.bot('community')?.pendingApply) return;
        stop();
        one.handle({ type: 'key', name: 'f24' });
        clearTimeout(one.news);
        one.news = undefined;
        resolve();
      });
      void w.program.session.refresh();
    });
    const now = places(w, /^do e$/)['do e'];
    const cell = Math.max(now.from, old['do d'].from);
    expect([now.row, cell <= Math.max(old['do d'].to, old['do h'].to)]).toEqual([old['do d'].row, true]);
    await clickMoved(w, pass, cell, now.row, () => w.text().includes('into use?'));
    await w.see('Put the saved changes of Community Bot into use?');
  });

  it('on the list of the bots does not choose the bot that came under the pointer', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    const row = w.program.terminal.lines().findIndex((l) => /^\| +Test Bot/.test(l));
    const pass = stopClock(w);
    manager.bots.splice(1, 1);
    await w.program.session.refresh();
    await w.program.until(() => w.program.terminal.lines()[row].includes('Music Bot'));
    await clickMoved(w, pass, 5, row, () => w.program.session.one!.chosen);
    expect(w.program.session.one!.chosen).toBe('music');
  });

  it('on the settings does not open the one that came under the pointer', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    const rowOf = (text: string) => w.program.terminal.lines().findIndex((l) => l.includes(text));
    const row = rowOf('Server id');
    const pass = stopClock(w);
    const { vars, list } = manager.bot('community');
    Object.assign((list.fleetBackup as { main: object }).main, { lastFile: 'a-newer-one.dump' });
    vars.splice(vars.findIndex((v) => v.key === 'GUILD_ID'), 1);
    await w.program.session.refresh();
    await w.program.until(() => rowOf('Application id') === row);
    await clickMoved(w, pass, 40, row, () => w.text().includes('Cancel (Esc)'));
    await w.see('Cancel (Esc)');
    expect(w.text()).toContain('Application id of Community Bot');
  });
});

describe('m10-11 a list that cannot be read', () => {
  it('says since when, and gives no state as the one of now', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    const readAt = w.program.session.list.readAt!;
    manager.listFails = 'the registry is damaged';
    await w.program.session.refresh();
    const since = times.exact(w.program.session.list.readAt!);
    expect(w.program.session.list.readAt).toBeGreaterThanOrEqual(readAt);
    await w.see(`3 bots, last read ${since}`);
    await w.see(`${since}; what stands here was so then.`);
    expect(w.text()).toContain('It was so then: running and online, ');
    expect(w.text()).toContain('was running');
    // No mark of something to do stands on a name.
    expect(w.text()).toContain('Web pages (6)   Modules (7)');
    expect(w.text()).not.toMatch(/2 running|\| +(running|stopped)|Needs doing|up to date *\n.*\|\| [^I]/);
    manager.listFails = null;
    await w.program.session.refresh();
    await w.see('3 bots: 2 running, 1 stopped, 1 update waiting');
  });

  it('says why when it never could be read, and that the bots are read while they are', async () => {
    const manager = world();
    manager.listFails = 'the registry is damaged';
    const w = await home(SMALL, manager, 'keys', "Can't read the list of your bots: the registry");
    expect(w.text()).not.toMatch(/no bot yet|none yet|Community/);
    w.program.terminal.input.write('b');
    await w.see('The list of your bots is not read now.');
    await endPrograms();
    const none = world({ bots: [] });
    const e = await home(SMALL, none);
    none.listFails = 'the registry is damaged';
    await e.program.session.refresh();
    await e.see("Can't read the list of your bots");
    expect(e.text()).not.toMatch(/no bot yet|none yet/);
    e.program.terminal.input.write('b');
    await e.see('The list of your bots is not read now.');
    await endPrograms();
    const slow = world();
    slow.failNext('GET /api/bots', 'hangs');
    const r = await startWalker('keys', SMALL, slow);
    expect(r.text()).toContain('Reading the list of your bots.');
    expect(r.text()).not.toMatch(/no bot yet|none yet/);
  });

  it('chooses another bot and says so when the chosen one has left the list', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    manager.bots.shift();
    await w.program.session.refresh();
    await w.see('Community Bot is no longer in the list.');
    expect(w.text()).toContain('- Music Bot -');
  });

  it('leaves the outcome of a removal in its place, and says that a bot is gone when no removal from here explains it', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    const { session } = w.program;
    await w.key('down');
    await w.see('- Test Bot -');
    w.program.terminal.input.write('9');
    await w.program.until('T State');
    w.program.terminal.input.write('x');
    await w.program.until('Y Remove bot');
    w.program.terminal.input.write('y');
    await w.see('Your bots (1)');
    expect(manager.count('DELETE', '/api/bots/test?keepData=true&keepEnv=true')).toBe(1);
    expect(w.text()).not.toContain('- Test Bot -');
    expect(notice(w)).toMatch(/^Test Bot: Bot removed; its data stays in \/data\/bots\/test, and a new install does not reuse that folder/);

    // The outcome of a removal that goes on after its screen was left comes while the home shows.
    const gone = session.bot(session.one!.chosen!)!;
    manager.bots = manager.bots.filter((b) => b.id !== gone.id);
    session.endDelete(gone.id, gone.displayName!, 'Bot removed (data preserved)', true);
    await w.program.until(() => session.one!.chosen !== gone.id);
    await tick(100);
    await w.settle();
    expect(notice(w)).toBe(`${gone.displayName}: Bot removed (data preserved)`);

    // A removal that did nothing does not explain that the bot goes later.
    const last = session.bot(session.one!.chosen!)!;
    session.endDelete(last.id, last.displayName!, 'Nothing was removed', false);
    await w.see('Nothing was removed');
    await pollUntil(() => session.listSeq >= session.deleteOutcomes.get(last.id)!.listSeq);
    manager.bots = [];
    await session.refresh();
    await w.see(`${last.displayName} is no longer in the list.`);
  });

  it('says that a bot is gone when lists had it after a removal that did nothing, also while its present screen was open', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    const { session } = w.program;
    await w.key('down');
    await w.see('- Test Bot -');
    w.program.terminal.input.write('9');
    await w.program.until('T State');
    session.endDelete('test', 'Test Bot', 'Nothing was removed', false);
    await w.program.until('Nothing was removed');
    await pollUntil(() => session.listSeq >= session.deleteOutcomes.get('test')!.listSeq);
    expect(w.text()).toContain('T State');
    manager.bots = manager.bots.filter((b) => b.id !== 'test');
    await session.refresh();
    await w.see('Your bots (1)');
    await w.see('Test Bot is no longer in the list.');
    expect(notice(w)).toBe('Test Bot is no longer in the list.');
    expect(w.text()).not.toContain('Nothing was removed');
  });

  it('says that a bot is gone when its removal got no answer and the next list lacks it', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await w.key('down');
    await w.see('- Test Bot -');
    w.program.terminal.input.write('9');
    await w.program.until('T State');
    w.program.terminal.input.write('x');
    await w.program.until('Y Remove bot');
    // The manager removes the bot, and its answer is lost.
    manager.failNext('DELETE /api/bots/test?keepData=true&keepEnv=true', 'no answer');
    manager.bots = manager.bots.filter((b) => b.id !== 'test');
    w.program.terminal.input.write('y');
    await w.see('Your bots (1)');
    await w.see('Test Bot is no longer in the list.');
    expect(manager.count('DELETE', '/api/bots/test?keepData=true&keepEnv=true')).toBe(1);
    expect(w.program.session.deleteOutcomes.get('test')).toMatchObject({ text: DELETE_NO_ANSWER, removed: false });
    expect(notice(w)).toBe('Test Bot is no longer in the list.');
  });

  it('names the bot that was chosen last when a list without it comes at once', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    const { session } = w.program;
    manager.bots = manager.bots.filter((b) => b.id !== 'test');
    w.program.terminal.input.write('\x1b[B');
    await pollUntil(() => session.one!.chosen === 'test');
    await session.refresh();
    await w.see('is no longer in the list.');
    expect(notice(w)).toBe('Test Bot is no longer in the list.');
  });
});

describe('m10-11 the log of the bot', () => {
  it('keeps its place while another bot is looked at, and has the lines that came meanwhile once', async () => {
    const manager = world({ bots: madeUpBots() });
    manager.write('community', ...Array.from({ length: 300 }, (_, i) => `line ${i};`));
    const w = await home(BIG, manager);
    await w.see('line 299;');
    await w.key('4');
    for (let i = 0; i < 30; i++) await w.key('up');
    const shown = () => right(w).filter((l) => l.includes('line ')).map((l) => l.trim());
    const place = shown();
    expect(place.join()).not.toContain('line 299;');
    w.program.terminal.input.write('1');
    await tick(60);
    await w.key('down');
    await w.see('- Test Bot -');
    manager.write('community', 'a line of meanwhile');
    await w.key('up');
    await pollUntil(() => manager.open().includes(logPath('community')));
    await tick(80);
    await w.settle();
    expect(shown()).toEqual(place);
    await w.key('4');
    for (let i = 0; i < 40; i++) await w.key('down');
    await w.see('a line of meanwhile');
    expect(shown().slice(-2).map((l) => l.replace(/^[\d:]+ +/, ''))).toEqual(['line 299;', 'a line of meanwhile']);
    expect(w.text().split('line 299;')).toHaveLength(2);
    expect(w.text().split('a line of meanwhile')).toHaveLength(2);
  });

  it('adds a stream that is opened again without a line twice, and marks a place where lines may be missing', () => {
    const log = new Log();
    const at = (n: number) => `2026-12-28T10:00:${String(n).padStart(2, '0')}.000000000Z`;
    const read = (...lines: number[]) => { log.begin(); for (const n of lines) log.add(`l${n}`, at(n), times); };
    read(1, 2, 3);
    read(2, 3, 4);
    read(4);
    expect(log.lines).toEqual(['10:00:01  l1', '10:00:02  l2', '10:00:03  l3', '10:00:04  l4']);
    read(8, 9);
    expect(log.lines.slice(4)).toEqual(['(Lines may be missing here.)', '10:00:08  l8', '10:00:09  l9']);
    log.add('\x1b[31mred\x1b[0m\r', null, times);
    expect(log.lines.at(-1)).toBe('red');
  });

  it('keeps the last lines of a bot that was stopped while its database, main or live copy, runs on (M10-12)', async () => {
    for (const record of [{ fleetDb: { containerName: 'community-db-1' } }, { fleetDb: null, fleetDbReplica: { containerName: 'community-db-1' } }]) {
      const manager = world({ bots: [madeUp('community', 'Community Bot', { list: record })] });
      const w = await home(BIG, manager);
      await w.see(LINES[2]);
      const bot = manager.bot('community');
      bot.status = 'stopped';
      bot.containers = bot.containers.filter((c) => !c.app);
      const reads = manager.count('GET', '/api/bots/community/containers');
      await w.program.session.refresh();
      await w.see('what the bot wrote last');
      await pollUntil(() => manager.count('GET', '/api/bots/community/containers') > reads);
      await tick(80);
      await w.settle();
      expect(w.text()).toContain(LINES[2]);
      expect(new Set(manager.streams.map((s) => s.path))).toEqual(new Set([logPath('community')]));
      expect(manager.open()).toEqual([]);
      await endPrograms();
    }
  });

  it('gives Ink fewer than two new texts for each new line, since Ink keeps every text for good', async () => {
    const manager = world({ bots: madeUpBots().slice(0, 2) });
    manager.write('community', ...Array.from({ length: 40 }, (_, i) => `line ${i};`));
    const w = await home(BIG, manager);
    await w.see('line 39;');
    const given = new Set<string>();
    const rows = () => w.program.session.one!.rows().flat();
    for (const text of rows()) given.add(text);
    const before = given.size;
    for (let i = 40; i < 80; i++) {
      manager.write('community', `line ${i};`);
      await w.see(`line ${i};`);
      for (const text of rows()) given.add(text);
    }
    // The count of the lines above changes with each line too.
    expect(given.size - before).toBeLessThanOrEqual(2 * 40);
  });

  it('is closed when another bot is chosen, and one only is open at a time', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await pollUntil(() => manager.open().length === 1);
    expect(manager.open()).toEqual([logPath('community')]);
    await w.key('down');
    await w.key('down');
    expect(manager.open()).toEqual([]);
    await pollUntil(() => manager.open().length === 1);
    expect(manager.open()).toEqual([logPath('music')]);
    // Walking down the list opened none for the bot in between.
    expect(manager.streams.map((s) => s.path)).toEqual([logPath('community'), logPath('music')]);
  });

  it('is closed on every way out', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    for (const out of ['ctrl-c', 'q', 'esc', 'SIGTERM', 'error']) {
      const manager = world();
      const w = await home(SMALL, manager);
      await pollUntil(() => manager.open().length === 1);
      const { program } = w;
      if (out === 'SIGTERM') process.emit('SIGTERM', 'SIGTERM');
      else if (out === 'error') {
        (w.ui as unknown as { show: () => void }).show = () => { throw new Error('made to fail'); };
        program.terminal.input.write('\t');
      } else program.terminal.input.write({ 'ctrl-c': '\x03', q: 'q', esc: '\x1b' }[out]!);
      if (out === 'q' || out === 'esc') await program.until('+ Bot Manager - ');
      else await program.done;
      expect(manager.open(), out).toEqual([]);
      await tick(400);
      expect(manager.open(), out).toEqual([]);
      await program.quit();
    }
  });
});

describe('m10-11 the other places', () => {
  const PLACES: Array<[label: string, narrow: string, shows: string]> = [
    ['The manager', 'The manager', 'Deployment mode'], ['Updates', '5 Updates', 'Source and updates'], ['Web pages', '6 Web pages', 'Web login'], ['Modules', '7 Modules', 'Module repositories'],
    ['Files', '8 Files', 'persistent data'], ['More', '9 More', 'T State'],
  ];
  for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
    it(`each opens its present screen and comes back to the same bot and place, by ${how} at ${size.join(' by ')}`, async () => {
      const manager = world({ bots: [madeUp('first', 'First Bot', { pendingApply: true }), ...madeUpBots()] });
      const w = await home(size, manager, how);
      await w.key('down');
      await w.see('- Community Bot -');
      await w.see(size[1] === 50 ? '+ 9 more of' : 'newest 2026-12-27');
      await w.key('3');
      await w.key('down');
      await w.see('Backup: 2026-12-27 09:00');
      for (const [label, narrow, shows] of PLACES) {
        await pollUntil(() => manager.open().length === 1);
        await w.press(size[0] >= 118 || label === 'The manager' ? label : narrow);
        await w.program.until('+ Bot Manager - ');
        await w.program.until(shows);
        expect(w.program.terminal.mouse, label).toBe(false);
        expect(manager.open(), label).toEqual([]);
        const asked = w.program.terminal.log.filter((l) => l === ASK_SIZE).length;
        w.program.terminal.input.write('\x1b');
        await w.program.until('- Community Bot -');
        await w.program.until(() => w.program.terminal.mouse);
        await w.see('Backup: 2026-12-27 09:00');
        expect(w.program.terminal.log.filter((l) => l === ASK_SIZE).length).toBeGreaterThan(asked);
        expect(w.program.state.ended).toBeUndefined();
        await pollUntil(() => manager.open().length === 1);
        expect(manager.open()).toEqual([logPath('community')]);
      }
      // The way out of the program is as it was: Q goes to the present list, and Esc on a bot there stays on that list.
      w.program.terminal.input.write('q');
      await w.program.until('Enter Open');
      w.program.terminal.input.write('\r');
      await w.program.until('T State');
      w.program.terminal.input.write('\x1b');
      await w.program.until('Enter Open');
      expect(w.program.terminal.mouse).toBe(false);
    });
  }

  it('comes back from a screen that More led to only when the bot screen itself is left', async () => {
    const w = await home(SMALL);
    await w.key('tab');
    w.program.terminal.input.write('9');
    await w.program.until('T State');
    w.program.terminal.input.write('g');
    await w.program.until('Build log of Community Bot');
    w.program.terminal.input.write('\x1b');
    await w.program.until('T State');
    expect(w.program.terminal.mouse).toBe(false);
    w.program.terminal.input.write('\x1b');
    await w.program.until('Your bots (1)');
  });

  it('shows what a present screen did as a line, and reads the settings again', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    w.program.terminal.input.write('9');
    await w.program.until('T State');
    w.program.session.report('Community Bot', 'the language was changed.');
    manager.bot('community').env.LANGUAGE = 'German';
    w.program.terminal.input.write('\x1b');
    // The present screen shows the line too, so the home has to stand before it counts.
    await w.see('Your bots (1)');
    expect(w.text()).toContain('Community Bot: the language was changed.');
    await w.see('German');
  });

  it('shows an outcome also when it has the words of the one before', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    const { session } = w.program;
    // An outcome stays for a moment also when a key is pressed.
    const clear = async () => {
      while (notice(w) !== '') {
        await tick(200);
        await w.key('tab');
      }
    };
    for (const [mode, label] of [['managed', 'Managed'], ['public', 'Public']]) {
      w.program.terminal.input.write('6');
      await w.program.until('Web login of Community Bot');
      w.program.terminal.input.write('\x1b[B');
      await w.program.until('Enter Change');
      w.program.terminal.input.write('\r');
      await w.program.until(`Y Set ${label}`);
      w.program.terminal.input.write('y');
      await w.see('Your bots (1)');
      expect(notice(w), mode).toBe(`Community Bot: ${WEB_AUTH_SAVED}`);
      expect(manager.bot('community').list.webAuth).toBe(mode);
      await pollUntil(() => session.bot('community')?.webAuth === mode);
      await clear();
    }
    for (let i = 0; i < 2; i++) {
      session.report('Community Bot', 'the same words.');
      await w.see('the same words.');
      await clear();
    }
  });

  it('answers at once to Web pages while a change of the web login is being sent', async () => {
    const w = await home(BIG);
    const { session } = w.program;
    session.webAuthBusy.set('community', 'Community Bot');
    for (let i = 0; i < 2; i++) {
      await w.key('6');
      expect(notice(w)).toBe('The web login change of Community Bot is still running; waiting for the manager.');
      await w.key('tab');
      await w.gone('waiting for the manager');
    }
    session.webAuthBusy.clear();
    w.program.terminal.input.write('6');
    await w.program.until('Web login of Community Bot');
  });

  it('names no key of a present screen in what the program says at its start', async () => {
    const manager = world();
    manager.version.updateInProgress = true;
    const w = await startWalker('keys', SMALL, manager);
    await w.see('An update of the manager is running. The manager (0) follows it.');
    await w.see('updating now');
  });

  it('leaves out what a bot cannot have and answers in words, also for a bot whose place is closed now', async () => {
    const manager = world({ bots: [madeUp('a', 'Image Bot', { list: { sourceType: 'docker-image', imageRef: 'some/bot:1', botSettings: false, publicUrl: undefined, devSite: undefined } }), madeUp('b', 'Test Bot', { status: 'stopped', list: { hasBeenStarted: false } })] });
    const w = await home(BIG, manager);
    await w.key('up');
    await w.see('- Image Bot -');
    expect(right(w).find((l) => l.includes('Overview'))?.trim()).toBe('[Overview (2)]  Files (8)   More (9)');
    for (const [key, text] of [['5', 'Image Bot runs from a finished image, so it has no code to update from.'], ['6', 'Image Bot has no web page here.'], ['7', 'Image Bot takes no modules.']]) {
      w.program.terminal.input.write(key);
      await w.see(text);
    }
    w.program.terminal.input.write('1');
    await tick(60);
    await w.key('down');
    await w.see('- Test Bot -');
    for (const [key, text] of [['7', 'The modules of Test Bot can be seen only while it runs.'], ['8', 'Test Bot was never started, so it has no files yet.']]) {
      w.program.terminal.input.write(key);
      await w.see(text);
    }
    expect(w.text()).toContain('Your bots (1)');
  });
});

walkCases({
  goal: 'T1, see which bots there are and how each is doing',
  start: 'an update waits: 3 changes.',
  manager: () => world(),
  steps: async (w) => {
    await w.see('3 bots: 2 running, 1 stopped, 1 update waiting');
    for (const text of ['Community Bot', 'Test Bot', 'Music Bot', 'running, update waiting', 'stopped', 'Running and online', 'up to date']) expect(w.text()).toContain(text);
    if (w.how === 'clicks') await w.press('Test Bot');
    else await w.key('up');
  },
  end: 'It is stopped.',
});

walkCases({
  goal: 'T6, see what a bot is doing, read an older line and follow the newest again',
  start: 'Your bots (1)',
  manager: () => {
    const manager = world({ bots: madeUpBots().slice(0, 2) });
    manager.write('community', ...Array.from({ length: 80 }, (_, i) => `line ${i};`), `A long line ${'that goes on '.repeat(12)}to-its-end.`);
    return manager;
  },
  steps: async (w, manager) => {
    if (w.program.terminal.real[1] === 24) await w.press('Activity');
    await w.see('to-its-end.');
    expect(w.text()).toMatch(/\^ \d+ more lines above/);
    manager.write('community', 'the newest line');
    await w.see('the newest line');
    if (w.how === 'clicks') await w.wheel('the newest line', 'up');
    else {
      if (w.ui.focused !== 'activity community') await w.key('4');
      for (let i = 0; i < 3; i++) await w.key('up');
    }
    await w.program.until(() => /more lines? below/.test(w.text()));
    manager.write('community', 'one that came meanwhile');
    await tick(120);
    expect(w.text()).not.toContain('one that came meanwhile');
    if (w.how === 'clicks') while (/more lines? below/.test(w.text())) await w.wheel('more line', 'down');
    else for (let i = 0; i < 8; i++) await w.key('down');
  },
  end: 'one that came meanwhile',
});

walkCases({
  goal: 'T8, read what this screen is for and which keys it has, and go back',
  start: 'Your bots (1)',
  manager: () => world(),
  steps: async (w) => {
    await w.press('Help');
    await w.see('Your bots are on the left');
    expect(w.text()).toContain('Ctrl+C  leave the program at once');
    await w.press('Close');
    await w.gone('leave the program at once');
  },
  end: 'Needs doing: an update waits: 3 changes.',
});
