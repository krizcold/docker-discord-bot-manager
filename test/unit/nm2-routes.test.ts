import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm2-routes-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm2-docker')).childProcessMock(await importOriginal()));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/config/appCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/appCapabilities')>()),
  findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }),
}));
vi.mock('../../src/env/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/env/manager')>()),
  getEnvVars: () => ({ DATABASE_URL: 'postgresql://app:pw@bot-a-postgres:5432/app' }),
  getEnvVarsWithStatus: () => ({ vars: { DATABASE_URL: 'postgresql://app:pw@bot-a-postgres:5432/app' }, undecryptable: [], encrypted: [], corrupt: false }),
}));

import * as fs from 'fs';
import * as path from 'path';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { PRIMARY, REPLICA, seedBot, clearRegistry, stored, putDump, stampText } from './nm2-harness';

const router = createBotRoutes({ clients: new Set() } as any);
const call = async (method: 'get' | 'put', routePath: string, id: string, body: unknown = {}): Promise<{ status: number; body: any }> => {
  const layer = (router as any).stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id }, query: {}, body }, res);
  return { status: res.statusCode, body: res.body };
};
const H = 3_600_000;

beforeEach(() => {
  fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
  clearRegistry();
});
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe('NM2 E: the backup settings', () => {
  it('E1 a valid enabled and hour with expected are saved, and the answer carries no keep', async () => {
    seedBot({ fleetDb: PRIMARY });
    const r = await call('put', '/:id/fleet-backup-config', 'a', { enabled: false, hour: 7, expected: { enabled: true, hour: 4 } });
    expect(r.status).toBe(200);
    expect(r.body.fleetBackup).toEqual({ enabled: false, hour: 7 });
    expect(stored().fleetBackup).toEqual({ enabled: false, hour: 7 });
  });

  it('E2 a body with only keep is refused and nothing is saved', async () => {
    seedBot({ fleetDb: PRIMARY });
    const r = await call('put', '/:id/fleet-backup-config', 'a', { keep: 3, expected: { keep: 7 } });
    expect(r).toEqual({ status: 400, body: { success: false, error: 'No backup setting was given. Nothing was saved.' } });
    expect(stored().fleetBackup).toBeUndefined();
  });

  it('E3 an expected value that differs from the stored one answers 409', async () => {
    seedBot({ fleetDb: PRIMARY, fleetBackup: { enabled: true, hour: 6 } });
    const r = await call('put', '/:id/fleet-backup-config', 'a', { hour: 7, expected: { hour: 4 } });
    expect(r.status).toBe(409);
    expect(r.body.fleetBackup).toEqual({ enabled: true, hour: 6 });
  });

  it('E4 an hour outside 0-23 or an enabled that is not boolean is refused with the existing texts', async () => {
    seedBot({ fleetDb: PRIMARY });
    expect((await call('put', '/:id/fleet-backup-config', 'a', { hour: 24, expected: { hour: 4 } })).body.error).toBe('hour must be a whole number from 0 to 23. Nothing was saved.');
    expect((await call('put', '/:id/fleet-backup-config', 'a', { enabled: 'yes', expected: { enabled: true } })).body.error).toBe('enabled must be true or false. Nothing was saved.');
  });
});

describe('NM2 the health object, the list and copyBackup', () => {
  it('main only, copy only and both carry the families they hold', async () => {
    const fb = await import('../../src/instance/fleetBackup');
    const cm = await import('../../src/docker/containerManager');
    seedBot({ fleetDb: PRIMARY });
    const main = fb.fleetBackupStatus(cm.getBot('a')!);
    expect(main).toMatchObject({ enabled: true, hour: 4, scoped: true, restoreError: null, copy: null });
    expect(main.main).toMatchObject({ family: 'main', role: 'main database', enabled: true, hour: 4, paused: false, lastFile: null, lastAt: null, lastError: null, failingSince: null, skip: null, test: null, alerts: { dumps: null, test: null } });
    seedBot({ fleetDbReplica: REPLICA });
    const copy = fb.fleetBackupStatus(cm.getBot('a')!);
    expect(copy.main).toBeNull();
    expect(copy.copy).toMatchObject({ family: 'copy', role: 'live copy' });
    seedBot({ fleetDb: PRIMARY, fleetDbReplica: REPLICA });
    const both = fb.fleetBackupStatus(cm.getBot('a')!);
    expect(both.main?.family).toBe('main');
    expect(both.copy?.family).toBe('copy');
    seedBot({});
    const coll = (await import('../../src/webui/routes/bots')).collectHealthChanges(new Map());
    expect(coll.find(c => c.id === 'a')?.fleetBackup).toBeNull();
  });

  it('the newest dump of each family is named, with the copy\'s dataAt from its counts file', async () => {
    const at = Date.now() - H;
    putDump(`hourly-${stampText(at)}.dump`, { takenAt: at });
    putDump(`copy-hourly-${stampText(at)}.dump`, { takenAt: at, meta: { dataAt: at - 5000 } });
    putDump('pre-restore-x.dump');
    seedBot({ fleetDb: PRIMARY, fleetDbReplica: REPLICA });
    const fb = await import('../../src/instance/fleetBackup');
    const cm = await import('../../src/docker/containerManager');
    const st = fb.fleetBackupStatus(cm.getBot('a')!);
    expect(st.main).toMatchObject({ lastFile: `hourly-${stampText(at)}.dump`, lastAt: at });
    expect(st.copy).toMatchObject({ lastFile: `copy-hourly-${stampText(at)}.dump`, lastAt: at, dataAt: at - 5000 });
  });

  it('list entries carry kind, family, takenAt, tables, rows, dataAt and the test verdict', async () => {
    const at = Date.now() - H;
    const file = `daily-${stampText(at)}.dump`;
    putDump(file, { takenAt: at, counts: { '"public"."a"': 4, '"public"."b"': 1 } });
    putDump('pre-restore-x.dump', { meta: null });
    seedBot({ fleetDb: PRIMARY, fleetBackupTests: { main: { last: { file, startedAt: at, finishedAt: at, result: 'passed', tables: 2, rows: 5 }, lastGood: file } } });
    const r = await call('get', '/:id/fleet-backups', 'a');
    const entry = (name: string) => r.body.backups.find((b: any) => b.file === name);
    expect(entry(file)).toMatchObject({ file, kind: 'daily', family: 'main', takenAt: at, tables: 2, rows: 5, dataAt: null, test: 'passed' });
    expect(entry('pre-restore-x.dump')).toMatchObject({ file: 'pre-restore-x.dump', kind: 'safety', family: 'main', tables: null, rows: null, test: null });
  });

  it('copyBackup on the replica route is the copy family\'s status', async () => {
    seedBot({ fleetDbReplica: REPLICA });
    const fb = await import('../../src/instance/fleetBackup');
    const cm = await import('../../src/docker/containerManager');
    expect(fb.fleetBackupStatus(cm.getBot('a')!).copy).toMatchObject({ family: 'copy', enabled: true, hour: 4 });
  });
});
