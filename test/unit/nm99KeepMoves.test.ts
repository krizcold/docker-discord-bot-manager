import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm99-moves-'));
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
import * as path from 'path';
import { decodeJoinCode, encodeJoinCode, encodeMoveCode } from '../../src/config/joinCode';
import * as containerManager from '../../src/docker/containerManager';
import { backupDir } from '../../src/instance/backupFiles';
import * as fleetBackup from '../../src/instance/fleetBackup';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { MOVE_TIMING, moveOutByFile, push, receive, stopReceive } from '../../src/instance/fleetMove';
import { cancelHandOver, handOver, keepThisMain, rejoinComposed, resetSwitchState, runAgain, SWITCH_TIMING, switchTick, switchTickOn, switchView, takeOverMain } from '../../src/instance/fleetSwitch';
import { createBotRoutes } from '../../src/webui/routes/bots';
import { writeDumpMeta } from './restore-fake';
import { COPY, COPY_PEM, copyFixture, fake, fakeJoin, freshDb, h, mainFixture, registryFile, resetHarness, seedDbs, stored, writeRegistry } from './switch-harness';

const NOTHING = '; nothing was changed';
const AT = '2026-11-20T09:30:00.000Z';
const WHEN = '2026-11-20 09:30 UTC';
const OFF = { state: 'off', message: '', orderedAt: '2026-10-28T00:00:00.000Z', settled: true, hook: 'confirmed', login: 'blocked', savedByBot: 'maintenance', held: { state: 'yes' } };
const DUMP = 'pre-receive-2026-10-28T12-00-00-000Z.dump';
const PUSH_FILE = 'pre-push-2026-10-28T12-00-00-000Z.dump';
const PUSH_ID = '0123456789abcdef01234567';
const JOIN = fakeJoin({ host: 'srv.example', port: 5440, machine: 'srv', db: 'app', repl: { user: 'smdb_join', password: 'joinpw' }, app: { user: 'app', password: 'apppw' } });
const MOVE_CODE = encodeMoveCode({ ...JOIN, recv: { user: 'smdb_receive', password: 'recvpw', id: PUSH_ID }, recvMeta: { user: 'smdb_receive_meta', password: 'metapw' } } as any);
const W = { machine: 'b.example', host: 'b.example', port: 5450, at: AT, cert: COPY_PEM };
const CONFLICT = { ...W, generation: 3 };
const REPLACED = { ...W, generation: 5, own: 3, since: null };
const { publicHost: _ph, hostPort: _hp, certHost: _ch, ...PORTLESS } = COPY;
const NO_LAYERS = { readOnly: false, hba: false, readOnlyOwner: null, hbaOwner: null, ownerFile: '' };

/** What each other database answers now, by its host; a host not listed does not answer. */
let peers: Record<string, () => unknown> = {};
const accepts = (g: number, machine: string, received?: boolean) => () => ({ kind: 'writable', systemId: '7001', timeline: 2, gen: { generation: g, machine, since: '2026-11-20T09:00:00Z' }, receiveMark: false, ...(received === undefined ? {} : { received }) });
const follows = (g: number) => () => ({ kind: 'in-recovery', systemId: '7001', timeline: 1, gen: { generation: g, machine: 'main.example', since: null } });

const gen = (container = 'a-pg') => fake.dbs[container].generation?.generation;
const mark = (patch: Record<string, unknown>) => containerManager.updateInstanceFleetDbSwitch('a', patch as any);
const registryText = () => fs.readFileSync(registryFile(), 'utf-8');
const rejoinedTo = () => h.reseedCalls.map(c => { const d = decodeJoinCode(c.code); return d.ok ? d.code.host : 'not a code'; });

function reset(): void {
  vi.restoreAllMocks();
  resetHarness();
  resetSwitchState();
  for (const id of ['a', 'c']) {
    releaseFleetBackupBusy(id);
    fs.rmSync(backupDir(id), { recursive: true, force: true });
  }
  seedDbs();
  fake.dbs['a-pg'].slots.slot_c.client = '203.0.113.7';
  MOVE_TIMING.sessionPauseMs = 0;
  SWITCH_TIMING.catchUpMs = 60;
  SWITCH_TIMING.pollMs = 5;
  SWITCH_TIMING.replayWaitMs = 50;
  tmp.join = { success: true, joinCode: encodeJoinCode(fakeJoin({ host: 'main.example', port: 5433, machine: 'main.example', db: 'app', app: { user: 'app', password: 'apppass' } })) };
  peers = {};
  h.peer = (host: string) => (peers[host]?.() ?? { kind: 'unreachable', reason: 'connection refused' }) as any;
  // fenceLayers' probe is not in the switch fake; its answer with no layer on.
  vi.spyOn(fleetBackup, 'fenceLayers').mockResolvedValue(NO_LAYERS as any);
  writeRegistry({ a: mainFixture({ maintenance: OFF }) });
}
beforeEach(reset);
afterEach(() => vi.restoreAllMocks());
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

// ─── The states, each written by the lane that records it ───

/** A hand-over whose record of the stop failed: waiting, both containers stopped. */
async function handOverUnfinished(addresses: boolean): Promise<void> {
  if (!addresses) fake.dbs['a-pg'].addresses = [];
  const real = containerManager.updateInstanceFleetDbSwitch;
  const spy = vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(((id: string, p: any) => { if (p.handover?.phase === 'stopped') throw new Error('disk full'); return real(id, p); }) as any);
  expect((await handOver('a', 'slot_c')).success).toBe(true);
  spy.mockRestore();
  h.app = false;
  expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'stream', phase: 'waiting', generation: 4 });
}

async function handedOver(addresses: boolean): Promise<void> {
  if (!addresses) fake.dbs['a-pg'].addresses = [];
  expect((await handOver('a', 'slot_c')).success).toBe(true);
  h.app = false;
  expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'stream', phase: 'stopped', generation: 4 });
}

