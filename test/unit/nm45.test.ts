import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm45-'));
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
import { decodeJoinCode, encodeJoinCode, encodeMoveCode } from '../../src/config/joinCode';
import * as containerManager from '../../src/docker/containerManager';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import { push } from '../../src/instance/fleetMove';
import { metaTransactionSql } from '../../src/instance/fleetBackup';
import { ensureGenerationSql, GENERATION_SCHEMA_SQL, raiseSql, SAVE_ORDER_DDL, switchStateRefusal } from '../../src/instance/switchSql';
import { cancelHandOver, PUSH_STEPS, rejoinComposed, resetSwitchState, switchTick, switchView } from '../../src/instance/fleetSwitch';
import { COPY_PEM, fake, fakeJoin, freshDb, h, mainFixture, resetHarness, stored, writeRegistry, RUNNING } from './switch-harness';

const FILE = 'pre-push-2026-10-28T12-00-00-000Z.dump';
const JOIN = fakeJoin({ host: 'srv.example', port: 5440, machine: 'srv', db: 'app', repl: { user: 'smdb_join', password: 'joinpw' }, app: { user: 'app', password: 'apppw' } });
const JOIN_TEXT = encodeJoinCode(JOIN);
const ID = '0123456789abcdef01234567';
const CODE = encodeMoveCode({ ...JOIN, recv: { user: 'smdb_receive', password: 'recvpw', id: ID }, recvMeta: { user: 'smdb_receive_meta', password: 'metapw' } } as any);
const MARK = { mode: 'push', machine: 'srv', host: 'srv.example', port: 5440, code: JOIN_TEXT, pushId: ID, generation: 4, file: FILE, phase: 'pushing', at: '2026-12-01T10:00:00.000Z' };
const withMark = (over: Record<string, unknown> = {}) => writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), handover: { ...MARK, ...over } } }) });
const answers = (kind: 'writable' | 'in-recovery', generation: number, receiveMark: boolean | null = false, received: boolean | null = generation >= 4) => () => ({ kind, systemId: '9009', timeline: 1, gen: generation ? { generation, machine: 'srv', since: '2026-12-01T10:05:00Z' } : null, receiveMark, received }) as any;

const TOOK = 'srv took over as the main: it answers as a main with generation 4 (since 2026-12-01 10:05 UTC) and holds the record of this push, which writes generation 4. The push can no longer be cancelled. Stop the bot here if it runs, then press Rejoin as a copy: it dumps this database, then replaces it with a copy of srv\'s. This machine\'s login smdb_copy_a stands on srv\'s database until it is removed on the Database screen there.';
const ASK_BELOW = (mark: boolean) => `The push to srv did not finish here. srv's database answers with generation 3, below the 4 this push writes${mark ? ', and it is receiving a push, or holds one that did not finish' : ''}, so srv has not taken over as the main with this push.${LOGIN} Cancelling keeps this machine's database as the main. Cancel the push?`;
const ASK_UNREAD = (why: string, login = '') => `The push to srv did not finish here, and the manager can't confirm whether srv took over as the main: it could not read srv's database (${why}). Cancel only if srv's manager does not show the database as received: if it does, two machines would each run the bot as the main.${login} Cancelling keeps this machine's database as the main. Cancel the push?`;
const LOGIN = " This machine's login smdb_copy_a stands on srv's database until it is removed on the Database screen there.";
const DONE_BELOW = `The push is cancelled. To push again with the same code, leave Receive on there and press Push the main. Otherwise first press Stop receiving on srv; then choose Running on the State screen to start the bot here. srv's database answered with generation 3, below the 4 this push writes. The push changed none of the bot's data in this database.${LOGIN}`;
const DONE_UNREAD = (why: string, login = '') => `The push is cancelled. If srv's manager does not show the database as received, first press Stop receiving on srv; then choose Running on the State screen to start the bot here. The manager can't confirm whether srv took over as the main: it could not read srv's database (${why}). The push changed none of the bot's data in this database.${login}`;
const PUSHED = "A move is recorded: a push to srv. If srv is lost for good, press Cancel the move, which makes this machine the main again.";
const NO_CODE = 'the record of the push holds no join code of that machine that this manager can read';

