import { beforeEach, describe, expect, it, vi } from 'vitest';

const st = vi.hoisted(() => ({
  broadcasts: [] as Array<{ type: string; data: any }>,
  lastError: null as string | null,
  fence: null as string | null,
  bots: [] as any[],
}));

vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  registryFault: () => null,
  getBot: (id: string) => st.bots.find(b => b.id === id) ?? null,
  getAllBots: () => st.bots,
  isBotBusy: () => null,
  startPreflightRefusal: () => null,
  startBot: async () => ({ success: true }),
  stopBot: async () => ({ success: true }),
  restartBot: async () => ({ success: true }),
}));
vi.mock('../../src/instance/fleetBackup', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/instance/fleetBackup')>();
  return {
    ...real,
    fleetBackupStatus: (bot: any) => {
      const status = real.fleetBackupStatus(bot);
      return { ...status, main: status.main && { ...status.main, lastError: st.lastError } };
    },
    getFleetFenceStuck: () => st.fence,
    fleetBackupScopeState: () => true,
    listFleetBackups: () => [],
  };
});
vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string, data: any) => { st.broadcasts.push({ type, data }); } }));

import * as routes from '../../src/webui/routes/bots';

const router = routes.createBotRoutes({ clients: new Set() } as any);
const call = async (routePath: string): Promise<any> => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === routePath && l.route.methods.post);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'b1' }, query: {}, body: {} }, res);
  await new Promise(r => setTimeout(r, 0));
  return res.body;
};

beforeEach(() => {
  st.broadcasts = [];
  st.lastError = 'disk full';
  st.fence = null;
  st.bots = [{ id: 'b1', status: 'running', sourceType: 'git', fleetDb: { containerName: 'db' }, fleetBackup: { enabled: true, hour: 4 } }];
});

describe('B09-4 lifecycle pushes carry the enriched health keys', () => {
  for (const [route, type] of [['/:id/start', 'bot:started'], ['/:id/stop', 'bot:stopped'], ['/:id/restart', 'bot:restarted']]) {
    it(`${type} carries the backup error`, async () => {
      await call(route);
      const push = st.broadcasts.find(b => b.type === type);
      expect(push?.data.fleetBackup?.main?.lastError).toBe('disk full');
    });
  }
});

describe('B09-4 health changes are pushed', () => {
  it('carries a stuck fence for an instance with only a standby', () => {
    st.bots = [{ id: 'r1', status: 'running', sourceType: 'git', fleetDbReplica: { containerName: 'copy' } }];
    st.fence = 'The copy is READ-ONLY';
    const pushed = (routes as any).collectHealthChanges(new Map());
    expect(pushed[0].fenceStuck).toBe('The copy is READ-ONLY');
    expect(pushed[0].fleetBackup?.main).toBeNull();
  });

  it('reports a bot once, then only when its backup status changes', () => {
    const fn = (routes as any).collectHealthChanges;
    expect(typeof fn).toBe('function');
    const seen = new Map<string, string>();
    expect(fn(seen).map((p: any) => p.id)).toEqual(['b1']);
    expect(fn(seen)).toEqual([]);
    st.lastError = null;
    const changed = fn(seen);
    expect(changed).toHaveLength(1);
    expect(changed[0].fleetBackup.main.lastError).toBeNull();
  });
});
