import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddForm, EnvHint } from '../../src/cli/tui/api';
import type { Control } from '../../src/cli/tui/ui';
import { BIG, clickCell, enter, flat, holdChecks, neverShown, places, says, SECRET, send } from './one-forms';
import { madeUp, madeUpSource, type MadeUpBot, OneManager, POLL } from './one-manager';
import { endPrograms, type Size, tick } from './one-terminal';
import { type How, SIZES, startWalker, type Walker } from './one-walk';
import { CHILD_TEST_MS, pollUntil } from './wait';

// NM239T, the form that adds a bot: a setting of one's own that is kept as a secret.

vi.setConfig({ testTimeout: CHILD_TEST_MS });

/** The programs of the case, each with its manager. */
const started: Array<[Walker, OneManager]> = [];
afterEach(async () => {
  for (const [w, manager] of started.splice(0)) for (const { value } of manager.savedValues) neverShown(w, value);
  await endPrograms();
});

const WAYS = (['clicks', 'keys'] as How[]).flatMap((how) => SIZES.map((size) => [how, size] as const));
const MINE = 'a-value-of-my-own-that-nobody-may-see-13579';
const OTHER = 'another-value-that-nobody-may-see-24680';
const TICK = 'Keep it as a secret';
const SHOW = 'Show the value';
const STAYS = 'It stays hidden, here and once it is saved.';
const TAKEN_OUT = 'Its value: the saved secret was taken out, since the tick is off.';
const NOT_LISTED = 'It is not in the list of your bots now.';
const DONE = 'poll-bot was added and started. It is online.';
const VARS = { DISCORD_TOKEN: SECRET, GUILD_ID: '100000000000000009', CLIENT_ID: '200000000000000009', LANGUAGE: 'English' };
/** A bot whose own code and port the manager reads from its record. */
const MODULAR = 'https://example.com/somebody/modular-discord-bot';

const hint = (key: string, over: Partial<EnvHint> = {}): EnvHint => ({ key, displayLabel: key, description: '', defaultValue: '', required: false, sensitive: false, ...over });
const world = (bots: MadeUpBot[] = []) => new OneManager({ bots, options: { borders: 'ascii' } });
/** One bot is there already, and a work goes on only when the case says so. */
const held = () => Object.assign(world([madeUp('community', 'Community Bot')]), { stepMs: null, onlineMs: null });
const codeWorld = (vars: EnvHint[]) => Object.assign(world(), { web: [madeUpSource('poll', POLL, { envs: { vars } })] });
/** The forms that were sent, each without its mark. */
const withoutMark = ({ request: _request, ...form }: AddForm): AddForm => form;
const sent = (manager: OneManager) => manager.requests.filter((r) => r.method === 'POST' && r.path === '/api/bots/add').map((r) => withoutMark(r.body as AddForm));

const controls = (w: Walker) => (w.ui as unknown as { order: Array<Control & { id: string }> }).order;
const controlOf = (w: Walker, id: string | undefined) => controls(w).find((c) => c.id === id);
/** The ids of the names or of the values of the settings of one's own, in their order. */
const ownIds = (w: Walker, part: 'name' | 'value') => controls(w).map((c) => c.id).filter((id) => /^own \d+ /.test(id) && id.endsWith(part));

/** Turns the wheel until the control is in view. */
async function inView(w: Walker, id: string): Promise<Control> {
  for (const dir of ['down', 'up'] as const) for (let i = 0; !controlOf(w, id)?.h && w.text().includes(`more rows ${dir === 'down' ? 'below' : 'above'}`) && i < 30; i++) await w.wheel(dir === 'down' ? 'below' : 'above', dir);
  const c = controlOf(w, id);
  if (!c?.h) throw new Error(`${id} is not in view:\n${w.text()}`);
  return c;
}
async function focus(w: Walker, id: string): Promise<void> {
  if (w.how === 'clicks') {
    const c = await inView(w, id);
    await clickCell(w, c.x + 3, c.y);
  } else for (let i = 0; w.ui.focused !== id && i < 80; i++) await w.key('tab');
  if (w.ui.focused !== id) throw new Error(`${id} never had the focus:\n${w.text()}`);
}
/** Presses a line or a button of the form, by a click or with Enter. */
async function act(w: Walker, id: string): Promise<void> {
  if (w.how === 'clicks') {
    const c = await inView(w, id);
    return clickCell(w, c.x + 3, c.y);
  }
  await focus(w, id);
  await w.key('enter');
}
async function fill(w: Walker, id: string, text: string): Promise<void> {
  await focus(w, id);
  if (text) await enter(w, text);
  else await send(w, '\x15');
}

