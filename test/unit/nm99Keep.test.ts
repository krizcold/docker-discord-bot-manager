import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm99-keep-'));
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
vi.mock('../../src/instance/fleetReplication', async (o) => ({
  ...(await o<typeof import('../../src/instance/fleetReplication')>()),
  getJoinCode: async () => ({ success: true, joinCode: (await import('./join-fake')).fakeJoinCode({ host: 'main.example', port: 5433 }) }),
}));

import * as fs from 'fs';

import { keepThisMain, LaneOutcome, noticeDue, resetSwitchState, switchTick, switchView, SWITCH_TIMING } from '../../src/instance/fleetSwitch';
import { certFingerprint } from '../../src/config/joinCode';
import { switchStateRefusal } from '../../src/instance/switchSql';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetJoin from '../../src/instance/fleetJoin';
import { COPY_PEM, fake, freshDb, h, mainFixture, registryFile, resetHarness, scripts, stored, writeRegistry } from './switch-harness';
import { fakeJoinCode } from './join-fake';

type Peer = fleetJoin.PeerProbe;
const AT = '2026-12-01T08:00:00.000Z';
const NOTICE_AT = '2026-12-02T09:30:00.000Z';
const B = { machine: 'b.example', host: 'b.example', port: 5440 };
const COPY_SLOT = 'fleet_standby_cccccccccccccccccccccccccccccccc';
const OTHER_SLOT = 'fleet_standby_dddddddddddddddddddddddddddddddd';
const LISTED = { host: 'copy.example', port: 5434, slot: COPY_SLOT, machine: 'copy.example', cert: COPY_PEM };
const LISTED_B = { ...LISTED, host: B.host, port: B.port, machine: B.machine };
const NO_REPL = { containerName: 'a-pg', user: 'app', db: 'app', volume: 'a-pgdata', password: 'apppass' };
const conflictAt = (generation: number) => ({ ...B, generation, at: AT, cert: COPY_PEM });
const replacedAt = (generation: number, own = 2) => ({ ...B, generation, own, since: null, at: AT, cert: COPY_PEM });
const formerAt = (m: { machine: string; host: string; port: number }) => ({ code: fakeJoinCode({ host: m.host, port: m.port, machine: m.machine }), slot: COPY_SLOT, ...m, generation: 1, at: AT });
const OLD = { machine: 'old.example', host: 'old.example', port: 5500 };
const state = (name: string, over: Record<string, unknown> = {}) => ({ state: name, message: '', orderedAt: '2026-10-28T00:00:00.000Z', settled: true, hook: 'confirmed', login: name === 'running' ? 'open' : 'blocked', savedByBot: name === 'running' ? 'running' : 'maintenance', ...over });

const writable = (g: number): Peer => ({ kind: 'writable', systemId: '7001', timeline: 2, gen: g ? { generation: g, machine: 'b.example', since: '2026-12-01T07:00:00Z' } : null, receiveMark: false });
const following = (g: number): Peer => ({ kind: 'in-recovery', systemId: '7001', timeline: 1, gen: g ? { generation: g, machine: 'main.example', since: null } : null, receiveMark: false });
const silent = (): Peer => ({ kind: 'unreachable', reason: 'connection refused' });
const answers = (by: Record<string, Peer>) => (host: string) => by[host] ?? silent();
const notice = (generation: number, machines: string[]) => () => ({ ok: true, status: 200, body: { success: true, notice: { generation, machines, date: NOTICE_AT } } });

/** Main 'a' with this fleetDb on top of a replicated main, or of one without replication. */
function main(over: Record<string, unknown> = {}, opts: { maintenance?: Record<string, unknown>; repl?: boolean } = {}): void {
  const base = opts.repl === false ? NO_REPL : mainFixture().fleetDb as object;
  writeRegistry({ a: mainFixture({ fleetDb: { ...base, ...over }, maintenance: opts.maintenance ?? state('running') }) });
}
const db = () => fake.dbs['a-pg'];
const setOwn = (g: number, machine = 'main.example') => { db().generation = g ? { generation: g, machine, since: '2026-10-28T10:00:00Z' } : null; };
const editA = (fn: (a: any) => void) => {
  const all = JSON.parse(fs.readFileSync(registryFile(), 'utf-8'));
  fn(all.instances.a);
  fs.writeFileSync(registryFile(), JSON.stringify(all, null, 2));
};
const offState = () => { h.app = false; return state('off'); };

