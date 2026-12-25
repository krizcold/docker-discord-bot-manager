import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { pollUntil } from './wait';
import { botList, configHeld, configSaved, created, envSaved, fake, Fake, gitSource, NAME_PATH, nameOk, noAnswer, ok, refused, repoEnvs, sourceList } from './m2-fake';
import { botRow } from './m3-fake';

const App = createApp(ink);
// Each row types key by key with a 30 ms pause.
vi.setConfig({ testTimeout: 30_000 });
const DOWN = '\u001B[B';
const UP = '\u001B[A';
const ENTER = '\r';
const TAB = '\t';
const CTRL_D = '\u0004';
const TOKEN = 'ghp_Sekret0123456789abcdef';
const PUT = '/api/bots/b9/first-repos';

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const flat = (frame: string) => frame.split('\n').map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join(' ').replace(/\s+/g, ' ');
const keyBar = (frame: string) => frame.split('\n').slice(-3, -1).map((l) => l.replace(/^\| /, '').replace(/\s*\|$/, '').trim()).join('  ');

async function start(f: Fake) {
  const session = new Session(f.client, () => 0);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0 }));
  const stdout = view.stdout as unknown as { rows: number };
  stdout.rows = 40;
  Object.defineProperty(view.stdout, 'columns', { value: 110, configurable: true });
  view.stdout.emit('resize');
  await tick();
  const frame = () => view.lastFrame() ?? '';
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    await pollUntil(() => flat(frame()).includes(text), 20);
    expect(flat(frame())).toContain(text);
  };
  return { ...view, session, frame, frames: view.frames as string[], press, until };
}

const installFake = (over: Record<string, unknown> = { moduleRepos: true }) => fake()
  .on('GET', '/api/bots', botList([]))
  .on('GET', '/api/sources', sourceList([gitSource()]))
  .on('GET', '/api/sources/s1/envs', repoEnvs(over))
  .on('GET', NAME_PATH('coolbot'), nameOk('coolbot'))
  .on('POST', '/api/bots', created())
  .on('PUT', '/api/bots/b9/env', envSaved())
  .on('PUT', '/api/bots/b9/config', configSaved())
  .on('GET', '/api/bots/b9/config', configHeld([{ path: '/app/config.json' }]))
  .on('PUT', PUT, ok({ success: true }));

async function openForm(f: Fake) {
  const v = await start(f);
  await v.press('i');
  await v.until('coolbot');
  await v.press(ENTER);
  await v.until('Install from Source: coolbot');
  await v.until('Compose name: coolbot');
  return v;
}

// From the name field: two rows of key and value, the config file's four parts, Add config file, Add a module repository.
const TO_ADD_REPO = Array(10).fill(TAB) as string[];
const sentPaths = (f: Fake) => f.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);

