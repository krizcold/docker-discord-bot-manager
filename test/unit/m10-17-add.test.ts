import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addBot, type AddForm, type Bot, type EnvHint } from '../../src/cli/tui/api';
import { ConfigFileList } from '../../src/cli/tui/configfiles';
import { field } from '../../src/cli/tui/fields';
import { AddParts, RepoList } from '../../src/cli/tui/install';
import { needsOf, timesIn } from '../../src/cli/tui/one/words';
import type { Control } from '../../src/cli/tui/ui';
import { BIG, clickCell, clickMoved, enter, flat, holdChecks, neverShown, noKeyTwice, ownerAt, places, says, SECRET, send, SMALL, stopClock } from './one-forms';
import { madeUp, madeUpSource, type MadeUpBot, OneManager, POLL } from './one-manager';
import { endPrograms, type Size, tick } from './one-terminal';
import { type How, SIZES, startWalker, walkCases, Walker } from './one-walk';
import { Headless } from './ui-headless';
import { CHILD_TEST_MS, pollUntil } from './wait';

vi.setConfig({ testTimeout: CHILD_TEST_MS });

const folders: string[] = [];
/** The programs of the case, each with its manager. */
const started: Array<[Walker, OneManager]> = [];
afterEach(async () => {
  for (const [w, manager] of started.splice(0)) for (const { value } of manager.savedValues) neverShown(w, value);
  await endPrograms();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const WAYS = (['clicks', 'keys'] as How[]).flatMap((how) => SIZES.map((size) => [how, size] as const));
const DONE = 'poll-bot was added and started. It is online.';
const REPO_TOKEN = 'a-token-of-a-collection-9876543210';
const hint = (key: string, over: Partial<EnvHint> = {}): EnvHint => ({ key, displayLabel: key, description: '', defaultValue: '', required: false, sensitive: false, ...over });
const FILE = { inContainerPath: '/app/config/welcome.json', rawBody: '{"text":"hello"}', defaultHash: 'hash-1', format: 'json', manifest: null, parsed: null };

const world = (bots: MadeUpBot[] = []) => new OneManager({ bots, options: { borders: 'ascii' } });
/** A manager whose one address has these answers. */
function codeWorld(envs: Parameters<typeof madeUpSource>[2], bots: MadeUpBot[] = []): OneManager {
  const manager = world(bots);
  manager.web = [madeUpSource('poll', POLL, envs)];
  return manager;
}
const posts = (manager: OneManager, to = '/api/bots/add') => manager.requests.filter((r) => r.method === 'POST' && r.path === to);
/** The forms that were sent, each without its mark. */
const withoutMark = ({ request: _request, ...form }: AddForm): AddForm => form;
const sent = (manager: OneManager) => posts(manager).map((r) => withoutMark(r.body as AddForm));
const MARK = expect.stringMatching(/^[A-Za-z0-9-]{8,64}$/);
const start = async (manager: OneManager, size: Size = BIG, how: How = 'keys') => {
  const w = await startWalker(how, size, manager);
  started.push([w, manager]);
  await pollUntil(() => w.program.session.list.readAt !== null);
  await tick(manager.bots.length ? 350 : 0);
  await w.settle();
  return w;
};

const controlOf = (w: Walker, id: string) => (w.ui as unknown as { order: Array<Control & { id: string }> }).order.find((c) => c.id === id);
/** The ids of the names or of the values of the settings of one's own, in their order. */
const ownIds = (w: Walker, part: 'name' | 'value') => (w.ui as unknown as { order: Array<{ id: string }> }).order.map((c) => c.id).filter((id) => /^own \d+ /.test(id) && id.endsWith(part));
/** Brings a control of the form into focus: by a click, after the wheel where it is out of view, or with Tab. */
async function focus(w: Walker, id: string): Promise<void> {
  if (w.how === 'clicks') {
    for (const dir of ['down', 'up'] as const) for (let i = 0; !controlOf(w, id)?.h && w.text().includes(`more rows ${dir === 'down' ? 'below' : 'above'}`) && i < 30; i++) await w.wheel(dir === 'down' ? 'below' : 'above', dir);
    const c = controlOf(w, id);
    if (!c?.h) throw new Error(`${id} is not in view:\n${w.text()}`);
    await clickCell(w, c.x + 2, c.y);
  } else for (let i = 0; w.ui.focused !== id && i < 80; i++) await w.key('tab');
  if (w.ui.focused !== id) throw new Error(`${id} never had the focus:\n${w.text()}`);
}
async function fill(w: Walker, id: string, text: string): Promise<void> {
  await focus(w, id);
  if (text) await enter(w, text);
  else await send(w, '\x15');
}
async function openForm(w: Walker): Promise<void> {
  await w.press('Add a bot');
  await w.see('Address of its code');
}
/** Types the address and waits for what the bot needs. */
async function address(w: Walker, url = POLL): Promise<void> {
  await enter(w, url);
  await w.key('enter');
  await says(w, 'The branch "');
}
async function values(w: Walker): Promise<void> {
  await fill(w, 'value DISCORD_TOKEN', SECRET);
  await fill(w, 'value GUILD_ID', '100000000000000009');
  await fill(w, 'value CLIENT_ID', '200000000000000009');
}
/** The form of the poll bot with every needed value. */
async function filledForm(manager: OneManager, size: Size = BIG, how: How = 'keys'): Promise<Walker> {
  const w = await start(manager, size, how);
  await openForm(w);
  await address(w);
  await values(w);
  return w;
}
const press = async (w: Walker, label: string) => {
  await w.press(label);
  await w.settle();
};
/** Keeps the next adds from the manager until the function that it gives back is called. */
function holdAdd(manager: OneManager): () => Promise<void> {
  const { client } = manager;
  const real = client.request.bind(client);
  let go: (() => void) | undefined;
  client.request = (async (method: string, to: string, o?: object) => {
    if (to === '/api/bots/add') await new Promise<void>((r) => { go = r; });
    return real(method as never, to, o as never);
  }) as typeof client.request;
  return async () => {
    await pollUntil(() => go);
    client.request = real;
    go!();
  };
}
/** Works that go on only when the case says so. */
function held(manager: OneManager): OneManager {
  manager.stepMs = null;
  manager.onlineMs = null;
  return manager;
}
const VARS = { DISCORD_TOKEN: SECRET, GUILD_ID: '100000000000000009', CLIENT_ID: '200000000000000009', LANGUAGE: 'English' };
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

for (const [from, bots, first] of [['the empty home', () => [], 'You have no bot yet.'], ['a home with a bot', () => [madeUp('community', 'Community Bot')], 'Community Bot']] as const) {
  walkCases({
    goal: `add a bot from ${from}: the address, the token, the server and the application`, start: first, manager: () => world(bots()), end: DONE,
    steps: async (w, manager) => {
      await openForm(w);
      await address(w);
      await values(w);
      noKeyTwice(w);
      await press(w, 'Add the bot');
      await says(w, 'It is online.');
      expect(posts(manager).map((r) => r.body)).toEqual([{ form: expect.stringMatching(UUID), sourceId: 'poll', name: 'poll-bot', vars: VARS, request: MARK }]);
      expect(w.program.session.one!.chosen).toBe(manager.bots.at(-1)!.id);
      expect(flat(w)).toContain('Now: running and online.');
      neverShown(w, SECRET);
      await w.see('Done (Esc)');
    },
  });
}

/** Goes to a stop of an old screen, which draws no mark that names it. */
async function old(w: Walker, line: RegExp): Promise<void> {
  for (let i = 0; !line.test(w.text()); i++) {
    if (i > 30) throw new Error(`never at ${line}:\n${w.text()}`);
    w.program.terminal.input.write('\t');
    await tick(50);
  }
}
const oldType = async (w: Walker, text: string) => {
  for (const c of text) w.program.terminal.input.write(c);
  await tick(80);
};
const oldKey = async (w: Walker, bytes: string) => {
  w.program.terminal.input.write(bytes);
  await tick(80);
};
/** Waits for a sentence of an old screen, also over the ends of its rows. */
const oldSays = (w: Walker, text: string) => w.program.until(() => w.program.terminal.lines().map((l) => l.replace(/^\| | \|$/g, '').trim()).join(' ').includes(text)).catch(() => { throw new Error(`never said "${text}":\n${w.text()}`); });
/** An editor that writes "edited: true" into the file it gets. */
function editor(): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'm10-17-'));
  folders.push(dir);
  vi.stubEnv('DBM_TUI_CHECK_EDITOR', JSON.stringify([process.execPath, path.join(__dirname, 'm3-editor.cjs'), 'rewrite', path.join(dir, 'report.json')]));
}

walkCases({
  goal: 'add a bot with a settings file and a module collection', start: 'You have no bot yet.', end: DONE,
  manager: () => codeWorld({ envs: { configFiles: [FILE], moduleRepos: true } }),
  steps: async (w, manager) => {
    editor();
    await openForm(w);
    await address(w);
    await values(w);
    await focus(w, 'files');
    if (w.how === 'keys') await w.key('enter');
    await w.program.until('Settings files of the new bot');
    expect(w.text()).toContain('/app/config/welcome.json');
    await old(w, /Enter Edit in nano/);
    await oldKey(w, '\r');
    await oldSays(w, 'Took the edited body of /app/config/welcome.json; it is sent when you add the bot.');
    await oldKey(w, '\x1b');
    // The form stands as it was, also after the text editor had the window.
    await w.see('Add the bot');
    await says(w, 'Settings files 1: welcome.json');
    await focus(w, 'collections');
    if (w.how === 'keys') await w.key('enter');
    await w.program.until('Module collections of the new bot');
    await old(w, /Enter Add/);
    await oldKey(w, '\r');
    for (const text of ['Polls', 'https://example.com/somebody/polls', '', REPO_TOKEN]) {
      await oldType(w, text);
      await oldKey(w, '\t');
    }
    await oldKey(w, '\x1b');
    await w.see('Add the bot');
    await says(w, 'Module collections 1: Polls');
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
    expect(sent(manager)).toEqual([{
      form: expect.stringMatching(UUID), sourceId: 'poll', name: 'poll-bot', vars: VARS, files: [{ path: '/app/config/welcome.json', body: 'edited: true\n', enabled: true, defaultHash: 'hash-1' }],
      repositories: [{ name: 'Polls', url: 'https://example.com/somebody/polls', branch: 'main', githubToken: REPO_TOKEN }],
    }]);
    for (const secret of [SECRET, REPO_TOKEN]) neverShown(w, secret);
  },
});

describe('m10-17 the needed values', () => {
  it.each(WAYS)('refuses a missing needed value by name and sends nothing, by %s at %s', async (how, size) => {
    const manager = world();
    const w = await start(manager, size, how);
    await openForm(w);
    await says(w, 'Type the address of its code first.');
    await address(w);
    for (const [id, name, text] of [['value DISCORD_TOKEN', 'Paste the Discord token first.', SECRET], ['value GUILD_ID', 'Fill in the Server id first.', '1'], ['value CLIENT_ID', 'Fill in the Application id first.', '2']]) {
      await says(w, name);
      await send(w, '\x1b[15~');
      expect(flat(w)).toContain(name);
      await fill(w, id, text);
    }
    expect(posts(manager)).toEqual([]);
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
  });

  it('asks for a value only where the marks, the choice and the machine ask for one', async () => {
    const vars = [
      hint('MODE', { displayLabel: 'Mode', required: true, defaultValue: 'a', options: [{ value: 'a', label: 'files' }, { value: 'b', label: 'database' }] }), hint('PLACE', { displayLabel: 'Place', showWhen: { key: 'MODE', equals: 'b' }, required: true }),
      hint('KEY', { displayLabel: 'Key', requiredWhen: { key: 'MODE', equals: 'b' } }), hint('AUTO', { displayLabel: 'Auto', autoWired: true, required: true }), hint('OFF', { displayLabel: 'Off', inactive: 'Not used here.', required: true }),
      hint('SHARDS', { displayLabel: 'Shards', inputType: 'number', min: 1, max: 4, step: 1 }), hint('RARE', { displayLabel: 'Rare', advanced: true, required: true }), hint('MADE', { displayLabel: 'Made', sensitive: true, generate: true }),
    ];
    const manager = codeWorld({ envs: { vars } });
    const w = await start(manager);
    await openForm(w);
    await address(w);
    for (const gone of ['Place', 'Auto', 'Off']) expect(w.text()).not.toMatch(new RegExp(`${gone}(, needed)? +\\|`));
    await says(w, 'Fill in the Rare first.');
    expect(flat(w)).toContain('More settings 1 setting, 1 needed');
    await focus(w, 'more');
    await w.key('enter');
    await fill(w, 'value RARE', 'x');
    await fill(w, 'value SHARDS', '9');
    await says(w, 'Shards takes a whole number from 1 to 4.');
    await fill(w, 'value SHARDS', '');
    await focus(w, 'value MODE');
    await w.key('down');
    await says(w, 'Fill in the Place first.');
    await fill(w, 'value PLACE', 'here');
    await says(w, 'Fill in the Key first.');
    await focus(w, 'value MODE');
    await w.key('up');
    // One stands there from the start, and Ctrl+G makes another.
    await says(w, 'Made [');
    expect(flat(w)).toContain('64 characters, hidden.');
    await w.key('ctrl-g');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ MODE: 'a', KEY: '', SHARDS: '', RARE: 'x', MADE: expect.stringMatching(/^[\da-f]{64}$/) });
  });

  it('offers no saved secret for a plain row, whose value the manager shows', async () => {
    const manager = codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('API_KEY', { sensitive: true }), hint('WEBHOOK_URL'), hint('MODE', { options: [{ value: 'a', label: 'files' }, { value: 'b', label: 'database' }] })] } });
    manager.savedValues = [{ key: 'WEBHOOK_URL', value: SECRET, source: 'Old Bot' }];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await fill(w, 'value DISCORD_TOKEN', 'a-token');
    expect(w.buttons().map((x) => x.label)).toContain('Use a saved one');
    await focus(w, 'value API_KEY');
    await press(w, 'Use a saved one');
    await w.see('Use a saved one for API_KEY');
    await w.see('from Old Bot');
    await w.press('Close');
    await w.gone('from Old Bot');
    const reads = manager.count('GET', '/api/vault/all-values');
    for (const plain of ['value WEBHOOK_URL', 'value MODE']) {
      await focus(w, plain);
      await send(w, '\x1bOR');
      await tick(100);
      expect(w.text()).not.toMatch(/F3|saved one/);
      expect(manager.count('GET', '/api/vault/all-values')).toBe(reads);
    }
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ DISCORD_TOKEN: 'a-token', WEBHOOK_URL: '', MODE: 'a' });
  });

  it.each(WAYS)('hides the picked secrets of two sensitive rows through a failed add, C and the home, by %s at %s', async (how, size) => {
    const OTHER = 'another-secret-that-nobody-may-see-987654';
    const manager = codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('MY_TOKEN', { sensitive: true }), hint('GUILD_ID')] } });
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }, { key: 'MY_TOKEN', value: OTHER, source: 'Old Bot' }];
    manager.failNext('POST /api/bots/add', { error: 'npm failed', atStep: 'build' });
    const w = await start(manager, size, how);
    await openForm(w);
    await address(w);
    const pick = async (name: string) => {
      await press(w, 'Use a saved one');
      await w.see(`Use a saved one for ${name}`);
      await w.see('from Old Bot');
      await w.key('enter');
      await w.gone('from Old Bot');
    };
    await focus(w, 'value DISCORD_TOKEN');
    await pick('Discord token');
    await focus(w, 'value MY_TOKEN');
    await pick('MY_TOKEN');
    await press(w, 'Add the bot');
    await says(w, 'npm failed');
    expect(sent(manager)[0].vars).toEqual({ DISCORD_TOKEN: SECRET, GUILD_ID: '', MY_TOKEN: OTHER });
    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    await focus(w, 'value MY_TOKEN');
    await w.see('MY_TOKEN: saved, hidden');
    await w.press('Cancel');
    await w.gone('Change what was typed for');
    await w.press('Close');
    await says(w, 'Needs doing: its adding did not end well.');
    await w.key('2');
    await pollUntil(() => manager.requests.some((r) => /\/env$/.test(r.path)));
    await w.see('saved, hidden');
    for (const secret of [SECRET, OTHER]) neverShown(w, secret);
  });

  it('offers the saved secrets for a setting of one\'s own, also for one that is stored in plain, which is then sent as a secret', async () => {
    const manager = world();
    manager.savedValues = [{ key: 'MY_VALUE', value: SECRET, source: 'Old Bot' }];
    manager.failNext('POST /api/bots/add', { error: 'npm failed', atStep: 'build' });
    const w = await filledForm(manager);
    const offers = async (name: string) => {
      await send(w, '\x1bOR');
      await w.see(`Use a saved one for ${name}`);
      await w.see('from Old Bot');
    };
    const offersOnly = async (name: string) => {
      await offers(name);
      await w.press('Close');
      await w.gone('from Old Bot');
    };
    await press(w, 'More settings');
    await press(w, 'Add one');
    await offersOnly('the new setting');
    await w.type('MY_VALUE');
    await w.key('tab');
    await offersOnly('MY_VALUE');
    await w.paste('mine');
    await press(w, 'Add the bot');
    await says(w, 'npm failed');
    expect(sent(manager)[0].vars).toEqual({ ...VARS, MY_VALUE: 'mine' });
    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    await press(w, 'More settings');
    await focus(w, ownIds(w, 'value')[0]);
    await w.see('[mine ');
    await w.see('[ ] Keep it as a secret');
    await offers('MY_VALUE');
    await w.key('enter');
    await w.gone('from Old Bot');
    await w.see('[x] Keep it as a secret');
    await fill(w, 'value DISCORD_TOKEN', 'a-token');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length === 2);
    expect(sent(manager)[0]).not.toHaveProperty('secrets');
    expect(sent(manager)[1]).toMatchObject({ vars: { MY_VALUE: SECRET }, secrets: ['DISCORD_TOKEN', 'MY_VALUE'] });
    neverShown(w, SECRET);
  });

  it('takes a saved secret with F3, and shows none of its value', async () => {
    const manager = world();
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await press(w, 'Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await fill(w, 'value GUILD_ID', '1');
    await fill(w, 'value CLIENT_ID', '2');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars.DISCORD_TOKEN).toBe(SECRET);
    neverShown(w, SECRET);
  });
});