async function start(manager: OneManager, size: Size = BIG, how: How = 'keys'): Promise<Walker> {
  const w = await startWalker(how, size, manager);
  started.push([w, manager]);
  await pollUntil(() => w.program.session.list.readAt !== null);
  await tick(manager.bots.length ? 350 : 0);
  await w.settle();
  return w;
}
/** Opens the form and waits for what the bot needs. */
async function openForm(manager: OneManager, size: Size = BIG, how: How = 'keys', url = POLL): Promise<Walker> {
  const w = await start(manager, size, how);
  await w.press('Add a bot');
  await w.see('Address of its code');
  await enter(w, url);
  await w.key('enter');
  await says(w, 'The branch "');
  return w;
}
async function values(w: Walker): Promise<void> {
  await fill(w, 'value DISCORD_TOKEN', SECRET);
  await fill(w, 'value GUILD_ID', VARS.GUILD_ID);
  await fill(w, 'value CLIENT_ID', VARS.CLIENT_ID);
}
/** The form of the poll bot with every needed value and "More settings" open. */
async function filledForm(manager: OneManager, size: Size = BIG, how: How = 'keys', url = POLL): Promise<Walker> {
  const w = await openForm(manager, size, how, url);
  await values(w);
  await act(w, 'more');
  return w;
}
const press = async (w: Walker, label: string) => {
  await w.press(label);
  await w.settle();
};
/** Adds a setting of one's own and gives back the id of its value, which has the focus. */
async function addOwn(w: Walker, name: string, value = ''): Promise<string> {
  await act(w, 'add own');
  await w.type(name);
  await w.key('tab');
  if (value) await w.paste(value);
  return ownIds(w, 'value').at(-1)!;
}

/** The tick of the setting whose value has this id: the control that Tab reaches first after the value. */
async function tickUnder(w: Walker, value: string): Promise<{ id: string; on: boolean }> {
  await focus(w, value);
  await w.key('tab');
  const id = w.ui.focused!;
  const { x, y } = controlOf(w, id)!;
  const text = w.program.terminal.lines()[y].slice(x);
  const [, mark] = new RegExp(`^> \\[([x ])\\] ${TICK}`).exec(text) ?? [];
  if (!mark) throw new Error(`no tick "${TICK}" stands under ${value}:\n${w.text()}`);
  return { id, on: mark === 'x' };
}
/** Turns the tick on or off; it has to stand the other way before. */
async function keepSecret(w: Walker, value: string, on: boolean): Promise<void> {
  const { id, on: before } = await tickUnder(w, value);
  expect(before, w.text()).toBe(!on);
  if (w.how === 'clicks') await clickCell(w, controlOf(w, id)!.x + 3, controlOf(w, id)!.y);
  else await w.key(' ');
  expect((await tickUnder(w, value)).on, w.text()).toBe(on);
}
const isKept = async (w: Walker, value: string) => (await tickUnder(w, value)).on;
/** What the field of this id draws between its brackets. */
const drawn = (w: Walker, id: string) => {
  const { x, y, w: cells } = controlOf(w, id)!;
  return w.program.terminal.lines()[y].slice(x + 1, x + cells - 1).trim();
};
const stars = (text: string) => '*'.repeat(text.length);

/** Chooses the saved secret of Old Bot for the setting of one's own whose value has this id. */
async function pick(w: Walker, value: string, name: string): Promise<void> {
  await focus(w, value);
  await press(w, 'Use a saved one');
  await w.see(`Use a saved one for ${name}`);
  await w.see('from Old Bot');
  await w.key('enter');
  await w.gone('from Old Bot');
}
/** Fills in the settings of the earlier bot whose name stands in the form. */
async function useEarlier(w: Walker, told: string): Promise<void> {
  await says(w, 'Fill in the settings of the earlier bot');
  await act(w, 'earlier');
  await says(w, told);
}
/** F5, and no answer comes. */
async function lose(w: Walker, manager: OneManager): Promise<void> {
  const count = sent(manager).length;
  manager.failNext('POST /api/bots/add', 'no answer');
  await press(w, 'Add the bot');
  await pollUntil(() => sent(manager).length === count + 1);
  // The sentence of an earlier lost answer can still stand until the list is read again.
  const lists = manager.count('GET', '/api/bots');
  await pollUntil(() => manager.count('GET', '/api/bots') > lists);
  await tick(100);
  await says(w, NOT_LISTED);
}
/** The manager stores this form, as if the request without an answer had reached it late, and the list shows the bot. */
async function arrives(w: Walker, manager: OneManager, form: AddForm): Promise<void> {
  await manager.client.request('POST', '/api/bots/add', { body: form });
  void w.program.session.refresh();
}
/** The next form is refused, so that it stays open for the case to read what was sent. */
async function sendOnce(w: Walker, manager: OneManager): Promise<AddForm> {
  const count = sent(manager).length;
  manager.failNext('POST /api/bots/add', { error: 'docker does not answer.' });
  await press(w, 'Add the bot');
  await pollUntil(() => sent(manager).length === count + 1);
  await says(w, 'docker does not answer.');
  return sent(manager).at(-1)!;
}