describe('test 26: the install form asks for the module repositories', () => {
  it('two entries, one with a token, go to the manager as the fourth step; the token is never shown', async () => {
    const f = installFake();
    const v = await openForm(f);
    await v.press(TAB, TAB, 'abc', ...TO_ADD_REPO.slice(2));
    await v.until("The bot's devs can install modules only from these repositories and the official one. You can change the list later: open the bot, K, Module repositories.");
    await v.press(ENTER, 'Community', TAB, 'https://github.com/acme/modules', TAB, TAB, TAB);
    await v.press(ENTER, 'Private', TAB, 'https://github.com/acme/private', TAB, '-dev', TAB, TOKEN);
    await v.until('*'.repeat(TOKEN.length));
    expect(keyBar(v.frame())).toContain('Ctrl+D Remove repository');
    await v.press(TAB, TAB, ENTER);
    await v.until('Bot instance coolbot (b9) created.');
    expect(sentPaths(f)).toEqual(['POST /api/bots', 'PUT /api/bots/b9/env', 'PUT /api/bots/b9/config', `PUT ${PUT}`]);
    expect(f.calls.find((c) => c.path === PUT)!.body).toEqual({
      repositories: [
        { name: 'Community', url: 'https://github.com/acme/modules', branch: 'main' },
        { name: 'Private', url: 'https://github.com/acme/private', branch: 'main-dev', githubToken: TOKEN },
      ],
    });
    for (const c of f.calls.filter((x) => x.path !== PUT)) expect(JSON.stringify(c)).not.toContain(TOKEN);
    for (const x of v.frames) expect(x).not.toContain(TOKEN);
    v.unmount();
  });

  it('no entry: the step sends nothing', async () => {
    const f = installFake();
    const v = await openForm(f);
    await v.press(...TO_ADD_REPO);
    await v.until('Add a module repository');
    await v.press(TAB, ENTER);
    await v.until('Bot instance coolbot (b9) created.');
    expect(sentPaths(f)).not.toContain(`PUT ${PUT}`);
    v.unmount();
  });

  it.each([
    ['no name', ['', 'https://github.com/acme/modules'], 'A module repository needs a name and an address. Nothing was created.'],
    ['no address', ['Community', ''], 'A module repository needs a name and an address. Nothing was created.'],
    ['/tree/', ['Community', 'https://github.com/acme/modules/tree/dev'], 'Nothing was created.'],
    ['/blob/', ['Community', 'https://github.com/acme/modules/blob/main/a.md'], 'Nothing was created.'],
  ])('%s stops the install before anything is created', async (_what, [name, url], text) => {
    const f = installFake();
    const v = await openForm(f);
    await v.press(...TO_ADD_REPO, ENTER, ...(name ? [name] : []), TAB, ...(url ? [url] : []), TAB, TAB, TAB, TAB, ENTER);
    await v.until(text);
    if (url.includes('/')) await v.until(name ? 'the branch has its own field' : 'a name');
    expect(sentPaths(f)).toEqual([]);
    v.unmount();
  });

  it('Ctrl+D takes an entry out', async () => {
    const f = installFake();
    const v = await openForm(f);
    await v.press(...TO_ADD_REPO, ENTER, 'Community');
    await v.until('[Community');
    await v.press(CTRL_D);
    expect(flat(v.frame())).not.toContain('Community');
    await v.press(TAB, TAB, ENTER);
    await v.until('Bot instance coolbot (b9) created.');
    expect(sentPaths(f)).not.toContain(`PUT ${PUT}`);
    v.unmount();
  });

  it('a step the manager did not answer says so, and a retry creates no second bot', async () => {
    const f = installFake().on('PUT', PUT, noAnswer());
    const v = await openForm(f);
    await v.press(...TO_ADD_REPO, ENTER, 'Community', TAB, 'https://github.com/acme/modules', TAB, TAB, TAB, TAB, ENTER);
    await v.until("but can't confirm its module repositories were saved: the manager did not answer");
    f.on('PUT', PUT, ok({ success: true }));
    await v.press(ENTER);
    await v.until('Bot instance coolbot (b9) created.');
    expect(sentPaths(f).filter((p) => p === 'POST /api/bots')).toHaveLength(1);
    expect(sentPaths(f).filter((p) => p === `PUT ${PUT}`)).toHaveLength(2);
    v.unmount();
  });

  it('an entry taken out before the retry is taken off the bot too', async () => {
    const f = installFake().on('PUT', PUT, noAnswer());
    const v = await openForm(f);
    await v.press(...TO_ADD_REPO, ENTER, 'Community', TAB, 'https://github.com/acme/modules', TAB, TAB, TAB, TAB, ENTER);
    await v.until("but can't confirm its module repositories were saved: the manager did not answer");
    f.on('PUT', PUT, ok({ success: true }));
    await v.press(UP, UP, CTRL_D);
    expect(flat(v.frame())).not.toContain('Community');
    await v.press(TAB, TAB, ENTER);
    await v.until('Bot instance coolbot (b9) created.');
    expect(f.calls.filter((c) => c.path === PUT).map((c) => c.body)).toEqual([
      { repositories: [{ name: 'Community', url: 'https://github.com/acme/modules', branch: 'main' }] },
      { repositories: [] },
    ]);
    v.unmount();
  });

  it('a retry with no file left empties the config files once, and not again after that save', async () => {
    const f = installFake().on('PUT', PUT, noAnswer());
    const v = await openForm(f);
    const configs = () => f.calls.filter((c) => c.method === 'PUT' && c.path === '/api/bots/b9/config').map((c) => c.body as { files: unknown[] });
    await v.press(...TO_ADD_REPO, ENTER, 'Community', TAB, 'https://github.com/acme/modules', TAB, TAB, TAB, TAB, ENTER);
    await v.until("but can't confirm its module repositories were saved");
    await v.press(...Array(7).fill(UP), CTRL_D, ...Array(12).fill(TAB), ENTER);
    await pollUntil(() => f.calls.filter((c) => c.path === PUT).length === 2, 20);
    await v.until("but can't confirm its module repositories were saved");
    f.on('PUT', PUT, ok({ success: true }));
    await v.press(ENTER);
    await v.until('Bot instance coolbot (b9) created.');
    expect(configs().map((c) => c.files.length)).toEqual([1, 0]);
    v.unmount();
  });
});

describe('test 27: an app without the mark', () => {
  it('shows no section and sends no step', async () => {
    const f = installFake({});
    const v = await openForm(f);
    await v.press(...TO_ADD_REPO);
    expect(flat(v.frame())).toContain('Add config file');
    expect(flat(v.frame())).not.toContain('odule repositor');
    await v.press(ENTER);
    await v.until('Bot instance coolbot (b9) created.');
    expect(sentPaths(f)).not.toContain(`PUT ${PUT}`);
    v.unmount();
  });
});