describe('m10-17 the address and the code', () => {
  it('says why it can not be read, keeps what is typed, and tries again with F9', async () => {
    for (const how of ['clicks', 'keys'] as How[]) for (const size of SIZES) {
      const manager = world();
      const { web } = manager;
      manager.web = [];
      const w = await start(manager, size, how);
      await openForm(w);
      await enter(w, POLL);
      await w.key('enter');
      await says(w, "The manager did not take the address: Error: repository 'https://example.com/somebody/poll-bot' not found. Look again (F9) tries it again.");
      await values(w);
      await says(w, 'The code of the bot is not here yet.');
      manager.web = web;
      await press(w, 'Look again');
      await focus(w, 'address');
      await says(w, 'The branch "main" is used.');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length);
      expect(sent(manager)[0].vars).toEqual(VARS);
      await endPrograms();
    }
  });

  it('can not confirm an address whose answer was lost, and finds it with F9 without adding it twice', async () => {
    const manager = world();
    manager.failNext('POST /api/sources', 'lost');
    const w = await start(manager);
    await openForm(w);
    await enter(w, POLL);
    await w.key('enter');
    await says(w, "Can't confirm that the manager took the address: it did not answer (connect ENOENT).");
    await press(w, 'Look again');
    await says(w, 'The branch "main" is used.');
    expect(posts(manager, '/api/sources')).toHaveLength(1);
  });

  it('shows the known addresses without a login in them, fetches one that is not here, and reads it', async () => {
    const manager = world();
    manager.sources = [madeUpSource('a', 'https://name:pass-word@example.com/x/music-bot'), madeUpSource('b', 'https://example.com/x/score-bot', { isCloned: false }), madeUpSource('c', '', { url: undefined, imageRef: 'example/ready:1', sourceType: 'docker-image', envs: { vars: [] } })];
    const w = await start(manager);
    await openForm(w);
    await says(w, 'Known addresses, choose one to use it: https://example.com/x/music-bot');
    expect(flat(w)).toMatch(/score-bot, not on this machine yet.*example\/ready:1, an image/);
    await w.click('score-bot');
    await says(w, 'The branch "main" is used.');
    expect(posts(manager, '/api/sources/b/fetch')).toHaveLength(1);
    expect(posts(manager, '/api/sources')).toEqual([]);
    expect(flat(w)).toContain('score-bot');
    neverShown(w, 'pass-word');
  });

  it('says which branch is used: the one that was typed, or the default one where that does not exist', async () => {
    for (const [typed, branches, says2] of [['dev', 'main dev', 'The branch "dev" is used.'], ['dev', 'master', 'There is no branch "dev" at this address, so the manager took "master".'], ['main', 'master', 'There is no branch "main" at this address, so the manager took "master".']]) {
      const manager = codeWorld({ branch: branches });
      const w = await start(manager);
      await openForm(w);
      if (typed !== 'main') {
        await focus(w, 'more');
        await w.key('enter');
        await fill(w, 'branch', typed);
        await w.key('shift-tab');
        await focus(w, 'address');
      }
      await enter(w, POLL);
      await w.key('enter');
      await says(w, says2);
      expect(posts(manager, '/api/sources')[0].body).toEqual({ url: POLL, branch: typed });
      await endPrograms();
    }
  });

  it('takes the usual fields where the code is here and what it needs can not be read', async () => {
    const manager = world();
    manager.failNext('GET /api/sources/poll/envs', { error: 'the compose file does not parse' });
    const w = await start(manager);
    await openForm(w);
    await enter(w, POLL);
    await w.key('enter');
    await says(w, 'The code is here, but what the bot needs could not be read: the compose file does not parse.');
    await fill(w, 'value DISCORD_TOKEN', SECRET);
    await press(w, 'Add the bot');
    // Only the manager knows the marks then, and it names what is missing.
    await says(w, 'GUILD_ID is needed. CLIENT_ID is needed. Nothing was added.');
    expect(sent(manager)[0].vars).toEqual({ DISCORD_TOKEN: SECRET });
  });

  it('moves a typed value to the row with its name, and says of one that the bot does not ask for that it is not sent', async () => {
    const manager = codeWorld({ envs: { vars: [hint('TOKEN', { sensitive: true, required: true }), hint('DISCORD_GUILD_ID', { required: true })], interactiveSetup: { reason: 'It asks questions at its first start.', advice: 'Answer them in its log.' } } });
    const w = await start(manager);
    await openForm(w);
    await values(w);
    await focus(w, 'address');
    await address(w);
    await says(w, 'It asks questions at its first start. Answer them in its log.');
    await says(w, 'This bot does not ask for the Application id, so that is not sent.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ TOKEN: SECRET, DISCORD_GUILD_ID: '100000000000000009' });
  });

  it('keeps a value that was typed before F9 finds its setting, also under another key, and makes no secret anew', async () => {
    for (const key of ['CLIENT_ID', 'DISCORD_CLIENT_ID']) {
      const manager = codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('GUILD_ID', { required: true }), hint('MADE', { sensitive: true, generate: true })] }, more: { vars: [hint(key)] } });
      const w = await start(manager);
      await openForm(w);
      await values(w);
      await focus(w, 'address');
      await address(w);
      await says(w, 'This bot does not ask for the Application id, so that is not sent.');
      // Sent once before, so that a secret made anew would show.
      manager.failNext('POST /api/bots/add', { error: 'docker does not answer.' });
      await press(w, 'Add the bot');
      await says(w, 'docker does not answer.');
      await press(w, 'Look again');
      await says(w, '1 more setting found.');
      expect(flat(w)).not.toContain('This bot does not ask for');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === 2);
      const [first, second] = sent(manager);
      expect(second.vars).toEqual({ ...first.vars, [key]: '200000000000000009' });
      await endPrograms();
    }
  });

  it('looks for more settings with F9 once the needs are read, in the code and in an image', async () => {
    const manager = codeWorld({ more: { sourceScan: { scanned: 3, total: 5 }, vars: [hint('EXTRA', { defaultValue: 'one' }), hint('GUILD_ID')] } });
    manager.sources = [madeUpSource('c', '', { url: undefined, imageRef: 'example/ready:1', sourceType: 'docker-image', envs: { vars: [] }, more: { imageReady: true, vars: [hint('PORT', { defaultValue: '80' })] } })];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await press(w, 'Look again');
    await says(w, '1 more setting found. It stands under More settings. Only 3 of 5 files were read.');
    await focus(w, 'value EXTRA');
    await w.see('[one ');
    await focus(w, 'address');
    await enter(w, 'example/ready:1');
    await w.key('enter');
    await says(w, 'It runs from the finished image example/ready:1. Look again (F9) reads which settings the image names.');
    await press(w, 'Look again');
    await says(w, '1 more setting found.');
    await focus(w, 'value PORT');
    await w.see('[80 ');
  });
});