async function receiving(): Promise<void> {
  expect(await receive('a')).toMatchObject({ success: true, moveCode: expect.any(String) });
  expect(stored('a').fleetDb.receive).toBeDefined();
}

/** A push into this database that broke off: Receive, the push's drop, Stop receiving. */
async function brokenPush(): Promise<void> {
  await receiving();
  fake.dbs['a-pg'].dbOid = '99999';
  expect((await stopReceive('a')).success).toBe(true);
  expect(stored('a').fleetDb.pushBroken).toMatchObject({ safetyDump: DUMP });
  writeDump();
}

function writeDump(): void {
  fs.mkdirSync(backupDir('a'), { recursive: true });
  fs.writeFileSync(path.join(backupDir('a'), DUMP), 'dump');
  writeDumpMeta(backupDir('a'), DUMP);
}

/** The push client's steps, answered as a receiver at `theirs` that takes every step; `lost`: the commit gives no answer. */
function answerPush(botId: string, theirs: () => string, lost = false): void {
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  fake.run = (args: string[]) => {
    const step = args[args.indexOf('--name') + 1].split('-fleet-move-')[1];
    if (step === 'probe') return ok(`false\n${theirs()}\n0\n`);
    if (step === 'counts') return ok('count|"public"."t"|3\n');
    if (step === 'sums') return ok('checksum|"public"."t"|0123456789abcdef0123456789abcdef\n');
    if (step === 'commit' && lost) return { code: 2, stdout: '', stderr: 'server closed the connection' };
    return ok();
  };
  fs.mkdirSync(backupDir(botId), { recursive: true });
  fs.writeFileSync(path.join(backupDir(botId), PUSH_FILE), 'PGDMP');
  fs.writeFileSync(path.join(backupDir(botId), `${PUSH_FILE}.json`), JSON.stringify({ file: PUSH_FILE, takenAt: 1, family: 'main', kind: 'safety', inRecovery: false, dataAt: null, dbBytes: 1, counts: { '"public"."t"': 3 }, tables: 1, rows: 3 }));
}

/** A push to srv at generation 4: finished, or with the commit's answer lost, which leaves the record at 'pushing'. */
async function pushed(finished: boolean): Promise<void> {
  answerPush('a', () => '2|srv|', !finished);
  expect((await push('a', MOVE_CODE)).success).toBe(finished);
  h.app = false;
  h.reseedCalls.length = 0;
  expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: finished ? 'done' : 'pushing', generation: 4, machine: 'srv' });
}

async function movedByFile(): Promise<void> {
  expect((await moveOutByFile('a', true)).success).toBe(true);
  h.app = false;
  expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'file' });
}

const noticed = async () => writeRegistry({ a: mainFixture({ maintenance: OFF, fleetRestoreError: { file: 'r.dump', text: 'x', at: AT, doubt: true } }) });

// ─── What the refusal says, and the way out it names ───

const NOT_KEPT = 'This machine was not kept as the main and nothing was changed';
const refused = (what: string, ends: string) => `${NOT_KEPT}: ${what}. ${ends}; then press Keep this machine as the main.`;
const BACK = "Receive a main here, then Push the main in slot_c's manager";
const UNFINISHED_ENDS = `Hand over again finishes it while slot_c's copy streams from this database, and Cancel the hand-over, the move back (${BACK}) or Run the main here again (if slot_c is lost for good) ends it`;
const ENDS = `move back (${BACK}), a Cancel the hand-over that slot_c's copy receives, or Run the main here again (if slot_c is lost for good) ends it`;
const ENDS_BROKEN = `move back (${BACK}) or Run the main here again (if slot_c is lost for good; it restores the dump ${DUMP} first) ends it`;
const PUSHING_ENDS = 'Cancel the move ends it; when srv took over, Cancel is refused and Rejoin as a copy follows srv';
const BROKEN_ENDS = `restore of the dump ${DUMP}, or another push after Receive a main, ends it`;
const RECORDED_W = 'b.example, which is recorded here as the main that replaced this database';
const REJOIN_W = `Rejoin as a copy ends it: it follows ${RECORDED_W}`;

type Way = [string, () => Promise<void>];
/** The move is over and this machine is still a main: Keep asks now. */
const asks = async () => expect(await keepThisMain('a')).toMatchObject({ success: false, needsConfirm: true });

