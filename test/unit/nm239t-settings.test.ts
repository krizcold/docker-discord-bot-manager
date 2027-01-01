import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const nodeFs = require('fs') as typeof import('fs');
  const dir = nodeFs.mkdtempSync((require('path') as typeof import('path')).join((require('os') as typeof import('os')).tmpdir(), 'nm239t-settings-'));
  process.env.DATA_DIR = dir;
  return { dir };
});

import { rmSync } from 'fs';
import type { InstanceConfig } from '../../src/types';
import { BIG, chooseRow, community, enter, flat, home, neverShown, noKeyTwice, openRow, places, pressSave, saves, says, SECRET, send, SMALL, world } from './one-forms';
import { isSecret, type MadeUpBot, type OneManager } from './one-manager';
import { endPrograms, tick } from './one-terminal';
import { type How, SIZES, type Walker } from './one-walk';
import { CHILD_TEST_MS, pollUntil } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });
afterEach(async () => {
  await endPrograms();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(h.dir, { recursive: true, force: true }));

const NAME = 'MY_VALUE';
const PICKED = 'the-saved-one-that-nobody-may-see-9876';
const SECOND = 'another-one-that-nobody-may-see-5544';
const TICK = 'Keep it as a secret';
const STAYS = 'It stays hidden, here and once it is saved.';
const TOOK_OUT = 'The saved secret was taken out, since this setting is not kept as a secret.';
const NO_PASTE = 'A name is typed here, not pasted. A secret belongs into the value.';
const SENTENCE = 'It stays a secret. To make it plain again, take it off, save that, and add it anew. One whose name says that it is a secret is always hidden.';
const USED = 'Your changes are saved and Community Bot was restarted with them. It is online.';
const CHOICE_ALONE = 'Saving stores the changes. Community Bot needs no restart for them.';
const CHOSEN = 'Your changes are saved. Community Bot needs no restart for them.';
const SAVE = 'POST /api/bots/community/changes';

type Body = { settings?: Record<string, string>; secrets?: string[]; removed?: string[]; accept?: Array<'version' | 'unsaved'> };
const marked = (value: string, name = NAME): Body => ({ settings: { [name]: value }, secrets: [name] });
const plain = (value: string, name = NAME): Body => ({ settings: { [name]: value } });
const row = (key: string, displayLabel: string, over: Record<string, unknown> = {}) => ({ key, displayLabel, description: '', required: false, sensitive: false, value: '', isSet: false, ...over });
const TOKEN_ROW = row('DISCORD_TOKEN', '', { sensitive: true, isSet: true });
/** A bot with a setting that a person added. */
const withOwn = (value: string, over: Partial<MadeUpBot> = {}) => community({ env: { LANGUAGE: 'English', [NAME]: value }, added: [NAME], ...over });

/** The bodies of the checks and the saves since a request, without their marks. */
const asked = (manager: OneManager, from = 0): Body[] => manager.requests.slice(from).filter((r) => r.method === 'POST' && /\/changes(\/check)?$/.test(r.path)).map((r) => {
  const { request: _request, ...body } = r.body as Body & { request?: string };
  return body;
});
/** That there was a request with a value since `from`, and that each one, the checks too, has this whole body. One from before the value was typed has none. */
const eachIs = (manager: OneManager, from: number, body: Body) => {
  const all = asked(manager, from).filter((b) => Object.keys(b).length > 0 && Object.values(b.settings ?? { none: 'x' }).some((value) => value !== ''));
  expect(all.length).toBeGreaterThan(0);
  for (const one of all) expect(one).toEqual(body);
};
/** Waits for a check of the manager with this whole body, the last one that was sent. */
const checkedAs = (manager: OneManager, body: Body) => pollUntil(() => {
  const last = manager.requests.filter((r) => r.path.endsWith('/changes/check')).at(-1);
  return JSON.stringify(last?.body) === JSON.stringify(body);
}).catch(() => expect(manager.requests.filter((r) => r.path.endsWith('/changes/check')).at(-1)?.body).toEqual(body));

async function focusOn(w: Walker, id: string): Promise<void> {
  for (let i = 0; w.ui.focused !== id; i++) {
    if (i > 15) throw new Error(`Tab does not reach ${id}:\n${w.text()}`);
    await w.key('tab');
  }
}

/** Turns a tick on or off: by a click on it, or with Tab and Space. */
async function flip(w: Walker, on: boolean, label = TICK): Promise<void> {
  const before = `[${on ? ' ' : 'x'}] ${label}`;
  await w.see(before);
  if (w.how === 'clicks') await w.click(before);
  else {
    for (let i = 0; !w.text().includes(`> ${before}`); i++) {
      if (i > 15) throw new Error(`Tab does not reach "${before}":\n${w.text()}`);
      await w.key('tab');
    }
    await w.key(' ');
  }
  await w.see(`[${on ? 'x' : ' '}] ${label}`);
}

async function openAdd(w: Walker): Promise<void> {
  await chooseRow(w, '+ More settings');
  await w.press('Add one');
  await w.see('Add a setting to Community Bot');
}
async function typeName(w: Walker, name = NAME): Promise<void> {
  await focusOn(w, 'name');
  await w.type(name);
  await w.see(`[${name} `);
}
const starsOf = (value: string) => `[${'*'.repeat(value.length)} `;
async function enterValue(w: Walker, value: string): Promise<void> {
  await focusOn(w, 'value');
  await enter(w, value);
  await w.see(starsOf(value));
}
/** Opens "Add a setting" and fills it in, with the tick or without it. */
async function fill(w: Walker, value: string, on: boolean, name = NAME): Promise<void> {
  await openAdd(w);
  await typeName(w, name);
  await enterValue(w, value);
  if (on) await flip(w, true);
}
async function keep(w: Walker, value: string, on: boolean, name = NAME): Promise<void> {
  await fill(w, value, on, name);
  await w.press('Keep for later');
  await w.gone('Add a setting to Community Bot');
}
async function pick(w: Walker, source = 'Old Bot'): Promise<void> {
  await w.press('Use a saved one');
  await w.see(`from ${source}`);
  await (w.how === 'clicks' ? w.press(`from ${source}`) : w.key('enter'));
  await w.gone(`from ${source}`);
}
/** Keeps a setting of one's own whose value was picked from the saved ones. */
async function keepPicked(w: Walker): Promise<void> {
  await openAdd(w);
  await typeName(w);
  await pick(w);
  await w.see(`[x] ${TICK}`);
  await w.press('Keep for later');
  await w.gone('Add a setting to Community Bot');
}
async function openOwn(w: Walker, name = NAME): Promise<void> {
  await openRow(w, name);
  await w.see(`${name} of Community Bot`);
}
const lineOf = (w: Walker, name: string) => w.program.terminal.lines().find((l) => l.includes(` ${name}  `)) ?? '';
/** Whether the line says this; a window of 80 columns cuts a long text off, and then what is left of it has to be the beginning. */
const isSaid = (line: string, words: string) => {
  const left = line.slice(0, Math.max(0, line.lastIndexOf('...'))).trimEnd();
  return line.includes(words) || [...words].some((_, i) => i > 11 && left.endsWith(words.slice(0, i).trimEnd()));
};
/** Waits until the line of a setting on the home says this. */
const stands = async (w: Walker, words: string, name = NAME) => {
  await pollUntil(() => isSaid(lineOf(w, name), words)).catch(() => { throw new Error(`the line of ${name} never said "${words}":\n${w.text()}`); });
  await w.settle();
};
const done = async (w: Walker, text = USED) => {
  await says(w, text);
  await w.press('Done');
  await w.gone('Done (Esc)');
};
const saveAll = async (w: Walker, words = ' and restart') => {
  await w.see(`Save 1 change${words}`);
  await w.press(w.buttons().find((b) => b.key === 'f5')!.label);
};
/** The next save gets this answer and does nothing. */
const answerNext = (manager: OneManager, status: number, body: Record<string, unknown>) => {
  const { request } = manager.client;
  const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
    if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
    spy.mockRestore();
    return Promise.resolve({ status, ok: status < 400, body: { success: status < 400, ...body } });
  });
};
const savedOnes = (manager: OneManager) => { manager.savedValues = [{ key: NAME, value: PICKED, source: 'Old Bot' }]; };