describe('m10-17 the name, an earlier bot and settings of one\'s own', () => {
  it('fills in the free name that the manager proposes, and checks another one', async () => {
    const manager = world([madeUp('one', 'poll-bot')]);
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await says(w, 'poll-bot 2');
    await fill(w, 'name', '!!!');
    await says(w, 'The name needs at least one letter or digit.');
    await fill(w, 'name', 'poll-bot');
    await says(w, 'It will be called "poll-bot 2": a bot is called poll-bot.');
    await values(w);
    await press(w, 'Add the bot');
    await says(w, 'poll-bot 2 was added and started.');
    expect(sent(manager)[0].name).toBe('poll-bot');
  });

  it('fills in the settings of an earlier bot, and leaves the files off over its data', async () => {
    const manager = codeWorld({ envs: { configFiles: [FILE], vars: [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('REDIS_URL', { autoWired: true })] } });
    manager.earlier = { 'poll-bot': { reuse: true, envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true, source: 'vault' }, { key: 'REDIS_URL', value: 'x' }, { key: 'MY_OWN', value: 'mine' }] } };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await says(w, 'The data of an earlier bot is still here under this name, and this bot will use it.');
    await says(w, 'Settings files 1: welcome.json (off)');
    await focus(w, 'earlier');
    await w.key('enter');
    await says(w, '2 settings of the earlier bot are filled in. Look at them before you add the bot. The manager sets REDIS_URL itself.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0]).toMatchObject({ vars: { DISCORD_TOKEN: SECRET, MY_OWN: 'mine' }, files: [{ path: FILE.inContainerPath, enabled: false }] });
    neverShown(w, SECRET);
  });

  it('leaves the files off over kept data after each read of the address, but for one that the person turned on', async () => {
    const manager = codeWorld({ envs: { configFiles: [FILE, { ...FILE, inContainerPath: '/app/config/other.json' }] } });
    manager.earlier = { 'poll-bot': { reuse: true } };
    const reads = () => manager.count('GET', '/api/sources/poll/envs');
    manager.failNext('GET /api/sources/poll/envs', { error: 'busy' });
    const w = await start(manager);
    await openForm(w);
    await enter(w, POLL);
    await w.key('enter');
    await says(w, 'what the bot needs could not be read: busy.');
    await says(w, 'The data of an earlier bot is still here under this name, and this bot will use it.');
    await press(w, 'Look again');
    await says(w, 'Settings files 2: welcome.json (off), other.json (off)');
    const again = async () => {
      const n = reads();
      await focus(w, 'address');
      await w.key('enter');
      await pollUntil(() => reads() === n + 1);
      await says(w, 'The branch "main" is used.');
    };
    await again();
    await says(w, 'Settings files 2: welcome.json (off), other.json (off)');
    await focus(w, 'files');
    await w.key('enter');
    await w.program.until('Settings files of the new bot');
    await oldKey(w, ' ');
    await oldKey(w, '\x1b');
    await says(w, 'Settings files 2: welcome.json, other.json (off)');
    await again();
    await says(w, 'Settings files 2: other.json (off), welcome.json');
    await values(w);
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].files).toMatchObject([{ path: '/app/config/other.json', enabled: false }, { path: '/app/config/welcome.json', enabled: true }]);
  });

  it('offers the settings of an earlier bot again after a failed read and for another name, and puts none in twice', async () => {
    const manager = world();
    const own = (value: string) => ({ envs: [{ key: 'MY_OWN', value }] });
    manager.earlier = { 'poll-bot': own('one'), second: own('two') };
    manager.failNext('GET /api/recover-envs?name=poll-bot&sourceId=poll', { error: 'busy' });
    const OFFER = 'Fill in the settings of the earlier bot';
    const use = async () => {
      await says(w, OFFER);
      await focus(w, 'earlier');
      await w.key('enter');
    };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await use();
    await says(w, "Can't read the settings of the earlier bot: busy.");
    await use();
    await says(w, '1 setting of the earlier bot is filled in.');
    expect(flat(w)).not.toContain("Can't read the settings");
    expect(flat(w)).not.toContain(OFFER);
    await fill(w, 'name', 'second');
    await says(w, OFFER);
    expect(flat(w)).not.toContain('is filled in');
    await use();
    await says(w, '1 setting of the earlier bot is filled in.');
    await values(w);
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0]).toMatchObject({ name: 'second', vars: { MY_OWN: 'two' } });
  });

  /** Fills in the settings of the earlier bot whose name stands in the form. */
  const useEarlier = async (w: Walker, told: string) => {
    await says(w, 'Fill in the settings of the earlier bot');
    await focus(w, 'earlier');
    await w.key('enter');
    await says(w, told);
  };

  it('takes back what the first earlier bot put in before it fills in the settings of a second one', async () => {
    const manager = world();
    manager.earlier = {
      'poll-bot': { envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true }, { key: 'CLIENT_ID', value: '5' }, { key: 'MY_OWN', value: 'one' }, { key: 'LANGUAGE', value: 'German' }] },
      second: { envs: [{ key: 'GUILD_ID', value: '2' }] },
    };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await fill(w, 'value CLIENT_ID', '7');
    await focus(w, 'more');
    await w.key('enter');
    await press(w, 'Add one');
    await w.type('MY_OWN');
    await w.key('tab');
    await w.paste('mine');
    await useEarlier(w, '4 settings of the earlier bot are filled in.');
    await fill(w, 'name', 'second');
    await useEarlier(w, '1 setting of the earlier bot is filled in. Look at it before you add the bot.');
    expect(flat(w)).not.toContain('What you changed stays');
    // The token of the first one is gone, and what the person had typed before the first fill is back.
    await says(w, 'Paste the Discord token first.');
    await fill(w, 'value DISCORD_TOKEN', 'a-token');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ DISCORD_TOKEN: 'a-token', GUILD_ID: '2', CLIENT_ID: '7', LANGUAGE: 'English', MY_OWN: 'mine' });
  });

  it('keeps what the person changed after the first fill, also where the second earlier bot has the setting', async () => {
    const manager = world();
    manager.earlier = {
      'poll-bot': { envs: [{ key: 'GUILD_ID', value: '1' }, { key: 'MY_OWN', value: 'one' }] },
      second: { envs: [{ key: 'GUILD_ID', value: '2' }, { key: 'CLIENT_ID', value: '3' }, { key: 'DISCORD_TOKEN', value: 'token-two', sensitive: true }] },
    };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await useEarlier(w, '2 settings of the earlier bot are filled in.');
    await fill(w, 'value GUILD_ID', '9');
    await fill(w, 'value CLIENT_ID', '8');
    await fill(w, 'name', 'second');
    await useEarlier(w, '1 setting of the earlier bot is filled in. Look at it before you add the bot. What you changed stays: Server id and Application id.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ DISCORD_TOKEN: 'token-two', GUILD_ID: '9', CLIENT_ID: '8', LANGUAGE: 'English' });
  });

  // The cells of the table of origins in builder.md.
  const OTHER = 'https://example.com/somebody/other-bot';
  const TOKEN = hint('DISCORD_TOKEN', { sensitive: true, required: true });
  /** A manager with two addresses, whose codes ask for these settings. */
  const twoCodes = (first: EnvHint[], second: EnvHint[]) => {
    const manager = world();
    manager.web = [madeUpSource('poll', POLL, { envs: { vars: first } }), madeUpSource('other', OTHER, { envs: { vars: second } })];
    return manager;
  };
  /** Types another address into the form and waits for what its code needs. */
  const move = async (w: Walker, url: string) => {
    await focus(w, 'address');
    await address(w, url);
  };
  const pickSaved = async (w: Walker, id: string) => {
    await focus(w, id);
    await press(w, 'Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.gone('from Old Bot');
  };

  it('takes back what the first earlier bot put in also from a row that another address moved it to', async () => {
    for (const before of ['nothing', 'typed', 'saved']) {
      const typed = before !== 'nothing';
      const manager = twoCodes([TOKEN, hint('GUILD_ID'), hint('CLIENT_ID')], [hint('TOKEN', { sensitive: true, required: true }), hint('GUILD_ID')]);
      manager.savedValues = [{ key: 'DISCORD_TOKEN', value: 'my-token-0123456789', source: 'Old Bot' }];
      manager.earlier = {
        'poll-bot': { envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true }, { key: 'GUILD_ID', value: '1' }, { key: 'CLIENT_ID', value: '5' }] },
        second: { envs: [{ key: 'MY_OWN', value: 'two' }] },
      };
      const w = await start(manager);
      await openForm(w);
      await address(w);
      if (before === 'typed') await fill(w, 'value DISCORD_TOKEN', 'my-token-0123456789');
      if (before === 'saved') await pickSaved(w, 'value DISCORD_TOKEN');
      await useEarlier(w, '3 settings of the earlier bot are filled in.');
      const REPLACED = 'What you had entered for Discord token was replaced.';
      expect(flat(w).includes(REPLACED)).toBe(typed);
      await press(w, 'Look again');
      await says(w, 'No more settings were found.');
      await w.see('[5 ');
      await fill(w, 'name', 'second');
      await move(w, OTHER);
      await says(w, 'This bot does not ask for the Application id of the earlier bot poll-bot, so that is not sent.');
      // The row with the same key has the value of the first bot until the second fill.
      await w.see('[1 ');
      await useEarlier(w, '1 setting of the earlier bot is filled in. Look at it before you add the bot.');
      expect(flat(w)).not.toMatch(/What you changed|What you had entered|does not ask for/);
      if (!typed) {
        await says(w, 'Paste the Discord token first.');
        await fill(w, 'value TOKEN', 'a-token');
      }
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length);
      expect(sent(manager)[0].vars).toEqual({ TOKEN: typed ? 'my-token-0123456789' : 'a-token', GUILD_ID: '', MY_OWN: 'two' });
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('takes back a setting of the first earlier bot also after it was renamed, and puts back the one that stood there', async () => {
    const manager = codeWorld({ envs: { vars: [hint('GUILD_ID')] } });
    manager.earlier = { 'poll-bot': { envs: [{ key: 'MY_OWN', value: 'one' }] }, second: { envs: [{ key: 'GUILD_ID', value: '2' }] } };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await press(w, 'More settings');
    await press(w, 'Add one');
    await w.type('MY_OWN');
    await w.key('tab');
    await w.paste('mine');
    await useEarlier(w, '1 setting of the earlier bot is filled in.');
    await says(w, 'What you had entered for MY_OWN was replaced.');
    await fill(w, ownIds(w, 'name')[0], '');
    await w.type('RENAMED');
    await fill(w, 'name', 'second');
    await useEarlier(w, '1 setting of the earlier bot is filled in.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ GUILD_ID: '2', MY_OWN: 'mine' });
  });

  it('a renamed setting that the person typed stays over a second fill', async () => {
    const manager = codeWorld({ envs: { vars: [hint('GUILD_ID')] } });
    manager.earlier = { 'poll-bot': { envs: [{ key: 'GUILD_ID', value: '1' }] }, second: { envs: [{ key: 'RENAMED', value: 'two' }] } };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await press(w, 'More settings');
    await press(w, 'Add one');
    await w.type('MY_OWN');
    await w.key('tab');
    await w.paste('mine');
    await useEarlier(w, '1 setting of the earlier bot is filled in.');
    await fill(w, ownIds(w, 'name')[0], '');
    await w.type('RENAMED');
    await fill(w, 'name', 'second');
    await useEarlier(w, 'No setting of the earlier bot is filled in. What you changed stays: RENAMED.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ GUILD_ID: '', RENAMED: 'mine' });
  });

  it('takes a saved secret out of a row that another address does not hide, and says so there', async () => {
    for (const edited of [false, true]) for (const advanced of [false, true]) {
      const manager = twoCodes([TOKEN], [hint('TOKEN', { advanced, defaultValue: 'none yet' })]);
      manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
      const w = await start(manager);
      await openForm(w);
      await address(w);
      await pickSaved(w, 'value DISCORD_TOKEN');
      // What is typed behind it does not make it another secret.
      if (edited) await w.type('x');
      await move(w, OTHER);
      const TOOK = 'The saved secret was taken out, since this setting is not hidden.';
      await says(w, TOOK);
      await w.see('[none yet ');
      await fill(w, 'value TOKEN', 'typed');
      expect(flat(w)).not.toContain(TOOK);
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length);
      expect(sent(manager)[0].vars).toEqual({ TOKEN: 'typed' });
      await endPrograms();
    }
  });

  it('leaves out a secret of an earlier bot whose row here is plain, and names it; one without a row comes in as a secret of one\'s own', async () => {
    const HOOK = 'a-hook-that-nobody-may-see-24680';
    const manager = codeWorld({ envs: { vars: [TOKEN, hint('WEBHOOK_URL', { displayLabel: 'Webhook' }), hint('GUILD_ID')] } });
    manager.earlier = {
      'poll-bot': { envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true }, { key: 'WEBHOOK_URL', value: HOOK, sensitive: true }, { key: 'MY_OWN', value: `own-${HOOK}`, sensitive: true }, { key: 'GUILD_ID', value: '1' }] },
      second: { envs: [{ key: 'WEBHOOK_URL', value: HOOK, sensitive: true }] },
    };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await useEarlier(w, '3 settings of the earlier bot are filled in. Look at them before you add the bot. 1 setting was left out, since it was a secret there and is not hidden here: Webhook.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ DISCORD_TOKEN: SECRET, WEBHOOK_URL: '', GUILD_ID: '1', MY_OWN: `own-${HOOK}` });
    expect(sent(manager)[0].secrets).toEqual(['DISCORD_TOKEN', 'MY_OWN']);
    for (const secret of [SECRET, HOOK]) neverShown(w, secret);
    await endPrograms();
    const w2 = await start(manager);
    await openForm(w2);
    await address(w2);
    await fill(w2, 'name', 'second');
    await useEarlier(w2, 'No setting of the earlier bot is filled in. 1 setting was left out, since it was a secret there and is not hidden here: Webhook.');
  });

  it('takes a secret of an earlier bot out of a row that another address does not hide, and puts back what stood there', async () => {
    for (const typed of [false, true]) {
      const manager = twoCodes([TOKEN], [hint('TOKEN')]);
      manager.earlier = { 'poll-bot': { envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true }] } };
      const w = await start(manager);
      await openForm(w);
      await address(w);
      if (typed) await fill(w, 'value DISCORD_TOKEN', 'my-token');
      await useEarlier(w, '1 setting of the earlier bot is filled in.');
      await move(w, OTHER);
      await says(w, 'The secret of the earlier bot was taken out, since this setting is not hidden.');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length);
      expect(sent(manager)[0].vars).toEqual({ TOKEN: typed ? 'my-token' : '' });
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  it('says under the address that a saved secret was taken out of a row that another choice hides', async () => {
    const manager = twoCodes([TOKEN], [hint('MODE', { displayLabel: 'Mode', defaultValue: 'a', options: [{ value: 'a', label: 'files' }, { value: 'b', label: 'database' }] }), hint('TOKEN', { showWhen: { key: 'MODE', equals: 'b' } })]);
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await pickSaved(w, 'value DISCORD_TOKEN');
    await move(w, OTHER);
    const UNDER = 'The saved secret for Discord token was taken out, since this setting is not hidden.';
    await says(w, UNDER);
    await focus(w, 'value MODE');
    await w.key('down');
    await says(w, 'The saved secret was taken out, since this setting is not hidden.');
    expect(flat(w)).not.toContain(UNDER);
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ MODE: 'b', TOKEN: '' });
  });

  it('puts a saved secret that is chosen after the address was read into the row as it is then, and says so when there is none', async () => {
    for (const [vars, why] of [
      [[TOKEN, hint('GUILD_ID')], null],
      [[hint('DISCORD_TOKEN'), hint('GUILD_ID')], 'this setting is not hidden'],
      [[hint('GUILD_ID')], 'this bot does not ask for it'],
    ] as Array<[EnvHint[], string | null]>) {
      const manager = codeWorld({ envs: { vars } });
      manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
      const { client } = manager;
      const real = client.request.bind(client);
      let go: (() => void) | undefined;
      client.request = (async (method: string, to: string, o?: object) => {
        if (to === '/api/sources/poll/envs') await new Promise<void>((r) => { go = r; });
        return real(method as never, to, o as never);
      }) as typeof client.request;
      const w = await start(manager);
      await openForm(w);
      await enter(w, POLL);
      await w.key('enter');
      await pollUntil(() => go);
      await press(w, 'Use a saved one');
      await w.see('from Old Bot');
      go!();
      await pollUntil(() => manager.requests.some((r) => r.path.startsWith('/api/validate-name')));
      await tick(100);
      await w.settle();
      await w.key('enter');
      await w.gone('from Old Bot');
      if (why) await says(w, `The saved secret for Discord token was not put in, since ${why}.`);
      else await w.see(`[${'*'.repeat(SECRET.length)} `);
      await fill(w, 'value GUILD_ID', '1');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length);
      expect(sent(manager)[0].vars).toEqual({ ...(vars.length === 2 ? { DISCORD_TOKEN: why ? '' : SECRET } : {}), GUILD_ID: '1' });
      await endPrograms();
    }
  });

  it('names a value that the person had emptied when the first fill replaces it', async () => {
    const manager = codeWorld({ envs: { vars: [hint('PREFIX', { displayLabel: 'Prefix', defaultValue: '!' })] } });
    manager.earlier = { 'poll-bot': { envs: [{ key: 'PREFIX', value: '?' }] } };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await fill(w, 'value PREFIX', '');
    await useEarlier(w, '1 setting of the earlier bot is filled in. Look at it before you add the bot. What you had entered for Prefix was replaced.');
  });

  it('keeps a file off while the same address is read again, and starts another address with every file on', async () => {
    const files = { configFiles: [FILE, { ...FILE, inContainerPath: '/app/config/other.json' }], vars: [hint('GUILD_ID')] };
    const manager = world();
    manager.web = [madeUpSource('poll', POLL, { envs: files }), madeUpSource('other', OTHER, { envs: files })];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await focus(w, 'files');
    await w.key('enter');
    await w.program.until('Settings files of the new bot');
    await oldKey(w, '\x04');
    await old(w, /Space On\/off/);
    await oldKey(w, ' ');
    await oldKey(w, '\x1b');
    await says(w, 'Settings files 1: other.json (off)');
    await move(w, POLL);
    await pollUntil(() => manager.count('GET', '/api/sources/poll/envs') === 2);
    await tick(100);
    await says(w, 'Settings files 1: other.json (off)');
    await move(w, OTHER);
    await says(w, 'Settings files 2: welcome.json, other.json');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].files).toMatchObject([{ path: '/app/config/welcome.json', enabled: true }, { path: '/app/config/other.json', enabled: true }]);
  });

  it('moves a value to the row whose label is that of its old row, also over an address that has no such row', async () => {
    for (const between of [false, true]) {
      const manager = twoCodes([hint('PREFIX', { displayLabel: 'Prefix' })], [hint('BOT_PREFIX', { displayLabel: 'Prefix' })]);
      manager.web.push(madeUpSource('bare', 'https://example.com/somebody/bare-bot', { envs: { vars: [hint('GUILD_ID')] } }));
      const w = await start(manager);
      await openForm(w);
      await address(w);
      await fill(w, 'value PREFIX', '?');
      if (between) await move(w, 'https://example.com/somebody/bare-bot');
      await move(w, OTHER);
      await pollUntil(() => controlOf(w, 'value BOT_PREFIX'));
      expect(flat(w)).not.toContain('does not ask for');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length);
      expect(sent(manager)[0].vars).toEqual({ BOT_PREFIX: '?' });
      await endPrograms();
    }
  });

  it('takes a value made with Ctrl+G in place of a saved secret for no saved one', async () => {
    const manager = twoCodes([{ ...TOKEN, generate: true }], [hint('TOKEN')]);
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await pickSaved(w, 'value DISCORD_TOKEN');
    await w.key('ctrl-g');
    await move(w, OTHER);
    expect(flat(w)).not.toContain('was taken out');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ TOKEN: expect.stringMatching(/^[\da-f]{64}$/) });
  });

  it('keeps a saved secret over another read, in a hidden row with another key, and without a row, where it is not sent', async () => {
    const manager = twoCodes([TOKEN], [hint('TOKEN', { sensitive: true, required: true })]);
    manager.web.push(madeUpSource('bare', 'https://example.com/somebody/bare-bot', { envs: { vars: [hint('GUILD_ID')] } }));
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await pickSaved(w, 'value DISCORD_TOKEN');
    await move(w, POLL);
    await pollUntil(() => manager.count('GET', '/api/sources/poll/envs') === 2);
    await w.see(`[${'*'.repeat(SECRET.length)} `);
    await move(w, 'https://example.com/somebody/bare-bot');
    await says(w, 'This bot does not ask for the Discord token, so that is not sent.');
    await move(w, OTHER);
    await press(w, 'Look again');
    await says(w, 'No more settings were found.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ TOKEN: SECRET });
  });

  it('a second fill keeps a saved secret that was chosen after the first one, and does not call it a change', async () => {
    const manager = codeWorld({ envs: { vars: [TOKEN, hint('GUILD_ID')] } });
    manager.earlier = { 'poll-bot': { envs: [{ key: 'GUILD_ID', value: '1' }] }, second: { envs: [{ key: 'DISCORD_TOKEN', value: 'token-two', sensitive: true }] } };
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await useEarlier(w, '1 setting of the earlier bot is filled in.');
    await pickSaved(w, 'value DISCORD_TOKEN');
    await fill(w, 'name', 'second');
    await useEarlier(w, 'No setting of the earlier bot is filled in. The saved secret that you chose stays: Discord token.');
    expect(flat(w)).not.toContain('What you changed');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ DISCORD_TOKEN: SECRET, GUILD_ID: '' });
  });

  it('another address brings its own defaults, and what was typed stays, also an emptied value', async () => {
    const vars = (language: string) => [hint('LANGUAGE', { defaultValue: language }), hint('PREFIX', { defaultValue: '!' }), hint('GUILD_ID')];
    const tone = (key: string, defaultValue: string) => hint(key, { displayLabel: 'Tone', defaultValue });
    const manager = twoCodes([...vars('English'), hint('GONE', { defaultValue: 'x' }), tone('TONE', 'soft')], [...vars('German').slice(0, 2), hint('GUILD_ID', { autoWired: true }), tone('BOT_TONE', 'loud')]);
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await fill(w, 'value PREFIX', '');
    await fill(w, 'value GUILD_ID', '9');
    await move(w, OTHER);
    // The manager sets this one itself, so the form has no field for it.
    await says(w, 'This bot does not ask for the Server id, so that is not sent.');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ LANGUAGE: 'German', PREFIX: '', BOT_TONE: 'loud' });
  });

  it('fills in nothing of an earlier bot whose name was changed while its settings were read', async () => {
    const manager = world();
    manager.earlier = { 'poll-bot': { envs: [{ key: 'MY_OWN', value: 'one' }] } };
    const { client } = manager;
    const real = client.request.bind(client);
    let answer: (() => void) | undefined;
    client.request = (async (method: string, to: string, o?: object) => {
      if (to.startsWith('/api/recover-envs')) await new Promise<void>((r) => { answer = r; });
      return real(method as never, to, o as never);
    }) as typeof client.request;
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await says(w, 'Fill in the settings of the earlier bot');
    await focus(w, 'earlier');
    await w.key('enter');
    await pollUntil(() => answer);
    await fill(w, 'name', 'other');
    answer!();
    await values(w);
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual(VARS);
  });

  it('adds a setting of one\'s own with F7, keeps a paste out of its name, covers its value and takes it off with F8', async () => {
    const manager = world();
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await values(w);
    await w.press('More settings');
    await press(w, 'Add one');
    await w.paste(SECRET);
    await says(w, 'A name is typed here, not pasted.');
    expect(w.text()).not.toContain(SECRET);
    await w.key('tab');
    await w.paste('my value');
    await says(w, 'A value has no name: type its name first, or take it off.');
    expect(w.text()).not.toContain('my value');
    await w.key('shift-tab');
    await w.type('GUILD_ID');
    await says(w, 'GUILD_ID is in the form twice.');
    await send(w, '\x15');
    await w.type('MY_KEY');
    await press(w, 'Add one');
    await w.type('SECOND');
    await press(w, 'Take it off');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length);
    expect(sent(manager)[0].vars).toEqual({ ...VARS, MY_KEY: 'my value' });
  });
});