const REPOS = '/api/bots/b1/settings/repos';
const stored = { id: 'r1', name: 'Community', url: 'https://github.com/acme/modules', branch: 'main', enabled: true, githubToken: null, lastRefreshed: null };
const entry = (over: Record<string, unknown> = {}) => ({ id: 'e1', name: 'Private', url: 'https://github.com/acme/private', branch: 'dev', hasToken: true, refused: 'c1@x', error: 'Authentication failed: check your GitHub token', ...over });

function manager(firstRepos: unknown[], bot: Record<string, unknown> = {}) {
  const state = { firstRepos };
  const f = fake()
    .on('GET', '/api/bots', () => botList([botRow({ status: 'running', botSettings: true, firstRepos: state.firstRepos, ...bot })]))
    .on('GET', REPOS, ok({ success: true, answer: { success: true, repositories: [stored] } }));
  return { f, state };
}

async function openBot(f: Fake) {
  const v = await start(f);
  await v.press(ENTER);
  await v.until('Name mybot');
  return v;
}

async function openRepos(f: Fake) {
  const v = await openBot(f);
  await v.press('k');
  await v.until('Bot settings of mybot');
  await v.press(ENTER);
  await v.until('Community');
  return v;
}

describe('test 27: the screens show what waits', () => {
  it("the bot's screen names the reason, on a stopped bot too, and says nothing once the list is empty", async () => {
    const one = await openBot(manager([entry()], { status: 'stopped' }).f);
    await one.until('1 module repository from the install is not in the bot yet: Authentication failed: check your GitHub token.');
    one.unmount();
    const two = await openBot(manager([entry(), entry({ id: 'e2', name: 'Extra', refused: undefined, error: undefined })]).f);
    await two.until('2 module repositories from the install are not in the bot yet: Private: Authentication failed: check your GitHub token.');
    await two.until('Extra: The manager adds it once the bot runs.');
    two.unmount();
    const none = await openBot(manager([]).f);
    expect(flat(none.frame())).not.toContain('from the install');
    none.unmount();
  });

  it('the Module repositories screen lists it after the stored ones; F asks for another try', async () => {
    const m = manager([entry()]);
    m.f.on('POST', '/api/bots/b1/first-repos/e1/retry', () => { m.state.firstRepos = []; return ok({ success: true }); });
    const v = await openRepos(m.f);
    expect(v.frame()).toMatch(/Private\s+dev\s+not in the bot yet/);
    await v.press(DOWN);
    await v.until('Authentication failed: check your GitHub token.');
    expect(keyBar(v.frame())).toContain('F Try again  X Drop');
    expect(keyBar(v.frame())).not.toContain('E Edit');
    await v.press('e', ' ', 't');
    expect(m.f.calls.every((c) => c.method === 'GET')).toBe(true);
    await v.press('f');
    await v.until('Asked the manager to try the repository Private again');
    await pollUntil(() => !/not in the bot yet/.test(v.frame()), 20);
    expect(v.frame()).not.toContain('not in the bot yet');
    v.unmount();
  });

  it('X drops one after Y, and says when an earlier try may still add it', async () => {
    const m = manager([entry()]);
    m.f.on('DELETE', '/api/bots/b1/first-repos/e1', () => { m.state.firstRepos = []; return ok({ success: true, maybeSent: true }); });
    const v = await openRepos(m.f);
    await v.press(DOWN, 'x');
    await v.until('Drop the repository Private');
    expect(m.f.paths()).not.toContain('DELETE /api/bots/b1/first-repos/e1');
    await v.press('n');
    await v.until('Cancelled: nothing was changed.');
    await v.press('x', 'y');
    await v.until("can't confirm whether an earlier try still adds it");
    expect(m.f.paths()).toContain('DELETE /api/bots/b1/first-repos/e1');
    v.unmount();
  });

  it('a refused drop gives the reason, and the stored rows keep their keys', async () => {
    const m = manager([entry()]);
    m.f.on('DELETE', '/api/bots/b1/first-repos/e1', refused(404, { success: false, error: 'This module repository no longer waits' }));
    const v = await openRepos(m.f);
    expect(keyBar(v.frame())).toContain('E Edit');
    await v.press(DOWN, 'x', 'y');
    await v.until('Could not drop the repository Private: This module repository no longer waits.');
    await v.press(UP);
    expect(keyBar(v.frame())).toContain('F Fetch modules  X Remove');
    v.unmount();
  });

  it("a bot whose list can't be read still shows what waits", async () => {
    const m = manager([entry()]);
    m.f.on('GET', REPOS, refused(502, { success: false, cantConfirm: true, error: 'The module repositories could not be read: the bot gave no answer.' }));
    const v = await openBot(m.f);
    await v.press('k');
    await v.until('Bot settings of mybot');
    await v.press(ENTER);
    await v.until('could not be read');
    expect(v.frame()).toMatch(/> Private\s+dev\s+not in the bot yet/);
    v.unmount();
  });
});