describe('NM239T a setting of one\'s own that is kept as a secret', () => {
  for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
    it(`1. is typed with the tick, kept, opened again and saved with its name in secrets, and is shown nowhere (by ${how} at ${size.join(' by ')})`, async () => {
      const manager = world();
      const w = await home(size, manager, how);
      await openAdd(w);
      await w.see(`[ ] ${TICK}`);
      expect(w.text()).toContain('[ ] Show the value');
      expect(w.text()).not.toContain(STAYS);
      await typeName(w);
      await enterValue(w, SECRET);
      await flip(w, true);
      const from = manager.requests.length;
      await w.see(STAYS);
      expect(w.text()).not.toContain('Show the value');
      await w.see(starsOf(SECRET));
      noKeyTwice(w);
      await w.see('Save and restart');
      await w.press('Keep for later');
      await stands(w, 'added as a secret, not saved');
      await openOwn(w);
      await w.see(`[x] ${TICK}`);
      await w.see(starsOf(SECRET));
      noKeyTwice(w);
      await pressSave(w, 'Save and restart');
      await done(w);
      await stands(w, 'saved, hidden');
      expect(w.text()).not.toContain('not saved');
      expect(saves(manager)).toEqual([marked(SECRET)]);
      eachIs(manager, from, marked(SECRET));
      expect(manager.typed.get(`community ${NAME}`)).toBe(SECRET);
      expect(manager.bot('community').chosen).toEqual([NAME]);
      neverShown(w, SECRET);
    });
  }

  it('2. the check has the whole body of the save, in the form and for what is kept, and follows the tick', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await fill(w, SECRET, false);
    await checkedAs(manager, plain(SECRET));
    await flip(w, true);
    await checkedAs(manager, marked(SECRET));
    await flip(w, false);
    await checkedAs(manager, plain(SECRET));
    await flip(w, true);
    await checkedAs(manager, marked(SECRET));
    await w.press('Keep for later');
    await saveAll(w);
    await done(w);
    expect(saves(manager)).toEqual([marked(SECRET)]);
    expect(asked(manager).filter((b) => b.settings).at(-2)).toEqual(marked(SECRET));
  });

  it.each([['clicks', BIG, true], ['keys', SMALL, false]] as const)('3. F3 stands from the start, its saved secret turns the tick on, stays over two reads of the list and goes out with its name (%s, %s, the name first: %s)', async (how, size, nameFirst) => {
    const manager = world();
    savedOnes(manager);
    const w = await home(size, manager, how);
    await openAdd(w);
    expect(w.buttons()).toContainEqual({ label: 'Use a saved one', key: 'f3' });
    await w.see(`[ ] ${TICK}`);
    if (nameFirst) await typeName(w);
    await pick(w);
    await w.see(`[x] ${TICK}`);
    await w.see(STAYS);
    await w.see(starsOf(PICKED));
    if (!nameFirst) await typeName(w);
    noKeyTwice(w);
    await w.press('Keep for later');
    await stands(w, 'added as a secret, not saved');
    for (let i = 0; i < 2; i++) {
      // The settings are read anew when the bot in the list is another one.
      manager.bot('community').list.behindBy = i + 1;
      manager.bot('community').pendingApply = i === 0;
      const reads = manager.count('GET', '/api/bots/community/env');
      await w.program.session.refresh();
      await pollUntil(() => manager.count('GET', '/api/bots/community/env') > reads);
      await tick(60);
      await stands(w, 'added as a secret, not saved');
    }
    expect(flat(w)).not.toContain('was taken out');
    await openOwn(w);
    await w.see(`[x] ${TICK}`);
    await w.see(starsOf(PICKED));
    expect(w.buttons()).toContainEqual({ label: 'Use a saved one', key: 'f3' });
    await w.press('Cancel');
    await saveAll(w);
    await done(w);
    await stands(w, 'saved, hidden');
    expect(saves(manager)).toEqual([marked(PICKED)]);
    eachIs(manager, 0, marked(PICKED));
    neverShown(w, PICKED);
  });

  it('4. a value typed after the picked one was emptied stays in stars and goes out in secrets', async () => {
    const manager = world();
    savedOnes(manager);
    const w = await home(SMALL, manager);
    await openAdd(w);
    await typeName(w);
    await pick(w);
    await w.see(`[x] ${TICK}`);
    await focusOn(w, 'value');
    await send(w, '\x15');
    await w.gone('***');
    await w.see(`[x] ${TICK}`);
    await w.paste(SECOND);
    await w.see(starsOf(SECOND));
    await w.see(STAYS);
    await w.press('Keep for later');
    await openOwn(w);
    await w.see(`[x] ${TICK}`);
    await focusOn(w, 'value');
    await send(w, '\x15');
    await w.paste(SECRET);
    await w.see(starsOf(SECRET));
    await pressSave(w, 'Save and restart');
    await done(w);
    expect(saves(manager)).toEqual([marked(SECRET)]);
    for (const body of asked(manager).filter((b) => b.settings)) expect(body.secrets).toEqual([NAME]);
    for (const secret of [PICKED, SECOND, SECRET]) neverShown(w, secret);
  });

  describe('5. the tick off again', () => {
    it('leaves a typed value, which stays covered, also when it was shown before', async () => {
      for (const how of ['clicks', 'keys'] as How[]) {
        const manager = world();
        const w = await home(SMALL, manager, how);
        await fill(w, 'German', false);
        await flip(w, true, 'Show the value');
        await w.see('[German ');
        await flip(w, true);
        await w.see(starsOf('German'));
        await flip(w, false);
        await w.see(starsOf('German'));
        await w.see('[ ] Show the value');
        expect(w.text()).not.toContain('[German');
        expect(flat(w)).not.toContain('taken out');
        const from = manager.requests.length;
        await pressSave(w, 'Save and restart');
        await done(w);
        expect(saves(manager)).toEqual([plain('German')]);
        for (const body of asked(manager, from)) expect(body).not.toHaveProperty('secrets');
        await stands(w, 'German');
        await endPrograms();
      }
    });

    it('takes a picked one out with a sentence, also what is left of it after an edit and after it was kept', async () => {
      for (const way of ['picked', 'edited', 'kept']) {
        const manager = world();
        savedOnes(manager);
        const w = await home(way === 'picked' ? SMALL : BIG, manager);
        if (way === 'kept') {
          await keepPicked(w);
          await openOwn(w);
        } else {
          await openAdd(w);
          await typeName(w);
          await pick(w);
        }
        await w.see(`[x] ${TICK}`);
        if (way === 'edited') {
          await focusOn(w, 'value');
          await send(w, '\x7f');
          await w.see(starsOf(PICKED.slice(1)));
        }
        // What was asked with the tick is out by then.
        await tick(400);
        await flip(w, false);
        const from = manager.requests.length;
        await says(w, TOOK_OUT);
        expect(w.text(), way).not.toContain('***');
        await tick(400);
        await enterValue(w, 'German');
        await pressSave(w, 'Save and restart');
        await done(w);
        expect(saves(manager), way).toEqual([plain('German')]);
        expect(JSON.stringify(manager.requests.slice(from))).not.toContain(PICKED.slice(0, -1));
        neverShown(w, PICKED.slice(0, -1));
        await endPrograms();
      }
    });
  });

  describe('6. the tick of now decides, not the one of a value that is known already', () => {
    it.each([[false, true], [true, false]])('kept with the tick %s, opened again and saved with %s', async (before, after) => {
      const manager = world();
      const w = await home(BIG, manager);
      await keep(w, SECRET, before);
      await stands(w, before ? 'added as a secret, not saved' : 'added, not saved');
      await openOwn(w);
      await w.see(`[${before ? 'x' : ' '}] ${TICK}`);
      await w.see(starsOf(SECRET));
      await flip(w, after);
      await w.see(starsOf(SECRET));
      const from = manager.requests.length;
      await w.press('Keep for later');
      await stands(w, after ? 'added as a secret, not saved' : 'added, not saved');
      await saveAll(w);
      await done(w);
      const body = after ? marked(SECRET) : plain(SECRET);
      expect(saves(manager)).toEqual([body]);
      eachIs(manager, from, body);
      if (after) neverShown(w, SECRET);
    });

    it.each([[false, true], [true, false]])('sent with the tick %s without an answer, dropped, and typed anew with %s', async (before, after) => {
      const manager = world();
      const w = await home(BIG, manager);
      await fill(w, SECRET, before);
      manager.failNext(SAVE, 'no answer');
      await pressSave(w, 'Save and restart');
      await says(w, "Can't confirm whether the changes of Community Bot were saved");
      await w.press('Close');
      await stands(w, "sent, can't confirm");
      await chooseRow(w, NAME);
      await w.press('Drop it');
      await w.gone("sent, can't confirm");
      await keep(w, SECRET, after);
      await stands(w, "sent, can't confirm");
      await openOwn(w);
      await w.see(`[${after ? 'x' : ' '}] ${TICK}`);
      await w.see(starsOf(SECRET));
      await pressSave(w, 'Save and restart');
      await done(w);
      expect(saves(manager)).toEqual([before ? marked(SECRET) : plain(SECRET), after ? marked(SECRET) : plain(SECRET)]);
      if (after) neverShown(w, SECRET);
    });
  });

  it('7. one that was kept without the tick opens in stars with the tick off, and no request names it in secrets', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await keep(w, 'German', false);
    await openOwn(w);
    await w.see(starsOf('German'));
    await w.see(`[ ] ${TICK}`);
    await pressSave(w, 'Save and restart');
    await done(w);
    expect(saves(manager)).toEqual([plain('German')]);
    eachIs(manager, 0, plain('German'));
    await stands(w, 'German');
  });

  it('8. stays kept and is sent when another window stores the same name and value in plain', async () => {
    const manager = world();
    const w = await home(BIG, manager);
    await keep(w, SECRET, true);
    await stands(w, 'added as a secret, not saved');
    await manager.client.request('POST', '/api/bots/community/changes', { body: plain(SECRET) });
    await done(w);
    // The settings are read anew when the bot in the list is another one.
    for (const waits of [true, false]) {
      manager.bot('community').pendingApply = waits;
      const reads = manager.count('GET', '/api/bots/community/env');
      await w.program.session.refresh();
      await pollUntil(() => manager.count('GET', '/api/bots/community/env') > reads);
      await tick(60);
    }
    await stands(w, 'changed to a secret, not saved');
    await chooseRow(w, NAME);
    await says(w, ' Now: not a secret.');
    const from = manager.requests.length;
    await saveAll(w, '');
    await done(w, CHOSEN);
    await stands(w, 'saved, hidden');
    expect(saves(manager).at(-1)).toEqual(marked(SECRET));
    for (const body of asked(manager, from).filter((b) => Object.keys(b).length)) expect(body).toEqual(marked(SECRET));
    neverShown(w, SECRET);
  });

  describe('9. each further request has its name in secrets', () => {
    const HELD = { list: { maintenance: { state: 'maintenance', settled: true, held: { state: 'no', guilds: 2, files: 1 } } } };
    interface Way { name: string; over?: Partial<MadeUpBot>; fails?: (manager: OneManager) => void; says: string; next: (w: Walker) => Promise<void>; second?: Body; first?: 'not seen'; end?: string }
    const closeAndSave = async (w: Walker) => {
      await w.press('Close');
      await w.see('Save 1 change');
      await openOwn(w);
      await w.see(`[x] ${TICK}`);
      await w.press('Cancel');
      await saveAll(w);
    };
    const tryAgain = (w: Walker) => w.press('Try again');
    const WAYS: Way[] = [
      { name: 'no answer, then Save', fails: (m) => m.failNext(SAVE, 'no answer'), says: "Can't confirm whether the changes of Community Bot were saved", next: closeAndSave },
      { name: 'no answer, then Try again', fails: (m) => m.failNext(SAVE, 'no answer'), says: "Can't confirm whether the changes of Community Bot were saved", next: tryAgain },
      { name: 'the manager can not confirm, then Try again', fails: (m) => m.failNext(SAVE, { store: 'breaks off', error: 'the disk went away' }), says: "Can't confirm which of your last changes to Community Bot are saved", next: tryAgain },
      { name: 'a store that refused, then Try again', fails: (m) => m.failNext(SAVE, { store: 'refuses', error: 'the disk is full' }), says: 'Nothing was saved: the disk is full.', next: tryAgain },
      { name: 'a store that refused, then Save', fails: (m) => m.failNext(SAVE, { store: 'refuses', error: 'the disk is full' }), says: 'Nothing was saved: the disk is full.', next: closeAndSave },
      { name: 'refused for its name, then Save', fails: (m) => answerNext(m, 400, { error: 'It is no good. Nothing was saved.', problems: [{ key: NAME, text: 'It is no good.' }] }), says: 'Not saved: Community Bot', next: closeAndSave, first: 'not seen' },
      { name: 'a question answered with yes', over: HELD, says: 'Restarting it now loses them. Go on?', next: (w) => w.press('Go on'), second: { accept: ['unsaved'] }, end: 'Your changes are saved' },
      { name: 'a question, Go back, then Save', over: HELD, says: 'Restarting it now loses them. Go on?', next: async (w) => { await w.press('Go back'); await saveAll(w); await w.see('Go on?'); await w.press('Go on'); }, second: { accept: ['unsaved'] }, end: 'Your changes are saved' },
    ];
    for (const way of WAYS) for (const isPicked of [false, true]) {
      it(`${way.name} (${isPicked ? 'picked with F3' : 'typed'})`, async () => {
        const manager = world([community(way.over)]);
        savedOnes(manager);
        const w = await home(BIG, manager);
        const value = isPicked ? PICKED : SECRET;
        if (isPicked) await keepPicked(w);
        else await keep(w, SECRET, true);
        const from = manager.requests.length;
        way.fails?.(manager);
        await saveAll(w);
        await says(w, way.says);
        await way.next(w);
        await says(w, way.end ?? USED);
        const all = saves(manager) as Body[];
        expect(all.length).toBeGreaterThanOrEqual(way.first === 'not seen' ? 1 : 2);
        for (const body of all.slice(0, -1)) expect(body).toEqual(marked(value));
        expect(all.at(-1)).toEqual({ ...marked(value), ...way.second });
        for (const body of asked(manager, from).filter((b) => b.settings)) expect(body).toMatchObject(marked(value));
        expect(manager.bot('community').chosen).toEqual([NAME]);
        neverShown(w, value);
      });
    }

    it('the question about a Database URL answered with yes', async () => {
      const manager = world([community({ vars: [TOKEN_ROW, row('DATA_BACKEND_URL', 'Database URL', { sensitive: true, semantic: 'db-dsn' }), row('TIME_ZONE', 'Time zone', { advanced: true })] })]);
      manager.database = { ok: false, error: 'connection refused', hint: 'Is it running?' };
      const w = await home(BIG, manager);
      await keep(w, SECRET, true);
      await openRow(w, 'Database URL');
      const url = `postgresql://u:${SECOND}@h/d`;
      await w.paste(url);
      await pressSave(w, 'Save and restart');
      await w.see('Save this Database URL all the same?');
      expect(saves(manager)).toEqual([]);
      await w.press('Save it');
      await done(w);
      expect(saves(manager)).toEqual([{ settings: { [NAME]: SECRET, DATA_BACKEND_URL: url }, secrets: [NAME] }]);
      for (const secret of [SECRET, SECOND]) neverShown(w, secret);
    });
  });

  describe('10. a request without an answer', () => {
    it('is settled by its own work once the settings have the hidden row', async () => {
      const manager = world();
      const w = await home(BIG, manager);
      await keep(w, SECRET, true);
      manager.failNext(SAVE, 'lost');
      await saveAll(w);
      await done(w);
      await stands(w, 'saved, hidden');
      expect(w.text()).not.toMatch(/not saved|can't confirm/);
      expect(saves(manager)).toEqual([marked(SECRET)]);
      neverShown(w, SECRET);
    });

    it('is not settled while the settings show the value in a plain row, and goes out again', async () => {
      const manager = world();
      const w = await home(BIG, manager);
      await keep(w, SECRET, true);
      const { request } = manager.client;
      const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
        if (method !== 'POST' || !path.endsWith('/changes')) return request(method, path, opts);
        spy.mockRestore();
        const bot = manager.bot('community');
        bot.env[NAME] = SECRET;
        bot.added = [NAME];
        manager.outcome('community', 'changes', 'good', 'The end of its work.', { request: (opts!.body as { request: string }).request, steps: [{ id: 'save', label: 'Saving', state: 'done' }] });
        return Promise.reject(new Error('connect ENOENT'));
      });
      await saveAll(w);
      await done(w, 'The end of its work.');
      await w.program.session.refresh();
      await tick(100);
      await stands(w, "sent, can't confirm");
      await saveAll(w, '');
      await done(w, CHOSEN);
      await stands(w, 'saved, hidden');
      expect(saves(manager)).toEqual([marked(SECRET)]);
      neverShown(w, SECRET);
    });
  });

  it('11. stays kept after a 500 that names it in saved.settings and in notSaved.secrets', async () => {
    const OLD = 'a-plain-one-from-before';
    const manager = world([withOwn(OLD)]);
    const w = await home(BIG, manager);
    await openOwn(w);
    await flip(w, true);
    manager.failNext(SAVE, { store: 'refuses', error: 'the disk is full', files: 'new' });
    await says(w, CHOICE_ALONE);
    await w.press('Save');
    await says(w, `Only a part of your changes is saved. Saved: ${NAME}. Not saved: that ${NAME} is a secret. The reason: the disk is full. Save again.`);
    await w.press('Close');
    await w.see('1 change, not saved');
    await stands(w, 'changed to a secret, not saved');
    await saveAll(w, '');
    await done(w, CHOSEN);
    await stands(w, 'saved, hidden');
    expect(saves(manager)).toEqual([marked(OLD), marked(OLD)]);
  });

  it('12. is no change any more after a 200 that does not name it in saved.secrets, since its name is a secret already', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await keep(w, SECRET, true, 'MY_TOKEN');
    const { request } = manager.client;
    const answers: unknown[] = [];
    vi.spyOn(manager.client, 'request').mockImplementation(async (method, path, opts) => {
      const r = await request(method, path, opts);
      if (path.endsWith('/changes')) answers.push(r.body);
      return r;
    });
    await saveAll(w);
    await done(w);
    expect(answers).toEqual([expect.objectContaining({ success: true, saved: { settings: ['MY_TOKEN'], removed: [], files: [] } })]);
    await stands(w, 'saved, hidden', 'MY_TOKEN');
    expect(w.text()).not.toMatch(/not saved|can't confirm/);
    expect(saves(manager)).toEqual([marked(SECRET, 'MY_TOKEN')]);
    neverShown(w, SECRET);
  });

  describe('13. a refusal stands on the form, with the value and the tick as they were', () => {
    const can = (why: string, name = NAME) => `${name} can't be kept as a secret: ${why}.`;
    interface Refused { name?: string; text: string; at?: 'the field'; over?: Partial<MadeUpBot>; answer?: number }
    const REFUSED: Refused[] = [
      { name: 'WEBUI_PORT', text: can('the manager itself has to read it', 'WEBUI_PORT'), at: 'the field' },
      { name: 'DATA_BACKEND', text: can('the manager itself has to read it', 'DATA_BACKEND'), at: 'the field' },
      { text: can('the request removes it'), at: 'the field', answer: 400 },
      { text: can("its saved value can't be read. Enter it again"), at: 'the field', answer: 400 },
      { text: can('it has no value here and none is saved'), at: 'the field', answer: 400 },
      { text: `The setting ${NAME} can't be saved: the env store cannot hold this name.`, at: 'the field', answer: 400 },
      { name: 'BOT_ID', text: "The setting BOT_ID can't be saved: only the manager writes it. Nothing was saved." },
      { text: 'The field secrets has to be a list of names. Nothing was saved.', answer: 400 },
      { text: 'A data migration to Postgres is open on this bot. Finish it or cancel it first. Nothing was saved.', answer: 409 },
      { text: 'Secrets cannot be saved: the key file is damaged. Nothing was written.', over: { envAnswer: { secretKeyProblem: 'the key file is damaged' } } },
    ];
    it.each(REFUSED.map((r) => [r.text, r] as const))('%s', async (_text, { name = NAME, text, at, over, answer }) => {
      const manager = world([community(over)]);
      const w = await home(BIG, manager);
      await fill(w, SECRET, true, name);
      // The made-up manager refuses in the check already, so the button names no restart then.
      await (answer ? w.see('Save and restart') : says(w, text));
      if (answer) answerNext(manager, answer, { error: at ? `${text} Nothing was saved.` : text, ...(at ? { problems: [{ key: name, text }] } : {}) });
      await w.press(answer ? 'Save and restart' : 'Save');
      await pollUntil(() => (answer ? flat(w).includes(text) : saves(manager).length === 1));
      await w.see('Add a setting to Community Bot');
      await says(w, text);
      if (at) expect(flat(w)).not.toContain('Nothing was saved.');
      await w.see(`[x] ${TICK}`);
      await w.see(starsOf(SECRET));
      await w.press('Keep for later');
      await stands(w, at ? 'added, refused' : 'added as a secret, not saved', name);
      await openOwn(w, name);
      await w.see(`[x] ${TICK}`);
      await w.see(starsOf(SECRET));
      for (const body of saves(manager)) expect(body).toEqual(marked(SECRET, name));
      neverShown(w, SECRET);
    });

    it('WEBUI_PORT is refused with the tick and saved without it, from the same form', async () => {
      for (const size of SIZES) {
        const manager = world();
        const w = await home(size, manager);
        await fill(w, '9191', true, 'WEBUI_PORT');
        await says(w, can('the manager itself has to read it', 'WEBUI_PORT'));
        await w.press('Save');
        await pollUntil(() => saves(manager).length === 1);
        await w.see('Add a setting to Community Bot');
        await flip(w, false);
        await w.see(starsOf('9191'));
        await pressSave(w, 'Save and restart');
        await done(w);
        expect(saves(manager)).toEqual([marked('9191', 'WEBUI_PORT'), plain('9191', 'WEBUI_PORT')]);
        await stands(w, '9191', 'WEBUI_PORT');
        await endPrograms();
      }
    });
  });

  it('14. a kept one that is refused opens with the tick, which can be turned off', async () => {
    const manager = world();
    const w = await home(SMALL, manager);
    await keep(w, '9191', true, 'WEBUI_PORT');
    await w.press('Save 1 change');
    await says(w, "WEBUI_PORT can't be kept as a secret: the manager itself has to read it. Nothing was saved. Your changes are kept.");
    await w.press('Close');
    await stands(w, 'added, refused', 'WEBUI_PORT');
    await openOwn(w, 'WEBUI_PORT');
    await flip(w, false);
    await pressSave(w, 'Save and restart');
    await done(w);
    expect(saves(manager)).toEqual([marked('9191', 'WEBUI_PORT'), plain('9191', 'WEBUI_PORT')]);
  });

  describe('15. a stored plain one', () => {
    const OLD = 'a-plain-one-from-before';
    it('goes out with its value and its name once it has the tick, and the bot is not restarted', async () => {
      for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
        const manager = world([withOwn(OLD)]);
        const w = await home(size, manager, how);
        await openOwn(w);
        await w.see(`[${OLD} `);
        await says(w, 'Nothing is changed yet.');
        await flip(w, true);
        await w.see(starsOf(OLD));
        await says(w, CHOICE_ALONE);
        await flip(w, false);
        await says(w, 'Nothing is changed yet.');
        await flip(w, true);
        await says(w, CHOICE_ALONE);
        noKeyTwice(w);
        await w.press('Keep for later');
        await stands(w, 'changed to a secret, not saved');
        await chooseRow(w, NAME);
        // The one row under the list ends before that in a narrow window.
        if (size[1] === BIG[1]) await says(w, ' Now: not a secret.');
        expect(w.text()).not.toContain(OLD);
        await saveAll(w, '');
        await done(w, CHOSEN);
        await stands(w, 'saved, hidden');
        expect(saves(manager)).toEqual([marked(OLD)]);
        eachIs(manager, 0, marked(OLD));
        expect((manager.bot('community').list.lastWork as { steps: Array<{ id: string }> }).steps.map((s) => s.id)).toEqual(['save']);
        await endPrograms();
      }
    });

    it('has the tick in its form, and no setting that the bot describes has one', async () => {
      const manager = world([withOwn(OLD)]);
      const w = await home(BIG, manager);
      await openOwn(w);
      await w.see(`[ ] ${TICK}`);
      await w.press('Cancel');
      for (const name of ['Language', 'Server id', 'Discord token']) {
        await openOwn(w, name);
        expect(w.text(), name).not.toContain(TICK);
        expect(flat(w), name).not.toContain('It stays a secret.');
        await w.press('Cancel');
      }
    });
  });

  it('16. a hidden one has the sentence and no tick, sends a new value with its name, and is plain once it was taken off, saved and added anew', async () => {
    const manager = world([withOwn(SECOND, { chosen: [NAME] })]);
    const w = await home(BIG, manager);
    await stands(w, 'saved, hidden');
    await openOwn(w);
    await says(w, `The one saved now stays hidden. What you paste here takes its place. ${SENTENCE}`);
    expect(w.text()).not.toContain(TICK);
    await w.paste(SECRET);
    await w.see(starsOf(SECRET));
    await pressSave(w, 'Save and restart');
    await done(w);
    expect(saves(manager)).toEqual([marked(SECRET)]);
    await stands(w, 'saved, hidden');
    expect(manager.typed.get(`community ${NAME}`)).toBe(SECRET);
    await openAdd(w);
    await typeName(w);
    await says(w, `${NAME} is in the list already. Change it there.`);
    await w.press('Cancel');
    await w.press('Leave');
    await chooseRow(w, NAME);
    await w.press('Take it off');
    await w.see(`Take ${NAME} off Community Bot?`);
    await pressSave(w, 'Save and restart');
    await done(w);
    await w.gone(NAME);
    await fill(w, 'German', false);
    await pressSave(w, 'Save and restart');
    await done(w);
    await stands(w, 'German');
    expect(saves(manager).slice(1)).toEqual([{ removed: [NAME] }, plain('German')]);
    for (const secret of [SECRET, SECOND]) neverShown(w, secret);
  });

  it('17. with the tick and without a value F5 and F6 send and keep nothing and the form says why', async () => {
    for (const size of SIZES) {
      const manager = world();
      const w = await home(size, manager);
      await openAdd(w);
      await typeName(w);
      await flip(w, true);
      for (const blank of ['', '   ']) {
        await focusOn(w, 'value');
        for (const c of blank) await send(w, c);
        await w.see('Paste the secret first.');
        await send(w, '\x1b[15~');
        await send(w, '\x1b[17~');
        await tick(400);
        expect(w.text()).toContain('Add a setting to Community Bot');
      }
      expect(asked(manager).filter((b) => b.settings?.[NAME] !== undefined && b.secrets)).toEqual([]);
      expect(saves(manager)).toEqual([]);
      await enterValue(w, SECRET);
      await w.gone('Paste the secret first.');
      await pressSave(w, 'Save and restart');
      await done(w);
      expect(saves(manager)).toEqual([marked(SECRET)]);
      await endPrograms();
    }
  });

  it('18. no button and no field changes its place while the tick goes on and off and F3 is used', async () => {
    for (const size of SIZES) {
      const manager = world();
      savedOnes(manager);
      const w = await home(size, manager);
      const all = () => places(w, /^(form |Use a saved one$|name$|value$|secret$)/);
      await openAdd(w);
      await w.see(`[ ] ${TICK}`);
      const before = all();
      expect(Object.keys(before)).toEqual(expect.arrayContaining(['name', 'value', 'secret', 'form save', 'form keep', 'Use a saved one', 'form cancel', 'form help']));
      expect(before.secret.row).toBeGreaterThan(before.value.row);
      const same = (when: string) => expect(all(), `${when}, ${size}`).toEqual(before);
      await flip(w, true);
      same('the tick on');
      await typeName(w);
      await enterValue(w, SECRET);
      await w.see('Save and restart');
      same('a value and the answer of the manager');
      await flip(w, false);
      same('the tick off');
      await pick(w);
      await w.see(`[x] ${TICK}`);
      same('a saved one');
      await flip(w, false);
      await says(w, TOOK_OUT);
      same('the saved one taken out');
      await endPrograms();
    }
  });

  it('the field "Its name" takes no paste, so a secret that lands there is not drawn and not sent', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world();
      const w = await home(size, manager, how);
      await openAdd(w);
      await focusOn(w, 'name');
      await w.paste(SECRET);
      await says(w, NO_PASTE);
      neverShown(w, SECRET);
      await typeName(w);
      await tick(400);
      expect(JSON.stringify(manager.requests)).not.toContain(SECRET);
      await endPrograms();
    }
  });
});

