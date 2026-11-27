import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { botList, fake, Fake, gitSource, imageSource, noAnswer, ok, sourceList } from './m2-fake';
import { botRow } from './m3-fake';

const App = createApp(ink);
vi.setConfig({ testTimeout: 20_000 });
const UP = '\u001B[A';
const DOWN = '\u001B[B';
const ESC = '\u001B';
const ENTER = '\r';
const TAB = '\t';
const BACKSPACE = '\u007F';
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function start(f: Fake) {
  const session = new Session(f.client, () => 0);
  await session.refresh();
  const view = render(createElement(App, {
    machine: 'box1', session, onHandOff: vi.fn(), now: () => 0, databaseOptions: { timeZone: 'UTC' }, sourcesOptions: { pollMs: 5, pollTries: 3 },
  }));
  await tick();
  const frame = () => (view.lastFrame() ?? '').split('\n').map((l) => l.replace(/^\| ?|\s*\|$/g, '').trimEnd()).join('\n');
  const flat = () => frame().replace(/\s+/g, ' ');
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      view.stdin.write(k);
      await tick();
    }
  };
  const until = async (text: string) => {
    for (let i = 0; i < 100 && !flat().includes(text); i++) await tick(20);
    expect(flat()).toContain(text);
  };
  return { ...view, session, frame, flat, press, until };
}

const keyBar = (frame: string) => frame.split('\n').slice(-3, -1).join('  ');
const otherSource = () => gitSource({ id: 's2', url: 'https://github.com/acme/otherbot.git', lastCommitHash: 'fed9876abc', autoUpdate: false });
const bodiesOf = (f: Fake, method: string, path: string) => f.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);

function botFake(over: Record<string, unknown> = {}) {
  let row = botRow({ status: 'running', sourceId: 's1', source: { id: 's1', url: 'https://github.com/acme/coolbot.git' }, ...over });
  const f = fake()
    .on('GET', '/api/bots', () => botList([row]))
    .on('GET', '/api/sources', sourceList([gitSource(), otherSource(), imageSource()]));
  return { f, set: (next: Record<string, unknown>) => { row = { ...row, ...next }; } };
}

describe('m8 1b: G1, auto-update on Source and updates', () => {
  it('Enter on Auto-update sends { enabled: true }, and a 24 h interval with hour 4 sends the interval, then the hour', async () => {
    const { f, set } = botFake({ autoUpdate: false, autoUpdateInterval: 3_600_000 });
    f.on('PUT', '/api/bots/b1/auto-update', (body) => {
      const b = body as { enabled: boolean; interval?: number; hour?: number };
      set({ autoUpdate: b.enabled, ...(b.interval ? { autoUpdateInterval: b.interval } : {}), ...(b.hour !== undefined ? { autoUpdateHour: b.hour } : {}) });
      return ok({ success: true, autoUpdate: b.enabled });
    });
    const v = await start(f);
    await v.press(ENTER);
    expect(keyBar(v.frame())).toContain('N Source and updates');
    await v.press('n');
    await v.until('Source and updates of mybot');
    await v.until('Source coolbot');
    expect(v.flat()).toContain('Auto-update off');
    await v.press(DOWN, DOWN, ENTER);
    await v.until('Auto-update on.');
    expect(bodiesOf(f, 'PUT', '/api/bots/b1/auto-update')).toEqual([{ enabled: true }]);
    await v.until('Check every 1 h');
    await v.press(DOWN, ENTER);
    await v.until('Pick the check interval');
    await v.press(DOWN, DOWN, DOWN, ENTER);
    await v.until('Check interval set to 24 h.');
    await v.until('Check every 24 h');
    await v.press(DOWN, ENTER);
    await v.until('Pick the preferred hour');
    expect(v.flat()).toContain('> 04:00 (current)');
    await v.press(UP, UP, ENTER);
    await v.until('Preferred hour set to 02:00.');
    await v.press(ENTER, DOWN, DOWN, ENTER);
    await v.until('Preferred hour set to 04:00.');
    expect(bodiesOf(f, 'PUT', '/api/bots/b1/auto-update')).toEqual([
      { enabled: true }, { enabled: true, interval: 86_400_000 }, { enabled: true, hour: 2 }, { enabled: true, hour: 4 },
    ]);
    v.unmount();
  });

  it('says why the interval and hour do not open while auto-update is off or the interval is short, and shows the route message', async () => {
    const { f } = botFake({ autoUpdate: false });
    const v = await start(f);
    await v.press(ENTER, 'n');
    await v.until('Source coolbot');
    await v.press(DOWN, DOWN, DOWN, ENTER);
    await v.until('Turn auto-update on first.');
    v.unmount();
    const short = botFake({ autoUpdate: true, autoUpdateInterval: 1_800_000 });
    short.f.on('PUT', '/api/bots/b1/auto-update', ok({ success: true, autoUpdate: false, rebuildInProgress: true, message: 'Auto-update is off for future checks, but an automatic rebuild had already started and is still running.' }));
    const w = await start(short.f);
    await w.press(ENTER, 'n');
    await w.until('Source coolbot');
    await w.press(UP, ENTER);
    await w.until('The preferred hour applies only to the 24 h interval.');
    await w.press(UP, UP, ENTER);
    await w.until('an automatic rebuild had already started');
    expect(bodiesOf(short.f, 'PUT', '/api/bots/b1/auto-update')).toEqual([{ enabled: false }]);
    w.unmount();
  });

  it("says the change can't be confirmed when the manager does not answer", async () => {
    const { f } = botFake({ autoUpdate: true });
    f.on('PUT', '/api/bots/b1/auto-update', noAnswer());
    const v = await start(f);
    await v.press(ENTER, 'n');
    await v.until('Source coolbot');
    await v.press(DOWN, DOWN, ENTER);
    await v.until("No answer from the manager, so the auto-update change can't be confirmed.");
    v.unmount();
  });
});

