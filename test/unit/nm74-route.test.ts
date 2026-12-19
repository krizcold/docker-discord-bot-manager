import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NM74: GET and PUT /api/manager/db-images through the router of createManagerRoutes.
const h = vi.hoisted(() => {
  process.env.TZ = 'America/Sao_Paulo';
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm74-route-'));
  process.env.DATA_DIR = dir;
  return { dir };
});

vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import { createManagerRoutes } from '../../src/webui/routes/manager';
import { settingFile } from '../../src/instance/dbImageSchedule';

const router = createManagerRoutes({} as any);
function call(method: 'get' | 'put', body?: unknown): { status: number; body: any } {
  const layer = (router as any).stack.find((l: any) => l.route?.path === '/db-images' && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  layer.route.stack[layer.route.stack.length - 1].handle({ params: {}, query: {}, body, headers: {} }, res);
  return { status: res.statusCode, body: res.body };
}
const RUN = { day: '2026-12-19', startedAt: '2026-12-19T08:00:00.000Z', endedAt: '2026-12-19T08:03:00.000Z', state: 'done', results: [] };

beforeEach(() => {
  for (const f of fs.readdirSync(h.dir)) fs.rmSync(path.join(h.dir, f), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM74 /api/manager/db-images', () => {
  it('GET with no file answers on, 05:00, the zone and the next run, and writes nothing', () => {
    const r = call('get');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, enabled: true, hour: 5, timeZone: 'America/Sao_Paulo', running: false });
    const next = new Date(Date.parse(r.body.nextRunAt));
    expect(next.getHours()).toBe(5);
    expect(next.getMinutes()).toBe(0);
    expect(Date.parse(r.body.nextRunAt) - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
    expect(fs.existsSync(settingFile())).toBe(false);
  });

  it('PUT { hour: 6 } writes the hour and keeps the last run', () => {
    fs.writeFileSync(settingFile(), JSON.stringify({ enabled: true, hour: 5, lastRun: RUN, seen: { 'postgres:16-alpine': { digest: 'x', at: RUN.startedAt } } }));
    const r = call('put', { hour: 6 });
    expect(r).toEqual({ status: 200, body: { success: true, enabled: true, hour: 6, running: false } });
    const f = JSON.parse(fs.readFileSync(settingFile(), 'utf-8'));
    expect(f).toEqual({ enabled: true, hour: 6, lastRun: RUN, seen: { 'postgres:16-alpine': { digest: 'x', at: RUN.startedAt } } });
    expect(call('get').body).toMatchObject({ hour: 6, lastRun: RUN });
  });

  it('PUT with an hour out of range or an enabled that is not a boolean: 400 and the file unchanged', () => {
    const before = JSON.stringify({ enabled: true, hour: 5 });
    fs.writeFileSync(settingFile(), before);
    for (const body of [{ hour: 24 }, { enabled: 'yes' }, { hour: 6.5 }, {}, { hour: 6, extra: 1 }]) {
      const r = call('put', body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.success).toBe(false);
      expect(fs.readFileSync(settingFile(), 'utf-8')).toBe(before);
    }
  });

  it('a store that cannot be written answers 500 not saved, and GET still answers the old value', () => {
    fs.writeFileSync(settingFile(), JSON.stringify({ enabled: true, hour: 5 }));
    fs.mkdirSync(`${settingFile()}.tmp`);
    const r = call('put', { enabled: false });
    expect(r.status).toBe(500);
    expect(r.body.success).toBe(false);
    expect(r.body.error).toMatch(/^The setting was not saved: /);
    expect(call('get').body).toMatchObject({ success: true, enabled: true, hour: 5 });
  });

  it('a save over a broken file replaces it', () => {
    fs.writeFileSync(settingFile(), 'not json');
    expect(call('get').status).toBe(500);
    expect(call('put', { hour: 3 })).toMatchObject({ status: 200, body: { enabled: true, hour: 3 } });
    expect(JSON.parse(fs.readFileSync(settingFile(), 'utf-8'))).toEqual({ enabled: true, hour: 3 });
  });
});
