import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliResponse } from '../../src/cli/client';
import type { AddForm, EnvHint } from '../../src/cli/tui/api';
import type { Control } from '../../src/cli/tui/ui';
import { BIG, clickCell, enter, flat, holdChecks, neverShown, says, SECRET, send } from './one-forms';
import { madeUp, madeUpSource, type MadeUpBot, OneManager, POLL } from './one-manager';
import { endPrograms, type Size, tick } from './one-terminal';
import { type How, SIZES, startWalker, type Walker } from './one-walk';
import { CHILD_TEST_MS, pollUntil } from './wait';

// M10-16CM: the form of a bot whose add is not done, sent again, and Try again.

vi.setConfig({ testTimeout: CHILD_TEST_MS });

const PIN = 'a-pin-that-nobody-may-see-13579';
const CACHE = 'a-cache-login-that-nobody-may-see-24680';
const THEIRS = 'a-token-of-another-screen-97531';
const PICKED = 'a-saved-secret-that-nobody-may-see-86420';
const TYPED = 'a-typed-secret-that-nobody-may-see-11223';
const REPO_TOKEN = 'a-token-of-a-collection-9876543210';

/** The programs of the case. */
const started: Walker[] = [];
afterEach(async () => {
  for (const w of started.splice(0)) for (const secret of [SECRET, PIN, CACHE, THEIRS, PICKED, TYPED, REPO_TOKEN]) neverShown(w, secret);
  await endPrograms();
});

const WAYS = (['clicks', 'keys'] as How[]).flatMap((how) => SIZES.map((size) => [how, size] as const));
const ADD = '/api/bots/add';
const FORM = '6f0c9a52-6d0e-4d55-9a4e-0f7f6c1d2b3a';
const FAILED = 'poll-bot was added, but it could not be built: npm failed';
const DONE = 'poll-bot was added and started. It is online.';
const UNSURE = "Can't confirm whether the changed form of poll-bot was saved";
const LOST_ROW = "The saved value can't be read any more. Enter it again, or it is taken off.";
const MARK = expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/);
const FILE = { inContainerPath: '/app/config/welcome.json', rawBody: '{"text":"hello"}', defaultHash: 'hash-1', format: 'json', manifest: null, parsed: null };
const POLLS = { name: 'Polls', url: 'https://example.com/somebody/polls', branch: 'main' };
/** A bot whose database the manager can make. */
const MODULAR = 'https://example.com/somebody/modular-discord-bot';

const hint = (key: string, over: Partial<EnvHint> = {}): EnvHint => ({ key, displayLabel: key, description: '', defaultValue: '', required: false, sensitive: false, ...over });
const HINTS = [
  hint('DISCORD_TOKEN', { required: true, sensitive: true }), hint('GUILD_ID'), hint('LANGUAGE', { displayLabel: 'Language', defaultValue: 'English' }), hint('API_KEY', { displayLabel: 'Api key', sensitive: true }),
  hint('WHERE', { displayLabel: 'Where' }), hint('CACHE_URL', { displayLabel: 'Cache address', sensitive: true, showWhen: { key: 'WHERE', equals: 'db' } }),
];
type BotRow = Record<string, unknown> & { key: string };
/** A row as GET /api/bots/:id/env serves it for a stored value. */
const stored = (h: EnvHint, value: string): BotRow => ({ ...h, value: h.sensitive ? '' : value, isSet: true });
const unset = (h: EnvHint): BotRow => ({ ...h, value: h.sensitive ? '' : h.defaultValue ?? '', isSet: false });
/** A stored setting that no row of the code describes. */
const ownRow = (key: string, value: string | null, over: Record<string, unknown> = {}): BotRow => ({ key, displayLabel: '', description: '', required: false, sensitive: value === null, value: value ?? '', isSet: true, ...over });
const OWN = ['MY_COLOUR', 'MY_PIN', 'MY_TOKEN', 'THEIR_COLOUR', 'THEIR_PIN'];
/** One stored setting of each kind, and two rows of the bot without a stored value. The last two are of another screen: `adding` does not name them. */
const KINDS = (): BotRow[] => [
  stored(HINTS[0], ''), stored(HINTS[1], '1'), unset(HINTS[2]), unset(HINTS[3]), stored(HINTS[4], 'db'), stored(HINTS[5], ''),
  ownRow('MY_COLOUR', 'red'), ownRow('MY_PIN', null), ownRow('MY_TOKEN', null), ownRow('THEIR_COLOUR', 'blue'), ownRow('THEIR_PIN', null),
];
const ADDING = ['DISCORD_TOKEN', 'GUILD_ID', 'LANGUAGE', 'WHERE', 'CACHE_URL', 'MY_COLOUR', 'MY_PIN', 'MY_TOKEN'];

interface World {
  form?: Partial<AddForm>;
  envs?: Parameters<typeof madeUpSource>[2];
  url?: string;
  /** Changes the bot once its first add has failed, before the program starts. */
  then?: (bot: MadeUpBot, manager: OneManager) => void | Promise<unknown>;
}
/** A manager with one bot, whose first add failed at its build. */
async function failedAdd({ form, envs, url = POLL, then }: World = {}): Promise<{ manager: OneManager; bot: MadeUpBot }> {
  const manager = new OneManager({ bots: [], options: { borders: 'ascii' } });
  manager.sources = [madeUpSource('poll', url, { ...envs, envs: { vars: HINTS, ...envs?.envs } })];
  manager.failNext(`POST ${ADD}`, { error: 'npm failed', atStep: 'build' });
  const body: AddForm = { form: FORM, sourceId: 'poll', name: 'poll-bot', vars: { DISCORD_TOKEN: SECRET, GUILD_ID: '1', LANGUAGE: 'English' }, ...form };
  const { body: answer } = await manager.client.request('POST', ADD, { body });
  expect(answer).toMatchObject({ success: true });
  const [bot] = manager.bots;
  await pollUntil(() => bot.list.lastWork);
  await then?.(bot, manager);
  manager.requests.splice(0);
  return { manager, bot };
}
/** The bot has one stored setting of each kind. */
const kinds = (more: BotRow[] = []) => (bot: MadeUpBot) => {
  bot.vars = [...KINDS(), ...more];
  bot.chosen = ['MY_PIN', 'THEIR_PIN'];
  Object.assign(bot.list.adding as object, { vars: [...ADDING, ...more.map((v) => v.key)] });
};

async function start(manager: OneManager, size: Size = BIG, how: How = 'keys'): Promise<Walker> {
  const w = await startWalker(how, size, manager);
  started.push(w);
  await pollUntil(() => w.program.session.list.readAt !== null);
  await tick(manager.bots.length ? 350 : 0);
  await w.settle();
  return w;
}
/** Opens the form of the bot with "Change what I typed" and waits until it is filled. */
async function change(manager: OneManager, size: Size = BIG, how: How = 'keys'): Promise<Walker> {
  const w = await start(manager, size, how);
  await says(w, FAILED);
  await w.press('Change what I typed');
  await says(w, 'Change what was typed for poll-bot');
  await pollUntil(() => w.ui.focused === 'value DISCORD_TOKEN');
  await w.settle();
  return w;
}
const sent = (manager: OneManager) => manager.requests.filter((r) => r.method === 'POST' && r.path === ADD).map((r) => r.body as AddForm);
const again = (manager: OneManager) => manager.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/add/again')).map((r) => r.body);
/** The names in `keep` and `secrets` have no order of their own. */
const sorted = ({ keep, secrets, ...form }: AddForm) => ({ ...form, ...(keep ? { keep: [...keep].sort() } : {}), ...(secrets ? { secrets: [...secrets].sort() } : {}) });