describe('nm239t the add form: what is kept as a secret is hidden and sent with its name', () => {
  it.each(WAYS)('a marked setting goes through a failed add, C and the home and is never shown, by %s at %s', async (how, size) => {
    const manager = world();
    manager.failNext('POST /api/bots/add', { error: 'npm failed', atStep: 'build' });
    const w = await filledForm(manager, size, how);
    await keepSecret(w, await addOwn(w, 'MY_PIN', MINE), true);
    await says(w, STAYS);
    await press(w, 'Add the bot');
    await says(w, 'npm failed');
    const first = { form: expect.any(String), sourceId: 'poll', name: 'poll-bot', vars: { ...VARS, MY_PIN: MINE }, secrets: ['MY_PIN'] };
    expect(sent(manager)).toEqual([first]);

    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    await act(w, 'more');
    await focus(w, ownIds(w, 'value')[0]);
    await w.see('MY_PIN: saved, hidden');
    expect(w.text()).not.toContain(TICK);
    await w.press('Cancel');
    await w.gone('Change what was typed for');
    await w.press('Close');
    await says(w, 'Needs doing: its adding did not end well.');
    await w.key('2');
    await pollUntil(() => manager.requests.some((r) => /\/env$/.test(r.path)));
    await w.see('saved, hidden');
    if (size[0] === BIG[0]) await w.program.until(() => /MY_PIN +saved, hidden/.test(w.text()));

    // A new value of each hidden one goes out with its name: nothing tells which of them a person chose.
    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    await act(w, 'more');
    await fill(w, ownIds(w, 'value')[0], OTHER);
    await press(w, 'Add the bot');
    await says(w, DONE);
    const [, second] = sent(manager);
    expect({ ...second, keep: [...second.keep!].sort() }).toEqual({ ...first, form: sent(manager)[0].form, vars: { MY_PIN: OTHER }, keep: Object.keys(VARS).sort(), secrets: ['MY_PIN'] });
    expect(sent(manager)).toHaveLength(2);
    for (const secret of [SECRET, MINE, OTHER]) neverShown(w, secret);
  });

  it.each([['WEBHOOK_URL', 'the bot describes'], ['APP_ID', 'the screen has a name for']])('a marked %s, which %s once it is stored, goes out with its name when it gets a new value', async (key) => {
    const manager = codeWorld([hint('DISCORD_TOKEN', { sensitive: true }), hint('GUILD_ID'), hint('CLIENT_ID'), hint('WEBHOOK_URL', { displayLabel: 'Webhook' })]);
    manager.failNext('GET /api/sources/poll/envs', { error: 'busy' });
    manager.failNext('POST /api/bots/add', { error: 'npm failed', atStep: 'build' });
    const w = await start(manager);
    await w.press('Add a bot');
    await w.see('Address of its code');
    await enter(w, POLL);
    await w.key('enter');
    await says(w, 'what the bot needs could not be read: busy.');
    await values(w);
    await act(w, 'more');
    await keepSecret(w, await addOwn(w, key, MINE), true);
    await press(w, 'Add the bot');
    await says(w, 'npm failed');
    expect(sent(manager)[0]).toMatchObject({ vars: { [key]: MINE }, secrets: [key] });

    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    expect(ownIds(w, 'value')).toEqual([]);
    await fill(w, `value ${key}`, OTHER);
    const form = await sendOnce(w, manager);
    expect(form.vars[key]).toBe(OTHER);
    expect(form.secrets).toEqual([key]);

    // What the manager says of it stands at its row.
    const WHY = `${key} is not taken.`;
    const { request } = manager.client;
    const spy = vi.spyOn(manager.client, 'request').mockImplementation((method, path, opts) => {
      if (path !== '/api/bots/add') return request(method, path, opts);
      spy.mockRestore();
      return Promise.resolve({ status: 400, ok: false, body: { success: false, error: `${WHY} Nothing was changed.`, problems: [{ key, text: WHY }] } });
    });
    await press(w, 'Add the bot');
    await says(w, `${WHY} Nothing was changed.`);
    await w.see(`: ${WHY}`);
    for (const secret of [SECRET, MINE, OTHER]) neverShown(w, secret);
  });

  it('sends only the marked ones in secrets, and no such field without one', async () => {
    const manager = world();
    const w = await filledForm(manager);
    const pin = await addOwn(w, 'MY_PIN', MINE);
    await addOwn(w, 'COLOUR', 'red');
    const plain = await sendOnce(w, manager);
    expect(plain).toEqual({ form: expect.any(String), sourceId: 'poll', name: 'poll-bot', vars: { ...VARS, MY_PIN: MINE, COLOUR: 'red' } });
    await keepSecret(w, pin, true);
    expect(await sendOnce(w, manager)).toEqual({ ...plain, secrets: ['MY_PIN'] });
    await keepSecret(w, pin, false);
    expect(await sendOnce(w, manager)).toEqual(plain);
  });

  it('the tick turns Show off and takes its place, stays over an emptied field, and lays nothing open when it is turned off', async () => {
    const manager = world();
    const w = await filledForm(manager);
    const SEEN = 'a-value-that-is-shown-first';
    const pin = await addOwn(w, 'MY_PIN', SEEN);
    const { id } = await tickUnder(w, pin);
    await w.key('tab');
    await w.key(' ');
    await w.see(`[x] ${SHOW}`);
    expect(drawn(w, pin)).toBe(SEEN);
    const row = w.program.terminal.lines().findIndex((l) => l.includes(SHOW));
    expect(row).toBe(controlOf(w, id)!.y + 1);

    await keepSecret(w, pin, true);
    expect(w.text()).not.toContain(SHOW);
    expect(w.program.terminal.lines()[row]).toContain(STAYS);
    expect(w.text()).not.toContain(SEEN);
    await fill(w, pin, '');
    expect(await isKept(w, pin)).toBe(true);
    await fill(w, pin, MINE);
    expect(await isKept(w, pin)).toBe(true);
    expect(w.text()).toContain(`[${stars(MINE)} `);
    expect(await sendOnce(w, manager)).toMatchObject({ vars: { MY_PIN: MINE }, secrets: ['MY_PIN'] });

    await keepSecret(w, pin, false);
    await w.see(`[ ] ${SHOW}`);
    expect(w.text()).not.toContain(STAYS);
    expect(w.text()).toContain(`[${stars(MINE)} `);
    neverShown(w, MINE);
  });

  it('a marked setting without a value holds F5 back and says why', async () => {
    const manager = world();
    const w = await filledForm(manager);
    const pin = await addOwn(w, 'MY_PIN');
    await keepSecret(w, pin, true);
    const WHY = 'MY_PIN is kept as a secret, so it needs a value. Paste it, or take the setting off.';
    for (const text of ['', '   ']) {
      if (text) await fill(w, pin, text);
      await says(w, WHY);
      await send(w, '\x1b[15~');
      await tick(100);
      expect(sent(manager)).toEqual([]);
    }
    await fill(w, pin, MINE);
    expect(flat(w)).not.toContain(WHY);
    await fill(w, pin, '');
    await says(w, WHY);
    await keepSecret(w, pin, false);
    expect(flat(w)).not.toContain(WHY);
    const form = await sendOnce(w, manager);
    expect(form).not.toHaveProperty('secrets');
    expect(form.vars).toEqual({ ...VARS, MY_PIN: '' });
  });

  it('the name of a setting of one\'s own takes no paste, and the pasted text is never drawn', async () => {
    const manager = world();
    const w = await filledForm(manager);
    await act(w, 'add own');
    await w.paste(MINE);
    await says(w, 'A name is typed here, not pasted. A secret belongs into the value.');
    expect(drawn(w, ownIds(w, 'name')[0])).toBe('');
    await w.type('MY_PIN');
    expect((await sendOnce(w, manager)).vars).toEqual({ ...VARS, MY_PIN: '' });
    neverShown(w, MINE);
  });
});