const stopReceiving: Way = ['Stop receiving', async () => {
  expect((await stopReceive('a')).success).toBe(true);
  expect(stored('a').fleetDb.receive).toBeUndefined();
  await asks();
}];
const cancel: Way = ['Cancel the hand-over', async () => {
  peers['copy.example'] = follows(3);
  expect((await cancelHandOver('a')).success).toBe(true);
  expect(stored('a').fleetDb.handover).toBeUndefined();
  await asks();
}];
const cancelAsked: Way = ['Cancel the move', async () => {
  peers['srv.example'] = accepts(2, 'srv', false);
  const q = await cancelHandOver('a');
  expect(q.needsConfirm).toBe(true);
  expect((await cancelHandOver('a', true, q.confirmRead)).success).toBe(true);
  expect(stored('a').fleetDb.handover).toBeUndefined();
  await asks();
}];
const handOverAgain: Way = ['Hand over again', async () => {
  expect((await handOver('a', 'slot_c')).success).toBe(true);
  expect(stored('a').fleetDb.handover.phase).toBe('stopped');
}];
const receiveBack: Way = ['Receive a main', async () => { expect(await receive('a')).toMatchObject({ success: true, moveCode: expect.any(String) }); }];
const runHere: Way = ['Run the main here again', async () => {
  const dump = stored('a').fleetDb.pushBroken?.safetyDump ?? '';
  vi.spyOn(fleetBackup, 'restoreUnderLane').mockImplementation((async () => { await fleetBackup.clearPushBrokenMark('a'); return { success: true, steps: { generation: 4, preRestoreDump: null } }; }) as any);
  expect((await runAgain('a', true, dump)).success).toBe(true);
  expect(stored('a').fleetDb.handover).toBeUndefined();
  await asks();
}];
/** The restore passes what would refuse it for a record, and stops at a counts file that names another dump. */
const restoreDump: Way = ['a restore of a dump', async () => {
  writeDump();
  writeDumpMeta(backupDir('a'), DUMP, undefined, { file: 'other.dump' });
  expect((await fleetBackup.restoreFleetBackup('a', DUMP)).error).toBe(`The counts file ${DUMP}.json names the dump other.dump, so it does not describe this dump and the restore was refused (nothing was changed); restore another dump`);
}];
const rejoinsTo = (host: string): Way => [`Rejoin as a copy follows ${host}`, async () => {
  peers['srv.example'] = accepts(4, 'srv', true);
  expect((await rejoinComposed('a')).success).toBe(true);
  expect(rejoinedTo()).toEqual([host]);
}];
const tookOver: Way = ['the copy took over: Cancel is refused, and the check rejoins it', async () => {
  peers['copy.example'] = accepts(4, 'copy.example');
  expect((await cancelHandOver('a', true)).text).toBe('copy.example took over as the main on 2026-11-20 09:00 UTC, so the hand-over can no longer be cancelled; this machine rejoins it as a copy.');
  await switchTick(Date.now());
  expect(rejoinedTo()).toEqual(['copy.example']);
}];
const pushTookOver = (host: string): Way => [`srv took over: Cancel is refused, and Rejoin follows ${host}`, async () => {
  peers['srv.example'] = accepts(4, 'srv', true);
  expect((await cancelHandOver('a', true, 'below')).text).toMatch(/^srv took over as the main: it answers as a main with generation 4 .* The push can no longer be cancelled\./);
  expect(stored('a').fleetDb.handover.phase).toBe('pushing');
  await rejoinsTo(host)[1]();
}];
const dismiss: Way = ['dismiss the notice', async () => {
  expect(fleetBackup.dismissShownRestoreNotice('a', AT)).toEqual({ dismissed: true });
  await asks();
}];

interface Row { name: string; set: () => Promise<unknown>; text: string; replacedText?: string; ways: Way[]; replacedWays: Way[] }
const RECEIVE_TEXT = refused('this database is waiting to receive a main from another machine', 'Stop receiving ends it');
const ADDRESS_TEXT = (tail: string) => refused(`a hand-over to copy.example is recorded${tail}`, 'Cancel the hand-over ends it; when copy.example took over, Cancel is refused and this machine rejoins copy.example as a copy');
const NO_ADDRESS = 'a hand-over to slot_c, which has no address for other machines, is recorded';
const PUSHING = 'a push to srv is recorded as not finished';
const BROKEN = 'a push into this database did not finish';
const NOTICE = `A restore of r.dump has not finished cleanly here (its notice is on the Database screen), so this machine was not kept as the main and nothing was changed.`;

const ROWS: Row[] = [
  { name: 'a receive', set: receiving, text: RECEIVE_TEXT, ways: [stopReceiving], replacedWays: [stopReceiving] },
  { name: 'a receive beside a no-address hand-over', set: async () => { await handedOver(false); await receiving(); }, text: RECEIVE_TEXT, ways: [], replacedWays: [] },
  { name: 'an unfinished no-address hand-over', set: () => handOverUnfinished(false), text: refused(`${NO_ADDRESS} as not finished`, UNFINISHED_ENDS), replacedText: refused(`${NO_ADDRESS} as not finished`, REJOIN_W),
    ways: [handOverAgain, cancel, receiveBack, runHere], replacedWays: [rejoinsTo('b.example')] },
  { name: 'a finished no-address hand-over', set: () => handedOver(false), text: refused(NO_ADDRESS, `The ${ENDS}`), replacedText: refused(NO_ADDRESS, REJOIN_W),
    ways: [cancel, receiveBack, runHere], replacedWays: [rejoinsTo('b.example')] },
  { name: 'a no-address hand-over, broken push', set: async () => { await handedOver(false); await brokenPush(); }, text: refused(NO_ADDRESS, `The ${ENDS_BROKEN}`), replacedText: refused(NO_ADDRESS, REJOIN_W),
    ways: [receiveBack, runHere], replacedWays: [rejoinsTo('b.example')] },
  { name: 'an unfinished hand-over with an address', set: () => handOverUnfinished(true), text: ADDRESS_TEXT(' as not finished'), ways: [cancel], replacedWays: [cancel] },
  { name: 'a finished hand-over with an address', set: () => handedOver(true), text: ADDRESS_TEXT(''), ways: [cancel, tookOver], replacedWays: [cancel, tookOver] },
  { name: 'a push not recorded as finished', set: () => pushed(false), text: refused(PUSHING, PUSHING_ENDS),
    replacedText: refused(PUSHING, `Cancel the move ends it; when srv took over, Cancel is refused and Rejoin as a copy follows ${RECORDED_W}`),
    ways: [cancelAsked, pushTookOver('srv.example')], replacedWays: [cancelAsked, pushTookOver('b.example')] },
  { name: 'a push that finished', set: () => pushed(true), text: refused('a push to srv is recorded as finished', 'Rejoin as a copy ends it: srv is the main'), replacedText: refused('a push to srv is recorded as finished', REJOIN_W),
    ways: [rejoinsTo('srv.example')], replacedWays: [rejoinsTo('b.example')] },
  { name: 'a backup made for a move', set: movedByFile, text: refused('a backup made for a move is recorded', 'Cancel the move ends it'), ways: [cancelAsked], replacedWays: [cancelAsked] },
  { name: 'a broken push into this database', set: brokenPush, text: refused(BROKEN, `A ${BROKEN_ENDS}`), replacedText: refused(BROKEN, REJOIN_W),
    ways: [restoreDump, receiveBack], replacedWays: [rejoinsTo('b.example')] },
  { name: 'a restore notice', set: noticed, text: `${NOTICE} Restore a dump again or dismiss the notice first.`, replacedText: `${NOTICE} Dismiss the notice first, or rejoin this machine as a copy of b.example.`,
    ways: [restoreDump, dismiss], replacedWays: [dismiss, rejoinsTo('b.example')] },
];

