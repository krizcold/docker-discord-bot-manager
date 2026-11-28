// NM44: Running starts a bot that a hand-over, a move by file or Receive stopped. The real maintenance, fleetSwitch and
// fleetMove on the real registry; docker, psql and the bot's hook answer from switch-harness.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm44-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, onStop: null as (() => void) | null, join: { success: true, joinCode: '' } };
});

vi.mock('child_process', async (o) => (await import('./switch-harness')).childProcessMock(await o()));
vi.mock('../../src/instance/dbLogin', async (o) => {
  const s = await import('./switch-harness');
  return {
    ...s.dbLoginMock(await o()),
    openBotLogin: async () => { s.h.events.push('open'); if (s.h.open.ok) s.h.login = { inRecovery: false, canLogin: true, sessions: 0 }; return s.h.open; },
    blockBotLogin: async () => { s.h.events.push('block'); if (s.h.block.ok) s.h.login = { inRecovery: false, canLogin: false, sessions: 0 }; return s.h.block; },
  };
});
vi.mock('../../src/docker/containerManager', async (o) => {
  const s = await import('./switch-harness');
  const real = await o<typeof import('../../src/docker/containerManager')>();
  return {
    ...s.containerManagerMock(real),
    // The real lane's refusals, then the start docker answers.
    startBotInOp: async (id: string, op: string) => {
      const refused = real.startPreflightRefusal(id);
      if (refused) return refused;
      s.h.events.push(`start-bot:${op}`);
      if (s.h.start.success) s.h.app = true;
      return s.h.start;
    },
    stopBotInOp: async (_id: string, op: string) => {
      s.h.events.push(`stop-bot:${op}`);
      tmp.onStop?.();
      if (s.h.stop.success) s.h.app = false;
      return s.h.stop;
    },
  };
});
vi.mock('../../src/instance/fleetBackup', async (o) => (await import('./switch-harness')).fleetBackupMock(await o()));
vi.mock('../../src/instance/fleetJoin', async (o) => (await import('./switch-harness')).fleetJoinMock(await o()));
vi.mock('../../src/instance/fleetReplica', async (o) => (await import('./switch-harness')).fleetReplicaMock(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./switch-harness')).appHookMock(await o()));
vi.mock('../../src/instance/backupCheck', async (o) => (await import('./switch-harness')).backupCheckMock(await o()));
vi.mock('../../src/env/manager', async (o) => (await import('./switch-harness')).envMock(await o()));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./switch-harness')).capsMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => ({
  ...(await o<typeof import('../../src/instance/fleetReplication')>()),
  getJoinCode: async () => tmp.join,
  provisionManagedRoles: async () => ({ ok: true, wrote: [] }),
}));

import * as fs from 'fs';
import * as path from 'path';
import { encodeJoinCode, encodeMoveCode } from '../../src/config/joinCode';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { moveOutByFile, push, receive, stopReceive } from '../../src/instance/fleetMove';
import { cancelHandOver, handOver, resetSwitchState, runAgain, SWITCH_TIMING } from '../../src/instance/fleetSwitch';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { MAINTENANCE_TIMING, orderPlan, reconcileMaintenance, resetMaintenanceState, runMaintenanceOrder, runOrderInOp } from '../../src/instance/maintenance';
import { fake, fakeJoin, h, MAIN, mainFixture, registryFile, resetHarness, seedDbs, SETTLED, stored, writeRegistry } from './switch-harness';

const HERE = 'hoose Running on the State screen to start the bot here';
const OR_START = 'hoose Running on the State screen, then press Start on the bot screen if the bot is still stopped';
const DB_OPEN = { inRecovery: false, canLogin: true, sessions: 0 };
const mark = () => stored('a').laneStoppedAt;
const running = () => runMaintenanceOrder('a', 'running', '');
const starts = () => h.events.filter(e => e.startsWith('start-bot'));
const patchDb = (patch: Record<string, unknown>) => containerManager.updateInstanceFleetDbSwitch('a', patch as any);
const withAddress = () => { h.peer = () => ({ kind: 'in-recovery', systemId: '7001', gen: null } as any); };
const noAddress = () => { fake.dbs['a-pg'].addresses = []; };
const handedOver = async () => {
  const r = await handOver('a', 'slot_c');
  expect(r).toMatchObject({ success: true });
  expect(h.events).toContain('stop-bot:handover');
  expect(h.app).toBe(false);
};
const cancelled = async () => {
  withAddress();
  await handedOver();
  expect((await cancelHandOver('a')).text).toContain(HERE);
};
const expectStarted = async () => {
  const r = await running();
  expect(starts()).toEqual(['start-bot:maintenance']);
  expect(r).toMatchObject({ settled: true, text: expect.stringMatching(/^The bot is running normally: it started, its database login is restored,/) });
  expect(stored('a').maintenance).toMatchObject({ state: 'running', settled: true });
  expect(mark()).toBeUndefined();
};

