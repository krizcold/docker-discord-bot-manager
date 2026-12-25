import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b10-3i-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, broadcasts: [] as Array<{ type: string; data: any }> };
});

vi.mock('../../src/webui/server', () => ({ broadcastToClients: (_w: unknown, type: string, data: any) => { h.broadcasts.push({ type, data }); } }));

import * as containerManager from '../../src/docker/containerManager';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { pollUntil } from './wait';

const recordFile = path.join(h.dir, 'active-ops.json');
const stored = (): any => JSON.parse(fs.readFileSync(recordFile, 'utf-8'));
const bot = (id: string) => ({
  id, sanitizedName: id, displayName: id, titleName: id, status: 'stopped',
  sourceType: 'docker-image', imageRef: 'img:1', envVars: {}, lastBuiltCommit: null,
  createdAt: '2026-10-25T00:00:00.000Z', updatedAt: '2026-10-25T00:00:00.000Z',
});

/** Runs fn while op holds b1's lock; returns the record file as it stood then. */
const recordDuring = async (op: string, botId = 'b1'): Promise<string> => {
  let during = '';
  await containerManager.withExternalBotOp(botId, op, async () => { during = fs.readFileSync(recordFile, 'utf-8'); });
  return during;
};
/** A manager restart that cut op on b1: the file as the op left it, then the boot read. */
const restartDuring = async (op: string): Promise<void> => {
  const during = await recordDuring(op);
  fs.writeFileSync(recordFile, during);
  containerManager.loadOpRecords();
};

const router = createBotRoutes({ clients: new Set() } as any);
const routeHandler = (routePath: string, method: string) => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
};
const stream = (id: string): any[] => {
  const frames: any[] = [];
  const res: any = {
    writable: true, writeHead: () => res, end: () => {}, status: () => res, json: () => res,
    write: (chunk: string) => { if (chunk.startsWith('data: ')) frames.push(JSON.parse(chunk.slice(6))); return true; },
  };
  routeHandler('/:id/build-logs', 'get')({ params: { id }, query: {}, on: () => {} }, res);
  return frames;
};
const post = async (route: string, id: string): Promise<any> => {
  let body: any = null;
  const res: any = { status: () => res, json: (b: unknown) => { body = b; return res; } };
  await routeHandler(`/:id/${route}`, 'post')({ params: { id }, body: {}, query: {} }, res);
  return body;
};
const dismiss = async (id: string): Promise<{ status: number; body: any }> => {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await routeHandler('/:id/cut-op', 'delete')({ params: { id }, query: {}, body: {} }, res);
  return { status: res.statusCode, body: res.body };
};

beforeEach(() => {
  h.broadcasts.length = 0;
  fs.rmSync(recordFile, { force: true });
  fs.rmSync(`${recordFile}.tmp`, { recursive: true, force: true });
  fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { b1: bot('b1'), b2: bot('b2') } }));
  containerManager.loadOpRecords();
});

afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true });
});

describe('B10-3i an operation is recorded while it runs', () => {
  it('the record names the bot, the op and its start time while the op holds the lock', async () => {
    const during = JSON.parse(await recordDuring('build'));
    expect(during.b1.op).toBe('build');
    expect(Number.isNaN(Date.parse(during.b1.startedAt))).toBe(false);
  });

  it('the record is removed when the op ends, whether it succeeds or throws', async () => {
    await recordDuring('build');
    expect(stored()).toEqual({});
    await expect(containerManager.withExternalBotOp('b1', 'build', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(stored()).toEqual({});
  });

  it('a record that cannot be written does not block the op, and says so with [Error]', async () => {
    fs.mkdirSync(`${recordFile}.tmp`);
    fs.writeFileSync(path.join(`${recordFile}.tmp`, 'x'), 'x');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let ran = false;
    await containerManager.withExternalBotOp('b1', 'build', async () => { ran = true; });
    expect(ran).toBe(true);
    expect(errors.mock.calls.some(c => /^\[Error\] b1: the build was not recorded/.test(String(c[0])))).toBe(true);
    errors.mockRestore();
  });
});

describe('B10-3i a restart that cut an operation is reported, not called Idle', () => {
  it('boot reads the left record as the cut op', async () => {
    await restartDuring('build');
    const cut: any = containerManager.cutOpOf('b1');
    expect(cut.op).toBe('build');
    expect(typeof cut.startedAt).toBe('string');
    expect(containerManager.cutOpOf('b2')).toBeNull();
  });

  it('the build-logs idle frame carries the cut op', async () => {
    await restartDuring('update');
    const idle = stream('b1').at(-1);
    expect(idle.type).toBe('idle');
    expect(idle.cutOp.op).toBe('update');
    expect(stream('b2').at(-1).cutOp).toBeUndefined();
  });

  it('the bot record sent to the browser carries the cut op, and null without one', async () => {
    await restartDuring('restart');
    expect((containerManager.withoutRecordSecrets(containerManager.getBot('b1')) as any).cutOp.op).toBe('restart');
    expect((containerManager.withoutRecordSecrets(containerManager.getBot('b2')) as any).cutOp).toBeNull();
  });

  it('the note survives a second restart until it is cleared', async () => {
    await restartDuring('build');
    containerManager.loadOpRecords();
    expect((containerManager.cutOpOf('b1') as any).op).toBe('build');
  });

  it('a new op on the bot clears the note, in memory and in the file', async () => {
    await restartDuring('build');
    await recordDuring('stop');
    expect(containerManager.cutOpOf('b1')).toBeNull();
    expect(stored()).toEqual({});
    containerManager.loadOpRecords();
    expect(containerManager.cutOpOf('b1')).toBeNull();
  });

  it('an op on another bot keeps the note', async () => {
    await restartDuring('build');
    await recordDuring('stop', 'b2');
    expect((containerManager.cutOpOf('b1') as any).op).toBe('build');
    expect(stored().b1.op).toBe('build');
  });

  it('dismissing clears the note for good and tells the open tabs', async () => {
    await restartDuring('build');
    const r = await dismiss('b1');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, dismissed: true });
    expect(containerManager.cutOpOf('b1')).toBeNull();
    expect(h.broadcasts.some(b => b.type === 'bot:updated' && b.data.id === 'b1' && b.data.cutOp === null)).toBe(true);
    containerManager.loadOpRecords();
    expect(containerManager.cutOpOf('b1')).toBeNull();
  });

  it('a dismiss whose removal cannot be written fails and keeps the note', async () => {
    await restartDuring('build');
    fs.mkdirSync(`${recordFile}.tmp`);
    fs.writeFileSync(path.join(`${recordFile}.tmp`, 'x'), 'x');
    const r = await dismiss('b1');
    expect(r.status).toBe(500);
    expect(r.body.success).toBe(false);
    expect(r.body.error).toMatch(/not cleared/);
    expect((containerManager.cutOpOf('b1') as any).op).toBe('build');
  });
});