beforeEach(() => {
  resetHarness();
  releaseFleetBackupBusy('a');
  fake.dbs['a-pg'] = freshDb();
  withMark();
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('NM45: Cancel of a push reads the receiver first', () => {
  it.each([[false, ''], [true, 'below']])('a main at the push generation that holds the push: refused, confirm %s, the record kept', async (confirm, read) => {
    h.peer = answers('writable', 4);
    expect(await cancelHandOver('a', confirm, read)).toEqual({ success: false, status: 409, text: TOOK });
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing' });
    expect(h.events).toEqual(['mint:srv.example:smdb_join', `probe:srv.example:${ID}`]);
  });
  it('a main above the push generation is refused too', async () => {
    h.peer = answers('writable', 9);
    expect((await cancelHandOver('a', true)).text).toContain('it answers as a main with generation 9');
    expect(stored('a').fleetDb.handover).toBeDefined();
  });
  it('a receiver that follows another database at that generation: refused, and no rejoin is named', async () => {
    h.peer = answers('in-recovery', 5);
    expect(await cancelHandOver('a', true)).toEqual({ success: false, status: 409, text: "srv's database follows another database now and holds generation 5 and the record of this push, so another database is the main. The push can no longer be cancelled. To follow that main, decommission this database and add a live copy with that main's join code. This machine's login smdb_copy_a stands on srv's database until it is removed on the Database screen there." });
    expect(stored('a').fleetDb.handover).toBeDefined();
  });
  it('a receiver that follows another database below it holds no push: Cancel asks', async () => {
    h.peer = answers('in-recovery', 3);
    expect(await cancelHandOver('a')).toMatchObject({ needsConfirm: true, confirmRead: 'below', text: ASK_BELOW(false) });
    expect(await cancelHandOver('a', true, 'below')).toEqual({ success: true, text: DONE_BELOW });
  });
  it.each([[true], [false]])('a database below it asks, and the confirm cancels (receive mark %s)', async (mark) => {
    h.peer = answers('writable', 3, mark);
    expect(await cancelHandOver('a')).toEqual({ success: false, needsConfirm: true, status: 409, confirmRead: 'below', text: ASK_BELOW(mark) });
    expect(stored('a').fleetDb.handover).toBeDefined();
    expect(await cancelHandOver('a', true, 'below')).toEqual({ success: true, text: DONE_BELOW });
    expect(stored('a').fleetDb.handover).toBeUndefined();
  });
  it('a receiver with no generation row is below it', async () => {
    h.peer = answers('writable', 0);
    expect((await cancelHandOver('a')).text).toContain('answers with generation 0, below the 4');
  });
  it.each([
    ['unreachable', () => undefined, 'connection refused', LOGIN],
    ['a write fence', () => { h.peer = () => ({ kind: 'fenced', systemId: '9009', reason: 'pg_hba rejects' }) as any; }, 'pg_hba rejects', LOGIN],
    ['another certificate', () => { h.cert = { ok: false, kind: 'fingerprint', reason: 'fingerprint 1234...', text: 'x' }; }, 'fingerprint 1234...', ''],
    ['the login refused and not made', () => { h.mint = { kind: 'login-refused', reason: 'FATAL: join' }; h.peer = () => ({ kind: 'login-refused', reason: 'FATAL: own' }) as any; }, "FATAL: own; making this machine's login there failed: FATAL: join", ''],
    ['the own password not saved', () => { h.mint = { error: "The password of this machine's own login to the main could not be saved (disk full); nothing was changed." }; }, "The password of this machine's own login to the main could not be saved (disk full)", ''],
  ])('a receiver that cannot be read (%s): the question says why, and the reply claims nothing about it', async (_n, set, why, login) => {
    set();
    expect(await cancelHandOver('a')).toEqual({ success: false, needsConfirm: true, status: 409, confirmRead: 'unread', text: ASK_UNREAD(why, login) });
    expect(stored('a').fleetDb.handover).toBeDefined();
    expect(await cancelHandOver('a', true, 'unread')).toEqual({ success: true, text: DONE_UNREAD(why, login) });
    expect(stored('a').fleetDb.handover).toBeUndefined();
  });
  it.each([
    ['no code', { code: undefined }, NO_CODE],
    ['a code that lost its key', { code: '' }, NO_CODE],
    ['a damaged code', { code: 'smdbjoin1.x' }, NO_CODE],
    ['no generation', { generation: undefined }, 'the record of the push holds no generation'],
    ['no push id', { pushId: undefined }, 'the record of the push holds no push id'],
  ])('a record with %s is not read: nothing is sent, the confirm cancels', async (_n, over, why) => {
    withMark(over);
    h.peer = answers('writable', 4);
    expect((await cancelHandOver('a')).text).toBe(ASK_UNREAD(why));
    expect(await cancelHandOver('a', true, 'unread')).toEqual({ success: true, text: DONE_UNREAD(why) });
    expect(h.events).toEqual([]);
  });
  it('a record that changed during the read is not cleared', async () => {
    h.peer = () => { withMark({ phase: 'done' }); return answers('writable', 3)(); };
    expect(await cancelHandOver('a', true, 'below')).toEqual({ success: false, status: 409, text: 'The record of the push to srv changed while the manager read that machine, so the push was not cancelled; press Cancel the move again.' });
    expect(stored('a').fleetDb.handover.phase).toBe('done');
  });
  it('a clear that cannot be saved says so', async () => {
    h.peer = answers('writable', 3);
    h.failSwitchWrite = 'disk full';
    expect(await cancelHandOver('a', true, 'below')).toEqual({ success: false, status: 500, text: 'The push could not be cancelled: disk full; try again.' });
    expect(stored('a').fleetDb.handover).toBeDefined();
  });
});

const ASK_UNPROVEN = `The push to srv did not finish here. srv's database answers with generation 4, and this push writes 4, but it holds no record that this push finished there. A restore on srv or another push into it leaves it so, also after this push finished, so the manager can't confirm whether srv holds this machine's data. Cancel only if the bot will not run on srv: otherwise two machines would each run the bot as the main.${LOGIN} Cancelling keeps this machine's database as the main. Cancel the push?`;

describe('NM149: Cancel of a push that finished', () => {
  const HERE = `If the bot is to run here again all the same, stop the bot on srv with "Also stop its database" ticked (if it is stopped already, stop its database on srv), then press Cancel the move again: once the manager cannot read that database, it asks.${LOGIN}`;
  const LOST_ON = "Cancel only if srv is lost for good. What the bot saved on srv since the push is not in this machine's database, and it is lost if this machine goes on. If srv comes back, two machines may run the bot, and srv's manager may not find this database: choose Off for the bot there then.";
  const AFTER = "Cancelling makes this machine the main again, with a generation above the 4 the push gave srv; the bot's state here does not change until you choose Running. Cancel the push?";
  const SINCE = " Another machine can have taken over from srv since, with a higher generation. If one did, answer no and decommission this database and add a live copy with that machine's join code: a Cancel here makes a second main beside it, without what the bot saved there.";
  const ASK = (found: string, login = LOGIN, others = '', after = AFTER) => `The push to srv finished, so srv became the main, and ${found}.${others}${SINCE} ${LOST_ON}${login} ${after}`;
  const UNREAD = "the manager could not read srv's database now (connection refused)";
  const DONE = (g: number, fenced = '') => `The push is cancelled: this machine is the main again, and its database holds generation ${g}, above the 4 the push gave srv. The bot's state here did not change; choose Running on the State screen, then press Start on the bot screen if the bot is still stopped.${fenced} What the bot saved on srv since the push is not here. If srv comes back, choose Off for the bot in its manager: until then two machines may run the bot.${LOGIN}`;
  const gen = () => fake.dbs['a-pg'].generation?.generation;
  const record = () => stored('a').fleetDb.handover;
  const kept = () => { expect(record()).toMatchObject({ mode: 'push', phase: 'done' }); expect(gen()).toBe(3); expect(h.events).not.toContain('raise'); };
  beforeEach(() => {
    resetSwitchState();
    withMark({ phase: 'done', rejoinOwed: true, rejoinTriedAt: 1 });
    h.app = false;
    h.sidecar['a-pg'] = false;
  });

  it.each([[false, ''], [true, 'unread'], [true, 'below']])('the receiver answers as the main with the push: refused, confirm %s %s, and nothing is started or changed', async (confirm, read) => {
    h.peer = answers('writable', 4);
    expect(await cancelHandOver('a', confirm, read)).toEqual({ success: false, status: 409, text: `srv is the main: its database answers as a main with generation 4 (since 2026-12-01 10:05 UTC) and holds the record of this push, so the push was not cancelled. To follow it, stop the bot here if it runs, then press Rejoin as a copy: it dumps this database, then replaces it with a copy of srv's. ${HERE}` });
    expect(h.events).toEqual(['mint:srv.example:smdb_join', `probe:srv.example:${ID}`]);
    kept();
  });
  it.each([
    ['a main above it without the push (a restore there)', answers('writable', 6, false, false), 'srv\'s database answers as a main with generation 6, not below the 4 the push gave it'],
    ['a main whose record of the push does not read', answers('writable', 4, false, null), 'srv\'s database answers as a main with generation 4, not below the 4 the push gave it'],
    ['one that another push goes into', answers('writable', 5, true), "srv's database answers as a main with generation 5, not below the 4 the push gave it, and it is receiving a push, or holds one that did not finish"],
    ['a live copy of another database', answers('in-recovery', 5), "srv's database answers as a live copy of another database with generation 5, not below the 4 the push gave it"],
    ['one under a write fence', () => ({ kind: 'fenced', systemId: '9009', reason: 'pg_hba rejects' }) as any, "srv's database runs there under a write fence (a restore or another step on srv sets one)"],
  ])('the receiver is not lost, it answers as %s: refused, also after a yes, and a copy names how to follow its main', async (_n, peer, found) => {
    h.peer = peer;
    const follow = found.includes('as a live copy') ? "To follow the main that srv follows, decommission this database and add a live copy with that main's join code. " : '';
    const here = found.includes('it is receiving') ? HERE.replace('stop the bot on srv', 'press Stop receiving on srv if the Database screen shows it, then stop the bot on srv') : HERE;
    for (const args of [[false, ''], [true, 'unread'], [true, 'below']] as Array<[boolean, string]>) {
      expect(await cancelHandOver('a', ...args)).toEqual({ success: false, status: 409, text: `The push to srv finished, and ${found}, so the push was not cancelled. ${follow}${here}` });
    }
    kept();
  });

  it('the receiver does not answer: the question says what is lost, and changes nothing; the stopped database runs only for the read', async () => {
    expect(await cancelHandOver('a')).toEqual({ success: false, needsConfirm: true, status: 409, confirmRead: 'unread', text: ASK(UNREAD) });
    expect(h.events.filter(e => e.startsWith('db-'))).toEqual(['db-start:override', 'db-stop']);
    expect(h.sidecar['a-pg']).toBe(false);
    kept();
  });

  describe('the other databases this one knows, when the receiver itself does not refuse', () => {
    const at = (kind: 'writable' | 'in-recovery', generation: number, receiveMark: boolean | null = false) => ({ kind, systemId: '7001', timeline: 2, gen: { generation, machine: 'copy.example', since: null }, receiveMark }) as any;
    const SILENT = { kind: 'unreachable', reason: 'connection refused' } as any;
    const BELOW = answers('writable', 1)();
    let copy: any;
    let srv: any;
    beforeEach(() => {
      const d = fake.dbs['a-pg'];
      d.addresses = [{ host: 'copy.example', port: 5434, slot: 'fleet_standby_cccccccccccccccccccccccccccccccc', machine: 'copy.example', cert: COPY_PEM }];
      // A stopped database answers no list.
      d.beforeAnswer = () => { d.fail = h.sidecar['a-pg'] === false ? { 'own-peers': 'Error response from daemon: container a-pg is not running', 'copies-read': 'Error response from daemon: container a-pg is not running' } : {}; };
      copy = SILENT;
      srv = SILENT;
      h.peer = (host: string) => (host === 'srv.example' ? srv : copy);
    });
    const RECEIVERS: Array<[string, () => void, string, string]> = [
      ['the receiver silent', () => { srv = SILENT; }, 'unread', UNREAD],
      ['the receiver below the push', () => { srv = BELOW; }, 'below', "srv's database answers with generation 1 now, below the 4 the push gave it, so it is no longer the database the push left there"],
    ];
    const cases = <T,>(rows: T[]) => RECEIVERS.flatMap(([name, set, read, found]) => rows.map(row => ({ name, set, read, found, row })));

    it.each(cases([4, 7]))('$name, and a copy of this machine took over at $row: refused by name, also after a yes, nothing raised, the database stopped again', async ({ set, read, row }) => {
      set();
      for (const args of [[false, ''], [true, read]] as Array<[boolean, string]>) {
        copy = at('writable', row);
        h.events.length = 0;
        expect(await cancelHandOver('a', ...args)).toEqual({ success: false, status: 409, text: `copy.example (copy.example:5434) accepts writes now with generation ${row}, not below the 4 the push gave srv, so the push was not cancelled. To follow it, decommission this database and add a live copy with copy.example's join code. If the bot is to go on here all the same, stop the bot on copy.example with "Also stop its database" ticked (if it is stopped already, stop its database on copy.example), then press Cancel the move again.` });
        expect(h.events.filter(e => e.startsWith('db-'))).toEqual(['db-start:override', 'db-stop']);
        kept();
      }
    });
    it.each(cases([
      { peer: at('in-recovery', 7), says: ' copy.example (copy.example:5434) is a live copy with generation 7, above the 4 the push gave srv, so another database can be the main.', above: 7 },
      { peer: at('writable', 3), says: ' copy.example (copy.example:5434) accepts writes with generation 3, below 4.', above: 4 },
      { peer: at('writable', 6, true), says: ' copy.example (copy.example:5434) accepts writes with generation 6, but it is receiving a push, or holds one that did not finish.', above: 6 },
      { peer: SILENT, says: ' The manager could not check everything: copy.example did not answer. What it could not read can hold a higher generation.', above: 4 },
    ]))('$name, and the copy answers: $row.says The question says so, and the yes goes above every generation read', async ({ set, read, found, row }) => {
      set();
      copy = row.peer;
      const q = await cancelHandOver('a');
      expect(q).toEqual({ success: false, needsConfirm: true, status: 409, confirmRead: `${read}${row.says}`, text: ASK(found, LOGIN, row.says, row.above > 4 ? AFTER.replace('the 4 the push gave srv', `${row.above}, the highest the manager read`) : AFTER) });
      expect(h.sidecar['a-pg']).toBe(false);
      kept();
      expect((await cancelHandOver('a', true, q.confirmRead)).text).toBe(DONE(row.above + 1));
      expect(gen()).toBe(row.above + 1);
      expect(record()).toBeUndefined();
    });
    it('a copy that changed between the question and the yes: a main is refused, another answer asks again', async () => {
      const q = await cancelHandOver('a');
      copy = at('writable', 5);
      expect((await cancelHandOver('a', true, q.confirmRead)).text).toMatch(/^copy\.example \(copy\.example:5434\) accepts writes now with generation 5, /);
      copy = at('in-recovery', 5);
      expect(await cancelHandOver('a', true, q.confirmRead)).toMatchObject({ success: false, needsConfirm: true });
      kept();
    });
    it('a receiver that this database also lists as a copy is read once', async () => {
      fake.dbs['a-pg'].addresses[0].host = 'srv.example';
      fake.dbs['a-pg'].addresses[0].port = 5440;
      expect((await cancelHandOver('a')).text).toBe(ASK(UNREAD));
      expect(h.events.filter(e => e.startsWith('probe:'))).toEqual([`probe:srv.example:${ID}`]);
    });
  });
  it('the yes: the stopped database is started and stays up, raised above the push, the record goes, and the login and the state stay', async () => {
    const before = stored('a').maintenance;
    expect(await cancelHandOver('a', true, 'unread')).toEqual({ success: true, text: DONE(5) });
    expect(gen()).toBe(5);
    expect(record()).toBeUndefined();
    expect(stored('a').maintenance).toEqual(before);
    expect(h.sidecar['a-pg']).toBe(true);
    for (const e of ['db-stop', 'open', 'block', 'reseed']) expect(h.events).not.toContain(e);
    expect(h.events.filter(e => e.startsWith('order:'))).toEqual([]);
    expect(switchStateRefusal(containerManager.getBot('a')!, 'running')).toBeNull();
  });
  it('after it: no rebuild is tried when the receiver is back, and the owner gets the switch notice of the new generation', async () => {
    expect((await cancelHandOver('a', true, 'unread')).success).toBe(true);
    h.peer = answers('writable', 4);
    h.app = true;
    writeRegistry({ a: { ...stored('a'), maintenance: { ...RUNNING } } });
    await switchTick(Date.now() + 60 * 60_000);
    expect(h.reseedCalls).toEqual([]);
    expect(h.hookCalls).toEqual([{ action: 'switch-notice', body: expect.objectContaining({ generation: 5 }) }]);
    expect(lines()).toEqual([expect.stringMatching(/^The owner was sent a switch notice for generation 5 /)]);
  });
  const lines = () => switchView(containerManager.getBot('a')!).lines;
  it('a database already above the push goes above itself', async () => {
    fake.dbs['a-pg'].generation!.generation = 7;
    expect((await cancelHandOver('a', true, 'unread')).text).toBe(DONE(8));
  });
  it.each([[false, ''], [true, ', and it is receiving a push, or holds one that did not finish']])('a receiver below the push holds another database now: the question says so (receive mark %s)', async (mark, tail) => {
    h.peer = answers('writable', 1, mark);
    expect(await cancelHandOver('a')).toEqual({ success: false, needsConfirm: true, status: 409, confirmRead: 'below', text: ASK(`srv's database answers with generation 1 now, below the 4 the push gave it${tail}, so it is no longer the database the push left there`) });
    expect((await cancelHandOver('a', true, 'below')).text).toBe(DONE(5));
  });
  it.each([
    ['a record without a code', { code: undefined }, NO_CODE],
    ['a record whose code lost its key', { code: '' }, NO_CODE],
  ])('%s: the question says why it was not read, and the yes goes on', async (_n, over, why) => {
    withMark({ phase: 'done', ...over });
    h.peer = answers('writable', 4);
    expect((await cancelHandOver('a')).text).toBe(ASK(`the manager could not read srv's database now (${why})`, ''));
    expect((await cancelHandOver('a', true, 'unread')).success).toBe(true);
    expect(gen()).toBe(5);
  });
  it.each([
    ['unread, then below', 'unread', answers('writable', 1), 'below'],
    ['below, then unread', 'below', () => ({ kind: 'unreachable', reason: 'timeout' }) as any, 'unread'],
    ['a yes that names nothing', '', () => ({ kind: 'unreachable', reason: 'timeout' }) as any, 'unread'],
  ])('the yes is bound to what was read: %s asks again', async (_n, read, peer, want) => {
    h.peer = peer;
    expect(await cancelHandOver('a', true, read)).toMatchObject({ success: false, needsConfirm: true, confirmRead: want });
    kept();
  });

  it.each([
    ['the raise did not run', { raise: 3 }, "This database's generation could not be raised to 5 (ERROR:  permission denied), so the push was not cancelled and nothing was changed"],
    ['the raise gave no answer', { raise: 2 }, "The manager can't confirm whether this database's generation was raised to 5 (ERROR:  permission denied), so the push to srv stays recorded and the bot does not start here. Press Cancel the move again: it reads srv and asks again."],
  ])('%s: the record stands, and the database it started is stopped again', async (_n, failCodes, text) => {
    Object.assign(fake.dbs['a-pg'], { fail: { raise: 'ERROR:  permission denied' }, failCodes });
    expect(await cancelHandOver('a', true, 'unread')).toEqual({ success: false, status: 409, text });
    expect(record()).toMatchObject({ phase: 'done' });
    expect(h.events.filter(e => e.startsWith('db-'))).toEqual(['db-start:override', 'db-stop']);
  });
  it('the generation, or the fence, does not read: refused, nothing raised', async () => {
    fake.dbs['a-pg'].fail['gen-read'] = 'FATAL:  starting up';
    expect((await cancelHandOver('a', true, 'unread')).text).toBe("This database's generation could not be read (FATAL:  starting up), so the push was not cancelled and nothing was changed");
    fake.dbs['a-pg'].fail = {};
    h.fence = { ok: false, cls: 'other', error: 'timeout' };
    expect((await cancelHandOver('a', true, 'unread')).text).toBe("The manager could not read whether the bot's database is READ-ONLY (timeout), so the push was not cancelled and nothing was changed");
    kept();
  });
  it('cut after the raise (the record could not be saved): the push stays recorded and nothing rebuilds this database; the next press finishes', async () => {
    h.failSwitchWrite = 'disk full';
    expect(await cancelHandOver('a', true, 'unread')).toEqual({ success: false, status: 500, text: 'This database holds generation 5 now, but the manager could not record that the push is cancelled (disk full), so the push to srv stays recorded and the bot does not start here. Press Cancel the move again to finish recording it.' });
    h.failSwitchWrite = null;
    expect(record()).toMatchObject({ phase: 'done' });
    expect(switchStateRefusal(containerManager.getBot('a')!, 'running')).toContain('handed its main database to srv');
    h.sidecar['a-pg'] = true;
    h.peer = answers('writable', 4);
    await switchTick(Date.now() + 60 * 60_000);
    expect(h.reseedCalls).toEqual([]);
    h.peer = () => ({ kind: 'unreachable', reason: 'connection refused' });
    expect((await cancelHandOver('a', true, 'unread')).text).toBe(DONE(6));
    expect(record()).toBeUndefined();
  });
  it('a write fence that a rebuild left on: the raise passes it, and the reply names it and what lifts it', async () => {
    h.fence = { ok: true, on: true, owner: 'reseed:1764600000000', persisted: true };
    fake.dbs['a-pg'].readOnly = true;
    const r = await cancelHandOver('a', true, 'unread');
    expect(r.success).toBe(true);
    expect(r.text).toContain(' This database is READ-ONLY under a write fence of a re-seed (started 2025-12-01 14:40 UTC), so Running is refused until that is lifted. To keep its data as it is, lift it by hand from inside the database container');
    expect(r.text).toContain("a restore of a dump with the bot in Maintenance or Off also lifts the fence when it ends, but replaces the data with the dump's. What the bot saved on srv");
    expect(gen()).toBe(5);
    expect(record()).toBeUndefined();
  });
  it('a write fence of no known step: the restore is named', async () => {
    h.fence = { ok: true, on: true, owner: null, persisted: true };
    expect((await cancelHandOver('a', true, 'unread')).text).toBe(DONE(5, " This database is READ-ONLY, and this manager cannot tell which step left it so, so Running is refused until that is lifted. A restore of a dump with the bot in Maintenance or Off lifts it, and replaces the data with the dump's."));
  });

  it('the database does not start: refused, the record stands', async () => {
    h.dbStart = { success: false, error: 'port 5432 is in use' };
    expect(await cancelHandOver('a', true, 'unread')).toEqual({ success: false, status: 409, text: "This machine's database is stopped and did not start (port 5432 is in use), so the push was not cancelled and nothing was changed" });
    kept();
  });
  it.each([
    ['a replacement', { replacedBy: { machine: 'b.example', host: 'b.example', port: 5450, generation: 5, own: 3, since: null, at: 'x', cert: COPY_PEM } }, 'the main that replaced this database'],
    ['a second main', { mainConflict: { machine: 'b.example', host: 'b.example', port: 5450, generation: 3, at: 'x', cert: COPY_PEM } }, 'a second main'],
  ])('beside %s: refused before anything is read, and Keep is named', async (_n, db, as) => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), ...db, handover: { ...MARK, phase: 'done' } } }) });
    expect(await cancelHandOver('a', true, 'unread')).toEqual({ success: false, status: 409, text: `b.example is recorded here as ${as}, so the push was not cancelled and nothing was changed. Press Keep this machine as the main first, which says what it finds of b.example and asks; then press Cancel the move again. To follow a main that runs, rejoin this machine as a copy.` });
    expect(h.events).toEqual([]);
    kept();
  });
  it('an unfinished removal of this database: refused, nothing is started', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), retiringAt: '2026-12-01T11:00:00Z', handover: { ...MARK, phase: 'done' } } }) });
    expect((await cancelHandOver('a', true, 'unread')).text).toMatch(/^The fleet database of this instance was being removed .*; nothing was changed$/);
    expect(h.events).toEqual([]);
  });
  it.each([
    ['another push', { at: '2026-12-02T10:00:00.000Z' }, {}],
    ['a replacement', {}, { replacedBy: { machine: 'b', host: 'b.example', port: 1, generation: 9, own: 3, since: null, at: 'x', cert: COPY_PEM } }],
  ])('%s recorded while the receiver was read: nothing is raised', async (_n, over, db) => {
    h.peer = () => { writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), ...db, handover: { ...MARK, phase: 'done', ...over } } }) }); return { kind: 'unreachable', reason: 'x' } as any; };
    expect((await cancelHandOver('a', true, 'unread')).text).toBe('The record of the push to srv changed while the manager read that machine, so the push was not cancelled; press Cancel the move again.');
    kept();
  });
});