beforeEach(() => {
  resetHarness();
  resetSwitchState();
  resetMaintenanceState();
  releaseFleetBackupBusy('a');
  seedDbs();
  Object.assign(SWITCH_TIMING, { catchUpMs: 60, pollMs: 5, replayWaitMs: 50 });
  Object.assign(MAINTENANCE_TIMING, { hookWaitMs: 20, hookWaitPauseMs: 1, hookWaitTryMs: 10, sessionPauseMs: 0 });
  tmp.onStop = null;
  tmp.join = { success: true, joinCode: encodeJoinCode(fakeJoin({ host: 'main.example', port: 5433 })) };
  writeRegistry({ a: mainFixture() });
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('NM44: each lane that promises the start', () => {
  it('hand over, Cancel, Running: the bot starts and the record settles', async () => {
    await cancelled();
    expect(mark()).toEqual(expect.any(String));
    await expectStarted();
  });

  it('hand over to a copy with no address, Cancel, Running', async () => {
    noAddress();
    await handedOver();
    expect((await cancelHandOver('a')).text).toContain(HERE);
    await expectStarted();
  });

  it('hand over to a copy with no address, Run the main here again, Running', async () => {
    noAddress();
    await handedOver();
    const layers = vi.spyOn(fleetBackup, 'fenceLayers').mockResolvedValue({ hba: false, readOnly: false } as any);
    const r = await runAgain('a', true);
    layers.mockRestore();
    expect(r).toMatchObject({ success: true, text: expect.stringContaining(`The bot's login stays blocked; c${HERE}. `) });
    await expectStarted();
  });

  it('move by file, Cancel, Running', async () => {
    await moveOutByFile('a');
    expect(h.events).toContain('stop-bot:move-out');
    expect(mark()).toEqual(expect.any(String));
    expect((await cancelHandOver('a', true)).text).toBe(`The move is cancelled; c${HERE}.`);
    await expectStarted();
  });

  it('Receive that stops the bot of an unfinished hand-over, Stop receiving, Cancel, Running', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...MAIN, handover: { mode: 'stream', slot: 'slot_c', machine: 'slot_c', generation: 4, phase: 'waiting', at: 'x' } } }) });
    h.sidecar['a-pg'] = false;
    expect(await receive('a')).toMatchObject({ success: true });
    expect(h.events).toContain('stop-bot:receive');
    expect(mark()).toEqual(expect.any(String));
    await stopReceive('a');
    expect((await cancelHandOver('a')).text).toContain(HERE);
    await expectStarted();
  });

  it('a push that did not finish never stopped the bot: Cancel, and Running leaves maintenance without a start', async () => {
    patchDb({ handover: { mode: 'push', machine: 'srv', host: 'srv', port: 5432, generation: 5, file: 'p.dump', phase: 'pushing', at: 'x' } });
    expect((await cancelHandOver('a', true, 'unread')).text).toContain(`first press Stop receiving on srv; then c${HERE}.`);
    const r = await running();
    expect(r.settled).toBe(true);
    expect(starts()).toEqual([]);
  });

  it('a resumed Hand over whose first press stopped the bot keeps the mark', async () => {
    withAddress();
    h.dbStop = { success: false, error: 'compose stop failed' };
    expect((await handOver('a', 'slot_c')).success).toBe(false);
    const first = mark();
    expect(first).toEqual(expect.any(String));
    h.dbStop = { success: true };
    expect((await handOver('a', 'slot_c')).success).toBe(true);
    expect(mark()).toBe(first);
    await cancelHandOver('a');
    await expectStarted();
  });
});