describe('m10-17 the files and the collections of the form', () => {
  const list = () => new ConfigFileList({} as never, () => {}, () => {}, 'add the bot');

  it('refuses a file without a path or without a text by name, and no file that came empty', () => {
    const files = list();
    files.set([{ path: '/a.json', body: '' }, { path: '/b.json', body: 'x' }]);
    expect(files.unfinished()).toBeNull();
    files.files[1].body = ' ';
    expect(files.unfinished()).toBe('The settings file /b.json has no text.');
    files.files[1].enabled = false;
    expect(files.unfinished()).toBeNull();
    files.add();
    files.files[2].body = 'x';
    expect(files.unfinished()).toBe('A settings file has no path.');
    files.set([{ path: '/c.json', body: '', undecryptable: true }]);
    expect(files.unfinished()).toBe("The saved text of the settings file /c.json can't be read any more. Enter it again, or remove the file.");
    // The form replaces the stored files, so one that is off would be stored empty.
    files.files[0].enabled = false;
    expect(files.unfinished()).toBe("The saved text of the settings file /c.json can't be read any more. Enter it again, or remove the file.");
    files.files[0].body = 'x';
    expect(files.unfinished()).toBeNull();
  });

  it('says of a stored text that can not be read what this form does with it, on a plain card and on a guided one', () => {
    for (const manifest of [null, { format: 'json', sections: [] }]) {
      const parts = new AddParts({} as never, () => {});
      parts.files.set([{ path: '/c.json', body: '', undecryptable: true, manifest }]);
      parts.open('files');
      const shown = parts.view(70, 30).body.join(' ').replace(/\s+/g, ' ');
      expect(shown).toContain("The saved text of this file can't be read any more, and this form can't keep it. Enter the text again, or remove the file.");
      expect(shown).not.toMatch(/keep the stored copy|restore the key/);
    }
  });

  it('says so in the form, where such a file keeps F5 from sending', async () => {
    const manager = world();
    const w = await filledForm(manager);
    await focus(w, 'files');
    await w.key('enter');
    await w.program.until('Settings files of the new bot');
    await old(w, /Enter Add/);
    await oldKey(w, '\r');
    await oldType(w, '/app/own.json');
    await oldKey(w, '\x1b');
    await says(w, 'The settings file /app/own.json has no text.');
    await send(w, '\x1b[15~');
    expect(sent(manager)).toEqual([]);
  });

  it('refuses a collection without a name or an address in the words of this screen', async () => {
    const manager = codeWorld({ envs: { moduleRepos: true } });
    const w = await filledForm(manager);
    await focus(w, 'collections');
    await w.key('enter');
    await w.program.until('Module collections of the new bot');
    await oldKey(w, '\r');
    await oldType(w, 'Polls');
    await oldKey(w, '\x1b');
    await says(w, 'A module collection needs a name and an address.');
    await send(w, '\x1b[15~');
    expect(sent(manager)).toEqual([]);
  });

  it('keeps a stored token only with its address and branch', () => {
    const repos = new RepoList();
    repos.add({ name: 'A', url: 'https://x/a', branch: 'main' }, { token: true });
    expect(repos.entries()).toEqual([{ name: 'A', url: 'https://x/a', branch: 'main', keepToken: true }]);
    expect(repos.isChanged()).toBe(false);
    repos.rows[0].branch = { text: 'dev', cursor: 3 };
    expect(repos.entries()).toEqual([{ name: 'A', url: 'https://x/a', branch: 'dev' }]);
    expect(repos.isChanged()).toBe(true);
    repos.rows[0].token = { text: 't', cursor: 1 };
    expect(repos.entries()).toEqual([{ name: 'A', url: 'https://x/a', branch: 'dev', githubToken: 't' }]);
  });

  it('takes a file and a collection off with Ctrl+D, and leaves by Esc or its last line', () => {
    const parts = new AddParts({} as never, () => {});
    const none = {} as Parameters<AddParts['key']>[1];
    for (const part of ['files', 'collections'] as const) {
      parts.open(part);
      const count = () => (part === 'files' ? parts.files.files.length : parts.repos.rows.length);
      parts.key('', { ...none, return: true });
      expect(count()).toBe(1);
      parts.key('d', { ...none, ctrl: true });
      expect(count()).toBe(0);
      expect(parts.key('', { ...none, escape: true })).toEqual({ leave: true });
      for (let i = 0; i < 3; i++) parts.key('', { ...none, tab: true });
      expect(parts.key('', { ...none, return: true })).toEqual({ leave: true });
      expect(parts.view(70, 18).body.join('\n')).not.toMatch(/Press|open the bot|S Start/);
    }
  });

  it('asks before a value in a file is cleared', async () => {
    const manifest = { format: 'json', sections: [{ id: 's', title: 'Main', fields: [{ type: 'password', label: 'Token', target: { path: 'token' }, envAlt: { var: 'DISCORD_TOKEN', flagPath: 'fromEnv' } }] }] };
    const manager = codeWorld({ envs: { configFiles: [{ ...FILE, rawBody: '{"token":"old"}', parsed: { token: 'old' }, manifest }] } });
    const w = await filledForm(manager);
    await focus(w, 'files');
    await w.key('enter');
    await w.program.until('Settings files of the new bot');
    await old(w, /Ctrl\+E From env/);
    await oldKey(w, '\x05');
    await oldKey(w, '\x1b');
    await w.see('Add the bot');
    await press(w, 'Add the bot');
    await says(w, 'Adding the bot clears the value that stands in the file for Token (now read from DISCORD_TOKEN).');
    expect(sent(manager)).toEqual([]);
    await w.press('Go back');
    await press(w, 'Add the bot');
    await w.see('Clear them and add the bot');
    await w.press('Clear them and add the bot');
    await pollUntil(() => sent(manager).length);
    expect(JSON.parse(sent(manager)[0].files![0].body)).toEqual({ token: '', fromEnv: true });
  });
});

