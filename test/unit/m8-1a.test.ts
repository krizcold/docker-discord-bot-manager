import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { Bot } from '../../src/cli/tui/api';
import { botNoteBadges, cutDismissOutcome, timeIn } from '../../src/cli/tui/dbtext';
import { versionText, webPageText, webPortText } from '../../src/cli/tui/format';
import { bot, FakeScript, fakeClient, listBody, nextOpId, ok, refused, script } from './m1-fake';

const App = createApp(ink);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const UTC = timeIn('UTC');

function oneBot(over: Record<string, unknown>, more: Partial<FakeScript> = {}, routes: Record<string, () => ReturnType<FakeScript['reply']>> = {}) {
  let current = bot(over);
  const sc = script({
    reply: (method, path) => {
      const route = routes[`${method} ${path}`];
      if (route) return route();
      if (method === 'GET' && path === '/api/bots') return ok(listBody([current]));
      return refused(404, { success: false, error: 'Bot not found' });
    },
    ...more,
  });
  return { sc, set: (next: Record<string, unknown>) => { current = bot(next); } };
}

async function start(sc: FakeScript) {
  const session = new Session(fakeClient(sc), () => 0);
  await session.refresh();
  const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => 0, databaseOptions: { timeZone: 'UTC' } }));
  await tick();
  const frame = () => (view.lastFrame() ?? '').split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '').trimEnd()).join('\n');
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    for (let i = 0; i < 100 && !frame().includes(text); i++) await tick(20);
    expect(frame()).toContain(text);
  };
  const flat = () => frame().replace(/\s+/g, ' ');
  return { ...view, session, frame, flat, press, until };
}

const keyBar = (frame: string) => frame.split('\n').at(-2) ?? '';

describe('m8 1a: G4, the cut note', () => {
  it('shows the cut note on the bot screen, and X on its build logs sends DELETE cut-op', async () => {
    const cut = { cutOp: { op: 'build', startedAt: '2026-11-20T10:00:00Z' } };
    const { sc, set } = oneBot(cut, {
      streams: { '/api/bots/b1/build-logs': { frames: [{ event: 'message', data: { type: 'idle', status: 'running', ...cut, timestamp: 1 } }], then: 'hang' } },
    }, {
      'DELETE /api/bots/b1/cut-op': () => {
        set({});
        return ok({ success: true, dismissed: true });
      },
    });
    const v = await start(sc);
    await v.press('\r');
    expect(v.frame()).toContain('! Build cut by restart');
    expect(v.flat()).toContain('A build started 2026-11-20 10:00 UTC was running when the manager restarted');
    await v.press('g');
    await v.until("A manager restart cut the bot's last operation");
    expect(keyBar(v.frame())).toMatch(/^X Dismiss note {2}Up\/Down Scroll/);
    await v.press('x');
    await v.until('mybot: Note dismissed.');
    expect(sc.requests).toContainEqual({ method: 'DELETE', path: '/api/bots/b1/cut-op' });
    await v.until('Up/Down Scroll');
    expect(keyBar(v.frame())).not.toContain('X Dismiss note');
    v.unmount();
  });

  it('says what the route answered when the note was not cleared or not confirmed', () => {
    expect(cutDismissOutcome({ ok: true, value: { success: false, error: 'The note was not cleared: its record could not be removed (EACCES)' } }))
      .toEqual({ ok: false, text: 'The note was not cleared: its record could not be removed (EACCES)' });
    expect(cutDismissOutcome({ ok: null, text: 'socket hang up' }).text).toContain("can't be confirmed");
    expect(cutDismissOutcome({ ok: true, value: { success: true, dismissed: true, warning: 'active-ops.json could not be read at boot, so this note comes back after the next manager restart' } }).text)
      .toBe('Note dismissed, but active-ops.json could not be read at boot, so this note comes back after the next manager restart.');
  });

  it('hides the cut badge while an interrupted lane names the same operation, and names an unknown one', () => {
    const lane = { op: 'build', wasRunning: false, startedAt: '2026-11-20T10:00:00Z', interrupted: true };
    const texts = (b: Record<string, unknown>) => botNoteBadges(bot(b) as unknown as Bot, UTC).map((x) => x.text);
    expect(texts({ cutOp: { op: 'build', startedAt: '2026-11-20T10:00:00Z' }, lane })).toEqual(['Build unfinished']);
    expect(texts({ cutOp: { unknown: true } })).toEqual(['Last operation unknown']);
  });

  it('an ended lane reads as unfinished without a restart of the manager, and one that runs has no badge', () => {
    const lane = { op: 'update', wasRunning: true, startedAt: '2026-11-20T10:00:00Z' };
    const badges = (b: Record<string, unknown>) => botNoteBadges(bot(b) as unknown as Bot, UTC);
    expect(badges({ lane, status: 'error' })).toEqual([]);
    const [badge, ...rest] = badges({ lane: { ...lane, ended: true }, status: 'error' });
    expect(rest).toEqual([]);
    expect(badge.text).toBe('Update unfinished');
    expect(badge.title).toMatch(/^The last Update \(started .+\) ended before the manager could confirm that the bot runs\. The bot was running before it; Update or Start brings it back\.$/);
    expect(badges({ lane: { ...lane, ended: true }, status: 'running' })).toEqual([]);
    expect(badges({ lane: { ...lane, interrupted: true }, status: 'running' })).toHaveLength(1);
  });
});