const controls = (w: Walker) => (w.ui as unknown as { order: Array<Control & { id: string }> }).order;
const controlOf = (w: Walker, id: string) => controls(w).find((c) => c.id === id);
const ownIds = (w: Walker) => controls(w).map((c) => c.id).filter((id) => /^own \d+ value$/.test(id));
async function inView(w: Walker, id: string): Promise<Control> {
  for (const dir of ['down', 'up'] as const) for (let i = 0; !controlOf(w, id)?.h && w.text().includes(`more rows ${dir === 'down' ? 'below' : 'above'}`) && i < 40; i++) await w.wheel(dir === 'down' ? 'below' : 'above', dir);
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
/** Presses a line or a button of the fields, by a click or with Enter. */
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
const press = async (w: Walker, label: string) => {
  await w.press(label);
  await w.settle();
};
const F5 = '\x1b[15~';
/** Takes off the setting in use, or the last one that can go: by a click on the button, or with F8. */
async function takeOff(w: Walker): Promise<void> {
  if (w.how === 'keys') return send(w, '\x1b[19~');
  const c = await inView(w, 'take off');
  await clickCell(w, c.x + 3, c.y);
}
async function addOwn(w: Walker, name: string, value = ''): Promise<string> {
  await act(w, 'add own');
  await w.type(name);
  await w.key('tab');
  if (value) await w.paste(value);
  return ownIds(w).at(-1)!;
}
/** Turns the tick "Keep it as a secret" under the value with this id; it has to stand the other way before. */
async function tickTo(w: Walker, value: string, on: boolean): Promise<void> {
  const at = async () => {
    await focus(w, value);
    await w.key('tab');
    const { x, y } = controlOf(w, w.ui.focused!)!;
    const [, mark] = /^> \[([x ])\] Keep it as a secret/.exec(w.program.terminal.lines()[y].slice(x)) ?? [];
    if (!mark) throw new Error(`no tick stands under ${value}:\n${w.text()}`);
    return { x, y, isOn: mark === 'x' };
  };
  const { x, y, isOn } = await at();
  expect(isOn, w.text()).toBe(!on);
  if (w.how === 'clicks') await clickCell(w, x + 3, y);
  else await w.key(' ');
  expect((await at()).isOn, w.text()).toBe(on);
}
async function pick(w: Walker, value: string, name: string): Promise<void> {
  await focus(w, value);
  await press(w, 'Use a saved one');
  await w.see(`Use a saved one for ${name}`);
  await w.see('from Old Bot');
  await w.key('enter');
  await w.gone('from Old Bot');
}
const drawn = (w: Walker, id: string) => {
  const { x, y, w: cells } = controlOf(w, id)!;
  return w.program.terminal.lines()[y].slice(x + 1, x + cells - 1).trim();
};
/** All that a screen of the old frame says, such as that of the settings files. */
const oldText = (w: Walker) => w.program.terminal.lines().map((l) => l.replace(/^\| | \|$/g, '').trim()).join(' ').replace(/\s+/g, ' ');
/** What each box of the window says that has a title in its border. */
const boxTexts = (w: Walker) => {
  const lines = w.program.terminal.lines();
  return lines.flatMap((line, y) => [...line.matchAll(/\+- [^+|]+ -+\+/g)].map((m) => lines.slice(y + 1).map((l) => l.slice(m.index + 1, m.index + m[0].length - 1).trim()).join(' ').replace(/\s+/g, ' ')));
};
const asks = (w: Walker, text: string) => w.program.until(() => boxTexts(w).some((box) => box.includes(text))).catch(() => { throw new Error(`no box ever said "${text}":\n${w.text()}`); }).then(() => w.settle());

/** The next form is refused, so that it stays open for the case to read what was sent. */
async function sendOnce(w: Walker, manager: OneManager): Promise<AddForm> {
  const count = sent(manager).length;
  manager.failNext(`POST ${ADD}`, { error: 'docker does not answer.' });
  await press(w, 'Add the bot');
  await pollUntil(() => sent(manager).length === count + 1).catch(() => { throw new Error(`nothing was sent:\n${w.text()}`); });
  await says(w, 'docker does not answer.');
  return sorted(sent(manager).at(-1)!);
}
/** The next form is answered by the case. `go` hands it to the manager. */
function nextAdd(manager: OneManager, answer: (go: () => Promise<CliResponse>, body: unknown) => Promise<CliResponse>): void {
  const { client } = manager;
  const real = client.request.bind(client);
  client.request = (async (method: string, to: string, o?: { body?: unknown }) => {
    if (to !== ADD) return real(method as never, to, o as never);
    client.request = real;
    return answer(() => real(method as never, to, o as never), JSON.parse(JSON.stringify(o?.body)));
  }) as typeof client.request;
}
const refuseNext = (manager: OneManager, status: number, error: string, more: object = {}) => nextAdd(manager, async (_go, body) => {
  manager.requests.push({ method: 'POST', path: ADD, body });
  return { status, ok: false, body: { success: false, id: manager.bots[0].id, error, ...more } } as CliResponse;
});
/** The manager takes the next form and its answer is lost; with `fails` its build fails. */
const loseStored = (manager: OneManager, fails = false) => nextAdd(manager, async (go) => {
  if (fails) manager.failNext(`POST ${ADD}`, { error: 'npm failed', atStep: 'build' });
  await go();
  throw new Error('connect ENOENT');
});
const closed = (w: Walker) => w.program.until(() => !w.text().includes('Change what was typed for')).catch(() => { throw new Error(`the form never went:\n${w.text()}`); }).then(() => w.settle());

/** What the form of `kinds` sends while nobody has touched it. */
const KEEP = ['DISCORD_TOKEN', 'GUILD_ID', 'WHERE', 'CACHE_URL', ...OWN];
interface Body { vars?: Record<string, string>; secrets?: string[]; out?: string[]; keep?: string[] }
/** The whole body, as the difference from the untouched form: `out` are the names that go from `keep`. */
const body = ({ vars = {}, secrets, out = [], keep = [] }: Body = {}) => ({
  form: FORM, sourceId: 'poll', name: 'poll-bot', vars: { LANGUAGE: 'English', ...vars }, keep: [...KEEP.filter((key) => !out.includes(key)), ...keep].sort(), ...(secrets ? { secrets: [...secrets].sort() } : {}), request: MARK,
});
const own = (w: Walker, key: string) => ownIds(w)[OWN.indexOf(key)];

describe('m10-16cm the table: what goes into vars, keep and secrets, and what is left out', () => {
  type Cell = [kind: string, did: string, does: (w: Walker) => Promise<unknown>, expected: Body];
  const row = (key: string) => `value ${key}`;
  const out = (key: string, value: string, secrets?: string[]): Body => ({ vars: { [key]: value }, out: [key], secrets });
  const CELLS: Cell[] = [
    ['every kind', 'nothing', async () => {}, {}],

    ['a stored plain row', 'typed', (w) => fill(w, row('GUILD_ID'), '555'), out('GUILD_ID', '555')],
    ['a stored plain row', 'emptied', (w) => fill(w, row('GUILD_ID'), ''), out('GUILD_ID', '')],
    ['a plain row that is not stored', 'typed', (w) => fill(w, row('LANGUAGE'), 'German'), { vars: { LANGUAGE: 'German' } }],
    ['a plain row that is not stored', 'emptied', (w) => fill(w, row('LANGUAGE'), ''), { vars: { LANGUAGE: '' } }],

    ['a stored secret row', 'typed', (w) => fill(w, row('DISCORD_TOKEN'), TYPED), out('DISCORD_TOKEN', TYPED, ['DISCORD_TOKEN'])],
    ['a stored secret row', 'typed and emptied again', async (w) => { await fill(w, row('DISCORD_TOKEN'), TYPED); await fill(w, row('DISCORD_TOKEN'), ''); }, {}],
    ['a stored secret row', 'a space', (w) => fill(w, row('DISCORD_TOKEN'), ' '), {}],
    ['a stored secret row', 'picked with F3', (w) => pick(w, row('DISCORD_TOKEN'), 'Discord token'), out('DISCORD_TOKEN', PICKED, ['DISCORD_TOKEN'])],
    ['a stored secret row', 'picked with F3 and emptied again', async (w) => { await pick(w, row('DISCORD_TOKEN'), 'Discord token'); await fill(w, row('DISCORD_TOKEN'), ''); }, {}],
    ['a secret row that is not stored', 'typed', (w) => fill(w, row('API_KEY'), TYPED), { vars: { API_KEY: TYPED } }],
    ['a secret row that is not stored', 'typed and emptied again', async (w) => { await fill(w, row('API_KEY'), TYPED); await fill(w, row('API_KEY'), ''); }, {}],
    ['a secret row that is not stored', 'picked with F3', (w) => pick(w, row('API_KEY'), 'Api key'), { vars: { API_KEY: PICKED }, secrets: ['API_KEY'] }],

    ['a stored row that showWhen hides', 'nothing but the choice that hides it', (w) => fill(w, row('WHERE'), 'file'), { vars: { WHERE: 'file' }, out: ['WHERE', 'CACHE_URL'] }],
    ['a stored row that showWhen hides', 'typed before it was hidden', async (w) => { await fill(w, row('CACHE_URL'), TYPED); await fill(w, row('WHERE'), 'file'); }, { vars: { WHERE: 'file' }, out: ['WHERE', 'CACHE_URL'] }],

    ['a stored plain own one', 'typed', (w) => fill(w, own(w, 'MY_COLOUR'), 'green'), out('MY_COLOUR', 'green')],
    ['a stored plain own one', 'emptied', (w) => fill(w, own(w, 'MY_COLOUR'), ''), out('MY_COLOUR', '')],
    ['a stored plain own one', 'its tick turned on', (w) => tickTo(w, own(w, 'MY_COLOUR'), true), out('MY_COLOUR', 'red', ['MY_COLOUR'])],
    ['a stored plain own one', 'picked with F3', (w) => pick(w, own(w, 'MY_COLOUR'), 'MY_COLOUR'), out('MY_COLOUR', PICKED, ['MY_COLOUR'])],
    ['a stored plain own one', 'picked with F3 and its tick turned off', async (w) => {
      await pick(w, own(w, 'MY_COLOUR'), 'MY_COLOUR');
      await tickTo(w, own(w, 'MY_COLOUR'), false);
      expect(drawn(w, own(w, 'MY_COLOUR')), w.text()).toMatch(/^(red|\*\*\*)$/);
    }, {}],
    ['a stored plain own one', 'taken off', async (w) => { await focus(w, own(w, 'MY_COLOUR')); await takeOff(w); }, { out: ['MY_COLOUR'] }],

    ['a stored own one that a person marked', 'typed', (w) => fill(w, own(w, 'MY_PIN'), TYPED), out('MY_PIN', TYPED, ['MY_PIN'])],
    ['a stored own one that a person marked', 'typed and emptied again', async (w) => { await fill(w, own(w, 'MY_PIN'), TYPED); await fill(w, own(w, 'MY_PIN'), ''); }, {}],
    ['a stored own one that a person marked', 'picked with F3', (w) => pick(w, own(w, 'MY_PIN'), 'MY_PIN'), out('MY_PIN', PICKED, ['MY_PIN'])],
    ['a stored own one that a person marked', 'picked with F3 and emptied again', async (w) => { await pick(w, own(w, 'MY_PIN'), 'MY_PIN'); await fill(w, own(w, 'MY_PIN'), ''); }, {}],
    ['a stored own one that a person marked', 'a space', (w) => fill(w, own(w, 'MY_PIN'), ' '), {}],
    ['a stored own one that a person marked', 'taken off', async (w) => { await focus(w, own(w, 'MY_PIN')); await takeOff(w); }, { out: ['MY_PIN'] }],
    ['a stored own one that its name hides', 'typed', (w) => fill(w, own(w, 'MY_TOKEN'), TYPED), out('MY_TOKEN', TYPED, ['MY_TOKEN'])],
    ['a stored own one that its name hides', 'picked with F3', (w) => pick(w, own(w, 'MY_TOKEN'), 'MY_TOKEN'), out('MY_TOKEN', PICKED, ['MY_TOKEN'])],
    ['a stored own one that its name hides', 'picked with F3 and emptied again', async (w) => { await pick(w, own(w, 'MY_TOKEN'), 'MY_TOKEN'); await fill(w, own(w, 'MY_TOKEN'), ''); }, {}],
    ['a stored own one that its name hides', 'a space', (w) => fill(w, own(w, 'MY_TOKEN'), ' '), {}],
    ['a stored own one that its name hides', 'taken off', async (w) => { await focus(w, own(w, 'MY_TOKEN')); await takeOff(w); }, { out: ['MY_TOKEN'] }],

    ['a plain one of another screen', 'typed', (w) => fill(w, own(w, 'THEIR_COLOUR'), 'green'), out('THEIR_COLOUR', 'green')],
    ['a plain one of another screen', 'its tick turned on', (w) => tickTo(w, own(w, 'THEIR_COLOUR'), true), out('THEIR_COLOUR', 'blue', ['THEIR_COLOUR'])],
    ['a plain one of another screen', 'F8', async (w) => { await focus(w, own(w, 'THEIR_COLOUR')); await takeOff(w); }, {}],
    ['a hidden one of another screen', 'typed', (w) => fill(w, own(w, 'THEIR_PIN'), TYPED), out('THEIR_PIN', TYPED, ['THEIR_PIN'])],
    ['a hidden one of another screen', 'typed and emptied again', async (w) => { await fill(w, own(w, 'THEIR_PIN'), TYPED); await fill(w, own(w, 'THEIR_PIN'), ''); }, {}],
    ['a hidden one of another screen', 'picked with F3 and emptied again', async (w) => { await pick(w, own(w, 'THEIR_PIN'), 'THEIR_PIN'); await fill(w, own(w, 'THEIR_PIN'), ''); }, {}],
    ['a hidden one of another screen', 'F8', async (w) => { await focus(w, own(w, 'THEIR_PIN')); await takeOff(w); }, {}],

    ['a new own one', 'its name alone', (w) => addOwn(w, 'NEW_ONE'), { vars: { NEW_ONE: '' } }],
    ['a new own one', 'typed', (w) => addOwn(w, 'NEW_ONE', 'x1'), { vars: { NEW_ONE: 'x1' } }],
    ['a new own one', 'typed and its tick turned on', async (w) => tickTo(w, await addOwn(w, 'NEW_ONE', TYPED), true), { vars: { NEW_ONE: TYPED }, secrets: ['NEW_ONE'] }],
    ['a new own one', 'picked with F3', async (w) => pick(w, await addOwn(w, 'NEW_ONE'), 'NEW_ONE'), { vars: { NEW_ONE: PICKED }, secrets: ['NEW_ONE'] }],
    ['a new own one', 'taken off', async (w) => { await focus(w, await addOwn(w, 'NEW_ONE', 'x1')); await takeOff(w); }, {}],
  ];

  it.each(CELLS)('%s: %s', async (_kind, _did, does, expected) => {
    const { manager } = await failedAdd({ then: kinds() });
    manager.savedValues = [{ key: 'SAVED', value: PICKED, source: 'Old Bot' }];
    const w = await change(manager);
    await act(w, 'more');
    expect(ownIds(w)).toHaveLength(OWN.length);
    await does(w);
    expect(await sendOnce(w, manager)).toEqual(body(expected));
  });

  const LOST = ownRow('LOST_PIN', null, { undecryptable: true });
  it.each([
    ['a row of the bot', 'LOST_KEY', { ...stored(hint('LOST_KEY', { displayLabel: 'Lost key', sensitive: true }), ''), undecryptable: true }],
    ['an own one', 'LOST_PIN', LOST],
  ])('a stored secret that can not be read, %s: typed', async (_what, key, lost) => {
    const { manager } = await failedAdd({ then: kinds([lost]) });
    const w = await change(manager);
    await act(w, 'more');
    await fill(w, key === 'LOST_PIN' ? ownIds(w).at(-1)! : `value ${key}`, TYPED);
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { [key]: TYPED }, secrets: [key] }));
  });

  it('a stored secret that can not be read, an own one: taken off, which asks nothing more', async () => {
    const { manager } = await failedAdd({ then: kinds([LOST]) });
    const w = await change(manager);
    await act(w, 'more');
    await focus(w, ownIds(w).at(-1)!);
    await takeOff(w);
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('a new bot: no keep and no keepToken, and a mark', async () => {
    const manager = new OneManager({ bots: [], options: { borders: 'ascii' } });
    manager.web = [madeUpSource('poll', POLL, { envs: { vars: HINTS } })];
    const w = await start(manager);
    await w.press('Add a bot');
    await w.see('Address of its code');
    await enter(w, POLL);
    await w.key('enter');
    await says(w, 'The branch "');
    await fill(w, 'value DISCORD_TOKEN', SECRET);
    expect(await sendOnce(w, manager)).toEqual({ form: expect.any(String), sourceId: 'poll', name: 'poll-bot', vars: { DISCORD_TOKEN: SECRET, GUILD_ID: '', LANGUAGE: 'English', WHERE: '' }, request: MARK });
  });
});

