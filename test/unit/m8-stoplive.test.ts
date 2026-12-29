import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { Session } from '../../src/cli/tui/session';
import { bot, FakeScript, fakeClient, listBody, nextOpId, ok, refused, script } from './m1-fake';

const App = createApp(ink);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function oneBot(over: Record<string, unknown>) {
  return script({
    reply: (method, path) => {
      if (method === 'GET' && path === '/api/bots') return ok(listBody([bot(over)]));
      if (method === 'POST' && path === '/api/bots/b1/stop') return ok({ success: true, bot: bot({ ...over, status: 'stopped', containersLive: [] }) });
      if (method === 'POST' && path === '/api/bots/b1/start') return ok({ success: true, message: 'Starting bot', opId: nextOpId() });
      return refused(404, { success: false, error: 'Bot not found' });
    },
  });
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
    for (let i = 0; i < 100 && !frame().replace(/\s+/g, ' ').includes(text); i++) await tick(20);
    expect(frame().replace(/\s+/g, ' ')).toContain(text);
  };
  return { ...view, frame, press, until };
}

const keyBar = (frame: string) => frame.split('\n').slice(-3, -1).join('  ');

describe('m8 fix: Stop on a bot that is not running while docker runs its containers', () => {
  it('offers S Stop, asks naming the containers, and Y sends POST stop', async () => {
    const sc = oneBot({ status: 'stopped', hasBeenStarted: true, containersLive: ['bot', 'db'] });
    const v = await start(sc);
    await v.press('\r');
    expect(keyBar(v.frame())).toMatch(/^S Stop {2}R Restart/);
    await v.press('s');
    await v.until('Stop mybot?');
    await v.until("Docker still runs bot, db for this bot; Stop takes the bot's containers down.");
    await v.press('y');
    await v.until('mybot');
    for (let i = 0; i < 50 && !sc.requests.some((r) => r.method === 'POST'); i++) await tick(20);
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/stop' }]);
    v.unmount();
  });

  it('keeps S Start for a bot that is not running with no running containers', async () => {
    for (const containersLive of [[], null, undefined]) {
      const sc = oneBot({ status: 'stopped', hasBeenStarted: true, containersLive });
      const v = await start(sc);
      await v.press('\r');
      expect(keyBar(v.frame())).toMatch(/^S Start {2}R Restart/);
      await v.press('s');
      for (let i = 0; i < 50 && !sc.requests.some((r) => r.method === 'POST'); i++) await tick(20);
      expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/start' }]);
      v.unmount();
    }
  });

  it('offers S Stop on an error bot when docker runs only a sibling service', async () => {
    const sc = oneBot({ status: 'error', hasBeenStarted: true, containersLive: ['redis'] });
    const v = await start(sc);
    await v.press('\r');
    expect(keyBar(v.frame())).toMatch(/^S Stop {2}R Restart/);
    await v.press('s');
    await v.until("Docker still runs redis for this bot; Stop takes the bot's containers down.");
    await v.press('y');
    for (let i = 0; i < 50 && !sc.requests.some((r) => r.method === 'POST'); i++) await tick(20);
    expect(sc.requests.filter((r) => r.method === 'POST')).toEqual([{ method: 'POST', path: '/api/bots/b1/stop' }]);
    v.unmount();
  });

  it('M10-12 17: has the tick only for a bot with a database', async () => {
    const TICK = '[ ] Also stop its database: nothing is backed up until the bot is started';
    for (const [over, shown] of [[{}, false], [{ fleetDb: { containerName: 'db' } }, true], [{ fleetDbReplica: { slot: 's' } }, true]] as const) {
      const v = await start(oneBot({ status: 'stopped', hasBeenStarted: true, containersLive: ['redis'], ...over }));
      await v.press('\r', 's');
      await v.until("Stop takes the bot's containers down.");
      expect(v.frame().replace(/\s+/g, ' ').includes(TICK)).toBe(shown);
      expect(keyBar(v.frame()).includes('Space Database on/off')).toBe(shown);
      await v.press('n');
      await v.press('r');
      await v.until('Restart mybot?');
      expect(v.frame()).not.toContain('Also stop its database');
      v.unmount();
    }
  });

  it('asks the plain Stop question on a running or starting bot with live containers', async () => {
    for (const status of ['running', 'starting']) {
      const sc = oneBot({ status, hasBeenStarted: true, containersLive: ['bot', 'db'] });
      const v = await start(sc);
      await v.press('\r');
      expect(keyBar(v.frame())).toMatch(/^S Stop {2}R Restart/);
      await v.press('s');
      await v.until('The bot goes offline until it is started again.');
      expect(v.frame()).not.toContain('Docker still runs');
      v.unmount();
    }
  });
});