/** A press and a yes both refuse with this text, read nothing, change nothing, and never take the bot's op lock. */
async function refusedOnRecords(text: string): Promise<void> {
  const lock = vi.spyOn(containerManager, 'withExternalBotOp');
  const before = registryText();
  const dbBefore = JSON.stringify(fake.dbs['a-pg']);
  for (const args of [[false, ''], [true, 'an earlier question']] as Array<[boolean, string]>) {
    h.events.length = 0;
    expect(await keepThisMain('a', ...args)).toEqual({ success: false, status: 409, text });
    expect(h.events).toEqual([]);
  }
  expect(lock).not.toHaveBeenCalled();
  expect(registryText()).toBe(before);
  expect(JSON.stringify(fake.dbs['a-pg'])).toBe(dbBefore);
  lock.mockRestore();
}

describe('K9: while a move is recorded, Keep refuses on the records and names the way out', () => {
  it.each(ROWS)('$name: refused with the text whole', async ({ set, text }) => {
    await set();
    await refusedOnRecords(text);
  });
  it.each(ROWS)('$name, beside a replacement: refused with the text whole', async ({ set, text, replacedText }) => {
    await set();
    mark({ replacedBy: REPLACED });
    await refusedOnRecords(replacedText ?? text);
  });

  const ways = (pick: (r: Row) => Way[]) => ROWS.flatMap(r => pick(r).map(([way, run]) => ({ name: r.name, way, set: r.set, run })));
  it.each(ways(r => r.ways))('$name: the way out: $way', async ({ set, run }) => {
    await set();
    expect(await keepThisMain('a')).not.toHaveProperty('needsConfirm');
    await run();
  });
  it.each(ways(r => r.replacedWays))('$name, beside a replacement: the way out: $way', async ({ set, run }) => {
    await set();
    mark({ replacedBy: REPLACED });
    expect(await keepThisMain('a')).not.toHaveProperty('needsConfirm');
    await run();
  });

  it('a restore notice beside a recorded second main: the rejoin is named with the restore, as today', async () => {
    await noticed();
    mark({ mainConflict: CONFLICT });
    await refusedOnRecords(`${NOTICE} Restore a dump again or dismiss the notice first, or rejoin this machine as a copy of b.example.`);
    const line = () => switchView(containerManager.getBot('a')!).lines.find(l => l.startsWith('Two databases of '))!;
    expect(line()).toContain(' Keep this machine as the main is refused now, because a restore of r.dump has not finished cleanly here: restore a dump again or dismiss its notice. Or rejoin this machine as a copy of b.example');
    expect(fleetBackup.dismissShownRestoreNotice('a', AT)).toEqual({ dismissed: true });
    expect(line()).toContain(" Keep this machine as the main says what it found, asks, and then raises this one's generation;");
    await noticed();
    mark({ mainConflict: CONFLICT });
    await rejoinsTo('b.example')[1]();
  });

  it('a restore notice beside a hand-over that a second main lets Keep pass: only the dismissal is named, since a restore is refused there', async () => {
    await handedOver(false);
    mark({ mainConflict: CONFLICT });
    writeRegistry({ a: { ...stored('a'), fleetRestoreError: { file: 'r.dump', text: 'x', at: AT, doubt: true } } });
    await refusedOnRecords(`${NOTICE} Dismiss the notice first, or rejoin this machine as a copy of b.example.`);
    expect(switchView(containerManager.getBot('a')!).lines.find(l => l.startsWith('Two databases of '))).toContain(' has not finished cleanly here: dismiss its notice. Or rejoin');
  });

  it('the line of a replaced main names Keep only while a press asks', async () => {
    const line = () => switchView(containerManager.getBot('a')!).lines.find(l => l.includes(' replaced this database as the main on '))!;
    writeRegistry({ a: mainFixture({ maintenance: OFF }) });
    mark({ replacedBy: REPLACED });
    expect(line()).toContain(' Rejoin this machine as a copy. To keep this database instead, press Keep this machine as the main; it says what it found before it acts.');
    await noticed();
    mark({ replacedBy: REPLACED });
    expect(line()).toContain(' Rejoin this machine as a copy. Keep this machine as the main is refused now, because a restore of r.dump has not finished cleanly here: dismiss its notice.');
    writeRegistry({ a: mainFixture({ maintenance: OFF }) });
    mark({ replacedBy: REPLACED, handover: { mode: 'file', file: 'x.dump', phase: 'done', at: AT } });
    expect(line()).toContain(' Rejoin this machine as a copy. Keep this machine as the main is refused now, because a backup made for a move is recorded: Cancel the move ends it.');
    writeRegistry({ a: mainFixture({ maintenance: OFF }) });
    mark({ replacedBy: REPLACED, retiringAt: AT });
    expect(line()).toContain(' Rejoin this machine as a copy. Keep this machine as the main is refused now. The fleet database of this instance was being removed (since ');
  });

  it('the first of the table is named when several are recorded', async () => {
    await movedByFile();
    mark({ pushBroken: { at: AT, safetyDump: DUMP } });
    h.memoryNotice = 'r.dump';
    h.fence = { ok: true, on: true, owner: null, persisted: true };
    const FILE_TEXT = refused('a backup made for a move is recorded', 'Cancel the move ends it');
    await refusedOnRecords(FILE_TEXT);
    mark({ handover: null });
    await refusedOnRecords(refused(BROKEN, `A ${BROKEN_ENDS}`));
    mark({ pushBroken: null });
    h.memoryNotice = null;
    writeRegistry({ a: { ...stored('a'), fleetRestoreError: { file: 'r.dump', text: 'x', at: AT, doubt: true } } });
    await refusedOnRecords(`${NOTICE} Restore a dump again or dismiss the notice first.`);
  });

  it.each([
    ['one no known step left', { ok: true, on: true, owner: null, persisted: true }, "The bot's database is READ-ONLY, and this manager cannot tell which step left it so. This machine was not kept as the main and nothing was changed"],
    ['one that cannot be read', { ok: false, cls: 'other', error: 'timeout' }, "The manager could not read whether the bot's database is READ-ONLY (timeout), so this machine was not kept as the main and nothing was changed"],
  ])('a write fence, %s: refused before any other database or the notices are read', async (_n, fence, text) => {
    for (const patch of [{}, { replacedBy: REPLACED }, { mainConflict: CONFLICT, replacedBy: null }]) {
      mark(patch);
      h.fence = fence as any;
      const before = registryText();
      for (const args of [[false, ''], [true, 'an earlier question']] as Array<[boolean, string]>) {
        h.events.length = 0;
        expect(await keepThisMain('a', ...args)).toEqual({ success: false, status: 409, text });
        expect(h.events).toEqual(['fence-read']);
      }
      expect(gen()).toBe(3);
      expect(registryText()).toBe(before);
    }
  });

  it('no main database: refused; with a live copy the text names Take over, which its lane admits', async () => {
    writeRegistry({ a: { maintenance: OFF } });
    await refusedOnRecords(`This instance holds no main database, so there is nothing to keep as the main${NOTHING}`);
    writeRegistry({ a: copyFixture() });
    await refusedOnRecords(`This instance holds no main database, so there is nothing to keep as the main: press Take over to make its live copy the main${NOTHING}`);
    expect(await takeOverMain('a')).toMatchObject({ success: false, needsConfirm: true });
  });

  it('the database is being removed: refused with the text of an unfinished removal', async () => {
    writeRegistry({ a: mainFixture({ maintenance: OFF, fleetDb: { ...(mainFixture().fleetDb as object), retiringAt: AT } }) });
    await refusedOnRecords(`The fleet database of this instance was being removed (since ${AT}) and the removal did not finish, so its volume may already be gone and a start would create an empty database in its place. Run the decommission or the re-seed again to finish it${NOTHING}`);
  });

  it('a registry that does not read: refused with its fault, not as an unknown bot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fs.writeFileSync(registryFile(), '{ "instances": ');
    const fault = containerManager.registryFault();
    expect(fault).toMatch(/^The instance registry \(instances\.json\) cannot be read, so the bot list is unknown and every change is refused\./);
    for (const args of [[false, ''], [true, 'an earlier question']] as Array<[boolean, string]>) expect(await keepThisMain('a', ...args)).toMatchObject({ success: false, text: fault });
    expect(h.events).toEqual([]);
    expect(gen()).toBe(3);
    fs.rmSync(registryFile(), { force: true });
  });

  it('while another operation holds the bot the answer is the recorded move, not the running operation', async () => {
    await movedByFile();
    let free!: () => void;
    const held = containerManager.withExternalBotOp('a', 'backup', () => new Promise<void>(r => { free = r; }));
    const r = await keepThisMain('a');
    free();
    await held;
    expect(r.text).toBe(refused('a backup made for a move is recorded', 'Cancel the move ends it'));
  });

  it('the route refuses the same way, before it takes the lock', async () => {
    await movedByFile();
    const router = createBotRoutes({ clients: new Set() } as any);
    const layer = (router as any).stack.find((l: any) => l.route?.path === '/:id/fleet-keep-main' && l.route.methods.post);
    const lock = vi.spyOn(containerManager, 'withExternalBotOp');
    for (const body of [{}, { confirm: true, confirmRead: 'an earlier question' }]) {
      const res: any = { statusCode: 200 };
      res.status = (c: number) => { res.statusCode = c; return res; };
      res.json = (b: unknown) => { res.body = b; return res; };
      await layer.route.stack[layer.route.stack.length - 1].handle({ params: { id: 'a' }, query: {}, body }, res);
      expect({ status: res.statusCode, body: res.body }).toEqual({ status: 409, body: { success: false, error: refused('a backup made for a move is recorded', 'Cancel the move ends it') } });
    }
    expect(lock).not.toHaveBeenCalled();
  });

  it("a move recorded while the yes waits for the manager's check: refused after the wait, nothing raised", async () => {
    const q = await keepThisMain('a');
    expect(q).toMatchObject({ success: false, needsConfirm: true });
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    let reading = false;
    fake.dbs['a-pg'].beforeAnswer = () => { reading = true; return gate; };
    const tick = switchTick(Date.now());
    await pollUntil(() => reading);
    expect(switchTickOn('a')).toBe(true);
    const yes = keepThisMain('a', true, q.confirmRead);
    await new Promise(r => setTimeout(r, 50));
    mark({ handover: { mode: 'file', file: 'pre-move-x.dump', phase: 'done', at: AT } });
    open();
    await tick;
    expect(await yes).toEqual({ success: false, status: 409, text: refused('a backup made for a move is recorded', 'Cancel the move ends it') });
    expect(h.events).not.toContain('raise');
    expect(gen()).toBe(3);
  });
});