/** The stored settings as the manager serves them: for each name every row that it has. */
async function rowsOf(manager: OneManager, bot: MadeUpBot): Promise<Record<string, unknown[]>> {
  const { body: answer } = await manager.client.request('GET', `/api/bots/${bot.id}/env`);
  const out: Record<string, unknown[]> = {};
  for (const v of (answer as { vars: BotRow[] }).vars) if (v.isSet) (out[v.key] ??= []).push(v.sensitive ? 'hidden' : v.value);
  return out;
}

describe('m10-16cm what the manager has after a changed form', () => {
  const WHOLE: Partial<AddForm> = {
    vars: { DISCORD_TOKEN: SECRET, GUILD_ID: '1', LANGUAGE: 'English', WHERE: 'db', CACHE_URL: CACHE, MY_COLOUR: 'red', MY_PIN: PIN }, secrets: ['MY_PIN'], repositories: [{ ...POLLS, githubToken: REPO_TOKEN }],
  };
  const theirs = async (bot: MadeUpBot, manager: OneManager) => {
    await manager.client.request('PUT', `/api/bots/${bot.id}/env`, { body: { vars: { THEIR_COLOUR: 'blue', THEIR_TOKEN: THEIRS } } });
    bot.added = ['THEIR_COLOUR', 'THEIR_TOKEN'];
  };

  it.each(WAYS)('keeps every secret, token and setting that was not typed again, by %s at %s', async (how, size) => {
    const { manager, bot } = await failedAdd({ form: WHOLE, envs: { envs: { moduleRepos: true } }, then: theirs });
    const w = await change(manager, size, how);
    await fill(w, 'value GUILD_ID', '555');
    await press(w, 'Add the bot');
    await says(w, DONE);
    expect(sent(manager).map(sorted)).toEqual([{
      form: FORM, sourceId: 'poll', name: 'poll-bot', vars: { GUILD_ID: '555' }, keep: ['CACHE_URL', 'DISCORD_TOKEN', 'LANGUAGE', 'MY_COLOUR', 'MY_PIN', 'THEIR_COLOUR', 'THEIR_TOKEN', 'WHERE'],
      repositories: [{ ...POLLS, keepToken: true }], request: MARK,
    }]);
    expect(await rowsOf(manager, bot)).toEqual({
      DISCORD_TOKEN: ['hidden'], GUILD_ID: ['555'], LANGUAGE: ['English'], WHERE: ['db'], CACHE_URL: ['hidden'], MY_COLOUR: ['red'], MY_PIN: ['hidden'], THEIR_COLOUR: ['blue'], THEIR_TOKEN: ['hidden'],
    });
    for (const [key, value] of [['DISCORD_TOKEN', SECRET], ['CACHE_URL', CACHE], ['MY_PIN', PIN]]) expect(manager.typed.get(`${bot.id} ${key}`)).toBe(value);
    expect(bot.list.firstRepos).toEqual([expect.objectContaining({ ...POLLS, hasToken: true })]);
    expect(manager.bots).toHaveLength(1);
  });

  it('keeps what is stored under a row that the form hides', async () => {
    const { manager, bot } = await failedAdd({ form: { ...WHOLE, repositories: undefined } });
    const w = await change(manager);
    await fill(w, 'value WHERE', 'file');
    await press(w, 'Add the bot');
    await says(w, DONE);
    const [form] = sent(manager);
    expect([form.keep, Object.keys(form.vars)].flat()).not.toContain('CACHE_URL');
    expect(await rowsOf(manager, bot)).toMatchObject({ WHERE: ['file'], CACHE_URL: ['hidden'] });
    expect(manager.typed.get(`${bot.id} CACHE_URL`)).toBe(CACHE);
  });

  it('leaves a plain setting alone that another window changed since and nobody touched here, and stores a touched one', async () => {
    const { manager, bot } = await failedAdd({ form: { ...WHOLE, repositories: undefined } });
    const w = await change(manager);
    const row = (key: string) => bot.vars.find((v) => v.key === key)!;
    Object.assign(row('MY_COLOUR'), { sensitive: true, value: '' });
    manager.typed.set(`${bot.id} MY_COLOUR`, THEIRS);
    Object.assign(row('LANGUAGE'), { value: 'German' });
    Object.assign(row('GUILD_ID'), { value: '777' });
    await fill(w, 'value GUILD_ID', '555');
    await press(w, 'Add the bot');
    await says(w, DONE);
    expect(sent(manager)[0].vars).toEqual({ GUILD_ID: '555' });
    expect(manager.typed.get(`${bot.id} MY_COLOUR`)).toBe(THEIRS);
    expect(await rowsOf(manager, bot)).toMatchObject({ MY_COLOUR: ['hidden'], LANGUAGE: ['German'], GUILD_ID: ['555'] });
  });

  it('a stored number that is out of its bounds holds F5 only once it is touched', async () => {
    const LIMIT = hint('LIMIT', { displayLabel: 'Limit', inputType: 'number', min: 1, max: 5 } as Partial<EnvHint>);
    const { manager } = await failedAdd({ then: kinds([stored(LIMIT, '9')]) });
    const w = await change(manager);
    expect(await sendOnce(w, manager)).toEqual(body({ keep: ['LIMIT'] }));
    await fill(w, 'value LIMIT', '8');
    await says(w, 'Limit takes a number from 1 to 5.');
    await send(w, F5);
    expect(sent(manager)).toHaveLength(1);
  });
});

describe('m10-16cm the sentence before F5', () => {
  it.each(SIZES.map((size) => [size] as const))('says what F5 does, at %s', async (size) => {
    const { manager } = await failedAdd();
    const w = await change(manager, size);
    await says(w, 'Adding it again saves this form in place of the one before, and builds and starts the bot.');
    expect(flat(w)).not.toContain('does not take a changed form');
    expect(flat(w)).not.toContain('can be of two forms');
  });

  it.each(SIZES.map((size) => [size] as const))('of a mixed bot says that the form can be of two, and F5 is the way out, at %s', async (size) => {
    const { manager, bot } = await failedAdd({ then: (b) => { (b.list.adding as { mixed: boolean }).mixed = true; } });
    const w = await change(manager, size);
    await says(w, "Can't confirm that all of the changed form of poll-bot was saved, so what stands here can be of two forms. Look at it, then add it again: that saves this form whole, and builds and starts the bot.");
    expect(flat(w)).not.toContain('Adding it again saves this form in place of the one before');
    await press(w, 'Add the bot');
    await says(w, DONE);
    expect(sent(manager)).toHaveLength(1);
    expect(bot.list.adding).toBeNull();
  });
});