describe('nm239t the add form: a request without an answer', () => {
  it('the tick turned on after it is another body, with secrets, and the tick off again is the first one', async () => {
    const manager = held();
    const w = await filledForm(manager);
    const pin = await addOwn(w, 'MY_PIN', MINE);
    await lose(w, manager);
    await keepSecret(w, pin, true);
    await lose(w, manager);
    // Nothing was changed, so the last form goes out again as it was.
    await lose(w, manager);
    await keepSecret(w, pin, false);
    await lose(w, manager);
    const [first, second, third, fourth] = sent(manager);
    expect(first).toEqual({ form: expect.any(String), sourceId: 'poll', name: 'poll-bot', vars: { ...VARS, MY_PIN: MINE } });
    expect(second).toEqual({ ...first, secrets: ['MY_PIN'] });
    expect(third).toEqual(second);
    expect(fourth).toEqual(first);
    neverShown(w, MINE);
  });

  it('the tick turned off after it is another body, without secrets, and the tick on again is the first one', async () => {
    const manager = held();
    const w = await filledForm(manager);
    const pin = await addOwn(w, 'MY_PIN', MINE);
    await keepSecret(w, pin, true);
    await lose(w, manager);
    await keepSecret(w, pin, false);
    await lose(w, manager);
    await keepSecret(w, pin, true);
    await lose(w, manager);
    const [first, second, third] = sent(manager);
    expect(first).toMatchObject({ vars: { MY_PIN: MINE }, secrets: ['MY_PIN'] });
    const { secrets: _secrets, ...plain } = first;
    expect(second).toEqual(plain);
    expect(third).toEqual(first);
    neverShown(w, MINE);
  });

  it('a saved secret that the tick takes out after it is not sent again', async () => {
    const manager = held();
    manager.savedValues = [{ key: 'MY_PIN', value: MINE, source: 'Old Bot' }];
    const w = await filledForm(manager);
    const pin = await addOwn(w, 'MY_PIN');
    await pick(w, pin, 'MY_PIN');
    await lose(w, manager);
    await keepSecret(w, pin, false);
    await says(w, TAKEN_OUT);
    await lose(w, manager);
    const [first, second] = sent(manager);
    expect(first).toMatchObject({ vars: { MY_PIN: MINE }, secrets: ['MY_PIN'] });
    const { secrets: _secrets, ...plain } = first;
    expect(second).toEqual({ ...plain, vars: { ...VARS, MY_PIN: '' } });
  });

  it.each([false, true])('the tick changed (turned on: %s), and the bot comes with the old form: the form stays and says so', async (on) => {
    const manager = held();
    const w = await filledForm(manager);
    const pin = await addOwn(w, 'MY_PIN', MINE);
    if (!on) await keepSecret(w, pin, true);
    await lose(w, manager);
    await keepSecret(w, pin, on);
    await arrives(w, manager, sent(manager)[0]);
    await says(w, 'poll-bot was added with what was sent before. What you changed since then is not in it.');
    await says(w, 'Change what was typed for poll-bot');
    await keepSecret(w, pin, !on);
    await says(w, 'poll-bot was added with what stands here.');
    neverShown(w, MINE);
  });

  it('lost twice with the tick changed between: says that it can not confirm which form the bot has', async () => {
    const manager = held();
    const w = await filledForm(manager);
    const pin = await addOwn(w, 'MY_PIN', MINE);
    await lose(w, manager);
    await keepSecret(w, pin, true);
    await lose(w, manager);
    await arrives(w, manager, sent(manager)[0]);
    const WHICH = 'poll-bot was added, but can\'t confirm which of the forms that you sent it has. "Go to that bot" shows its settings.';
    await says(w, WHICH);
    await keepSecret(w, pin, false);
    await says(w, WHICH);
    neverShown(w, MINE);
  });

  it('F9 that fills the form from the bot keeps the tick of what was typed, and hides it', async () => {
    const LATER = 'a-later-value-that-nobody-may-see-97531';
    const manager = held();
    manager.failNext('GET /api/sources/poll/envs', { error: 'busy' });
    const w = await start(manager);
    await w.press('Add a bot');
    await w.see('Address of its code');
    await enter(w, POLL);
    await w.key('enter');
    await says(w, 'what the bot needs could not be read: busy.');
    await values(w);
    await act(w, 'more');
    const plain = await addOwn(w, 'COLOUR', MINE);
    await keepSecret(w, await addOwn(w, 'MY_PIN', OTHER), true);
    await lose(w, manager);
    await keepSecret(w, plain, true);
    await keepSecret(w, await addOwn(w, 'LATER', LATER), true);
    await arrives(w, manager, sent(manager)[0]);
    await says(w, 'What you changed since then is not in it.');
    await press(w, 'Look again');
    await pollUntil(() => controlOf(w, 'value LANGUAGE') && !flat(w).includes('could not be read'));
    const form = await sendOnce(w, manager);
    expect({ ...form, secrets: [...form.secrets ?? []].sort() }).toEqual({ ...sent(manager)[0], vars: { DISCORD_TOKEN: SECRET, LANGUAGE: 'English', COLOUR: MINE, MY_PIN: OTHER, LATER }, keep: ['GUILD_ID', 'CLIENT_ID'], secrets: ['COLOUR', 'DISCORD_TOKEN', 'LATER', 'MY_PIN'] });
    for (const secret of [SECRET, MINE, OTHER, LATER]) neverShown(w, secret);
  });

  it('what another window added holds F5 also in a form whose code could not be read, once its bot was found', async () => {
    const manager = held();
    manager.failNext('GET /api/sources/poll/envs', { error: 'busy' });
    const w = await start(manager);
    await w.press('Add a bot');
    await w.see('Address of its code');
    await enter(w, POLL);
    await w.key('enter');
    await says(w, 'what the bot needs could not be read: busy.');
    await values(w);
    await lose(w, manager);
    await fill(w, 'value GUILD_ID', '555');
    await arrives(w, manager, sent(manager)[0]);
    await says(w, 'What you changed since then is not in it.');
    const bot = manager.bots.at(-1)!;
    (bot.list.adding as { vars: string[] }).vars.push('MY_NEW');
    void w.program.session.refresh();
    await says(w, 'MY_NEW was added in another window since this form was filled. Look again (F9) brings it in; what you typed stays.');
    const count = sent(manager).length;
    await send(w, '\x1b[15~');
    await tick(200);
    expect(sent(manager)).toHaveLength(count);
  });
});