describe('NM44: the mark itself', () => {
  it('stands in the registry before the stop is sent', async () => {
    let atStop: unknown = 'no stop';
    tmp.onStop = () => { atStop = mark(); };
    await handedOver();
    expect(atStop).toEqual(expect.any(String));
  });

  it.each(['handover', 'move-out'])('%s: a mark that cannot be saved stops nothing, and the reply says so', async op => {
    const real = containerManager.updateInstanceFleetDbSwitch;
    const spy = vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(((id: string, p: any) => { if (p.laneStoppedAt) throw new Error('disk full'); return real(id, p); }) as any);
    const r = op === 'handover' ? await handOver('a', 'slot_c') : await moveOutByFile('a');
    spy.mockRestore();
    expect(r.text).toContain('did not stop (the manager could not record that it stops the bot: disk full)');
    expect(h.events.filter(e => e.startsWith('stop-bot'))).toEqual([]);
    expect(h.events).not.toContain('db-stop');
  });

  it('Receive: a mark that cannot be saved stops nothing, and the reply does not say a stop was sent', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...MAIN, handover: { mode: 'stream', slot: 'slot_c', machine: 'slot_c', generation: 4, phase: 'waiting', at: 'x' } } }) });
    h.sidecar['a-pg'] = false;
    h.failSwitchWrite = 'disk full';
    expect((await receive('a')).text).toBe('Receiving was refused and nothing was changed: the hand-over to slot_c did not finish, and the stop of the bot did not run (the manager could not record that it stops the bot: disk full). Press Receive a main again.');
    expect(h.events.filter(e => e.startsWith('stop-bot'))).toEqual([]);
  });

  it.each(['Bot is not running', 'Docker did not say whether the bot runs, so nothing was stopped'])('is taken back when no stop ran (%s)', async error => {
    h.stop = { success: false, error };
    await moveOutByFile('a');
    expect(h.events).toContain('stop-bot:move-out');
    expect(mark()).toBeUndefined();
  });

  it('an earlier mark stays when a later stop finds the bot already stopped', async () => {
    await cancelled();
    const first = mark();
    h.app = true;
    h.stop = { success: false, error: 'Bot is not running' };
    await moveOutByFile('a');
    expect(mark()).toBe(first);
  });

  it('Receive while docker does not say whether the bot runs stops it without a mark, and Cancel says to press Start', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...MAIN, handover: { mode: 'stream', slot: 'slot_c', machine: 'slot_c', generation: 4, phase: 'waiting', at: 'x' } } }) });
    h.sidecar['a-pg'] = false;
    h.app = null;
    let atStop: unknown = 'no stop';
    tmp.onStop = () => { atStop = mark(); };
    expect(await receive('a')).toMatchObject({ success: true });
    expect(atStop).toBeUndefined();
    expect(mark()).toBeUndefined();
    await stopReceive('a');
    expect((await cancelHandOver('a')).text).toContain(OR_START);
    expect((await running()).settled).toBe(true);
    expect(starts()).toEqual([]);
  });

  it('Receive while docker does not answer the stop either: nothing was stopped, no mark', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...MAIN, handover: { mode: 'stream', slot: 'slot_c', machine: 'slot_c', generation: 4, phase: 'waiting', at: 'x' } } }) });
    h.sidecar['a-pg'] = false;
    h.app = null;
    h.stop = { success: false, error: containerManager.STOP_UNSEEN };
    expect((await receive('a')).text).toContain('the stop of the bot did not run (Docker did not say');
    expect(mark()).toBeUndefined();
  });

  it('is not set on a bot that was already stopped, and Cancel does not promise that Running starts it', async () => {
    withAddress();
    h.app = false;
    expect((await handOver('a', 'slot_c')).success).toBe(true);
    expect(mark()).toBeUndefined();
    expect((await cancelHandOver('a')).text).toBe(`The hand-over is cancelled: this database runs again as the main, with the bot's login still blocked. C${OR_START}.`);
    const r = await running();
    expect(r).toEqual({ settled: true, text: "The state is Running, and the bot's database login is restored. The bot is stopped, so it takes the order when it next runs." });
    expect(starts()).toEqual([]);
  });

  it('an Off bot takes no mark; Cancel still promises the start, which Running from Off does', async () => {
    writeRegistry({ a: mainFixture({ maintenance: { ...SETTLED, state: 'off' } }) });
    await moveOutByFile('a');
    expect(mark()).toBeUndefined();
    expect((await cancelHandOver('a', true)).text).toBe(`The move is cancelled; c${HERE}.`);
    await expectStarted();
  });

  it('survives a manager restart between Cancel and Running', async () => {
    await cancelled();
    vi.resetModules();
    const fresh = await import('../../src/instance/maintenance');
    Object.assign(fresh.MAINTENANCE_TIMING, { hookWaitMs: 20, hookWaitPauseMs: 1, hookWaitTryMs: 10 });
    await fresh.reconcileMaintenance();
    expect(starts()).toEqual([]);
    expect(mark()).toEqual(expect.any(String));
    const r = await fresh.runMaintenanceOrder('a', 'running', '');
    expect(r.settled).toBe(true);
    expect(starts()).toEqual(['start-bot:maintenance']);
    expect(mark()).toBeUndefined();
  });
});