let now = Date.parse('2026-12-03T12:00:00Z');
beforeEach(() => {
  resetHarness();
  resetSwitchState();
  fake.dbs['a-pg'] = freshDb();
  setOwn(2);
  main();
  now += 60 * 60_000;
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

const CHANGES = /^(raise|block|open|end-sessions|order:|hook:|register:|copies-sync|mint:|db-start|db-stop|stop-bot|start-bot|handover-delete|dump:|adopt|reseed)/;
const kept = () => JSON.stringify({ registry: stored('a'), db: db(), hooks: h.hookCalls, told: h.notified, registered: h.registerCalls, changes: h.events.filter(e => CHANGES.test(e)) });

/** A press: it asks, its question is its confirmRead, and nothing is written, blocked, opened or sent. */
async function press(): Promise<LaneOutcome> {
  const before = kept();
  const r = await keepThisMain('a');
  expect(r, `the press answered: ${r.text}`).toMatchObject({ success: false, needsConfirm: true });
  expect(r.confirmRead).toBe(r.text);
  expect(kept()).toBe(before);
  return r;
}
const answer = (confirmRead?: string): Promise<LaneOutcome> => keepThisMain('a', true, confirmRead);

/** The question whole, then the yes: the reply whole and the generation it left. */
async function keeps(question: string[], generation: number, reply: string[]): Promise<void> {
  const q = await press();
  expect(q.text).toBe(question.join(' '));
  const r = await answer(q.confirmRead);
  expect(r.text).toBe(reply.join(' '));
  expect(r.success).toBe(true);
  expect(r.needsConfirm).toBeFalsy();
  expect(db().generation?.generation).toBe(generation);
  expect(h.events.filter(e => e === 'raise')).toHaveLength(1);
  expect(stored('a').fleetDb.mainConflict).toBeUndefined();
  expect(stored('a').fleetDb.replacedBy).toBeUndefined();
}

/** A yes that has to ask again: another question, and nothing changed by it. */
async function asksAgain(confirmRead: string | undefined): Promise<LaneOutcome> {
  const before = kept();
  const r = await answer(confirmRead);
  expect(r, `the yes answered: ${r.text}`).toMatchObject({ success: false, needsConfirm: true });
  expect(r.confirmRead).toBe(r.text);
  expect(kept()).toBe(before);
  return r;
}

const RUNNING_Q = 'The bots that reach it then use it, and no database with a lower generation.';
const OFF_Q = "The bot's state here is Off, so its login stays blocked until you choose Running; the bots that reach this database use it after that.";
const NOTHING_COPIED = 'Nothing is copied from another database: what was saved only there stays there.';
const NO_OTHER = 'The manager found no other main.';
const NO_OTHER_READ = 'The manager found no other main in what it could read.';
const HIGHER = 'What it could not read can hold a higher generation.';
const OFF_NOTICES = 'The manager could not check everything: the switch notices could not be read (the bot is Off here).';
const goOn = (w: string) => `To go on with ${w} instead, answer no, make it the main in its own Bot Manager, and rejoin this machine as its copy.`;
const itsManager = (w: string) => `The manager can't confirm when ${w}'s manager reads this generation: it checks every 5 minutes while it can reach this machine, then blocks its bot's login there and puts the bot in Off once it holds nothing it could not save.`;
const makeCopy = (w: string) => `To make ${w} a copy of this database, press Rejoin as a copy in its manager, which keeps a dump of its database first. When that is refused because of the timelines of the two databases, decommission the database there, which also dumps it first, and add a live copy with this machine's join code.`;
const itsManagerAlone = (w: string) => `This machine has no address for other machines, so ${w}'s manager cannot learn of this choice: choose Off for the bot in that machine's manager.`;

const K1_QUESTION = ['Make this machine the main of A? This database has generation 2.', NO_OTHER, 'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED];

describe('K1: a main with nothing recorded and no other database', () => {
  it('a settled Running: raised, and the login opened after the raise', async () => {
    await keeps(K1_QUESTION, 3, ["This database holds generation 3 now, and the bot's login is open here."]);
    expect(h.events.filter(e => e === 'open')).toHaveLength(1);
    expect(h.events.indexOf('raise')).toBeLessThan(h.events.indexOf('open'));
    expect(db().generation?.machine).toBe('main.example');
  });
  it('NM180 the yes is logged with the generation it left, and the press is not', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const kepts = () => log.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[Switch]'));
    try {
      const q = await press();
      expect(kepts()).toEqual([]);
      expect((await answer(q.confirmRead)).success).toBe(true);
      expect(kepts()).toEqual(["[Switch] A: kept as the main on the owner's choice (generation 3)"]);
    } finally { log.mockRestore(); }
  });
  it('a settled Maintenance: the login stays blocked', async () => {
    main({}, { maintenance: state('maintenance') });
    await keeps([
      'Make this machine the main of A? This database has generation 2.', NO_OTHER, 'Confirm to raise this database to generation 3.',
      "The bot's state here is Maintenance, so its login stays blocked until you choose Running; the bots that reach this database use it after that.", NOTHING_COPIED,
    ], 3, ["This database holds generation 3 now; the bot's state here is Maintenance, so its login stays blocked until you choose Running."]);
    expect(h.events).not.toContain('open');
  });
  it('a settled Off: the login stays blocked, and the notices were not read', async () => {
    main({}, { maintenance: offState() });
    await keeps([
      'Make this machine the main of A? This database has generation 2.', NO_OTHER_READ, OFF_NOTICES, HIGHER, 'Confirm to raise this database to generation 3.', OFF_Q, NOTHING_COPIED,
    ], 3, ["This database holds generation 3 now; the bot's state here is Off, so its login stays blocked until you choose Running.", OFF_NOTICES, HIGHER]);
    expect(h.events).not.toContain('open');
  });
  it.each([
    ['open', true],
    ['blocked', false],
  ])('a Running that is not settled, the login %s: neither text says which', async (login, canLogin) => {
    main({}, { maintenance: state('running', { settled: false, login }) });
    h.login = { inRecovery: false, canLogin, sessions: 0 };
    const unsettled = "The bot's change to Running is not confirmed yet, so this leaves its login as it is, and the manager can't confirm whether that login is open. Choose Running to open it.";
    await keeps(['Make this machine the main of A? This database has generation 2.', NO_OTHER, 'Confirm to raise this database to generation 3.', unsettled, NOTHING_COPIED],
      3, ['This database holds generation 3 now.', unsettled]);
    expect(h.events).not.toContain('open');
    expect(h.events).not.toContain('block');
  });
  it.each([
    ['open', true],
    ['blocked', false],
  ])('an Off that is not settled, the login %s: neither text says which', async (login, canLogin) => {
    main({}, { maintenance: { ...offState(), settled: false, login } });
    h.login = { inRecovery: false, canLogin, sessions: 0 };
    const unsettled = "The bot's change to Off is not confirmed yet, so this leaves its login as it is, and the manager can't confirm whether that login is open. Choose Running to open it.";
    await keeps(['Make this machine the main of A? This database has generation 2.', NO_OTHER_READ, OFF_NOTICES, HIGHER, 'Confirm to raise this database to generation 3.', unsettled, NOTHING_COPIED],
      3, ['This database holds generation 3 now.', unsettled, OFF_NOTICES, HIGHER]);
    expect(h.events).not.toContain('open');
    expect(h.events).not.toContain('block');
  });
});

describe('K2: nothing recorded, the other machine silent', () => {
  const unread = (reason: string) => `The manager could not check everything: ${reason}.`;
  const question = (reason: string) => ['Make this machine the main of A? This database has generation 2.', NO_OTHER_READ, unread(reason), HIGHER, 'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED];
  const reply = (reason: string) => ["This database holds generation 3 now, and the bot's login is open here.", unread(reason), HIGHER];

  it('a listed copy', async () => {
    db().addresses = [LISTED];
    await keeps(question('copy.example did not answer'), 3, reply('copy.example did not answer'));
  });
  it('a copy without an address', async () => {
    db().copies = [{ slot: OTHER_SLOT, machine: 'laptop', client: '10.0.0.9' }];
    const reason = 'a copy on laptop has no address this manager can read, so whether it took over is not known';
    await keeps(question(reason), 3, reply(reason));
  });
  it('the old main this database took over from', async () => {
    main({ formerMain: formerAt(OLD) });
    await keeps(question('the old main old.example did not answer'), 3, reply('the old main old.example did not answer'));
  });
  it('known only from a switch notice at 3', async () => {
    h.notice = notice(3, ['b.example']);
    await keeps([
      'Make this machine the main of A? This database has generation 2.',
      'The newest switch notice, dated 2026-12-02 09:30 UTC, names b.example as the main with generation 3.',
      'Confirm to raise this database to generation 4.', RUNNING_Q, NOTHING_COPIED, goOn('b.example'),
    ], 4, ["This database holds generation 4 now, and the bot's login is open here.", itsManager('b.example'), makeCopy('b.example')]);
  });
});

describe('NM169: a database that a push runs or broke off in is no main to go on with', () => {
  const asks = (says: string) => ['Make this machine the main of A? This database has generation 2.', `b.example (b.example:5440) accepts writes with generation 2${says}.`, 'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED];
  it.each([
    ['a push runs or broke off there', true, ', but it is receiving a push, or holds one that did not finish, so it is not a main', []],
    ['its mark does not read', null, ", but whether it holds a push that did not finish could not be read, so the manager can't confirm that it is a main", [itsManager('b.example'), makeCopy('b.example')]],
  ] as Array<[string, boolean | null, string, string[]]>)('%s: named with its generation, and the question does not offer it', async (_n, receiveMark, says, tail) => {
    db().addresses = [LISTED_B];
    h.peer = answers({ 'b.example': { ...writable(2), receiveMark } as Peer });
    await keeps(asks(says), 3, ["This database holds generation 3 now, and the bot's login is open here.", ...tail]);
  });
});

describe('K3: another database accepts writes', () => {
  const rows = [[3, 4], [2, 3], [1, 3]].flatMap(([peer, target]) => [true, false].flatMap(repl => [true, false].map(recorded => ({ peer, target, repl, recorded }))));
  it.each(rows)('at $peer with this one at 2, replication $repl, recorded $recorded: raised to $target', async ({ peer, target, repl, recorded }) => {
    // Without replication and without a record this main knows the other one as its old main.
    main({ ...(recorded ? { mainConflict: conflictAt(2) } : {}), ...(!repl && !recorded ? { formerMain: formerAt(B) } : {}) }, { repl });
    if (repl) db().addresses = [LISTED_B];
    h.peer = answers({ 'b.example': writable(peer) });
    await keeps([
      'Make this machine the main of A? This database has generation 2.',
      `b.example (b.example:5440) accepts writes with generation ${peer}.`,
      ...(recorded ? ['It was recorded here on 2026-12-01 08:00 UTC as a second main, with generation 2.'] : []),
      `Confirm to raise this database to generation ${target}.`, RUNNING_Q, NOTHING_COPIED, goOn('b.example'),
    ], target, [
      `This database holds generation ${target} now, and the bot's login is open here.`,
      ...(repl ? [itsManager('b.example'), makeCopy('b.example')] : [itsManagerAlone('b.example')]),
    ]);
    expect(h.events).not.toContain('block');
    expect(h.notified).toEqual([]);
    expect(h.hookCalls).toEqual([]);
    // The list and the record hold one address: one probe in the press, one in the yes.
    expect(h.events.filter(e => e === 'probe:b.example')).toHaveLength(2);
  });
});

describe('K4: a live copy', () => {
  it('at 3 with this database at 2: named with its generation, raised above it', async () => {
    db().addresses = [LISTED];
    h.peer = answers({ 'copy.example': following(3) });
    await keeps([
      'Make this machine the main of A? This database has generation 2.', 'copy.example (copy.example:5434) is a live copy with generation 3.',
      'Confirm to raise this database to generation 4.', RUNNING_Q, NOTHING_COPIED, goOn('copy.example'),
    ], 4, ["This database holds generation 4 now, and the bot's login is open here."]);
  });
  it('healthy, at 2: not named', async () => {
    db().addresses = [LISTED];
    h.peer = answers({ 'copy.example': following(2) });
    await keeps(K1_QUESTION, 3, ["This database holds generation 3 now, and the bot's login is open here."]);
    expect(h.events).toContain('probe:copy.example');
  });
});

describe('K5: a recorded replacement at 3', () => {
  const unread = (reason: string) => [`b.example (b.example:5440) was recorded here on 2026-12-01 08:00 UTC as the main that replaced this database, with generation 3, and could not be read now: ${reason}.`];
  const read = (what: string) => [`b.example (b.example:5440) ${what}.`, 'It was recorded here on 2026-12-01 08:00 UTC as the main that replaced this database, with generation 3.'];
  const cases: Array<{ name: string; found: string[]; target: number; set: () => void; noCert?: boolean }> = [
    { name: 'silent', found: unread('b.example did not answer'), target: 4, set: () => undefined },
    { name: 'shows another certificate', found: unread('b.example shows another certificate than the one it registered'), target: 4, set: () => { h.cert = { ok: false, kind: 'fingerprint', reason: 'fp differs', text: 'x' }; } },
    { name: 'has no certificate on record', found: unread('b.example was not checked: its join code could not be composed (the registered certificate does not read)'), target: 4, set: () => undefined, noCert: true },
    { name: 'under a write fence', found: unread('b.example is under a write fence'), target: 4, set: () => { h.peer = answers({ 'b.example': { kind: 'fenced', systemId: '7001', reason: 'pg_hba.conf rejects connection' } }); } },
    { name: 'a main at 1', found: read('accepts writes with generation 1'), target: 4, set: () => { h.peer = answers({ 'b.example': writable(1) }); } },
    { name: 'a main at 3', found: read('accepts writes with generation 3'), target: 4, set: () => { h.peer = answers({ 'b.example': writable(3) }); } },
    { name: 'a main at 5', found: read('accepts writes with generation 5'), target: 6, set: () => { h.peer = answers({ 'b.example': writable(5) }); } },
    { name: 'a copy at 2', found: read('is a live copy with generation 2'), target: 4, set: () => { h.peer = answers({ 'b.example': following(2) }); } },
  ];
  it.each(cases.flatMap(c => ['off', 'running'].map(st => ({ ...c, st }))))('$name, under $st: named, raised to $target, Running admitted', async ({ found, target, set, noCert, st }) => {
    const off = st === 'off';
    const { cert: _cert, ...bare } = replacedAt(3);
    main({ replacedBy: noCert ? bare : replacedAt(3) }, { maintenance: off ? offState() : state('running') });
    set();
    expect(switchStateRefusal(containerManager.getBot('a')!, 'running')).toContain('b.example replaced this database as the main');
    await keeps([
      'Make this machine the main of A? This database has generation 2.', ...found, ...(off ? [OFF_NOTICES, HIGHER] : []),
      `Confirm to raise this database to generation ${target}.`, off ? OFF_Q : RUNNING_Q, NOTHING_COPIED, goOn('b.example'),
    ], target, [
      off ? `This database holds generation ${target} now; the bot's state here is Off, so its login stays blocked until you choose Running.` : `This database holds generation ${target} now, and the bot's login is open here.`,
      itsManager('b.example'), makeCopy('b.example'), ...(off ? [OFF_NOTICES, HIGHER] : []),
    ]);
    expect(h.events.includes('open')).toBe(!off);
    expect(switchStateRefusal(containerManager.getBot('a')!, 'running')).toBeNull();
  });
});

describe('K6: a recorded conflict at 2', () => {
  const SILENT = 'b.example (b.example:5440) was recorded here on 2026-12-01 08:00 UTC as a second main, with generation 2, and could not be read now: b.example did not answer.';
  const DONE = ["This database holds generation 3 now, and the bot's login is open here.", itsManager('b.example'), makeCopy('b.example')];
  beforeEach(() => main({ mainConflict: conflictAt(2) }));

  it('the peer silent', async () => {
    await keeps(['Make this machine the main of A? This database has generation 2.', SILENT, 'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED, goOn('b.example')], 3, DONE);
  });
  it('the notices at 2 name both machines', async () => {
    h.peer = answers({ 'b.example': writable(2) });
    h.notice = notice(2, ['b.example', 'main.example']);
    await keeps([
      'Make this machine the main of A? This database has generation 2.', 'b.example (b.example:5440) accepts writes with generation 2.',
      'It was recorded here on 2026-12-01 08:00 UTC as a second main, with generation 2.',
      'The newest switch notice, dated 2026-12-02 09:30 UTC, names b.example and main.example as the main with generation 2.',
      'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED, goOn('b.example'),
    ], 3, DONE);
  });
  it.each([
    ['503', { ok: false, status: 503, error: 'Discord did not answer within 25 s' }, 'Discord did not answer within 25 s'],
    ['404', { ok: false, status: 404, error: 'switch-notice returned 404' }, 'switch-notice returned 404'],
    ['no answer', { ok: false, error: 'switch-notice did not answer within 30 s' }, 'switch-notice did not answer within 30 s'],
  ])('the notices unreadable (%s), then readable at 3 naming both: a second Keep goes above them', async (_n, result, cause) => {
    h.notice = () => result;
    const unread = `The manager could not check everything: the switch notices could not be read (${cause}).`;
    await keeps(['Make this machine the main of A? This database has generation 2.', SILENT, unread, HIGHER, 'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED, goOn('b.example')],
      3, [...DONE, unread, HIGHER]);
    h.notice = notice(3, ['b.example', 'main.example']);
    const again = await press();
    expect(again.text).toBe([
      'Make this machine the main of A? This database has generation 3.',
      'The newest switch notice, dated 2026-12-02 09:30 UTC, names b.example and main.example as the main with generation 3.',
      'Confirm to raise this database to generation 4.', RUNNING_Q, NOTHING_COPIED, goOn('b.example'),
    ].join(' '));
    expect((await answer(again.confirmRead)).success).toBe(true);
    expect(db().generation?.generation).toBe(4);
  });
});

describe('NM180: why the switch notices or another main were not read', () => {
  const answered = (machines: unknown[]) => () => ({ ok: true, status: 200, body: { success: true, notice: { generation: 3, machines, date: NOTICE_AT } } });
  it.each([
    ['the bot does not run', () => { h.app = false; }, 'the bot does not run here'],
    ['docker gives no answer about the bot', () => { h.app = null; }, 'docker did not say whether the bot runs'],
    ['the bot refuses with no reason', () => { h.notice = () => ({ ok: false, status: 500 }); }, 'no reason given'],
    ['one of the machines in the notice is no text', () => { h.notice = answered(['b.example', 5]); }, 'the bot answered no notice the manager can read'],
  ])('%s: the question says so', async (_n, set, cause) => {
    set();
    expect((await press()).text).toBe([
      'Make this machine the main of A? This database has generation 2.', NO_OTHER_READ,
      `The manager could not check everything: the switch notices could not be read (${cause}).`, HIGHER,
      'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED,
    ].join(' '));
  });
  it('a second main that is also the old main, under a new certificate: read with the certificate of its newer record', async () => {
    main({ mainConflict: conflictAt(2), formerMain: formerAt(B) });
    h.peer = answers({ 'b.example': writable(2) });
    const cert = vi.spyOn(fleetJoin, 'mainCertificate').mockImplementation(async code => (code.fp === certFingerprint(COPY_PEM)
      ? { ok: true, pem: COPY_PEM } : { ok: false, kind: 'fingerprint', reason: 'another certificate answered', text: '' }));
    try {
      expect((await press()).text).toContain(' b.example (b.example:5440) accepts writes with generation 2. ');
    } finally { cert.mockRestore(); }
  });
});

describe('K7: the notice this database itself posted', () => {
  it("at its own generation, under the row's name and not the machine's present one: not named", async () => {
    setOwn(2, 'earlier-name.example');
    h.notice = notice(2, ['earlier-name.example']);
    expect((await press()).text).toBe(K1_QUESTION.join(' '));
    expect(h.noticeReads).toBe(1);
  });
  it("NM180 a newer notice names this machine by the row's name and by its present one, beside another machine: only the other one is offered", async () => {
    setOwn(2, 'earlier-name.example');
    h.notice = notice(3, ['earlier-name.example', 'main.example', 'b.example']);
    await keeps([
      'Make this machine the main of A? This database has generation 2.',
      'The newest switch notice, dated 2026-12-02 09:30 UTC, names earlier-name.example and main.example and b.example as the main with generation 3.',
      'Confirm to raise this database to generation 4.', RUNNING_Q, NOTHING_COPIED, goOn('b.example'),
    ], 4, ["This database holds generation 4 now, and the bot's login is open here.", itsManager('b.example'), makeCopy('b.example')]);
  });
  it('NM180 a newer notice names two other machines: the question offers one or the other', async () => {
    h.notice = notice(3, ['b.example', 'c.example']);
    expect((await press()).text).toBe([
      'Make this machine the main of A? This database has generation 2.',
      'The newest switch notice, dated 2026-12-02 09:30 UTC, names b.example and c.example as the main with generation 3.',
      'Confirm to raise this database to generation 4.', RUNNING_Q, NOTHING_COPIED, goOn('b.example or c.example'),
    ].join(' '));
  });
});

describe('K8: the lower bound and the notice record', () => {
  it.each([
    { name: 'no generation row', own: 0, extra: {}, target: 2 },
    { name: 'a conflict recorded at 0 with this database at 1', own: 1, extra: { mainConflict: conflictAt(0) }, target: 2 },
    { name: "own 2 with a 'not-owed' notice record at 3", own: 2, extra: { switchNotice: { generation: 3, machine: 'main.example', since: null, state: 'not-owed' } }, target: 4 },
  ])('$name: raised to $target, and the next check asks for one notice', async ({ own, extra, target }) => {
    setOwn(own);
    main(extra);
    const q = await press();
    expect(q.text).toContain(`This database has generation ${own}.`);
    expect(q.text).toContain(`Confirm to raise this database to generation ${target}.`);
    expect((await answer(q.confirmRead)).success).toBe(true);
    expect(db().generation?.generation).toBe(target);
    expect(h.hookCalls).toEqual([]);
    expect(noticeDue(db().generation, stored('a').fleetDb.switchNotice, now, true)).toBe(true);
    await switchTick(now);
    await switchTick(now + 60_000);
    const posts = h.hookCalls.filter(c => c.action === 'switch-notice');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ generation: target, machine: 'main.example' });
  });
});

describe('K11: the yes is bound to the question that was shown', () => {
  it('a yes without the question it answers: asked again', async () => {
    const q = await press();
    expect((await asksAgain(undefined)).text).toBe(q.text);
    expect((await asksAgain('')).text).toBe(q.text);
    expect(db().generation?.generation).toBe(2);
  });
  it.each<[string, () => void, string, number]>([
    ['a peer', () => { h.peer = answers({ 'copy.example': writable(3) }); }, 'copy.example (copy.example:5434) accepts writes with generation 3.', 4],
    ['the notice', () => { h.notice = notice(4, ['b.example']); }, 'names b.example as the main with generation 4.', 5],
    ['the state', () => editA(a => { a.maintenance = offState(); }), OFF_Q, 3],
    ['a record', () => editA(a => { a.fleetDb.replacedBy = replacedAt(3); }), 'b.example (b.example:5440) was recorded here on 2026-12-01 08:00 UTC as the main that replaced this database, with generation 3', 4],
  ])('%s changed since the question: the new facts are asked, then that yes raises', async (_n, change, fact, target) => {
    db().addresses = [LISTED];
    h.peer = answers({ 'copy.example': following(2) });
    const q = await press();
    expect(q.text).not.toContain(fact);
    change();
    const again = await asksAgain(q.confirmRead);
    expect(again.text).toContain(fact);
    expect(again.text).toContain(`Confirm to raise this database to generation ${target}.`);
    expect(db().generation?.generation).toBe(2);
    expect((await answer(again.confirmRead)).success).toBe(true);
    expect(db().generation?.generation).toBe(target);
  });
  it('two questions open, then both yeses: the second one is asked again with the new generation', async () => {
    const one = await press();
    const two = await press();
    expect((await answer(one.confirmRead)).success).toBe(true);
    const again = await asksAgain(two.confirmRead);
    expect(again.text).toContain('This database has generation 3.');
    expect(again.text).toContain('Confirm to raise this database to generation 4.');
    expect(db().generation?.generation).toBe(3);
  });
});

describe('K12: a no', () => {
  // A no sends nothing: what the press left is what stays.
  const states: Array<[string, () => void]> = [
    ['Running', () => undefined],
    ['Maintenance', () => main({}, { maintenance: state('maintenance') })],
    ['Off', () => main({}, { maintenance: offState() })],
    ['a Running that is not settled', () => main({}, { maintenance: state('running', { settled: false }) })],
    ['an Off that is not settled', () => main({}, { maintenance: { ...offState(), settled: false } })],
    ['a silent listed copy', () => { db().addresses = [LISTED]; }],
    ['a copy without an address', () => { db().copies = [{ slot: OTHER_SLOT, machine: 'laptop', client: '10.0.0.9' }]; }],
    ['a silent old main', () => main({ formerMain: formerAt(OLD) })],
    ['a notice at 3', () => { h.notice = notice(3, ['b.example']); }],
    ...[3, 2, 1].flatMap((g): Array<[string, () => void]> => [
      [`a listed main at ${g}`, () => { db().addresses = [LISTED_B]; h.peer = answers({ 'b.example': writable(g) }); }],
      [`a recorded conflict that answers at ${g}`, () => { main({ mainConflict: conflictAt(2) }); h.peer = answers({ 'b.example': writable(g) }); }],
      [`a main at ${g}, no replication`, () => { main({ formerMain: formerAt(B) }, { repl: false }); h.peer = answers({ 'b.example': writable(g) }); }],
    ]),
    ['a copy at 3', () => { db().addresses = [LISTED]; h.peer = answers({ 'copy.example': following(3) }); }],
    ['a silent replacement under Off', () => main({ replacedBy: replacedAt(3) }, { maintenance: offState() })],
    ['a replacement at 5', () => { main({ replacedBy: replacedAt(3) }); h.peer = answers({ 'b.example': writable(5) }); }],
    ['a replacement that is a copy', () => { main({ replacedBy: replacedAt(3) }); h.peer = answers({ 'b.example': following(2) }); }],
    ['a silent conflict with unreadable notices', () => { main({ mainConflict: conflictAt(2) }); h.notice = () => ({ ok: false, status: 503, error: 'x' }); }],
  ];
  it.each(states)('%s: the registry, the row, the login and the notice record are as they were', async (_n, set) => {
    main({ switchNotice: { generation: 2, machine: 'main.example', since: null, state: 'sent', triedAt: 1 } });
    set();
    const registry = fs.readFileSync(registryFile(), 'utf-8');
    const row = { ...db().generation };
    await press();
    expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(registry);
    expect(db().generation).toEqual(row);
    expect(h.events.filter(e => CHANGES.test(e))).toEqual([]);
    expect(h.notified).toEqual([]);
  });
});

describe('K13: the raise does not answer as done', () => {
  const isRaise = (sql: string) => sql.includes('INSERT INTO smdb_manager.generation AS g');
  beforeEach(() => main({ mainConflict: conflictAt(2) }));

  it('an SQL error: nothing was changed', async () => {
    const q = await press();
    db().fail.raise = 'ERROR:  disk full';
    db().failCodes = { raise: 3 };
    const registry = stored('a');
    const r = await answer(q.confirmRead);
    expect(r).toMatchObject({ success: false, text: 'The generation could not be raised (ERROR:  disk full); nothing was changed' });
    expect(h.events).not.toContain('open');
    expect(stored('a')).toEqual(registry);
  });
  const NOT_RAISED = (why: string) => `The generation could not be raised (${why}); nothing was changed`;
  const UNSURE = (why: string) => `The manager can't confirm whether this database's generation was raised to 3 (${why}); the bot's login and the records here were not changed. Press Keep this machine as the main again: it reads the generation and asks again.`;
  it.each([
    [125, NOT_RAISED],
    [126, NOT_RAISED],
    [127, NOT_RAISED],
    [137, UNSURE],
    [null, UNSURE],
  ])('NM180 docker exec ends with %s: 125 to 127 say that psql never ran, any other code, or none after a signal, can\'t confirm', async (code, text) => {
    const q = await press();
    db().fail.raise = 'docker exec failed';
    db().failCodes = { raise: code };
    expect(await answer(q.confirmRead)).toMatchObject({ success: false, text: text('docker exec failed') });
  });
  it('NM180 the raise answers a line that is no generation row: can\'t confirm, with that line', async () => {
    const q = await press();
    db().raiseAnswer = 'COMMIT';
    const registry = stored('a');
    expect(await answer(q.confirmRead)).toMatchObject({ success: false, text: UNSURE("the raise answered 'COMMIT'") });
    expect(h.events).not.toContain('open');
    expect(stored('a')).toEqual(registry);
  });
  it('NM180 the docker process of the raise does not start: nothing was changed', async () => {
    const q = await press();
    db().beforeAnswer = sql => { if (isRaise(sql)) throw new Error('spawn docker EMFILE'); };
    expect(await answer(q.confirmRead)).toMatchObject({ success: false, text: NOT_RAISED('docker failed (spawn docker EMFILE)') });
    expect(db().generation?.generation).toBe(2);
  });
  it.each([
    ['raised', 3],
    ['not raised', 2],
  ])('no answer in time, %s: can\'t confirm, records and login as they were, and the next press reads what is there', async (_n, there) => {
    const q = await press();
    db().beforeAnswer = sql => {
      if (!isRaise(sql)) return;
      setOwn(there);
      return new Promise<void>(() => undefined);
    };
    const registry = stored('a');
    const readMs = SWITCH_TIMING.readMs;
    SWITCH_TIMING.readMs = 1000;
    let r: LaneOutcome;
    try { r = await answer(q.confirmRead); } finally { SWITCH_TIMING.readMs = readMs; db().beforeAnswer = null; }
    expect(r).toMatchObject({ success: false, text: "The manager can't confirm whether this database's generation was raised to 3 (no answer within 1 seconds); the bot's login and the records here were not changed. Press Keep this machine as the main again: it reads the generation and asks again." });
    expect(h.events).not.toContain('open');
    expect(stored('a')).toEqual(registry);
    const again = await press();
    expect(again.text).toContain(`This database has generation ${there}.`);
    expect(again.text).toContain(`Confirm to raise this database to generation ${there + 1}.`);
  });
});

describe('K14: the login does not open', () => {
  it.each([
    { name: 'a replacement', extra: { replacedBy: replacedAt(3) }, key: 'replacedBy', first: 4, stays: ', so b.example stays recorded here' },
    { name: 'a conflict', extra: { mainConflict: conflictAt(2) }, key: 'mainConflict', first: 3, stays: ', so b.example stays recorded here' },
    { name: 'no record', extra: {}, key: null, first: 3, stays: '' },
  ])('$name: raised to $first, and a second Keep raises once more, opens and clears', async ({ extra, key, first, stays }) => {
    main(extra);
    h.open = { ok: false, cls: 'other', error: 'connection reset by peer' };
    const r = await answer((await press()).confirmRead);
    expect(r).toMatchObject({ success: false, text: `This database holds generation ${first} now, but the bot's login here could not be opened (connection reset by peer)${stays}. Press Keep this machine as the main again: it asks again and raises once more.` });
    expect(db().generation?.generation).toBe(first);
    if (key) {
      expect(stored('a').fleetDb[key]).toMatchObject(B);
      await switchTick(now);
      expect(h.hookCalls.filter(c => c.action === 'switch-notice')).toEqual([]);
      expect(stored('a').fleetDb[key]).toMatchObject(B);
    }
    h.open = { ok: true };
    const opened = h.events.filter(e => e === 'open').length;
    const again = await answer((await press()).confirmRead);
    expect(again.success).toBe(true);
    expect(again.text).toContain(`This database holds generation ${first + 1} now, and the bot's login is open here.`);
    expect(db().generation?.generation).toBe(first + 1);
    expect(h.events.filter(e => e === 'open')).toHaveLength(opened + 1);
    expect(stored('a').fleetDb.replacedBy).toBeUndefined();
    expect(stored('a').fleetDb.mainConflict).toBeUndefined();
  });
});

describe("K15: the manager's check is on this bot when the yes comes", () => {
  it('the yes waits for the check, finds the replacement it recorded and asks again', async () => {
    db().addresses = [LISTED_B];
    h.peer = answers({ 'b.example': following(2) });
    const q = await press();
    h.peer = answers({ 'b.example': writable(3) });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const atPeer = new Promise<void>(resolve => { reached = resolve; });
    let calls = 0;
    const spy = vi.spyOn(fleetJoin, 'peerProbe').mockImplementation(async (_i, code) => {
      if (++calls === 1) { reached(); await gate; }
      return h.peer(code.host, code.port);
    });
    try {
      const check = switchTick(now);
      await atPeer;
      let ended = false;
      const yes = answer(q.confirmRead).finally(() => { ended = true; });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(ended).toBe(false);
      expect(h.events).not.toContain('raise');
      expect(calls).toBe(1);
      release();
      await check;
      const r = await yes;
      expect(stored('a').fleetDb.replacedBy).toMatchObject({ ...B, generation: 3, own: 2 });
      expect(r).toMatchObject({ success: false, needsConfirm: true });
      expect(r.text).toContain('b.example (b.example:5440) accepts writes with generation 3. It was recorded here on ');
      expect(r.text).toContain(' as the main that replaced this database, with generation 3.');
      expect(r.text).toContain('Confirm to raise this database to generation 4.');
      expect(h.events).not.toContain('raise');
      expect(db().generation?.generation).toBe(2);
    } finally {
      release();
      spy.mockRestore();
    }
  });
});

describe("K15: the manager's check is on this bot when the press comes", () => {
  it('the press probes nothing until the check ends, the check records the replacement, and the question names it', async () => {
    db().addresses = [LISTED_B];
    h.peer = answers({ 'b.example': writable(3) });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const atPeer = new Promise<void>(resolve => { reached = resolve; });
    let calls = 0;
    const spy = vi.spyOn(fleetJoin, 'peerProbe').mockImplementation(async (_i, code) => {
      if (++calls === 1) { reached(); await gate; }
      return h.peer(code.host, code.port);
    });
    try {
      const check = switchTick(now);
      await atPeer;
      const pressed = keepThisMain('a');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(calls).toBe(1);
      release();
      await check;
      const q = await pressed;
      expect(stored('a').fleetDb.replacedBy).toMatchObject({ ...B, generation: 3, own: 2 });
      expect(q).toMatchObject({ success: false, needsConfirm: true });
      expect(q.text).toContain(' as the main that replaced this database, with generation 3.');
      expect(calls).toBe(2);
      expect(h.events).not.toContain('raise');
    } finally {
      release();
      spy.mockRestore();
    }
  });
});

describe('K16: the two reads of the copies', () => {
  const view = () => switchView(containerManager.getBot('a')!).peerCheck;
  const readsList = () => scripts('a-pg').some(s => s.includes("SELECT 'addr|'") && s.includes("AND a.slot <> '"));
  const readsTable = () => scripts('a-pg').some(s => s.includes('FROM smdb_manager.copies WHERE slot <>'));
  const asked = async (unread: string) => {
    const q = await press();
    expect(q.text).toBe(['Make this machine the main of A? This database has generation 2.', NO_OTHER_READ, unread, HIGHER, 'Confirm to raise this database to generation 3.', RUNNING_Q, NOTHING_COPIED].join(' '));
    const r = await answer(q.confirmRead);
    expect(r).toMatchObject({ success: true, text: ["This database holds generation 3 now, and the bot's login is open here.", unread, HIGHER].join(' ') });
  };

  it.each([
    ['the address list', 'own-peers', 'ERROR:  permission denied for table addresses'],
    ['the table of copies', 'copies-read', 'ERROR:  permission denied for table copies'],
  ])('%s cannot be read: named with its cause, and the screen\'s check line is as it was', async (_n, step, cause) => {
    db().addresses = [LISTED];
    h.peer = answers({ 'copy.example': following(2) });
    await switchTick(now);
    expect(view()).toBeUndefined();
    db().fail[step] = cause;
    await asked(`The manager could not check everything: the list of this database's copies could not be read (${cause}).`);
    expect(view()).toBeUndefined();
  });
  it("a standing failure of the manager's check is not ended by Keep", async () => {
    db().addresses = [LISTED];
    await switchTick(now);
    const before = view();
    expect(before?.text).toContain('copy.example did not answer');
    h.peer = answers({ 'copy.example': following(2) });
    const q = await press();
    expect(q.text).toBe(K1_QUESTION.join(' '));
    expect((await answer(q.confirmRead)).success).toBe(true);
    expect(view()).toEqual(before);
  });
  it.each([
    ['no name and a client address', { machine: null, client: '10.0.0.9' }, 'a machine without an address (last connected from 10.0.0.9)'],
    ['no name and no client address', { machine: null, client: null }, 'a machine without an address'],
    ['a name the address list does not hold', { machine: 'laptop', client: null }, 'laptop'],
  ])('a copy with %s: named as not read', async (_n, row, name) => {
    db().addresses = [LISTED];
    h.peer = answers({ 'copy.example': following(2) });
    db().copies = [{ slot: COPY_SLOT, machine: 'copy.example', client: '10.0.0.8' }, { slot: OTHER_SLOT, ...row }];
    await asked(`The manager could not check everything: a copy on ${name} has no address this manager can read, so whether it took over is not known.`);
  });
  it('a copy that the address list holds is read there, not named as unread', async () => {
    db().addresses = [LISTED];
    h.peer = answers({ 'copy.example': following(2) });
    db().copies = [{ slot: COPY_SLOT, machine: 'copy.example', client: '10.0.0.8' }];
    expect((await press()).text).toBe(K1_QUESTION.join(' '));
    expect(readsList()).toBe(true);
    expect(readsTable()).toBe(true);
  });
  it('a main without replication: neither is read', async () => {
    main({}, { repl: false });
    db().addresses = [LISTED];
    db().copies = [{ slot: OTHER_SLOT, machine: 'laptop', client: null }];
    db().fail['own-peers'] = 'ERROR:  x';
    db().fail['copies-read'] = 'ERROR:  x';
    expect((await press()).text).toBe(K1_QUESTION.join(' '));
    expect(readsList()).toBe(false);
    expect(readsTable()).toBe(false);
  });
});

/** mulberry32: one seed gives one sequence, so a failing draw can be run again. */
function drawer(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { int, yes: (p = 0.5) => next() < p, of: <T,>(xs: readonly T[]): T => xs[int(0, xs.length - 1)] };
}

describe('K19: the property', () => {
  const PEERS: Array<{ machine: string; host: string; port: number }> = [B, { machine: 'copy.example', host: 'copy.example', port: 5434 }, OLD];
  const KINDS = ['writable', 'copy', 'silent', 'fenced', 'refused'] as const;
  const SEEDS = Array.from({ length: 8 }, (_, i) => 9900 + i);

  it.each(SEEDS)('seed %i: 25 states', async seed => {
    const d = drawer(seed);
    for (let i = 0; i < 25; i++) {
      resetHarness();
      resetSwitchState();
      fake.dbs['a-pg'] = freshDb();
      const own = d.int(0, 5);
      setOwn(own);
      const numbers = [1, own];
      const named: string[] = [];
      let found = false;
      let unread = false;

      const repl = d.yes(0.7);
      const record = d.of(['none', 'mainConflict', 'replacedBy'] as const);
      const recordGen = d.int(0, 6);
      const listed = d.yes();
      const former = d.yes(0.4);
      const by: Record<string, Peer> = {};
      const failing = d.of(['none', 'none', 'none', 'own-peers', 'copies-read'] as const);
      // An unread address list leaves the listed copy unknown to Keep.
      const known = [record !== 'none', listed && repl && failing !== 'own-peers', former];
      PEERS.forEach((p, k) => {
        const kind = d.of(KINDS);
        const g = d.int(0, 6);
        by[p.host] = kind === 'writable' ? writable(g) : kind === 'copy' ? following(g) : kind === 'fenced' ? { kind: 'fenced', systemId: '7001', reason: 'x' }
          : kind === 'refused' ? { kind: 'login-refused', reason: 'x' } : silent();
        if (!known[k]) return;
        const at = `${p.machine} (${p.host}:${p.port})`;
        const isRecord = k === 0;
        if (kind === 'writable' || kind === 'copy') {
          numbers.push(g);
          if (kind === 'writable') named.push(`${at} accepts writes with generation ${g}.`);
          else if (g > own || isRecord) named.push(`${at} is a live copy with generation ${g}.`);
          if (kind === 'writable' || g > own) found = true;
        } else {
          unread = true;
          named.push(isRecord ? `${at} was recorded here on` : `${p.machine} ${kind === 'fenced' ? 'is under a write fence' : kind === 'refused' ? "refused this machine's login" : 'did not answer'}`);
        }
        if (isRecord) {
          numbers.push(recordGen);
          found = true;
          named.push(`2026-12-01 08:00 UTC as ${record === 'replacedBy' ? 'the main that replaced this database' : 'a second main'}, with generation ${recordGen}`);
        }
      });
      h.peer = answers(by);
      if (listed) db().addresses = [LISTED];

      if (failing !== 'none') db().fail[failing] = 'ERROR:  no read';
      const laptop = d.yes(0.3);
      if (laptop) db().copies = [{ slot: OTHER_SLOT, machine: 'laptop', client: null }];
      if (repl && failing !== 'none') {
        unread = true;
        named.push("the list of this database's copies could not be read (ERROR:  no read)");
      }
      if (repl && laptop && failing !== 'copies-read') {
        unread = true;
        named.push('a copy on laptop has no address this manager can read, so whether it took over is not known');
      }

      const name = d.of(['running', 'maintenance', 'off'] as const);
      const settled = d.yes(0.8);
      if (name === 'off') h.app = false;
      const noticeRead = d.of(['none', 'one', 'one', 'fails'] as const);
      const noticeGen = d.int(1, 7);
      const noticeOf = d.of(['b.example', 'main.example', 'far.example'] as const);
      if (noticeRead === 'one') h.notice = notice(noticeGen, [noticeOf]);
      if (noticeRead === 'fails') h.notice = () => ({ ok: false, status: 503, error: 'no read' });
      if (name === 'off' || noticeRead === 'fails') {
        unread = true;
        named.push(`the switch notices could not be read (${name === 'off' ? 'the bot is Off here' : 'no read'})`);
      } else if (noticeRead === 'one') {
        numbers.push(noticeGen);
        if (noticeGen > own || (noticeGen === own && noticeOf !== 'main.example')) {
          found = true;
          named.push(`The newest switch notice, dated 2026-12-02 09:30 UTC, names ${noticeOf} as the main with generation ${noticeGen}.`);
        }
      }
      const noticeRecord = d.yes(0.4) ? { generation: d.int(1, 7), machine: 'main.example', since: null, state: d.of(['sent', 'not-owed', 'pending', 'refused'] as const) } : null;
      if (noticeRecord) numbers.push(noticeRecord.generation);

      main({
        ...(record === 'mainConflict' ? { mainConflict: conflictAt(recordGen) } : record === 'replacedBy' ? { replacedBy: replacedAt(recordGen, own) } : {}),
        ...(former ? { formerMain: formerAt(OLD) } : {}), ...(noticeRecord ? { switchNotice: noticeRecord } : {}),
      }, { repl, maintenance: state(name, { settled }) });
      const target = Math.max(...numbers) + 1;
      const label = `seed ${seed}, state ${i}`;

      const q = await press();
      for (const n of named) expect(q.text, label).toContain(n);
      expect(q.text, label).toContain(`This database has generation ${own}.`);
      expect(q.text, label).toContain(`Confirm to raise this database to generation ${target}.`);
      expect(q.text.includes(NO_OTHER), label).toBe(!found && !unread);

      const r = await answer(q.confirmRead);
      expect(r.success, `${label}: ${r.text}`).toBe(true);
      expect(target).toBeGreaterThanOrEqual(2);
      expect(db().generation?.generation, label).toBe(target);
      expect(r.text, label).toContain(`This database holds generation ${target} now`);
      expect(stored('a').fleetDb.mainConflict, label).toBeUndefined();
      expect(stored('a').fleetDb.replacedBy, label).toBeUndefined();
      expect(h.events.includes('open'), label).toBe(name === 'running' && settled);
      expect(h.events, label).not.toContain('block');
    }
  }, 60_000);
});