describe('NM239T further paths of a marked setting', () => {
  const OLD = 'a-plain-one-from-before';

  it('19. a plain one that was lost and then marked stays a change when its own work settles the plain one', async () => {
    const manager = world([community({ envAnswer: { storeBroken: true } })]);
    const w = await home(BIG, manager);
    await keep(w, 'German', false);
    manager.failNext(SAVE, 'lost');
    await saveAll(w);
    await done(w);
    await stands(w, "sent, can't confirm");
    await openOwn(w);
    await flip(w, true);
    await w.press('Keep for later');
    await stands(w, "sent, can't confirm");
    Object.assign(manager.bot('community'), { envAnswer: {}, pendingApply: true });
    await w.program.session.refresh();
    await w.gone('damaged');
    await stands(w, 'changed to a secret, not saved');
    await saveAll(w);
    await done(w);
    await stands(w, 'saved, hidden');
    expect(saves(manager)).toEqual([plain('German'), marked('German')]);
  });

  it('20. a plain one that was saved as a secret is hidden before the settings are read again, also when an answer from before the save comes late', async () => {
    const manager = world([withOwn(OLD)]);
    const w = await home(BIG, manager);
    await openOwn(w);
    await flip(w, true);
    await w.press('Keep for later');
    await stands(w, 'changed to a secret, not saved');
    const { request } = manager.client;
    const gates: Array<() => void> = [];
    vi.spyOn(manager.client, 'request').mockImplementation(async (method, path, opts) => {
      const r = await request(method, path, opts);
      if (method === 'GET' && path.endsWith('/env')) await new Promise<void>((resolve) => { gates.push(resolve); });
      return r;
    });
    // This one is read with the plain value, and answered after the save.
    manager.bot('community').pendingApply = true;
    await w.program.session.refresh();
    await pollUntil(() => gates.length === 1);
    manager.bot('community').pendingApply = false;
    await w.program.session.refresh();
    await pollUntil(() => gates.length === 2);
    await saveAll(w, '');
    await done(w, CHOSEN);
    await stands(w, 'saved, hidden');
    const shown = w.program.terminal.log.length;
    for (const go of gates.slice(0, 2)) {
      go();
      await tick(60);
      await stands(w, 'saved, hidden');
    }
    for (const go of gates) go();
    await tick(60);
    await stands(w, 'saved, hidden');
    expect(w.program.terminal.log.slice(shown).join('')).not.toContain(OLD);
    expect(saves(manager)).toEqual([marked(OLD)]);
  });

  it('21. a picked one that was lost, dropped and typed anew without the tick is taken out and never sent in plain', async () => {
    const manager = world();
    savedOnes(manager);
    const w = await home(BIG, manager);
    await keepPicked(w);
    manager.failNext(SAVE, 'no answer');
    await saveAll(w);
    await says(w, "Can't confirm whether the changes of Community Bot were saved");
    await w.press('Close');
    await chooseRow(w, NAME);
    await w.press('Drop it');
    await w.gone("sent, can't confirm");
    const from = manager.requests.length;
    await fill(w, PICKED, false);
    await w.press('Save');
    await says(w, TOOK_OUT);
    expect(w.text()).not.toContain('***');
    await enterValue(w, 'German');
    await pressSave(w, 'Save and restart');
    await done(w);
    expect(saves(manager)).toEqual([marked(PICKED), plain('German')]);
    expect(JSON.stringify(manager.requests.slice(from))).not.toContain(PICKED);
    neverShown(w, PICKED);
  });

  it.each([['hidden by its address', 'redis://u:p@h/0'], ['plain', OLD]])('22. a saved secret that is picked into a stored one (%s) goes out with its name', async (_what, before) => {
    const manager = world([withOwn(before)]);
    savedOnes(manager);
    const w = await home(BIG, manager);
    await openOwn(w);
    await pick(w);
    await pressSave(w, 'Save and restart');
    await done(w);
    await stands(w, 'saved, hidden');
    expect(saves(manager)).toEqual([marked(PICKED)]);
    eachIs(manager, 0, marked(PICKED));
    neverShown(w, PICKED);
  });

  it.each([['F5 at once', false], ['kept for later first', true]])('24. a value typed into one that is hidden by its address alone stays hidden, as its form says (%s)', async (_way, isKept) => {
    const manager = world([withOwn('redis://u:p@h/0')]);
    const w = await home(BIG, manager);
    await stands(w, 'saved, hidden');
    await openOwn(w);
    await says(w, SENTENCE);
    const from = manager.requests.length;
    await enterValue(w, SECRET);
    await checkedAs(manager, marked(SECRET));
    if (isKept) {
      await w.press('Keep for later');
      await stands(w, 'changed, not saved');
      await saveAll(w);
    } else await pressSave(w, 'Save and restart');
    await done(w);
    await stands(w, 'saved, hidden');
    expect(saves(manager)).toEqual([marked(SECRET)]);
    eachIs(manager, from, marked(SECRET));
    expect(manager.bot('community').chosen).toEqual([NAME]);
    neverShown(w, SECRET);
  });

  it('25. an added one whose name the screen knows has the sentence too, and its new value goes out with its name', async () => {
    const manager = world([community({ vars: [TOKEN_ROW], env: { LANGUAGE: 'English', APP_ID: 'redis://u:p@h/0' }, added: ['APP_ID'] })]);
    const w = await home(BIG, manager);
    await openOwn(w, 'Application id');
    await says(w, SENTENCE);
    expect(w.text()).not.toContain(TICK);
    await enterValue(w, SECRET);
    await pressSave(w, 'Save and restart');
    await done(w);
    await stands(w, 'saved, hidden', 'Application id');
    expect(saves(manager)).toEqual([marked(SECRET, 'APP_ID')]);
    neverShown(w, SECRET);
  });

  it('26. one whose saved value can not be read says how it becomes plain, and its new value goes out with its name', async () => {
    const manager = world([community({ vars: [TOKEN_ROW, row(NAME, '', { sensitive: true, isSet: true, undecryptable: true })] })]);
    const w = await home(BIG, manager);
    await openOwn(w);
    await says(w, `The saved value can't be read any more. Enter it again. ${SENTENCE}`);
    await enterValue(w, SECRET);
    await pressSave(w, 'Save and restart');
    await done(w);
    expect(saves(manager)).toEqual([marked(SECRET)]);
    neverShown(w, SECRET);
  });

  describe('27. a saved secret picked into a row that the bot describes, which is hidden for its old value alone', () => {
    const CACHE = 'REDIS_URL';
    const cache = () => {
      const manager = world([community({ vars: [TOKEN_ROW, row(CACHE, 'Cache address', { sensitive: true, isSet: true })], judged: [CACHE] })]);
      manager.savedValues = [{ key: CACHE, value: PICKED, source: 'Old Bot' }];
      return manager;
    };
    const stillHidden = async (w: Walker, manager: OneManager) => {
      await stands(w, 'saved, hidden', 'Cache address');
      expect(manager.bot('community').chosen).toEqual([CACHE]);
      await openOwn(w, 'Cache address');
      await says(w, 'The one saved now stays hidden.');
      neverShown(w, PICKED);
    };

    it.each([['F5 at once', false], ['kept for later and opened again', true]])('goes out with its name, in the check too, and stays hidden (%s)', async (_way, isKept) => {
      const manager = cache();
      const w = await home(BIG, manager);
      await openOwn(w, 'Cache address');
      expect(w.text()).not.toContain(TICK);
      await pick(w);
      await checkedAs(manager, marked(PICKED, CACHE));
      if (isKept) {
        await w.press('Keep for later');
        await stands(w, 'changed, not saved', 'Cache address');
        await openOwn(w, 'Cache address');
        expect(w.text()).not.toContain(TICK);
      }
      await pressSave(w, 'Save and restart');
      await done(w);
      expect(saves(manager)).toEqual([marked(PICKED, CACHE)]);
      eachIs(manager, 0, marked(PICKED, CACHE));
      await stillHidden(w, manager);
    });

    it('goes out with its name after an edit, and again after a lost answer', async () => {
      const manager = cache();
      const w = await home(BIG, manager);
      await openOwn(w, 'Cache address');
      await pick(w);
      await focusOn(w, 'value');
      await w.type('x');
      manager.failNext(SAVE, 'no answer');
      await pressSave(w, 'Save and restart');
      await says(w, "Can't confirm whether the changes of Community Bot were saved");
      await w.press('Close');
      await saveAll(w);
      await done(w);
      expect(saves(manager)).toEqual([marked(`${PICKED}x`, CACHE), marked(`${PICKED}x`, CACHE)]);
      await stillHidden(w, manager);
    });

    it('a typed one in its place is what the person typed, and goes out without a name', async () => {
      const manager = cache();
      const w = await home(BIG, manager);
      await openOwn(w, 'Cache address');
      await pick(w);
      await focusOn(w, 'value');
      await send(w, '\x15');
      await enterValue(w, 'redis://cache/0');
      await pressSave(w, 'Save and restart');
      await done(w);
      expect(saves(manager)).toEqual([plain('redis://cache/0', CACHE)]);
      neverShown(w, PICKED);
    });
  });

  it('23. a plain one whose new value was covered by the tick stays covered once it is kept and opened again', async () => {
    const manager = world([withOwn(OLD)]);
    const w = await home(BIG, manager);
    await openOwn(w);
    await flip(w, true);
    await enterValue(w, SECRET);
    await flip(w, false);
    await w.see(starsOf(SECRET));
    await w.press('Keep for later');
    await stands(w, 'changed, not saved');
    await openOwn(w);
    await w.see(starsOf(SECRET));
    await w.see('[ ] Show the value');
    neverShown(w, SECRET);
  });
});

