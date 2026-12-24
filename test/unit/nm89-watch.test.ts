import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm89-watch-'));
  process.env.DATA_DIR = dir;
  return {
    dir, app: true as boolean | null, volume: 'exists' as 'exists' | 'absent' | 'unknown', starts: [] as Array<string | null>, startError: null as string | null,
    state: 'stopped' as 'running' | 'stopped' | 'restarting' | null, ready: true, sent: [] as string[], url: 'postgresql://app:pw@bot-a-postgres:5432/app',
  };
});

vi.mock('child_process', async (importOriginal) => (await import('./nm2-docker')).childProcessMock(await importOriginal()));
vi.mock('../../src/config/appCapabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/appCapabilities')>()),
  findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } }, hooks: {} }),
}));
vi.mock('../../src/env/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/env/manager')>()),
  getEnvVars: () => ({ DATABASE_URL: h.url }),
  getEnvVarsWithStatus: () => ({ vars: { DATABASE_URL: h.url }, undecryptable: [], corrupt: false }),
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => {} }));
vi.mock('../../src/docker/dockerClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/docker/dockerClient')>()),
  volumeState: () => h.volume,
}));
vi.mock('../../src/instance/dbLogin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/dbLogin')>()),
  sidecarState: async () => h.state,
}));
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  hasAppHooks: () => true,
  callAppHook: async (_i: unknown, _a: string, _m: string, body: { text: string }) => { h.sent.push(body.text); return { ok: true, status: 200, body: {} }; },
}));
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    appContainerRunning: async () => h.app,
    databaseReady: async () => h.ready,
    startFleetDbSidecar: async (id: string) => {
      h.starts.push(real.isBotBusy(id));
      if (h.startError) return { success: false, error: h.startError };
      h.state = 'running';
      docker.running['bot-a-postgres'] = true;
      return { success: true };
    },
  };
});

import * as fs from 'fs';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetBackupGuards from '../../src/instance/fleetBackupGuards';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { fleetBackupBadges, backupStatusLines } from '../../src/cli/tui/dbtext';
import { docker, resetDocker, callsWith } from './nm2-docker';
import { clearRegistry, dumps, files, localAt, PRIMARY, putDump, realNow, REPLICA, restartedManager, seedBot, setNow, stampText, startedWithTick, stored, tickOnce } from './nm2-harness';

const NOW = localAt(12, 20);
const MIN = 60_000;
type Fb = typeof import('../../src/instance/fleetBackup');
let fb: Fb;
let tick: () => void;

beforeEach(async () => {
  resetDocker();
  Object.assign(h, { app: true, volume: 'exists', starts: [], startError: null, state: 'stopped', ready: true, sent: [], url: 'postgresql://app:pw@bot-a-postgres:5432/app' });
  clearRegistry();
  fs.rmSync(`${h.dir}/backups`, { recursive: true, force: true });
  setNow(NOW);
  docker.running['bot-a-postgres'] = false;
  docker.restoredCounts = { '"public"."t"': 3 };
  fb = await restartedManager();
  tick = startedWithTick(fb);
});
afterEach(() => { realNow(); vi.restoreAllMocks(); });
afterAll(() => fs.rmSync(h.dir, { recursive: true, force: true }));

const at = async (ms: number) => { setNow(NOW + ms); await tickOnce(fb, tick); };