describe('nm239t the add form: a refusal about a setting of one\'s own', () => {
  const WHY = "WEBUI_PORT can't be kept as a secret: the manager itself has to read it.";
  /** One row cuts the reason; the line of the form has it whole. */
  const MARK = "Its value: WEBUI_PORT can't be kept as a secret:";

  it.each(WAYS)('stands at its field, goes with a change of the value or of the tick, and keeps both, by %s at %s', async (how, size) => {
    const manager = world();
    manager.web = [madeUpSource('poll', MODULAR)];
    const w = await filledForm(manager, size, how, MODULAR);
    const port = await addOwn(w, 'WEBUI_PORT', '8080');
    await keepSecret(w, port, true);
    await press(w, 'Add the bot');
    await says(w, `${WHY} Nothing was added.`);
    await focus(w, port);
    await w.see(MARK);
    expect(w.text()).toContain('[**** ');
    expect(await isKept(w, port)).toBe(true);

    await fill(w, port, '8081');
    expect(w.text()).not.toContain(MARK);
    await says(w, 'The form was changed since the manager refused it.');
    await fill(w, port, '8080');
    await w.see(MARK);
    await keepSecret(w, port, false);
    await focus(w, port);
    expect(w.text()).not.toContain(MARK);
    await says(w, 'The form was changed since the manager refused it.');
    await keepSecret(w, port, true);
    await focus(w, port);
    await w.see(MARK);

    await keepSecret(w, port, false);
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
    const [first, second] = sent(manager);
    expect(first).toMatchObject({ vars: { ...VARS, WEBUI_PORT: '8080' }, secrets: ['WEBUI_PORT'] });
    const { secrets: _secrets, ...plain } = first;
    expect(sent(manager)).toHaveLength(2);
    expect(second).toEqual(plain);
  });
});

