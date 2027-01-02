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
import { cancelHandOver, handOver, keepThisMain, rejoinComposed, replacedRestore, resetSwitchState, runAgain, SWITCH_TIMING, switchTick, switchTickOn, switchView, takeOverMain } from '../../src/instance/fleetSwitch';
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
const refused = (what: string, ends: string, follows = '') => `${NOT_KEPT}: ${what}. ${ends}; then press Keep this machine as the main.${follows}`;
/** Beside a replacement or a second main: the rejoin, or the presses that let Keep ask. */
const besideMain = (what: string, first: string) => `${NOT_KEPT}: ${what}. Rejoin this machine as a copy of b.example, or ${first}.`;
const THEN_KEEP = ' and then press Keep this machine as the main';
const BACK = "Receive a main here, then Push the main in slot_c's manager";
const UNFINISHED_ENDS = `Hand over again finishes it while slot_c's copy streams from this database, and Cancel the hand-over, the move back (${BACK}) or Run the main here again (if slot_c is lost for good) ends it`;
const ENDS = `move back (${BACK}), a Cancel the hand-over that slot_c's copy receives, or Run the main here again (if slot_c is lost for good) ends it`;
const ENDS_BROKEN = `move back (${BACK}) or Run the main here again (if slot_c is lost for good; it restores the dump ${DUMP} first) ends it`;
const CANCEL_MOVE = `press Cancel the move${THEN_KEEP}`;
const CANCEL_HAND_OVER = `press Cancel the hand-over${THEN_KEEP}`;
const BROKEN_ENDS = `restore of the dump ${DUMP}, or another push after Receive a main, ends it`;
const PUSHING_ENDS = 'Cancel the move ends it; when srv took over, Cancel is refused and Rejoin as a copy follows srv';
const DONE_ENDS = 'Rejoin as a copy ends it while srv is the main, and Cancel the move ends it when srv is lost for good';
const RESTORE_BROKEN = `restore the dump ${DUMP} with the bot in Maintenance or Off`;
const LOST = ' If srv is lost for good, press Cancel the move, which makes this machine the main again.';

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
const cancelLost: Way = ['Cancel the move, srv lost', async () => {
  const q = await cancelHandOver('a');
  expect(q).toMatchObject({ needsConfirm: true, confirmRead: 'unread' });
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

/** `kept`: beside a replacement Keep asks (NM149; its reply and what follows it are K10's rows). */
interface Row { name: string; set: () => Promise<unknown>; text: string; replacedText: string; kept?: true; ways: Way[]; replacedWays: Way[] }
const RECEIVE = 'this database is waiting to receive a main from another machine';
const RECEIVE_TEXT = refused(RECEIVE, 'Stop receiving ends it');
const RECEIVE_TEXT_W = besideMain(RECEIVE, `press Stop receiving${THEN_KEEP}`);
const ADDRESS = (tail: string) => `a hand-over to copy.example is recorded${tail}`;
const ADDRESS_TEXT = (tail: string) => refused(ADDRESS(tail), 'Cancel the hand-over ends it', ' When copy.example took over, Cancel is refused and this machine rejoins copy.example as a copy.');
const ADDRESS_TEXT_W = (tail: string) => besideMain(ADDRESS(tail), CANCEL_HAND_OVER);
const BACKUP = 'a backup made for a move is recorded';
const BACKUP_TEXT_W = besideMain(BACKUP, CANCEL_MOVE);
const KEPT = '';
const NO_ADDRESS = 'a hand-over to slot_c, which has no address for other machines, is recorded';
const PUSHING = 'a push to srv is recorded as not finished';
const BROKEN = 'a push into this database did not finish';
const NOTICE = `A restore of r.dump has not finished cleanly here (its notice is on the Database screen), so this machine was not kept as the main and nothing was changed.`;
const DISMISS = `dismiss the restore notice${THEN_KEEP}`;
const NOTICE_W = `${NOTICE} Rejoin this machine as a copy of b.example, or ${DISMISS}.`;

const ROWS: Row[] = [
  { name: 'a receive', set: receiving, text: RECEIVE_TEXT, replacedText: RECEIVE_TEXT_W, ways: [stopReceiving], replacedWays: [stopReceiving] },
  { name: 'a receive beside a no-address hand-over', set: async () => { await handedOver(false); await receiving(); }, text: RECEIVE_TEXT, replacedText: KEPT, kept: true, ways: [], replacedWays: [] },
  { name: 'an unfinished no-address hand-over', set: () => handOverUnfinished(false), text: refused(`${NO_ADDRESS} as not finished`, UNFINISHED_ENDS), replacedText: KEPT, kept: true,
    ways: [handOverAgain, cancel, receiveBack, runHere], replacedWays: [rejoinsTo('b.example')] },
  { name: 'a finished no-address hand-over', set: () => handedOver(false), text: refused(NO_ADDRESS, `The ${ENDS}`), replacedText: KEPT, kept: true,
    ways: [cancel, receiveBack, runHere], replacedWays: [rejoinsTo('b.example')] },
  { name: 'a no-address hand-over, broken push', set: async () => { await handedOver(false); await brokenPush(); }, text: refused(NO_ADDRESS, `The ${ENDS_BROKEN}`), replacedText: KEPT, kept: true,
    ways: [receiveBack, runHere], replacedWays: [rejoinsTo('b.example')] },
  { name: 'an unfinished hand-over with an address', set: () => handOverUnfinished(true), text: ADDRESS_TEXT(' as not finished'), replacedText: ADDRESS_TEXT_W(' as not finished'), ways: [cancel], replacedWays: [cancel] },
  { name: 'a finished hand-over with an address', set: () => handedOver(true), text: ADDRESS_TEXT(''), replacedText: ADDRESS_TEXT_W(''), ways: [cancel, tookOver], replacedWays: [cancel, tookOver] },
  { name: 'a push not recorded as finished', set: () => pushed(false), text: refused(PUSHING, 'Cancel the move ends it', ' When srv took over, Cancel is refused and Rejoin as a copy follows srv.'),
    replacedText: besideMain(PUSHING, CANCEL_MOVE),
    ways: [cancelAsked, pushTookOver('srv.example')], replacedWays: [cancelAsked, pushTookOver('b.example')] },
  { name: 'a push that finished', set: () => pushed(true), text: refused('a push to srv is recorded as finished', 'Cancel the move ends it when srv is lost for good', ' Rejoin as a copy ends it while srv is the main.'), replacedText: KEPT, kept: true,
    ways: [rejoinsTo('srv.example'), cancelLost], replacedWays: [rejoinsTo('b.example')] },
  { name: 'a backup made for a move', set: movedByFile, text: refused(BACKUP, 'Cancel the move ends it'), replacedText: BACKUP_TEXT_W, ways: [cancelAsked], replacedWays: [cancelAsked] },
  { name: 'a broken push into this database', set: brokenPush, text: refused(BROKEN, `A ${BROKEN_ENDS}`), replacedText: besideMain(BROKEN, RESTORE_BROKEN),
    ways: [restoreDump, receiveBack], replacedWays: [restoreDump, rejoinsTo('b.example')] },
  { name: 'a restore notice', set: noticed, text: `${NOTICE} Restore a dump again or dismiss the notice first.`, replacedText: NOTICE_W,
    ways: [restoreDump, dismiss], replacedWays: [restoreDump, dismiss, rejoinsTo('b.example')] },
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
  it.each(ROWS.filter(r => !r.kept))('$name, beside a replacement: refused with the text whole', async ({ set, replacedText }) => {
    await set();
    mark({ replacedBy: REPLACED });
    await refusedOnRecords(replacedText);
  });

  const ways = (pick: (r: Row) => Way[]) => ROWS.flatMap(r => pick(r).map(([way, run]) => ({ name: r.name, way, set: r.set, run })));
  it.each(ways(r => r.ways))('$name: the way out: $way', async ({ set, run }) => {
    await set();
    expect(await keepThisMain('a')).not.toHaveProperty('needsConfirm');
    await run();
  });
  it.each(ways(r => r.replacedWays))('$name, beside a replacement: the way out: $way', async ({ name, set, run }) => {
    await set();
    mark({ replacedBy: REPLACED });
    expect(!!(await keepThisMain('a')).needsConfirm).toBe(!!ROWS.find(r => r.name === name)!.kept);
    await run();
  });

  it('a restore notice beside a recorded second main: the rejoin is named first, then the dismissal and Keep', async () => {
    await noticed();
    mark({ mainConflict: CONFLICT });
    await refusedOnRecords(NOTICE_W);
    const line = () => switchView(containerManager.getBot('a')!).lines.find(l => l.startsWith('Two databases of '))!;
    expect(line()).toContain(' Keep this machine as the main is refused now, because a restore of r.dump has not finished cleanly here: dismiss the restore notice and then press Keep this machine as the main. Or rejoin this machine as a copy of b.example');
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
    await refusedOnRecords(NOTICE_W);
    expect(switchView(containerManager.getBot('a')!).lines.find(l => l.startsWith('Two databases of '))).toContain(' has not finished cleanly here: dismiss the restore notice and then press Keep this machine as the main. Or rejoin');
  });

  it('the line of a replaced main names Keep only while a press asks', async () => {
    const line = () => switchView(containerManager.getBot('a')!).lines.find(l => l.includes(' replaced this database as the main on '))!;
    writeRegistry({ a: mainFixture({ maintenance: OFF }) });
    mark({ replacedBy: REPLACED });
    expect(line()).toContain(' Rejoin this machine as a copy. To keep this database instead, press Keep this machine as the main; it says what it found before it acts.');
    await noticed();
    mark({ replacedBy: REPLACED });
    expect(line()).toContain(' Rejoin this machine as a copy. Keep this machine as the main is refused now, because a restore of r.dump has not finished cleanly here: dismiss the restore notice and then press Keep this machine as the main.');
    writeRegistry({ a: mainFixture({ maintenance: OFF }) });
    mark({ replacedBy: REPLACED, handover: { mode: 'file', file: 'x.dump', phase: 'done', at: AT } });
    expect(line()).toContain(' Rejoin this machine as a copy. Keep this machine as the main is refused now, because a backup made for a move is recorded: press Cancel the move and then press Keep this machine as the main.');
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
const R_READ = `b.example (b.example:5450) accepts writes with generation 5. It was recorded here on ${WHEN} as the main that replaced this database, with generation 5.`;
const R_SILENT = `b.example (b.example:5450) was recorded here on ${WHEN} as the main that replaced this database, with generation 5, and could not be read now: b.example did not answer.`;
const STOPPED_AGAIN = ' This database, which the manager started for this, is stopped again.';
const question = (w: string, missing: string, move: string, target: number) => `${LEAD} ${w} ${missing} ${move} Confirm to raise this database to generation ${target}. Nothing is copied from another database: what was saved only there stays there. To go on with b.example instead, answer no, make it the main in its own Bot Manager, and rejoin this machine as its copy.`;
const PUSH_REFUSED = (from: string) => ` A push from ${from} into this database is refused while this database's generation is the higher one. Before that push, press Keep this machine as the main in that machine's manager, and again if the push is still refused for the generation.`;
const W_MANAGER = "The manager can't confirm when b.example's manager reads this generation: it checks every 5 minutes while it can reach this machine, then blocks its bot's login there and puts the bot in Off once it holds nothing it could not save.";
const W_COPY = "To make b.example a copy of this database, press Rejoin as a copy in its manager, which keeps a dump of its database first. When that is refused because of the timelines of the two databases, decommission the database there, which also dumps it first, and add a live copy with this machine's join code.";
const reply = (target: number, move: string, after: string, missing: string) => `This database holds generation ${target} now. ${move} ${after ? `${after.trim()} ` : ''}${W_MANAGER} ${W_COPY} ${missing}`;

interface Beside { name: string; set: () => Promise<unknown>; w: 'read' | 'silent'; target: number; missing: string; move: string; still: string; push: string; replaced?: string; stopped?: true; then: (kept: number) => Promise<void> }
const NO_ADDRESS_MISSING = unread(NOTICES, NO_ADDRESS_COPY);
const RECEIVES = ' This database still waits to receive a main: for every way but the move back, press Stop receiving first.';
const BESIDE: Beside[] = [
  { name: 'an unfinished no-address hand-over', set: () => handOverUnfinished(false), w: 'read', target: 5, missing: NO_ADDRESS_MISSING, move: HAND_OVER_Q,
    still: `The hand-over to slot_c is still recorded: ${UNFINISHED_ENDS}.`, push: PUSH_REFUSED('slot_c'), stopped: true,
    then: async (kept) => { await receiveBack[1](); expect((await stopReceive('a')).success).toBe(true); expect((await runAgain('a', true)).success).toBe(true); expect(gen()).toBe(kept + 1); } },
  { name: 'a no-address hand-over and a receive', set: async () => { await handedOver(false); await receiving(); }, w: 'read', target: 5, missing: NO_ADDRESS_MISSING, move: HAND_OVER_Q,
    still: `The hand-over to slot_c is still recorded: the ${ENDS}.${RECEIVES}`, push: PUSH_REFUSED('slot_c'),
    then: async (kept) => { await receiveBack[1](); expect((await stopReceive('a')).success).toBe(true); expect((await runAgain('a', true)).success).toBe(true); expect(gen()).toBe(kept + 1); } },
  { name: 'the same with a broken push as well', set: async () => { await handedOver(false); await brokenPush(); await receiving(); }, w: 'silent', target: 5, missing: NO_ADDRESS_MISSING, move: HAND_OVER_Q,
    still: `The hand-over to slot_c is still recorded: the ${ENDS_BROKEN}.${RECEIVES}`, push: PUSH_REFUSED('slot_c'),
    then: async () => { await receiveBack[1](); expect((await stopReceive('a')).success).toBe(true); await runHere[1](); } },
  { name: 'a push recorded as finished', set: () => pushed(true), w: 'read', target: 5, missing: unread(NOTICES), move: DONE_Q,
    still: `The push to srv is still recorded: ${DONE_ENDS}.`, push: '',
    then: rejoinsTo('srv.example')[1] },
  { name: 'a push recorded as finished, srv lost too', set: () => pushed(true), w: 'silent', target: 5, missing: unread(NOTICES), move: DONE_Q,
    still: `The push to srv is still recorded: ${DONE_ENDS}.`, push: '',
    then: async (kept) => { peers = {}; await cancelLost[1](); expect(gen()).toBe(kept + 1); } },
  { name: "a push at 'pushing', srv took over", set: () => pushed(false), w: 'read', target: 5, missing: unread(NOTICES), move: PUSHING_Q,
    still: `The push to srv is still recorded: ${PUSHING_ENDS}.`, push: '', replaced: besideMain(PUSHING, CANCEL_MOVE),
    then: pushTookOver('srv.example')[1] },
  { name: "a push at 'pushing', srv is below it", set: () => pushed(false), w: 'silent', target: 5, missing: unread(NOTICES), move: PUSHING_Q,
    still: `The push to srv is still recorded: ${PUSHING_ENDS}.`, push: '', replaced: besideMain(PUSHING, CANCEL_MOVE),
    then: cancelAsked[1] },
  { name: 'a broken push into this database alone', set: brokenPush, w: 'silent', target: 4, missing: unread(NOTICES), move: BROKEN_Q,
    still: `The push into this database that did not finish is still recorded: a ${BROKEN_ENDS}.`, push: PUSH_REFUSED('the machine that pushed'), replaced: besideMain(BROKEN, RESTORE_BROKEN),
    then: async () => { await restoreDump[1](); await receiveBack[1](); } },
];

describe('K10: a recorded second main beside a move that it blocks: Keep asks, raises, and leaves the move to its own lane', () => {
  const OTHERS = [
    { other: 'a second main', record: { mainConflict: CONFLICT }, read: W_READ, silent: W_SILENT, above: 0 },
    { other: 'a replacement', record: { replacedBy: REPLACED }, read: R_READ, silent: R_SILENT, above: 1 },
  ];
  it.each(OTHERS.flatMap(o => BESIDE.filter(b => !b.replaced || !o.record.replacedBy).map(b => ({ ...b, ...o, target: b.target + o.above }))))('$name, beside $other', async ({ set, w, target, missing, move, still, push: pushSentence, stopped, then, record, read, silent }) => {
    await set();
    mark(record);
    expect(h.sidecar['a-pg'] === false).toBe(!!stopped);
    peers = { 'srv.example': accepts(4, 'srv', true), 'copy.example': accepts(9, 'copy.example'), ...(w === 'read' ? { 'b.example': accepts(record.replacedBy ? 5 : 3, 'b.example') } : {}) };
    const before = registryText();
    h.events.length = 0;
    const text = question(w === 'read' ? read : silent, missing, move, target);
    const q = await keepThisMain('a');
    expect(q).toEqual({ success: false, needsConfirm: true, status: 409, text, confirmRead: text });
    // The move's own machine is not read, and the press changes nothing.
    expect(h.events.filter(e => e.startsWith('probe:') || e.startsWith('mint:'))).toEqual(['probe:b.example']);
    for (const e of ['raise', 'block', 'open', 'end-sessions']) expect(h.events).not.toContain(e);
    expect(registryText()).toBe(before);
    expect(gen()).toBe(3);
    expect(h.events.filter(e => e.startsWith('db-'))).toEqual(stopped ? ['db-start:override', 'db-stop'] : []);

    // Read through the manager: the file's secrets are encrypted anew at every save.
    const { mainConflict: _gone, replacedBy: _ended, ...rest } = structuredClone(containerManager.getBot('a')!.fleetDb!);
    if (rest.handover?.mode === 'push') {
      delete rest.handover.rejoinOwed;
      delete rest.handover.rejoinTriedAt;
    }
    expect(await keepThisMain('a', true, q.confirmRead)).toEqual({ success: true, text: `${reply(target, still, pushSentence, missing)}${stopped ? STOPPED_AGAIN : ''}` });
    expect(gen()).toBe(target);
    expect(h.events).not.toContain('open');
    expect(h.events).not.toContain('block');
    expect(containerManager.getBot('a')!.fleetDb).toEqual(rest);
    expect(h.sidecar['a-pg'] === false).toBe(!!stopped);
    await then(target);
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
    expect(lines).toContain(`A move is recorded: a push to srv.${LOST}`);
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
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await switchTick(Date.now() + 60 * 60_000);
    const logs = log.mock.calls.map(c => String(c[0]));
    log.mockRestore();
    expect(logs).toContain('[Switch] A: this database holds generation 5, above the push to srv, so the manager does not rebuild it by itself; Rejoin as a copy does');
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
    expect(q.text).toContain(`srv (srv.example:5440) was recorded here on ${WHEN} as a second main, with generation 3, and could not be read now: Keep this machine as the main does not read the machine of a recorded push.`);
    expect(q.text).not.toContain('To go on with');
    const r = await keepThisMain('a', true, q.confirmRead);
    expect(r.success).toBe(true);
    expect(r.text).toBe(`This database holds generation 5 now. The push to srv is still recorded: ${DONE_ENDS}. ${unread(NOTICES)}`);
  });

  it('NM180 a push whose machine is only in the list of copies: the push names it, and only the other copy is told as unread', async () => {
    await pushed(true);
    mark({ mainConflict: CONFLICT });
    const listed = { port: 5440, cert: COPY_PEM };
    fake.dbs['a-pg'].addresses = [
      { ...listed, host: 'srv.example', machine: 'srv', slot: 'fleet_standby_cccccccccccccccccccccccccccccccc' },
      { ...listed, host: 'd.example', machine: 'd.example', slot: 'fleet_standby_dddddddddddddddddddddddddddddddd' },
    ];
    expect((await keepThisMain('a')).text).toBe(question(W_SILENT, unread(NOTICES, 'd.example did not answer'), DONE_Q, 5));
  });

  it('NM180 a hand-over recorded with neither a machine nor a generation: the question says that they are not on record', async () => {
    mark({ mainConflict: CONFLICT, handover: { mode: 'stream', phase: 'stopped', slot: 'slot_c', at: AT } });
    const move = "The hand-over to another machine stays recorded, and the bot does not start here until that is ended. another machine has no address for other machines, so the manager cannot read it and can't confirm whether it took over. A take-over there writes a generation that is not on record here, and what another machine saved after it is not here. If another machine is a main with a lower generation than this database's new one, its manager stops the bot there once it reads this database.";
    const text = (await keepThisMain('a')).text;
    expect(text).toContain(` ${move} Confirm to raise this database to generation 4.`);
  });

  it.each(BESIDE.filter(b => b.replaced))('$name, with a replacement in place of the second main: refused', async ({ set, replaced }) => {
    await set();
    mark({ replacedBy: REPLACED });
    await refusedOnRecords(replaced!);
  });

  describe.each([['a second main', { mainConflict: CONFLICT }, 5], ['a replacement', { replacedBy: REPLACED }, 6]])('NM150: a finished hand-over whose database is stopped, beside %s', (_n, record, target) => {
    beforeEach(async () => {
      await handedOver(false);
      mark(record);
      h.sidecar['a-pg'] = false;
      h.events.length = 0;
    });
    const dbEvents = () => h.events.filter(e => e.startsWith('db-') || e === 'fence-read' || e === 'raise');

    it('the press starts it for the read and stops it again; the yes raises it, and Run the main here again then ends the hand-over', async () => {
      const q = await keepThisMain('a');
      expect(q).toMatchObject({ success: false, needsConfirm: true, text: q.confirmRead });
      expect(dbEvents()).toEqual(['db-start:override', 'fence-read', 'db-stop']);
      expect(gen()).toBe(3);
      h.events.length = 0;
      const r = await keepThisMain('a', true, q.confirmRead);
      expect(r.success).toBe(true);
      expect(r.text.endsWith(STOPPED_AGAIN)).toBe(true);
      expect(dbEvents()).toEqual(['db-start:override', 'fence-read', 'raise', 'db-stop']);
      expect(gen()).toBe(target);
      expect(stored('a').fleetDb).toMatchObject({ handover: { phase: 'stopped' } });
      expect(stored('a').fleetDb.replacedBy ?? stored('a').fleetDb.mainConflict).toBeUndefined();
      await runHere[1]();
      expect(gen()).toBe(target + 1);
      expect(h.sidecar['a-pg']).toBe(true);
    });

    it('a generation that does not read: refused, and the database is stopped again', async () => {
      fake.dbs['a-pg'].fail['gen-read'] = 'FATAL:  the database system is starting up';
      const before = registryText();
      expect(await keepThisMain('a', true, 'an earlier question')).toEqual({ success: false, status: 409, text: 'The generation could not be raised (FATAL:  the database system is starting up); nothing was changed' });
      expect(dbEvents()).toEqual(['db-start:override', 'fence-read', 'db-stop']);
      expect(registryText()).toBe(before);
    });

    it('a start that fails: refused, nothing read; a container that came up is stopped again', async () => {
      h.dbStart = { success: false, error: 'port 5432 is in use', ran: true };
      expect(await keepThisMain('a')).toEqual({ success: false, status: 409, text: "This machine's database is stopped and did not start (port 5432 is in use), so this machine was not kept as the main and nothing was changed" });
      expect(dbEvents()).toEqual(['db-start:override', 'db-stop']);
    });

    it('a stop that fails is told, after the question and after a refusal', async () => {
      h.dbStop = { success: false, error: 'timeout' };
      const LEFT = ' This database, which the manager started for this, still runs (timeout).';
      const q = await keepThisMain('a');
      expect(q.needsConfirm).toBe(true);
      expect(q.text).toBe(`${q.confirmRead}${LEFT}`);
      h.sidecar['a-pg'] = false;
      h.dbStart = { success: false, error: 'x', ran: true };
      expect((await keepThisMain('a')).text).toBe(`This machine's database is stopped and did not start (x), so this machine was not kept as the main.${LEFT}`);
    });

    it('a refusal after which the database still runs does not say that nothing was changed', async () => {
      fake.dbs['a-pg'].fail['gen-read'] = 'FATAL:  the database system is starting up';
      h.dbStop = { success: false, error: 'timeout' };
      expect((await keepThisMain('a', true, 'an earlier question')).text).toBe('The generation could not be raised (FATAL:  the database system is starting up). This database, which the manager started for this, still runs (timeout).');
    });

    it('docker does not say whether it runs: nothing is started or stopped', async () => {
      h.sidecar['a-pg'] = null;
      await keepThisMain('a');
      expect(h.events.filter(e => e.startsWith('db-'))).toEqual([]);
    });
  });

  const FENCE_LEFT = ' This database is READ-ONLY under a write fence of a re-seed (started 2025-12-01 14:40 UTC), so Running is refused until that is lifted. To keep its data as it is, lift it by hand from inside the database container';
  it.each([
    ['a push that finished', () => pushed(true), ' End the push first: a restore is refused while it is recorded, and Cancel the move does not need the fence lifted.', cancelLost],
    ['a hand-over to a machine without an address', () => handedOver(false), ' End the hand-over first: a restore is refused while it is recorded, and Run the main here again does not need the fence lifted.', runHere],
  ] as Array<[string, () => Promise<void>, string, Way]>)('NM149: a write fence left on beside a replacement and %s, both machines lost: Keep raises past it and names it, and the move then ends', async (_n, set, first, end) => {
    await set();
    mark({ replacedBy: REPLACED });
    h.fence = { ok: true, on: true, owner: 'reseed:1764600000000', persisted: true };
    fake.dbs['a-pg'].readOnly = true;
    const q = await keepThisMain('a');
    expect(q.needsConfirm, q.text).toBe(true);
    const r = await keepThisMain('a', true, q.confirmRead);
    expect(r.success, r.text).toBe(true);
    expect(r.text).toContain(FENCE_LEFT);
    expect(r.text).toContain(first);
    expect(gen()).toBe(6);
    expect(stored('a').fleetDb.replacedBy).toBeUndefined();
    // The way's own check asks Keep, which refuses for the fence once no move is recorded, so the fence ends with the move here.
    const real = containerManager.updateInstanceFleetDbSwitch;
    vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(((id: string, p: any) => { real(id, p); if (p.handover === null) h.fence = { ok: true, on: false }; }) as any);
    await end[1]();
    expect(gen()).toBe(7);
  });

  it('NM149: beside those moves a write fence that does not read still refuses Keep', async () => {
    await pushed(true);
    mark({ replacedBy: REPLACED });
    h.fence = { ok: false, cls: 'other', error: 'timeout' };
    expect((await keepThisMain('a')).text).toBe("The manager could not read whether the bot's database is READ-ONLY (timeout), so this machine was not kept as the main and nothing was changed");
  });

  it('NM150: Run the main here again beside a replacement is refused, and its text names Keep', async () => {
    await handedOver(false);
    mark({ replacedBy: REPLACED });
    expect((await runAgain('a', true)).text).toBe(`Another database replaced this one as the main; rejoin this machine as a copy, or press Keep this machine as the main${NOTHING}`);
  });

  it('the exception passes neither a restore notice nor a write fence', async () => {
    await pushed(false);
    mark({ mainConflict: CONFLICT });
    h.fence = { ok: true, on: true, owner: null, persisted: true };
    expect((await keepThisMain('a', true, 'x')).text).toBe("The bot's database is READ-ONLY, and this manager cannot tell which step left it so. This machine was not kept as the main and nothing was changed");
    h.memoryNotice = 'r.dump';
    await refusedOnRecords(NOTICE_W);
  });

  it.each([
    ['a hand-over to a machine with an address', () => handedOver(true), ADDRESS_TEXT_W('')],
    ['a backup made for a move', movedByFile, BACKUP_TEXT_W],
    ['a receive with no hand-over', receiving, RECEIVE_TEXT_W],
  ])('a second main beside %s is no exception: refused', async (_n, set, text) => {
    await set();
    mark({ mainConflict: CONFLICT });
    await refusedOnRecords(text);
  });
});

/** The registry without what every restore under the lock leaves: its outcome, and the passwords encrypted anew at each save. */
const recordsIn = (text: string): any => {
  const { instances } = JSON.parse(text, (_key, value) => (typeof value === 'string' && value.startsWith('v2:') ? 'encrypted' : value));
  return Object.fromEntries(Object.entries<any>(instances).map(([id, { lastWork: _work, failedWork: _failed, ...rest }]) => [id, rest]));
};

describe('NM149: a restore on a replaced main reads the other databases it knows, too', () => {
  const SINCE = " Another machine can have taken over from b.example since, with a higher generation. If one did, answer no and rejoin this machine as a copy with that machine's join code: a restore here makes a second main beside it, without what the bot saved there.";
  const ask = async () => { const r = await replacedRestore('a', 'x.dump'); if (!r || !('ask' in r)) throw new Error(JSON.stringify(r)); return r; };
  beforeEach(() => {
    mark({ replacedBy: REPLACED });
    fake.dbs['a-pg'].addresses[0].slot = 'fleet_standby_cccccccccccccccccccccccccccccccc';
  });

  it.each([5, 7])('b.example is lost and its copy took over at %i: refused, naming that machine', async (g) => {
    peers['copy.example'] = accepts(g, 'copy.example');
    expect(await replacedRestore('a', 'x.dump')).toEqual({ refuse: `copy.example (copy.example:5434) accepts writes now with generation ${g}, not below the 5 of b.example, the main recorded here as the one that replaced this database, so a restore here would make a second main; rejoin this machine as a copy with copy.example's join code instead. If the bot is to go on here all the same, stop the bot on copy.example with "Also stop its database" ticked (if it is stopped already, stop its database on copy.example), then restore again` });
  });
  it('neither answers: the question says what was not read and that another machine can be the main', async () => {
    const r = await ask();
    expect(r.above).toBe(5);
    expect(r.ask).toContain(`it could not be read now: b.example did not answer. The manager could not check everything: copy.example did not answer. What it could not read can hold a higher generation.${SINCE} Restore x.dump here only if b.example is lost for good`);
  });
  it.each([
    ['a copy above the recorded generation', follows(7), 7, ' copy.example (copy.example:5434) is a live copy with generation 7, above the 5 of b.example, so another database can be the main.'],
    ['a main below it', accepts(4, 'copy.example'), 5, ' copy.example (copy.example:5434) accepts writes with generation 4, below 5.'],
    ['a database that a push runs into', () => ({ ...(accepts(8, 'copy.example')() as object), receiveMark: true }), 8, ' copy.example (copy.example:5434) accepts writes with generation 8, but it is receiving a push, or holds one that did not finish.'],
  ])('the other one answers as %s: the question says so, and the restore goes above it', async (_n, peer, above, says) => {
    peers['copy.example'] = peer;
    const r = await ask();
    expect(r.above).toBe(above);
    expect(r.ask).toContain(`${says}${SINCE} Restore x.dump here`);
  });
  it('b.example itself answers as a copy, so another one is the main: the question says that what the bot saved there is lost', async () => {
    peers = { 'b.example': follows(6), 'copy.example': follows(5) };
    const r = await ask();
    expect(r.above).toBe(6);
    expect(r.ask).toContain(` and b.example is a live copy with generation 6 now, so another database can be the main.${SINCE} Restore x.dump here`);
    expect(r.ask).not.toContain('could not check everything');
  });
  it('the list of copies does not read: the question says so', async () => {
    h.sidecar['a-pg'] = false;
    delete (fake.dbs as Record<string, unknown>)['a-pg'];
    expect((await ask()).ask).toContain(" The manager could not check everything: the list of this database's copies could not be read (");
  });

  const STARTING = 'FATAL:  the database system is starting up';
  it.each([
    ['runs and does not answer yet', true],
    ['is not told by docker as running or stopped', null],
  ])('NM179: this database %s: its list fails up to the login check of the restore and is read again after it, and a copy that took over is refused by name', async (_n, runs) => {
    const d = fake.dbs['a-pg'];
    const silent = { 'own-peers': STARTING, 'copies-read': STARTING };
    writeDump();
    h.sidecar['a-pg'] = runs;
    peers['copy.example'] = accepts(7, 'copy.example');
    d.fail = silent;
    const q = (await fleetBackup.restoreFleetBackup('a', DUMP)).confirm!;
    expect(q.text).toContain(`the list of this database's copies could not be read (${STARTING})`);
    const before = registryText();
    // Every read of the list fails until the login check proves that the database answers.
    d.beforeAnswer = () => { d.fail = h.events.includes('require-maintenance') ? {} : silent; };
    const r = await fleetBackup.restoreFleetBackup('a', DUMP, { replaced: q.text });
    expect(r.error).toMatch(new RegExp(`^The dump ${DUMP} was not restored, and nothing was changed: copy\\.example \\(copy\\.example:5434\\) accepts writes now with generation 7`));
    expect(r.confirm).toBeUndefined();
    expect(h.events.filter(e => e.startsWith('fence') || e.startsWith('stop-bot') || e.startsWith('dump'))).toEqual([]);
    expect(recordsIn(registryText())).toEqual(recordsIn(before));
  });
  it('NM179: the list does not read after the login check either: the yes, whose question said so, lets the restore go on', async () => {
    const d = fake.dbs['a-pg'];
    writeDump();
    d.fail = { 'copies-read': 'ERROR:  permission denied for table copies' };
    const q = (await fleetBackup.restoreFleetBackup('a', DUMP)).confirm!;
    expect(q.text).toContain("the list of this database's copies could not be read (ERROR:  permission denied for table copies)");
    const r = await fleetBackup.restoreFleetBackup('a', DUMP, { replaced: q.text });
    expect(h.events).toContain('require-maintenance');
    expect(r.confirm).toBeUndefined();
    // The fake holds no pg_dump archive, so the restore ends at its next step, the read of the dump.
    expect(r.error).toContain('it is not a pg_dump archive');
  });
  it('NM179: only a list that did not read is marked for another read', async () => {
    expect(await ask()).not.toHaveProperty('unlisted');
    fake.dbs['a-pg'].fail = { 'copies-read': STARTING };
    expect(await ask()).toMatchObject({ unlisted: true });
  });

  describe('this database is stopped', () => {
    const NOT_RUNNING = 'Error response from daemon: container a-pg is not running';
    const dbEvents = () => h.events.filter(e => e.startsWith('db-') || e === 'require-maintenance');
    const TOOK_OVER = "copy.example (copy.example:5434) accepts writes now with generation 7, not below the 5 of b.example, the main recorded here as the one that replaced this database, so a restore here would make a second main; rejoin this machine as a copy with copy.example's join code instead. If the bot is to go on here all the same, stop the bot on copy.example with \"Also stop its database\" ticked (if it is stopped already, stop its database on copy.example), then restore again";
    const restore = (replaced?: string) => fleetBackup.restoreFleetBackup('a', DUMP, replaced === undefined ? {} : { replaced });
    beforeEach(() => {
      const d = fake.dbs['a-pg'];
      d.beforeAnswer = () => { d.fail = h.sidecar['a-pg'] === false ? { 'own-peers': NOT_RUNNING, 'copies-read': NOT_RUNNING } : {}; };
      h.sidecar['a-pg'] = false;
      h.events.length = 0;
      writeDump();
    });

    it.each([5, 7])('its copy took over at %i and answers as the main: started for the read, refused by name, stopped again', async (g) => {
      peers['copy.example'] = accepts(g, 'copy.example');
      expect(await replacedRestore('a', 'x.dump')).toEqual({ refuse: TOOK_OVER.replace('generation 7', `generation ${g}`) });
      expect(dbEvents()).toEqual(['db-start:override', 'db-stop']);
      expect(h.sidecar['a-pg']).toBe(false);
    });
    it.each([
      ['a main below b.example', accepts(4, 'copy.example'), 5, ' copy.example (copy.example:5434) accepts writes with generation 4, below 5.'],
      ['a copy above it', follows(7), 7, ' copy.example (copy.example:5434) is a live copy with generation 7, above the 5 of b.example, so another database can be the main.'],
    ])('its copy answers as %s: named in the question, and the database is stopped again', async (_n, peer, above, says) => {
      peers['copy.example'] = peer;
      const r = await ask();
      expect(r.above).toBe(above);
      expect(r.ask).toContain(`${says}${SINCE} Restore x.dump here`);
      expect(dbEvents()).toEqual(['db-start:override', 'db-stop']);
    });
    it('it does not start: the question says that the list could not be read, and the machine it could not name is not claimed', async () => {
      h.dbStart = { success: false, error: 'port 5432 is in use' };
      peers['copy.example'] = accepts(7, 'copy.example');
      expect((await ask()).ask).toContain(` The manager could not check everything: the list of this database's copies could not be read (${NOT_RUNNING}). What it could not read can hold a higher generation.${SINCE}`);
      expect(dbEvents()).toEqual(['db-start:override']);
    });
    it('it starts neither for the question nor for the yes, but for the restore: a copy that took over is read then, refused by name, and nothing ran', async () => {
      const fails = () => vi.spyOn(containerManager, 'startFleetDbSidecar').mockResolvedValueOnce({ success: false, error: 'port 5432 is in use' } as any);
      peers['copy.example'] = accepts(7, 'copy.example');
      fails();
      const q = (await restore()).confirm!;
      expect(q.text).toContain("the list of this database's copies could not be read");
      const before = registryText();
      fails();
      const r = await restore(q.text);
      expect(r).toMatchObject({ success: false, error: `The dump ${DUMP} was not restored, and nothing was changed: ${TOOK_OVER}` });
      expect(r.confirm).toBeUndefined();
      expect(dbEvents()).toEqual(['db-start', 'require-maintenance']);
      expect(recordsIn(registryText())).toEqual(recordsIn(before));
    });
    it('b.example itself answers as the main, or this database has no replication: nothing is started', async () => {
      peers['b.example'] = accepts(5, 'b.example');
      expect(await replacedRestore('a', 'x.dump')).toHaveProperty('refuse');
      peers = {};
      const { replication: _r, ...alone } = mainFixture().fleetDb as Record<string, unknown>;
      writeRegistry({ a: mainFixture({ maintenance: OFF, fleetDb: { ...alone, replacedBy: REPLACED } }) });
      await ask();
      expect(dbEvents()).toEqual([]);
    });
    it('docker does not say whether it runs: nothing is started or stopped', async () => {
      h.sidecar['a-pg'] = null;
      await ask();
      expect(dbEvents()).toEqual([]);
    });
    it('the yes reads again: a copy that took over since the question is refused before anything is written; else the restore starts the database itself', async () => {
      const q = (await restore()).confirm!;
      expect(q.kind).toBe('replaced');
      expect(q).not.toHaveProperty('cancelled');
      const before = registryText();
      h.events.length = 0;
      peers['copy.example'] = accepts(7, 'copy.example');
      const r = await restore(q.text);
      expect(r.error).toBe(`${TOOK_OVER} (nothing was changed)`);
      expect(r.confirm).toBeUndefined();
      expect(dbEvents()).toEqual(['db-start:override', 'db-stop']);
      expect(recordsIn(registryText())).toEqual(recordsIn(before));
      peers = {};
      h.events.length = 0;
      h.proof = { ok: false, error: 'the login is open' };
      expect((await restore(q.text)).error).toContain('A restore runs only in maintenance, so it was refused');
      expect(dbEvents()).toEqual(['db-start:override', 'db-stop', 'db-start', 'require-maintenance']);
    });
    it('it does not stop again: the refusal, the answer to the question and its no say so, and the question itself stays the same', async () => {
      const text = (await restore()).confirm!.text;
      h.dbStop = { success: false, error: 'timeout' };
      const LEFT = 'This database, which the manager started for this, still runs (timeout).';
      h.sidecar['a-pg'] = false;
      const q = await restore();
      expect(q.error).toBe(`The dump ${DUMP} was not restored: b.example is recorded here as the main that replaced this database. ${LEFT}`);
      expect(q.confirm).toEqual({ kind: 'replaced', text, cancelled: `Cancelled: nothing was restored. ${LEFT}` });
      h.sidecar['a-pg'] = false;
      peers['copy.example'] = accepts(7, 'copy.example');
      expect((await restore()).error).toBe(`${TOOK_OVER}. ${LEFT}`);
    });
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
    expect((await push('c', code)).text).toBe(`Another database replaced this one as the main; stop the bot here and then rejoin this machine as a copy, or press Keep this machine as the main${NOTHING}`);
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
