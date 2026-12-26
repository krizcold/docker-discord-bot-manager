import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm5-rejoin-'));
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
import { decodeJoinCode } from '../../src/config/joinCode';
import * as containerManager from '../../src/docker/containerManager';
import { switchBadges } from '../../src/cli/tui/dbtext';
import { rejoinComposed, resetSwitchState, switchTick, switchView } from '../../src/instance/fleetSwitch';
import { COPY_PEM, fake, freshDb, h, mainFixture, registryFile, resetHarness, stored, writeRegistry } from './switch-harness';
import { COPY_FP, fakeJoinCode } from './join-fake';

const MARK = { mode: 'stream', phase: 'stopped', slot: 'slot_c', machine: 'copy.example', host: 'copy.example', port: 5434, cert: COPY_PEM, generation: 4, at: '2026-10-30T09:00:00.000Z' };
const writable = (g: number, sys = '7001', receiveMark: boolean | null = false, machine = 'copy.example') => () => ({ kind: 'writable', systemId: sys, timeline: 2, gen: { generation: g, machine, since: null }, receiveMark }) as any;
const handedOver = (mark: Record<string, unknown> = MARK) => writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), handover: mark } }) });
let now = Date.parse('2026-10-30T10:00:00Z');

beforeEach(() => {
  resetHarness();
  resetSwitchState();
  fake.dbs['a-pg'] = freshDb();
  h.sidecar['a-pg'] = false;
  handedOver();
  now += 31 * 60_000;
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('O4 the old main rejoins as a copy', () => {
  it("J1: the target writable at the mark's generation: the re-seed starts with the composed code, logged J-LOG-START", async () => {
    h.peer = writable(4);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await switchTick(now);
    const logs = log.mock.calls.map(c => String(c[0]));
    log.mockRestore();
    expect(h.reseedCalls).toHaveLength(1);
    const code = decodeJoinCode(h.reseedCalls[0].code);
    expect(code.ok && { host: code.code.host, port: code.code.port, machine: code.code.machine, repl: code.code.repl.user }).toEqual({ host: 'copy.example', port: 5434, machine: 'copy.example', repl: 'smdb_copy_a' });
    expect(logs).toContain("[Switch] A: copy.example is the main now (generation 4); rebuilding this machine's database as its copy after a dump of it");
  });
  it('J2: another certificate: no rejoin, rejoinError J-FP', async () => {
    h.cert = { ok: false, kind: 'fingerprint', reason: 'fingerprint 0123456789abcdef...', text: 'x' };
    await switchTick(now);
    expect(h.reseedCalls).toEqual([]);
    expect(stored('a').fleetDb.handover.rejoinError).toBe("copy.example shows another certificate than the one it registered (fingerprint 0123456789abcdef...), so this machine did not rejoin it. Copy copy.example's join code and paste it into Rejoin as a copy.");
  });
  it('J3: the composed login refused: J-LOGIN', async () => {
    h.peer = () => ({ kind: 'login-refused', reason: 'password authentication failed' }) as any;
    await switchTick(now);
    expect(stored('a').fleetDb.handover.rejoinError).toBe("copy.example refused this machine's own login (password authentication failed). Copy copy.example's join code and paste it into Rejoin as a copy.");
  });
  it.each([
    ['J4 unreachable', () => ({ kind: 'unreachable', reason: 'connection timed out' }), 'connection timed out'],
    ['J5 in recovery', () => ({ kind: 'in-recovery', systemId: '7001', timeline: 1, gen: null }), 'copy.example still follows another database'],
  ])('%s: nothing; the wait line names the last check', async (_n, p, reason) => {
    h.peer = p as any;
    await switchTick(now);
    expect(h.reseedCalls).toEqual([]);
    expect(switchView(stored('a')).lines[0]).toBe(`Handed over to copy.example on 2026-10-30 09:00 UTC. This machine rejoins as its copy once copy.example is the main; last check: ${reason}.`);
  });
  it('J6: the re-seed refuses: rejoinError, tried again after 30 minutes', async () => {
    h.peer = writable(4);
    h.reseed = { success: false, error: 'the volume is busy' };
    await switchTick(now);
    expect(stored('a').fleetDb.handover.rejoinError).toBe('Rejoining copy.example as a copy did not start: the volume is busy. The manager tries again in 30 minutes, or press Rejoin as a copy.');
    await switchTick(now + 6 * 60_000);
    expect(h.reseedCalls).toHaveLength(1);
    await switchTick(now + 31 * 60_000);
    expect(h.reseedCalls).toHaveLength(2);
  });
  it('NM84: a question stands: the text names it and the action that asks it; every retry goes without a yes, and the line is logged once', async () => {
    h.peer = writable(4);
    h.reseed = { success: false, needsConfirm: true, confirmVolume: 'a-left', error: 'The replica volume a-left already exists' };
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((l) => { lines.push(String(l)); });
    const warn = vi.spyOn(console, 'warn').mockImplementation((l) => { lines.push(String(l)); });
    const text = 'Rejoining copy.example as a copy did not start, because it needs your confirmation first: The replica volume a-left already exists. Press Rejoin as a copy, which asks for it. The manager never confirms it by itself: it looks again in 30 minutes, and starts only when there is nothing left to confirm.';
    for (const m of [0, 31, 62]) await switchTick(now + m * 60_000);
    const asked = lines.filter(l => l.includes('copy.example'));
    expect(asked).toEqual([`[Switch] A: ${text}`]);
    expect(stored('a').fleetDb.handover.rejoinError).toBe(text);
    expect(switchView(stored('a')).lines).toContain(text);
    expect(h.reseedCalls.map(c => ({ opts: c.opts, confirm: c.confirm }))).toEqual([0, 1, 2].map(() => ({ opts: {}, confirm: undefined })));
    h.reseed = { success: false, error: 'the volume is busy' };
    await switchTick(now + 93 * 60_000);
    log.mockRestore();
    warn.mockRestore();
    expect(lines.filter(l => l.includes('copy.example'))).toEqual([`[Switch] A: ${text}`, '[Switch] A: Rejoining copy.example as a copy did not start: the volume is busy. The manager tries again in 30 minutes, or press Rejoin as a copy.']);
  });
  it('NM85: a re-seed that needs a confirmation: the screen says what it asks and that Rejoin as a copy asks it', async () => {
    h.peer = writable(4);
    h.reseed = { success: false, needsConfirm: true, error: 'The replica volume v already exists' };
    await switchTick(now);
    expect(switchView(stored('a')).lines[1]).toBe('Rejoining copy.example as a copy did not start, because it needs your confirmation first: The replica volume v already exists. Press Rejoin as a copy, which asks for it. The manager never confirms it by itself: it looks again in 30 minutes, and starts only when there is nothing left to confirm.');
  });
  describe('NM85: the record that changed while the manager read the target', () => {
    const OLD = 'Rejoining copy.example as a copy did not start: the volume is busy. The manager tries again in 30 minutes, or press Rejoin as a copy.';
    const refused = () => ({ kind: 'login-refused', reason: 'password authentication failed' }) as any;
    const during = (change: () => void, answer: () => any) => { h.peer = () => { change(); return answer(); }; };
    const seedRuns = () => {
      containerManager.updateInstanceFleetDbSwitch('a', { handover: MARK as any });
      containerManager.updateInstanceFleetDbReplicaSeed('a', { purpose: 'reseed-stale-primary', phase: 'preparing', startedAt: 1, updatedAt: 1, primaryHost: 'copy.example', primaryPort: 5434, slot: 's' });
    };
    beforeEach(() => handedOver({ ...MARK, rejoinError: OLD }));

    it.each([
      ['the target is not the main yet', writable(3)],
      ['the target refuses the login', refused],
      ['the target is the main', writable(4)],
    ])("the operator's yes started the rebuild, and %s: the reason stays gone", async (_n, answer) => {
      during(seedRuns, answer);
      await switchTick(now);
      expect(stored('a').fleetDb.handover).toEqual(MARK);
      expect(h.reseedCalls).toEqual([]);
    });
    it('another certificate read while the rebuild started: the reason stays gone', async () => {
      h.cert = { ok: false, kind: 'fingerprint', reason: 'fingerprint 0123456789abcdef...', text: 'x' };
      const pending = switchTick(now);
      seedRuns();
      await pending;
      expect(stored('a').fleetDb.handover).toEqual(MARK);
    });
    it.each([['not the main yet', writable(3)], ['the main', writable(4)]])('the hand-over was cancelled, the target %s: not written back, no rebuild', async (_n, answer) => {
      during(() => containerManager.updateInstanceFleetDbSwitch('a', { handover: null }), answer);
      await switchTick(now);
      expect(stored('a').fleetDb.handover).toBeUndefined();
      expect(h.reseedCalls).toEqual([]);
    });
    it('another hand-over took its place: untouched, no rebuild', async () => {
      const other = { ...MARK, at: '2026-10-30T09:30:00.000Z', generation: 6 };
      during(() => containerManager.updateInstanceFleetDbSwitch('a', { handover: other as any }), writable(4));
      await switchTick(now);
      expect(stored('a').fleetDb.handover).toEqual(other);
      expect(h.reseedCalls).toEqual([]);
    });
    it('an operation began on the bot: nothing is saved or rebuilt', async () => {
      let end = () => {};
      let op: Promise<unknown> | undefined;
      during(() => { op = containerManager.withExternalBotOp('a', 'cancel', () => new Promise<void>(r => { end = r; })); }, writable(3));
      await switchTick(now);
      end();
      await op;
      expect(stored('a').fleetDb.handover).toEqual({ ...MARK, rejoinError: OLD });
    });
    it('a field saved meanwhile stays beside the last check', async () => {
      during(() => containerManager.updateInstanceFleetDbSwitch('a', { handover: { ...MARK, runAgainGeneration: 7 } as any }), writable(3));
      await switchTick(now);
      expect(stored('a').fleetDb.handover).toEqual({ ...MARK, runAgainGeneration: 7, lastCheck: 'copy.example has generation 3' });
    });
  });
  describe('NM163: what the switch check does not start, and what it says', () => {
    const migrateRecord = { to: 'file', phase: 'waiting', jobIds: [] };
    const edit = (fn: (all: any) => void) => {
      const all = JSON.parse(fs.readFileSync(registryFile(), 'utf-8'));
      fn(all.instances);
      fs.writeFileSync(registryFile(), JSON.stringify(all, null, 2));
    };
    const warned = async (run: () => Promise<void>) => {
      const out: string[] = [];
      const warn = vi.spyOn(console, 'warn').mockImplementation((l) => { out.push(String(l)); });
      await run();
      warn.mockRestore();
      return out;
    };
    const began: Array<[string, () => void]> = [
      ['a removal of this database', () => edit(a => { a.a.fleetDb.retiringAt = '2026-10-30T09:50:00.000Z'; })],
      ['a migration of this bot', () => edit(a => { a.a.migrate = migrateRecord; })],
      ["another bot's migration of its database", () => edit(a => { a.b = { ...a.a, id: 'b', displayName: 'B', fleetDb: undefined, migrate: { ...migrateRecord, sharers: ['a'] } }; })],
      ['a Cancel of a rebuild', () => edit(a => { a.a.fleetDb.handover.rejoinCancelledAt = '2026-10-30T09:50:00.000Z'; })],
    ];
    it.each(began)('%s that began while the target was read: nothing is started or saved', async (_n, begin) => {
      h.peer = () => { begin(); return writable(4)(); };
      await switchTick(now);
      expect(h.reseedCalls).toEqual([]);
      expect(h.events).not.toContain('reseed');
      const { rejoinCancelledAt: _c, ...mark } = stored('a').fleetDb.handover;
      expect(mark).toEqual(MARK);
    });
    it.each(began)('%s that began while the re-seed read the main: the rebuild does not start', async (_n, begin) => {
      h.peer = writable(4);
      h.onReseed = begin;
      const out = await warned(() => switchTick(now));
      expect(h.reseedCalls).toEqual([]);
      expect(out.filter(l => l.includes('did not start: '))).toHaveLength(1);
    });
    it('a removal under way: the screen says so in place of the reason and the promise of a try, and nothing is tried', async () => {
      edit(a => { a.a.fleetDb.retiringAt = '2026-10-30T09:50:00.000Z'; a.a.fleetDb.handover.rejoinError = 'Rejoining copy.example as a copy did not start: x. The manager tries again in 30 minutes, or press Rejoin as a copy.'; });
      h.peer = writable(4);
      await switchTick(now);
      expect(h.events).toEqual([]);
      const view = switchView(stored('a'));
      const text = 'Handed over to copy.example on 2026-10-30 09:00 UTC. A removal of this database began on 2026-10-30 09:50 UTC and has not finished; until it ends, the manager starts no rebuild of this machine as a copy by itself.';
      expect(view.lines).toEqual([text]);
      expect(view.badges).toEqual([{ text: 'Handed over', title: text, danger: false }]);
      expect(switchBadges({ fleetDb: stored('a').fleetDb } as any)[0].title).toBe(text);
    });
    it('a cancelled rebuild: the target is not even read, and the screen says who starts the next one', async () => {
      handedOver({ ...MARK, rejoinCancelledAt: '2026-10-30T09:50:00.000Z' });
      h.peer = writable(4);
      for (const m of [0, 6, 31, 24 * 60]) await switchTick(now + m * 60_000);
      expect(h.events).toEqual([]);
      const text = 'Handed over to copy.example on 2026-10-30 09:00 UTC. The rebuild of this machine as its copy was cancelled on 2026-10-30 09:50 UTC, so the manager starts none by itself. Press Rejoin as a copy to start it.';
      expect(switchView(stored('a')).lines).toEqual([text]);
      expect(switchBadges({ fleetDb: stored('a').fleetDb } as any)[0].title).toBe(text);
      expect(await rejoinComposed('a')).toMatchObject({ success: true });
      expect(h.reseedCalls).toHaveLength(1);
    });
    const PASTE = "Copy copy.example's join code and paste it into Rejoin as a copy.";
    it.each([
      ['a certificate that changed', () => { h.cert = { ok: false, kind: 'fingerprint', reason: 'fp differs', text: 'x' }; }, `copy.example shows another certificate than the one it registered (fp differs), so this machine did not rejoin it. ${PASTE}`],
      ['a refused login', () => { h.peer = () => ({ kind: 'login-refused', reason: 'no such role' }) as any; }, `copy.example refused this machine's own login (no such role). ${PASTE}`],
      ['a join code that cannot be composed', () => edit(a => { delete a.a.fleetLogin; }), `The manager can't rebuild this machine as a copy of copy.example by itself: the join code could not be composed (this machine's own login to the other databases is not stored). ${PASTE}`],
      ['a join code that only the rebuild cannot compose, since the kept code of the old main reads', () => {
        h.peer = writable(4);
        edit(a => { delete a.a.fleetLogin; a.a.fleetDb.formerMain = { code: fakeJoinCode({ host: 'copy.example', port: 5434, machine: 'copy.example', fp: COPY_FP }), slot: 's', machine: 'copy.example', host: 'copy.example', port: 5434, generation: 3, at: 'x' }; });
      }, `The manager can't rebuild this machine as a copy of copy.example by itself: the join code could not be composed (this machine's own login to the other databases is not stored). ${PASTE}`],
    ])('%s: the reason is saved, shown and logged once', async (_n, arrange, text) => {
      arrange();
      const out = await warned(async () => { for (const m of [0, 6, 12]) await switchTick(now + m * 60_000); });
      expect(h.reseedCalls).toEqual([]);
      expect(stored('a').fleetDb.handover.rejoinError).toBe(text);
      expect(switchView(stored('a')).lines).toContain(text);
      expect(out.filter(l => l.includes('copy.example'))).toEqual([`[Switch] A: ${text}`]);
    });
  });
  it('J8: the operator Rejoin of a replaced main composes the code from replacedBy', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), replacedBy: { machine: 'copy.example', host: 'copy.example', port: 5434, generation: 5, own: 4, since: null, at: 'x', cert: COPY_PEM } } }) });
    expect(await rejoinComposed('a')).toMatchObject({ success: true });
    const code = decodeJoinCode(h.reseedCalls[0].code);
    expect(code.ok && code.code.host).toBe('copy.example');
  });
  it('J10: a target with no address never starts; the J-ALONE line', async () => {
    const { host: _h, port: _p, cert: _c, ...alone } = MARK;
    handedOver(alone);
    await switchTick(now);
    expect(h.reseedCalls).toEqual([]);
    expect(switchView(stored('a')).lines[0]).toBe("Handed over to copy.example, which has no address for other machines, so this machine does not rejoin it as a copy by itself. Its database stays stopped. To move the main back, press Receive a main here, then Push the main in copy.example's manager. Cancel the hand-over only if copy.example never took over. If copy.example is lost for good, press Run the main here again.");
  });
});

