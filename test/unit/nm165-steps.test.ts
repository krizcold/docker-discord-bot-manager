import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NM165: the steps of a switch or a move that find instances.json unreadable say that, not that the bot, the hand-over
// or the database is gone, and leave what the lane already did as it is. The same collaborators as nm42.test.ts.
const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm165-steps-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, join: { success: true, joinCode: '' } as { success: boolean; joinCode?: string; error?: string } };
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
vi.mock('../../src/instance/fleetReplication', async (o) => ({
  ...(await o<typeof import('../../src/instance/fleetReplication')>()),
  getJoinCode: async () => tmp.join,
}));
vi.mock('../../src/webui/server', () => ({ broadcastToClients: () => undefined }));

import * as fs from 'fs';
import { encodeJoinCode } from '../../src/config/joinCode';
import { MOVE_TIMING, moveOut, pushMain, receive, receiveMain, stopReceive, stopReceiving } from '../../src/instance/fleetMove';
import {
  cancelHandOver, cancelMove, ensureMainGeneration, finishUnconnectedHandover, handOver, handOverMain, rejoinComposed, resetSwitchState, runAgain, runAgainMain, stopBotForLane, SWITCH_TIMING, takeOver,
  takeOverMain,
} from '../../src/instance/fleetSwitch';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import * as containerManager from '../../src/docker/containerManager';
import * as dbLogin from '../../src/instance/dbLogin';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { COPY, copyFixture, fake, fakeJoin, h, mainFixture, resetHarness, seedDbs, stored, writeRegistry } from './switch-harness';
import { breakAtLookup, breakRegistry, fault, mendRegistry, reason, thenBreak } from './nm165-registry';

const { publicHost: _ph, hostPort: _hp, certHost: _ch, ...PORTLESS } = COPY;

/** instances.json stops reading when the lane reaches this event. */
const breakAt = (event: string) => {
  const push = h.events.push.bind(h.events);
  h.events.push = (...e: string[]) => { const n = push(...e); if (e.some(x => x.startsWith(event))) breakRegistry(); return n; };
};
/** instances.json stops reading right after the first save of a hand-over or receive that `when` takes. */
const breakAfterSave = (when: (patch: any) => boolean) => {
  const real = containerManager.updateInstanceFleetDbSwitch;
  vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(thenBreak(real, (_id, patch) => when(patch)));
};

/** A hand-over to a copy that registered no address, finished; with `waiting`, the save of its end failed. */
async function handedOver(waiting = false): Promise<void> {
  writeRegistry({ a: mainFixture(), c: copyFixture({ fleetDbReplica: { ...PORTLESS } }) });
  fake.dbs['a-pg'].addresses = [];
  const real = containerManager.updateInstanceFleetDbSwitch;
  const spy = vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(((id: string, patch: any) => {
    if (waiting && patch.handover?.phase === 'stopped') throw new Error('disk full');
    return real(id, patch);
  }) as any);
  await handOver('a', 'slot_c');
  spy.mockRestore();
  expect(stored('a').fleetDb.handover.phase).toBe(waiting ? 'waiting' : 'stopped');
  h.app = false;
  h.events.length = 0;
}

beforeEach(() => {
  for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
  resetHarness();
  resetSwitchState();
  seedDbs();
  writeRegistry({ a: mainFixture() });
  SWITCH_TIMING.catchUpMs = 60;
  SWITCH_TIMING.pollMs = 5;
  SWITCH_TIMING.replayWaitMs = 50;
  MOVE_TIMING.sessionPauseMs = 0;
  tmp.join = { success: true, joinCode: encodeJoinCode(fakeJoin({ host: 'main.example', port: 5433 })) };
  releaseFleetBackupBusy('a');
  releaseFleetBackupBusy('c');
});
afterEach(() => { mendRegistry(); vi.restoreAllMocks(); });
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('NM165 a lane whose first read of its bot finds instances.json unreadable', () => {
  it.each<[string, () => Promise<{ success: boolean; text: string }>]>([
    ['Hand over', () => handOverMain('a', 'slot_c', false)],
    ['Cancel', () => cancelMove('a', false)],
    ['Run the main here again', () => runAgainMain('a', false)],
    ['Take over', () => takeOver('a')],
    ['Receive', () => receiveMain('a')],
    ['Stop receiving', () => stopReceiving('a')],
    ['Push', () => pushMain('a', 'x', false)],
    ['Move out by file', () => moveOut('a', false)],
  ])('%s: 503 with the registry\'s sentence', async (_name, run) => {
    breakRegistry();
    expect(await run()).toEqual({ success: false, status: 503, text: `${fault()} Nothing was changed.` });
    expect(h.events).toEqual([]);
  });

  it('Rejoin as a copy names the file and not a missing database', async () => {
    breakRegistry();
    expect(await rejoinComposed('a')).toEqual({ success: false, error: reason() });
  });

  it('the generation row is not written, for the file and not for a missing database', async () => {
    breakRegistry();
    expect(await ensureMainGeneration('a')).toEqual({ kind: 'skipped', why: reason() });
  });

  it('the stop of the bot for a lane does not run, because its mark cannot be recorded', async () => {
    breakRegistry();
    expect(await stopBotForLane('a', 'handover')).toEqual({ success: false, notSent: true, error: `the manager could not record that it stops the bot: ${reason()}` });
    expect(h.events).toEqual([]);
  });
});