describe('m10-16cm a changed form whose answer was lost', () => {
  /** The list can't be read until the returned function is called. */
  const hideList = (manager: OneManager, w: Walker) => {
    manager.listFails = 'busy';
    return () => {
      manager.listFails = null;
      void w.program.session.refresh();
    };
  };
  const lastWork = (bot: MadeUpBot) => bot.list.lastWork as { id: string; waits?: boolean } | null;

  it('goes when the work that is open has its mark', async () => {
    const { manager, bot } = await failedAdd();
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    manager.stepMs = null;
    loseStored(manager);
    await press(w, 'Add the bot');
    await closed(w);
    expect(bot.list.chain).toMatchObject({ kind: 'add', request: sent(manager)[0].request });
    await says(w, 'Adding poll-bot');
    expect(w.program.session.one!.chosen).toBe(bot.id);
    expect(flat(w)).not.toContain("Can't confirm whether");
  });

  it.each(['ended badly', 'waits for "online"'])('goes when the last work has its mark and %s', async (how) => {
    const { manager, bot } = await failedAdd();
    const before = lastWork(bot)!.id;
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    manager.onlineMs = null;
    const show = hideList(manager, w);
    loseStored(manager, how === 'ended badly');
    await press(w, 'Add the bot');
    await says(w, UNSURE);
    await pollUntil(() => bot.list.chain === null && lastWork(bot)!.id !== before).catch(() => { throw new Error(`the manager did not take the form: ${JSON.stringify(sent(manager)[0])}`); });
    expect(!!lastWork(bot)!.waits).toBe(how !== 'ended badly');
    show();
    await closed(w);
    await says(w, how === 'ended badly' ? FAILED : 'Waiting until poll-bot is online');
  });

  it('goes with a later list, when the request reached the manager late', async () => {
    const { manager } = await failedAdd();
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    manager.failNext(`POST ${ADD}`, 'no answer');
    await press(w, 'Add the bot');
    await says(w, `${UNSURE}: the manager did not answer (connect ENOENT). Adding it again sends the form once more.`);
    await w.program.session.refresh();
    await tick(200);
    await w.see('[555 ');
    await manager.client.request('POST', ADD, { body: sent(manager)[0] });
    void w.program.session.refresh();
    await closed(w);
    await says(w, DONE);
  });

  it('left out of sight, is told on the home once the list has its mark', async () => {
    const { manager } = await failedAdd();
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    let go = () => {};
    nextAdd(manager, async (take) => {
      await new Promise<void>((resolve) => { go = resolve; });
      await take();
      throw new Error('connect ENOENT');
    });
    await press(w, 'Add the bot');
    await w.press('Cancel');
    await w.press('Leave');
    manager.stepMs = null;
    go();
    await says(w, 'The changed form of poll-bot was saved.');
    expect(w.program.session.one!.askQuit()).toBe(false);
  });

  it.each([['Try again', async (manager: OneManager) => {
    const path = `/api/bots/${manager.bots[0].id}/add/again`;
    manager.failNext(`POST ${path}`, { error: 'npm failed', atStep: 'build' });
    await manager.client.request('POST', path, { body: { request: 'another-window-1' } });
  }], ['form', async (manager: OneManager) => {
    manager.failNext(`POST ${ADD}`, { error: 'npm failed', atStep: 'build' });
    await manager.client.request('POST', ADD, { body: { form: FORM, sourceId: 'poll', name: 'poll-bot', vars: { DISCORD_TOKEN: SECRET, GUILD_ID: '2', LANGUAGE: 'English' } } });
  }]] as const)('is not settled by a work that another window began with its %s, and keeps what was typed', async (_what, other) => {
    const { manager, bot } = await failedAdd();
    const before = lastWork(bot)!.id;
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    manager.failNext(`POST ${ADD}`, 'no answer');
    await press(w, 'Add the bot');
    await says(w, UNSURE);
    await other(manager);
    await pollUntil(() => bot.list.chain === null && lastWork(bot)!.id !== before);
    await w.program.session.refresh();
    await tick(200);
    await says(w, UNSURE);
    await w.see('[555 ');
  });

  it('stored, and changed since: says that the change is not in it, and F5 sends the new one', async () => {
    const { manager, bot } = await failedAdd();
    const before = lastWork(bot)!.id;
    const w = await change(manager);
    await act(w, 'more');
    await addOwn(w, 'MY_NEW', 'new');
    await fill(w, 'value GUILD_ID', '555');
    const show = hideList(manager, w);
    loseStored(manager, true);
    await press(w, 'Add the bot');
    await says(w, UNSURE);
    await fill(w, 'value GUILD_ID', '666');
    await pollUntil(() => bot.list.chain === null && lastWork(bot)!.id !== before).catch(() => { throw new Error(`the manager did not take the form: ${JSON.stringify(sent(manager)[0])}`); });
    show();
    await says(w, 'The form of poll-bot that you sent before was saved. What you changed since then is not in it.');
    await w.see('[666 ');
    // The setting that the first of the two forms added is this window's own, so nothing holds F5.
    await press(w, 'Add the bot');
    await says(w, DONE);
    const [first, second] = sent(manager);
    expect(second.vars).toMatchObject({ GUILD_ID: '666', MY_NEW: 'new' });
    expect(second.request).toEqual(MARK);
    expect(second.request).not.toBe(first.request);
  });

  it('sent again while the manager works on it: the refusal does not hide the mark that the list has', async () => {
    const { manager } = await failedAdd();
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    manager.stepMs = null;
    const show = hideList(manager, w);
    loseStored(manager);
    await press(w, 'Add the bot');
    await says(w, UNSURE);
    await press(w, 'Add the bot');
    await says(w, 'poll-bot is being worked on (adding). Nothing was changed.');
    expect(sent(manager)[1]).toEqual(sent(manager)[0]);
    show();
    await closed(w);
    await says(w, 'Adding poll-bot');
  });

  it('has one mark for one body: the same body goes out with its mark, another one with its own', async () => {
    const { manager } = await failedAdd();
    const w = await change(manager);
    for (const [count, value] of [[1, '555'], [2, null], [3, '666'], [4, '555']] as const) {
      if (value) await fill(w, 'value GUILD_ID', value);
      manager.failNext(`POST ${ADD}`, 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === count);
      await says(w, UNSURE);
    }
    const [first, second, third, fourth] = sent(manager);
    expect(first.request).toEqual(MARK);
    expect(second).toEqual(first);
    expect(third.request).toEqual(MARK);
    expect(third.request).not.toBe(first.request);
    expect(fourth).toEqual(first);
  });
});

describe('m10-16cm two lost forms of a new bot', () => {
  it.each([
    ['the first', 'poll-bot was added with what was sent before. What you changed since then is not in it.'],
    ['the second', null],
    ['neither', 'poll-bot was added, but can\'t confirm which of the forms that you sent it has. "Go to that bot" shows its settings.'],
  ] as const)('the list has the mark of %s', async (which, told) => {
    const manager = new OneManager({ bots: [madeUp('community', 'Community Bot')], options: { borders: 'ascii' } });
    manager.web = [madeUpSource('poll', POLL, { envs: { vars: HINTS } })];
    manager.stepMs = null;
    const w = await start(manager);
    await w.press('Add a bot');
    await w.see('Address of its code');
    await enter(w, POLL);
    await w.key('enter');
    await says(w, 'The branch "');
    await fill(w, 'value DISCORD_TOKEN', SECRET);
    for (const [count, value] of [[1, '555'], [2, '666']] as const) {
      await fill(w, 'value GUILD_ID', value);
      manager.failNext(`POST ${ADD}`, 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === count);
      const lists = manager.count('GET', '/api/bots');
      await pollUntil(() => manager.count('GET', '/api/bots') > lists);
      await tick(100);
      await says(w, 'It is not in the list of your bots now.');
    }
    const arrived = await manager.client.request('POST', ADD, { body: sent(manager)[which === 'the second' ? 1 : 0] });
    expect(arrived.body, JSON.stringify(arrived.body)).toMatchObject({ success: true });
    const bot = manager.bots.at(-1)!;
    if (which === 'neither') delete (bot.list.chain as { request?: string }).request;
    void w.program.session.refresh();
    if (told) {
      await says(w, told);
      await w.see('[666 ');
    } else {
      await w.program.until(() => !/Address of its code|typed for poll-bot/.test(w.text())).catch(() => { throw new Error(`the form never went:\n${w.text()}`); });
      expect(w.program.session.one!.chosen).toBe(bot.id);
    }
  });
});

describe('m10-16cm Try again', () => {
  it.each(WAYS)('sends a mark of its own each time, which the work has, by %s at %s', async (how, size) => {
    const { manager, bot } = await failedAdd();
    const path = `POST /api/bots/${bot.id}/add/again`;
    const w = await start(manager, size, how);
    await says(w, FAILED);
    const before = (bot.list.lastWork as { id: string }).id;
    manager.failNext(path, { error: 'npm failed', atStep: 'build' });
    await w.press('Try again');
    await pollUntil(() => (bot.list.lastWork as { id: string }).id !== before);
    await says(w, FAILED);
    await w.press('Try again');
    await says(w, DONE);
    const [first, second] = again(manager);
    expect([first, second]).toEqual([{ request: MARK }, { request: MARK }]);
    expect(second).not.toEqual(first);
    expect(bot.list.lastWork).toMatchObject({ kind: 'add', ...second as object });
  });

  it('whose answer was lost ends by its mark, and never says that it can not confirm it', async () => {
    const { manager, bot } = await failedAdd();
    const w = await start(manager);
    await says(w, FAILED);
    manager.failNext(`POST /api/bots/${bot.id}/add/again`, 'lost');
    await w.press('Try again');
    await says(w, DONE);
    expect(again(manager)).toEqual([{ request: MARK }]);
    expect(bot.list.lastWork).toMatchObject(again(manager)[0] as object);
    expect(w.program.terminal.log.join('')).not.toContain("Can't confirm whether the adding");
  });
});

