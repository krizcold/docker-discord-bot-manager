import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm58-tick-'));
  process.env.DATA_DIR = dir;
  return { dir, url: 'postgresql://app:pw@bot-a-postgres:5432/app', removed: [] as string[] };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm2-docker')).childProcessMock(await importOriginal()));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const nodePath = require('path') as typeof import('path');
  const unlinkSync = (p: any) => { h.removed.push(nodePath.basename(String(p))); return real.unlinkSync(p); };
  const rmSync = (p: any, o?: any) => { h.removed.push(nodePath.basename(String(p))); return real.rmSync(p, o); };
  return { ...real, unlinkSync, rmSync, default: { ...real, unlinkSync, rmSync } };
});
vi.mock('../../src/config/appCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/appCapabilities')>()),
  findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }),
}));
vi.mock('../../src/env/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/env/manager')>()),
  getEnvVars: () => ({ DATABASE_URL: h.url }),
  getEnvVarsWithStatus: () => ({ vars: { DATABASE_URL: h.url }, undecryptable: [], corrupt: false }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));

import * as fs from 'fs';
import * as path from 'path';
import { resetDocker } from './nm2-docker';
import { fenceOwners } from './fence-fake';
import { PRIMARY, REPLICA, seedBot, clearRegistry, dumps, dumpsDir, files, putDump, stampText, restartedManager, startedWithTick, tickOnce, localAt, setNow, realNow } from './nm2-harness';

const NOW = localAt(10, 30);
const H = 3_600_000;
const D = 24 * H;
const copyHourly = (ago: number) => `copy-hourly-${stampText(NOW - ago)}.dump`;
const pastKeep = (lines: string[]) => lines.filter(l => l.includes('past its keep'));

async function ready() {
  const fb = await restartedManager();
  const tick = startedWithTick(fb);
  return { fb, tick, run: () => tickOnce(fb, tick) };
}