describe('m8 1a: G5 and G6, Not applied, Apply and the lane notes', () => {
  it('shows Not applied on a running bot with pendingApply, and A Apply sends POST start', async () => {
    const { sc } = oneBot({ pendingApply: true }, {
      events: (_p, opId) => [{ type: 'bot:started', data: { ...bot(), opId } }],
    }, {
      'POST /api/bots/b1/start': () => ok({ success: true, message: 'Starting bot', opId: nextOpId() }),
    });
    const v = await start(sc);
    await v.press('\r');
    expect(v.frame().split('\n')).toContain('Not applied');
    expect(v.flat()).toContain("Apply recreates the containers of the services the manager built, and any other container of the app whose definition changed, and restarts the bot for a changed config file; the bot goes offline while its own container is replaced.");
    expect(v.frame().split('\n').slice(-3, -1).join('  ')).toMatch(/^A Apply {2}S Stop/);
    await v.press('a');
    await v.until('Applied the pending change to mybot.');
    expect(sc.requests).toContainEqual({ method: 'POST', path: '/api/bots/b1/start' });
    v.unmount();
  });

  it('a pending change is a note, not a problem', () => {
    expect(botNoteBadges(bot({ pendingApply: true }) as unknown as Bot, UTC)).toEqual([{
      text: 'Not applied',
      title: 'The deployed project changed while this bot was running (a build finished, or a database standby was attached, or env or a config file was saved while it ran), or a start could not apply env or config changes, and is not applied yet. Apply recreates the containers of the services the manager built, and any other container of the app whose definition changed, and restarts the bot for a changed config file; the bot goes offline while its own container is replaced. Restart recreates everything.',
      danger: false,
    }]);
  });

  it('asks first when the bot holds changes it could not save', async () => {
    const held = { maintenance: { state: 'maintenance', settled: true, held: { state: 'no', guilds: 2, files: 0 } } };
    const { sc } = oneBot({ pendingApply: true, ...held });
    const v = await start(sc);
    await v.press('\r', 'a');
    await v.until('Apply the pending change to mybot?');
    expect(v.flat()).toContain("The containers of the services the manager built are recreated, and any other container of the app whose definition changed. The bot goes offline while its own container is replaced.");
    expect(v.frame()).toContain('Apply anyway?');
    await v.press('\u001B');
    await v.until('Cancelled: the pending change was not applied to mybot.');
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([]);
    v.unmount();
  });

  it('offers no Apply on a stopped bot or one without a pending change', async () => {
    const { sc } = oneBot({ status: 'stopped', pendingApply: true, hasBeenStarted: true });
    const v = await start(sc);
    await v.press('\r');
    expect(v.frame()).not.toContain('A Apply');
    v.unmount();
  });

  it('names an interrupted lane "<Verb> unfinished" and a delete lane "Delete unfinished"', async () => {
    const { sc } = oneBot({ status: 'stopped', lane: { op: 'update', wasRunning: true, startedAt: '2026-11-20T10:00:00Z', interrupted: true } });
    const v = await start(sc);
    await v.press('\r');
    expect(v.frame()).toContain('! Update unfinished');
    expect(v.flat()).toContain('The last Update (started 2026-11-20 10:00 UTC) did not finish before the manager last restarted.');
    expect(v.flat()).toContain('Update or Start brings it back.');
    v.unmount();
    const del = botNoteBadges(bot({ lane: { op: 'delete', wasRunning: false, keepData: true, startedAt: '2026-11-20T10:00:00Z' } }) as unknown as Bot, UTC);
    expect(del.map((b) => [b.text, b.danger])).toEqual([['Delete unfinished', true]]);
    expect(del[0].title).toContain('A Delete that keeps the data started 2026-11-20 10:00 UTC did not finish.');
    expect(botNoteBadges(bot({ lane: { op: 'update', wasRunning: false, startedAt: '2026-11-20T10:00:00Z' } }) as unknown as Bot, UTC)).toEqual([]);
  });
});