describe('NM142 the end frame of a build log names its operation', () => {
  it('carries the id the start, restart, build and update routes answered', async () => {
    const cut = { ...bot('b1'), sourceType: 'git', sourceId: 's1', lane: { id: 'l1', op: 'delete', wasRunning: false, startedAt: '2026-10-25T00:00:00.000Z' } };
    fs.writeFileSync(path.join(h.dir, 'instances.json'), JSON.stringify({ instances: { b1: cut } }));
    const spies = (['startPreflightRefusal', 'buildPreflightRefusal', 'updatePreflightRefusal'] as const).map((n) => vi.spyOn(containerManager, n).mockReturnValue(null));
    const ids = new Set<string>();
    for (const op of ['start', 'restart', 'build', 'update']) {
      const answer = await post(op, 'b1');
      expect(answer).toMatchObject({ success: true, opId: expect.any(String) });
      await pollUntil(() => containerManager.isBotBusy('b1') === null);
      expect(stream('b1').at(-1)).toMatchObject({ type: 'failed', op, opId: answer.opId, error: expect.stringContaining('Delete') });
      ids.add(answer.opId);
    }
    expect(ids.size).toBe(4);
    for (const s of spies) s.mockRestore();
  });

  it('carries the warning of an operation that ended with one, and neither field for the next operation', async () => {
    await containerManager.withLoggedExternalBotOp('b1', 'start', async () => ({ success: true, warning: 'config files not applied' }));
    expect(stream('b1').at(-1)).toMatchObject({ type: 'done', op: 'start', warning: 'config files not applied' });
    await containerManager.withLoggedExternalBotOp('b1', 'start', async () => ({ success: true }));
    const next = stream('b1').at(-1);
    expect(next.type).toBe('done');
    expect(next).not.toHaveProperty('warning');
    expect(next).not.toHaveProperty('opId');
  });
});

describe('B10-3i a record that cannot be read is reported as unknown', () => {
  it('an unreadable file makes every bot unknown, is never written over, and does not block ops', async () => {
    fs.writeFileSync(recordFile, '{ not json');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    containerManager.loadOpRecords();
    expect(containerManager.cutOpOf('b1')).toEqual({ unknown: true });
    expect(containerManager.cutOpOf('b2')).toEqual({ unknown: true });
    expect(stream('b2').at(-1).cutOp).toEqual({ unknown: true });
    let ran = false;
    await containerManager.withExternalBotOp('b1', 'build', async () => { ran = true; });
    expect(ran).toBe(true);
    expect(fs.readFileSync(recordFile, 'utf-8')).toBe('{ not json');
    expect(containerManager.cutOpOf('b1')).toBeNull();
    expect(containerManager.cutOpOf('b2')).toEqual({ unknown: true });
    errors.mockRestore();
  });

  it('dismissing an unknown note from an unreadable file says it comes back after a restart', async () => {
    fs.writeFileSync(recordFile, '[]');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    containerManager.loadOpRecords();
    const r = await dismiss('b2');
    expect(r.body.success).toBe(true);
    expect(r.body.warning).toMatch(/comes back after the next manager restart/);
    expect(containerManager.cutOpOf('b2')).toBeNull();
    errors.mockRestore();
  });

  it('a malformed entry is unknown for its bot and is kept when another bot writes the file', async () => {
    fs.writeFileSync(recordFile, JSON.stringify({ b1: { op: 7 } }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    containerManager.loadOpRecords();
    expect(containerManager.cutOpOf('b1')).toEqual({ unknown: true });
    expect(containerManager.cutOpOf('b2')).toBeNull();
    await recordDuring('stop', 'b2');
    expect(stored()).toEqual({ b1: { op: 7 } });
    containerManager.loadOpRecords();
    expect(containerManager.cutOpOf('b1')).toEqual({ unknown: true });
    errors.mockRestore();
  });
});