describe('m8 1b: G2 and G8, the source change and Fetch from the bot', () => {
  it('picking another source asks Y, sends PUT source { sourceId } and says a rebuild is needed; Fetch sends POST fetch', async () => {
    const { f, set } = botFake();
    f.on('PUT', '/api/bots/b1/source', (body) => {
      set({ sourceId: (body as { sourceId: string }).sourceId });
      return ok({ success: true, bot: {} });
    });
    f.on('POST', '/api/sources/s1/fetch', ok({ success: true, hasUpdates: true }));
    const v = await start(f);
    await v.press(ENTER, 'n');
    await v.until('Source coolbot');
    await v.press(DOWN, ENTER);
    await v.until('coolbot: Source updated with new commits.');
    expect(f.paths()).toContain('POST /api/sources/s1/fetch');
    await v.press(UP, ENTER);
    await v.until('Pick the source');
    expect(v.flat()).not.toContain('imgbot');
    await v.press(DOWN, ENTER);
    await v.until('Change the source of mybot from coolbot to otherbot?');
    expect(f.paths()).not.toContain('PUT /api/bots/b1/source');
    await v.press('y');
    await v.until('Source changed: rebuild needed.');
    expect(bodiesOf(f, 'PUT', '/api/bots/b1/source')).toEqual([{ sourceId: 's2' }]);
    await v.until('Source otherbot');
    v.unmount();
  });

  it('any other key cancels the change, and a refusal shows the route error', async () => {
    const { f } = botFake();
    f.on('PUT', '/api/bots/b1/source', ok({ success: false, error: 'Bot or source not found' }));
    const v = await start(f);
    await v.press(ENTER, 'n');
    await v.until('Source coolbot');
    await v.press(ENTER, DOWN, ENTER);
    await v.until('Change the source of mybot');
    await v.press('n');
    await v.until('Cancelled: the source of mybot was not changed.');
    expect(f.paths()).not.toContain('PUT /api/bots/b1/source');
    await v.press(ENTER, DOWN, ENTER, 'y');
    await v.until('Bot or source not found');
    v.unmount();
  });

  it('offers no N on a bot from an image', async () => {
    const { f } = botFake({ sourceType: 'docker-image', sourceId: null, imageRef: 'ghcr.io/acme/imgbot:1' });
    const v = await start(f);
    await v.press(ENTER);
    expect(keyBar(v.frame())).not.toContain('N Source');
    await v.press('n');
    expect(v.flat()).not.toContain('Source and updates of');
    v.unmount();
  });
});