describe('NM44: the operator stopped the bot', () => {
  it('a bot stopped in Maintenance stays stopped under Running', async () => {
    h.app = false;
    const r = await running();
    expect(r.settled).toBe(true);
    expect(starts()).toEqual([]);
  });

  it('Stop after the Cancel ends the mark: Running leaves the bot stopped', async () => {
    await cancelled();
    const all = JSON.parse(fs.readFileSync(registryFile(), 'utf-8'));
    all.instances.a.status = 'stopped';
    fs.writeFileSync(registryFile(), JSON.stringify(all, null, 2));
    await containerManager.stopBot('a');
    expect(mark()).toBeUndefined();
    const r = await running();
    expect(r.settled).toBe(true);
    expect(starts()).toEqual([]);
  });

  it('Stop whose mark cannot be removed stops nothing and says so', async () => {
    await cancelled();
    // A folder in the place of the registry's temporary file refuses every save.
    fs.mkdirSync(`${registryFile()}.tmp`);
    const r = await containerManager.stopBot('a');
    fs.rmdirSync(`${registryFile()}.tmp`);
    expect(r).toEqual({ success: false, error: expect.stringMatching(/^The stop could not be recorded, so nothing was stopped: /) });
    expect(mark()).toEqual(expect.any(String));
  });

  it('a Running order inside another lane does not start the bot', async () => {
    await cancelled();
    const r = await containerManager.withExternalBotOp('a', 'migrate', () => runOrderInOp('a', 'running', '', 'migrate'));
    expect(r).toMatchObject({ settled: true });
    expect(starts()).toEqual([]);
  });

  it('Off ends the mark with the order it records', async () => {
    await cancelled();
    const r = await runMaintenanceOrder('a', 'off', '');
    expect(r.settled).toBe(true);
    expect(mark()).toBeUndefined();
  });

  it('Maintenance with the mark standing does not start the bot and keeps the mark', async () => {
    await cancelled();
    const r = await runMaintenanceOrder('a', 'maintenance', 'again');
    expect(r.settled).toBe(true);
    expect(starts()).toEqual([]);
    expect(mark()).toEqual(expect.any(String));
  });
});

describe('NM44: the bot ran again', () => {
  it('the maintenance check ends the mark of a bot started outside the manager; a later stop outside it is not undone', async () => {
    await cancelled();
    h.app = true;
    await reconcileMaintenance();
    expect(mark()).toBeUndefined();
    h.app = false;
    expect((await running()).settled).toBe(true);
    expect(starts()).toEqual([]);
  });

  it('the maintenance check keeps the mark of a stopped bot, and while docker does not answer', async () => {
    await cancelled();
    await reconcileMaintenance();
    h.app = null;
    await reconcileMaintenance();
    expect(mark()).toEqual(expect.any(String));
  });

  it('the maintenance check ends the mark of a stop that failed, while the hand-over is recorded', async () => {
    h.stop = { success: false, error: 'compose down failed' };
    await moveOutByFile('a');
    expect(mark()).toEqual(expect.any(String));
    await reconcileMaintenance();
    expect(mark()).toBeUndefined();
  });

  it('an order that finds the bot running ends the mark', async () => {
    await cancelled();
    h.app = true;
    expect((await runMaintenanceOrder('a', 'maintenance', 'again')).settled).toBe(true);
    expect(mark()).toBeUndefined();
  });
});