describe('NM89 M9: a stopped database under a running bot', () => {
  it('is started after a minute, under its own operation', async () => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    expect(h.starts).toEqual([]);
    await at(MIN);
    expect(h.starts).toEqual(['database-start']);
    await at(2 * MIN);
    expect(h.starts).toHaveLength(1);
    expect(h.sent).toEqual([]);
  });

  it('a start that fails tells the owner once and the Database screen, and is tried again after ten minutes', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.startError = 'port 5432 is in use';
    await at(0);
    await at(MIN);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('port 5432 is in use');
    expect(stored().fleetBackupAlerts['main:down']).toMatchObject({ kind: 'down', dm: 'sent' });
    await at(2 * MIN);
    expect(h.starts).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    const status: any = fb.fleetBackupStatus((await import('../../src/docker/containerManager')).getBot('a')!);
    expect(status.main.down).toMatchObject({ error: 'port 5432 is in use' });
    const lines = backupStatusLines(status.main, String).map(l => l.text).join('\n');
    expect(lines).toContain('port 5432 is in use');
    expect(lines).not.toContain('nothing can change in it');
    expect(fleetBackupBadges(status).map(b => b.text)).toContain('Database down');
    await at(12 * MIN);
    expect(h.starts).toHaveLength(2);
    h.startError = null;
    await at(23 * MIN);
    expect(h.starts).toHaveLength(3);
    expect(stored().fleetBackupAlerts ?? {}).not.toHaveProperty('main:down');
  });

  it('a missing volume is never made anew: the start is refused and the alert says so', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.volume = 'absent';
    await at(0);
    await at(MIN);
    expect(h.starts).toEqual([]);
    expect(h.sent[0]).toContain('bot-a-pgdata');
  });

  it('a database that keeps restarting is reported, and stays reported between two restarts', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.state = 'restarting';
    h.startError = 'database did not become ready within 30 seconds';
    await at(0);
    await at(MIN);
    expect(h.sent).toHaveLength(1);
    h.state = 'running';
    h.ready = false;
    await at(2 * MIN);
    expect(stored().fleetBackupAlerts['main:down']).toBeTruthy();
    h.ready = true;
    await at(3 * MIN);
    expect(stored().fleetBackupAlerts ?? {}).not.toHaveProperty('main:down');
  });

  const settled = (state: string) => ({ maintenance: { state, message: '', orderedAt: '2026-10-28T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance' } });
  it.each<[string, Record<string, unknown>, (() => void)?]>([
    ['Maintenance', settled('maintenance')],
    ['Off', settled('off')],
    ['a change to Running that is not confirmed', { maintenance: { ...settled('running').maintenance, settled: false } }],
    ['a lane that was cut short', { lane: { op: 'update', wasRunning: true, startedAt: 'x', interrupted: true } }],
    ['a lane that stopped the bot', { laneStoppedAt: '2026-10-28T00:00:00.000Z' }],
    ['a migration', { migrate: { to: 'postgres', phase: 'waiting' } }],
    ['a kept-data operation', { keptOp: { op: 'new-start', set: 's', stamp: 's', parts: ['db'], sharers: [], step: 'db-out' } }],
    ['a hand-over', { fleetDb: { ...PRIMARY, handover: { mode: 'stream', phase: 'stopped', at: 'x' } } }],
    ['a receive', { fleetDb: { ...PRIMARY, receive: { startedAt: 'x', expiresAt: 'x' } } }],
    ['a replaced main', { fleetDb: { ...PRIMARY, replacedBy: { machine: 'm', generation: 2, at: 'x' } } }],
    ['a retire', { fleetDb: { ...PRIMARY, retiringAt: 'x' } }],
    ['a stopped app', {}, () => { h.app = false; }],
    ['docker not saying whether the app runs', {}, () => { h.app = null; }],
    ['docker not saying whether the database runs', {}, () => { h.state = null; }],
    ['a Database URL that names another database', {}, () => { h.url = 'postgresql://app:pw@elsewhere:5432/app'; }],
    ['a backup slot in use', {}, () => { fleetBackupGuardsNow.claimFleetBackupBusy('a'); }],
  ])('is left alone under %s', async (_name, record, setup) => {
    seedBot({ fleetDb: PRIMARY, ...record });
    fleetBackupGuardsNow = await import('../../src/instance/fleetBackupGuards');
    setup?.();
    await at(0);
    await at(MIN);
    await at(2 * MIN);
    fleetBackupGuardsNow.releaseFleetBackupBusy('a');
    expect(h.starts).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('is left alone while an operation runs on the bot', async () => {
    seedBot({ fleetDb: PRIMARY });
    const cm = await import('../../src/docker/containerManager');
    let release = () => {};
    const op = cm.withExternalBotOp('a', 'restart', () => new Promise<void>(r => { release = r; }));
    await at(0);
    await at(MIN);
    expect(h.starts).toEqual([]);
    release();
    await op;
    await at(2 * MIN);
    expect(h.starts).toEqual([]);
    await at(3 * MIN);
    expect(h.starts).toHaveLength(1);
  });

  it('is left alone while a database operation holds the bot, and is started after it ends', async () => {
    seedBot({ fleetDb: PRIMARY });
    const cm = await import('../../src/docker/containerManager');
    cm.holdForDatabaseLane(['a'], 'A database restore');
    await at(0);
    await at(MIN);
    await at(2 * MIN);
    expect(h.starts).toEqual([]);
    cm.releaseDatabaseLane(['a']);
    await at(3 * MIN);
    await at(4 * MIN);
    expect(h.starts).toEqual(['database-start']);
  });

  it('is left alone while the migration of another bot on the same database is open', async () => {
    seedBot({ fleetDb: PRIMARY });
    seedBot({ migrate: { to: 'postgres', phase: 'waiting', sharers: ['a'] } }, 'b');
    await at(0);
    await at(MIN);
    await at(2 * MIN);
    expect(h.starts).toEqual([]);
  });

  it('is left alone when another operation takes the backup slot just before the start, and the slot stays taken', async () => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    const cm = await import('../../src/docker/containerManager');
    const guards = await import('../../src/instance/fleetBackupGuards');
    let taken = false;
    vi.spyOn(cm, 'appContainerRunning').mockImplementation(async () => {
      if (!taken) taken = guards.claimFleetBackupBusy('a');
      return true;
    });
    await at(MIN);
    expect(taken).toBe(true);
    expect(h.starts).toEqual([]);
    expect(guards.isFleetBackupBusy('a')).toBe(true);
    guards.releaseFleetBackupBusy('a');
  });

  it('is left alone when the bot stops just before the start', async () => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    const cm = await import('../../src/docker/containerManager');
    let reads = 0;
    vi.spyOn(cm, 'appContainerRunning').mockImplementation(async () => ++reads === 1);
    await at(MIN);
    expect(h.starts).toEqual([]);
    expect(reads).toBe(2);
  });

  it.each([
    ['runs again', 'running'],
    ['is in a state docker does not say', null],
  ] as const)('is not started when it %s just before the start', async (_name, later) => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    const cm = await import('../../src/docker/containerManager');
    let reads = 0;
    vi.spyOn(cm, 'appContainerRunning').mockImplementation(async () => {
      if (++reads === 2) h.state = later;
      return true;
    });
    await at(MIN);
    expect(reads).toBe(2);
    expect(h.starts).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('is not started while docker does not say whether its volume exists, and the alert says so', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.volume = 'unknown';
    await at(0);
    await at(MIN);
    expect(h.starts).toEqual([]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('could not start it: docker did not say whether its volume bot-a-pgdata exists. It tries again every 10 minutes');
  });

  it.each([
    ['was started', null, 'its database was stopped while the bot ran; the manager started it'],
    ['could not be started', 'port 5432 is in use', 'its database is stopped while the bot runs, and it could not be started: port 5432 is in use'],
  ])('the log says that it %s', async (_name, startError, line) => {
    seedBot({ fleetDb: PRIMARY });
    h.startError = startError;
    await at(0);
    setNow(NOW + MIN);
    expect(await tickOnce(fb, tick)).toContain(`[Database] Bot a: ${line}`);
  });

  it('a start that fails without a reason still tells the owner', async () => {
    seedBot({ fleetDb: PRIMARY });
    const cm = await import('../../src/docker/containerManager');
    vi.spyOn(cm, 'startFleetDbSidecar').mockResolvedValue({ success: false });
    await at(0);
    await at(MIN);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('could not start it: no reason given. It tries again every 10 minutes');
  });

  const shownDown = async () => (fb.fleetBackupStatus((await import('../../src/docker/containerManager')).getBot('a')!) as any).main.down;

  it('choosing Off after a start that failed ends the alert and the line on the Database screen', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.startError = 'port 5432 is in use';
    await at(0);
    await at(MIN);
    expect(stored().fleetBackupAlerts['main:down']).toBeTruthy();
    expect(await shownDown()).toMatchObject({ error: 'port 5432 is in use' });
    seedBot({ ...stored(), ...settled('off') });
    await at(2 * MIN);
    expect(stored().fleetBackupAlerts ?? {}).not.toHaveProperty('main:down');
    expect(await shownDown()).toBeNull();
  });

  it('the minute starts again after an operation that began while it ran', async () => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    const cm = await import('../../src/docker/containerManager');
    let release = () => {};
    const op = cm.withExternalBotOp('a', 'restart', () => new Promise<void>(r => { release = r; }));
    await at(MIN);
    release();
    await op;
    await at(2 * MIN);
    expect(h.starts).toEqual([]);
    await at(3 * MIN);
    expect(h.starts).toEqual(['database-start']);
  });

  it('is not shown as down, and no minute starts, while docker does not say whether it runs', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.state = null;
    await at(0);
    expect(await shownDown()).toBeNull();
    h.state = 'stopped';
    await at(MIN);
    expect(h.starts).toEqual([]);
    expect(await shownDown()).toMatchObject({ error: null });
  });

  it.each<[string, boolean | null, string[]]>([
    ['starts again after the app was stopped', false, []],
    ['goes on after docker did not say whether the app runs', null, ['database-start']],
  ])('the minute %s', async (_name, app, starts) => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    h.app = app;
    await at(MIN);
    expect(h.starts).toEqual([]);
    h.app = true;
    await at(2 * MIN);
    expect(h.starts).toEqual(starts);
  });

  it('is not started before the minute is over', async () => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    await at(MIN - 1);
    expect(h.starts).toEqual([]);
  });

  it('the next try after a start that failed comes at ten minutes exactly', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.startError = 'port 5432 is in use';
    await at(0);
    await at(MIN);
    await at(11 * MIN - 1);
    expect(h.starts).toHaveLength(1);
    await at(11 * MIN);
    expect(h.starts).toHaveLength(2);
  });

  it('an operation that begins during the check gives no alert, and the database is started after it', async () => {
    seedBot({ fleetDb: PRIMARY });
    await at(0);
    const cm = await import('../../src/docker/containerManager');
    let release = () => {};
    let op: Promise<void> | undefined;
    vi.spyOn(cm, 'appContainerRunning').mockImplementation(async () => {
      op ??= cm.withExternalBotOp('a', 'restart', () => new Promise<void>(r => { release = r; }));
      return true;
    });
    await at(MIN);
    expect(op).toBeDefined();
    expect(h.starts).toEqual([]);
    expect(h.sent).toEqual([]);
    release();
    await op;
    await at(2 * MIN);
    expect(h.starts).toEqual(['database-start']);
  });

  it('a manager restart keeps the alert of a database that is down, and the owner is not told twice', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.startError = 'port 5432 is in use';
    await at(0);
    await at(MIN);
    const before = stored().fleetBackupAlerts['main:down'];
    expect(before).toMatchObject({ dm: 'sent' });
    expect(h.sent).toHaveLength(1);
    fb = await restartedManager();
    tick = startedWithTick(fb);
    await at(2 * MIN);
    expect(h.starts).toHaveLength(1);
    expect(stored().fleetBackupAlerts?.['main:down']).toEqual(before);
    await at(3 * MIN);
    expect(h.starts).toHaveLength(2);
    expect(h.sent).toHaveLength(1);
    expect(stored().fleetBackupAlerts['main:down']).toMatchObject({ kind: 'down', since: before.since, dm: 'sent' });
  });

  it('a tick during a shutdown leaves the line about the database on the screen', async () => {
    seedBot({ fleetDb: PRIMARY });
    h.startError = 'port 5432 is in use';
    await at(0);
    await at(MIN);
    expect(await shownDown()).toMatchObject({ error: 'port 5432 is in use' });
    const cm = await import('../../src/docker/containerManager');
    vi.spyOn(cm, 'isShuttingDown').mockReturnValue(true);
    await at(2 * MIN);
    expect(await shownDown()).toMatchObject({ since: NOW, error: 'port 5432 is in use' });
    expect(h.starts).toHaveLength(1);
  });

  it('the copy is not shown as down when the main is', async () => {
    seedBot({ fleetDb: PRIMARY, fleetDbReplica: REPLICA });
    docker.running['bot-a-replica'] = false;
    h.startError = 'port 5432 is in use';
    await at(0);
    await at(MIN);
    const status: any = fb.fleetBackupStatus((await import('../../src/docker/containerManager')).getBot('a')!);
    expect(status.main.down).toMatchObject({ error: 'port 5432 is in use' });
    expect(status.copy).toMatchObject({ family: 'copy', down: null });
  });
});
let fleetBackupGuardsNow: typeof fleetBackupGuards;

