import { beforeEach, describe, expect, it, vi } from 'vitest';

const cm = vi.hoisted(() => ({
  result: { success: true } as Record<string, unknown>,
  sent: [] as Array<{ type: string; data: any }>,
}));

vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  getBot: (id: string) => ({ id, displayName: 'mybot', sourceType: 'git', status: 'stopped' }) as any,
  isBotBusy: () => null,
  buildPreflightRefusal: () => null,
  buildBot: async () => cm.result,
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string, data: unknown) => { cm.sent.push({ type, data }); } }));

import type { Bot } from '../../src/cli/tui/api';
import { Session } from '../../src/cli/tui/session';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { bot, fakeClient, listBody, ok, script } from './m1-fake';

const router = createBotRoutes({ clients: new Set() } as any);

/** The build route's answer, and the event it sent once the build ended. */
async function build(): Promise<{ body: any; event: { type: string; data: any } }> {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/build' && l.route.methods.post);
  const res: any = {};
  res.status = () => res;
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body: {} }, res);
  await vi.waitFor(() => expect(cm.sent).toHaveLength(1));
  return { body: res.body, event: cm.sent[0] };
}

/** B on the bot, with the event the route sent on the event channel. */
async function pressBuild(answer: { body: any; event: { type: string; data: any } }) {
  const session = new Session(fakeClient(script({
    reply: (method) => (method === 'POST' ? ok(answer.body) : ok(listBody([bot()]))),
    events: () => [answer.event],
    streams: { '/api/bots/b1/build-logs': { frames: [], then: 'hang' } },
  })), () => 0);
  const result = await session.act(bot() as unknown as Bot, 'build');
  session.stop();
  return { result, notice: session.notice };
}

beforeEach(() => {
  cm.sent = [];
  cm.result = { success: true };
});

describe('NM146 the event of a build that ended', () => {
  it('carries the warning of the build, and the terminal shows it in the result and the notice', async () => {
    const warning = 'The build completed, but these changes were not applied: the .env file (EACCES; the next start writes it again)';
    cm.result = { success: true, warning };
    const answer = await build();
    expect(answer.event).toMatchObject({ type: 'bot:built', data: { id: 'b1', opId: answer.body.opId, warning } });
    const text = `Built mybot. Warning: ${warning}`;
    expect(await pressBuild(answer)).toEqual({ result: { ok: true, text }, notice: text });
  });

  it('has no warning field for a build without one', async () => {
    const answer = await build();
    expect(answer.event.type).toBe('bot:built');
    expect(answer.event.data).not.toHaveProperty('warning');
    expect((await pressBuild(answer)).result).toEqual({ ok: true, text: 'Built mybot.' });
  });
});