describe('m10-16cm filling the form', () => {
  const COMPOSED = hint('COMPOSED', { displayLabel: 'Composed' });
  const NEED = hint('NEED', { displayLabel: 'Need' });

  it('a value that the compose file sets does not hold F5, though the bot calls it needed', async () => {
    const { manager } = await failedAdd({ envs: { envs: { vars: [...HINTS, COMPOSED] } }, then: kinds([unset({ ...COMPOSED, required: true })]) });
    const w = await change(manager);
    expect(flat(w)).not.toContain('Composed, needed');
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { COMPOSED: '' } }));
  });

  it.each([['needed', { required: true }], ['needed for a choice', { requiredWhen: { key: 'WHERE', equals: 'db' } }]])('a value that the code calls %s holds F5, though the bot does not', async (_how, mark) => {
    const { manager } = await failedAdd({ envs: { envs: { vars: [...HINTS, { ...NEED, ...mark }] } }, form: { vars: { DISCORD_TOKEN: SECRET, GUILD_ID: '1', WHERE: 'db', NEED: 'x' } }, then: kinds([unset(NEED)]) });
    const w = await change(manager);
    await says(w, 'Fill in the Need first.');
    await send(w, F5);
    expect(sent(manager)).toEqual([]);
  });

  it('the marks of the bot stand while the code can not be read', async () => {
    const { manager } = await failedAdd({ envs: { envs: { vars: [...HINTS, COMPOSED] } }, then: kinds([unset({ ...COMPOSED, required: true })]) });
    manager.failNext('GET /api/sources/poll/envs', { error: 'busy' });
    const w = await change(manager);
    await says(w, 'Fill in the Composed first.');
  });

  it('takes nothing but the marks from the code: a row that is not used there keeps its stored value, and a new one does not come', async () => {
    const vars = [...HINTS.map((h) => (h.key === 'GUILD_ID' ? { ...h, inactive: 'It is not used on this machine.' } : h.key === 'WHERE' ? { ...h, sensitive: true } : h)), hint('FRESH')];
    const { manager } = await failedAdd({ envs: { envs: { vars } }, then: kinds() });
    const w = await change(manager);
    expect(controlOf(w, 'value GUILD_ID')).toBeDefined();
    expect(drawn(w, 'value WHERE')).toBe('db');
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('asks the code of a bot from an image too, and sends no source for it', async () => {
    const image = { url: undefined, imageRef: 'example/poll:1', sourceType: 'docker-image' };
    const { manager } = await failedAdd({
      envs: { ...image, envs: { vars: [...HINTS, { ...NEED, required: true }] } }, form: { vars: { DISCORD_TOKEN: SECRET, GUILD_ID: '1', NEED: 'x' } },
      then: (bot) => {
        kinds([unset(NEED)])(bot);
        Object.assign(bot.list, { sourceId: undefined, sourceUrl: undefined, sourceType: 'docker-image', imageRef: 'example/poll:1' });
      },
    });
    const w = await change(manager);
    expect(manager.requests.map((r) => r.path)).toContain('/api/sources/poll/envs');
    await says(w, 'Fill in the Need first.');
    await fill(w, 'value NEED', 'y');
    expect(await sendOnce(w, manager)).toEqual({ ...body({ vars: { NEED: 'y' } }), sourceId: '' });
  });

  it.each([['settings', 'envAnswer', { vars: undefined }], ['settings files', 'filesAnswer', { files: undefined }]] as const)('an answer without its list of %s is a failed read, and F5 sends nothing', async (_what, part, answer) => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    bot[part] = answer;
    const w = await start(manager);
    await says(w, FAILED);
    await w.press('Change what I typed');
    await says(w, "What was typed for poll-bot can't be read: ");
    await send(w, F5);
    await tick(200);
    expect(sent(manager)).toEqual([]);
    bot[part] = {};
    await press(w, 'Look again');
    await says(w, 'Discord token: saved, hidden');
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('takes the files and the collections from the list as it is after the reads', async () => {
    const { manager, bot } = await failedAdd({ envs: { envs: { moduleRepos: true } } });
    const w = await start(manager);
    await says(w, FAILED);
    const go = holdChecks(manager, /\/config$/);
    await w.press('Change what I typed');
    await says(w, 'Reading what was typed for this bot.');
    bot.files.push({ path: '/app/config/late.json', body: '{}', enabled: true, format: 'json', manifest: null, parsed: null });
    (bot.list.adding as { files: string[] }).files.push('/app/config/late.json');
    bot.list.firstRepos = [{ id: 'r1', ...POLLS, hasToken: true }];
    await w.program.session.refresh();
    go();
    await says(w, 'Settings files 1: late.json');
    await says(w, 'Module collections 1: Polls');
    expect(await sendOnce(w, manager)).toMatchObject({ files: [{ path: '/app/config/late.json', body: '{}', enabled: true }], repositories: [{ ...POLLS, keepToken: true }] });
  });
});

describe('m10-16cm what another window added meanwhile', () => {
  const HELD = 'was added in another window since this form was filled. Look again (F9) brings it in; what you typed stays.';
  const LATE = '/app/config/late.json';
  const ADDED = {
    'a setting': ['MY_NEW', (bot: MadeUpBot) => {
      bot.vars.push(ownRow('MY_NEW', null));
      (bot.list.adding as { vars: string[] }).vars.push('MY_NEW');
    }, (form: AddForm) => expect(form.keep).toContain('MY_NEW')],
    'a settings file': ['late.json', (bot: MadeUpBot) => {
      bot.files.push({ path: LATE, body: '{}', enabled: true, format: 'json', manifest: null, parsed: null });
      (bot.list.adding as { files: string[] }).files.push(LATE);
    }, (form: AddForm) => expect(form.files).toEqual([expect.objectContaining({ path: LATE, body: '{}' })])],
    'a collection': ['Extra', (bot: MadeUpBot) => {
      const extra = { name: 'Extra', url: 'https://example.com/somebody/extra', branch: 'main' };
      bot.list.firstRepos = [...bot.list.firstRepos as object[], { id: 'r9', ...extra, hasToken: true }];
    }, (form: AddForm) => expect(form.repositories).toEqual([{ ...POLLS, keepToken: true }, { name: 'Extra', url: 'https://example.com/somebody/extra', branch: 'main', keepToken: true }])],
  } as const;
  const cases = (Object.keys(ADDED) as Array<keyof typeof ADDED>).flatMap((what) => [false, true].map((isLost) => [what, isLost] as const));

  it.each(cases)('%s holds F5 until F9 has brought it in, and what was typed stays (a lost answer before it: %s)', async (what, isLost) => {
    const [name, adds, isIn] = ADDED[what];
    const { manager, bot } = await failedAdd({ envs: { envs: { moduleRepos: true } }, form: { repositories: [{ ...POLLS, githubToken: REPO_TOKEN }] } });
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    const count = isLost ? 1 : 0;
    if (isLost) {
      manager.failNext(`POST ${ADD}`, 'no answer');
      await press(w, 'Add the bot');
      await says(w, UNSURE);
    }
    adds(bot);
    void w.program.session.refresh();
    await says(w, `${name} ${HELD}`);
    await send(w, F5);
    await tick(200);
    expect(sent(manager)).toHaveLength(count);
    await press(w, 'Look again');
    await w.program.until(() => !flat(w).includes(HELD)).catch(() => { throw new Error(`F9 did not bring it in:\n${w.text()}`); });
    await w.see('[555 ');
    const form = await sendOnce(w, manager);
    expect(form.vars).toMatchObject({ GUILD_ID: '555' });
    isIn(form);
  });
});

describe('m10-16cm a stored secret that can not be read any more', () => {
  const ask = (name: string) => `The saved value of ${name} can't be read any more and is not entered again. Adding the bot takes it off.`;
  const YES = 'Take it off and add the bot';
  const KEY = { ...stored(hint('LOST_KEY', { displayLabel: 'Lost key', sensitive: true, advanced: true }), ''), undecryptable: true };
  const MY = ownRow('LOST_PIN', null, { undecryptable: true });

  it.each((['row', 'own'] as const).flatMap((what) => WAYS.map((way) => [what, ...way] as const)))('asks once before it takes off a %s one, also under the closed fold, by %s at %s', async (what, how, size) => {
    const { manager } = await failedAdd({ then: kinds([what === 'row' ? KEY : MY]) });
    const w = await change(manager, size, how);
    const text = ask(what === 'row' ? 'Lost key' : 'LOST_PIN');
    await press(w, 'Add the bot');
    await asks(w, text);
    expect(sent(manager)).toEqual([]);
    await press(w, 'Go back');
    await w.gone(YES);
    expect(sent(manager)).toEqual([]);
    await press(w, 'Add the bot');
    await w.see(YES);
    manager.failNext(`POST ${ADD}`, { error: 'docker does not answer.' });
    await press(w, YES);
    await says(w, 'docker does not answer.');
    expect(sent(manager).map(sorted)).toEqual([body()]);
  });

  it('one of a person\'s own says what the row of the bot says, and not that it is saved', async () => {
    const { manager } = await failedAdd({ then: kinds([MY]) });
    const w = await change(manager);
    await act(w, 'more');
    await focus(w, ownIds(w).at(-1)!);
    await says(w, LOST_ROW);
    expect(w.text()).toContain('LOST_PIN');
    expect(w.text()).not.toContain('LOST_PIN: saved, hidden');
  });

  it('typed and emptied again, it is asked about like one that nobody touched', async () => {
    const { manager } = await failedAdd({ then: kinds([MY]) });
    const w = await change(manager);
    await act(w, 'more');
    const id = ownIds(w).at(-1)!;
    await fill(w, id, TYPED);
    await fill(w, id, '');
    await press(w, 'Add the bot');
    await asks(w, ask('LOST_PIN'));
    expect(sent(manager)).toEqual([]);
  });

  it('the address of a bot that has its database is not asked about, since the manager leaves it', async () => {
    const ADDRESS = hint('DATA_BACKEND_URL', { displayLabel: 'Database address', sensitive: true });
    const { manager } = await failedAdd({
      url: MODULAR, envs: { envs: { vars: [...HINTS, ADDRESS] } },
      then: (bot) => {
        kinds([{ ...stored(ADDRESS, ''), undecryptable: true }])(bot);
        bot.list.fleetDb = {};
      },
    });
    const w = await change(manager);
    expect(await sendOnce(w, manager)).toEqual(body());
  });
});

describe('m10-16cm taking a setting off', () => {
  it.each(WAYS)('one of another screen stays, and its button says where it is taken off, by %s at %s', async (how, size) => {
    const { manager } = await failedAdd({ then: kinds() });
    const w = await change(manager, size, how);
    await act(w, 'more');
    for (const key of ['THEIR_COLOUR', 'THEIR_PIN']) {
      await focus(w, own(w, key));
      expect(controlOf(w, 'take off')).toBeDefined();
      await takeOff(w);
      await w.see(`${key} was stored under Settings (2). Take it off there.`);
      expect(ownIds(w)).toHaveLength(OWN.length);
    }
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('the last one is the last one that can go', async () => {
    const { manager } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await focus(w, 'value GUILD_ID');
    await takeOff(w);
    expect(ownIds(w)).toHaveLength(OWN.length - 1);
    await takeOff(w);
    expect(ownIds(w)).toHaveLength(OWN.length - 2);
    expect(await sendOnce(w, manager)).toEqual(body({ out: ['MY_TOKEN', 'MY_PIN'] }));
  });
});

describe('m10-16cm the files and the collections of the form', () => {
  const key = async (w: Walker, bytes: string) => {
    w.program.terminal.input.write(bytes);
    await tick(80);
  };

  it.each(SIZES.map((size) => [size] as const))('a changed branch says that the saved token was for the one before, and sends none, at %s', async (size) => {
    const { manager } = await failedAdd({ envs: { envs: { moduleRepos: true } }, form: { repositories: [{ ...POLLS, githubToken: REPO_TOKEN }] } });
    const w = await change(manager, size);
    await act(w, 'collections');
    await w.program.until('Module collections of the new bot');
    await w.program.until(() => oldText(w).includes('A token is saved and stays hidden.'));
    await key(w, '\t');
    await key(w, '\t');
    await key(w, '2');
    await w.program.until(() => oldText(w).includes('The saved token was for the address and branch before. Enter it again for a private one.')).catch(() => { throw new Error(`the line never said so:\n${w.text()}`); });
    expect(oldText(w)).not.toContain('leave it empty for a public one');
    await key(w, '\x1b');
    await w.see('Add the bot');
    expect((await sendOnce(w, manager)).repositories).toEqual([{ ...POLLS, branch: 'main2' }]);
  });

  it('a collection with another name keeps its token', async () => {
    const { manager } = await failedAdd({ envs: { envs: { moduleRepos: true } }, form: { repositories: [{ ...POLLS, githubToken: REPO_TOKEN }] } });
    const w = await change(manager);
    await act(w, 'collections');
    await w.program.until('Module collections of the new bot');
    await key(w, '2');
    await key(w, '\x1b');
    await w.see('Add the bot');
    expect((await sendOnce(w, manager)).repositories).toEqual([{ ...POLLS, name: 'Polls2', keepToken: true }]);
  });

  const blank = (enabled: boolean) => failedAdd({
    envs: { envs: { configFiles: [FILE] } }, form: { files: [{ path: FILE.inContainerPath, body: 'typed text', enabled: true }] },
    then: (bot) => { kinds()(bot); Object.assign(bot.files[0], { body: '', enabled }); },
  });

  it('a stored file without a text that is turned on holds F5', async () => {
    const { manager } = await blank(true);
    const w = await change(manager);
    await says(w, 'The settings file /app/config/welcome.json has no text.');
    await send(w, F5);
    await tick(200);
    expect(sent(manager)).toEqual([]);
  });

  it('a stored file without a text that is turned off goes out as it is', async () => {
    const { manager } = await blank(false);
    const w = await change(manager);
    const { files, ...form } = await sendOnce(w, manager);
    expect(files).toEqual([expect.objectContaining({ path: FILE.inContainerPath, body: '', enabled: false })]);
    expect(form).toEqual(body());
  });
});

describe('m10-16cm a refused changed form', () => {
  const REFUSALS: Array<[status: number, error: string]> = [
    [409, "This form has added a bot already. Can't confirm how it is now: the list of bots can't be read."],
    [409, 'poll-bot was added already. Change it in its settings.'],
    [409, 'poll-bot is being worked on (use of the saved changes). Nothing was changed.'],
    [409, 'poll-bot is set to Off. Press Start first; what is still missing of the add can be tried again after that. Nothing was changed.'],
    [400, 'The form could not be read: keep names a setting that the bot does not have. Nothing was changed.'],
    [503, 'Secrets cannot be saved: the key file is damaged. Nothing was changed.'],
    [409, "The stored values or settings files of poll-bot can't be read (storage.json), so the changed form can't replace them. Nothing was changed."],
    [409, 'This form belongs to poll-bot, whose code comes from another address. Open a new form for the other address. Nothing was changed.'],
    [409, "The stored value of MY_PIN can't be read any more; type it again. Nothing was changed."],
    [409, 'The manager has no value for MY_PIN any more; type it again. Nothing was changed.'],
    [409, "poll-bot has its database by now, so the address of its database can't be changed in this form. Nothing was changed."],
    [409, 'The settings file /app/config/welcome.json was stored outside this form. Change it in the settings of poll-bot. Nothing was changed.'],
    [500, 'What you changed could not be saved (disk full). Nothing was changed.'],
    [500, 'Only a part of what you changed was saved (disk full). Send the form again.'],
  ];

  it('says each refusal in the words of the manager, leads to the bot and keeps what was typed', async () => {
    const { manager } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await fill(w, 'value DISCORD_TOKEN', TYPED);
    await fill(w, 'value GUILD_ID', '555');
    for (const [status, error] of REFUSALS) {
      refuseNext(manager, status, error);
      await press(w, 'Add the bot');
      await says(w, error);
      await w.see('Go to that bot');
      await w.see('[555 ');
      expect(w.text()).toContain(`[${'*'.repeat(TYPED.length)} `);
    }
    expect(sent(manager)).toHaveLength(REFUSALS.length);
  });

  it('marks a kept plain row that the manager finds wrong, until it is touched', async () => {
    const { manager } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    const text = 'GUILD_ID takes a whole number.';
    refuseNext(manager, 400, `${text} Nothing was changed.`, { problems: [{ key: 'GUILD_ID', text }] });
    await press(w, 'Add the bot');
    await says(w, `${text} Nothing was changed.`);
    await w.see(`Server id: ${text}`);
    await fill(w, 'value GUILD_ID', '2');
    expect(w.text()).not.toContain(`Server id: ${text}`);
  });

  it('F9 after it reads the bot again: a kept one that is gone is not shown as saved, and what was typed stays', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await fill(w, 'value GUILD_ID', '555');
    await fill(w, own(w, 'MY_COLOUR'), 'green');
    bot.vars = bot.vars.filter((v) => v.key !== 'MY_PIN');
    refuseNext(manager, 409, 'The manager has no value for MY_PIN any more; type it again. Nothing was changed.');
    await press(w, 'Add the bot');
    await says(w, 'The manager has no value for MY_PIN any more; type it again.');
    const reads = manager.count('GET', `/api/bots/${bot.id}/env`);
    await press(w, 'Look again');
    await pollUntil(() => ownIds(w).length === OWN.length - 1).catch(() => { throw new Error(`MY_PIN is still in the form:\n${w.text()}`); });
    expect(manager.count('GET', `/api/bots/${bot.id}/env`)).toBe(reads + 1);
    expect(manager.requests.filter((r) => /envs\?/.test(r.path))).toEqual([]);
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { GUILD_ID: '555', MY_COLOUR: 'green' }, out: ['GUILD_ID', 'MY_COLOUR', 'MY_PIN'] }));
  });
});

