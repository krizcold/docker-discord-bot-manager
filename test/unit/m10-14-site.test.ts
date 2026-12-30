import { describe, expect, it } from 'vitest';
import type { Bot } from '../../src/cli/tui/api';
import { devSiteText } from '../../src/cli/tui/format';
import { needsOf } from '../../src/cli/tui/one/words';
import { bot } from './m1-fake';

// M10-14, case 13: what the screens say of a dev site that was turned off for a bot. Case 12 is in s6-1-site.test.ts.
const URL = 'https://mybot.dev.dbot.example.com';
const OLD = 'https://mybot.dev.old.example';
const OFF = 'off: it was turned off for this bot.';
const WAITS = 'off after the next Apply or Restart: it was turned off for this bot.';
const OPEN = "can't confirm that it is off: a build or a saved value waits for Apply or Restart, and until then the bot may still have the site. It was turned off for this bot.";
const listed = (choice: string | null, site: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  bot({ devSiteChoice: choice, devSite: { place: 'served', next: URL, returnAddress: `${URL}/auth/discord/callback`, missing: [], ...site }, ...over }) as unknown as Bot;
const times = { day: String, minute: String } as any;
const home = (b: Bot) => needsOf(b, 0, times).map((n) => n.text).filter((t) => t.startsWith('dev site: '));

describe.each(['off', 'none'])('M10-14 13: the choice %s', (choice) => {
  it.each([
    ['a running bot without the site', {}, {}, OFF],
    ['a running bot that still has it', { url: URL }, {}, WAITS],
    ['the same with a change that waits', { url: URL }, { pendingApply: true }, WAITS],
    ['the same with a value missing', { url: URL, missing: ['the Discord client secret'] }, { pendingApply: true }, WAITS],
    ['the same at another address', { url: OLD }, {}, WAITS],
    ['a value missing and no site', { missing: ['the Discord client secret'] }, {}, OFF],
    ['a running bot whose file has it no more while a change waits', {}, { pendingApply: true }, OPEN],
    ['a stopped bot', { url: URL }, { status: 'stopped' }, OFF],
    ['a bot whose start failed', { url: URL }, { status: 'error', pendingApply: true }, OFF],
  ] as const)('%s', (_what, site, over, want) => {
    expect(devSiteText(listed(choice, site, over))).toBe(want);
    expect(want).not.toContain('Build');
  });

  it('the home names no new address for it', () => {
    expect(home(listed(choice, { url: OLD }))).toEqual([]);
    expect(home(listed(null, { url: OLD }))).toEqual([`dev site: its address changes to ${URL} at the next Build.`]);
  });
});
