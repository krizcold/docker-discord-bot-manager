import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { fake, Fake, noAnswer, ok, refused, Reply } from './m2-fake';
import { botRow } from './m3-fake';

const App = createApp(ink);
vi.setConfig({ testTimeout: 30_000 });
const ESC = '\u001B';
const ENTER = '\r';
const DOWN = '\u001B[B';
const TAB = '\t';
const WAIT_MS = 10_000;
const BASE = '/api/bots/b1/settings';
const SECRET = 'sekret-9f2c7e41';
const STORED = 'stored-value-5d1a';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const flat = (frame: string) => frame.split('\n').map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join(' ').replace(/\s+/g, ' ');
const keyBar = (frame: string) => frame.split('\n').slice(-3, -1).map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join('  ');

const listOf = (bots: unknown[]) => ok({ success: true, bots, deploymentMode: 'docker', portBind: { bind: '127.0.0.1', loopback: true } });

// routes/botSettings.ts: a done answer is { success, answer: <the bot route's body> }.
const done = (answer: unknown) => ok({ success: true, answer });
const repo = (over: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'Community', url: 'https://github.com/acme/modules', branch: 'main', enabled: true, githubToken: null, lastRefreshed: null, ...over,
});
const reposAnswer = (repos: unknown[]) => done({ success: true, repositories: repos });
// The bot's credentials listing (appstore.ts credentialsListing): keys are set or not set, never a value.
const credsAnswer = (extra: Record<string, unknown> = {}) => done({
  success: true,
  modules: [{
    module: 'giveaway', displayName: 'Giveaway', installed: true, manifest: 'installed', file: { state: 'read' },
    keys: [
      { key: 'API_KEY', set: true, inManifest: true, required: true, description: 'The service key', value: STORED, ...extra },
      { key: 'REGION', set: false, inManifest: true },
    ],
    missingRequired: [],
  }],
});

function manager(bot: Record<string, unknown> = {}) {
  const state = { bots: [botRow({ status: 'running', botSettings: true, ...bot })] };
  const f = fake()
    .on('GET', '/api/bots', () => listOf(state.bots))
    .on('GET', `${BASE}/repos`, reposAnswer([repo()]))
    .on('GET', `${BASE}/credentials`, credsAnswer());
  return { f, state };
}

function later() {
  let answer: (r: Reply) => void = () => {};
  const p = new Promise<Reply>((resolve) => {
    answer = resolve;
  });
  return { reply: () => p, answer: (r: Reply) => answer(r) };
}

async function start(f: Fake) {
  const session = new Session(f.client, () => 0);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0 }));
  const stdout = view.stdout as unknown as { rows: number };
  stdout.rows = 30;
  Object.defineProperty(view.stdout, 'columns', { value: 110, configurable: true });
  view.stdout.emit('resize');
  await tick();
  const frame = () => view.lastFrame() ?? '';
  const frames = view.frames as string[];
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (test: () => boolean, what: string) => {
    const end = Date.now() + WAIT_MS;
    while (!test() && Date.now() < end) await tick(20);
    expect(test(), what).toBe(true);
  };
  const untilText = (text: string) => until(() => flat(frame()).includes(text), text);
  const count = (method: string, path: string) => f.calls.filter((c) => c.method === method && c.path === path).length;
  const bodies = (method: string, path: string) => f.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);
  await press(ENTER);
  await untilText('Name mybot');
  return { ...view, session, frame, frames, press, until, untilText, count, bodies };
}

async function openSection(f: Fake, row: 'repos' | 'creds') {
  const v = await start(f);
  await v.press('k');
  await v.untilText('Bot settings of mybot');
  if (row === 'creds') await v.press(DOWN);
  await v.press(ENTER);
  await v.untilText(row === 'repos' ? 'Community' : 'Giveaway (giveaway)');
  return v;
}