describe('m10-16cm beside the table', () => {
  it('a plain value that was typed back to what is stored goes out by its name, and so does one whose tick was turned on and off', async () => {
    const { manager } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await fill(w, 'value GUILD_ID', '555');
    await fill(w, 'value GUILD_ID', '1');
    await tickTo(w, own(w, 'MY_COLOUR'), true);
    await tickTo(w, own(w, 'MY_COLOUR'), false);
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('a stored plain value that is emptied after a lost answer is another form, and goes out as a blank', async () => {
    const { manager } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    manager.failNext(`POST ${ADD}`, 'no answer');
    await press(w, 'Add the bot');
    await says(w, UNSURE);
    await fill(w, 'value GUILD_ID', '');
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { GUILD_ID: '' }, out: ['GUILD_ID'] }));
  });

  it('the same content has the same mark also after a refusal', async () => {
    const { manager } = await failedAdd();
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    manager.failNext(`POST ${ADD}`, 'no answer');
    await press(w, 'Add the bot');
    await says(w, UNSURE);
    const second = await sendOnce(w, manager);
    const third = await sendOnce(w, manager);
    expect([second, third]).toEqual([sorted(sent(manager)[0]), sorted(sent(manager)[0])]);
  });

  it.each([
    ['a value for a row that had none', 'API_KEY', (bot: MadeUpBot) => {
      Object.assign(bot.vars.find((v) => v.key === 'API_KEY')!, { isSet: true });
      (bot.list.adding as { vars: string[] }).vars.push('API_KEY');
    }],
    ['a token for a collection that had none', 'A token of the module collection Polls', (bot: MadeUpBot) => { bot.list.firstRepos = [{ id: 'r9', ...POLLS, hasToken: true }]; }],
  ] as const)('%s, stored by another window, holds F5 until F9 has read it', async (_what, name, adds) => {
    const { manager, bot } = await failedAdd({ envs: { envs: { moduleRepos: true } }, form: { repositories: [POLLS] } });
    const w = await change(manager);
    adds(bot);
    void w.program.session.refresh();
    const held = `${name} was added in another window since this form was filled.`;
    await says(w, held);
    await send(w, F5);
    await tick(200);
    expect(sent(manager)).toEqual([]);
    await press(w, 'Look again');
    await pollUntil(() => w.ui.focused === 'value DISCORD_TOKEN');
    const form = await sendOnce(w, manager);
    if (name === 'API_KEY') expect(form.keep).toContain('API_KEY');
    else expect(form.repositories).toEqual([{ ...POLLS, keepToken: true }]);
  });

  it('F9 keeps a typed secret whose stored one is gone as a new one that stays a secret', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await fill(w, own(w, 'MY_PIN'), TYPED);
    bot.vars = bot.vars.filter((v) => v.key !== 'MY_PIN');
    await sendOnce(w, manager);
    await press(w, 'Look again');
    await pollUntil(() => w.ui.focused === 'value DISCORD_TOKEN');
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { MY_PIN: TYPED }, out: ['MY_PIN'], secrets: ['MY_PIN'] }));
  });

  it('F9 keeps what was typed for a setting that only a search of the code found', async () => {
    const { manager } = await failedAdd({ envs: { more: { vars: [hint('FOUND')] } as never }, then: kinds() });
    const w = await change(manager);
    await press(w, 'Look again');
    await says(w, '1 more setting found.');
    await fill(w, 'value FOUND', 'here');
    expect((await sendOnce(w, manager)).vars).toMatchObject({ FOUND: 'here' });
    await press(w, 'Look again');
    await pollUntil(() => w.ui.focused === 'value DISCORD_TOKEN');
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { FOUND: 'here' } }));
  });

  it('a setting that a lost form added and that was taken off since does not come back with F9', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await focus(w, await addOwn(w, 'NEW_ONE', 'x1'));
    manager.failNext(`POST ${ADD}`, 'no answer');
    await press(w, 'Add the bot');
    await says(w, UNSURE);
    await focus(w, ownIds(w).at(-1)!);
    await takeOff(w);
    bot.vars.push(ownRow('NEW_ONE', 'x1'));
    (bot.list.adding as { vars: string[] }).vars.push('NEW_ONE');
    await w.program.session.refresh();
    await press(w, 'Look again');
    await pollUntil(() => w.ui.focused === 'value DISCORD_TOKEN');
    expect(ownIds(w)).toHaveLength(OWN.length);
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('of two lost changed forms the mark of the later one counts, also when it comes after that of the first', async () => {
    const { manager, bot } = await failedAdd();
    const w = await change(manager);
    for (const value of ['555', '666']) {
      await fill(w, 'value GUILD_ID', value);
      manager.failNext(`POST ${ADD}`, 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).at(-1)?.vars.GUILD_ID === value);
      await w.program.session.refresh();
      await says(w, UNSURE);
    }
    const [first, second] = sent(manager);
    const marked = async (request: string) => {
      bot.list.lastWork = { ...bot.list.lastWork as object, id: `work of ${request}`, request };
      await w.program.session.refresh();
    };
    await marked(first.request!);
    await says(w, 'The form of poll-bot that you sent before was saved. What you changed since then is not in it.');
    await w.see('[666 ');
    await marked(second.request!);
    await closed(w);
  });
});