describe('J13, J14: Rejoin composed from a tie, and from the old main kept (round 1)', () => {
  it('J13: mainConflict and no replacedBy: the code is composed from the conflict', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), mainConflict: { machine: 'b.example', host: 'b.example', port: 5440, generation: 3, at: 'x', cert: COPY_PEM } } }) });
    expect(await rejoinComposed('a')).toMatchObject({ success: true });
    const code = decodeJoinCode(h.reseedCalls[0].code);
    expect(code.ok && { host: code.code.host, port: code.code.port, machine: code.code.machine }).toEqual({ host: 'b.example', port: 5440, machine: 'b.example' });
  });
  it("J14: the target's host and port are formerMain's: the code is formerMain.code itself, on a main without replication", async () => {
    const former = fakeJoinCode({ host: 'old.example', port: 5500, machine: 'old.example', fp: COPY_FP });
    writeRegistry({ a: mainFixture({ fleetDb: {
      containerName: 'a-pg', user: 'app', db: 'app', volume: 'a-pgdata',
      formerMain: { code: former, slot: 'slot_c', machine: 'old.example', host: 'old.example', port: 5500, generation: 3, at: 'x' },
      replacedBy: { machine: 'old.example', host: 'old.example', port: 5500, generation: 5, own: 4, since: null, at: 'x', cert: COPY_PEM },
    } }) });
    expect(await rejoinComposed('a')).toMatchObject({ success: true });
    expect(h.reseedCalls[0].code).toBe(former);
  });
  it.each([
    ['a recorded certificate of another fingerprint', fakeJoinCode({ host: 'old.example', port: 5500, machine: 'old.example' })],
    ['a code that does not decode', ''],
  ])("J15 (D56): the target at formerMain's host and port with %s: composed from the recorded certificate", async (_n, former) => {
    writeRegistry({ a: mainFixture({ fleetDb: {
      ...(mainFixture().fleetDb as object),
      formerMain: { code: former, slot: 'slot_c', machine: 'old.example', host: 'old.example', port: 5500, generation: 3, at: 'x' },
      replacedBy: { machine: 'old.example', host: 'old.example', port: 5500, generation: 5, own: 4, since: null, at: 'x', cert: COPY_PEM },
    } }) });
    expect(await rejoinComposed('a')).toMatchObject({ success: true });
    const code = decodeJoinCode(h.reseedCalls[0].code);
    expect(code.ok && { host: code.code.host, port: code.code.port, fp: code.code.fp, repl: code.code.repl.user }).toEqual({ host: 'old.example', port: 5500, fp: COPY_FP, repl: 'smdb_copy_a' });
    expect(h.reseedCalls[0].code).not.toBe(former);
  });
  it("J16 (D64): the target is writable at the mark's generation, and its cluster holds a receive mark: no rejoin, J-RECEIVING", async () => {
    handedOver();
    h.peer = writable(4, '7001', true);
    await switchTick(now);
    expect(h.reseedCalls).toEqual([]);
    expect(stored('a').fleetDb.handover.lastCheck).toBe('copy.example is receiving a push from another machine, or holds one that did not finish');
    expect(switchView(stored('a')).lines[0]).toContain('last check: copy.example is receiving a push from another machine, or holds one that did not finish.');
  });
  it('J17 (D64): the mark read failed: no rejoin, J-MARKUNREAD', async () => {
    handedOver();
    h.peer = writable(4, '7001', null);
    await switchTick(now);
    expect(h.reseedCalls).toEqual([]);
    expect(stored('a').fleetDb.handover.lastCheck).toBe("the manager can't confirm whether copy.example is receiving a push (its receive mark did not read)");
  });
  it("J18 (D64): no mark, and the target's row names another machine than the hand-over's: the rejoin starts", async () => {
    handedOver();
    h.peer = writable(4, '7001', false, 'win.local');
    await switchTick(now);
    expect(h.reseedCalls).toHaveLength(1);
  });
});