describe('NM239T the made-up manager answers about secrets as the real one', () => {
  const real = async () => ({ changes: await import('../../src/instance/changes'), env: await import('../../src/env/manager') });
  const SOURCE = 'https://example.com/somebody/modular-discord-bot';
  const post = (manager: OneManager, body: Body, check = false) => manager.client.request('POST', `/api/bots/community/changes${check ? '/check' : ''}`, { body });

  it('which settings are secrets', async () => {
    const { env } = await real();
    for (const key of [NAME, 'my_token', 'X_PASSWORD_Y', 'API_KEY_2', 'CLIENT_SECRET', 'DATA_BACKEND_URL', 'DATA_BACKEND', 'WEBUI_PORT', 'DISCORD_TOKEN']) {
      for (const value of [null, 'red', 'redis://u:p@h/0', 'redis://h/0']) for (const chosen of [[], [NAME]]) expect(isSecret(key, value, chosen), `${key} ${value}`).toBe(env.isSensitive(key, value, chosen));
    }
  });

  it('each refusal of a name in secrets, in the check and in the save, and nothing is stored', async () => {
    const { changes } = await real();
    const saved = { PLAIN_ONE: 'red' };
    for (const body of [
      { secrets: [NAME] }, { secrets: ['WEBUI_PORT', NAME] }, { settings: { DATA_BACKEND: 'file' }, secrets: ['DATA_BACKEND'] }, { removed: ['PLAIN_ONE'], secrets: ['PLAIN_ONE'] }, { secrets: ['LOST_ONE'] },
      { secrets: ['BOT_ID'] }, { secrets: ['DEV_SITE_URL'] }, { secrets: ['A B'] }, { secrets: ['A=B'] }, { secrets: [''] }, { secrets: ['__proto__'] },
    ] as Body[]) {
      const manager = world([community({ env: { ...saved }, added: ['PLAIN_ONE'], vars: [TOKEN_ROW, row('LOST_ONE', '', { isSet: true, undecryptable: true })] })]);
      const problems = changes.secretProblems(body, SOURCE, { saved, lost: ['LOST_ONE'] });
      expect(problems.length, JSON.stringify(body)).toBeGreaterThan(0);
      for (const check of [true, false]) {
        expect(await post(manager, body, check)).toMatchObject({ status: 400, body: { success: false, error: `${problems.map((p) => p.text).join(' ')} Nothing was saved.`, problems } });
      }
      expect(manager.bot('community').env).toEqual(saved);
    }
    for (const name of ['BOT_ID', 'A B', 'A=B']) {
      const { body } = await post(world(), marked('x', name));
      expect(body).toEqual({ success: false, error: `${changes.nameFault(name, SOURCE)} Nothing was saved.` });
    }
  });

  it('a choice: the names that are new ones, a row without a value, no restart for the choice alone, and its end with a removal', async () => {
    const manager = world([withOwn('red')]);
    const vars = async () => ((await manager.client.request('GET', '/api/bots/community/env')).body as { vars: Array<{ key: string }> }).vars.find((v) => v.key === NAME);
    const own = { key: NAME, displayLabel: '', description: '', required: false, isSet: true };
    const idle = () => pollUntil(() => !manager.bot('community').list.chain);
    expect(await vars()).toEqual({ ...own, sensitive: false, value: 'red' });
    expect((await post(manager, marked('red'), true)).body).toMatchObject({ need: 'none', text: CHOICE_ALONE });
    expect((await post(manager, { settings: { [NAME]: 'red', MY_TOKEN: 't' }, secrets: [NAME, 'MY_TOKEN'] }, true)).body).toMatchObject({ need: 'start' });
    expect((await post(manager, marked('red'))).body).toMatchObject({ need: 'none', saved: { settings: [NAME], removed: [], files: [], secrets: [NAME] } });
    await idle();
    expect(manager.bot('community').list.lastWork).toMatchObject({ outcome: 'good', text: CHOSEN });
    expect(await vars()).toEqual({ ...own, sensitive: true, value: '' });
    expect(((await post(manager, { ...marked('blue') })).body as { saved: unknown }).saved).toEqual({ settings: [NAME], removed: [], files: [] });
    await idle();
    await post(manager, { removed: [NAME] });
    await idle();
    expect(await vars()).toBeUndefined();
    await post(manager, plain('green'));
    await idle();
    expect(await vars()).toEqual({ ...own, sensitive: false, value: 'green' });
  });

  it('a store that refuses after a part was written: the names of both lists and the text', async () => {
    const { changes } = await real();
    for (const which of ['env', 'files'] as const) {
      const body: Body = { settings: { [NAME]: 'red', OTHER: 'blue' }, secrets: [NAME] };
      const manager = world([withOwn('red')]);
      manager.failNext(SAVE, { store: 'refuses', error: 'the disk is full', [which]: 'new' } as Parameters<OneManager['failNext']>[1]);
      const { status, body: said } = await post(manager, body);
      const record = { LANGUAGE: 'English', [NAME]: 'red' };
      const stores = {
        instance: { id: 'nobody', displayName: 'Community Bot', sourceUrl: SOURCE, envVars: record } as unknown as InstanceConfig, vars: record, lost: [] as string[], chosen: [] as string[],
        envRead: true, files: [], unreadable: [], filesRead: true, hasFilesStore: true,
      };
      const after = { ...stores, vars: { ...record, OTHER: 'blue' }, chosen: [NAME] };
      const judged = { changes: body, stores, after, secrets: [NAME] } as unknown as Parameters<typeof changes.refusedSave>[0];
      expect({ status, said }, which).toEqual({ status: 500, said: { success: false, ...changes.refusedSave(judged, { files: 'before', env: 'before', record: 'before', [which]: 'new', why: 'the disk is full' }) } });
    }
  });
});