// ─── K10 ───

const LEAD = 'Make this machine the main of A? This database has generation 3.';
const W_READ = `b.example (b.example:5450) accepts writes with generation 3. It was recorded here on ${WHEN} as a second main, with generation 3.`;
const W_SILENT = `b.example (b.example:5450) was recorded here on ${WHEN} as a second main, with generation 3, and could not be read now: b.example did not answer.`;
const NOTICES = 'the switch notices could not be read (the bot is Off here)';
const NO_ADDRESS_COPY = 'a copy on a machine without an address (last connected from 203.0.113.7) has no address this manager can read, so whether it took over is not known';
const unread = (...reasons: string[]) => `The manager could not check everything: ${reasons.join('; ')}. What it could not read can hold a higher generation.`;
const HAND_OVER_Q = "The hand-over to slot_c stays recorded, and the bot does not start here until that is ended. slot_c has no address for other machines, so the manager cannot read it and can't confirm whether it took over. A take-over there writes generation 4, and what slot_c saved after it is not here. If slot_c is a main with a lower generation than this database's new one, its manager stops the bot there once it reads this database.";
const DONE_Q = 'The push to srv stays recorded, and the bot does not start here until that is ended. srv took over as the main with generation 4 and was not read now.';
const PUSHING_Q = 'The push to srv stays recorded, and the bot does not start here until that is ended. srv was not read now; if the push finished there, srv is the main with generation 4 or higher.';
const BROKEN_Q = 'The push into this database that did not finish stays recorded, and the bot does not start here until that is ended. The machine that pushed is not on record here and was not read; it ran as the main, so it can hold changes this database lacks.';
const question = (w: string, missing: string, move: string, target: number) => `${LEAD} ${w} ${missing} ${move} Confirm to raise this database to generation ${target}. Nothing is copied from another database: what was saved only there stays there. To go on with b.example instead, answer no, make it the main in its own Bot Manager, and rejoin this machine as its copy.`;
const PUSH_REFUSED = (from: string) => ` A push from ${from} into this database is refused while this database's generation is the higher one. Before that push, press Keep this machine as the main in that machine's manager, and again if the push is still refused for the generation.`;
const W_MANAGER = "The manager can't confirm when b.example's manager reads this generation: it checks every 5 minutes while it can reach this machine, then blocks its bot's login there and puts the bot in Off once it holds nothing it could not save.";
const W_COPY = "To make b.example a copy of this database, press Rejoin as a copy in its manager, which keeps a dump of its database first. When that is refused because of the timelines of the two databases, decommission the database there, which also dumps it first, and add a live copy with this machine's join code.";
const reply = (target: number, move: string, after: string, missing: string) => `This database holds generation ${target} now. ${move} ${after ? `${after.trim()} ` : ''}${W_MANAGER} ${W_COPY} ${missing}`;