describe('m7 M3: K opens Bot settings', () => {
  it('row 24: K is in the key bar only for a running bot with no action in flight', async () => {
    const running = await start(manager().f);
    expect(keyBar(running.frame())).toContain('K Bot settings');
    running.unmount();

    const stopped = await start(manager({ status: 'stopped' }).f);
    expect(keyBar(stopped.frame())).not.toContain('K Bot settings');
    await stopped.press('k');
    await stopped.untilText('Start mybot to open its bot settings.');
    stopped.unmount();

    const busy = await start(manager({ activeOp: 'build' }).f);
    expect(keyBar(busy.frame())).not.toContain('K Bot settings');
    busy.unmount();
  });

  it('decision 2: a running bot whose app declares no console is not offered Bot settings', async () => {
    const { f } = manager({ botSettings: false });
    const v = await start(f);
    expect(keyBar(v.frame())).not.toContain('K Bot settings');
    await v.press('k');
    await v.untilText('mybot has no bot settings: its app declares no console the manager can run.');
    expect(flat(v.frame())).not.toContain('Bot settings of mybot');
    expect(f.calls.some((c) => c.path.startsWith(BASE))).toBe(false);
    v.unmount();
  });

  it('the menu names its sections and says where the env values are', async () => {
    const v = await start(manager().f);
    await v.press('k');
    await v.untilText('Bot settings of mybot');
    expect(flat(v.frame())).toContain('Module repositories');
    expect(flat(v.frame())).toContain('Module credentials');
    expect(flat(v.frame())).toContain('E Env');
    await v.press(ESC);
    await v.untilText('Name mybot');
    v.unmount();
  });
});

describe('m7 M3: module repositories', () => {
  it('lists each repository with its branch, on or off and whether a token is set', async () => {
    const { f } = manager();
    f.on('GET', `${BASE}/repos`, reposAnswer([repo(), repo({ id: 'r2', name: 'Private', enabled: false, githubToken: '***' })]));
    const v = await openSection(f, 'repos');
    await v.untilText('Private');
    expect(flat(v.frame())).toMatch(/Community main on no token/);
    expect(flat(v.frame())).toMatch(/Private main off token set/);
    v.unmount();
  });

  it('add sends the token on the body, shows it masked, and reads the list again', async () => {
    const { f } = manager();
    f.on('POST', `${BASE}/repos`, done({ success: true, repository: repo({ id: 'r9', name: 'New' }), modules: [{}, {}] }));
    const v = await openSection(f, 'repos');
    const reads = v.count('GET', `${BASE}/repos`);
    await v.press('a');
    await v.untilText('Add a module repository');
    await v.press('New', TAB, 'https://github.com/acme/new', TAB, TAB, SECRET);
    expect(v.frame()).not.toContain(SECRET);
    expect(flat(v.frame())).toContain('*'.repeat(SECRET.length));
    await v.press(ENTER);
    await v.untilText('The repository New was added; it holds 2 modules.');
    expect(v.bodies('POST', `${BASE}/repos`)).toEqual([{ name: 'New', url: 'https://github.com/acme/new', branch: 'main', githubToken: SECRET }]);
    await v.until(() => v.count('GET', `${BASE}/repos`) > reads, 'a read after the add');
    expect(v.frames.some((fr) => fr.includes(SECRET))).toBe(false);
    v.unmount();
  });

  it('edit sends only the fields that changed', async () => {
    const { f } = manager();
    f.on('PATCH', `${BASE}/repos/r1`, done({ success: true }));
    const v = await openSection(f, 'repos');
    await v.press('e');
    await v.untilText('Edit the repository Community');
    await v.press(TAB, ...Array<string>(4).fill('\u007f'), 'dev', ENTER);
    await v.untilText('The repository Community was saved.');
    expect(v.bodies('PATCH', `${BASE}/repos/r1`)).toEqual([{ branch: 'dev' }]);
    v.unmount();
  });

  it('remove asks Y, names each module installed from it that stays, then sends DELETE', async () => {
    const { f } = manager();
    f.on('GET', `${BASE}/installed`, done({
      success: true,
      modules: [
        { name: 'giveaway', installedFrom: 'r1', version: '1.0.0' },
        { name: 'polls', installedFrom: 'r1', version: '2.1.0' },
        { name: 'music', installedFrom: 'r2', version: '0.3.0' },
      ],
    }));
    f.on('DELETE', `${BASE}/repos/r1`, done({ success: true }));
    const v = await openSection(f, 'repos');
    await v.press('x');
    await v.untilText('Remove the repository Community');
    expect(v.count('GET', `${BASE}/installed`)).toBe(1);
    expect(flat(v.frame())).toContain('These modules were installed from it: giveaway, polls. They stay installed and keep working');
    expect(flat(v.frame())).not.toContain('music');
    expect(v.count('DELETE', `${BASE}/repos/r1`)).toBe(0);
    await v.press('y');
    await v.untilText('The repository Community was removed.');
    expect(v.count('DELETE', `${BASE}/repos/r1`)).toBe(1);
    v.unmount();
  });

  it('remove of a repository no installed module came from says none stays', async () => {
    const { f } = manager();
    f.on('GET', `${BASE}/installed`, done({ success: true, modules: [{ name: 'music', installedFrom: 'r2' }] }));
    const v = await openSection(f, 'repos');
    await v.press('x');
    await v.untilText('Remove the repository Community');
    expect(flat(v.frame())).toContain('No installed module came from it, so none stays behind without updates.');
    v.unmount();
  });

  it('remove when the installed modules can\'t be read says so and still lets the operator decide', async () => {
    const { f } = manager();
    f.on('GET', `${BASE}/installed`, refused(502, { success: false, cantConfirm: true, error: 'The installed modules could not be read: the bot gave no answer.' }));
    f.on('DELETE', `${BASE}/repos/r1`, done({ success: true }));
    const v = await openSection(f, 'repos');
    await v.press('x');
    await v.untilText('Remove the repository Community');
    expect(flat(v.frame())).toContain("Can't read which modules were installed from it: The installed modules could not be read: the bot gave no answer.");
    expect(flat(v.frame())).toContain('Any module installed from it stays installed');
    await v.press('y');
    await v.untilText('The repository Community was removed.');
    expect(v.count('DELETE', `${BASE}/repos/r1`)).toBe(1);
    v.unmount();
  });

  it('a bot that stopped meanwhile shows the route\'s start text', async () => {
    const { f } = manager();
    f.on('GET', `${BASE}/repos`, refused(409, { success: false, notRunning: true, error: 'Start mybot to change its bot settings.' }));
    const v = await start(f);
    await v.press('k', ENTER);
    await v.untilText('Start mybot to change its bot settings.');
    v.unmount();
  });
});