describe('m10-17 what becomes of the request', () => {
  /** What the box with this title says, also where the rows beside it are longer. */
  const boxText = (w: Walker, title: string) => {
    const lines = w.program.terminal.lines();
    const y = lines.findIndex((l) => l.includes(`+- ${title} -`));
    if (y < 0) return '';
    const x = lines[y].indexOf(`+- ${title} -`);
    const end = lines[y].indexOf('+', x + 1);
    return lines.slice(y + 1).map((l) => l.slice(x + 1, end).trim()).join(' ').replace(/\s+/g, ' ');
  };
  /** The question on leaving the program, as a present screen that was opened from the form asks it. */
  const asksQuit = async (w: Walker, text: string) => {
    expect(w.program.session.one!.askQuit()).toBe(true);
    void w.program.session.refresh();
    await w.program.until(() => boxText(w, 'Leave the program now?').includes(text)).catch(() => { throw new Error(`Quit never said "${text}":\n${w.text()}`); });
    expect(boxText(w, 'Leave the program now?')).not.toContain('is not sent');
    await w.settle();
    await w.press('Stay here');
    await w.gone('Stay here');
  };
  /** Sends the form and leaves it before the answer comes; the returned function lets the answer come. */
  const leaveWhileOut = async (manager: OneManager, w: Walker) => {
    const answer = holdAdd(manager);
    await press(w, 'Add the bot');
    await w.press('Cancel');
    await w.press('Leave');
    return answer;
  };

  /** The words of each fate over each event, as builder.md lists them. */
  it('not sent: Esc asks when anything was typed, and Leave drops it', async () => {
    const manager = world();
    const w = await start(manager);
    await openForm(w);
    await w.press('Cancel');
    await w.gone('Address of its code');
    await openForm(w);
    await enter(w, 'https://example.com/x');
    await says(w, 'The manager goes on with it when you close this window. It can take some minutes.');
    expect(w.program.session.one!.askQuit()).toBe(true);
    void w.program.session.refresh();
    await says(w, 'The form for the new bot is not sent, and lost when you leave.');
    await w.press('Stay here');
    for (const back of ['Keep editing', 'Leave']) {
      await w.press('Cancel');
      await w.see('- Leave without adding the bot? -');
      await says(w, 'If you leave, what you typed is lost.');
      await w.press(back);
    }
    await w.gone('Address of its code');
    await openForm(w);
    expect(w.text()).not.toContain('example.com/x ');
    expect(manager.requests.filter((r) => r.method === 'POST')).toEqual([]);
  });

  it('sending: F5 sends nothing more, Esc claims no loss, and A brings back what was typed when it is refused', async () => {
    const manager = world();
    const w = await filledForm(manager);
    let answer!: () => void;
    const { client } = manager;
    const real = client.request.bind(client);
    client.request = (async (method: string, to: string, o?: object) => {
      if (to === '/api/bots/add') await new Promise<void>((r) => { answer = r; });
      return real(method as never, to, o as never);
    }) as typeof client.request;
    manager.failNext('POST /api/bots/add', { error: 'poll-bot was not added: the disk is full.' });
    await press(w, 'Add the bot');
    await says(w, 'Sending the form to the manager.');
    await send(w, '\x1b[15~');
    await says(w, 'The form is on its way to the manager.');
    await w.press('Cancel');
    await says(w, 'The manager was asked to add poll-bot and has not answered yet. This form waits with what you typed: Add a bot (A) brings it back.');
    expect(flat(w)).not.toMatch(/lost/);
    await w.press('Leave');
    expect(flat(w)).not.toContain('has what you typed');
    await w.press('Quit');
    await says(w, "Can't confirm whether poll-bot was added. What you typed of it is lost when you leave.");
    await w.press('Stay here');
    answer();
    await says(w, 'poll-bot was not added: the disk is full. Add a bot (A) has what you typed.');
    await w.press('Quit');
    await says(w, 'What you typed for poll-bot is lost when you leave. The manager answered: poll-bot was not added: the disk is full.');
    expect(flat(w)).not.toContain('is not sent');
    await w.press('Stay here');
    await openForm(w);
    await says(w, 'poll-bot was not added: the disk is full.');
    client.request = real;
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
    expect(sent(manager)).toHaveLength(2);
    expect(sent(manager)[1]).toEqual(sent(manager)[0]);
  });

  it('answered good: waits for the list, chooses the bot when it comes, and says when it does not', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    manager.listFails = 'the registry is damaged';
    await press(w, 'Add the bot');
    await says(w, "poll-bot is stored and is being added. The list of your bots can't be read now: the registry is damaged.");
    expect(flat(w)).toContain('poll-bot is added already.');
    manager.listFails = null;
    void w.program.session.refresh();
    await says(w, 'Adding poll-bot');
    expect(w.text()).not.toContain('Address of its code');
    expect(w.text()).toContain('being added now');
    await says(w, 'You may also close this window');

    const other = held(world([madeUp('community', 'Community Bot')]));
    await endPrograms();
    const w2 = await filledForm(other);
    other.listFails = 'busy';
    await press(w2, 'Add the bot');
    await says(w2, 'is stored and is being added');
    other.bots.pop();
    other.listFails = null;
    void w2.program.session.refresh();
    await says(w2, 'poll-bot was added, and it is not in the list of your bots any more.');
  });

  it.each(WAYS)('refused with problems: marks each field, keeps all, and a changed value loses its mark, by %s at %s', async (how, size) => {
    const manager = codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('SHARDS', { displayLabel: 'Shards', inputType: 'number', min: 1, max: 9, step: 1 }), hint('LANES', { displayLabel: 'Lanes', inputType: 'number', min: 1, max: 9, step: 1 })] } });
    manager.serverMax = { SHARDS: 4, LANES: 4 };
    const w = await start(manager, size, how);
    await openForm(w);
    await address(w);
    await fill(w, 'value DISCORD_TOKEN', SECRET);
    await fill(w, 'value SHARDS', '7');
    await fill(w, 'value LANES', '8');
    await press(w, 'Add the bot');
    await says(w, 'Shards takes a whole number from 1 to 4. Lanes takes a whole number from 1 to 4. Nothing was added.');
    await focus(w, 'value SHARDS');
    await w.see('Shards: Shards takes a whole number');
    await enter(w, '3');
    expect(w.text()).not.toContain('Shards: Shards takes');
    await says(w, 'The form was changed since the manager refused it.');
    await focus(w, 'value LANES');
    await w.see('Lanes: Lanes takes a whole number');
    await enter(w, '2');
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
    const [first, second] = sent(manager);
    expect(second).toEqual({ ...first, vars: { DISCORD_TOKEN: SECRET, SHARDS: '3', LANES: '2' } });
    neverShown(w, SECRET);
  });

  it('refused without a problem of a field: says it in the words of the manager, keeps all, and sends again', async () => {
    const named = 'Give the bot a name with at least one letter or digit. Nothing was added.';
    const gone = "The address of the code is not in the manager's list any more. Nothing was added.";
    for (const [status, text] of [
      [400, named], [409, gone], [413, 'The form is too large: more than 2 MB. Nothing was added.'], [500, 'poll-bot was not added: the manager could not save what you typed (the disk is full).'],
      [503, 'The manager is shutting down, so this was refused and nothing was changed; retry once it is back up'],
    ] as Array<[number, string]>) {
      const manager = world();
      const w = await filledForm(manager);
      const { sources } = manager;
      if (text === named) await fill(w, 'name', 'Unnamed');
      else if (text === gone) manager.sources = [];
      else manager.failNext('POST /api/bots/add', { error: text, status });
      await press(w, 'Add the bot');
      await says(w, text);
      expect(flat(w)).not.toMatch(/Can't confirm|was changed since/);
      for (const typed of ['[100000000000000009 ', '[200000000000000009 ', `[${'*'.repeat(SECRET.length)} `]) await w.see(typed);
      manager.sources = sources;
      if (text === named) await fill(w, 'name', 'poll-bot');
      await press(w, 'Add the bot');
      await says(w, 'It is online.');
      expect(sent(manager).map((form) => form.vars)).toEqual([VARS, VARS]);
      await endPrograms();
    }
  });

  it('refused for the text of a settings file: marks the file in the form and on its own screen until it is changed', async () => {
    const manager = codeWorld({ envs: { configFiles: [{ ...FILE, rawBody: `{"text":"${String.fromCharCode(0xd83d)}"}` }, { ...FILE, inContainerPath: '/app/config/other.json' }] } });
    const PROBLEM = 'The text of the settings file /app/config/welcome.json has half of a character in it.';
    editor();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, `Settings files 2: welcome.json, other.json ${PROBLEM}`);
    await says(w, `${PROBLEM} Nothing was added.`);
    // Once under the line of the files, and once in what the manager said.
    expect(flat(w).split(PROBLEM)).toHaveLength(3);
    await focus(w, 'files');
    await w.key('enter');
    await w.program.until('Settings files of the new bot');
    await oldSays(w, `[x] /app/config/welcome.json ${PROBLEM}`);
    expect(w.text().match(/half of a/g)).toHaveLength(1);
    await old(w, /Enter Edit in nano/);
    await oldKey(w, '\r');
    await oldSays(w, 'Took the edited body of /app/config/welcome.json');
    expect(w.text()).not.toContain('half of a');
    await oldKey(w, '\x1b');
    await w.see('Add the bot');
    expect(flat(w)).not.toContain('half of a');
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
  });

  it('refused for a setting of one\'s own: marks its value until it is changed', async () => {
    const manager = world();
    manager.earlier = { 'poll-bot': { envs: [{ key: 'MY_OWN', value: `a${String.fromCharCode(0xd83d)}` }] } };
    const w = await filledForm(manager);
    await focus(w, 'earlier');
    await w.key('enter');
    await says(w, '1 setting of the earlier bot is filled in.');
    await press(w, 'More settings');
    await press(w, 'Add the bot');
    await says(w, 'MY_OWN has half of a character in its value. Nothing was added.');
    await focus(w, ownIds(w, 'value')[0]);
    await w.see('Its value: MY_OWN has half of a character in its value.');
    await fill(w, ownIds(w, 'value')[0], 'whole');
    expect(w.text()).not.toContain('Its value: MY_OWN');
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
    expect(sent(manager)[1].vars).toEqual({ ...VARS, MY_OWN: 'whole' });
  });

  it('refused with a bot: leads to it, and asks before what was typed is lost', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, 'Adding poll-bot');
    const [bot] = manager.bots.slice(-1);
    manager.advance(bot.id);
    const { client } = manager;
    expect(await addBot(client, sent(manager)[0])).toMatchObject({ ok: false, status: 409, id: bot.id, text: 'poll-bot is being worked on (adding). Nothing was changed.' });
    // Another form that the manager takes for the one of that bot.
    await openForm(w);
    await address(w);
    await values(w);
    const real = client.request.bind(client);
    client.request = ((method: string, to: string, o?: { body?: AddForm }) => real(method as never, to, (to === '/api/bots/add' ? { body: { ...o!.body!, form: bot.list.addForm } } : o) as never)) as typeof client.request;
    await w.press('Cancel');
    await w.press('Keep editing');
    await press(w, 'Add the bot');
    await says(w, 'poll-bot is being worked on (adding). Nothing was changed.');
    // A change since does not make the answer of the manager wrong.
    await fill(w, 'value GUILD_ID', '777');
    await says(w, 'poll-bot is being worked on (adding). Nothing was changed.');
    expect(flat(w)).not.toContain('The form was changed since');
    await w.press('Cancel');
    await w.see('- Leave this form now? -');
    await w.press('Keep editing');
    await w.press('Go to that bot');
    await says(w, 'What you typed in this form is lost.');
    await w.press('Go there');
    await says(w, 'Adding poll-bot');
    expect(w.program.session.one!.chosen).toBe(bot.id);
    expect(manager.bots).toHaveLength(2);
  });

  it('lost and stored: the list settles it by the id of the form', async () => {
    const manager = world([madeUp('community', 'Community Bot')]);
    const w = await filledForm(manager);
    manager.failNext('POST /api/bots/add', 'lost');
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
    expect(posts(manager)).toHaveLength(1);
    expect(w.text()).not.toContain('Address of its code');
  });

  it('lost and not stored: it is neither added nor not added, and the same form goes out again and makes one bot', async () => {
    const manager = world([madeUp('community', 'Community Bot')]);
    const w = await filledForm(manager);
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await says(w, "Can't confirm whether poll-bot was added: the manager did not answer (connect ENOENT). It is not in the list of your bots now. Add the bot (F5) sends the form again and makes no second bot.");
    expect(flat(w)).not.toMatch(/was not added|Nothing was/);
    await w.press('Cancel');
    await w.see('- Leave this form now? -');
    await w.see("Can't confirm whether poll-bot was added; the list of");
    await w.see('your bots shows that. If you leave, what you typed is');
    await w.press('Keep editing');
    await press(w, 'Add the bot');
    await says(w, 'It is online.');
    expect(sent(manager)[1]).toEqual(sent(manager)[0]);
    expect(manager.bots).toHaveLength(2);
  });

  it('lost, not in the first list and in a later one: the form goes by itself', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await says(w, 'It is not in the list of your bots now.');
    await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
    void w.program.session.refresh();
    await says(w, 'Adding poll-bot');
    expect(w.text()).not.toContain('Address of its code');
  });

  it('lost, then typed anew: a bot that comes with the old form does not take the new one with it', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await says(w, 'It is not in the list of your bots now.');
    await fill(w, 'value GUILD_ID', '777');
    await says(w, "Can't confirm whether poll-bot was added");
    await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
    void w.program.session.refresh();
    await says(w, 'poll-bot was added with what was sent before. What you changed since then is not in it.');
    await says(w, 'Change what was typed for poll-bot');
    await press(w, 'Add the bot');
    await says(w, 'poll-bot is being worked on (adding). Nothing was changed.');
    expect(flat(w)).not.toContain('Nothing was created');
    expect(sent(manager).at(-1)).toMatchObject({ form: sent(manager)[0].form, vars: { GUILD_ID: '777' } });
  });

  it('lost twice with a change between: the mark tells which form the bot has', async () => {
    for (const stored of ['first', 'second']) {
      const manager = held(world([madeUp('community', 'Community Bot')]));
      const w = await filledForm(manager);
      manager.failNext('POST /api/bots/add', stored === 'first' ? 'lost' : 'no answer');
      manager.listFails = 'busy';
      await press(w, 'Add the bot');
      await says(w, "Can't confirm whether poll-bot was added");
      await fill(w, 'value GUILD_ID', '777');
      manager.failNext('POST /api/bots/add', stored === 'second' ? 'lost' : 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === 2);
      await says(w, "Can't confirm whether poll-bot was added");
      manager.listFails = null;
      void w.program.session.refresh();
      if (stored === 'second') {
        await says(w, 'Adding poll-bot');
        expect(w.text()).not.toMatch(/Address of its code|Change what was typed/);
      } else {
        await says(w, 'poll-bot was added with what was sent before. What you changed since then is not in it.');
        await w.see('[777 ');
      }
      expect(flat(w)).not.toContain("can't confirm which of the forms");
      expect(manager.bots).toHaveLength(2);
      await endPrograms();
    }
  });

  it('lost twice with a change between, and no work in the list has a mark: says that it can not confirm which form the bot has, and leads to the bot', async () => {
    for (const stored of ['first', 'second']) {
      const manager = held(world([madeUp('community', 'Community Bot')]));
      const w = await filledForm(manager);
      manager.failNext('POST /api/bots/add', stored === 'first' ? 'lost' : 'no answer');
      // While the list can't be read, a bot that came with the first request is not known.
      manager.listFails = 'busy';
      await press(w, 'Add the bot');
      await says(w, "Can't confirm whether poll-bot was added");
      await fill(w, 'value GUILD_ID', '777');
      manager.failNext('POST /api/bots/add', stored === 'second' ? 'lost' : 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === 2);
      await says(w, "Can't confirm whether poll-bot was added");
      delete (manager.bots.at(-1)!.list.chain as { request?: string }).request;
      manager.listFails = null;
      void w.program.session.refresh();
      await says(w, 'poll-bot was added, but can\'t confirm which of the forms that you sent it has. "Go to that bot" shows its settings.');
      expect(flat(w)).not.toContain('is not in it');
      const WHICH = "poll-bot was added, but can't confirm which of the forms that you sent it has.";
      await asksQuit(w, `${WHICH} What you typed is lost when you leave.`);
      await fill(w, 'value GUILD_ID', '888');
      await says(w, 'poll-bot was added with what was sent before. What you changed since then is not in it.');
      await asksQuit(w, 'poll-bot was added with what was sent before. What you changed since then is lost when you leave.');
      await w.press('Cancel');
      await says(w, 'If you leave, what you changed since then is lost.');
      await w.press('Keep editing');
      await fill(w, 'value GUILD_ID', VARS.GUILD_ID);
      await says(w, `${WHICH} "Go to that bot" shows its settings.`);
      expect(flat(w)).not.toContain('is not in it');
      await w.press('Go to that bot');
      await w.press('Go there');
      await says(w, 'Adding poll-bot');
      expect(manager.bots).toHaveLength(2);
      await endPrograms();
    }
  });

  it('left while it was out, a refusal that names a bot is not told as "not added"', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    manager.failNext('POST /api/bots/add', 'lost');
    manager.listFails = 'busy';
    await press(w, 'Add the bot');
    await says(w, "Can't confirm whether poll-bot was added");
    await (await leaveWhileOut(manager, w))();
    await says(w, 'poll-bot is being worked on (adding). Nothing was changed. Add a bot (A) has what you typed.');
    // No list that was read shows the bot, so nothing says that it is there.
    expect(flat(w)).not.toMatch(/was not added|is in the list/);
    manager.listFails = null;
    void w.program.session.refresh();
    await says(w, 'poll-bot is being worked on (adding). Nothing was changed. The bot is in the list of your bots.');
    expect(flat(w)).not.toMatch(/was not added|has what you typed/);
    await openForm(w);
    expect(flat(w)).not.toContain(POLL);
  });

  // A line of the home has one row, so these take a window that is wide enough for the longest one.
  const WIDE: Size = [170, 50];
  const KEPT = 'Add a bot (A) has what you typed.';
  const BUSY = 'poll-bot is being worked on (adding). Nothing was changed.';

  it('left while it was out and answered good: the home says so, Quit asks nothing, and the chosen bot stays', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager, WIDE);
    await (await leaveWhileOut(manager, w))();
    await says(w, 'poll-bot is being added.');
    await pollUntil(() => w.program.session.list.bots.length === 2);
    await w.settle();
    expect(w.program.session.one!.chosen).toBe('community');
    expect(w.program.session.one!.askQuit()).toBe(false);
    await openForm(w);
    expect(flat(w)).not.toContain(POLL);
  });

  it('left while it was out and lost: the home and Quit can not confirm it', async () => {
    const manager = world([madeUp('community', 'Community Bot')]);
    const w = await filledForm(manager, WIDE);
    manager.failNext('POST /api/bots/add', 'no answer');
    await (await leaveWhileOut(manager, w))();
    await says(w, `Can't confirm whether poll-bot was added. ${KEPT}`);
    await asksQuit(w, "Can't confirm whether poll-bot was added. What you typed of it is lost when you leave.");
    await openForm(w);
    await says(w, 'It is not in the list of your bots now.');
    // The first request can still have been stored when a later one is refused.
    manager.failNext('POST /api/bots/add', { error: 'docker does not answer.' });
    await (await leaveWhileOut(manager, w))();
    await says(w, `poll-bot: docker does not answer. ${KEPT}`);
    await asksQuit(w, "Can't confirm whether poll-bot was added. What you typed of it is lost when you leave.");
  });

  it('left while it was out and lost, but stored: the home says that it was added, and nothing waits', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager, WIDE);
    manager.failNext('POST /api/bots/add', 'lost');
    await (await leaveWhileOut(manager, w))();
    await says(w, 'poll-bot was added.');
    expect(flat(w)).not.toContain('has what you typed');
    expect(w.program.session.one!.askQuit()).toBe(false);
    await openForm(w);
    expect(flat(w)).not.toContain(POLL);
  });

  it.each(([
    ['lost, and the form changed since', 'lost', false, 'Your last changes are not in poll-bot, which was added with what you sent before.', 'poll-bot was added with what was sent before. What you changed since then is lost when you leave.', 'poll-bot was added with what was sent before. What you changed since then is not in it.'],
    ['lost twice with a change between', 'lost', true, 'Your last changes are not in poll-bot, which was added with what you sent before.', 'poll-bot was added with what was sent before. What you changed since then is lost when you leave.', 'poll-bot was added with what was sent before. What you changed since then is not in it.'],
    ['lost twice with a change between, and no work has a mark', 'lost', true, "Can't confirm which of the forms that you sent poll-bot was added with.", "poll-bot was added, but can't confirm which of the forms that you sent it has. What you typed is lost when you leave.", "poll-bot was added, but can't confirm which of the forms that you sent it has."],
    ['refused with the id of the bot', null, true, `${BUSY} The bot is in the list of your bots.`, `What you typed for poll-bot is lost when you leave. The manager answered: ${BUSY}`, BUSY],
  ] as const).flatMap((row) => [[row[0], WIDE, ...row.slice(1)] as const, [row[0], SMALL, ...row.slice(1)] as const]) as unknown as Array<[string, Size, 'lost' | null, boolean, string, string, string]>)('left while it was out, %s: the home and Quit say what is known, and the form waits, at %s', async (name, size, failure, twice, home, quit, line) => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager, size);
    manager.failNext('POST /api/bots/add', 'lost');
    manager.listFails = 'busy';
    if (twice) {
      await press(w, 'Add the bot');
      await says(w, "Can't confirm whether poll-bot was added");
      await fill(w, 'value GUILD_ID', '777');
      if (failure) manager.failNext('POST /api/bots/add', failure);
    }
    const answer = holdAdd(manager);
    await press(w, 'Add the bot');
    if (!twice) await fill(w, 'value GUILD_ID', '777');
    await w.press('Cancel');
    await w.press('Leave');
    if (name.includes('no work has a mark')) delete (manager.bots.at(-1)!.list.chain as { request?: string }).request;
    manager.listFails = null;
    await answer();
    // A window of 80 columns cuts the end of the line and nothing of the fact, which comes first.
    if (size === WIDE) await says(w, `${home} ${KEPT}`);
    else await w.program.until(() => w.program.terminal.lines().some((l) => l.startsWith(home.slice(0, 75))));
    await asksQuit(w, quit);
    await w.press('Add a bot');
    await says(w, 'Change what was typed for poll-bot');
    await says(w, line);
    expect(manager.bots).toHaveLength(2);
  });

  it('lost, then typed anew: the first value typed back says that the bot has it, and then nothing is lost', async () => {
    // The body of a bot that takes collections names them once the bot is known.
    const manager = held(codeWorld({ envs: { moduleRepos: true } }, [madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await fill(w, 'name', 'other');
    await says(w, "Can't confirm whether poll-bot was added: the manager did not answer");
    await asksQuit(w, "Can't confirm whether poll-bot was added. What you typed of it is lost when you leave.");
    await fill(w, 'name', 'poll-bot');
    await fill(w, 'value GUILD_ID', '777');
    await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
    void w.program.session.refresh();
    await says(w, 'What you changed since then is not in it.');
    await fill(w, 'value GUILD_ID', VARS.GUILD_ID);
    await says(w, 'poll-bot was added with what stands here.');
    expect(w.program.session.one!.askQuit()).toBe(false);
    await w.press('Cancel');
    await w.gone('Change what was typed for');
  });

  // Each of these changes what F5 would send, and nothing that the person entered.
  const again = async (w: Walker, manager: OneManager, path: string) => {
    const n = manager.count('GET', path);
    await focus(w, 'address');
    await w.key('enter');
    await pollUntil(() => manager.count('GET', path) > n);
  };
  it.each([
    ['Look again that finds settings', async (w: Walker) => {
      await press(w, 'Look again');
      await says(w, '2 more settings found.');
    }],
    ['a second read of the address that fails', async (w: Walker, manager: OneManager) => {
      manager.failNext('GET /api/sources', { error: 'busy' });
      await again(w, manager, '/api/sources');
      await says(w, "Can't read the addresses that the manager knows: busy.");
    }],
    ['a second read that would take over another name', async (w: Walker, manager: OneManager) => {
      manager.bots.pop();
      await again(w, manager, '/api/sources/poll/envs');
      await w.see('[poll-bot ');
    }],
  ] as const)('lost, then %s: that is no change of the person, and F5 sends the first form again', async (_name, act) => {
    const manager = held(codeWorld({ more: { vars: [hint('EXTRA', { defaultValue: 'one' }), hint('DISCORD_APPLICATION', { required: true })] } }, [madeUp('community', 'Community Bot'), madeUp('other', 'poll-bot')]));
    const w = await filledForm(manager);
    await w.see('[poll-bot 2 ');
    const NO_CHANGE = /changed since|What you changed|last changes/;
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await says(w, 'It is not in the list of your bots now.');
    await act(w, manager);
    await says(w, "Can't confirm whether poll-bot 2 was added: the manager did not answer");
    expect(flat(w)).not.toMatch(NO_CHANGE);
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length === 2);
    await says(w, 'It is not in the list of your bots now.');
    expect(sent(manager)[1]).toEqual(sent(manager)[0]);
    // The bot has all that the person entered, so the form goes.
    await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
    void w.program.session.refresh();
    await w.gone('Address of its code');
    await says(w, 'Adding poll-bot');
    expect(w.text()).not.toContain('Change what was typed');
  });

  it('lost, then a read that takes a saved secret out: that is no change of the person, and F5 does not send the secret', async () => {
    const manager = held(codeWorld({}, [madeUp('community', 'Community Bot')]));
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await fill(w, 'value GUILD_ID', '1');
    await fill(w, 'value CLIENT_ID', '2');
    await focus(w, 'value DISCORD_TOKEN');
    await press(w, 'Use a saved one');
    await w.see('from Old Bot');
    await w.key('enter');
    await w.gone('from Old Bot');
    const lose = async (count: number) => {
      manager.failNext('POST /api/bots/add', 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === count);
      await says(w, 'It is not in the list of your bots now.');
    };
    const NO_CHANGE = /changed since|What you changed|last changes|which of the forms/;
    await lose(1);
    const { envs } = manager.sources[0];
    manager.sources[0].envs = { ...envs, vars: envs.vars!.map((v) => (v.key === 'DISCORD_TOKEN' ? hint('DISCORD_TOKEN') : v)) };
    for (const count of [2, 3]) {
      await again(w, manager, '/api/sources/poll/envs');
      await tick(100);
      await says(w, 'The saved secret was taken out, since this setting is not hidden.');
      expect(flat(w)).not.toMatch(NO_CHANGE);
      await lose(count);
      expect(sent(manager).at(-1)!.vars).toEqual({ DISCORD_TOKEN: '', GUILD_ID: '1', CLIENT_ID: '2', LANGUAGE: 'English' });
    }
    // A value typed in its place is a change.
    await fill(w, 'value DISCORD_TOKEN', 'typed');
    await manager.client.request('POST', '/api/bots/add', { body: { ...sent(manager)[0], vars: { ...sent(manager)[0].vars } } });
    void w.program.session.refresh();
    await says(w, 'What you changed since then is not in it.');
  });

  it.each(['saved', 'earlier'])('lost, then a read that takes a secret out (%s): the form goes when the bot comes', async (kind) => {
    const manager = held(codeWorld({}, [madeUp('community', 'Community Bot')]));
    manager.savedValues = [{ key: 'DISCORD_TOKEN', value: SECRET, source: 'Old Bot' }];
    manager.earlier = { 'poll-bot': { envs: [{ key: 'DISCORD_TOKEN', value: SECRET, sensitive: true }] } };
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await fill(w, 'value GUILD_ID', '1');
    await fill(w, 'value CLIENT_ID', '2');
    if (kind === 'saved') {
      await focus(w, 'value DISCORD_TOKEN');
      await press(w, 'Use a saved one');
      await w.see('from Old Bot');
      await w.key('enter');
      await w.gone('from Old Bot');
    } else {
      // The typed one comes back into the row when that of the earlier bot is taken out.
      await fill(w, 'value DISCORD_TOKEN', 'my-token');
      await focus(w, 'earlier');
      await w.key('enter');
      await says(w, '1 setting of the earlier bot is filled in.');
    }
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await says(w, 'It is not in the list of your bots now.');
    const { envs } = manager.sources[0];
    manager.sources[0].envs = { ...envs, vars: envs.vars!.map((v) => (v.key === 'DISCORD_TOKEN' ? hint('DISCORD_TOKEN') : v)) };
    // The second read finds the row plain already, and what was taken out before is still known.
    for (let i = 0; i < 2; i++) {
      await again(w, manager, '/api/sources/poll/envs');
      await tick(100);
    }
    await says(w, `The ${kind === 'saved' ? 'saved secret' : 'secret of the earlier bot'} was taken out, since this setting is not hidden.`);
    expect(flat(w)).not.toMatch(/changed since|What you changed/);
    await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
    void w.program.session.refresh();
    await says(w, 'Adding poll-bot');
    expect(w.text()).not.toMatch(/Address of its code|Change what was typed/);
  });

  it('lost, then a settings file turned off or taken off: that is a change of the person, and another read of the address is none', async () => {
    for (const how of ['turned off', 'taken off']) {
      const manager = held(codeWorld({ envs: { configFiles: [FILE] } }, [madeUp('community', 'Community Bot')]));
      const w = await filledForm(manager);
      const files = async (bytes: string) => {
        await focus(w, 'files');
        await w.key('enter');
        await w.program.until('Settings files of the new bot');
        await oldKey(w, bytes);
        await oldKey(w, '\x1b');
        await w.see('Add the bot');
      };
      await files(' ');
      if (how === 'taken off') await files('\x04');
      const HOLDS = how === 'taken off' ? 'Settings files none' : 'Settings files 1: welcome.json (off)';
      await says(w, HOLDS);
      manager.failNext('POST /api/bots/add', 'no answer');
      await press(w, 'Add the bot');
      await says(w, 'It is not in the list of your bots now.');
      await again(w, manager, '/api/sources/poll/envs');
      await says(w, HOLDS);
      manager.failNext('POST /api/bots/add', 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === 2);
      expect(sent(manager)[1]).toEqual(sent(manager)[0]);
      await says(w, 'It is not in the list of your bots now.');
      if (how === 'taken off') {
        await fill(w, 'value GUILD_ID', '777');
      } else await files(' ');
      await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
      void w.program.session.refresh();
      await says(w, 'What you changed since then is not in it.');
      await endPrograms();
    }
  });

  it('lost, then a file taken off or the value of the program typed back: the first is a change, the second is none', async () => {
    const manager = held(codeWorld({ envs: { configFiles: [FILE] } }, [madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    await press(w, 'More settings');
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await says(w, 'It is not in the list of your bots now.');
    await fill(w, 'value LANGUAGE', 'German');
    await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
    void w.program.session.refresh();
    await says(w, 'What you changed since then is not in it.');
    await fill(w, 'value LANGUAGE', 'English');
    await says(w, 'poll-bot was added with what stands here.');
    await focus(w, 'files');
    await w.key('enter');
    await w.program.until('Settings files of the new bot');
    await oldKey(w, '\x04');
    await oldKey(w, '\x1b');
    await says(w, 'What you changed since then is not in it.');
  });

  it('F9 after the list found the bot of a form whose code could not be read keeps what was typed', async () => {
    for (const readBefore of [false, true]) {
      const manager = held(codeWorld({ envs: { moduleRepos: true } }, [madeUp('community', 'Community Bot')]));
      const w = await start(manager);
      const UNREAD = 'what the bot needs could not be read: busy.';
      await openForm(w);
      if (!readBefore) manager.failNext('GET /api/sources/poll/envs', { error: 'busy' });
      await enter(w, POLL);
      await w.key('enter');
      await says(w, readBefore ? 'The branch "main" is used.' : UNREAD);
      await values(w);
      await press(w, 'More settings');
      await press(w, 'Add one');
      await w.type('MY_OWN');
      await w.key('tab');
      await w.paste('mine');
      if (readBefore) {
        await focus(w, 'collections');
        await w.key('enter');
        await w.program.until('Module collections of the new bot');
        await oldKey(w, '\r');
        for (const text of ['Polls', 'https://example.com/somebody/polls', '', REPO_TOKEN]) {
          await oldType(w, text);
          await oldKey(w, '\t');
        }
        await oldKey(w, '\x1b');
        await w.see('Add the bot');
        manager.failNext('GET /api/sources/poll/envs', { error: 'busy' });
        await again(w, manager, '/api/sources/poll/envs');
        await says(w, UNREAD);
      }
      manager.failNext('POST /api/bots/add', 'no answer');
      await press(w, 'Add the bot');
      await says(w, 'It is not in the list of your bots now.');
      await fill(w, 'value GUILD_ID', '777');
      await fill(w, ownIds(w, 'value')[0], 'other');
      await press(w, 'Add one');
      await w.type('LATER');
      await w.key('tab');
      await w.paste('new');
      await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
      void w.program.session.refresh();
      const older = () => w.program.until(() => boxText(w, 'Change what was typed for poll-bot').includes('What you changed since then is not in it.'));
      await older();
      await press(w, 'Look again');
      await pollUntil(() => controlOf(w, 'value LANGUAGE') && !flat(w).includes('could not be read'));
      await older();
      manager.failNext('POST /api/bots/add', { error: 'busy' });
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === 3);
      const { vars, keep } = sent(manager)[2];
      // What was typed and is stored now goes out by its name.
      expect(keep).toContain('CLIENT_ID');
      expect({ ...Object.fromEntries(keep!.map((key) => [key, VARS[key as keyof typeof VARS]])), ...vars }).toEqual({ ...VARS, GUILD_ID: '777', MY_OWN: 'other', LATER: 'new' });
      expect(keep!.filter((key) => key in vars)).toEqual([]);
      if (readBefore) expect(sent(manager)[2].repositories).toEqual(sent(manager)[0].repositories);
      neverShown(w, SECRET);
      await endPrograms();
    }
  });

  /** Keeps the next lists from the program until the function that it gives back is called. */
  const holdList = (manager: OneManager) => {
    const { client } = manager;
    const real = client.request.bind(client);
    const waiting: Array<() => void> = [];
    client.request = (async (method: string, to: string, o?: object) => {
      if (method === 'GET' && to === '/api/bots') await new Promise<void>((r) => { waiting.push(r); });
      return real(method as never, to, o as never);
    }) as typeof client.request;
    return () => {
      client.request = real;
      for (const go of waiting) go();
    };
  };

  it('answered good, before the list is read: the form says that it waits for it, and Quit asks nothing', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    const list = holdList(manager);
    await press(w, 'Add the bot');
    await says(w, 'poll-bot is stored and is being added. Waiting for it in the list of your bots.');
    expect(w.program.session.one!.askQuit()).toBe(false);
    expect(w.text()).toContain('Address of its code');
    list();
    await says(w, 'Adding poll-bot');
  });

  it('the question on leaving the form goes when the answer comes that it was added', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    const answer = holdAdd(manager);
    await press(w, 'Add the bot');
    await w.press('Cancel');
    await w.see('- Leave this form now? -');
    manager.listFails = 'busy';
    await answer();
    await says(w, 'poll-bot is stored and is being added.');
    await w.gone('Leave this form now?');
    expect(w.text()).not.toContain('Keep editing');
  });

  it('the question of Quit drops what it says of the form when the answer comes that it was added', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    const answer = await leaveWhileOut(manager, w);
    await w.press('Quit');
    const title = 'Leave this screen now?';
    await says(w, "Can't confirm whether poll-bot was added.");
    await answer();
    await w.program.until(() => !boxText(w, title).includes("Can't confirm"));
    expect(w.text()).toContain(title);
    expect(boxText(w, title)).not.toMatch(/What you typed|lost/);
    await w.press('Stay here');
  });

  it('lost, and the address read again: a secret that was made stays, so the form is still what was sent', async () => {
    const manager = held(codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('MADE', { sensitive: true, generate: true })] } }, [madeUp('community', 'Community Bot')]));
    const w = await start(manager);
    await openForm(w);
    await address(w);
    await fill(w, 'value DISCORD_TOKEN', SECRET);
    // After a refusal the form is made anew, so a secret made anew would show there.
    manager.failNext('POST /api/bots/add', { error: 'docker does not answer.' });
    await press(w, 'Add the bot');
    await says(w, 'docker does not answer.');
    await again(w, manager, '/api/sources/poll/envs');
    await says(w, 'The branch "main" is used.');
    manager.failNext('POST /api/bots/add', 'no answer');
    await press(w, 'Add the bot');
    await says(w, 'It is not in the list of your bots now.');
    expect(sent(manager)[1]).toEqual(sent(manager)[0]);
    await again(w, manager, '/api/sources/poll/envs');
    await says(w, 'The branch "main" is used.');
    await manager.client.request('POST', '/api/bots/add', { body: sent(manager)[0] });
    void w.program.session.refresh();
    await says(w, 'Adding poll-bot');
    expect(w.text()).not.toMatch(/Address of its code|Change what was typed/);
  });
});