interface Beside { name: string; set: () => Promise<unknown>; w: 'read' | 'silent'; target: number; missing: string; move: string; still: string; push: string; replaced: string; then: () => Promise<void> }
const NO_ADDRESS_MISSING = unread(NOTICES, NO_ADDRESS_COPY);
const RECEIVES = ' This database still waits to receive a main: for every way but the move back, press Stop receiving first.';
const BESIDE: Beside[] = [
  { name: 'an unfinished no-address hand-over', set: () => handOverUnfinished(false), w: 'read', target: 5, missing: NO_ADDRESS_MISSING, move: HAND_OVER_Q,
    still: `The hand-over to slot_c is still recorded: ${UNFINISHED_ENDS}.`, push: PUSH_REFUSED('slot_c'), replaced: refused(`${NO_ADDRESS} as not finished`, REJOIN_W),
    then: async () => { await receiveBack[1](); expect((await stopReceive('a')).success).toBe(true); expect((await runAgain('a', true)).success).toBe(true); expect(gen()).toBe(6); } },
  { name: 'a no-address hand-over and a receive', set: async () => { await handedOver(false); await receiving(); }, w: 'read', target: 5, missing: NO_ADDRESS_MISSING, move: HAND_OVER_Q,
    still: `The hand-over to slot_c is still recorded: the ${ENDS}.${RECEIVES}`, push: PUSH_REFUSED('slot_c'), replaced: RECEIVE_TEXT,
    then: async () => { await receiveBack[1](); expect((await stopReceive('a')).success).toBe(true); expect((await runAgain('a', true)).success).toBe(true); expect(gen()).toBe(6); } },
  { name: 'the same with a broken push as well', set: async () => { await handedOver(false); await brokenPush(); await receiving(); }, w: 'silent', target: 5, missing: NO_ADDRESS_MISSING, move: HAND_OVER_Q,
    still: `The hand-over to slot_c is still recorded: the ${ENDS_BROKEN}.${RECEIVES}`, push: PUSH_REFUSED('slot_c'), replaced: RECEIVE_TEXT,
    then: async () => { await receiveBack[1](); expect((await stopReceive('a')).success).toBe(true); await runHere[1](); } },
  { name: 'a push recorded as finished', set: () => pushed(true), w: 'read', target: 5, missing: unread(NOTICES), move: DONE_Q,
    still: 'The push to srv is still recorded: Rejoin as a copy ends it: srv is the main.', push: '', replaced: refused('a push to srv is recorded as finished', REJOIN_W),
    then: rejoinsTo('srv.example')[1] },
  { name: "a push at 'pushing', srv took over", set: () => pushed(false), w: 'read', target: 5, missing: unread(NOTICES), move: PUSHING_Q,
    still: `The push to srv is still recorded: ${PUSHING_ENDS}.`, push: '', replaced: refused(PUSHING, `Cancel the move ends it; when srv took over, Cancel is refused and Rejoin as a copy follows ${RECORDED_W}`),
    then: pushTookOver('srv.example')[1] },
  { name: "a push at 'pushing', srv is below it", set: () => pushed(false), w: 'silent', target: 5, missing: unread(NOTICES), move: PUSHING_Q,
    still: `The push to srv is still recorded: ${PUSHING_ENDS}.`, push: '', replaced: refused(PUSHING, `Cancel the move ends it; when srv took over, Cancel is refused and Rejoin as a copy follows ${RECORDED_W}`),
    then: cancelAsked[1] },
  { name: 'a broken push into this database alone', set: brokenPush, w: 'silent', target: 4, missing: unread(NOTICES), move: BROKEN_Q,
    still: `The push into this database that did not finish is still recorded: a ${BROKEN_ENDS}.`, push: PUSH_REFUSED('the machine that pushed'), replaced: refused(BROKEN, REJOIN_W),
    then: async () => { await restoreDump[1](); await receiveBack[1](); } },
];