describe('m8 1b: G7, the Sources screen', () => {
  function sourcesFake() {
    let sources = [gitSource(), otherSource()];
    const f = fake()
      .on('GET', '/api/bots', botList([botRow({ sourceId: 's1', updateAvailable: true })]))
      .on('GET', '/api/sources', () => sourceList(sources));
    return { f, set: (next: unknown[]) => { sources = next as typeof sources; } };
  }

  it('lists two sources; E sends PUT { url, branch }, X asks Y and sends DELETE, Space sends { autoUpdate }', async () => {
    const { f, set } = sourcesFake();
    f.on('PUT', '/api/sources/s2', (body) => {
      const b = body as Record<string, unknown>;
      if ('autoUpdate' in b) {
        set([gitSource(), otherSource()].map((s) => (s.id === 's2' ? { ...s, autoUpdate: b.autoUpdate } : s)));
        return ok({ success: true, source: { ...otherSource(), autoUpdate: b.autoUpdate } });
      }
      return ok({ success: true, source: { ...otherSource(), ...b, lastCommitHash: null } });
    });
    f.on('DELETE', '/api/sources/s1', () => {
      set([otherSource()]);
      return ok({ success: true });
    });
    const v = await start(f);
    expect(keyBar(v.frame())).toMatch(/I Install {2}V Vault {2}M Manager {2}N Sources/);
    await v.press('n');
    await v.until('otherbot');
    expect(v.flat()).toContain('coolbot main @ abc1234, auto-update on');
    expect(v.flat()).toContain('otherbot main @ fed9876, auto-update off');
    expect(v.flat()).toContain('Bots 1, 1 with an update');
    expect(keyBar(v.frame())).toContain('F Fetch  E Edit  X Remove  Space Auto-update off');
    await v.press(DOWN, ' ');
    await v.until('Auto-update on for otherbot.');
    expect(bodiesOf(f, 'PUT', '/api/sources/s2')).toEqual([{ autoUpdate: true }]);
    await v.press('e');
    await v.until('Edit the source otherbot');
    await v.press(TAB, BACKSPACE, BACKSPACE, BACKSPACE, BACKSPACE, 'd', 'e', 'v', ENTER);
    await v.until('otherbot: Source updated.');
    expect(v.flat()).toContain('The manager clones it again in the background');
    expect(bodiesOf(f, 'PUT', '/api/sources/s2')[1]).toEqual({ url: 'https://github.com/acme/otherbot.git', branch: 'dev' });
    await v.press(UP, 'x');
    await v.until('Remove the source coolbot?');
    expect(f.paths()).not.toContain('DELETE /api/sources/s1');
    await v.press('y');
    await v.until('coolbot: Source removed.');
    expect(f.paths()).toContain('DELETE /api/sources/s1');
    v.unmount();
  });

  it('Edit refuses an empty URL, Remove cancels on another key, and F sends a fetch', async () => {
    const { f } = sourcesFake();
    f.on('POST', '/api/sources/s1/fetch', ok({ success: true, hasUpdates: false }));
    const v = await start(f);
    await v.press('n');
    await v.until('otherbot');
    await v.press('f');
    await v.until('coolbot: Source is up to date.');
    await v.press('x');
    await v.until('Remove the source coolbot?');
    await v.press('n');
    await v.until('Cancelled: the source was not removed.');
    await v.press('e');
    await v.until('Edit the source coolbot');
    await v.press(...Array(40).fill(BACKSPACE), ENTER);
    await v.until('URL is required.');
    expect(f.calls.filter((c) => c.method === 'PUT' || c.method === 'DELETE')).toEqual([]);
    await v.press(ESC);
    await v.until('Sources');
    v.unmount();
  });

  it('A adds a source with the add form', async () => {
    const { f, set } = sourcesFake();
    f.on('POST', '/api/sources', (body) => {
      set([gitSource(), otherSource(), gitSource({ id: 's9', url: (body as { url: string }).url })]);
      return ok({ success: true, source: { id: 's9' } });
    });
    const v = await start(f);
    await v.press('n');
    await v.until('otherbot');
    await v.press('a');
    await v.until('Add a source');
    for (const ch of 'https://github.com/acme/newbot') await v.press(ch);
    await v.press(ENTER);
    await v.until('Source added.');
    expect(bodiesOf(f, 'POST', '/api/sources')).toEqual([{ url: 'https://github.com/acme/newbot', branch: 'main' }]);
    await v.until('newbot');
    v.unmount();
  });
});