describe('m8 1a: G9 and G10, the version and the web page', () => {
  it('shows the built and source commits and the source name on the bot screen', async () => {
    const { sc } = oneBot({
      lastBuiltCommit: 'abcdef1234567', sourceHead: '9876543210abc', updateAvailable: true, behindBy: 2,
      source: { id: 's1', url: 'https://github.com/someone/my-bot.git' },
      publicUrl: 'https://mybot.dbot.example.com', webUiPath: '/dashboard', webUiReady: true,
    });
    const v = await start(sc);
    await v.press('\r');
    expect(v.frame()).toMatch(/Version\s+Built abcdef1; source my-bot at 9876543/);
    expect(v.frame()).toMatch(/Web page\s+https:\/\/mybot\.dbot\.example\.com\/dashboard/);
    v.unmount();
  });

  it('writes the version for an image, an unbuilt bot and a missing source', () => {
    expect(versionText(bot({ sourceType: 'docker-image', imageRef: 'ghcr.io/x/bot:1' }) as unknown as Bot)).toBe('Image ghcr.io/x/bot:1');
    expect(versionText(bot({ source: { id: 's1', composeName: 'Fancy bot' } }) as unknown as Bot)).toBe('Not built yet; source Fancy bot');
    expect(versionText(bot({ lastBuiltCommit: 'abcdef1234567' }) as unknown as Bot)).toBe('Built abcdef1; its source is not in the source list');
  });

  it('writes the web address in its three forms, and "starting" until the web UI is ready', () => {
    const web = (over: Record<string, unknown>) => webPageText(bot({ webUiReady: true, ...over }) as unknown as Bot);
    expect(web({ publicUrl: 'https://a.example.com' })).toBe('https://a.example.com/');
    expect(web({ webOpenUrl: 'https://casa.example.com/bot' })).toBe('https://casa.example.com/bot');
    expect(web({ hostPort: 3001, webUiPath: '/panel' })).toBe('port 3001 on this machine, path /panel');
    expect(web({ hostPort: 3001, webUiReady: false })).toMatch(/^starting/);
    expect(web({ publicUrl: 'https://a.example.com', webUiReady: false })).toMatch(/^starting/);
    expect(web({ hostPort: 3001, status: 'stopped' })).toBe('-');
    expect(web({})).toBe('-');
  });
});

describe('m8 1a: G10, the web UI port outside the login', () => {
  const offLoop = { bind: '0.0.0.0', loopback: false };
  const onLoop = { bind: '127.0.0.1', loopback: true };
  const port = (over: Record<string, unknown>, pb: { bind: string; loopback: boolean } | null) =>
    webPortText(bot({ webUiReady: true, ...over }) as unknown as Bot, pb);

  it('the bot screen says Authelia does not cover the port published on 0.0.0.0 beside the HTTPS address', async () => {
    const sc = script({
      reply: (method, path) => method === 'GET' && path === '/api/bots'
        ? ok({ ...(listBody([bot({ publicUrl: 'https://mybot.dbot.example.com', hostPort: 18080, webUiReady: true })]) as object), portBind: offLoop })
        : refused(404, { success: false, error: 'Bot not found' }),
    });
    const v = await start(sc);
    await v.press('\r');
    expect(v.frame()).toMatch(/Web page\s+https:\/\/mybot\.dbot\.example\.com\//);
    expect(v.flat()).toContain("Web port Bots deployed while BOT_PORT_BIND is 0.0.0.0 publish their web UI port (this bot's port is 18080) on 0.0.0.0, where the Authelia login does not cover it");
    v.unmount();
  });

  it('names the address for a port without a domain, and says nothing beside a loopback HTTPS address', () => {
    expect(port({ hostPort: 18080 }, offLoop)).toMatch(/is 0\.0\.0\.0 publish .*18080\) on 0\.0\.0\.0, where other machines that reach that address can open it/);
    expect(port({ hostPort: 18080 }, onLoop)).toMatch(/BOT_PORT_BIND is 127\.0\.0\.1 publish their web UI port only on the server itself/);
    expect(port({ hostPort: 18080 }, null)).toMatch(/^can't confirm which address/);
    expect(port({ publicUrl: 'https://a.example.com', hostPort: 18080 }, onLoop)).toBeNull();
    for (const pb of [offLoop, onLoop]) expect(port({ hostPort: 18080 }, pb)).toContain('a bot deployed under another bind keeps it until it is rebuilt');
    expect(port({ hostPort: 18080, status: 'stopped' }, offLoop)).toBeNull();
    expect(port({ hostPort: 18080, webUiReady: false }, offLoop)).toBeNull();
  });
});