describe('K10: a recorded second main beside a move that it blocks: Keep asks, raises, and leaves the move to its own lane', () => {
  it.each(BESIDE)('$name', async ({ set, w, target, missing, move, still, push: pushSentence, then }) => {
    await set();
    mark({ mainConflict: CONFLICT });
    peers = { 'srv.example': accepts(4, 'srv', true), 'copy.example': accepts(9, 'copy.example'), ...(w === 'read' ? { 'b.example': accepts(3, 'b.example') } : {}) };
    const before = registryText();
    h.events.length = 0;
    const text = question(w === 'read' ? W_READ : W_SILENT, missing, move, target);
    const q = await keepThisMain('a');
    expect(q).toEqual({ success: false, needsConfirm: true, status: 409, text, confirmRead: text });
    // The move's own machine is not read, and the press changes nothing.
    expect(h.events.filter(e => e.startsWith('probe:') || e.startsWith('mint:'))).toEqual(['probe:b.example']);
    for (const e of ['raise', 'block', 'open', 'end-sessions']) expect(h.events).not.toContain(e);
    expect(registryText()).toBe(before);
    expect(gen()).toBe(3);

    // Read through the manager: the file's secrets are encrypted anew at every save.
    const { mainConflict: _gone, ...rest } = structuredClone(containerManager.getBot('a')!.fleetDb!);
    if (rest.handover?.mode === 'push') {
      delete rest.handover.rejoinOwed;
      delete rest.handover.rejoinTriedAt;
    }
    expect(await keepThisMain('a', true, q.confirmRead)).toEqual({ success: true, text: reply(target, still, pushSentence, missing) });
    expect(gen()).toBe(target);
    expect(h.events).not.toContain('open');
    expect(h.events).not.toContain('block');
    expect(containerManager.getBot('a')!.fleetDb).toEqual(rest);
    await then();
  });

  it.each([
    ['is owed', { rejoinOwed: true as const }],
    ['did not start', { rejoinError: 'Rejoining srv as a copy did not start: the volume is busy. The manager tries again in 30 minutes, or press Rejoin as a copy.' }],
  ])('NM168: a finished push whose rebuild here %s: after the yes the check leaves this database alone, and Rejoin as a copy still ends the push', async (_what, marks) => {
    await pushed(true);
    const { rejoinOwed: _o, rejoinError: _e, rejoinTriedAt: _t, ...push } = containerManager.getBot('a')!.fleetDb!.handover!;
    mark({ mainConflict: CONFLICT, handover: { ...push, ...marks, rejoinTriedAt: 1 } });
    peers = { 'srv.example': accepts(4, 'srv', true), 'b.example': accepts(3, 'b.example') };
    const q = await keepThisMain('a');
    expect(await keepThisMain('a', true, q.confirmRead)).toMatchObject({ success: true });
    expect(containerManager.getBot('a')!.fleetDb!.handover).toEqual(push);
    const lines = switchView(containerManager.getBot('a')!).lines;
    expect(lines).toContain('A move is recorded: a push to srv.');
    expect(lines.filter(l => l.includes('The manager tries'))).toEqual([]);
    h.reseedCalls.length = 0;
    await switchTick(Date.now() + 60 * 60_000);
    expect(h.reseedCalls).toEqual([]);
    expect(gen()).toBe(5);
    await rejoinsTo('srv.example')[1]();
  });

  it('NM168: the raise of Keep stands and its record could not be saved: once the second main is gone the check still leaves this database alone', async () => {
    await pushed(true);
    const { rejoinOwed: _o, rejoinError: _e, rejoinTriedAt: _t, ...push } = containerManager.getBot('a')!.fleetDb!.handover!;
    mark({ mainConflict: CONFLICT, handover: { ...push, rejoinOwed: true, rejoinTriedAt: 1 } });
    peers = { 'srv.example': accepts(4, 'srv', true), 'b.example': accepts(3, 'b.example') };
    const q = await keepThisMain('a');
    h.failSwitchWrite = 'ENOSPC';
    expect((await keepThisMain('a', true, q.confirmRead)).text).toContain('ENOSPC');
    h.failSwitchWrite = null;
    expect(gen()).toBe(5);
    mark({ mainConflict: null });
    h.reseedCalls.length = 0;
    await switchTick(Date.now() + 60 * 60_000);
    expect(h.reseedCalls).toEqual([]);
    expect(containerManager.getBot('a')!.fleetDb!.handover).toEqual(push);
    await rejoinsTo('srv.example')[1]();
  });

  it("a push at 'pushing' whose machine the newest notice names: the notice is told, and srv is no other main to go on with or to make a copy", async () => {
    await pushed(false);
    h.app = true;
    mark({ mainConflict: CONFLICT });
    writeRegistry({ a: { ...stored('a'), maintenance: { ...OFF, state: 'maintenance' } } });
    peers = { 'b.example': accepts(3, 'b.example') };
    h.notice = () => ({ ok: true, status: 200, body: { success: true, notice: { generation: 4, machines: ['srv'], date: AT } } });
    const text = question(W_READ, `The newest switch notice, dated ${WHEN}, names srv as the main with generation 4.`, PUSHING_Q, 5);
    const q = await keepThisMain('a');
    expect(q.text).toBe(text);
    expect(await keepThisMain('a', true, q.confirmRead)).toEqual({ success: true, text: `This database holds generation 5 now. The push to srv is still recorded: ${PUSHING_ENDS}. ${W_MANAGER} ${W_COPY}` });
    expect(gen()).toBe(5);
  });

  it('a push whose machine is the recorded second main: srv is named with its record, and is no other main to go on with or to make a copy', async () => {
    await pushed(true);
    mark({ mainConflict: { ...CONFLICT, machine: 'srv', host: 'srv.example', port: 5440 } });
    const q = await keepThisMain('a');
    expect(q).toMatchObject({ success: false, needsConfirm: true });
    expect(q.text).toContain(`srv (srv.example:5440) was recorded here on ${WHEN} as a second main, with generation 3, and could not be read now`);
    expect(q.text).not.toContain('To go on with');
    const r = await keepThisMain('a', true, q.confirmRead);
    expect(r.success).toBe(true);
    expect(r.text).toBe(`This database holds generation 5 now. The push to srv is still recorded: Rejoin as a copy ends it: srv is the main. ${unread(NOTICES)}`);
  });

  it.each(BESIDE)('$name, with a replacement in place of the second main: refused', async ({ set, replaced }) => {
    await set();
    mark({ replacedBy: REPLACED });
    await refusedOnRecords(replaced);
  });

  it('a finished hand-over whose database is stopped: Keep says what it could not read, and changes nothing', async () => {
    await handedOver(false);
    mark({ mainConflict: CONFLICT });
    const down = 'Error response from daemon: container a-pg is not running';
    fake.dbs['a-pg'].fail['gen-read'] = down;
    const before = registryText();
    expect((await keepThisMain('a')).text).toBe(`The generation could not be raised (${down}); nothing was changed`);
    h.fence = { ok: false, cls: 'other', error: down };
    expect((await keepThisMain('a', true, 'an earlier question')).text).toBe(`The manager could not read whether the bot's database is READ-ONLY (${down}), so this machine was not kept as the main and nothing was changed`);
    expect(h.events).not.toContain('raise');
    expect(registryText()).toBe(before);
  });

  it('the exception passes neither a restore notice nor a write fence', async () => {
    await pushed(false);
    mark({ mainConflict: CONFLICT });
    h.fence = { ok: true, on: true, owner: null, persisted: true };
    expect((await keepThisMain('a', true, 'x')).text).toBe("The bot's database is READ-ONLY, and this manager cannot tell which step left it so. This machine was not kept as the main and nothing was changed");
    h.memoryNotice = 'r.dump';
    await refusedOnRecords(`${NOTICE} Dismiss the notice first, or rejoin this machine as a copy of b.example.`);
  });

  it.each([
    ['a hand-over to a machine with an address', () => handedOver(true), ADDRESS_TEXT('')],
    ['a backup made for a move', movedByFile, refused('a backup made for a move is recorded', 'Cancel the move ends it')],
    ['a receive with no hand-over', receiving, RECEIVE_TEXT],
  ])('a second main beside %s is no exception: refused', async (_n, set, text) => {
    await set();
    mark({ mainConflict: CONFLICT });
    await refusedOnRecords(text);
  });
});