describe('nm239t the add form: saved secrets for settings of one\'s own', () => {
  it.each(WAYS)('F3 goes into the setting in use, turns its tick on and leaves the other alone, by %s at %s', async (how, size) => {
    const manager = world();
    manager.savedValues = [{ key: 'MY_PIN', value: MINE, source: 'Old Bot' }];
    const w = await filledForm(manager, size, how);
    const first = await addOwn(w, 'MY_PIN');
    const second = await addOwn(w, 'COLOUR', 'red');
    await pick(w, first, 'MY_PIN');
    expect(await isKept(w, first)).toBe(true);
    expect(await isKept(w, second)).toBe(false);
    const form = await sendOnce(w, manager);
    expect(form.vars).toEqual({ ...VARS, MY_PIN: MINE, COLOUR: 'red' });
    expect(form.secrets).toEqual(['MY_PIN']);
  });

  it('F3 into a hidden row of the bot sends its name, and so does one picked in place of the same text after a lost answer', async () => {
    const manager = Object.assign(held(), { web: [madeUpSource('poll', POLL, { envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true }), hint('REDIS_URL', { displayLabel: 'Cache address', sensitive: true })] } })] });
    manager.savedValues = [{ key: 'REDIS_URL', value: MINE, source: 'Old Bot' }];
    const w = await openForm(manager);
    await fill(w, 'value REDIS_URL', MINE);
    await lose(w, manager);
    await pick(w, 'value REDIS_URL', 'Cache address');
    await lose(w, manager);
    // Nothing was changed, so the last form goes out again as it was.
    await lose(w, manager);
    const [first, second, third] = sent(manager);
    expect(first.vars).toMatchObject({ REDIS_URL: MINE });
    expect(first).not.toHaveProperty('secrets');
    expect(second).toEqual({ ...first, secrets: ['REDIS_URL'] });
    expect(third).toEqual(second);
    await arrives(w, manager, second);
    await says(w, 'can\'t confirm which of the forms that you sent it has.');
  });

  it('a bot that comes with the form of a lost answer, which had a picked one in a hidden row, has all that stands in the form', async () => {
    const manager = held();
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: MINE, source: 'Old Bot' }];
    const w = await openForm(manager);
    await fill(w, 'value GUILD_ID', '1');
    await fill(w, 'value CLIENT_ID', '2');
    await pick(w, 'value DISCORD_TOKEN', 'Discord token');
    await lose(w, manager);
    await arrives(w, manager, sent(manager)[0]);
    await pollUntil(() => !w.text().includes('Address of its code'));
    expect(sent(manager)[0].secrets).toEqual(['DISCORD_TOKEN']);
  });

  it('F3 stands while the name, the value or the tick of such a setting has the focus', async () => {
    const manager = world();
    manager.savedValues = [{ key: 'MY_PIN', value: MINE, source: 'Old Bot' }];
    const w = await filledForm(manager);
    await act(w, 'add own');
    const offers = () => expect(w.buttons(), w.text()).toContainEqual({ label: 'Use a saved one', key: 'f3' });
    offers();
    await w.type('MY_PIN');
    offers();
    const [value] = ownIds(w, 'value');
    await focus(w, value);
    offers();
    await tickUnder(w, value);
    offers();
    await press(w, 'Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.gone('from Old Bot');
    expect(await isKept(w, value)).toBe(true);
    expect(await sendOnce(w, manager)).toMatchObject({ vars: { DISCORD_TOKEN: SECRET, MY_PIN: MINE }, secrets: ['MY_PIN'] });
  });

  it('a setting that is taken off while the list of the saved ones is open gets nothing, and the form says so', async () => {
    const manager = world();
    manager.savedValues = [{ key: 'MY_OWN', value: MINE, source: 'Old Bot' }];
    manager.earlier = { 'poll-bot': { envs: [{ key: 'MY_OWN', value: 'one' }] }, second: { envs: [{ key: 'LANGUAGE', value: 'German' }] } };
    const w = await filledForm(manager);
    await useEarlier(w, '1 setting of the earlier bot is filled in.');
    await fill(w, 'name', 'second');
    await says(w, 'Fill in the settings of the earlier bot');
    const answer = holdChecks(manager, /^\/api\/recover-envs/);
    await act(w, 'earlier');
    await says(w, 'Reading the settings of the earlier bot.');
    await focus(w, ownIds(w, 'value')[0]);
    await press(w, 'Use a saved one');
    await w.see('from Old Bot');
    answer();
    await pollUntil(() => manager.requests.filter((r) => r.path.startsWith('/api/recover-envs')).length === 2);
    await tick(150);
    await w.settle();
    await w.key('enter');
    await w.gone('from Old Bot');
    await says(w, 'The saved secret for MY_OWN was not put in, since that setting is not in the form any more.');
    const form = await sendOnce(w, manager);
    expect(form.vars).toEqual({ ...VARS, LANGUAGE: 'German' });
    expect(form).not.toHaveProperty('secrets');
  });

  it.each((['saved', 'earlier'] as const).flatMap((from) => (['as it came', 'edited', 'typed anew'] as const).map((then) => [from, then] as const)))('the tick off takes out a secret of %s, %s, unless the person typed the whole value', async (from, then) => {
    const manager = world();
    manager.savedValues = [{ key: 'MY_PIN', value: MINE, source: 'Old Bot' }];
    manager.earlier = { 'poll-bot': { envs: [{ key: 'MY_PIN', value: MINE, sensitive: true }] } };
    const w = await filledForm(manager);
    if (from === 'saved') await pick(w, await addOwn(w, 'MY_PIN'), 'MY_PIN');
    else await useEarlier(w, '1 setting of the earlier bot is filled in.');
    const [pin] = ownIds(w, 'value');
    await focus(w, pin);
    if (then === 'edited') await w.type('x');
    if (then === 'typed anew') await fill(w, pin, OTHER);
    await keepSecret(w, pin, false);
    const stays = then === 'typed anew';
    if (stays) expect(flat(w)).not.toContain(TAKEN_OUT);
    else await says(w, TAKEN_OUT);
    await w.see(`[ ] ${SHOW}`);
    const form = await sendOnce(w, manager);
    expect(form.vars).toEqual({ ...VARS, MY_PIN: stays ? OTHER : '' });
    expect(form).not.toHaveProperty('secrets');
    // What was typed stays covered; what is left of a secret would show now.
    neverShown(w, OTHER);
    await tickUnder(w, pin);
    await w.key('tab');
    await w.key(' ');
    await w.see(`[x] ${SHOW}`);
    neverShown(w, MINE);
  });
});