describe('NM165 instances.json stops reading in a lane', () => {
  it('Hand over, after the maintenance proof: refused for the file, not with a TypeError', async () => {
    breakAt('require-maintenance');
    const r = await handOver('a', 'slot_c');
    expect(r).toEqual({ success: false, status: 503, text: `The hand-over was refused and nothing was changed: ${fault()}` });
  });

  it('Receive, after the maintenance proof: the write fence is not taken as read, and no dump is made', async () => {
    writeRegistry({ a: mainFixture({ maintenance: { state: 'off', message: '', orderedAt: 'x', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance' } }) });
    breakAt('require-maintenance');
    const r = await receive('a');
    expect(r.text).toBe(`The manager could not read whether the bot's database is READ-ONLY (${reason()}), so receiving was refused and nothing was changed`);
    expect(h.events.filter(e => e.startsWith('dump:'))).toEqual([]);
  });

  it('Receive that finished a waiting hand-over: the file is named and the finished hand-over is told', async () => {
    await handedOver(true);
    breakAfterSave(p => p.handover?.phase === 'stopped');
    const r = await receive('a');
    expect(r).toMatchObject({ success: false, status: 503 });
    expect(r.text).toBe(`Receiving was refused: ${fault()} The hand-over to slot_c is now recorded as finished: docker showed this database and the bot stopped.`);
    mendRegistry();
    expect(stored('a').fleetDb.handover.phase).toBe('stopped');
  });

  it('Receive under a waiting hand-over whose database runs: refused for the file, nothing stopped', async () => {
    await handedOver(true);
    breakRegistry();
    expect(await finishUnconnectedHandover('a', { db: true, app: false })).toEqual({ ok: false, status: 503, text: `Receiving was refused and nothing was changed: ${fault()}` });
    expect(h.events).toEqual([]);
  });

  it('Stop receiving under a hand-over: the database that was not stopped again is told, and receiving stays ended', async () => {
    await handedOver();
    h.proof = { ok: true, state: 'off', enforcement: 'database', botConfirmed: true };
    expect((await receive('a')).success).toBe(true);
    h.events.length = 0;
    breakAfterSave(p => p.receive === null);
    const r = await stopReceive('a');
    expect(r).toEqual({ success: true, text: `Receiving stopped; the move code no longer works. This machine's database was not stopped again (${reason()}); the hand-over to slot_c is still recorded.` });
    expect(h.events).not.toContain('db-stop');
    mendRegistry();
    expect(stored('a').fleetDb.receive).toBeUndefined();
    expect(stored('a').fleetDb.handover.phase).toBe('stopped');
  });

  it('Cancel of a hand-over with no address, after it recorded its end: refused for the file, the end told', async () => {
    await handedOver(true);
    breakAfterSave(p => p.handover?.phase === 'stopped');
    const r = await cancelHandOver('a');
    expect(r).toMatchObject({ success: false, status: 503, text: `The hand-over was not cancelled: ${fault()} The hand-over to slot_c is now recorded as finished: docker showed this database and the bot stopped.` });
    expect(h.events.filter(e => e.startsWith('db-start'))).toEqual([]);
  });

  it('Cancel that stops on an error: whether the hand-over is recorded can\'t be confirmed', async () => {
    await handedOver();
    vi.spyOn(containerManager, 'startFleetDbSidecar').mockImplementation(async () => { breakRegistry(); throw new Error('boom'); });
    const r = await cancelHandOver('a');
    expect(r.text).toBe(`The cancel stopped on an unexpected error (boom); the manager can't confirm whether the hand-over is still recorded (${reason()}), and the database is stopped again.`);
  });

  it('Cancel of a push, after the read of its machine: the record did not change, the file does not read', async () => {
    const mark = { mode: 'push', machine: 'srv', host: 'srv.example', port: 5440, code: encodeJoinCode(fakeJoin()), pushId: '0123456789abcdef01234567', generation: 4, file: 'x.dump', phase: 'pushing', at: 'x' };
    writeRegistry({ a: mainFixture({ fleetDb: { ...mainFixture().fleetDb as object, handover: mark } }) });
    h.peer = () => { breakRegistry(); return { kind: 'unreachable', reason: 'connection refused' }; };
    const r = await cancelHandOver('a', true, 'unread');
    expect(r).toEqual({ success: false, status: 503, text: `The push to srv was not cancelled: ${fault()} Once the file reads again, press Cancel the move again.` });
    mendRegistry();
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing' });
  });

  it('Rejoin as a copy after a push, after the read of its machine: the same', async () => {
    const mark = { mode: 'push', machine: 'srv', host: 'srv.example', port: 5440, code: encodeJoinCode(fakeJoin()), pushId: '0123456789abcdef01234567', generation: 4, file: 'x.dump', phase: 'done', at: 'x' };
    writeRegistry({ a: mainFixture({ fleetDb: { ...mainFixture().fleetDb as object, handover: mark } }) });
    h.peer = () => { breakRegistry(); return { kind: 'writable', systemId: '7001', timeline: 1, gen: { generation: 4, machine: 'srv', since: null }, receiveMark: false, received: true } as any; };
    expect(await rejoinComposed('a')).toEqual({ success: false, error: `${reason()}, and the database here was not touched` });
    expect(h.reseedCalls).toEqual([]);
  });

  it('Run the main here again, before the raise: stopped for the file, the generation not raised', async () => {
    await handedOver();
    vi.spyOn(fleetBackup, 'fenceLayers').mockImplementation(async () => { breakRegistry(); return { readOnly: false, hba: false, readOnlyOwner: null, hbaOwner: null, ownerFile: '' }; });
    const generation = fake.dbs['a-pg'].generation;
    const r = await runAgain('a', true);
    expect(r.success).toBe(false);
    expect(r.text).toContain(`Running the main here again stopped: ${reason()}, so the generation was not raised.`);
    expect(fake.dbs['a-pg'].generation).toEqual(generation);
  });

  it('Run the main here again that stops on an error: whether the hand-over is recorded can\'t be confirmed', async () => {
    await handedOver();
    vi.spyOn(dbLogin, 'readWriteFence').mockImplementation(async () => { breakRegistry(); throw new Error('boom'); });
    const r = await runAgain('a', true);
    expect(r.text).toMatch(/^Running the main here again stopped on an unexpected error \(boom\); the manager can't confirm whether the hand-over is still recorded \(The instance registry .*\)\. /);
  });
});

describe('NM165 a lane that did its work before instances.json stopped reading', () => {
  it('Hand over whose copy holds every change: the stop that did not run is told, and the hand-over stays recorded', async () => {
    breakAfterSave(p => p.handover?.phase === 'waiting');
    const r = await handOver('a', 'slot_c');
    expect(r).toEqual({ success: false, status: 409, text: `The copy holds every change, but this database did not stop (the manager could not record that it stops the bot: ${reason()}), so the hand-over is not finished. Press Hand over again to retry the stop, or Cancel the hand-over.` });
    mendRegistry();
    expect(stored('a').fleetDb.handover.phase).toBe('waiting');
  });

  it('Move out by file: the backup is told as ready, and the bot as not stopped', async () => {
    breakAfterSave(p => p.handover?.mode === 'file');
    const r = await moveOut('a', false);
    expect(r.success).toBe(true);
    expect(r.text).toMatch(/^The backup pre-move-.* is ready in this bot's backups folder\./);
    expect(r.text).toContain(` The bot here did not stop (the manager could not record that it stops the bot: ${reason()}); stop it, then press Rejoin as a copy.`);
  });

  it('Cancel that reads both containers stopped: the end that could not be saved is told', async () => {
    await handedOver(true);
    vi.spyOn(dbLogin, 'sidecarRunning').mockImplementation(async () => { breakRegistry(); return false; });
    const r = await cancelHandOver('a');
    expect(r.text).toMatch(/^The hand-over was not cancelled and nothing was changed: docker shows this database and the bot stopped, but the manager could not save the hand-over to slot_c as finished \(The instance registry .*\); try again\.$/);
  });

  it('Receive that stopped the database of a waiting hand-over: what it stopped is told', async () => {
    await handedOver(true);
    h.sidecar['a-pg'] = true;
    fake.dbs['a-pg'].slots.slot_c.active = false;
    const real = containerManager.stopFleetDbSidecar;
    vi.spyOn(containerManager, 'stopFleetDbSidecar').mockImplementation(async id => { const r = await real(id); breakRegistry(); return r; });
    const r = await finishUnconnectedHandover('a', { db: true, app: false });
    expect(r).toMatchObject({ ok: false });
    expect((r as { text: string }).text).toMatch(/^Receiving was refused: the manager stopped this database under the unfinished hand-over to slot_c, whose copy was not connected, and docker shows it and the bot stopped, but the hand-over could not be saved as finished \(/);
  });

  it('Receive under a finished hand-over that started the database: the start is told, with the way on', async () => {
    await handedOver();
    let n = 0;
    breakAtLookup(() => ++n === 2);
    const r = await receive('a');
    expect(r.success).toBe(false);
    expect(r.text).toBe(`The manager could not read whether the bot's database is READ-ONLY (${reason()}), so receiving was refused. The database was started for Receive and was not stopped again. Once instances.json reads again, press Receive a main again.`);
  });

  it('NM180 Receive under a finished hand-over whose database ran already: the reply does not say that Receive started it', async () => {
    await handedOver();
    h.sidecar['a-pg'] = true;
    let n = 0;
    breakAtLookup(() => ++n === 2);
    const r = await receive('a');
    expect(r.success).toBe(false);
    expect(r.text).toBe(`The manager could not read whether the bot's database is READ-ONLY (${reason()}), so receiving was refused and nothing was changed`);
    expect(h.events).not.toContain('db-stop');
  });
});

describe('NM165 instances.json stops reading in a take-over', () => {
  beforeEach(() => {
    writeRegistry({ c: copyFixture() });
    Object.assign(fake.dbs['c-pg'], { generation: { generation: 3, machine: 'main.invalid', since: '2026-10-28T10:00:00Z' }, handover: { slot: 'slot_c', machine: 'copy.example', generation: 4 } });
  });

  it('after the promotion: the copy is told as promoted and not filed, not a TypeError', async () => {
    const real = containerManager.updateInstanceFleetDbReplicaTakeover;
    vi.spyOn(containerManager, 'updateInstanceFleetDbReplicaTakeover').mockImplementation(thenBreak(real));
    const r = await takeOverMain('c');
    expect(r).toEqual({ success: false, status: 409, text: `The copy is promoted and its generation raised, but it could not be filed as this machine's database (${reason()}). Press Take over again to finish.` });
    expect(fake.dbs['c-pg'].recovery).toBe(false);
    expect(fake.dbs['c-pg'].generation).toMatchObject({ generation: 4 });
    expect(h.events).not.toContain('adopt');
  });

  it('after the database was filed: replication is not called missing, and the bot is told as not started', async () => {
    fake.dbs['c-pg'].handover = null;
    const real = containerManager.adoptFleetDbReplicaAsPrimary;
    vi.spyOn(containerManager, 'adoptFleetDbReplicaAsPrimary').mockImplementation(thenBreak(real));
    const asked = await takeOverMain('c');
    const r = await takeOverMain('c', { confirm: true, confirmRead: (asked as any).confirmRead });
    expect(r.success).toBe(true);
    expect(r.text).not.toContain('Replication is not enabled here');
    expect(r.text).toContain('This manager checks the old main every 5 minutes; if it runs again');
    expect(r.text).toMatch(/ The bot was not started: The instance registry .*\)\. Once the file reads again, choose Running on the State screen\.$/);
    expect(h.events.filter(e => e.startsWith('order:') || e === 'start-bot')).toEqual([]);
    mendRegistry();
    expect(stored('c').fleetDb.containerName).toBe('c-pg');
  });

  it('after the Running order: the bot that docker reads stopped is still started', async () => {
    h.app = false;
    h.onOrder = () => breakRegistry();
    const r = await takeOverMain('c');
    expect(r.success).toBe(true);
    expect(h.events).toContain('start-bot');
  });
});