describe('NM44: the refusals stand over the mark', () => {
  it.each([
    ['handover', { handover: { mode: 'stream', slot: 'slot_c', machine: 'srv', host: 'srv', port: 1, cert: 'c', generation: 4, phase: 'stopped', at: 'x' } }, /^This machine handed its main database to srv/],
    ['a take-over', { replacedBy: { machine: 'srv', host: 'srv', port: 1, generation: 5, own: 3 } }, /^srv replaced this database as the main/],
    ['a conflict', { mainConflict: { machine: 'srv', host: 'srv', port: 1, generation: 3 } }, /^Two databases of this bot are mains/],
    ['an unfinished push here', { pushBroken: { at: 'x', safetyDump: 'd.dump' } }, /^A push replaced this database and did not finish/],
    ['a waiting receive', { receive: { startedAt: 'x', expiresAt: 'x', safetyDump: 'd', pushId: 'p', dbOid: '1' } }, /^This database is waiting to receive a main/],
    ['a finished push', { handover: { mode: 'push', machine: 'srv', generation: 4, phase: 'done', at: 'x' } }, /^This machine handed its main database to srv/],
  ])('%s: Running is refused and nothing starts', async (_n, patch, text) => {
    await cancelled();
    patchDb(patch);
    const r = await running();
    expect(r).toMatchObject({ settled: false, text: expect.stringMatching(text) });
    expect(starts()).toEqual([]);
    expect(stored('a').maintenance.state).toBe('maintenance');
  });

  it('a take-over between the order and its retry: the retry starts nothing', async () => {
    await cancelled();
    h.start = { success: false, error: 'compose up failed' };
    await running();
    h.events.length = 0;
    patchDb({ replacedBy: { machine: 'srv', host: 'srv', port: 1, generation: 5, own: 3 } });
    h.start = { success: true };
    await reconcileMaintenance();
    await new Promise(r => setTimeout(r, 20));
    await reconcileMaintenance();
    expect(starts()).toEqual([]);
  });
});

describe('NM44: a push ends an earlier mark before it sends anything', () => {
  const FILE = 'pre-push-2026-10-28T12-00-00-000Z.dump';
  const CODE = encodeMoveCode({ ...fakeJoin({ host: 'win.example', port: 5440, machine: 'win.example', db: 'app', app: { user: 'app', password: 'apppw' } }), recv: { user: 'smdb_receive', password: 'recvpw', id: '0123456789abcdef01234567' }, recvMeta: { user: 'smdb_receive_meta', password: 'metapw' } } as any);
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  let steps: string[] = [];
  let atCreate: unknown;
  let commit = ok();
  beforeEach(() => {
    steps = [];
    atCreate = 'no create';
    commit = ok();
    const answers: Record<string, ReturnType<typeof ok>> = { probe: ok('false\n2|win.example|\n0\n'), counts: ok('count|"public"."t"|3\n'), sums: ok('checksum|"public"."t"|0123456789abcdef0123456789abcdef\n') };
    fake.run = (args: string[]) => {
      const step = args[args.indexOf('--name') + 1].split('-fleet-move-')[1];
      steps.push(step);
      if (step === 'create') atCreate = mark();
      return step === 'commit' ? commit : answers[step] ?? ok();
    };
    const dir = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, FILE), 'PGDMP');
    fs.writeFileSync(path.join(dir, `${FILE}.json`), JSON.stringify({ file: FILE, takenAt: 1, family: 'main', kind: 'safety', inRecovery: false, dataAt: null, dbBytes: 1, counts: { '"public"."t"': 3 }, tables: 1, rows: 3 }));
  });
  const notStarted = async () => {
    expect(mark()).toBeUndefined();
    expect((await cancelHandOver('a', true, 'below')).text).toContain(`Otherwise first press Stop receiving on win.example; then c${OR_START}.`);
    expect((await running()).settled).toBe(true);
    expect(starts()).toEqual([]);
  };
  it('the done write fails: the record stays pushing, and Cancel then Running does not start the bot', async () => {
    await cancelled();
    const real = containerManager.updateInstanceFleetDbSwitch;
    const spy = vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(((id: string, p: any) => { if (p.handover?.phase === 'done') throw new Error('disk full'); return real(id, p); }) as any);
    const r = await push('a', CODE);
    spy.mockRestore();
    expect(r).toMatchObject({ success: true, text: expect.stringContaining('The manager could not record this (disk full)') });
    expect(steps).toContain('commit');
    expect(atCreate).toBeUndefined();
    expect(stored('a').fleetDb.handover.phase).toBe('pushing');
    await notStarted();
  });
  it('the commit does not answer: Cancel then Running does not start the bot', async () => {
    await cancelled();
    commit = { code: 1, stdout: '', stderr: 'server closed the connection' };
    expect((await push('a', CODE)).success).toBe(false);
    await notStarted();
  });
  it('a clear that cannot be saved starts no push', async () => {
    await cancelled();
    const first = mark();
    const real = containerManager.updateInstanceFleetDbSwitch;
    const spy = vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(((id: string, p: any) => { if ('laneStoppedAt' in p) throw new Error('disk full'); return real(id, p); }) as any);
    const r = await push('a', CODE);
    spy.mockRestore();
    expect(r.text).toBe(`The push could not be recorded (disk full); the dump ${FILE} was kept and nothing was pushed`);
    expect(steps).toEqual(['probe']);
    expect(mark()).toBe(first);
    expect(stored('a').fleetDb.handover).toBeUndefined();
  });
});