describe('nm239t the add form: the secrets of an earlier bot', () => {
  const HOOK = 'a-hook-that-nobody-may-see-24680';
  const ROWS = [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('WEBHOOK_URL', { displayLabel: 'Webhook' }), hint('GUILD_ID')];

  it('one of a person\'s own comes in marked and is sent so, one for a plain row stays out, and a second earlier bot takes it back', async () => {
    const manager = codeWorld(ROWS);
    manager.earlier = {
      'poll-bot': { envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true }, { key: 'WEBHOOK_URL', value: HOOK, sensitive: true }, { key: 'MY_OWN', value: MINE, sensitive: true }, { key: 'GUILD_ID', value: '1' }] },
      second: { envs: [{ key: 'GUILD_ID', value: '2' }] },
    };
    const w = await openForm(manager);
    await useEarlier(w, '3 settings of the earlier bot are filled in. Look at them before you add the bot. 1 setting was left out, since it was a secret there and is not hidden here: Webhook.');
    await act(w, 'more');
    const [own] = ownIds(w, 'value');
    expect(await isKept(w, own)).toBe(true);
    expect(w.text()).toContain(`[${stars(MINE)} `);
    const first = await sendOnce(w, manager);
    expect(first).toEqual({ form: expect.any(String), sourceId: 'poll', name: 'poll-bot', vars: { DISCORD_TOKEN: SECRET, WEBHOOK_URL: '', GUILD_ID: '1', MY_OWN: MINE }, secrets: ['DISCORD_TOKEN', 'MY_OWN'] });

    await fill(w, 'name', 'second');
    await useEarlier(w, '1 setting of the earlier bot is filled in. Look at it before you add the bot.');
    expect(ownIds(w, 'value')).toEqual([]);
    await fill(w, 'value DISCORD_TOKEN', SECRET);
    const { secrets: _secrets, ...plain } = first;
    expect(await sendOnce(w, manager)).toEqual({ ...plain, name: 'second', vars: { DISCORD_TOKEN: SECRET, WEBHOOK_URL: '', GUILD_ID: '2' } });
    for (const secret of [SECRET, MINE, HOOK]) neverShown(w, secret);
  });

  it('a blank one of a person\'s own stays out, so it does not hold F5 back', async () => {
    const manager = codeWorld(ROWS);
    manager.earlier = { 'poll-bot': { envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true }, { key: 'OLD_API_KEY', value: '', sensitive: true }] } };
    const w = await openForm(manager);
    await useEarlier(w, '1 setting of the earlier bot is filled in.');
    await act(w, 'more');
    expect(ownIds(w, 'value')).toEqual([]);
    expect((await sendOnce(w, manager)).vars).not.toHaveProperty('OLD_API_KEY');
  });

  it('a plain value of an earlier bot in place of a marked one stays marked, and so does the one that comes back', async () => {
    const manager = world();
    manager.earlier = { 'poll-bot': { envs: [{ key: 'MY_OWN', value: OTHER }] }, second: { envs: [{ key: 'LANGUAGE', value: 'German' }] } };
    const w = await filledForm(manager);
    await keepSecret(w, await addOwn(w, 'MY_OWN', MINE), true);
    await useEarlier(w, 'What you had entered for MY_OWN was replaced.');
    expect(await isKept(w, ownIds(w, 'value')[0])).toBe(true);
    expect(await sendOnce(w, manager)).toMatchObject({ vars: { MY_OWN: OTHER }, secrets: ['MY_OWN'] });
    await fill(w, 'name', 'second');
    await useEarlier(w, '1 setting of the earlier bot is filled in.');
    expect(await isKept(w, ownIds(w, 'value')[0])).toBe(true);
    expect(await sendOnce(w, manager)).toMatchObject({ name: 'second', vars: { MY_OWN: MINE }, secrets: ['MY_OWN'] });
    for (const secret of [MINE, OTHER]) neverShown(w, secret);
  });
});