describe('m10-17 Esc and the letters over the form', () => {
  it('close at once a form whose bot is added, and ask over a refused one', async () => {
    const manager = held(world([madeUp('community', 'Community Bot')]));
    const w = await filledForm(manager);
    manager.failNext('POST /api/bots/add', { error: 'docker does not answer.' });
    await press(w, 'Add the bot');
    await says(w, 'docker does not answer.');
    await w.press('Cancel');
    await w.see('If you leave, what you typed is lost.');
    await w.press('Keep editing');
    manager.listFails = 'busy';
    await press(w, 'Add the bot');
    await says(w, 'is stored and is being added');
    await w.press('Cancel');
    await w.gone('Address of its code');
    expect(w.text()).not.toContain('is lost');
  });

  it.each(WAYS)('each button does the same by a click and by its key, by %s at %s', async (how, size) => {
    const w = await start(world([madeUp('community', 'Community Bot')]), size, how);
    await openForm(w);
    noKeyTwice(w);
    expect(w.buttons().map((b) => b.label)).toEqual(['Add the bot', 'Look again', 'Use a saved one', 'Cancel', 'Help']);
    for (const [label, answer, close] of [['Add the bot', 'Type the address of its code first.'], ['Look again', 'Type the address of its code first.'], ['Use a saved one', 'No secret is saved yet.', 'Close'], ['Help', 'Help: add a bot', 'Close']]) {
      await w.press(label);
      await w.see(answer);
      if (close) await w.press(close);
      if (close) await w.gone(answer);
    }
    await w.press('Cancel');
    await w.gone('Address of its code');
  });

  it('T and C are text in a field', async () => {
    const w = await start(world([madeUp('community', 'Community Bot')]));
    await openForm(w);
    await w.type('tcaq');
    expect(w.text()).toContain('[tcaq ');
  });
});

