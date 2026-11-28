import * as fs from 'fs';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm12-ui-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

const bot = { id: 'a', displayName: 'A', sanitizedName: 'a', sourceUrl: 'x', updateToken: 't', envVars: {} };
vi.mock('../../src/docker/containerManager', async (o) => ({
  ...(await o<typeof import('../../src/docker/containerManager')>()),
  getAllBots: () => [bot],
  getBot: () => bot,
  runningAppContainer: async () => 'c1',
  getAppMemory: async () => ({ running: true, useMb: 300, limitMb: 0 }),
}));
vi.mock('../../src/docker/dockerClient', async (o) => ({
  ...(await o<typeof import('../../src/docker/dockerClient')>()),
  containerStartedAt: async () => '2026-11-12T10:00:00.000Z',
}));
vi.mock('../../src/instance/appHookClient', async (o) => ({
  ...(await o<typeof import('../../src/instance/appHookClient')>()),
  hasAppHooks: () => true,
  callAppHook: async () => ({ ok: false, status: 404, error: 'memory returned 404' }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import { runMemorySendTick } from '../../src/instance/memorySend';
import { createBotRoutes } from '../../src/webui/routes/bots';

describe('NM12: the memory route answers sent', () => {
  const router = createBotRoutes({ clients: new Set() } as any);
  const call = async (): Promise<any> => {
    const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/memory' && l.route.methods.get);
    const res: any = { statusCode: 200 };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'a' }, query: {}, body: {} }, res);
    return res.body;
  };
  it('no sent key before any tick, the outcome after one', async () => {
    const before = await call();
    expect(before.success).toBe(true);
    expect('sent' in before).toBe(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await runMemorySendTick(5_000);
    const after = await call();
    expect(after.sent).toEqual({ kind: 'no-hook', at: 5_000 });
    fs.rmSync(h.dir, { recursive: true, force: true });
  });
});