describe('nm239t the add form: the places of its buttons', () => {
  const BUTTONS = /^(form (save|cancel|help)|Look again|Use a saved one|Make a new one)$/;
  const WITH_OWN = /^(form (save|cancel|help)|Look again|Use a saved one|Make a new one|add own|take off)$/;

  it.each(SIZES.map((size) => [size] as const))('no button changes its place while the tick is turned and F3 is used, at %s', async (size) => {
    const manager = codeWorld([hint('DISCORD_TOKEN', { sensitive: true }), hint('SESSION', { displayLabel: 'Session', sensitive: true, generate: true } as Partial<EnvHint>)]);
    manager.savedValues = [{ key: 'MY_PIN', value: MINE, source: 'Old Bot' }];
    const w = await openForm(manager, size);
    await act(w, 'more');
    const before = places(w, BUTTONS);
    expect(Object.keys(before)).toHaveLength(6);
    const same = (what: string) => expect(places(w, BUTTONS), `${what}:\n${w.text()}`).toEqual(before);
    const pin = await addOwn(w, 'MY_PIN');
    same('the value in use');
    await keepSecret(w, pin, true);
    same('the tick on without a value');
    await fill(w, pin, OTHER);
    same('a value under the tick');
    await keepSecret(w, pin, false);
    const off = places(w, WITH_OWN);
    expect(Object.keys(off)).toHaveLength(8);
    await keepSecret(w, pin, true);
    expect(places(w, WITH_OWN), w.text()).toEqual(off);
    await keepSecret(w, pin, false);
    expect(places(w, WITH_OWN), w.text()).toEqual(off);
    await pick(w, pin, 'MY_PIN');
    same('a saved one put in');
    expect(await isKept(w, pin)).toBe(true);
    expect(places(w, WITH_OWN), w.text()).toEqual(off);
    await keepSecret(w, pin, false);
    expect(drawn(w, pin)).toBe('');
    same('the saved one taken out');
    expect(places(w, WITH_OWN), w.text()).toEqual(off);
    await focus(w, pin);
    await w.see(TAKEN_OUT);
    expect(w.ui.problems).toEqual([]);
    neverShown(w, OTHER);
  });

  it.each(SIZES.map((size) => [size] as const))('the buttons of a bot without a hidden row stay where they are under the list of the saved ones and under the help, at %s', async (size) => {
    const manager = codeWorld([hint('GUILD_ID')]);
    manager.savedValues = [{ key: 'MY_PIN', value: MINE, source: 'Old Bot' }];
    const w = await openForm(manager, size);
    await act(w, 'more');
    await addOwn(w, 'MY_PIN');
    // The box that is over the form covers the rest of it in the smaller window.
    const foot = () => w.program.terminal.lines().find((l) => l.includes('[ Cancel (Esc) ]'))?.trim();
    const before = foot();
    expect(before).toBeDefined();
    expect(w.text()).toContain('Use a saved one (F3)');
    for (const [label, seen] of [['Use a saved one', 'from Old Bot'], ['Help', 'use a saved secret']]) {
      await press(w, label);
      await w.see(seen);
      expect(foot(), w.text()).toBe(before);
      await w.press('Close');
      await w.gone(seen);
    }
  });
});