describe('m10-17 a bot whose add did not end well', () => {
  const FAILED = 'poll-bot was added, but it could not be built: npm failed';
  const failing = (over: Parameters<typeof codeWorld>[0] = {}) => {
    const manager = codeWorld(over);
    manager.failNext('POST /api/bots/add', { error: 'npm failed', atStep: 'build' });
    return manager;
  };

  it.each(WAYS)('tries again with T, on the same bot, by %s at %s', async (how, size) => {
    const manager = failing();
    const w = await filledForm(manager, size, how);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    noKeyTwice(w);
    expect(w.buttons().map((b) => b.label)).toEqual(expect.arrayContaining(['Try again', 'Change what I typed', 'Close']));
    await w.press('Try again');
    await says(w, DONE);
    expect(posts(manager, `/api/bots/${manager.bots[0].id}/add/again`)).toEqual([{ method: 'POST', path: `/api/bots/${manager.bots[0].id}/add/again`, body: { request: MARK } }]);
    expect(posts(manager)).toHaveLength(1);
    expect(manager.bots).toHaveLength(1);
  });

  it('T whose answer is lost is told as "can\'t confirm", and one that is refused with its reason', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    const again = `POST /api/bots/${manager.bots[0].id}/add/again`;
    manager.failNext(again, 'no answer');
    await w.press('Try again');
    await says(w, "Can't confirm whether the adding of poll-bot goes on: the manager did not answer (connect ENOENT).");
    manager.failNext(again, { error: 'poll-bot is set to Off. Press Start first.', status: 409 });
    await w.press('Try again');
    await says(w, 'poll-bot is set to Off. Press Start first.');
  });

  it.each(WAYS)('C with a changed value sends one form id for one bot, by %s at %s', async (how, size) => {
    const manager = failing({ envs: { configFiles: [FILE], moduleRepos: true } });
    const w = await filledForm(manager, size, how);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Change what I typed');
    await says(w, 'Change what was typed for poll-bot');
    expect(w.text()).not.toMatch(/Address of its code|> Name/);
    await pollUntil(() => w.ui.focused === 'value DISCORD_TOKEN');
    await says(w, 'Adding it again saves this form in place of the one before, and builds and starts the bot.');
    await fill(w, 'value GUILD_ID', '555');
    await press(w, 'Add the bot');
    await says(w, DONE);
    const [first, second] = sent(manager);
    expect({ ...second, keep: [...second.keep!].sort() }).toEqual({ ...first, vars: { GUILD_ID: '555' }, keep: ['CLIENT_ID', 'DISCORD_TOKEN', 'LANGUAGE'], files: expect.any(Array), repositories: [] });
    expect(manager.typed.get(`${manager.bots[0].id} DISCORD_TOKEN`)).toBe(SECRET);
    expect(manager.bots).toHaveLength(1);
    neverShown(w, SECRET);
  });

  it('C whose answer was lost goes when it was stored, and is settled by no work of another window, which keeps what was typed', async () => {
    const UNSURE = "Can't confirm whether the changed form of poll-bot was saved: the manager did not answer (connect ENOENT). Adding it again sends the form once more.";
    for (const what of ['not stored', 'stored', 'another window tries again']) {
      const manager = failing();
      const w = await filledForm(manager);
      await press(w, 'Add the bot');
      await says(w, FAILED);
      await w.press('Change what I typed');
      await fill(w, 'value GUILD_ID', '555');
      const { client } = manager;
      const real = client.request.bind(client);
      if (what === 'another window tries again') {
        client.request = (async (method: string, to: string, o?: object) => {
          if (to !== '/api/bots/add') return real(method as never, to, o as never);
          client.request = real;
          await real('POST', `/api/bots/${manager.bots[0].id}/add/again`);
          throw new Error('connect ENOENT');
        }) as typeof client.request;
      } else manager.failNext('POST /api/bots/add', what === 'stored' ? 'lost' : 'no answer');
      await press(w, 'Add the bot');
      if (what === 'stored') {
        await says(w, DONE);
        expect(w.text()).not.toContain('Change what was typed for');
        expect(sent(manager)).toHaveLength(2);
        expect(manager.bots).toHaveLength(1);
        await endPrograms();
        continue;
      }
      await says(w, UNSURE);
      const { list } = manager.bots[0];
      if (what !== 'not stored') await pollUntil(() => list.adding === null && list.activeOp !== 'add' && !(list.lastWork as { waits?: boolean }).waits);
      await w.program.session.refresh();
      await tick(200);
      await says(w, UNSURE);
      await w.see('[555 ');
      await press(w, 'Add the bot');
      if (what === 'not stored') await says(w, DONE);
      else {
        await says(w, 'poll-bot was added already. Change it in its settings.');
        await w.see('[555 ');
        await w.see('Go to that bot');
      }
      expect(manager.bots).toHaveLength(1);
      await endPrograms();
    }
  });

  it('C whose answer was lost sends the first form again, and another one once a stored setting was taken off', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'More settings');
    await press(w, 'Add one');
    await w.type('MY_OWN');
    await w.key('tab');
    await w.paste('mine');
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Change what I typed');
    await fill(w, 'value GUILD_ID', '555');
    await press(w, 'More settings');
    for (const count of [2, 3, 4]) {
      if (count === 4) {
        await focus(w, ownIds(w, 'value')[0]);
        await press(w, 'Take it off');
      }
      manager.failNext('POST /api/bots/add', 'no answer');
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length === count);
      await says(w, "Can't confirm whether the changed form of poll-bot was saved");
      await w.press('Cancel');
      await w.see('- Leave this form now? -');
      await w.press('Keep editing');
    }
    expect(sent(manager)[2]).toEqual(sent(manager)[1]);
    expect([sent(manager)[1].vars, sent(manager)[1].keep]).toEqual([{ GUILD_ID: '555' }, expect.arrayContaining(['MY_OWN'])]);
    expect([...Object.keys(sent(manager)[3].vars), ...sent(manager)[3].keep!]).not.toContain('MY_OWN');
  });

  it('C left while it was out tells of a part that was saved in the words of the manager', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Change what I typed');
    await fill(w, 'value GUILD_ID', '555');
    await says(w, 'Adding it again saves this form in place of the one before, and builds and starts the bot.');
    manager.keepsPart = 'disk full';
    const answer = holdAdd(manager);
    await press(w, 'Add the bot');
    await w.press('Cancel');
    await w.press('Leave');
    await answer();
    await says(w, 'poll-bot: Only a part of what you changed was saved (disk full). Send the form again.');
    expect(flat(w)).not.toContain('was not saved');
    const PART = 'Only a part of what you changed was saved (disk full). Send the form again.';
    expect(w.program.session.one!.askQuit()).toBe(true);
    void w.program.session.refresh();
    await says(w, `What you typed for poll-bot is lost when you leave. The manager answered: ${PART}`);
    await w.press('Stay here');
    await w.press('Add a bot');
    await says(w, PART);
    await w.press('Cancel');
    await says(w, `The manager answered: ${PART} If you leave, what you typed is lost.`);
    await w.press('Keep editing');
    await fill(w, 'value GUILD_ID', '666');
    await says(w, `What the manager answered before your last change: ${PART}`);
    manager.keepsPart = null;
    await press(w, 'Add the bot');
    await says(w, DONE);
  });

  it('C does not send an unreadable settings file that is off as an empty one', async () => {
    const manager = failing({ envs: { configFiles: [FILE] } });
    const w = await filledForm(manager);
    await focus(w, 'files');
    await w.key('enter');
    await w.program.until('Settings files of the new bot');
    await oldKey(w, ' ');
    await oldKey(w, '\x1b');
    await press(w, 'Add the bot');
    await says(w, FAILED);
    Object.assign(manager.bots[0].files[0], { body: '', bodyUndecryptable: true });
    await w.press('Change what I typed');
    await says(w, "The saved text of the settings file /app/config/welcome.json can't be read any more. Enter it again, or remove the file.");
    await send(w, '\x1b[15~');
    expect(sent(manager)).toHaveLength(1);
    await focus(w, 'files');
    await w.key('enter');
    await oldSays(w, "The saved text of this file can't be read any more, and this form can't keep it.");
  });

  it('the end of the add offers neither T nor C once a removal of the bot was begun', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    manager.bots[0].list.lane = { op: 'delete', interrupted: true };
    void w.program.session.refresh();
    await w.gone('Try again');
    expect(w.text()).not.toContain('Change what I typed');
    await w.press('Close');
    await says(w, 'removing it did not finish, and nothing else can be done with it before that.');
    expect(w.text()).not.toContain('Change what I typed');
  });

  it('T does not name C for a bot whose removal was begun', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Close');
    await says(w, 'Needs doing: its adding did not end well.');
    Object.assign(manager.bots[0].list, { lane: { op: 'delete', interrupted: true }, adding: { vars: [], files: [], mixed: true } });
    void w.program.session.refresh();
    await says(w, 'removing it did not finish');
    await send(w, 't');
    await says(w, 'Nothing has failed that can be tried again here.');
    expect(w.text()).not.toContain('Change what I typed');
  });

  it('the need names a removal that was cut off and another work that was cut, and offers nothing that can not be done', () => {
    const need = (list: Record<string, unknown>) => {
      const bot = { ...madeUp('a', 'A').list, id: 'a', status: 'stopped', statusCheckedAt: new Date().toISOString(), adding: { vars: [], files: [], mixed: false }, ...list } as unknown as Bot;
      const { text, buttons } = needsOf(bot, Date.now(), timesIn('UTC')).find((n) => n.part === 'activity')!;
      return [text, buttons.map((b) => b.key).join('')];
    };
    const at = '2026-12-28T10:00:00.000Z';
    const lastWork = { id: '1', kind: 'add', by: 'person', outcome: 'bad', text: 'x', startedAt: at, endedAt: at, seen: true, steps: [], log: true };
    const REMOVAL = 'removing it did not finish, and nothing else can be done with it before that.';
    expect(need({ lane: { op: 'delete', interrupted: true } })).toEqual([REMOVAL, '']);
    expect(need({ lane: { op: 'delete', interrupted: true }, lastWork })[0]).toBe(REMOVAL);
    expect(need({ lastWork })).toEqual(['its adding did not end well.', 'tcl']);
    expect(need({ cutOp: { op: 'update', startedAt: at } })).toEqual(["the manager restarted during its last update, so it can't confirm how that ended. Its adding is not done.", 'tc']);
    expect(need({ cutOp: { op: 'add', startedAt: at } })[0]).toBe('its adding is not done: not all that its form holds is in use.');
    expect(need({})[0]).toBe('its adding is not done: not all that its form holds is in use.');
  });

  it('after a closed window C fills the form from the bot, and keeps a stored secret and a token that are not typed again by their names', async () => {
    const manager = failing({ envs: { configFiles: [FILE], moduleRepos: true, vars: [hint('DISCORD_TOKEN', { sensitive: true, required: true }), hint('API_KEY', { displayLabel: 'Api key', sensitive: true, required: true }), hint('GUILD_ID')] } });
    manager.sources = [...manager.web];
    const form: AddForm = {
      form: '6f0c9a52-6d0e-4d55-9a4e-0f7f6c1d2b3a', sourceId: 'poll', name: 'poll-bot', vars: { DISCORD_TOKEN: SECRET, API_KEY: 'k', GUILD_ID: '1', MY_OWN: 'mine' },
      files: [{ path: FILE.inContainerPath, body: 'typed text', enabled: true }], repositories: [{ name: 'Polls', url: 'https://example.com/polls', branch: 'main', githubToken: REPO_TOKEN }],
    };
    await manager.client.request('POST', '/api/bots/add', { body: form });
    await pollUntil(() => manager.bots[0].list.lastWork);
    Object.assign(manager.bots[0].vars.find((v) => v.key === 'API_KEY')!, { undecryptable: true });
    const w = await start(manager);
    await says(w, FAILED);
    await w.press('Change what I typed');
    await says(w, 'Paste the Api key first.');
    await says(w, 'Discord token: saved, hidden');
    await says(w, "The saved value can't be read any more. Enter it again, or it is taken off.");
    await says(w, 'Module collections 1: Polls');
    await w.press('Cancel');
    await w.gone('Change what was typed for');
    await w.press('Change what I typed');
    await says(w, 'Settings files 1: welcome.json');
    await fill(w, 'value API_KEY', 'new-key');
    await press(w, 'Add the bot');
    await says(w, DONE);
    expect(sent(manager).slice(1)).toEqual([{
      ...form, vars: { API_KEY: 'new-key' }, secrets: ['API_KEY'], keep: ['DISCORD_TOKEN', 'GUILD_ID', 'MY_OWN'], repositories: [{ name: 'Polls', url: 'https://example.com/polls', branch: 'main', keepToken: true }],
    }]);
    expect(manager.typed.get(`${manager.bots[0].id} DISCORD_TOKEN`)).toBe(SECRET);
    expect(manager.bots[0].list.firstRepos).toEqual([expect.objectContaining({ name: 'Polls', hasToken: true })]);
    for (const secret of [SECRET, REPO_TOKEN]) neverShown(w, secret);
  });

  it('C shows a stored setting of one\'s own that the manager calls a secret as saved and hidden, and keeps it by its name', async () => {
    const OWN = 'my-own-secret-that-nobody-may-see';
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'More settings');
    await press(w, 'Add one');
    await w.type('MY_TOKEN');
    await w.key('tab');
    await w.paste(OWN);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    await press(w, 'More settings');
    await focus(w, ownIds(w, 'value')[0]);
    await w.see('MY_TOKEN: saved, hidden');
    await press(w, 'Add the bot');
    await pollUntil(() => sent(manager).length === 2);
    await says(w, DONE);
    const { vars, ...first } = sent(manager)[0];
    expect({ ...sent(manager)[1], keep: [...sent(manager)[1].keep!].sort() }).toEqual({ ...first, vars: {}, keep: Object.keys(vars).sort() });
    expect(manager.typed.get(`${manager.bots[0].id} DISCORD_TOKEN`)).toBe(SECRET);
    expect(manager.typed.get(`${manager.bots[0].id} MY_TOKEN`)).toBe(OWN);
    neverShown(w, OWN);
  });

  it('C does not show a blank secret of one\'s own as saved, since the manager left it out', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'More settings');
    await press(w, 'Add one');
    await w.type('MY_TOKEN');
    await press(w, 'Add the bot');
    await says(w, FAILED);
    expect(sent(manager)[0].vars).toEqual({ ...VARS, MY_TOKEN: '' });
    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    await press(w, 'More settings');
    expect(w.text()).not.toContain('MY_TOKEN');
    expect(ownIds(w, 'value')).toEqual([]);
  });

  it('C of a bot whose add is done by now shows the answer of the manager, keeps what was typed and leads to the bot', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Change what I typed');
    await fill(w, 'value GUILD_ID', '555');
    manager.bots[0].list.adding = null;
    await press(w, 'Add the bot');
    await says(w, 'poll-bot was added already. Change it in its settings.');
    await w.see('[555 ');
    await w.press('Go to that bot');
    await w.press('Go there');
    await says(w, FAILED);
  });

  it('C says so when the bot is removed meanwhile, and gives way to a form that is still on its way', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Change what I typed');
    await says(w, 'Discord token: saved, hidden');
    const [bot] = manager.bots.splice(0);
    void w.program.session.refresh();
    await says(w, 'poll-bot was removed meanwhile, so nothing of it can be changed.');
    await w.press('Cancel');
    manager.bots.push(bot);
    void w.program.session.refresh();
    await says(w, FAILED);
    await openForm(w);
    await address(w);
    await values(w);
    manager.failNext('POST /api/bots/add', 'hangs');
    await press(w, 'Add the bot');
    await w.press('Cancel');
    await w.press('Leave');
    await w.press('Change what I typed');
    await w.see('The form for poll-bot 2 is not finished. Add a bot (A) has it.');
  });

  it('with settings of two forms offers only C, also in the needs', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    (manager.bots[0].list.adding as { mixed: boolean }).mixed = true;
    void w.program.session.refresh();
    await w.gone('Try again');
    expect(w.buttons().map((b) => b.label)).toContain('Change what I typed');
    await w.press('Close');
    await says(w, "its adding did not end well, and can't confirm that all of the changed form was saved.");
    noKeyTwice(w);
    await send(w, 't');
    await says(w, "Can't confirm that all of the changed form of poll-bot was saved.");
    expect(posts(manager, `/api/bots/${manager.bots[0].id}/add/again`)).toEqual([]);
    await w.press('Change what I typed');
    await says(w, 'Change what was typed for poll-bot');
  });

  it('stands in the needs after its end was closed, and goes with the add', async () => {
    const manager = failing();
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await says(w, FAILED);
    await w.press('Close');
    await says(w, 'Needs doing: its adding did not end well.');
    await w.press('Try again');
    await says(w, DONE);
    await w.press('Done');
    await w.gone('its adding');
    expect(w.text()).not.toContain('Change what I typed');
  });
});

