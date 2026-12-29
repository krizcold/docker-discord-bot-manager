import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import * as ink from 'ink';
import { render } from 'ink-testing-library';
import { createApp } from '../../src/cli/tui/app';
import { clock, statusCheckedText } from '../../src/cli/tui/format';
import { Session } from '../../src/cli/tui/session';
import { bot, fakeClient, listBody, ok, refused, script } from './m1-fake';

const App = createApp(ink);
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const AT = Date.parse('2026-12-13T10:00:00.000Z');
const ISO = new Date(AT).toISOString();

describe('m8 fix: the status-checked line', () => {
  it('says that the next check is awaited while no check stands', () => {
    expect(statusCheckedText({ id: 'b1', statusCheckedAt: null, servicesUp: ['bot'] }, AT)).toBe('status unknown: waiting for the next check');
    expect(statusCheckedText({ id: 'b1' }, AT)).toBe('status unknown: waiting for the next check');
  });

  it('says last checked with the services up, up to 90 s old', () => {
    expect(statusCheckedText({ id: 'b1', statusCheckedAt: ISO, servicesUp: ['bot', 'db'] }, AT + 90_000)).toBe(`last checked ${clock(AT)} (up: bot, db)`);
    expect(statusCheckedText({ id: 'b1', statusCheckedAt: ISO, servicesUp: [] }, AT)).toBe(`last checked ${clock(AT)}`);
    expect(statusCheckedText({ id: 'b1', statusCheckedAt: ISO, servicesUp: null }, AT)).toBe(`last checked ${clock(AT)}`);
  });

  it('says status unknown once the check is older than 90 s', () => {
    expect(statusCheckedText({ id: 'b1', statusCheckedAt: ISO, servicesUp: ['bot'] }, AT + 90_001)).toBe(`status unknown: last checked ${clock(AT)} (up: bot)`);
    expect(statusCheckedText({ id: 'b1', statusCheckedAt: ISO, servicesUp: [] }, AT + 600_000)).toBe(`status unknown: last checked ${clock(AT)}`);
  });

  it('shows the line on the bot screen and redraws it as the list is read again', async () => {
    let t = AT + 10_000;
    const sc = script({
      reply: (method, path) => {
        if (method === 'GET' && path === '/api/bots') return ok(listBody([bot({ statusCheckedAt: ISO, servicesUp: ['bot'] })]));
        return refused(404, { success: false, error: 'Bot not found' });
      },
    });
    const session = new Session(fakeClient(sc), () => t);
    await session.refresh();
    const view = render(createElement(App, { machine: 'box1', session, onHandOff: vi.fn(), now: () => t, databaseOptions: { timeZone: 'UTC' } }));
    await tick();
    view.stdin.write('\r');
    await tick();
    const frame = () => (view.lastFrame() ?? '').replace(/\s+/g, ' ');
    expect(frame()).toContain(`last checked ${clock(AT)} (up: bot)`);
    expect(frame()).not.toContain('status unknown');
    t = AT + 91_000;
    await session.refresh();
    await tick();
    expect(frame()).toContain(`status unknown: last checked ${clock(AT)} (up: bot)`);
    view.unmount();
  });
});
