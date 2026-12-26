import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import type { Bot } from '../../src/cli/tui/api';
import { devSiteText } from '../../src/cli/tui/format';
import { bot, fakeClient, listBody, ok, refused, script } from './m1-fake';

const App = createApp(ink);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const URL = 'https://mybot.dev.dbot.example.com';
const BACK = `${URL}/auth/discord/callback`;
const served = (over: Record<string, unknown> = {}) => ({ place: 'served', next: URL, returnAddress: BACK, missing: [], ...over });
const text = (devSite: unknown, over: Record<string, unknown> = {}) => devSiteText(bot({ devSite, ...over }) as unknown as Bot);
const SECRET = 'the Discord client secret';

describe('the Dev site line of the bot screen', () => {
  it('is the address once a build wrote it', () => {
    expect(text(served({ url: URL }))).toBe(URL);
  });

  it('says when the bot does not run, and when a change waits for Apply', () => {
    expect(text(served({ url: URL }), { status: 'stopped' })).toBe(`${URL} (the bot is not running)`);
    expect(text(served({ url: URL }), { pendingApply: true })).toBe(`${URL} (a build or a saved value waits for Apply or Restart)`);
  });

  it('names what is missing and what to do', () => {
    expect(text(served({ missing: [SECRET] }))).toBe('off: the Discord client secret is not set. Stop the bot, enter it with E Env, then press B Build.');
    expect(text(served({ missing: [SECRET, 'the dev list (DEVS)'] }))).toBe('off: the Discord client secret and the dev list (DEVS) are not set. Stop the bot, enter them with E Env, then press B Build.');
  });

  it('does not call the site off while the running bot still has it', () => {
    expect(text(served({ url: URL, missing: [SECRET] }), { pendingApply: true })).toBe('off after the next Apply or Restart: the Discord client secret is not set. Until then the running bot keeps the values it started with.');
    expect(text(served({ url: URL, missing: [SECRET] }), { status: 'stopped', pendingApply: true })).toMatch(/^off: /);
  });

  it('does not call the site off after a build that took it away, until that build is applied', () => {
    const open = "can't confirm that it is off: a build or a saved value waits for Apply or Restart, and until then the bot may still have the site.";
    const todo = `${open} The Discord client secret is not set. Stop the bot, enter it with E Env, then press B Build.`;
    expect(text(served({ missing: [SECRET] }), { pendingApply: true })).toBe(todo);
    expect(text(served({ missing: [SECRET] }), { status: 'starting', pendingApply: true })).toBe(todo);
    expect(text(served({ url: URL, missing: [SECRET] }), { status: 'starting', pendingApply: true })).toBe(todo);
    expect(text(served(), { pendingApply: true })).toBe(`${open} Its address is written by a Build. Press B Build.`);
    for (const status of ['stopped', 'error']) {
      expect(text(served({ missing: [SECRET] }), { status, pendingApply: true })).toMatch(/^off: /);
      expect(text(served(), { status, pendingApply: true })).toMatch(/^off: /);
    }
  });

  it('asks for a build when everything is set and no build wrote the address, or wrote another one', () => {
    expect(text(served())).toBe('off: its address is written by a Build. Press B Build.');
    expect(text(served({ url: 'https://mybot.dev.old.example' }))).toBe(`its address changes to ${URL} at the next Build. Press B Build.`);
  });

  it('says why a server has no such site, and nothing for an app that declares none', () => {
    expect(text({ place: 'no-web-pages', missing: [] })).toBe('off: this server has no web pages. Run sudo ./setup.sh to add them.');
    expect(text({ place: 'casaos', missing: [] })).toBe('off: the manager serves no dev site on CasaOS.');
    expect(text(undefined)).toBeNull();
  });

  it("can't confirm what it could not read", () => {
    expect(text(served({ unread: "the bot's env store could not be read" }))).toBe("can't confirm: the bot's env store could not be read.");
    expect(text({ place: null, missing: [] })).toBe("can't confirm: the manager could not tell how this server runs its bots.");
  });
});

async function screen(over: Record<string, unknown>): Promise<string[]> {
  const sc = script({ reply: (method, path) => (method === 'GET' && path === '/api/bots' ? ok(listBody([bot(over)])) : refused(404, { success: false, error: 'Bot not found' })) });
  const session = new Session(fakeClient(sc), () => 0);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0, databaseOptions: { timeZone: 'UTC' } }));
  await tick();
  view.stdin.write('\r');
  await tick();
  const lines = (view.lastFrame() ?? '').split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '').trimEnd());
  view.unmount();
  return lines;
}

describe('the bot screen', () => {
  it.each([
    ['on', { url: URL }, `Dev site     ${URL}`],
    ['off', { missing: [SECRET] }, 'Dev site     off: the Discord client secret is not set.'],
  ])('shows the site (%s) and the return address whole, alone on its line', async (_what, site, line) => {
    const lines = await screen({ devSite: served(site) });
    expect(lines.some((l) => l.startsWith(line))).toBe(true);
    expect(lines).toContain('  Return address for the Discord application (OAuth2, Redirects):');
    expect(lines).toContain(BACK);
  });

  it('asks for a wider window for a return address it would have to cut', async () => {
    const long = `https://${'b'.repeat(120)}.dev.dbot.example.com/auth/discord/callback`;
    const lines = await screen({ devSite: served({ url: URL, returnAddress: long }) });
    expect(lines.join('\n')).not.toContain('bbbb');
    expect(lines.join(' ').replace(/\s+/g, ' ')).toContain(`Widen the window to ${long.length + 5} columns to see the return address for the Discord application.`);
  });

  it('shows no return address where no site can be, and no line for an app without one', async () => {
    const off = (await screen({ devSite: { place: 'no-web-pages', missing: [] } })).join('\n');
    expect(off).toContain('Dev site     off: this server has no web pages.');
    expect(off).not.toContain('Return address');
    expect((await screen({})).join('\n')).not.toContain('Dev site');
  });
});