// ─── K20 ───

describe("K20: after that Keep, the copy that took over: its manager's check, and a push back into this database", () => {
  /** slot_c took over at 4 from an unfinished hand-over; this machine, which runs again beside a second main, is kept at 5. */
  async function keptBesideTakeOver(): Promise<void> {
    writeRegistry({ a: mainFixture({ maintenance: OFF }), c: copyFixture({ fleetDbReplica: { ...PORTLESS } }) });
    await handOverUnfinished(false);
    fake.dbs['c-pg'] = freshDb({ recovery: true, generation: { ...fake.dbs['a-pg'].generation! }, handover: { ...fake.dbs['a-pg'].handover! } });
    expect((await takeOverMain('c')).success).toBe(true);
    expect(gen('c-pg')).toBe(4);
    h.sidecar['a-pg'] = true;
    fake.dbs['a-pg'].slots.slot_c = { active: false, state: '', replay: '0/5000000' };
    peers[COPY.primaryHost] = () => ({ kind: 'writable', systemId: '7001', timeline: 1, gen: { ...fake.dbs['a-pg'].generation! }, receiveMark: false });
    mark({ mainConflict: CONFLICT });
    const q = await keepThisMain('a');
    expect(q).toMatchObject({ success: false, needsConfirm: true });
    const kept = await keepThisMain('a', true, q.confirmRead);
    expect(kept.success).toBe(true);
    expect(kept.text).toContain(PUSH_REFUSED('slot_c').trim());
    expect(gen()).toBe(5);
    h.events.length = 0;
  }
  async function moveCodeHere(): Promise<string> {
    const r = await receive('a');
    expect(r).toMatchObject({ success: true, moveCode: expect.any(String) });
    answerPush('c', () => { const g = fake.dbs['a-pg'].generation!; return `${g.generation}|${g.machine}|${g.since ?? ''}`; });
    return r.moveCode!;
  }
  async function keepThere(target: number): Promise<void> {
    const q = await keepThisMain('c');
    expect(q).toMatchObject({ success: false, needsConfirm: true });
    expect(q.text).toContain('This database has generation 4.');
    expect(q.text).toContain('(main.invalid:15432) accepts writes with generation 5.');
    expect(q.text).toContain(`Confirm to raise this database to generation ${target}.`);
    expect((await keepThisMain('c', true, q.confirmRead)).success).toBe(true);
    expect(gen('c-pg')).toBe(target);
    expect(stored('c').fleetDb.replacedBy).toBeUndefined();
  }

  it("the check of slot_c's manager records the replacement and blocks its login; a push from there is refused until Keep there", async () => {
    await keptBesideTakeOver();
    await switchTick(Date.now() + 60 * 60_000);
    expect(stored('c').fleetDb.replacedBy).toMatchObject({ generation: 5, own: 4 });
    expect(h.events).toContain('block');
    const code = await moveCodeHere();
    // The recorded replacement refuses the push before its generation is compared.
    expect((await push('c', code)).text).toBe(`Another database replaced this one as the main; rejoin this machine as a copy instead${NOTHING}`);
    await keepThere(6);
    expect((await push('c', code)).text).toMatch(/^The database was pushed to main\.example and checked: 1 tables and 3 rows/);
  });

  it('before that check: the push is refused as a newer main, as the reply said; after Keep there it is admitted', async () => {
    await keptBesideTakeOver();
    const code = await moveCodeHere();
    expect((await push('c', code)).text).toBe(`The push was refused: main.example:5433 holds a newer main than this database (generation 5 from main.example; this database is at generation 4 from C), so a push would replace its data with older data${NOTHING}`);
    expect(stored('c').fleetDb.handover).toBeUndefined();
    await keepThere(6);
    expect((await push('c', code)).text).toMatch(/^The database was pushed to main\.example and checked: 1 tables and 3 rows/);
  });
});