describe('NM45 fix round 1: the generation without the push', () => {
  const restored = answers('writable', 4, false, false);
  it('a restore on the receiver reached the generation: Cancel asks with the two-mains warning, and a confirm says only what was read', async () => {
    h.peer = restored;
    expect(await cancelHandOver('a')).toEqual({ success: false, needsConfirm: true, status: 409, confirmRead: 'unproven', text: ASK_UNPROVEN });
    expect(stored('a').fleetDb.handover).toBeDefined();
    expect(await cancelHandOver('a', true, 'unproven')).toEqual({ success: true, text: `The push is cancelled. If the bot will not run on srv, first press Stop receiving on srv; then choose Running on the State screen to start the bot here. The manager can't confirm whether srv holds this machine's data: its database answered with generation 4, and this push writes 4, with no record that this push finished there. A push from here to srv is refused while its generation is above this database's. The push changed none of the bot's data in this database.${LOGIN}` });
    expect(stored('a').fleetDb.handover).toBeUndefined();
  });
  it('a receiver in recovery at the generation without the push is not "took over" either', async () => {
    h.peer = answers('in-recovery', 5, false, false);
    expect(await cancelHandOver('a')).toMatchObject({ needsConfirm: true, confirmRead: 'unproven' });
  });
  it('Rejoin refuses and rebuilds nothing', async () => {
    h.peer = restored;
    expect(await rejoinComposed('a')).toEqual({ success: false, error: `srv's database answers with generation 4, and this push writes 4, but it holds no record that this push finished there (a restore on srv or another push into it leaves it so), so the manager can't confirm that it holds this machine's data, and the database here was not touched. If srv is to be the main all the same, decommission this database and add a live copy with that main's join code.${LOGIN}` });
    expect(h.reseedCalls).toEqual([]);
    expect(stored('a').fleetDb.handover).toMatchObject({ phase: 'pushing' });
  });
  it.each([
    ['at the generation, the record of the push not read', answers('writable', 4, false, null), 'it answered with generation 4, but whether this push finished there could not be read'],
    ['below it with the record of the push', answers('writable', 3, false, true), 'it holds the record of this push, but generation 3'],
  ])('%s: unread, and Rejoin refuses', async (_n, peer, why) => {
    h.peer = peer;
    expect((await cancelHandOver('a')).text).toBe(ASK_UNREAD(why, LOGIN));
    expect((await rejoinComposed('a')).success).toBe(false);
    expect(h.reseedCalls).toEqual([]);
  });
});