describe('NM89 M11: back up now', () => {
  const now = () => (fb as any).backupNow('a');
  beforeEach(() => {
    docker.running['bot-a-postgres'] = true;
    h.state = 'running';
  });

  it('makes a normal hourly dump with its counts file, also when this hour already has one', async () => {
    seedBot({ fleetDb: PRIMARY });
    putDump(`daily-${stampText(localAt(4, 1))}.dump`);
    putDump(`hourly-${stampText(localAt(12, 1))}.dump`);
    expect(await now()).toEqual({ success: true, file: `hourly-${stampText(NOW)}.dump` });
    expect(files()).toContain(`hourly-${stampText(NOW)}.dump.json`);
    expect(fleetBackupGuards.busy.has('a')).toBe(false);
  });

  it('is the daily backup when today has none yet', async () => {
    seedBot({ fleetDb: PRIMARY });
    expect(await now()).toEqual({ success: true, file: `daily-${stampText(NOW)}.dump` });
  });

  it('works with the schedule off, and then deletes nothing', async () => {
    seedBot({ fleetDb: PRIMARY, fleetBackup: { enabled: false, hour: 4 } });
    const old = `hourly-${stampText(NOW - 80 * 3_600_000)}.dump`;
    putDump(old);
    expect((await now()).success).toBe(true);
    expect(dumps()).toContain(old);
  });

  it.each([
    ['the new database a restore made is empty', { aside: true, asWas: { dump: null, file: 'x.dump', kept: 'old-volume' } }, 'aside', /until a dump is restored into the new database/],
    ['the notice of the restore into it stands', { asWas: { dump: null, file: 'x.dump', kept: 'old-volume' } }, 'notice', /while the notice of the last restore stands: restore a dump again, or dismiss the notice/],
    ['that notice names no earlier database', { asWas: { dump: null, file: 'x.dump', partial: 'old-volume' } }, 'notice', /while the notice of the last restore stands: restore a dump again, or dismiss the notice/],
  ])('neither the schedule nor the button dumps or deletes while %s', async (_name, extra, skip, why) => {
    seedBot({ fleetDb: PRIMARY, fleetDbReplica: undefined, fleetRestoreError: { file: 'x.dump', text: 't', at: new Date(NOW).toISOString(), doubt: true, ...extra } });
    const old = [70, 60, 50].map(hours => `hourly-${stampText(NOW - hours * 3_600_000)}.dump`);
    for (const f of old) putDump(f);
    await tickOnce(fb, tick);
    const refused: any = await now();
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(why);
    expect(refused.error).toMatch(/No backup was made$/);
    expect(callsWith('pg_dump')).toEqual([]);
    expect(dumps()).toEqual([...old].sort());
    const status: any = fb.fleetBackupStatus((await import('../../src/docker/containerManager')).getBot('a')!);
    expect(status.main).toMatchObject({ skip, lastFile: old[2] });
    expect(backupStatusLines(status.main, String).map(l => l.text).join(' ')).toMatch(why);
  });

  it('a failed one says why and leaves the hour to the schedule', async () => {
    seedBot({ fleetDb: PRIMARY });
    docker.dumps.push({ code: 1, stderr: 'pg_dump: error: connection lost' });
    const r = await now();
    expect(r.success).toBe(false);
    expect(r.error).toContain('connection lost');
    expect(dumps()).toEqual([]);
    await tickOnce(fb, tick);
    expect(dumps()).toHaveLength(1);
  });

  it('refuses beside another backup, on a stopped database, out of scope and with no database', async () => {
    seedBot({ fleetDb: PRIMARY });
    const guards = await import('../../src/instance/fleetBackupGuards');
    guards.claimFleetBackupBusy('a');
    expect((await now()).error).toMatch(/already runs|in progress/);
    guards.releaseFleetBackupBusy('a');
    docker.running['bot-a-postgres'] = false;
    expect((await now()).error).toMatch(/not running/);
    docker.running['bot-a-postgres'] = true;
    h.url = 'postgresql://app:pw@elsewhere:5432/app';
    expect((await now()).error).toMatch(/does not point at/);
    clearRegistry();
    seedBot({});
    expect((await now()).error).toMatch(/no database/);
    expect(callsWith('pg_dump')).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a seed of the copy runs', { fleetDbReplica: REPLICA, fleetDbReplicaSeed: { purpose: 'reseed-standby', phase: 'seeding', startedAt: NOW, updatedAt: NOW } }, 'A seed of this copy is running; its backups start after it finishes'],
    ['a Start on a new database is open', { fleetDb: PRIMARY, keptOp: { op: 'new-start', set: 's', stamp: 's', parts: ['db'], sharers: [], step: 'db-out' } }, "This bot's Start on a new database or Put back did not finish; finish it on the Database screen first"],
  ])('says why it is refused while %s', async (_name, record, reason) => {
    seedBot(record);
    expect(await now()).toEqual({ success: false, error: `${reason}. No backup was made` });
    expect(callsWith('pg_dump')).toEqual([]);
  });

  it('is refused while the manager shuts down, and starts no dump', async () => {
    seedBot({ fleetDb: PRIMARY });
    const cm = await import('../../src/docker/containerManager');
    vi.spyOn(cm, 'isShuttingDown').mockReturnValue(true);
    expect(await now()).toEqual({ success: false, error: 'The manager is shutting down, so this was refused and nothing was changed; retry once it is back up' });
    expect(callsWith('pg_dump')).toEqual([]);
  });

  it('says that a bot does not exist', async () => {
    seedBot({ fleetDb: PRIMARY });
    expect(await (fb as any).backupNow('gone')).toEqual({ success: false, error: 'Bot not found. No backup was made' });
  });

  it('holds the backup slot while it runs, and a second request is refused', async () => {
    seedBot({ fleetDb: PRIMARY });
    const guards = await import('../../src/instance/fleetBackupGuards');
    const first = now();
    const held = guards.isFleetBackupBusy('a');
    const second = await now();
    const done = await first;
    expect(held).toBe(true);
    expect(second).toEqual({ success: false, error: 'A backup, a restore or another operation on this database is in progress; wait for it to finish. No backup was made' });
    expect(done).toEqual({ success: true, file: `daily-${stampText(NOW)}.dump` });
    expect(guards.isFleetBackupBusy('a')).toBe(false);
  });

  it('a failed one leaves the hour to the schedule also when the schedule dumped in an earlier hour', async () => {
    seedBot({ fleetDb: PRIMARY });
    const daily = `daily-${stampText(NOW - 60 * MIN)}.dump`;
    await at(-60 * MIN);
    expect(dumps()).toEqual([daily]);
    setNow(NOW);
    docker.dumps.push({ code: 1, stderr: 'pg_dump: error: connection lost' });
    expect((await now()).success).toBe(false);
    expect(dumps()).toEqual([daily]);
    await tickOnce(fb, tick);
    expect(dumps()).toEqual([daily, `hourly-${stampText(NOW)}.dump`]);
  });

  it('dumps the live copy on a machine that holds one', async () => {
    seedBot({ fleetDbReplica: REPLICA });
    docker.running['bot-a-replica'] = true;
    expect((await now()).file).toMatch(/^copy-daily-/);
  });

  const postNow = async (id: string) => {
    const router: any = createBotRoutes({ clients: new Set() } as any);
    const layer = router.stack.find((l: any) => l.route?.path === '/:id/fleet-backups/now' && l.route.methods.post);
    const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
    await layer.route.stack.at(-1).handle({ params: { id }, query: {}, body: {} }, res);
    return res;
  };

  it('has a route', async () => {
    seedBot({ fleetDb: PRIMARY });
    const res = await postNow('a');
    expect(res.body).toMatchObject({ success: true, file: expect.stringMatching(/^daily-/) });
    expect(containerManager.getBot('a')).toBeTruthy();
  });

  it('the route answers 404 for a bot that does not exist', async () => {
    seedBot({ fleetDb: PRIMARY });
    const res = await postNow('gone');
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ success: false, error: 'Bot not found' });
  });

  it('the route answers 500 with the reason when the request fails', async () => {
    seedBot({ fleetDb: PRIMARY });
    vi.spyOn(containerManager, 'getBot').mockImplementation(() => { throw new Error('the registry could not be read'); });
    const res = await postNow('a');
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ success: false, error: 'Error: the registry could not be read' });
  });
});
