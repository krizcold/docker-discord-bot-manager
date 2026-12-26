
import { describe, expect, it, vi } from 'vitest';

const cm = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b10-3-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  nodeFs.writeFileSync(nodePath.join(dir, 'instances.json'), JSON.stringify({ instances: {
    'b10-3-op': { id: 'b10-3-op', name: 'b10-3-op', sanitizedName: 'b10-3-op', status: 'stopped', fleetDb: { containerName: 'pg', user: 'u', db: 'd', volume: 'v', retiringAt: '2026-10-22T00:00:00.000Z' } },
  } }));
  return { status: 'running' };
});

vi.mock('../../src/docker/containerManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/containerManager')>()),
  getBot: (id: string) => ({ id, sourceType: 'git', status: cm.status }) as any,
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import { createBotRoutes } from '../../src/webui/routes/bots';
import { logCollectors } from '../../src/build/logCollector';
import { startBot } from '../../src/docker/containerManager';

const router = createBotRoutes({ clients: new Set() } as any);
const stream = (id: string): any[] => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/build-logs' && l.route.methods.get);
  const frames: any[] = [];
  const res: any = {
    writable: true,
    writeHead: () => res,
    write: (chunk: string) => { if (chunk.startsWith('data: ')) frames.push(JSON.parse(chunk.slice(6))); return true; },
    end: () => {},
    status: () => res,
    json: () => res,
  };
  layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, query: {}, on: () => {} }, res);
  return frames;
};

describe('B10-3 build-log frames', () => {
  it('a replayed terminal frame carries the status at op end, not the current one', () => {
    const c = logCollectors.get('b10-3-a');
    c.beginOp('stop');
    c.endOp('done', undefined, 'stopped');
    const endedAt = c.opEndedAt;
    cm.status = 'running';
    const last = stream('b10-3-a').at(-1);
    expect(last.type).toBe('done');
    expect(last.finalStatus).toBe('stopped');
    expect(last.currentStatus).toBe('running');
    expect(last.timestamp).toBe(endedAt);
  });

  it('a failed op with no recorded end status says unknown rather than the current status', () => {
    const c = logCollectors.get('b10-3-b');
    c.beginOp('build');
    c.endOp('failed', 'boom');
    cm.status = 'running';
    const last = stream('b10-3-b').at(-1);
    expect(last.type).toBe('failed');
    expect(last.finalStatus).toBe('unknown');
    expect(last.error).toBe('boom');
  });

  it('a terminal frame gives how long the op ran', () => {
    const c = logCollectors.get('b10-3-d');
    c.beginOp('build');
    c.endOp('done', undefined, 'stopped');
    c.opStartedAt = c.opEndedAt - 1500;
    expect(stream('b10-3-d').at(-1)).toMatchObject({ type: 'done', durationMs: 1500 });
  });

  it('every frame carries the same boot id', () => {
    const c = logCollectors.get('b10-3-c');
    c.beginOp('build');
    c.addLog('line one');
    c.endOp('done', undefined, 'stopped');
    const frames = stream('b10-3-c');
    expect(frames.length).toBe(2);
    expect(typeof frames[0].bootId).toBe('string');
    expect(frames.every((f) => f.bootId === frames[0].bootId)).toBe(true);
    const idle = stream('b10-3-none');
    expect(idle[0].type).toBe('idle');
    expect(idle[0].bootId).toBe(frames[0].bootId);
  });

  it('a real op stores the status the bot had when it ended', async () => {
    const result = await startBot('b10-3-op');
    expect(result.success).toBe(false);
    cm.status = 'running';
    const last = stream('b10-3-op').at(-1);
    expect(last.type).toBe('failed');
    expect(last.finalStatus).toBe('stopped');
    expect(last.currentStatus).toBe('running');
  });
});