describe('NM45 fix round 1: the confirm is bound to what the question said was read', () => {
  it.each([
    ['below, then unread', 'below', () => ({ kind: 'unreachable', reason: 'timeout' }) as any, 'unread'],
    ['below, then the generation without the push', 'below', answers('writable', 4, false, false), 'unproven'],
    ['unread, then below', 'unread', answers('writable', 3), 'below'],
    ['a confirm that names nothing', '', answers('writable', 3), 'below'],
  ])('%s: asked again, nothing cleared', async (_n, read, peer, want) => {
    h.peer = peer;
    expect(await cancelHandOver('a', true, read)).toMatchObject({ success: false, needsConfirm: true, confirmRead: want });
    expect(stored('a').fleetDb.handover).toBeDefined();
  });
});

describe('NM45 fix round 1: a step of the push that outlived the manager', () => {
  const MINE = PUSH_STEPS.map(s => `a-fleet-move-${s}`);
  const OTHERS = ['ba-fleet-move-commit', 'a-fleet-move-commit2', 'a-fleet-move', 'a-pg'];
  const removed = () => fake.calls.filter(c => c.args[0] === 'rm').map(c => c.args);
  const presses: Array<[string, () => Promise<unknown>]> = [['Cancel', () => cancelHandOver('a')], ['Rejoin', () => rejoinComposed('a')]];
  it.each(presses)('%s removes each step container by its exact name, then reads', async (_n, press) => {
    fake.containers = [...OTHERS, ...MINE];
    let atRead: string[] | null = null;
    h.peer = () => { atRead = fake.containers; return answers('writable', 3)(); };
    await press();
    expect(removed()).toEqual(MINE.map(n => ['rm', '-f', n]));
    expect(atRead).toEqual(OTHERS);
  });
  it.each(presses)('%s with none standing removes nothing', async (_n, press) => {
    fake.containers = [...OTHERS];
    h.peer = answers('writable', 3);
    await press();
    expect(removed()).toEqual([]);
  });
  it.each([
    ['docker does not list', () => { fake.containers = null; }, /^The manager can't confirm that the push to srv stopped \(docker did not list the containers: Cannot connect to the Docker daemon\)/],
    ['a container stays', () => { fake.containers = ['a-fleet-move-commit']; fake.stuck = true; }, /^The manager can't confirm that the push to srv stopped \(a-fleet-move-commit could not be removed\)/],
  ])('%s: Cancel and Rejoin are refused before the read', async (_n, set, text) => {
    set();
    h.peer = answers('writable', 3);
    expect(await cancelHandOver('a', true, 'below')).toMatchObject({ success: false, status: 409, text: expect.stringMatching(text) });
    expect((await rejoinComposed('a')).error).toMatch(text);
    expect(h.events).toEqual([]);
    expect(stored('a').fleetDb.handover).toBeDefined();
  });
  it('Rejoin touches no container while another operation runs on the bot', async () => {
    fake.containers = [...MINE];
    let free!: () => void;
    const held = containerManager.withExternalBotOp('a', 'push', () => new Promise<void>(r => { free = r; }));
    expect((await rejoinComposed('a')).error).toContain("Operation 'push' is running on this bot");
    expect(removed()).toEqual([]);
    free();
    await held;
  });
  it('the record cancelled during the read is not rejoined', async () => {
    h.peer = () => { writeRegistry({ a: mainFixture() }); return answers('writable', 4)(); };
    expect((await rejoinComposed('a')).error).toContain('changed while the manager read that machine');
    expect(h.reseedCalls).toEqual([]);
  });
});

describe('NM45 fix round 1: the received row reads as the generation does', () => {
  it('its grant is in the schema every writer runs, and a push commits it before its row', async () => {
    const GRANT = 'GRANT SELECT ON smdb_manager.received TO PUBLIC;';
    for (const sql of [GENERATION_SCHEMA_SQL, ensureGenerationSql('m'), raiseSql('m', 2), metaTransactionSql('')]) {
      expect(sql.indexOf(GRANT)).toBeGreaterThan(sql.indexOf('CREATE TABLE IF NOT EXISTS smdb_manager.received'));
    }
    expect(SAVE_ORDER_DDL('smdb_bot')).not.toContain('smdb_manager.received');
  });
});

describe('NM45: Rejoin as a copy of a recorded push', () => {
  it('a receiver that took over is rejoined with the code of the record', async () => {
    h.peer = answers('writable', 4);
    expect(await rejoinComposed('a')).toEqual({ success: true, started: true });
    expect(h.reseedCalls).toEqual([{ code: JOIN_TEXT, opts: {} }]);
  });
  it.each([
    ['below', answers('writable', 3), "srv's database answers with generation 3, below the 4 this push writes, so srv has not taken over as the main with this push, and the database here was not touched." + LOGIN],
    ['unread', () => ({ kind: 'unreachable', reason: 'connection refused' }) as any, "The manager could not read srv's database (connection refused), so it can't confirm whether srv took over as the main, and the database here was not touched." + LOGIN],
    ['following', answers('in-recovery', 5), /^srv's database follows another database now/],
  ])('%s: refused, no rebuild', async (_n, peer, error) => {
    h.peer = peer;
    const r = await rejoinComposed('a');
    expect(r.success).toBe(false);
    if (typeof error === 'string') expect(r.error).toBe(error);
    else expect(r.error).toMatch(error);
    expect(h.reseedCalls).toEqual([]);
  });
  const ANOTHER = `This push finished: srv's database holds its record, so it can no longer be cancelled. Another push into that database came after it: srv is receiving a push, or holds one that did not finish, so its database is not the main now. To follow the machine that pushed there, decommission this database and add a live copy with that main's join code.${LOGIN}`;
  it('NM169 a later push runs or broke off in the receiver that holds this one: Cancel and Rejoin are refused, and nothing is rebuilt', async () => {
    h.peer = answers('writable', 5, true);
    expect(await cancelHandOver('a', true, 'below')).toEqual({ success: false, status: 409, text: ANOTHER });
    expect(await rejoinComposed('a')).toEqual({ success: false, error: `${ANOTHER} The database here was not touched.` });
    expect(h.reseedCalls).toEqual([]);
    expect(stored('a').fleetDb.handover).toBeDefined();
  });
  it('NM169 the receiver holds this push and its receive mark does not read: no rebuild', async () => {
    h.peer = answers('writable', 5, null);
    expect(await rejoinComposed('a')).toEqual({ success: false, error: `Whether srv's database holds another push that did not finish could not be read, so the manager can't confirm that it holds the bot's whole data, and the database here was not touched; press Rejoin as a copy again.${LOGIN}` });
    expect(h.reseedCalls).toEqual([]);
  });
  it('NM84: a question comes back as it is, and the yes goes on after the receiver is read again', async () => {
    h.peer = answers('writable', 4);
    h.reseed = { success: false, needsConfirm: true, confirmVolume: 'a-left', error: 'The replica volume a-left already exists' };
    expect(await rejoinComposed('a')).toEqual(h.reseed);
    h.reseed = { success: true, started: true };
    h.events.length = 0;
    expect(await rejoinComposed('a', { confirm: true, confirmVolume: 'a-left' })).toEqual({ success: true, started: true });
    expect(h.events).toEqual(['mint:srv.example:smdb_join', `probe:srv.example:${ID}`, 'reseed']);
    expect(h.reseedCalls).toEqual([{ code: JOIN_TEXT, opts: {} }, { code: JOIN_TEXT, opts: { confirmVolume: 'a-left' }, confirm: true }]);
  });
  it('NM84: a receiver that changed between the question and the yes: refused, no rebuild', async () => {
    h.peer = answers('writable', 4);
    h.reseed = { success: false, needsConfirm: true, confirmVolume: 'a-left', error: 'The replica volume a-left already exists' };
    expect(await rejoinComposed('a')).toMatchObject({ needsConfirm: true });
    h.peer = answers('writable', 4, false, false);
    h.reseed = { success: true, started: true };
    const r = await rejoinComposed('a', { confirm: true, confirmVolume: 'a-left' });
    expect(r.success).toBe(false);
    expect(r.error).toContain('it holds no record that this push finished there');
    expect(h.reseedCalls).toHaveLength(1);
  });
  it('a record without a code asks for one', async () => {
    withMark({ code: undefined });
    expect(await rejoinComposed('a')).toEqual({ success: false, error: 'No main is recorded to rejoin; paste its join code instead' });
  });
});

describe('NM85: the switch check tries the rebuild of a finished push again', () => {
  const T0 = Date.parse('2026-12-01T12:00:00Z');
  const MIN = 60_000;
  const OLD = 'Rejoining srv as a copy did not start: the volume is busy. The manager tries again in 30 minutes, or press Rejoin as a copy.';
  const failed = (over: Record<string, unknown> = {}) => withMark({ phase: 'done', rejoinError: OLD, rejoinTriedAt: T0, ...over });
  const mark = () => stored('a').fleetDb.handover;
  const lines = () => switchView(containerManager.getBot('a')!).lines;
  beforeEach(() => {
    resetSwitchState();
    h.sidecar['a-pg'] = false;
    h.peer = answers('writable', 4);
    failed();
  });
  it('the receiver holds the push: the rebuild starts with the code of the record, 30 minutes after the last try and not before', async () => {
    await switchTick(T0 + 30 * MIN - 1);
    expect(h.events).toEqual([]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await switchTick(T0 + 30 * MIN);
    const logs = log.mock.calls.map(c => String(c[0]));
    log.mockRestore();
    expect(h.events).toEqual(['mint:srv.example:smdb_join', `probe:srv.example:${ID}`, 'reseed']);
    expect(h.reseedCalls).toEqual([{ code: JOIN_TEXT, opts: {} }]);
    expect(logs).toContain("[Switch] A: srv is the main now and holds the finished push (generation 4); rebuilding this machine's database as its copy after a dump of it");
  });
  it('a rebuild refused again: the new reason is recorded and shown, and the clock starts over, also across a manager restart', async () => {
    h.reseed = { success: false, error: 'the disk is full' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await switchTick(T0 + 31 * MIN);
    const warned = warn.mock.calls.map(c => String(c[0]));
    warn.mockRestore();
    const text = 'Rejoining srv as a copy did not start: the disk is full. The manager tries again in 30 minutes, or press Rejoin as a copy.';
    expect(mark()).toMatchObject({ phase: 'done', pushId: ID, rejoinError: text, rejoinTriedAt: T0 + 31 * MIN });
    expect(lines()).toEqual([PUSHED, text]);
    expect(warned).toEqual([`[Switch] A: ${text}`]);
    resetSwitchState();
    await switchTick(T0 + 60 * MIN);
    expect(h.reseedCalls).toHaveLength(1);
    h.reseed = { success: true, started: true };
    await switchTick(T0 + 61 * MIN);
    expect(h.reseedCalls).toHaveLength(2);
  });
  it.each([
    ['does not answer', () => ({ kind: 'unreachable', reason: 'connection refused' }) as any, "The manager could not read srv's database (connection refused), so it can't confirm whether srv took over as the main, and the database here was not touched."],
    ['answers below the push', answers('writable', 3), "srv's database answers with generation 3, below the 4 this push writes, so srv has not taken over as the main with this push, and the database here was not touched."],
    ['holds no record of the push', answers('writable', 4, false, false), "srv's database answers with generation 4, and this push writes 4, but it holds no record that this push finished there"],
    ['follows another database', answers('in-recovery', 5), "srv's database follows another database now"],
  ])('the receiver %s: no rebuild, and the screen says why', async (_n, peer, why) => {
    h.peer = peer;
    await switchTick(T0 + 31 * MIN);
    expect(h.reseedCalls).toEqual([]);
    expect(mark().rejoinTriedAt).toBe(T0 + 31 * MIN);
    expect(lines()[1].startsWith(`Rejoining srv as a copy did not start: ${why}`)).toBe(true);
    expect(lines()[1].endsWith('. The manager tries again in 30 minutes, or press Rejoin as a copy.')).toBe(true);
    expect(lines()[1]).not.toContain('..');
  });
  it('a rebuild that needs a confirmation is not started: the screen says what it asks and that Rejoin as a copy asks it', async () => {
    h.reseed = { success: false, needsConfirm: true, confirmVolume: 'v', error: 'The replica volume v already exists, and provisioning clears everything in it for good' };
    await switchTick(T0 + 31 * MIN);
    expect(h.reseedCalls).toEqual([{ code: JOIN_TEXT, opts: {} }]);
    expect(lines()[1]).toBe('Rejoining srv as a copy did not start, because it needs your confirmation first: The replica volume v already exists, and provisioning clears everything in it for good. Press Rejoin as a copy, which asks for it. The manager never confirms it by itself: it looks again in 30 minutes, and starts only when there is nothing left to confirm.');
  });
  it.each([
    ['a push not finished', { phase: 'pushing' }, {}],
    ['a rebuild with no failure to start on record', { rejoinError: undefined }, {}],
    ['a push into this database that did not finish', {}, { pushBroken: { at: 'x', safetyDump: 'd.dump' } }],
    ['a receive', {}, { receive: { startedAt: 'x', expiresAt: '2099-01-01T00:00:00Z', safetyDump: 'd.dump', pushId: 'p', dbOid: '1' } }],
    ['another main that replaced this one', {}, { replacedBy: { machine: 'b', host: 'b.example', port: 1, generation: 9, own: 3, since: null, at: 'x', cert: COPY_PEM } }],
    ['an unfinished removal of this database', {}, { retiringAt: '2026-12-01T11:00:00Z' }],
    ['two mains', {}, { mainConflict: { machine: 'b', host: 'b.example', port: 1, generation: 3, at: 'x', cert: COPY_PEM } }],
  ])('%s: nothing is read or rebuilt, and no line promises a try', async (_n, over, db) => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), ...db, handover: { ...MARK, phase: 'done', rejoinError: OLD, rejoinTriedAt: T0, ...over } } }) });
    await switchTick(T0 + 31 * MIN);
    expect(h.events).toEqual([]);
    expect(lines().filter(l => l.startsWith('Rejoining'))).toEqual([]);
  });
  it.each([
    ['a removal of this database', { retiringAt: '2026-12-01T11:00:00Z' }, {}],
    ["a migration of this bot", {}, { migrate: { to: 'file', phase: 'waiting', jobIds: [] } }],
  ])('NM163: %s that began while the re-seed read the main: the rebuild does not start', async (_n, db, inst) => {
    h.onReseed = () => writeRegistry({ a: mainFixture({ ...inst, fleetDb: { ...stored('a').fleetDb, ...db } }) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await switchTick(T0 + 31 * MIN);
    warn.mockRestore();
    expect(h.events).toContain(`probe:srv.example:${ID}`);
    expect(h.reseedCalls).toEqual([]);
  });
  it('the same reason is logged once for as long as it stands, and another one on its own', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.reseed = { success: false, error: 'the disk is full' };
    for (const m of [30, 60, 90]) await switchTick(T0 + m * MIN);
    h.reseed = { success: false, error: 'the volume is busy' };
    await switchTick(T0 + 120 * MIN);
    const warned = warn.mock.calls.map(c => String(c[0]));
    warn.mockRestore();
    expect(h.reseedCalls).toHaveLength(4);
    expect(warned).toEqual([`[Switch] A: ${OLD.replace('the volume is busy', 'the disk is full')}`, `[Switch] A: ${OLD}`]);
  });
  it.each([['no longer decrypts', ''], ['is missing', undefined]])('the recorded join code %s: no try, one line in the log, and the screen asks for the code', async (_n, code) => {
    failed({ code });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const m of [30, 60, 90]) await switchTick(T0 + m * MIN);
    const warned = warn.mock.calls.map(c => String(c[0]));
    warn.mockRestore();
    const text = "The manager can't rebuild this machine as a copy of srv by itself: the join code recorded with the push is missing or no longer decrypts. Copy srv's join code and paste it into Rejoin as a copy.";
    expect(h.events).toEqual([]);
    expect(warned).toEqual([`[Switch] A: ${text}`]);
    expect(lines()).toEqual([PUSHED, text]);
    failed({ rejoinError: text });
    await switchTick(T0 + 120 * MIN);
    expect(h.reseedCalls).toHaveLength(1);
  });
  it('a rebuild that was owed and never tried is refused: the reason takes the place of the line that it has not started', async () => {
    withMark({ phase: 'done', rejoinOwed: true, rejoinTriedAt: T0 });
    expect(lines()).toEqual([PUSHED, 'The rebuild of this machine as a copy of srv has not started. The manager tries it once 30 minutes have passed since the push finished, or press Rejoin as a copy.']);
    h.reseed = { success: false, error: 'the disk is full' };
    await switchTick(T0 + 30 * MIN);
    expect(h.reseedCalls).toHaveLength(1);
    expect(lines()).toEqual([PUSHED, 'Rejoining srv as a copy did not start: the disk is full. The manager tries again in 30 minutes, or press Rejoin as a copy.']);
  });
  it('a cancelled push: nothing is read or rebuilt', async () => {
    withMark({ rejoinError: OLD, rejoinTriedAt: T0 });
    h.peer = answers('writable', 3);
    expect((await cancelHandOver('a', true, 'below')).success).toBe(true);
    h.peer = answers('writable', 4);
    h.events.length = 0;
    await switchTick(T0 + 31 * MIN);
    expect(h.events).toEqual([]);
    expect(lines()).toEqual([]);
  });
  const warnedBy = async (run: () => Promise<void>) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await run();
      return warn.mock.calls.map(c => String(c[0]));
    } finally { warn.mockRestore(); }
  };
  it.each([
    ['a machine and a host', {}, 'srv'],
    ['a host alone', { machine: undefined }, 'srv.example'],
    ['neither', { machine: undefined, host: undefined }, 'the main'],
  ])('NM180 a second main recorded while the re-seed read the main, the push recorded with %s: no reason is saved, and the log names what the record holds', async (_n, over, named) => {
    failed(over);
    h.onReseed = () => containerManager.updateInstanceFleetDbSwitch('a', { mainConflict: { machine: 'b', host: 'b.example', port: 1, generation: 3, at: 'x', cert: COPY_PEM } });
    const warned = await warnedBy(() => switchTick(T0 + 31 * MIN));
    expect(h.reseedCalls).toEqual([]);
    expect(mark()).toMatchObject({ rejoinError: OLD, rejoinTriedAt: T0 });
    expect(warned).toEqual([`[Switch] A: rejoining as a copy of ${named} did not start: the record of the move changed`]);
  });
  it('NM180 a re-seed refused with no reason, the push recorded with neither a machine nor a host: the screen says both', async () => {
    failed({ machine: undefined, host: undefined });
    h.reseed = { success: false };
    await switchTick(T0 + 31 * MIN);
    expect(mark().rejoinError).toBe('Rejoining the main as a copy did not start: no reason given. The manager tries again in 30 minutes, or press Rejoin as a copy.');
  });
  it('NM180 a push recorded with neither a machine nor a join code: the screen asks for the code of another machine', async () => {
    failed({ machine: undefined, code: undefined });
    await switchTick(T0 + 31 * MIN);
    expect(mark().rejoinError).toBe("The manager can't rebuild this machine as a copy of another machine by itself: the join code recorded with the push is missing or no longer decrypts. Copy another machine's join code and paste it into Rejoin as a copy.");
  });
  it('NM180 a re-seed that breaks off with an error: it is recorded and logged as not started', async () => {
    h.onReseed = () => { throw new Error('EMFILE'); };
    const text = 'Rejoining srv as a copy did not start: EMFILE. The manager tries again in 30 minutes, or press Rejoin as a copy.';
    expect(await warnedBy(() => switchTick(T0 + 31 * MIN))).toEqual([`[Switch] A: ${text}`]);
    expect(mark()).toMatchObject({ rejoinError: text, rejoinTriedAt: T0 + 31 * MIN });
  });
  it("NM180 this database holds the push's own generation: that is not above it, so the rebuild starts", async () => {
    fake.dbs['a-pg'].generation = { generation: 4, machine: 'main.example', since: '2026-12-01T10:05:00Z' };
    await switchTick(T0 + 31 * MIN);
    expect(h.reseedCalls).toHaveLength(1);
  });
  it('NM180 an earlier rebuild that stopped is still on record: it does not hold back the next try', async () => {
    writeRegistry({ a: { ...stored('a'), fleetDbReplicaSeed: { purpose: 'reseed-stale-primary', phase: 'preparing', startedAt: 1, updatedAt: 1, primaryHost: 'srv.example', primaryPort: 5440, slot: 's', parked: true, lastError: 'x' } } });
    await switchTick(T0 + 31 * MIN);
    expect(h.reseedCalls).toHaveLength(1);
  });
  it('the record that went during the read is not written back', async () => {
    h.peer = () => { writeRegistry({ a: mainFixture() }); return answers('writable', 4)(); };
    await switchTick(T0 + 31 * MIN);
    expect(h.reseedCalls).toEqual([]);
    expect(stored('a').fleetDb.handover).toBeUndefined();
  });
});

