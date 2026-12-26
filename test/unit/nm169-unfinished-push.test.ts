// NM169: a push of the main that breaks off leaves the receiver with the pushing machine's generation and without its
// data. Both managers' lanes run here: 'a' is the main that pushes, 'm' the receiver, whose database the push's client
// steps change in switch-fake. The peer probe answers from the receiver's fake database, its receive mark included.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm169-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir, join: { success: true, joinCode: '' } };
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

import * as fs from 'fs';
import * as path from 'path';
import { encodeJoinCode } from '../../src/config/joinCode';
import * as containerManager from '../../src/docker/containerManager';
import { backupDir } from '../../src/instance/backupFiles';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { MOVE_TIMING, push, receive, stopReceive } from '../../src/instance/fleetMove';
import { cancelHandOver, resetSwitchState, switchTick, switchView } from '../../src/instance/fleetSwitch';
import { pushOpenOf } from '../../src/instance/switchSql';
import { COPY_PEM, fake, fakeJoin, freshDb, h, MAIN, mainFixture, resetHarness, SETTLED, stored, writeRegistry } from './switch-harness';

const PUSH_FILE = 'pre-push-2026-10-28T12-00-00-000Z.dump';
const OFF = { state: 'off', message: '', orderedAt: '2026-10-28T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance' };
const RUNNING = { state: 'running', message: '', orderedAt: '2026-10-28T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'open', savedByBot: 'running' };
const SRV = fakeJoin({ host: 'srv.example', port: 5440, machine: 'srv.example', db: 'app', app: { user: 'app', password: 'apppass' } });
const FORMER = { code: encodeJoinCode(SRV), slot: 'fleet_standby_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', machine: 'srv.example', host: 'srv.example', port: 5440, generation: 1, at: '2026-10-28T12:00:00.000Z' };
const PEER = { host: 'srv.example', port: 5440, slot: 'fleet_standby_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', machine: 'srv.example', cert: COPY_PEM };
const { replication: _none, ...ALONE } = MAIN;
const RECEIVER = { ...MAIN, containerName: 'm-pg', volume: 'm-pgdata', replication: { ...MAIN.replication, hostPort: 5440, publicHost: 'srv.example', certHost: 'srv.example' } };
const LINE = "srv.example's database is receiving a push, or holds one that did not finish, so the manager does not count it as a main. The Database screen in srv.example's manager says which.";
const LOG = '[Switch] A: srv.example is receiving a push, or holds one that did not finish, so it is not counted as a main';

/** The push's client step that fails; null: every step succeeds. */
let failing: string | null = null;
let markReads: 'as it is' | 'not' = 'as it is';
let now = Date.parse('2026-10-28T15:00:00Z');
let out: string[] = [];

/** 'a' as the main of this case; 'm' as the receiver, or as another main of its own. */
function machines(a: Record<string, unknown> = {}, inst: Record<string, unknown> = {}, m: Record<string, unknown> = {}): void {
  writeRegistry({
    a: mainFixture({ fleetDb: { ...ALONE, formerMain: FORMER, ...a }, ...inst }),
    m: mainFixture({ fleetDb: { ...RECEIVER, ...m }, maintenance: OFF }),
  });
}

beforeEach(() => {
  resetHarness();
  resetSwitchState();
  for (const id of ['a', 'm']) releaseFleetBackupBusy(id);
  MOVE_TIMING.sessionPauseMs = 0;
  failing = 'push';
  markReads = 'as it is';
  now += 6 * 60_000;
  tmp.join = { success: true, joinCode: encodeJoinCode(SRV) };
  // The main took over at 2 while the old main's machine was down; both databases are of one system id.
  fake.dbs['a-pg'] = freshDb({ generation: { generation: 2, machine: 'A', since: '2026-10-28T10:00:00Z' } });
  fake.dbs['m-pg'] = freshDb({ generation: { generation: 1, machine: 'srv.example', since: '2026-10-01T10:00:00Z' } });
  machines();
  h.peer = (host: string) => {
    const d = fake.dbs[host === 'srv.example' ? 'm-pg' : 'a-pg'];
    const m = d.receiveMark;
    const receiveMark = pushOpenOf(markReads === 'not' ? 'unread' : m ? `${m.markId}|${m.pushIds.join(',')}|${m.dbOid}` : '0', { oid: d.dbOid, received: d.received.map(r => r.pushId) });
    return { kind: 'writable', systemId: d.systemId, timeline: 2, gen: d.tables ? d.generation : null, receiveMark, received: d.received.length > 0 } as any;
  };
  fake.run = (args: string[]) => {
    const step = args[args.indexOf('--name') + 1].split('-fleet-move-')[1];
    const d = fake.dbs['m-pg'];
    if (step === failing) return { code: 1, stdout: '', stderr: 'ERROR:  no space left on device' };
    if (step === 'probe') return { code: 0, stdout: `false\n${d.generation && d.tables ? `${d.generation.generation}|${d.generation.machine}|` : '0||'}\n0\n`, stderr: '' };
    if (step === 'create') Object.assign(d, { dbOid: String(Number(d.dbOid) + 1), tables: false, generation: null });
    if (step === 'meta') Object.assign(d, { tables: true, generation: { ...fake.dbs['a-pg'].generation! } });
    if (step === 'commit') { d.generation = { generation: 3, machine: 'srv.example', since: '2026-10-28T15:00:00Z' }; d.received.push({ pushId: stored('m').fleetDb.receive.pushId, from: '7001', machine: 'A', generation: 3 }); }
    return { code: 0, stdout: step === 'counts' ? 'count|"public"."t"|3\n' : step === 'sums' ? 'checksum|"public"."t"|0123456789abcdef0123456789abcdef\n' : '', stderr: '' };
  };
  fs.mkdirSync(backupDir('a'), { recursive: true });
  fs.writeFileSync(path.join(backupDir('a'), PUSH_FILE), 'PGDMP');
  fs.writeFileSync(path.join(backupDir('a'), `${PUSH_FILE}.json`), JSON.stringify({ file: PUSH_FILE, takenAt: 1, family: 'main', kind: 'safety', inRecovery: false, dataAt: null, dbBytes: 1, counts: { '"public"."t"': 3 }, tables: 1, rows: 3 }));
  out = [];
  for (const m of ['log', 'warn'] as const) vi.spyOn(console, m).mockImplementation((t: unknown) => { out.push(String(t)); });
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

/** Receive on 'm', then the push of 'a', which breaks off at `failing`; answers the move code. */
async function brokenPush(): Promise<string> {
  h.proof = { ok: true, state: 'off', enforcement: 'database', botConfirmed: true };
  const r = await receive('m');
  expect(r.success, r.text).toBe(true);
  h.proof = { ok: true, state: 'maintenance', enforcement: 'database', botConfirmed: true, held: { state: 'yes' } };
  const p = await push('a', r.moveCode!);
  expect(p.success).toBe(false);
  expect(p.text).toContain('To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main.');
  expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing' });
  h.events.length = 0;
  return r.moveCode!;
}
async function cancel(): Promise<void> {
  const q = await cancelHandOver('a');
  expect(q.needsConfirm).toBe(true);
  expect((await cancelHandOver('a', true, q.confirmRead)).success).toBe(true);
  expect(stored('a').fleetDb.handover).toBeUndefined();
}
const check = async () => { now += 6 * 60_000; await switchTick(now); };
/** The good main keeps its login, no second or newer main is recorded, and the owner got no message. */
function untouched(): void {
  expect(stored('a').fleetDb.mainConflict).toBeUndefined();
  expect(stored('a').fleetDb.replacedBy).toBeUndefined();
  expect(h.events).not.toContain('block');
  expect(h.notified).toEqual([]);
}
const lines = (id = 'a') => switchView(containerManager.getBot(id)!).lines;

describe('NM169 on the main that pushed: no state after a broken push records the receiver as a main', () => {
  it('a push that fails after the manager\'s tables, a check, Cancel, and the push again with the same code', async () => {
    const code = await brokenPush();
    expect(fake.dbs['m-pg'].generation).toMatchObject({ generation: 2 });
    await check();
    untouched();
    expect(lines()).toContain(LINE);
    expect(out.filter(l => l === LOG)).toHaveLength(1);
    await cancel();
    await check();
    untouched();
    expect(out.filter(l => l === LOG)).toHaveLength(1);
    failing = null;
    const again = await push('a', code);
    expect(again.success, again.text).toBe(true);
    expect(fake.dbs['m-pg'].generation).toMatchObject({ generation: 3 });
  });

  it.each([
    ['cancelled, then Stop receiving', async () => { await cancel(); expect((await stopReceive('m')).success).toBe(true); expect(stored('m').fleetDb.pushBroken).toBeDefined(); }],
    ['the move code expired', async () => { now = Date.now() + 25 * 3_600_000; await check(); expect(stored('m').fleetDb.receive).toBeUndefined(); expect(stored('m').fleetDb.pushBroken).toBeDefined(); }],
    ['both managers restarted after Stop receiving', async () => { expect((await stopReceive('m')).success).toBe(true); resetSwitchState(); await check(); }],
    ['Receive again after Stop receiving', async () => {
      expect((await stopReceive('m')).success).toBe(true);
      h.proof = { ok: true, state: 'off', enforcement: 'database', botConfirmed: true };
      expect((await receive('m')).success).toBe(true);
      expect((await stopReceive('m')).success).toBe(true);
      expect(stored('m').fleetDb.pushBroken).toBeDefined();
    }],
  ] as Array<[string, () => Promise<void>]>)('%s: two more checks record nothing, and the mark stands', async (_n, then) => {
    await brokenPush();
    await then();
    h.events.length = 0;
    await check();
    await check();
    untouched();
    expect(fake.dbs['m-pg'].receiveMark).not.toBeNull();
    expect(lines()).toContain(LINE);
  });

  it('a push that fails before the manager\'s tables leaves a receiver without a generation: no main either', async () => {
    failing = 'meta';
    await brokenPush();
    await check();
    untouched();
    expect(lines()).toContain(LINE);
  });

  it('a push that fails before it replaced the database: the receiver only waits, below this machine, and no line names it', async () => {
    failing = 'create';
    await brokenPush();
    expect(fake.dbs['m-pg'].generation).toMatchObject({ generation: 1 });
    await check();
    untouched();
    expect(lines()).not.toContain(LINE);
  });

  it.each([['above it', 5], ['below it', 1]])('another machine\'s push that broke off, with a generation %s: nothing is recorded, and this machine is not added to its copy list', async (_n, generation) => {
    machines({ ...MAIN, formerMain: FORMER });
    await brokenPush();
    fake.dbs['m-pg'].generation = { generation, machine: 'x', since: '2026-10-28T15:00:00Z' };
    fake.dbs['m-pg'].received = [{ pushId: 'ffff01', from: '7001', machine: 'x', generation: 4 }];
    await check();
    untouched();
    expect(lines()).toContain(LINE);
    expect(h.events.filter(e => e.startsWith('register'))).toEqual([]);
  });

  it('a push that finished raised the receiver above this machine: replaced, also while the mark still stands', async () => {
    await brokenPush();
    fake.dbs['m-pg'].generation = { generation: 3, machine: 'srv.example', since: '2026-10-28T15:00:00Z' };
    fake.dbs['m-pg'].received = [{ pushId: stored('m').fleetDb.receive.pushId, from: '7001', machine: 'A', generation: 3 }];
    expect(fake.dbs['m-pg'].receiveMark).not.toBeNull();
    await check();
    expect(stored('a').fleetDb.replacedBy).toMatchObject({ machine: 'srv.example', generation: 3, own: 2 });
    expect(lines()).not.toContain(LINE);
  });

  it('the receiver found in the copies list instead of as the old main: the same', async () => {
    machines({ ...MAIN, formerMain: undefined });
    fake.dbs['a-pg'].addresses = [PEER];
    await brokenPush();
    await check();
    untouched();
    expect(lines()).toContain(LINE);
    fake.dbs['a-pg'].addresses = [];
    await check();
    expect(lines()).not.toContain(LINE);
  });

  it.each([
    ['as the old main', { formerMain: FORMER }, 2, 'the old main srv.example accepts writes with generation 2, and whether it holds a push that did not finish could not be read'],
    ['in the copies list', { ...MAIN, formerMain: undefined }, 2, 'srv.example accepts writes with generation 2, and whether it holds a push that did not finish could not be read'],
    ['as the old main, above this machine', { formerMain: FORMER }, 3, 'the old main srv.example accepts writes with generation 3, and whether it holds a push that did not finish could not be read'],
  ])('a mark that does not read, %s: no second or newer main, no line about a push, and the screen says the check could not be made', async (_n, db, generation, reason) => {
    machines(db);
    fake.dbs['a-pg'].addresses = [PEER];
    await brokenPush();
    fake.dbs['m-pg'].generation!.generation = generation;
    markReads = 'not';
    await check();
    untouched();
    expect(lines()).not.toContain(LINE);
    expect(switchView(containerManager.getBot('a')!).peerCheck).toEqual({ state: 'failed', text: `This machine could not check whether another database replaced it as the main: ${reason}. It keeps checking every 5 minutes.` });
  });
});

describe('NM169: a recorded tie, and a real second main', () => {
  const TIE = { machine: 'srv.example', host: 'srv.example', port: 5440, generation: 2, at: 'x', cert: COPY_PEM };
  const equal = () => { fake.dbs['m-pg'].generation = { generation: 2, machine: 'srv.example', since: '2026-10-28T10:00:00Z' }; };
  const marked = () => { fake.dbs['m-pg'].receiveMark = { markId: 'a1', pushIds: ['a1'], dbOid: '1' }; };
  const inPush = { pushBroken: { at: '2026-10-28T12:00:00.000Z', safetyDump: 'pre-receive-x.dump', generation: 1 } };

  it.each([
    ['the old main', { mainConflict: TIE }],
    ['a listed copy', { ...MAIN, formerMain: undefined, mainConflict: TIE }],
  ])('a tie recorded with %s ends once it reads as holding an unfinished push, and Running gets its login back', async (_n, db) => {
    machines(db, { maintenance: RUNNING }, inPush);
    fake.dbs['a-pg'].addresses = [PEER];
    equal();
    marked();
    await check();
    expect(stored('a').fleetDb.mainConflict).toBeUndefined();
    expect(h.events).toContain('open');
    expect(out).toContain('[Switch] A: srv.example is receiving a push, or holds one that did not finish, so it is not counted as a main');
    expect(out.join('\n')).not.toContain('this database is the only main');
  });

  it('a mark that does not read keeps a recorded tie', async () => {
    machines({ mainConflict: TIE }, { maintenance: SETTLED }, inPush);
    equal();
    markReads = 'not';
    await check();
    expect(stored('a').fleetDb.mainConflict).toMatchObject({ machine: 'srv.example', generation: 2 });
  });

  it.each([
    ['without the mark', () => undefined],
    ['that only waits in Receive, nothing pushed into it', () => { fake.dbs['m-pg'].receiveMark = { markId: 'a1', pushIds: ['a1'], dbOid: fake.dbs['m-pg'].dbOid }; }],
  ])('a second main at the same generation %s is a tie', async (_n, mark) => {
    equal();
    mark();
    await check();
    expect(stored('a').fleetDb.mainConflict).toMatchObject({ machine: 'srv.example', generation: 2 });
    expect(h.events).toContain('block');
    expect(h.notified.map(n => n.key)).toContain('a:two-mains:2');
  });
});

describe('NM169 on the receiver: its own check takes the pushing machine for no second main', () => {
  const A_CODE = encodeJoinCode(fakeJoin({ host: 'a.example', port: 5433, machine: 'a.example', db: 'app', app: { user: 'app', password: 'apppass' } }));
  const FORMER_A = { ...FORMER, code: A_CODE, machine: 'a.example', host: 'a.example', port: 5433 };
  const PEER_A = { ...PEER, host: 'a.example', port: 5433, machine: 'a.example' };
  const BROKEN = { pushBroken: { at: '2026-10-28T12:00:00.000Z', safetyDump: 'pre-receive-x.dump', generation: 1 } };
  const RECEIVING = { receive: { startedAt: '2026-10-28T12:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', safetyDump: 'pre-receive-x.dump', pushId: '0123456789abcdef01234567', dbOid: '1', generation: 1 } };
  const asFormer = { formerMain: FORMER_A };
  const listed = {};
  it.each([
    ['receive stands, the pushing machine is its old main', { ...RECEIVING, ...asFormer }, false],
    ['the push is recorded as not finished, the pushing machine is its old main', { ...BROKEN, ...asFormer }, false],
    ['the push is recorded as not finished, the pushing machine is a listed copy', { ...BROKEN, ...listed }, false],
    ['nothing of a push is recorded: a real tie', asFormer, true],
  ] as Array<[string, Record<string, unknown>, boolean]>)('%s', async (_n, db, tie) => {
    machines({ formerMain: undefined }, {}, db);
    fake.dbs['m-pg'].generation = { generation: 2, machine: 'A', since: '2026-10-28T10:00:00Z' };
    fake.dbs['m-pg'].addresses = 'formerMain' in db ? [] : [PEER_A];
    await check();
    expect(h.events).toContain('probe:a.example');
    expect(!!stored('m').fleetDb.mainConflict).toBe(tie);
  });
});