describe('m10-16cm after the first review', () => {
  const SINCE = 'since this form was filled. Look again (F9) brings it in; what you typed stays.';
  const lookAgain = async (w: Walker) => {
    await press(w, 'Look again');
    await pollUntil(() => w.ui.focused === 'value DISCORD_TOKEN').catch(() => { throw new Error(`the form was not filled again:\n${w.text()}`); });
    await w.settle();
  };
  const loseIt = async (w: Walker, manager: OneManager) => {
    const count = sent(manager).length;
    manager.failNext(`POST ${ADD}`, 'no answer');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length === count + 1);
    await says(w, UNSURE);
  };
  /** F5 is pressed, sends nothing and says why. */
  const held = async (w: Walker, manager: OneManager, why: string) => {
    const count = sent(manager).length;
    await send(w, F5);
    await says(w, why);
    await send(w, F5);
    await tick(200);
    expect(sent(manager)).toHaveLength(count);
  };
  const find = (bot: MadeUpBot, key: string) => bot.vars.find((v) => v.key === key)!;
  const files = { envs: { envs: { configFiles: [FILE] } }, form: { files: [{ path: FILE.inContainerPath, body: 'the first text', enabled: true }] } };
  const NEWER = 'a newer text of another window';

  it('a new secret that a lost form stored, emptied after F9, stays stored', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await tickTo(w, await addOwn(w, 'NEW_ONE', TYPED), true);
    await loseIt(w, manager);
    bot.vars.push(ownRow('NEW_ONE', null));
    bot.chosen!.push('NEW_ONE');
    (bot.list.adding as { vars: string[] }).vars.push('NEW_ONE');
    await lookAgain(w);
    await fill(w, ownIds(w).at(-1)!, '');
    await says(w, 'NEW_ONE: saved, hidden');
    expect(await sendOnce(w, manager)).toEqual(body({ keep: ['NEW_ONE'] }));
  });

  it('a stored setting that was taken off and typed again with another value stays in the form with F9', async () => {
    const { manager } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await focus(w, own(w, 'MY_COLOUR'));
    await takeOff(w);
    await addOwn(w, 'MY_COLOUR', 'green');
    const expected = body({ vars: { MY_COLOUR: 'green' }, out: ['MY_COLOUR'] });
    expect(await sendOnce(w, manager)).toEqual(expected);
    await lookAgain(w);
    expect(ownIds(w)).toHaveLength(OWN.length);
    expect(await sendOnce(w, manager)).toEqual(expected);
  });

  it('a settings file that another window changed after a lost answer goes out with its newer text once F9 has read it', async () => {
    const { manager, bot } = await failedAdd(files);
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    await loseIt(w, manager);
    Object.assign(bot.files[0], { body: NEWER });
    await lookAgain(w);
    const form = await sendOnce(w, manager);
    expect(form.files).toEqual([expect.objectContaining({ path: FILE.inContainerPath, body: NEWER })]);
    expect(form.vars).toMatchObject({ GUILD_ID: '555' });
  });

  it.each([[false], [true]])('a settings file that nobody changed here and another window did holds F5 until F9 (a lost answer before it: %s)', async (isLost) => {
    const { manager, bot } = await failedAdd(files);
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    if (isLost) await loseIt(w, manager);
    Object.assign(bot.files[0], { body: NEWER });
    await held(w, manager, `The settings file ${FILE.inContainerPath} was changed in another window ${SINCE}`);
    await lookAgain(w);
    await w.see('[555 ');
    expect((await sendOnce(w, manager)).files).toEqual([expect.objectContaining({ path: FILE.inContainerPath, body: NEWER })]);
  });

  it('a settings file that was only turned off here keeps that, and F9 brings in the text that another window stored', async () => {
    const { manager, bot } = await failedAdd(files);
    const w = await change(manager);
    await act(w, 'files');
    await w.program.until('Settings files of the new bot');
    for (const bytes of [' ', '\x1b']) {
      w.program.terminal.input.write(bytes);
      await tick(80);
    }
    await says(w, 'welcome.json (off)');
    Object.assign(bot.files[0], { body: NEWER });
    await held(w, manager, `The settings file ${FILE.inContainerPath} was changed in another window ${SINCE}`);
    await lookAgain(w);
    expect((await sendOnce(w, manager)).files).toEqual([expect.objectContaining({ body: NEWER, enabled: false })]);
  });

  const SHADE = hint('SHADE', { displayLabel: 'Shade', defaultValue: 'light', options: [{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }] });
  const SESSION = hint('SESSION', { displayLabel: 'Session', sensitive: true, generate: true } as Partial<EnvHint>);
  it.each([
    ['a plain row', 'LANGUAGE', { isSet: true, value: 'German' }, false],
    ['a choice', 'SHADE', { isSet: true, value: 'dark' }, false],
    ['a random secret that the form made', 'SESSION', { isSet: true }, false],
    ['a random secret that a refused form held', 'SESSION', { isSet: true }, true],
  ])('%s: a value that another window stored under Settings holds F5 until F9', async (_what, key, now, isRefused) => {
    const { manager, bot } = await failedAdd({ then: kinds([unset(key === 'SHADE' ? SHADE : SESSION)]) });
    const w = await change(manager);
    if (isRefused) expect((await sendOnce(w, manager)).vars).toEqual({ LANGUAGE: 'English', SESSION: expect.stringMatching(/^[0-9a-f]{64}$/) });
    Object.assign(find(bot, key), now);
    await held(w, manager, `${key} was stored ${SINCE}`);
    await lookAgain(w);
    const form = await sendOnce(w, manager);
    expect(form.keep).toContain(key);
    expect(form.vars).not.toHaveProperty(key);
  });

  it('a random secret that a lost form can have stored itself does not hold F5', async () => {
    const { manager, bot } = await failedAdd({ then: kinds([unset(SESSION)]) });
    const w = await change(manager);
    await loseIt(w, manager);
    Object.assign(find(bot, 'SESSION'), { isSet: true });
    expect(await sendOnce(w, manager)).toEqual(sorted(sent(manager)[0]));
  });

  it('a row that was typed here goes out, also when another window stored it since', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await fill(w, 'value LANGUAGE', 'French');
    Object.assign(find(bot, 'LANGUAGE'), { isSet: true, value: 'German' });
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { LANGUAGE: 'French' } }));
  });

  it('nothing is sent while the bot can not be read once more', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    manager.failNext(`GET /api/bots/${bot.id}/env`, { error: 'busy' });
    await send(w, F5);
    await tick(300);
    expect(sent(manager)).toEqual([]);
    expect(w.program.terminal.log.join('')).toContain('Nothing was sent: can');
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('a secret that was typed while its stored one was hidden stays a secret when F9 finds a plain one there', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await fill(w, own(w, 'MY_PIN'), TYPED);
    refuseNext(manager, 409, 'poll-bot is being worked on (use of the saved changes). Nothing was changed.');
    await press(w, 'Add the bot');
    await says(w, 'poll-bot is being worked on (use of the saved changes).');
    bot.chosen = bot.chosen!.filter((key) => key !== 'MY_PIN');
    Object.assign(find(bot, 'MY_PIN'), { sensitive: false, value: 'plain' });
    await lookAgain(w);
    await focus(w, own(w, 'MY_PIN'));
    expect(drawn(w, own(w, 'MY_PIN'))).toMatch(/^\*+$/);
    expect(await sendOnce(w, manager)).toEqual(body({ vars: { MY_PIN: TYPED }, out: ['MY_PIN'], secrets: ['MY_PIN'] }));
  });

  it.each([['a hidden row', 'FEED'], ['a hidden setting of one\'s own', 'MY_PIN']])('what was typed into %s is never drawn when F9 finds a plain row there', async (_what, key) => {
    const FEED = hint('FEED', { displayLabel: 'Feed' });
    const { manager, bot } = await failedAdd({ then: kinds([{ ...stored(FEED, ''), sensitive: true }]) });
    const w = await change(manager);
    await act(w, 'more');
    await fill(w, key === 'FEED' ? 'value FEED' : own(w, key), TYPED);
    await sendOnce(w, manager);
    bot.chosen = bot.chosen!.filter((k) => k !== key);
    Object.assign(find(bot, key), { displayLabel: key === 'FEED' ? 'Feed' : 'Pin', description: 'A row of the bot.', sensitive: false, value: 'plain' });
    await lookAgain(w);
    if (key === 'FEED') {
      await says(w, 'The value that you typed was taken out, since this setting is not hidden.');
      expect(await sendOnce(w, manager)).toEqual(body({ keep: ['FEED'] }));
    } else await held(w, manager, 'MY_PIN is in the form twice.');
  });

  it.each([['before F5', false], ['while the question stands', true]])('a secret that could not be read and that another window entered again %s is not taken off', async (_when, late) => {
    const { manager, bot } = await failedAdd({ then: kinds([ownRow('LOST_PIN', null, { undecryptable: true })]) });
    const w = await change(manager);
    const enters = () => Object.assign(find(bot, 'LOST_PIN'), { undecryptable: undefined });
    if (!late) enters();
    await press(w, 'Add the bot');
    if (late) {
      await w.see('Take it off and add the bot');
      enters();
      await press(w, 'Take it off and add the bot');
    }
    await says(w, `LOST_PIN was entered again ${SINCE}`);
    expect(w.text()).not.toContain('Take it off and add the bot');
    expect(sent(manager)).toEqual([]);
    await lookAgain(w);
    expect(await sendOnce(w, manager)).toEqual(body({ keep: ['LOST_PIN'] }));
  });

  it('an older last work with the mark of the same content does not settle a form while the add of a later one is open', async () => {
    const { manager, bot } = await failedAdd();
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    await loseIt(w, manager);
    await fill(w, 'value GUILD_ID', '666');
    const first = sent(manager)[0].request;
    bot.list.lastWork = { ...bot.list.lastWork as object, id: 'the work of the first', request: first };
    await w.program.session.refresh();
    const BEFORE = 'The form of poll-bot that you sent before was saved. What you changed since then is not in it.';
    await says(w, BEFORE);
    await loseIt(w, manager);
    await fill(w, 'value GUILD_ID', '555');
    bot.list.chain = { id: 'the work of the second', kind: 'add', step: 'build', startedAt: new Date().toISOString(), before: { state: 'running', ran: false }, request: sent(manager)[1].request };
    await w.program.session.refresh();
    await says(w, BEFORE);
    await loseIt(w, manager);
    expect(sent(manager)[2].request).toBe(first);
    await w.program.session.refresh();
    await tick(300);
    await says(w, UNSURE);
    await w.see('[555 ');
  });

  it('a lost form that F9 finds stored and that nobody changed since goes once the list has its mark', async () => {
    const { manager, bot } = await failedAdd();
    const w = await change(manager);
    await fill(w, 'value GUILD_ID', '555');
    await loseIt(w, manager);
    Object.assign(find(bot, 'GUILD_ID'), { value: '555' });
    await lookAgain(w);
    bot.list.lastWork = { ...bot.list.lastWork as object, id: 'the work of the form', request: sent(manager)[0].request };
    void w.program.session.refresh();
    await closed(w);
  });

  it.each([['MY_PIN', false], ['MY_COLOUR', false], ['MY_PIN', true]])('%s of the form that was taken off before the form was filled and stored again since holds F5 until F9 (a lost answer before it: %s)', async (key, isLost) => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const mine = find(bot, key);
    bot.vars = bot.vars.filter((v) => v !== mine);
    const w = await change(manager);
    if (isLost) await loseIt(w, manager);
    bot.vars.push(mine);
    await held(w, manager, `${key} was stored ${SINCE}`);
    await lookAgain(w);
    expect(await sendOnce(w, manager)).toEqual(body());
  });

  it('a setting that the list does not name yet holds F5 as well', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    bot.vars.push(ownRow('MY_NEW', null));
    await held(w, manager, `MY_NEW was stored ${SINCE}`);
    await lookAgain(w);
    expect(await sendOnce(w, manager)).toEqual(body({ keep: ['MY_NEW'] }));
  });

  /** Stores these files under Settings files, as another window does: the list goes on naming what the form stored. */
  const storeFiles = async (manager: OneManager, bot: MadeUpBot, now: object[]) => {
    const { adding } = bot.list;
    const { body: answer } = await manager.client.request('PUT', `/api/bots/${bot.id}/config`, { body: { files: now } });
    expect(answer).toMatchObject({ success: true });
    expect(bot.list.adding).toEqual(adding);
  };
  const first = (path = FILE.inContainerPath) => ({ path, body: 'the first text', readOnly: false, enabled: true });
  const inFiles = async (w: Walker, ...bytes: string[]) => {
    await act(w, 'files');
    await w.program.until('Settings files of the new bot');
    const text = oldText(w);
    for (const byte of [...bytes, '\x1b']) {
      w.program.terminal.input.write(byte);
      await tick(80);
    }
    await w.see('Add the bot');
    return text;
  };
  const DEFAULT = 'Repo default, not saved yet';

  it.each([
    ['a file of the repository', FILE.inContainerPath, false], ['a file of the repository', FILE.inContainerPath, true], ['another file', '/app/config/own.json', false],
  ])('a settings file of the form that was not stored when the form was filled, and is now, holds F5 until F9: %s, %s (a lost answer before it: %s)', async (_what, path, isLost) => {
    const { manager, bot } = await failedAdd({ envs: { envs: { configFiles: [FILE] } }, form: { files: [first(path)] } });
    await storeFiles(manager, bot, []);
    const w = await change(manager);
    await says(w, '1: welcome.json');
    expect(await inFiles(w)).toContain(DEFAULT);
    if (isLost) await loseIt(w, manager);
    await storeFiles(manager, bot, [first(path)]);
    await held(w, manager, `The settings file ${path} was stored ${SINCE}`);
    await lookAgain(w);
    if (path === FILE.inContainerPath) expect(await inFiles(w)).not.toContain(DEFAULT);
    expect((await sendOnce(w, manager)).files).toEqual([expect.objectContaining(first(path))]);
  });

  it('a repo default that was only turned off here keeps that, and F9 brings in the text that another window stored since', async () => {
    const { manager, bot } = await failedAdd({ ...files, form: { files: [first()] } });
    await storeFiles(manager, bot, []);
    const w = await change(manager);
    await inFiles(w, ' ');
    await says(w, 'welcome.json (off)');
    await storeFiles(manager, bot, [first()]);
    await held(w, manager, `The settings file ${FILE.inContainerPath} was stored ${SINCE}`);
    await lookAgain(w);
    expect((await sendOnce(w, manager)).files).toEqual([expect.objectContaining({ ...first(), enabled: false })]);
  });

  it('a repo default that the lost form itself stored turned off, and that was turned on again here, does not hold F5', async () => {
    const { manager, bot } = await failedAdd({ ...files, form: { files: [first()] } });
    await storeFiles(manager, bot, []);
    const w = await change(manager);
    await inFiles(w, ' ');
    await loseIt(w, manager);
    const lost = sent(manager)[0].files!;
    expect(lost).toEqual([expect.objectContaining({ path: FILE.inContainerPath, body: FILE.rawBody, enabled: false })]);
    await storeFiles(manager, bot, lost);
    await inFiles(w, ' ');
    expect(await sendOnce(w, manager)).not.toHaveProperty('files');
  });

  it.each([
    ['is not stored', () => [], []], ['was stored by another screen alone', () => [first()], []], ['was taken off here', () => [first()], ['\x04']],
  ])('a repo default that %s does not hold F5 and is not sent', async (what, now, keys) => {
    const isForms = !what.includes('another screen');
    const { manager, bot } = await failedAdd({ ...files, form: isForms ? { files: [first()] } : {} });
    await storeFiles(manager, bot, []);
    const w = await change(manager);
    await inFiles(w, ...keys);
    await storeFiles(manager, bot, now());
    expect(await sendOnce(w, manager)).not.toHaveProperty('files');
  });

  it('a settings file that was taken off here does not hold F5', async () => {
    const { manager } = await failedAdd(files);
    const w = await change(manager);
    await act(w, 'files');
    await w.program.until('Settings files of the new bot');
    for (const bytes of ['\x04', '\x1b']) {
      w.program.terminal.input.write(bytes);
      await tick(80);
    }
    await w.see('Add the bot');
    expect(await sendOnce(w, manager)).not.toHaveProperty('files');
  });

  it.each([['typed', TYPED], ['typed and emptied again', '']])('a hidden row without a stored value, %s, never brings that into the plain row that F9 finds', async (_what, left) => {
    const FEED = hint('FEED', { displayLabel: 'Feed' });
    const { manager, bot } = await failedAdd({ then: kinds([{ ...unset(FEED), sensitive: true, value: '' }]) });
    const w = await change(manager);
    await fill(w, 'value FEED', TYPED);
    if (!left) await fill(w, 'value FEED', '');
    await sendOnce(w, manager);
    Object.assign(find(bot, 'FEED'), { sensitive: false, isSet: true, value: 'plain' });
    await lookAgain(w);
    const TOOK = 'The value that you typed was taken out, since this setting is not hidden.';
    if (left) await says(w, TOOK);
    else expect(flat(w)).not.toContain(TOOK);
    expect(await sendOnce(w, manager)).toEqual(body({ keep: ['FEED'] }));
  });

  it('a covered value of a setting of one\'s own is not drawn when F9 finds a plain row with its name', async () => {
    const { manager, bot } = await failedAdd({ then: kinds() });
    const w = await change(manager);
    await act(w, 'more');
    await addOwn(w, 'FEED', TYPED);
    await sendOnce(w, manager);
    bot.vars.push(stored(hint('FEED', { displayLabel: 'Feed' }), 'plain'));
    await lookAgain(w);
    await held(w, manager, 'FEED is in the form twice.');
    await focus(w, ownIds(w).at(-1)!);
    expect(drawn(w, ownIds(w).at(-1)!)).toMatch(/^\*+$/);
  });

  it('another name that another window gave a collection holds F5, and F9 brings it in', async () => {
    const { manager, bot } = await failedAdd({ envs: { envs: { moduleRepos: true } }, form: { repositories: [{ ...POLLS, githubToken: REPO_TOKEN }] } });
    const w = await change(manager);
    bot.list.firstRepos = (bot.list.firstRepos as object[]).map((repo) => ({ ...repo, name: 'Votes' }));
    await w.program.session.refresh();
    await held(w, manager, `The module collection Votes was given this name ${SINCE}`);
    await lookAgain(w);
    expect((await sendOnce(w, manager)).repositories).toEqual([{ ...POLLS, name: 'Votes', keepToken: true }]);
  });
});