describe('m10-17 the window closed after F5', () => {
  it('leaves nothing of a form that was not sent, was refused or got no answer and was not stored', async () => {
    for (const fate of ['not sent', 'refused', 'lost']) {
      const manager = world([madeUp('community', 'Community Bot')]);
      const w = await filledForm(manager);
      if (fate !== 'not sent') {
        manager.failNext('POST /api/bots/add', fate === 'lost' ? 'no answer' : { error: 'docker does not answer.' });
        await press(w, 'Add the bot');
        await says(w, fate === 'lost' ? 'It is not in the list of your bots now.' : 'docker does not answer.');
      }
      await w.program.quit();
      const next = await start(manager);
      expect(flat(next)).not.toMatch(/poll-bot|has what you typed|not sent|Can't confirm/);
      expect(next.program.session.one!.askQuit()).toBe(false);
      await openForm(next);
      await says(next, 'Type the address of its code first.');
      expect(flat(next)).toContain('The manager goes on with it when you close this window.');
      expect(next.text()).not.toContain('100000000000000009');
      expect(sent(manager)).toHaveLength(fate === 'not sent' ? 0 : 1);
      await endPrograms();
    }
  });

  it.each(WAYS)('shows at the next start the bot being added, and then how it ended, by %s at %s', async (how, size) => {
    const manager = held(world());
    const w = await filledForm(manager, size, how);
    await press(w, 'Add the bot');
    await says(w, 'Adding poll-bot');
    await w.program.quit();
    const next = await start(manager, size, how);
    await says(next, 'Adding poll-bot');
    expect(next.text()).toContain('being added now');
    await w.program.quit();
    await next.program.quit();
    const { id } = manager.bots[0];
    while (manager.bots[0].list.chain) manager.advance(id);
    manager.online(id);
    const last = await start(manager, size, how);
    await says(last, DONE);
    await last.press('Done');
    await last.gone(DONE);
    expect(manager.bots).toHaveLength(1);
  });
});

describe('m10-17 a form that is higher than its window', () => {
  const tall = (o: { rows?: number } = {}) => {
    const st = { values: Array.from({ length: 20 }, (_, i) => `v${i}`), pressed: '' };
    const h = new Headless((ui) => ui.scroll('fields', 0, 2, 40, 10, o.rows ?? 60, (y) => st.values.forEach((value, i) => {
      ui.canvas.text(0, y + i * 3, `Label ${i}`);
      field(ui, `f${i}`, 0, y + i * 3 + 1, 40, { value, hint: `Hint ${i}`, onChange: (v) => { st.values[i] = v; } });
    })), 80, 24);
    return { h, st };
  };

  it('follows the focus with counts above and below, and types into what it shows', () => {
    const { h, st } = tall();
    expect(h.lines()[11]).toBe('v 52 more rows below');
    for (let i = 0; i < 20; i++) {
      expect(h.text(), String(i)).toContain(`Label ${i} `.trimEnd());
      expect(h.text()).toContain(`[v${i} `);
      h.key('x', 'tab');
    }
    expect(st.values).toEqual(Array.from({ length: 20 }, (_, i) => `v${i}x`));
    h.key('shift-tab');
    expect(h.lines()[2]).toBe('^ 52 more rows above');
    expect(h.problems()).toEqual([]);
  });

  it('moves with the wheel, takes a click on what it shows, and comes back to the focus with a key', () => {
    const { h } = tall();
    h.wheel('down', 5, 5).wheel('down', 5, 5).wheel('down', 5, 5);
    expect(h.lines()[2]).toBe('^ 9 more rows above');
    expect(h.text()).not.toContain('[v0');
    h.key('x');
    expect(h.text()).toContain('[v0x');
    h.wheel('down', 5, 5);
    const y = h.lines().findIndex((l) => l.startsWith('[v2 '));
    h.click(3, y);
    expect(h.ui.focused).toBe('f2');
  });

  it('hands a click to the right row of a control that is only partly in view', () => {
    const picked: number[] = [];
    const h = new Headless((ui) => ui.scroll('fields', 0, 2, 40, 10, 30, (y) => {
      ui.control('rows', { x: 0, y: y + 4, w: 40, h: 12, onClick: (_dx, dy) => { picked.push(dy); } });
      for (let i = 0; i < 12; i++) ui.canvas.text(0, y + 4 + i, `row ${i}`);
    }), 80, 24);
    h.wheel('down', 5, 5).wheel('down', 5, 5);
    const at = h.lines().findIndex((l) => l === 'row 5');
    expect(h.text()).not.toContain('row 0');
    h.click(3, at);
    expect(picked).toEqual([5]);
  });

  it('is drawn whole where it fits', () => {
    const { h } = tall({ rows: 10 });
    expect(h.text()).not.toContain('more rows');
  });

  it('keeps its first buttons in their places when the answers of the manager bring fields, sentences and buttons', async () => {
    const FIRST = /^(form save|Look again)$/;
    const ROWS = /^(form (save|cancel|help)|Look again|Use a saved one|Make a new one|Go to that bot)$/;
    for (const size of SIZES) {
      const secret = hint('SESSION', { displayLabel: 'Session', sensitive: true, generate: true } as Partial<EnvHint>);
      const manager = codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true }), hint('GUILD_ID'), secret] } }, [madeUp('other', 'Other Bot')]);
      const go = holdChecks(manager, /^\/api\/sources\/[^/]+\/envs/);
      const w = await start(manager, size);
      await openForm(w);
      const before = places(w, FIRST);
      expect(Object.keys(before)).toHaveLength(2);
      await enter(w, POLL);
      await w.key('enter');
      await w.see('Reading what this bot needs.');
      expect(places(w, FIRST)).toEqual(before);
      go();
      await w.see('The branch "');
      await w.see('Make a new one');
      expect(places(w, FIRST), String(size)).toEqual(before);
      const { request } = manager.client;
      manager.client.request = (async (method: string, to: string, o?: object) => (to === '/api/bots/add'
        ? { status: 409, ok: false, body: { success: false, error: 'Other Bot is being worked on (adding). Nothing was changed.', id: 'other' } } : request(method as never, to, o as never))) as typeof manager.client.request;
      await press(w, 'Add the bot');
      await w.see('Go to that bot');
      expect(new Set(Object.values(places(w, ROWS)).map((p) => p.row)).size).toBe(3);
      expect(places(w, FIRST), String(size)).toEqual(before);
      expect(w.ui.problems).toEqual([]);
      await endPrograms();
    }
  });

  it('makes no new secret for a click where Cancel stood before the address was read', async () => {
    for (const size of SIZES) {
      const manager = codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true }), hint('SESSION', { sensitive: true, generate: true } as Partial<EnvHint>)] } });
      const go = holdChecks(manager, /^\/api\/sources\/[^/]+\/envs/);
      const w = await start(manager, size);
      await openForm(w);
      await enter(w, POLL);
      await w.key('enter');
      await w.see('Reading what this bot needs.');
      const { from, row } = places(w, /^form cancel$/)['form cancel'];
      const pass = stopClock(w);
      go();
      await w.see('Make a new one');
      expect(ownerAt(w, from, row), String(size)).toBe('Make a new one');
      const { add } = w.program.session.one as unknown as { add: { form: { values: Map<string, { field: { text(): string } }> } } };
      const made = () => add.form.values.get('SESSION')!.field.text();
      const first = made();
      await clickMoved(w, pass, from, row, made);
      expect(made()).toMatch(/^[\da-f]{64}$/);
      expect(made()).not.toBe(first);
      await endPrograms();
    }
  });

  it('takes no click on what an answer brought where Add one stood in the fields', async () => {
    for (const size of SIZES) {
      const manager = codeWorld({ envs: { vars: [hint('DISCORD_TOKEN', { sensitive: true }), hint('GUILD_ID'), hint('CLIENT_ID'), hint('FOUR'), hint('FIVE')] } });
      const go = holdChecks(manager, /^\/api\/sources\/[^/]+\/envs/);
      const w = await start(manager, size);
      await openForm(w);
      await focus(w, 'more');
      await w.key('enter');
      await focus(w, 'address');
      await enter(w, POLL);
      await w.key('enter');
      await w.see('Reading what this bot needs.');
      while (!controlOf(w, 'add own')!.h) await w.wheel('below', 'down');
      const { from, row } = places(w, /^add own$/)['add own'];
      const pass = stopClock(w);
      go();
      await w.program.until(() => /^value /.test(ownerAt(w, from + 1, row) ?? ''));
      await w.settle();
      const owner = ownerAt(w, from + 1, row);
      await clickMoved(w, pass, from + 1, row, () => w.text().includes('Name of a setting of your own'));
      expect([w.ui.focused, w.text().includes('Name of a setting of your own')]).toEqual([owner, false]);
      await endPrograms();
    }
  });

  it('does not take a known address that came under the pointer', async () => {
    const manager = world();
    const [a, b] = ['music', 'score'].map((id) => madeUpSource(id, `https://example.com/x/${id}-bot`));
    manager.sources = [b];
    const w = await start(manager);
    await openForm(w);
    await w.see('score-bot');
    const rowOf = (text: string) => w.program.terminal.lines().findIndex((l) => l.includes(text));
    const row = rowOf('score-bot');
    const at = w.program.terminal.lines()[row].indexOf('score-bot');
    const pass = stopClock(w);
    manager.sources = [a, b];
    await (w.program.session.one as unknown as { add: { readKnown(): Promise<unknown> } }).add.readKnown();
    await w.program.until(() => rowOf('music-bot') === row);
    await w.settle();
    const read = () => manager.requests.filter((r) => r.path.endsWith('/envs')).map((r) => r.path);
    await clickMoved(w, pass, at, row, read);
    await pollUntil(() => read().length > 0);
    expect(read()).toEqual(['/api/sources/music/envs']);
  });

  it('moves the focus to the first field of a bot that was read, also when a key comes before the draw', async () => {
    const manager = codeWorld({});
    manager.failNext('POST /api/bots/add', { error: 'npm failed', atStep: 'build' });
    const w = await filledForm(manager);
    await press(w, 'Add the bot');
    await w.see('Change what I typed');
    const { add, handle } = w.program.session.one as unknown as { add: { wanted: string | null; hooks: { changed(): void } }; handle(event: object): void };
    const { changed } = add.hooks;
    const focused: Array<string | undefined> = [];
    add.hooks.changed = () => {
      changed();
      if (focused.length || add.wanted !== 'value DISCORD_TOKEN') return;
      focused.push(w.ui.focused);
      handle.call(w.program.session.one, { type: 'key', name: 'f24' });
      focused.push(w.ui.focused);
    };
    await w.press('Change what I typed');
    await pollUntil(() => focused.length > 0);
    await w.settle();
    expect(focused[0]).not.toBe('value DISCORD_TOKEN');
    expect([focused[1], w.ui.focused]).toEqual(['value DISCORD_TOKEN', 'value DISCORD_TOKEN']);
  });

  it('holds more settings than 80 by 24 has rows, and each can be reached', async () => {
    const many = Array.from({ length: 15 }, (_, i) => hint(`KEY_${i}`, { displayLabel: `Key ${i}`, description: `What key ${i} is for, in more words than one row of this window can hold, so that it takes a second one.` }));
    for (const how of ['clicks', 'keys'] as How[]) {
      const manager = codeWorld({ envs: { vars: many } });
      const w = await start(manager, SMALL, how);
      await openForm(w);
      await address(w);
      for (const i of [14, 0, 7]) await fill(w, `value KEY_${i}`, `typed ${i}`);
      expect(w.ui.problems).toEqual([]);
      await press(w, 'Add the bot');
      await pollUntil(() => sent(manager).length);
      expect(sent(manager)[0].vars).toMatchObject({ KEY_14: 'typed 14', KEY_0: 'typed 0', KEY_7: 'typed 7' });
      await endPrograms();
    }
  });
});