describe('m7 M3: module credentials', () => {
  it('row 24: the value form and the listing never show a typed or stored value', async () => {
    const { f } = manager();
    f.on('PATCH', `${BASE}/credentials/giveaway`, done({ success: true }));
    const v = await openSection(f, 'creds');
    await v.press(ENTER);
    await v.untilText('Keys of Giveaway (giveaway)');
    expect(flat(v.frame())).toMatch(/API_KEY set, required/);
    expect(flat(v.frame())).toMatch(/REGION not set/);
    await v.press(ENTER);
    await v.untilText('Set a key of giveaway');
    await v.press(SECRET);
    expect(flat(v.frame())).toContain('*'.repeat(SECRET.length));
    await v.press(ENTER);
    await v.untilText('The key API_KEY of giveaway was saved.');
    expect(v.bodies('PATCH', `${BASE}/credentials/giveaway`)).toEqual([{ credentials: { API_KEY: SECRET } }]);
    expect(v.frames.some((fr) => fr.includes(SECRET) || fr.includes(STORED))).toBe(false);
    v.unmount();
  });

  it('remove a key asks Y and sends null for that key only', async () => {
    const { f } = manager();
    f.on('PATCH', `${BASE}/credentials/giveaway`, done({ success: true }));
    const v = await openSection(f, 'creds');
    await v.press(ENTER);
    await v.untilText('Keys of Giveaway');
    await v.press('x');
    await v.untilText('Remove the key API_KEY of the module giveaway');
    await v.press('y');
    await v.untilText('The key API_KEY of giveaway was removed.');
    expect(v.bodies('PATCH', `${BASE}/credentials/giveaway`)).toEqual([{ credentials: { API_KEY: null } }]);
    v.unmount();
  });

  it('decision 4: a read that fails after a write shows the failure in place of the last read\'s keys', async () => {
    const { f } = manager();
    f.on('PATCH', `${BASE}/credentials/giveaway`, done({ success: true }));
    const v = await openSection(f, 'creds');
    await v.press(ENTER);
    await v.untilText('Keys of Giveaway');
    const reads = v.count('GET', `${BASE}/credentials`);
    f.on('GET', `${BASE}/credentials`, refused(409, { success: false, notRunning: true, error: 'Start mybot to change its bot settings.' }));
    await v.press('x', 'y');
    await v.untilText('The key API_KEY of giveaway was removed.');
    await v.until(() => v.count('GET', `${BASE}/credentials`) > reads, 'a read after the remove');
    await v.untilText('Start mybot to change its bot settings.');
    expect(flat(v.frame())).not.toMatch(/API_KEY set, required/);
    expect(keyBar(v.frame())).not.toContain('X Remove key');
    expect(keyBar(v.frame())).not.toContain('Enter Set value');
    await v.press('x');
    expect(v.bodies('PATCH', `${BASE}/credentials/giveaway`)).toHaveLength(1);

    const again = v.count('GET', `${BASE}/credentials`);
    f.on('GET', `${BASE}/credentials`, refused(502, { success: false, error: 'the bot did not answer' }));
    await v.press('r');
    await v.until(() => v.count('GET', `${BASE}/credentials`) > again, 'the R read');
    await v.untilText('the bot did not answer');
    expect(flat(v.frame())).not.toMatch(/API_KEY set, required/);
    v.unmount();
  });

  it('remove all asks Y and sends DELETE', async () => {
    const { f } = manager();
    f.on('DELETE', `${BASE}/credentials/giveaway`, done({ success: true }));
    const v = await openSection(f, 'creds');
    await v.press(ENTER);
    await v.untilText('Keys of Giveaway');
    await v.press('d');
    await v.untilText('Remove every key of the module giveaway');
    await v.press('n');
    await v.untilText('Cancelled: nothing was changed.');
    expect(v.count('DELETE', `${BASE}/credentials/giveaway`)).toBe(0);
    await v.press('d', 'y');
    await v.untilText('Every key of giveaway was removed.');
    expect(v.count('DELETE', `${BASE}/credentials/giveaway`)).toBe(1);
    v.unmount();
  });

  it('an unreadable keys file is named with its cause', async () => {
    const { f } = manager();
    f.on('GET', `${BASE}/credentials`, done({
      success: true,
      modules: [{ module: 'giveaway', displayName: null, installed: true, file: { state: 'unreadable', error: 'Unexpected token } in JSON' }, keys: [{ key: 'API_KEY', set: null, inManifest: true }], missingRequired: null }],
    }));
    const v = await start(f);
    await v.press('k', DOWN, ENTER);
    await v.untilText('keys file cannot be read');
    await v.press(ENTER);
    await v.untilText('cannot be read: Unexpected token } in JSON');
    v.unmount();
  });

  it('row 25: a save answered can\'t confirm says so and starts a read', async () => {
    const { f } = manager();
    f.on('PATCH', `${BASE}/credentials/giveaway`, refused(502, { success: false, cantConfirm: true, error: "Can't confirm whether the module credentials changed: the bot did not answer within 60 s." }));
    const v = await openSection(f, 'creds');
    await v.press(ENTER);
    await v.untilText('Keys of Giveaway');
    const reads = v.count('GET', `${BASE}/credentials`);
    await v.press(ENTER, 'abc', ENTER);
    await v.untilText("Can't confirm whether the key API_KEY of giveaway was saved; read again");
    await v.until(() => v.count('GET', `${BASE}/credentials`) > reads, 'a read after the unconfirmed save');
    v.unmount();
  });

  it('row 25: a save the manager did not answer is can\'t confirm too, and a refusal is not', async () => {
    const { f } = manager();
    const hold = later();
    f.on('PATCH', `${BASE}/credentials/giveaway`, () => hold.reply());
    const v = await openSection(f, 'creds');
    await v.press(ENTER);
    await v.untilText('Keys of Giveaway');
    await v.press(ENTER, 'abc', ENTER);
    await v.untilText('Saving the key API_KEY of giveaway.');
    hold.answer(noAnswer());
    await v.untilText("Can't confirm whether the key API_KEY of giveaway was saved; read again");
    f.on('PATCH', `${BASE}/credentials/giveaway`, refused(409, { success: false, outdated: true, error: "This bot's version has no module credentials yet; update the bot." }));
    await v.press(ENTER, 'abc', ENTER);
    await v.untilText("Could not save the key API_KEY of giveaway: This bot's version has no module credentials yet; update the bot.");
    v.unmount();
  });

  it('Esc during a save leaves; the outcome reaches the bot screen with the bot\'s name', async () => {
    const { f } = manager();
    const hold = later();
    f.on('PATCH', `${BASE}/credentials/giveaway`, () => hold.reply());
    const v = await openSection(f, 'creds');
    await v.press(ENTER);
    await v.untilText('Keys of Giveaway');
    await v.press(ENTER, 'abc', ENTER);
    await v.untilText('Saving the key API_KEY of giveaway.');
    await v.press(ESC, ESC, ESC);
    await v.untilText('Name mybot');
    hold.answer(done({ success: true }));
    await v.untilText('mybot: The key API_KEY of giveaway was saved.');
    v.unmount();
  });
});
