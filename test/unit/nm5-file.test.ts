import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm5-file-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

vi.mock('child_process', async (o) => (await import('./switch-harness')).childProcessMock(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./switch-harness')).dbLoginMock(await o()));
vi.mock('../../src/instance/maintenance', async (o) => (await import('./switch-harness')).maintenanceMock(await o()));
vi.mock('../../src/docker/containerManager', async (o) => (await import('./switch-harness')).containerManagerMock(await o()));
vi.mock('../../src/instance/fleetBackup', async (o) => (await import('./switch-harness')).fleetBackupMock(await o()));
vi.mock('../../src/instance/fleetJoin', async (o) => (await import('./switch-harness')).fleetJoinMock(await o()));
vi.mock('../../src/instance/fleetReplica', async (o) => (await import('./switch-harness')).fleetReplicaMock(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./switch-harness')).appHookMock(await o()));
vi.mock('../../src/instance/backupCheck', async (o) => (await import('./switch-harness')).backupCheckMock(await o()));
vi.mock('../../src/env/manager', async (o) => (await import('./switch-harness')).envMock(await o()));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./switch-harness')).capsMock(await o()));

import * as fs from 'fs';
import * as path from 'path';
import { moveOutByFile } from '../../src/instance/fleetMove';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { fake, freshDb, h, mainFixture, resetHarness, stored, writeRegistry } from './switch-harness';

const FILE = 'pre-move-2026-10-28T12-00-00-000Z.dump';
const DIR = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const S_FILE = `The backup ${FILE} is ready and is downloading. Upload it in the other machine's manager (Upload a backup in the bot's Database window), then restore it there with the bot in Maintenance or Off. This bot stays stopped here, with its database login blocked, until you Cancel the move.`;

beforeEach(() => {
  resetHarness();
  releaseFleetBackupBusy('a');
  fake.dbs['a-pg'] = freshDb();
  writeRegistry({ a: mainFixture() });
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('O7 Move out by file', () => {
  it('F1: the pre-move dump, the file mark, the app stopped', async () => {
    const r = await moveOutByFile('a');
    expect(r).toMatchObject({ success: true, text: S_FILE, file: FILE });
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'file', file: FILE, phase: 'done' });
    expect(h.events.filter(e => e.startsWith('dump:') || e.startsWith('stop-bot'))).toEqual(['dump:pre-move-', 'stop-bot:move-out']);
  });
  it('F2: held stopped asks with "move"; held unknown refuses', async () => {
    h.proof = { ok: true, state: 'maintenance', enforcement: 'database', botConfirmed: true, held: { state: 'stopped' } };
    expect(await moveOutByFile('a')).toMatchObject({ needsConfirm: true, text: 'The bot was stopped without confirming that it saved what it held. Whatever it had not saved was lost at that stop, not by this move, which loses nothing more. Make the backup anyway?' });
    h.proof = { ok: true, state: 'maintenance', enforcement: 'database', botConfirmed: true, held: { state: 'unknown' } };
    expect((await moveOutByFile('a')).text).toBe('The bot could not confirm that it saved every change it holds, so the move was refused and nothing was changed. Choose Maintenance again; the bot answers whether its changes are saved.');
    expect(h.events).not.toContain('dump:pre-move-');
  });
  it('F3: the dump fails', async () => {
    h.dump = { success: false, error: 'pg_dump died' };
    expect((await moveOutByFile('a')).text).toBe('The dump failed (pg_dump died), so nothing was changed');
  });
  it('F4: the mark write throws: the file kept', async () => {
    h.failSwitchWrite = 'ENOSPC';
    expect((await moveOutByFile('a')).text).toBe(`The move could not be recorded (ENOSPC); the dump ${FILE} was kept and nothing else was changed`);
    expect(h.events).not.toContain('stop-bot:move-out');
  });
  it('F5: the app stop fails: the mark set, S-FILE + MV-STOPFAIL', async () => {
    h.stop = { success: false, error: 'compose stop timed out' };
    const r = await moveOutByFile('a');
    expect(r.text).toBe(`${S_FILE} The bot here did not stop (compose stop timed out); stop it, then press Rejoin as a copy.`);
    expect(stored('a').fleetDb.handover.mode).toBe('file');
  });
  it('F14: a restore notice, or the read-only layer', async () => {
    h.memoryNotice = 'r.dump';
    expect((await moveOutByFile('a')).text).toMatch(/^A restore of r\.dump has not finished cleanly \(its notice is on the Database window\), so the move was refused and nothing was changed/);
    h.memoryNotice = null;
    h.fence = { ok: false, cls: 'other', error: 'timeout' };
    expect((await moveOutByFile('a')).text).toBe("The manager could not read whether the bot's database is READ-ONLY (timeout), so the move was refused and nothing was changed");
    expect(h.events).not.toContain('dump:pre-move-');
  });
});

describe('F13: a .tmp left in the backups folder', () => {
  const DIR2 = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
  const left = () => fs.readdirSync(DIR2);

  it('F13: a .tmp a crash left is deleted at the next start; a finished dump stays', async () => {
    const fb = await import('../../src/instance/fleetBackup');
    fs.writeFileSync(path.join(DIR2, 'moved-2026-10-30T10-00-00-000Z.dump.tmp'), 'PGDMP part');
    fs.writeFileSync(path.join(DIR2, 'moved-2026-10-29T10-00-00-000Z.dump'), 'PGDMP whole');
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as unknown as typeof setInterval);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      fb.startFleetBackupScheduler();
    } finally {
      spy.mockRestore();
      fb.stopFleetBackupScheduler();
      log.mockRestore();
    }
    expect(left()).toEqual(['moved-2026-10-29T10-00-00-000Z.dump']);
  });
});