describe('NM45: the push records the receiver\'s join code', () => {
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  let atCreate: any;
  let commit = ok();
  beforeEach(() => {
    writeRegistry({ a: mainFixture() });
    atCreate = null;
    commit = ok();
    const steps: Record<string, ReturnType<typeof ok>> = { probe: ok('false\n2|srv|\n0\n'), counts: ok('count|"public"."t"|3\n'), sums: ok('checksum|"public"."t"|0123456789abcdef0123456789abcdef\n') };
    fake.run = (args: string[]) => {
      const step = args[args.indexOf('--name') + 1].split('-fleet-move-')[1];
      if (step === 'create') atCreate = stored('a').fleetDb.handover;
      return step === 'commit' ? commit : steps[step] ?? ok();
    };
    const dir = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, FILE), 'PGDMP');
    fs.writeFileSync(path.join(dir, `${FILE}.json`), JSON.stringify({ file: FILE, takenAt: 1, family: 'main', kind: 'safety', inRecovery: false, dataAt: null, dbBytes: 1, counts: { '"public"."t"': 3 }, tables: 1, rows: 3 }));
  });
  it('before anything is sent, encrypted, without the receive logins, and hidden from every answer', async () => {
    expect((await push('a', CODE)).success).toBe(true);
    expect(atCreate).toMatchObject({ mode: 'push', phase: 'pushing', generation: 4 });
    expect(atCreate.code).toMatch(/^v2:/);
    const code = containerManager.getBot('a')!.fleetDb!.handover!.code!;
    const decoded = decodeJoinCode(code);
    expect(decoded).toMatchObject({ ok: true, code: { host: 'srv.example', port: 5440, fp: JOIN.fp, repl: { user: 'smdb_join', password: 'joinpw' } } });
    const body = Buffer.from(code.slice('smdbjoin1.'.length), 'base64url').toString();
    for (const secret of ['recvpw', 'metapw']) expect(body).not.toContain(secret);
    expect(atCreate.pushId).toBe(ID);
    expect(fake.calls.find(c => c.args.includes('a-fleet-move-commit') && c.args[0] === 'run')!.input).toMatch(/^SET ROLE dbm_meta;\nBEGIN;\nSET LOCAL synchronous_commit = local;\n/);
    const shown = containerManager.withoutRecordSecrets(containerManager.getBot('a'))!.fleetDb!.handover!;
    expect(shown).not.toHaveProperty('code');
    expect(shown.hasCode).toBe(true);
    const commit = fake.calls.find(c => c.args.includes('a-fleet-move-commit') && c.args[0] === 'run')!.input;
    expect(commit.indexOf('GRANT SELECT ON smdb_manager.received TO PUBLIC;')).toBeGreaterThan(0);
    expect(commit.indexOf('GRANT SELECT ON smdb_manager.received TO PUBLIC;')).toBeLessThan(commit.indexOf('INSERT INTO smdb_manager.received'));
    expect(switchView(containerManager.getBot('a')!).handover!.code).toBeUndefined();
    expect(containerManager.recordSecrets(containerManager.getBot('a')!)).toEqual(expect.arrayContaining([code, 'joinpw', 'apppw']));
  });
  it('a code that no longer decrypts reads blank, and its ciphertext survives a save', () => {
    const DEAD = 'v2:000000000000000000000000:00000000000000000000000000000000:00';
    withMark({ code: DEAD });
    expect(containerManager.getBot('a')!.fleetDb!.handover!.code).toBe('');
    expect(containerManager.withoutRecordSecrets(containerManager.getBot('a'))!.fleetDb!.handover!.hasCode).toBe(false);
    containerManager.updateInstanceFleetDbSwitch('a', { laneStoppedAt: 'x' });
    expect(stored('a').fleetDb.handover.code).toBe(DEAD);
  });
  it.each([
    ['the commit ran and did not answer', true, false],
    ['the done write failed', false, true],
  ])('two mains: %s, the record stays pushing, and Cancel is refused', async (_n, lost, failDone) => {
    if (lost) commit = { code: 2, stdout: '', stderr: 'server closed the connection' };
    const real = containerManager.updateInstanceFleetDbSwitch;
    const spy = vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(((id: string, p: any) => { if (failDone && p.handover?.phase === 'done') throw new Error('disk full'); return real(id, p); }) as any);
    const said = await push('a', CODE);
    spy.mockRestore();
    if (lost) expect(said.text).toBe("The data reached srv and matched, but the manager can't confirm whether srv was made the main (server closed the connection). Press Cancel the move: it reads srv's database first, and refuses when srv took over.");
    else expect(said.text).toContain('The manager could not record this (disk full); if the rebuild does not start, press Rejoin as a copy.');
    expect(stored('a').fleetDb.handover.phase).toBe('pushing');
    h.peer = answers('writable', 4);
    expect(await cancelHandOver('a', true)).toEqual({ success: false, status: 409, text: TOOK });
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing' });
  });
});