beforeEach(() => {
  setNow(NOW);
  resetDocker();
  fenceOwners.clear();
  h.removed.length = 0;
  fs.rmSync(path.join(h.dir, 'backups'), { recursive: true, force: true });
  clearRegistry();
});
afterEach(() => { realNow(); });
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('NM58: the hourly pass trims the family this machine does not back up', () => {
  it('7 a machine holding only the main deletes the copy dumps past keep, .dump before .json, once per hour slot', async () => {
    const old = [3, 4, 5].map(d => copyHourly(d * D));
    old.forEach(f => putDump(f));
    putDump(`hourly-${stampText(NOW - H)}.dump`);
    seedBot({ fleetDb: PRIMARY });
    const { run } = await ready();
    const lines = await run();
    for (const f of old) {
      expect(files()).not.toContain(f);
      expect(files()).not.toContain(`${f}.json`);
      expect(h.removed.indexOf(f)).toBeGreaterThanOrEqual(0);
      expect(h.removed.indexOf(f)).toBeLessThan(h.removed.indexOf(`${f}.json`));
    }
    expect(pastKeep(lines)).toEqual([`[FleetBackup] Deleted backups of Bot a's live copy, which this machine does not back up now, each past its keep: ${[...old].sort().join(', ')}`]);

    const later = copyHourly(6 * D);
    putDump(later);
    setNow(NOW + 20 * 60_000);
    expect(pastKeep(await run())).toEqual([]);
    expect(dumps()).toContain(later);

    setNow(NOW + H);
    expect(pastKeep(await run())).toHaveLength(1);
    expect(dumps()).not.toContain(later);
  });

  it('7 with backups off nothing is deleted', async () => {
    const old = [3, 4].map(d => copyHourly(d * D));
    old.forEach(f => putDump(f));
    putDump(`hourly-${stampText(NOW - H)}.dump`);
    seedBot({ fleetDb: PRIMARY, fleetBackup: { enabled: false, hour: 4 } });
    const { run } = await ready();
    expect(pastKeep(await run())).toEqual([]);
    expect(dumps()).toEqual(expect.arrayContaining(old));
  });

  it('7 a bot whose backup slot is held is not trimmed until the slot is free, in the same hour', async () => {
    const old = copyHourly(3 * D);
    putDump(old);
    putDump(`hourly-${stampText(NOW - H)}.dump`);
    seedBot({ fleetDb: PRIMARY });
    const { run } = await ready();
    const guards = await import('../../src/instance/fleetBackupGuards');
    expect(guards.claimFleetBackupBusy('a')).toBe(true);
    await run();
    expect(dumps()).toContain(old);
    guards.releaseFleetBackupBusy('a');
    await run();
    expect(dumps()).not.toContain(old);
  });

  it('the pass keeps the copy\'s last good while the main has none on disk, and the dump a failed restore names', async () => {
    const plain = copyHourly(3 * D);
    const named = copyHourly(4 * D);
    const good = copyHourly(5 * D);
    [plain, named, good].forEach(f => putDump(f));
    putDump(`hourly-${stampText(NOW - H)}.dump`);
    seedBot({
      fleetDb: PRIMARY,
      fleetBackupTests: { copy: { lastGood: good }, main: { lastGood: `hourly-${stampText(NOW - 10 * D)}.dump` } },
      fleetRestoreError: { file: named, text: 'Restore of x failed', at: new Date(NOW - D).toISOString(), doubt: true },
    });
    const { run } = await ready();
    expect(pastKeep(await run())).toEqual([`[FleetBackup] Deleted backups of Bot a's live copy, which this machine does not back up now, each past its keep: ${plain}`]);
    expect(dumps()).toEqual(expect.arrayContaining([named, good]));
  });

  it('the pass deletes the copy\'s last good once the main has a last good on disk', async () => {
    const good = copyHourly(5 * D);
    const mainGood = `hourly-${stampText(NOW - H)}.dump`;
    putDump(good);
    putDump(mainGood);
    seedBot({ fleetDb: PRIMARY, fleetBackupTests: { copy: { lastGood: good }, main: { lastGood: mainGood } } });
    const { run } = await ready();
    await run();
    expect(dumps()).not.toContain(good);
  });

  it('the pass logs no deletion when nothing of the other family is past its keep', async () => {
    const young = copyHourly(2 * H);
    putDump(young);
    putDump(`hourly-${stampText(NOW - H)}.dump`);
    seedBot({ fleetDb: PRIMARY });
    const { run } = await ready();
    const lines = await run();
    expect(lines.filter(l => l.includes('Deleted backups of'))).toEqual([]);
    expect(dumps()).toContain(young);
  });

  it('a copy dump dated ahead of the clock keeps every copy dump, with a line that says why', async () => {
    const old = [3, 4].map(d => copyHourly(d * D));
    old.forEach(f => putDump(f));
    putDump(copyHourly(-2 * H));
    putDump(`hourly-${stampText(NOW - H)}.dump`);
    seedBot({ fleetDb: PRIMARY });
    const { run } = await ready();
    const lines = await run();
    expect(lines).toContain(`[FleetBackup] Kept every backup of Bot a's live copy: a backup is dated ahead of the clock, so the clock may have stepped back`);
    expect(pastKeep(lines)).toEqual([]);
    expect(dumps()).toEqual(expect.arrayContaining(old));
  });

  it('a backup folder that cannot be read deletes nothing and logs one line that says why', async () => {
    fs.mkdirSync(path.dirname(dumpsDir()), { recursive: true });
    fs.writeFileSync(dumpsDir(), 'not a folder');
    seedBot({ fleetDb: PRIMARY });
    const { run } = await ready();
    const lines = await run();
    expect(lines.filter(l => l.startsWith(`[FleetBackup] Kept every backup of Bot a's live copy: The backup folder for a could not be read: ENOTDIR`))).toHaveLength(1);
    expect(pastKeep(lines)).toEqual([]);
  });

  it('a machine holding both databases trims neither under the rules for a database it does not back up', async () => {
    const old = [3, 4].map(d => copyHourly(d * D));
    old.forEach(f => putDump(f));
    putDump(`hourly-${stampText(NOW - H)}.dump`);
    seedBot({ fleetDb: PRIMARY, fleetDbReplica: { ...REPLICA, user: undefined } });
    const { run } = await ready();
    expect(pastKeep(await run())).toEqual([]);
    expect(dumps()).toEqual(expect.arrayContaining(old));
  });

  it('a machine holding no database for the bot deletes nothing', async () => {
    const old = [`hourly-${stampText(NOW - 3 * D)}.dump`, copyHourly(4 * D), copyHourly(3 * D)];
    old.forEach(f => putDump(f));
    seedBot({});
    const { run } = await ready();
    expect(pastKeep(await run())).toEqual([]);
    expect(dumps()).toEqual([...old].sort());
  });
});