describe('NM44: the other refusals of Running stand over the mark', () => {
  const patchInst = (over: Record<string, unknown>) => {
    const all = JSON.parse(fs.readFileSync(registryFile(), 'utf-8'));
    Object.assign(all.instances.a, over);
    fs.writeFileSync(registryFile(), JSON.stringify(all, null, 2));
  };
  it.each([
    ['a restore notice', () => patchInst({ fleetRestoreError: { file: 'r.dump', text: 'x', at: '2026-12-01T00:00:00.000Z', doubt: true } }), /^A restore of r\.dump has not finished cleanly .*Running was refused and nothing was changed/],
    ['an open migration', () => patchInst({ migrate: { to: 'file', from: 'postgres', destination: null, companion: false, jobId: 'j', jobIds: ['j'], posted: false, started: 0, kept: 0, phase: 'waiting', loginOpened: false, sharers: [], sharersStopped: [], openedAt: 'x' } }), /migration to JSON files/],
    ['a kept operation', () => patchInst({ keptOp: { op: 'new-start', set: 's', stamp: 's', parts: ['db'], sharers: [], startedAt: 'x', dataDir: 'd', outDir: 'o', inDir: 'i', offMessage: '' } }), /Start on a new database/],
    ['a write fence', () => { h.fence = { ok: true, on: true, owner: null, persisted: true }; }, /^The bot's database is READ-ONLY, and .*Running was refused and nothing was changed/],
  ])('%s', async (_n, arrange, text) => {
    await cancelled();
    arrange();
    const r = await running();
    expect(r).toMatchObject({ settled: false, text: expect.stringMatching(text) });
    expect(starts()).toEqual([]);
    expect(stored('a').maintenance.state).toBe('maintenance');
    expect(mark()).toEqual(expect.any(String));
  });
});

describe('NM44: a start that fails', () => {
  it('leaves the record unsettled with a true text; a retry starts nothing and says what starts it; Running again starts it', async () => {
    await cancelled();
    h.start = { success: false, error: 'compose up failed' };
    const r = await running();
    expect(r).toEqual({ settled: false, text: 'Running is not confirmed: the bot did not start (compose up failed). Its database login is restored. Start it, or choose Running again.' });
    expect(stored('a').maintenance).toMatchObject({ state: 'running', settled: false, login: 'open' });
    expect(mark()).toEqual(expect.any(String));
    h.start = { success: true };
    h.events.length = 0;
    const retry = await runMaintenanceOrder('a', 'running', '', { retry: true });
    expect(retry).toEqual({ settled: false, text: 'Running is not confirmed: the bot is stopped, and a retry does not start it. Its database login is restored. Choose Running again to start it.' });
    expect(starts()).toEqual([]);
    expect(stored('a').maintenance.settled).toBe(false);
    await expectStarted();
  });

  it('a start docker answered but whose bot is down right after stays owed', async () => {
    await cancelled();
    h.events.length = 0;
    const real = containerManager.startBotInOp;
    const spy = vi.spyOn(containerManager, 'startBotInOp').mockImplementation(async (id, op) => { const r = await real(id, op); h.app = false; return r; });
    const r = await running();
    spy.mockRestore();
    expect(r).toMatchObject({ settled: false, text: expect.stringContaining('the bot did not start (it was not running after the start)') });
    expect(mark()).toEqual(expect.any(String));
    h.events.length = 0;
    await expectStarted();
  });

  it('the hook unanswered, then the bot down: the mark stands, the retry stays unsettled, Running again starts it', async () => {
    await cancelled();
    h.hook = () => ({ ok: false, error: 'connect ECONNREFUSED' });
    expect(await running()).toMatchObject({ settled: false, text: expect.stringContaining('the bot did not confirm it left maintenance') });
    expect(h.app).toBe(true);
    expect(mark()).toEqual(expect.any(String));
    await reconcileMaintenance();
    await new Promise(r => setTimeout(r, 60));
    expect(mark()).toEqual(expect.any(String));
    expect(stored('a').maintenance.settled).toBe(false);
    h.app = false;
    h.events.length = 0;
    expect(await runMaintenanceOrder('a', 'running', '', { retry: true })).toMatchObject({ settled: false, text: expect.stringContaining('a retry does not start it') });
    expect(starts()).toEqual([]);
    h.hook = () => ({ ok: true, status: 200 });
    await expectStarted();
  });

  it('the maintenance check leaves the mark of a running bot whose Running is unsettled', async () => {
    await cancelled();
    h.hook = () => ({ ok: false, error: 'connect ECONNREFUSED' });
    await running();
    resetMaintenanceState();
    // The order runs again and stays unsettled; only the check before it could end the mark.
    await reconcileMaintenance();
    await new Promise(r => setTimeout(r, 60));
    expect(h.app).toBe(true);
    expect(mark()).toEqual(expect.any(String));
  });

  it("a 'resumed' Running (the first check after a manager restart) runs the order in full and starts the bot, as from Off", async () => {
    await cancelled();
    h.start = { success: false, error: 'compose up failed' };
    await running();
    h.start = { success: true };
    h.events.length = 0;
    expect(await runMaintenanceOrder('a', 'running', '', { resumed: true })).toMatchObject({ settled: true });
    expect(starts()).toEqual(['start-bot:maintenance']);
    expect(mark()).toBeUndefined();
  });

  it("a 'resumed' Running after a take-over starts nothing", async () => {
    await cancelled();
    h.start = { success: false, error: 'compose up failed' };
    await running();
    patchDb({ replacedBy: { machine: 'srv', host: 'srv', port: 1, generation: 5, own: 3 } });
    h.start = { success: true };
    h.events.length = 0;
    expect((await runMaintenanceOrder('a', 'running', '', { resumed: true })).text).toMatch(/^srv replaced this database as the main/);
    expect(starts()).toEqual([]);
  });

  it('Stop after the failed start: the retry settles Running with the bot stopped', async () => {
    await cancelled();
    h.start = { success: false, error: 'compose up failed' };
    await running();
    containerManager.clearLaneStop('a');
    const retry = await runMaintenanceOrder('a', 'running', '', { retry: true });
    expect(retry.settled).toBe(true);
    expect(retry.text).toContain('The bot is stopped');
  });

  it('a login that cannot be restored starts nothing and keeps the mark', async () => {
    await cancelled();
    h.open = { ok: false, cls: 'other', error: 'no answer' };
    const r = await running();
    expect(r.text).toBe("Running is not confirmed: the bot's database login could not be restored (no answer). The bot is stopped. Choose Running again to retry.");
    expect(starts()).toEqual([]);
    expect(mark()).toEqual(expect.any(String));
    expect(h.login).not.toEqual(DB_OPEN);
  });
});

describe('NM44: the plan', () => {
  it.each(['database', 'copy', 'external', 'json', 'none'] as const)('%s: the mark adds a start to Running alone, and only to a stopped bot', kind => {
    const plan = (to: 'running' | 'maintenance' | 'off', app: boolean, laneStopped: boolean) => orderPlan({ kind, to, fromOff: false, app, savedByBot: 'maintenance', hooks: true, laneStopped });
    expect(JSON.stringify(plan('running', false, true))).toContain('start');
    expect(JSON.stringify(plan('running', false, false))).not.toContain('start');
    for (const [to, app] of [['running', true], ['maintenance', false], ['maintenance', true], ['off', false], ['off', true]] as const) {
      expect(plan(to, app, true)).toEqual(plan(to, app, false));
    }
  });
});
