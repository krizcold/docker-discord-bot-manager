// NM48: a take-over looks for the main at the other addresses of the list, and the record of the old main names the
// machine that was the main when it was last known. The real admission, search, registry and join code run here;
// docker, psql and the certificate sockets are faked.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm48-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return {
    dir,
    /** Per host:port: the lines a client run answers with, or psql's stderr. */
    peers: {} as Record<string, string[] | { fail: string; lines?: string[] }>,
    /** Every client run, as `<probe suffix or statement> user@host:port`. */
    runs: [] as string[],
    texts: [] as string[],
    copy: 'true|streaming|7001|1|0/5000000',
    /** What the copy answers from its second read on; null: it does not answer. Unset: the same as the first. */
    copyLater: undefined as string | null | undefined,
    copyReads: 0,
    noImage: false,
  };
});

vi.mock('child_process', async (o) => {
  const real = await o<typeof import('child_process')>();
  const base = (await import('./switch-harness')).childProcessMock(real) as any;
  const { EventEmitter } = await import('events');
  const { PassThrough } = await import('stream');
  const client = (code: number, out: string, err: string) => {
    const c: any = new EventEmitter();
    c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => true;
    setTimeout(() => { c.stdout.end(out); c.stderr.end(err); setTimeout(() => c.emit('close', code), 1); }, 1);
    return c;
  };
  const spawn = (cmd: string, args: string[], opts?: any) => {
    if (cmd !== 'docker' || args[0] !== 'run') return base.spawn(cmd, args, opts);
    const text = args.join(' ');
    const m = /postgresql:\/\/([^@]+)@([^/]+)\//.exec(text);
    const what = /-fleet-([a-z-]+)-probe/.exec(text)?.[1] ?? (text.includes('set_copy_address(') ? 'register' : 'other');
    tmp.runs.push(`${what} ${m?.[2]}`);
    tmp.texts.push(text);
    if (what === 'register') return client(0, '\n', '');
    const p = tmp.peers[m?.[2] ?? ''] ?? { fail: 'psql: error: connection refused' };
    return Array.isArray(p) ? client(0, `${p.join('\n')}\n`, '') : client(2, p.lines ? `${p.lines.join('\n')}\n` : '', p.fail);
  };
  const execFile = (cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (e: Error | null, out: string, err: string) => void;
    const text = args.join(' ');
    if (text.includes('pg_stat_wal_receiver')) {
      const now = tmp.copyReads++ > 0 && tmp.copyLater !== undefined ? tmp.copyLater : tmp.copy;
      setTimeout(() => (now === null ? cb(new Error('psql failed'), '', 'psql: error: connection refused') : cb(null, `${now}\n`, '')), 0);
      return { on: () => undefined };
    }
    if (text.includes('server.crt')) { setTimeout(() => { void import('./join-fake').then(j => cb(null, j.COPY_PEM, '')); }, 0); return { on: () => undefined }; }
    if (tmp.noImage && (args[0] === 'image' || args[0] === 'pull')) { setTimeout(() => cb(new Error('x'), '', 'no route to the registry'), 0); return { on: () => undefined }; }
    return base.execFile(cmd, args, optsOrCb, maybeCb);
  };
  return { ...base, spawn, execFile, default: { ...base.default, spawn, execFile } };
});
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./switch-harness')).dbLoginMock(await o()));
vi.mock('../../src/instance/maintenance', async (o) => (await import('./switch-harness')).maintenanceMock(await o()));
vi.mock('../../src/docker/containerManager', async (o) => (await import('./switch-harness')).containerManagerMock(await o()));
vi.mock('../../src/instance/fleetBackup', async (o) => (await import('./switch-harness')).fleetBackupMock(await o()));
vi.mock('../../src/instance/fleetReplica', async (o) => (await import('./switch-harness')).fleetReplicaMock(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./switch-harness')).appHookMock(await o()));
vi.mock('../../src/instance/backupCheck', async (o) => (await import('./switch-harness')).backupCheckMock(await o()));
vi.mock('../../src/env/manager', async (o) => (await import('./switch-harness')).envMock(await o()));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./switch-harness')).capsMock(await o()));

import * as fs from 'fs';
import * as containerManager from '../../src/docker/containerManager';
import { decodeJoinCode } from '../../src/config/joinCode';
import { certSource } from '../../src/instance/fleetJoin';
import { resetSwitchState, peerCode, placeMain, SWITCH_TIMING, switchTick, switchView, takeOverMain, takeoverMode } from '../../src/instance/fleetSwitch';
import { copyLogin } from '../../src/instance/switchSql';
import type { ServerPair } from '../../src/instance/serverCert';
import { fpOf, selfSigned } from './cert-fake';
import { copyFixture, fake, freshDb, h, resetHarness, stored, writeRegistry } from './switch-harness';
import { fakeJoinRecord } from './join-fake';

const NOTHING = '; nothing was changed';
const M = 'main.invalid:15432', C = 'c.invalid:15435', E = 'e.invalid:15436', OWN = 'copy.example:5434';
const MAIN = selfSigned('main.invalid'), CP = selfSigned('c.invalid'), EP = selfSigned('e.invalid'), OP = selfSigned('copy.example');
const row = (at: string, pair: ServerPair, machine: string, slot: string | null) => ({ host: at.split(':')[0], port: Number(at.split(':')[1]), slot, cert: pair.cert.trim(), machine });
const mRow = row(M, MAIN, 'contabo', null), cRow = row(C, CP, 'yundera', 'fleet_standby_c'), eRow = row(E, EP, 'dee', 'fleet_standby_e'), ownRow = row(OWN, OP, 'copy.example', 'slot_c');
const cMain = { ...cRow, slot: null };
const LIST = [mRow, cRow, eRow, ownRow];
/** A client's lines: the identity, the recovery flag, the receive mark, the bot's database with its finished pushes, the generation. */
const lines = (gen: number, by: string, mark = '0', facts = '16384|', sys = '7001', rec = 'false') => [`${sys}|2|0/5000000|`, rec, mark, facts, gen ? `${gen}|${by}|2026-12-01T20:30:00Z` : '0||'];
const writable = (gen: number, by = 'yundera', sys = '7001') => lines(gen, by, '0', '16384|', sys);
/** The receiver of a push that runs or broke off: another database than the marked one, the pushing machine's generation and its rows. */
const inPush = (gen: number, by = 'contabo') => lines(gen, by, 'a1|a1|16384', '16999|b2');
const waiting = (gen: number, by = 'yundera') => lines(gen, by, 'a1|a1|16384', '16384|b2');
const pushDone = (gen: number, by = 'yundera') => lines(gen, by, 'a1|a1|16384', '16999|b2,a1');
const unreadMark = (gen: number, by = 'yundera') => lines(gen, by, 'unread');
const recovery = (gen: number, by = 'yundera') => lines(gen, by, '0', '16384|', '7001', 'true');
const fenced = { fail: 'FATAL:  pg_hba.conf rejects connection for host "1.2.3.4"', lines: ['7001|2|0/5000000|'] };
const certs: Record<string, ServerPair | null> = {};
const write = (join: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => writeRegistry({ c: copyFixture({
  fleetJoin: fakeJoinRecord({ addresses: LIST, ...join }, { fp: fpOf(MAIN.cert), machine: 'contabo' }), fleetLogin: { password: 'ownpass' }, ...over,
}) });
const promoted = () => {
  fake.dbs['c-pg'].recovery = false;
  tmp.copy = 'false||7001|2|0/5000000';
};
const gone = (at: string) => { delete certs[at]; delete tmp.peers[at]; };
/** A press; with confirm, a question bound to its reads is confirmed once more with them, as the terminal does. */
const press = async (confirm = false) => {
  const r = await takeOverMain('c', { confirm });
  return confirm && r.needsConfirm && r.confirmRead ? takeOverMain('c', { confirm, confirmRead: r.confirmRead }) : r;
};
const former = () => stored('c').fleetDb?.formerMain;
const formerCode = () => { const d = decodeJoinCode(containerManager.getBot('c')!.fleetDb!.formerMain!.code); return d.ok ? d.code : null; };
const untouched = () => {
  expect(h.events.filter(e => ['promote', 'raise', 'adopt', 'hba-block'].includes(e))).toEqual([]);
  expect(stored('c').fleetDbReplica.takeover).toBeUndefined();
};
const probed = () => tmp.runs.filter(r => r.startsWith('takeover'));

beforeEach(() => {
  resetHarness();
  resetSwitchState();
  Object.assign(tmp, { peers: {}, runs: [], texts: [], copy: 'true||7001|1|0/5000000', copyLater: undefined, copyReads: 0, noImage: false });
  for (const k of Object.keys(certs)) delete certs[k];
  Object.assign(certs, { [M]: MAIN, [C]: CP, [E]: EP, [OWN]: OP });
  certSource.fetch = async (host: string, port: number) => {
    tmp.runs.push(`cert ${host}:${port}`);
    const p = certs[`${host}:${port}`];
    return p ? { ok: true, pem: p.cert, fp: fpOf(p.cert) } : { ok: false, reason: 'connect ECONNREFUSED' };
  };
  fake.dbs['c-pg'] = freshDb({ recovery: true, generation: { generation: 1, machine: 'contabo', since: '2026-10-28T10:00:00Z' } });
  tmp.peers = { [C]: writable(2), [E]: recovery(1, 'contabo') };
  gone(M);
  SWITCH_TIMING.replayWaitMs = 50;
  SWITCH_TIMING.pollMs = 5;
  write();
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

describe('the search of a take-over', () => {
  const AT_C = `The main is at yundera (${C}) now: it answers as the main (generation 2), so this copy was not promoted. The join code here still names ${M}. To move the main here, Join with that main's join code, press Re-seed, then hand over from that main's manager (that loses nothing)${NOTHING}`;

  it("the code's host is down and the main answers elsewhere: refused, also with the confirm, and nothing is written", async () => {
    const before = stored('c');
    expect(await press()).toEqual({ success: false, status: 409, text: AT_C });
    expect((await press(true)).text).toBe(AT_C);
    untouched();
    expect(stored('c')).toEqual(before);
    expect(tmp.texts.join('\n')).not.toMatch(/add_copy_login|set_copy_address|INSERT|UPDATE|DELETE/);
    expect(tmp.texts.every(t => t.includes(`postgresql://${copyLogin('c')}@`))).toBe(true);
  });

  it("the code's host follows another database and the main answers elsewhere: the main is named", async () => {
    certs[M] = MAIN;
    tmp.peers[M] = recovery(2);
    expect((await press()).text).toBe(AT_C);
    untouched();
  });

  it('a hand-over row for this copy does not hide a main that answers elsewhere', async () => {
    fake.dbs['c-pg'].handover = { slot: 'slot_c', machine: 'copy.example', generation: 2 };
    expect((await press()).text).toBe(AT_C);
    untouched();
  });

  it('an unfinished take-over is withdrawn when the main answers elsewhere', async () => {
    write({}, { fleetDbReplica: { ...copyFixture().fleetDbReplica as object, takeover: { startedAt: 'x', planned: false, generation: 2 } } });
    expect((await press()).text).toBe(`${AT_C} The unfinished take-over recorded here was withdrawn: this copy was never promoted.`);
    expect(stored('c').fleetDbReplica.takeover).toBeUndefined();
  });

  it("the main at the code's host: as before", async () => {
    certs[M] = MAIN;
    tmp.peers[M] = writable(1, 'contabo');
    tmp.peers[C] = recovery(1, 'contabo');
    expect((await press()).text).toBe(`The main at ${M} still answers as the main, so this copy was not promoted. Hand it over from its own manager (that loses nothing), or stop the bot there with "Also stop its database" ticked (if it is stopped already, stop its database there)${NOTHING}`);
    untouched();
  });

  it("an old main at the code's host beside the main elsewhere: the main is the higher generation, and the old one is named", async () => {
    certs[M] = MAIN;
    tmp.peers[M] = writable(1, 'contabo');
    expect((await press()).text).toContain(`The main is at yundera (${C}) now: it answers as the main (generation 2), so this copy was not promoted. The join code here still names ${M}. contabo (${M}) accepts writes with generation 1, below the main's 2.`);
    untouched();
  });

  it('two databases accept writes with the same generation: refused, both named', async () => {
    tmp.peers[E] = writable(2, 'dee');
    expect((await press(true)).text).toBe(`2 databases accept writes with the same generation 2: yundera (${C}) and dee (${E}). The manager can't confirm which one is the main, so this copy was not promoted. Choose the one that stays the main in their managers; then Join here with its join code and press Re-seed${NOTHING}`);
    untouched();
  });

  it("the code's host and another one tie: refused, both named", async () => {
    certs[M] = MAIN;
    tmp.peers[M] = writable(2, 'contabo');
    expect((await press(true)).text).toContain(`2 databases accept writes with the same generation 2: contabo (${M}) and yundera (${C}).`);
    untouched();
  });

  it('a database elsewhere that only replicates: refused as fenced, named', async () => {
    tmp.peers[C] = fenced;
    expect((await press(true)).text).toBe(`The database at yundera (${C}) answers, but refuses every session except replication (FATAL:  pg_hba.conf rejects connection for host "1.2.3.4"): a lane on its machine, such as a restore, holds a write fence on it, and it may be the main, so this copy was not promoted. Let that lane finish there, then press Take over again${NOTHING}`);
    untouched();
  });

  it("the main at the code's own address with the certificate the list gives it", async () => {
    const renewed = selfSigned('main.invalid');
    certs[M] = renewed;
    tmp.peers = { [M]: writable(1, 'contabo'), [C]: recovery(1), [E]: recovery(1) };
    write({ addresses: [{ ...mRow, cert: renewed.cert.trim() }, cRow, eRow, ownRow] });
    expect((await press()).text).toContain(`The main is at contabo (${M}) now: it answers as the main (generation 1), so this copy was not promoted. The join code here names another certificate for that address. To move`);
    untouched();
  });

  it('everything down: the confirm question of before, with the addresses that could not be read', async () => {
    gone(C);
    gone(E);
    const asked = await press();
    expect(asked).toMatchObject({ success: false, needsConfirm: true });
    expect(asked.text).toContain(`The main at ${M} did not answer (connect ECONNREFUSED). Taking over now makes this copy the main without the main's last changes`);
    expect(asked.text).toContain(` The manager could not read these other addresses of the list, so it can't confirm that none of them is the main: yundera (${C}) (connect ECONNREFUSED); dee (${E}) (connect ECONNREFUSED). Take over now?`);
    untouched();
    expect((await press(true)).text).toMatch(/^This machine is the main now \(generation 2, /);
  });

  it.each([
    ['another certificate', () => { certs[C] = selfSigned('c.invalid'); }, /yundera \(c\.invalid:15435\) \(it shows another certificate, fingerprint [0-9a-f]{16}\.\.\.\)/],
    ['another system id', () => { tmp.peers[C] = writable(9, 'x', '9999'); }, /yundera \(c\.invalid:15435\) \(another database answers there, system id 9999\)/],
    ['a refused login', () => { tmp.peers[C] = { fail: 'FATAL:  password authentication failed for user "x"' }; }, /yundera \(c\.invalid:15435\) \(FATAL: {2}password authentication failed/],
  ])('an address not read: %s', async (_n, set, text) => {
    set();
    const asked = await press();
    expect(asked.needsConfirm).toBe(true);
    expect(asked.text).toMatch(text);
  });

  it('the client image cannot be pulled: every other address is named as not read, and none is probed', async () => {
    tmp.noImage = true;
    const asked = await press();
    expect(asked.text).toContain(`yundera (${C}) (could not pull postgres:16-alpine: no route to the registry); dee (${E}) (could not pull`);
    expect(probed()).toEqual([]);
  });

  it("a writable database below this copy's own generation is not the main: the question names it", async () => {
    fake.dbs['c-pg'].generation = { generation: 3, machine: 'contabo', since: null };
    tmp.peers[E] = recovery(3, 'contabo');
    const asked = await press();
    expect(asked.needsConfirm).toBe(true);
    expect(asked.text).toContain(` yundera (${C}) accepts writes with generation 2, below the 3 this copy holds, so it was not taken for the main. Its bot may still run there: stop the bot there with "Also stop its database" ticked (if it is stopped already, stop its database there); no manager stops it after this take-over. Take over now?`);
    expect(asked.text).not.toContain('could not read');
    untouched();
  });

  it("this copy's own generation counts from the restore floor when a restore dropped the row", async () => {
    fake.dbs['c-pg'].generation = null;
    fake.dbs['c-pg'].restoreState = { pending: true, file: 'x.dump', at: '2026-10-28T09:00:00Z', generation: 3, machine: 'contabo', since: null };
    expect((await press()).text).toContain('accepts writes with generation 2, below the 3 this copy holds');
  });

  it('a writable database below the generation this machine read from the main before is not the main', async () => {
    write({ generation: 4 });
    const asked = await press();
    expect(asked.needsConfirm).toBe(true);
    expect(asked.text).toContain(` yundera (${C}) accepts writes with generation 2, below the 4 this manager read from the main before, so it was not taken for the main.`);
    expect(asked.text).toContain(" This manager read generation 4 from the main before, above this copy's 1: this copy lacks the changes made since a switch or a restore raised it.");
  });

  it("an old main at the code's own host is still refused, and not called the main", async () => {
    fake.dbs['c-pg'].generation = { generation: 3, machine: 'contabo', since: null };
    certs[M] = MAIN;
    tmp.peers = { [M]: writable(2, 'contabo'), [C]: recovery(3), [E]: recovery(3) };
    expect((await press(true)).text).toBe(`The database at contabo (${M}) accepts writes with generation 2, below the 3 this copy holds, so it is an old main, and this copy was not promoted: two databases would accept writes. Stop the bot there with "Also stop its database" ticked (if it is stopped already, stop its database there), then press Take over again${NOTHING}`);
    untouched();
  });

  it('a copy elsewhere at a higher generation: the question says what this copy lacks', async () => {
    gone(C);
    tmp.peers[E] = recovery(2);
    const asked = await press();
    expect(asked.text).toContain(` dee (${E}) follows another database and holds generation 2, written by yundera, above this copy's 1: this copy lacks the changes made since a switch or a restore raised it. Take over now?`);
  });

  it('a hand-over row that another switch overtook is no planned move', async () => {
    gone(C);
    tmp.peers[E] = recovery(2);
    fake.dbs['c-pg'].handover = { slot: 'slot_c', machine: 'copy.example', generation: 2 };
    const asked = await press();
    expect(asked).toMatchObject({ success: false, needsConfirm: true });
    write({ generation: 2 });
    tmp.peers[E] = recovery(1);
    expect((await press()).needsConfirm).toBe(true);
    // Each source alone, where the machine last known as the main carries no generation of its own.
    write({});
    tmp.peers[E] = recovery(2, 'elsewhere');
    expect((await press()).needsConfirm).toBe(true);
    write({ generation: 2, readFrom: { host: 'gone.invalid', port: 15499, machine: 'gone' } });
    tmp.peers[E] = recovery(1, 'contabo');
    expect((await press()).needsConfirm).toBe(true);
    const base = { inRecovery: true, handover: { slot: 's', generation: 4, machine: 'm' }, gen: 3, intent: null, oldMain: 'unreachable' as const, slot: 's', restore: null, confirm: false };
    expect(takeoverMode({ ...base, known: 3 })).toEqual({ mode: 'planned', target: 4 });
    expect(takeoverMode({ ...base, known: 4 })).toMatchObject({ mode: 'unplanned' });
  });

  it('a planned move goes on while every other address is a copy or down, and asks nothing', async () => {
    gone(C);
    fake.dbs['c-pg'].handover = { slot: 'slot_c', machine: 'copy.example', generation: 2 };
    expect((await press()).text).toMatch(/^This machine is the main now \(generation 2, .*the copy held every change/);
    expect(former()).toMatchObject({ host: 'main.invalid', port: 15432, machine: 'contabo' });
  });

  it('the list is empty: nothing else is read, and the question is the one of before', async () => {
    write({ addresses: [] });
    const asked = await press();
    expect(asked.text).toMatch(/so it cannot run as a second main\. Take over now\?$/);
    expect(tmp.runs).toEqual([`cert ${M}`]);
  });

  it("this machine's own address, by its slot or its host, is never read", async () => {
    promoted();
    tmp.peers[OWN] = writable(1, 'contabo');
    tmp.peers[C] = recovery(1, 'contabo');
    write({ addresses: [mRow, { ...ownRow, slot: null }, { ...ownRow, host: 'was.invalid' }, cRow] });
    const asked = await press();
    expect(asked.needsConfirm).toBe(true);
    expect(tmp.runs.filter(r => r.startsWith('cert'))).toEqual([`cert ${M}`, `cert ${C}`]);
    expect(probed()).toEqual([`takeover-list ${C}`]);
  });

  it('a copy promoted outside the manager: the main elsewhere refuses it, named', async () => {
    promoted();
    expect((await press(true)).text).toBe(`The main is at yundera (${C}) now: it answers as the main (generation 2), so this copy, which was promoted outside the manager, was not made the main. The join code here still names ${M}. Both databases accept writes now. To keep that main, remove this copy, Join with that main's join code and add the copy again, which deletes every change made to it since it was promoted; nothing was changed.`);
    untouched();
  });

  it('a take-over past its promotion probes nothing and goes on', async () => {
    promoted();
    write({}, { fleetDbReplica: { ...copyFixture().fleetDbReplica as object, takeover: { startedAt: 'x', planned: false, generation: 2 } } });
    expect((await press()).text).toMatch(/^This machine is the main now/);
    expect(tmp.runs.filter(r => r.startsWith('cert') || r.startsWith('takeover'))).toEqual([]);
  });

  it('placeMain: the floor is the higher of the two generations', () => {
    const seen = [{ code: {} as any, kind: 'writable' as const, pem: '', gen: { generation: 2, machine: 'x', since: null }, receiveMark: false, own: false }];
    expect(placeMain(seen, 2, 0).mains).toHaveLength(1);
    expect(placeMain(seen, 3, 0).mains).toEqual([]);
    expect(placeMain(seen, 0, 3)).toMatchObject({ mains: [], old: seen });
  });
});

describe('NM169: a database that a push began to fill and did not finish is not the main of a take-over', () => {
  const KEEPS = 'The machine that pushed keeps its own database until the push finishes: if that machine still runs, keep its database as the main instead of taking over here.';
  const HOLDS = (n: number) => `accepts writes with generation ${n}, but it is receiving a push, or holds one that did not finish`;
  const at2 = () => { fake.dbs['c-pg'].generation = { generation: 2, machine: 'contabo', since: null }; tmp.peers[E] = recovery(2, 'contabo'); };

  it('the main is lost after a push from it broke off: the question names the receiver, and the copy takes over', async () => {
    at2();
    tmp.peers[C] = inPush(2);
    const asked = await press();
    expect(asked).toMatchObject({ success: false, needsConfirm: true });
    expect(asked.text).toContain(` yundera (${C}) ${HOLDS(2)}, so it was not taken for the main. ${KEEPS} Take over now?`);
    expect(asked.text).not.toMatch(/The main is at|Re-seed|Its bot may still run/);
    untouched();
    expect((await press(true)).text).toMatch(/^This machine is the main now \(generation 3, /);
    expect(former()).toMatchObject({ machine: 'contabo', host: 'main.invalid' });
  });

  it('a confirm given for a main without the mark does not hold once the mark stands', async () => {
    fake.dbs['c-pg'].generation = { generation: 3, machine: 'contabo', since: null };
    tmp.peers[E] = recovery(3, 'contabo');
    const asked = await press();
    tmp.peers[C] = inPush(2);
    expect(await takeOverMain('c', { confirm: true, confirmRead: asked.confirmRead })).toMatchObject({ success: false, needsConfirm: true });
    untouched();
  });

  it("at the join code's own address it refuses until it is stopped there, and is not called the main", async () => {
    at2();
    certs[M] = MAIN;
    tmp.peers[M] = inPush(2);
    tmp.peers[C] = recovery(2);
    expect((await press(true)).text).toBe(`The database at contabo (${M}) ${HOLDS(2)}, so it was not taken for the main, and this copy was not promoted: two databases would accept writes. ${KEEPS} Otherwise press Stop receiving there if the Database screen shows it, then stop the bot there with "Also stop its database" ticked (if it is stopped already, stop its database there), then press Take over again${NOTHING}`);
    untouched();
    gone(M);
    expect((await press(true)).text).toMatch(/^This machine is the main now \(generation 3, /);
  });

  it('beside the main that pushed, also when this copy has not read that generation: the pushing machine is the main', async () => {
    tmp.peers[E] = inPush(2);
    const r = await press(true);
    expect(r.text).toContain(`The main is at yundera (${C}) now: it answers as the main (generation 2), so this copy was not promoted.`);
    expect(r.text).toContain(` dee (${E}) ${HOLDS(2)}.`);
    untouched();
  });

  it('its push finished: it is the main, also while its mark still stands', async () => {
    at2();
    tmp.peers[C] = pushDone(3);
    expect((await press(true)).text).toContain(`The main is at yundera (${C}) now: it answers as the main (generation 3)`);
    untouched();
  });

  it('above every generation known here a push that broke off is still no main, and the copy goes above it', async () => {
    tmp.peers[C] = inPush(5);
    const asked = await press();
    expect(asked).toMatchObject({ success: false, needsConfirm: true });
    expect(asked.text).toContain(` yundera (${C}) ${HOLDS(5)}, so it was not taken for the main.`);
    untouched();
    expect((await press(true)).text).toMatch(/^This machine is the main now \(generation 6, /);
  });

  it('a main that only waits in Receive is still the main, elsewhere and beside a push that broke off', async () => {
    at2();
    tmp.peers[C] = waiting(2);
    expect((await press(true)).text).toContain(`The main is at yundera (${C}) now: it answers as the main (generation 2), so this copy was not promoted.`);
    tmp.peers[E] = inPush(2);
    expect((await press(true)).text).toContain(`The main is at yundera (${C}) now: it answers as the main (generation 2), so this copy was not promoted.`);
    untouched();
  });

  it.each([['elsewhere', C, 'yundera', 2], ["at the join code's own address", M, 'contabo', 2], ['elsewhere, above the generation known here', C, 'yundera', 4]])('a mark that does not read, %s: refused, and neither called the main nor passed over', async (_n, host, machine, gen) => {
    at2();
    certs[M] = MAIN;
    tmp.peers[M] = recovery(2);
    tmp.peers[C] = recovery(2);
    tmp.peers[host] = unreadMark(gen);
    expect((await press(true)).text).toBe(`The database at ${machine} (${host}) accepts writes with generation ${gen}, but whether it holds a push that did not finish could not be read. The manager can't confirm whether it is the main, so this copy was not promoted. Press Take over again; if that read keeps failing, first press Stop receiving there if the Database screen shows it, then stop the bot there with "Also stop its database" ticked (if it is stopped already, stop its database there)${NOTHING}`);
    untouched();
  });
});

describe('review 1', () => {
  const AT_C = `The main is at yundera (${C}) now: it answers as the main (generation 2), so this copy was not promoted. The join code here still names ${M}.`;

  it('a copy added on the main after the last list read is found in the list this copy replicated', async () => {
    write({ addresses: [mRow, eRow, ownRow] });
    fake.dbs['c-pg'].replicated = [mRow, cRow, ownRow];
    expect((await press(true)).text).toContain(AT_C);
    untouched();
    expect(probed()).toEqual([`takeover-list ${E}`, `takeover-list ${C}`]);
  });

  it("the list's row wins over the replicated one at the same address", async () => {
    write({ addresses: [mRow, cRow, ownRow] });
    fake.dbs['c-pg'].replicated = [{ ...cRow, cert: selfSigned('c.invalid').cert.trim() }];
    expect((await press(true)).text).toContain(AT_C);
  });

  it('the replicated list unreadable: the list read before is searched, and the question says so', async () => {
    write({ addresses: [mRow, eRow, ownRow], addressesReadAt: Date.parse('2026-12-01T09:50:00Z') });
    fake.dbs['c-pg'].fail['replicated-read'] = 'ERROR:  permission denied for table addresses';
    const asked = await press();
    expect(asked.needsConfirm).toBe(true);
    expect(asked.text).toContain(' The list this copy replicated from its main could not be read (ERROR:  permission denied for table addresses), so only the list this manager read on 2026-12-01 09:50 UTC was searched.');
    expect(probed()).toEqual([`takeover-list ${E}`]);
  });

  it('the copy streams again after the search: refused, and an unfinished take-over is withdrawn', async () => {
    gone(C);
    tmp.copyLater = 'true|streaming|7001|1|0/5000000';
    write({}, { fleetDbReplica: { ...copyFixture().fleetDbReplica as object, takeover: { startedAt: 'x', planned: false, generation: 2 } } });
    expect((await press(true)).text).toBe(`This copy still shows a connection to main.invalid:15432, the database it follows, so it was not promoted: a take-over now could make two mains. If that database answers, hand over from its manager (that loses nothing); if its machine is gone, press Take over again in a minute${NOTHING} The unfinished take-over recorded here was withdrawn: this copy was never promoted.`);
    expect(tmp.copyReads).toBeGreaterThan(1);
    untouched();
  });

  it('the copy does not answer its read after the search: refused', async () => {
    gone(C);
    tmp.copyLater = null;
    expect((await press(true)).text).toBe(`The copy's database did not answer (the copy's database did not answer); start the instance and try again${NOTHING}`);
    untouched();
  });

  it('a hand-over row for a machine with no address here asks, and says so', async () => {
    gone(C);
    gone(E);
    fake.dbs['c-pg'].handover = { slot: 'fleet_standby_x', machine: 'ex', generation: 2 };
    const asked = await press();
    expect(asked.needsConfirm).toBe(true);
    expect(asked.text).toContain(" The main was being handed over to ex when this copy last received a change; that machine has no address here, so the manager can't read it; if it took over, taking over here makes two mains.");
    expect((await press(true)).text).toMatch(/^This machine is the main now \(generation 2, /);
    expect(former()).toMatchObject({ machine: 'contabo', host: 'main.invalid' });
  });

  it('a hand-over row for another machine that did not answer asks, naming it', async () => {
    gone(C);
    gone(E);
    fake.dbs['c-pg'].handover = { slot: 'fleet_standby_e', machine: 'dee', generation: 2 };
    const asked = await press();
    expect(asked.needsConfirm).toBe(true);
    expect(asked.text).toContain(` The main was being handed over to dee (${E}) when this copy last received a change, and that machine did not answer (connect ECONNREFUSED): if it took over, taking over here makes two mains.`);
    expect(asked.text).toContain(`The main at ${M} did not answer`);
    const r = await press(true);
    expect(r.text).toMatch(/^This machine is the main now \(generation 2, /);
    expect(r.text).toContain(` This manager checks dee (${E}) as the old main: the main was being handed over to it when this copy last received a change.`);
    expect(former()).toMatchObject({ machine: 'dee', host: 'e.invalid', port: 15436, generation: 2 });
    expect(formerCode()?.fp).toBe(fpOf(EP.cert));
  });

  it('a hand-over row for another machine that answers still refuses, and says how it answered', async () => {
    gone(C);
    fake.dbs['c-pg'].handover = { slot: 'fleet_standby_e', machine: 'dee', generation: 2 };
    expect((await press(true)).text).toBe(`The main was handed over to dee, not to this copy (it answers, as a copy); take over on dee's manager${NOTHING}`);
    untouched();
  });

  it('a hand-over row for another machine that answers refuses over an unchecked mark too, and adds why', async () => {
    gone(C);
    fake.dbs['c-pg'].handover = { slot: 'fleet_standby_e', machine: 'dee', generation: 2 };
    fake.dbs['c-pg'].receiveMark = { markId: 'a1', pushIds: ['a1'], dbOid: '11111' };
    const r = await takeOverMain('c', { confirm: true, confirmUnchecked: true });
    expect(r).toMatchObject({ success: false, status: 409 });
    expect(r.text.startsWith(`The main was handed over to dee, not to this copy (it answers, as a copy); take over on dee's manager${NOTHING}. When this copy last received a change`)).toBe(true);
    untouched();
  });

  it('a hand-over row for another machine that a known generation overtook asks', async () => {
    gone(C);
    fake.dbs['c-pg'].handover = { slot: 'fleet_standby_e', machine: 'dee', generation: 2 };
    write({ generation: 2 });
    const asked = await press();
    expect(asked.text).toContain(' This copy holds a hand-over to dee with generation 2, but generation 2 is known here, so that hand-over was overtaken.');
    expect((await press(true)).text).toMatch(/^This machine is the main now \(generation 3, /);
  });

  it('a confirm holds only for what its question read', async () => {
    gone(C);
    gone(E);
    const asked = await press();
    expect(asked.confirmRead).toBeTruthy();
    certs[E] = EP;
    tmp.peers[E] = recovery(1, 'contabo');
    const again = await takeOverMain('c', { confirm: true, confirmRead: asked.confirmRead });
    expect(again).toMatchObject({ success: false, needsConfirm: true });
    expect(again.confirmRead).not.toBe(asked.confirmRead);
    untouched();
    expect((await takeOverMain('c', { confirm: true, confirmRead: again.confirmRead })).success).toBe(true);
  });

  it('the terminal sends the reads of the question back with the confirm, and the route passes them on', () => {
    const src = (f: string) => fs.readFileSync(`${__dirname}/../../src/${f}`, 'utf-8');
    expect(src('cli/tui/database.ts')).toContain('...(r.confirmRead !== undefined ? { confirmRead: r.confirmRead } : {}) } };');
    expect(src('webui/routes/bots.ts')).toContain("...(typeof confirmRead === 'string' ? { confirmRead } : {}) }, admit));");
  });

  it('a confirm with no reads to bind takes over at once, as before', async () => {
    write({ addresses: [] });
    expect((await takeOverMain('c', { confirm: true })).success).toBe(true);
  });

  it('the main found elsewhere names the addresses that could not be read', async () => {
    gone(E);
    expect((await press(true)).text).toContain(`${AT_C} The manager could not read these other addresses of the list: dee (${E}) (connect ECONNREFUSED). To move the main here`);
  });

  it("a moved main at the code's own address: the reply says the code names another certificate", async () => {
    gone(C);
    gone(E);
    const renewed = selfSigned('main.invalid');
    write({ addresses: [{ ...mRow, cert: renewed.cert.trim() }, ownRow], readFrom: { host: 'main.invalid', port: 15432, machine: 'contabo' }, generation: 2 });
    const r = await press(true);
    expect(r.text).toContain(` The old main, as this machine last knew it, is at contabo (${M}); the join code named ${M} with another certificate.`);
    expect(formerCode()?.fp).toBe(fpOf(renewed.cert));
  });
});

describe('TK-MAINCOPY names where the main is, as far as it is known', () => {
  beforeEach(() => { certs[M] = MAIN; });

  it('the list was last read there', async () => {
    gone(C);
    tmp.peers[M] = recovery(2);
    tmp.peers[E] = recovery(2);
    write({ addresses: [mRow, cMain, eRow, ownRow], readFrom: { host: 'c.invalid', port: 15435, machine: 'yundera' }, generation: 2 });
    expect((await press()).text).toBe(`The database at ${M} now follows another database, so the main moved somewhere else (last known at yundera (${C}), which could not be read: connect ECONNREFUSED); Join with the current main's code. If that main is gone for good, take over in the manager of the database at ${M}, which holds generation 2, above this copy's 1${NOTHING}`);
    untouched();
  });

  it("its replicated row names a machine the list does not hold", async () => {
    write({ addresses: [mRow, ownRow] });
    tmp.peers[M] = recovery(2, 'elsewhere');
    expect((await press()).text).toContain('so the main moved somewhere else (its generation 2 was written by elsewhere); Join');
  });

  it('nothing is known: as before', async () => {
    write({ addresses: [] });
    tmp.peers[M] = recovery(1, 'contabo');
    expect((await press()).text).toBe(`The database at ${M} now follows another database, so the main moved somewhere else; Join with the current main's code${NOTHING}`);
  });
});

describe('the record of the old main', () => {
  const READ = { addresses: [mRow, cMain, eRow, ownRow], readFrom: { host: 'c.invalid', port: 15435, machine: 'yundera' }, generation: 2 };
  const tail = ` The old main, as this machine last knew it, is at yundera (${C}); the join code named ${M}.`;

  it('the machine the list was last read from: asked by name, recorded with its certificate and this machine\'s own login', async () => {
    gone(C);
    write(READ);
    const asked = await press();
    expect(asked.text).toContain(`The main at yundera (${C}) did not answer (connect ECONNREFUSED). Taking over now`);
    expect(asked.text).toContain(` This copy does not follow that main: to hand over from it, Join with its join code and Re-seed first. The manager could not read these other addresses of the list, so it can't confirm that none of them is the main: ${M}, which the join code names (connect ECONNREFUSED).`);
    const r = await press(true);
    expect(r.text).toContain(`are not here.${tail} This manager checks the old main every 5 minutes`);
    expect(former()).toMatchObject({ machine: 'yundera', host: 'c.invalid', port: 15435, generation: 2 });
    expect(former().code).toMatch(/^v2:/);
    expect(formerCode()).toMatchObject({ host: 'c.invalid', port: 15435, fp: fpOf(CP.cert), machine: 'yundera', db: 'smdb', repl: { user: copyLogin('c'), password: 'ownpass' } });
  });

  it('the later check asks that machine as this machine\'s own login, and adds this machine to its list when it runs again', async () => {
    gone(C);
    write(READ);
    expect((await press(true)).success).toBe(true);
    certs[C] = CP;
    tmp.peers[C] = writable(1);
    tmp.runs.length = 0;
    tmp.texts.length = 0;
    fake.dbs['c-pg'].generation = { generation: 3, machine: 'copy.example', since: null };
    await switchTick(Date.now());
    expect(tmp.runs.filter(r => r !== `cert ${C}`)).toEqual([`former ${C}`, `register ${C}`]);
    expect(tmp.texts[0]).toContain(`postgresql://${copyLogin('c')}@${C}/smdb`);
  });

  it('the target is above the generation read before, so the old main that comes back at it is lower and reached', async () => {
    gone(C);
    write(READ);
    const r = await press(true);
    expect(r.text).toMatch(/^This machine is the main now \(generation 3, /);
    expect(r.text).toContain(' if it runs again as a main below generation 3, this manager adds this machine to its copy list');
    certs[C] = CP;
    tmp.peers[C] = writable(2);
    tmp.runs.length = 0;
    await switchTick(Date.now());
    expect(containerManager.getBot('c')!.fleetDb!.replacedBy).toBeUndefined();
    expect(containerManager.getBot('c')!.fleetDb!.mainConflict).toBeUndefined();
    expect(tmp.runs).toContain(`register ${C}`);
  });

  it.each([
    ['unplanned', () => undefined],
    ['promoted outside the manager', () => promoted()],
  ])('%s: the target is above every generation known here', async (_n, set) => {
    gone(C);
    gone(E);
    set();
    write({ generation: 4 });
    expect((await press(true)).text).toMatch(/^This machine is the main now \(generation 5, /);
    expect(fake.dbs['c-pg'].generation?.generation).toBe(5);
    const base = { inRecovery: true, handover: null, gen: 3, intent: null, oldMain: 'unreachable' as const, slot: 's', restore: null, confirm: true };
    expect(takeoverMode({ ...base, known: 7 })).toMatchObject({ mode: 'unplanned', target: 8 });
    expect(takeoverMode({ ...base, inRecovery: false, known: 7 })).toMatchObject({ mode: 'promoted', target: 8 });
    expect(takeoverMode({ ...base, handover: { slot: 's', generation: 4, machine: 'm' } })).toEqual({ mode: 'planned', target: 4 });
  });

  it('an old main that comes back above every generation known here replaces this one, and Rejoin reaches it with the recorded code', async () => {
    gone(C);
    write(READ);
    await press(true);
    certs[C] = CP;
    tmp.peers[C] = writable(9);
    await switchTick(Date.now());
    const db = containerManager.getBot('c')!.fleetDb!;
    expect(db.replacedBy).toMatchObject({ machine: 'yundera', host: 'c.invalid', port: 15435, generation: 9 });
    const code = peerCode(containerManager.getBot('c')!, { host: 'c.invalid', port: 15435, cert: db.replacedBy!.cert!, machine: 'yundera' });
    expect(code).toMatchObject({ ok: true, text: db.formerMain!.code });
  });

  it('a certificate the old main shows no more is named with its machine', async () => {
    gone(C);
    write(READ);
    await press(true);
    certs[C] = selfSigned('c.invalid');
    await switchTick(Date.now());
    expect(switchView(containerManager.getBot('c')!).lines.join(' ')).toContain("The manager can't check the old main yundera any more: it shows another certificate");
  });

  it("the row of a database that answered names it, over this copy's own row", async () => {
    gone(C);
    tmp.peers[E] = recovery(2, 'yundera');
    expect((await press(true)).text).toContain(tail);
    expect(former()).toMatchObject({ machine: 'yundera', host: 'c.invalid', port: 15435, generation: 2 });
  });

  it('a machine known only from the list this copy replicated is named', async () => {
    gone(C);
    write({ addresses: [mRow, eRow, ownRow] });
    fake.dbs['c-pg'].replicated = [mRow, cMain, eRow, ownRow];
    tmp.peers[E] = recovery(2, 'yundera');
    expect((await press(true)).text).toContain(tail);
    expect(former()).toMatchObject({ machine: 'yundera', host: 'c.invalid', port: 15435, generation: 2 });
  });

  it('a stale replicated row of the same machine does not hide the address the list gives it', async () => {
    gone(C);
    write({ addresses: [mRow, cMain, eRow, ownRow] });
    fake.dbs['c-pg'].replicated = [{ ...cRow, host: 'old.invalid', port: 15400 }];
    tmp.peers[E] = recovery(2, 'yundera');
    await press(true);
    expect(former()).toMatchObject({ machine: 'yundera', host: 'c.invalid', port: 15435 });
  });

  it("this copy's own replicated row names it", async () => {
    gone(C);
    fake.dbs['c-pg'].generation = { generation: 3, machine: 'yundera', since: null };
    await press(true);
    expect(former()).toMatchObject({ machine: 'yundera', host: 'c.invalid', port: 15435, generation: 3 });
  });

  it("this copy's own row above the machine the list was read from: the code's own machine", async () => {
    gone(C);
    fake.dbs['c-pg'].generation = { generation: 3, machine: 'contabo', since: null };
    write(READ);
    await press(true);
    expect(former()).toMatchObject({ machine: 'contabo', host: 'main.invalid', port: 15432, generation: 3 });
    expect(formerCode()?.repl.user).toBe('replicator');
  });

  it.each([
    ['a machine the list does not hold', 'renamed', LIST],
    ['a machine the list holds twice', 'yundera', [...LIST, { ...cRow, host: 'c2.invalid' }]],
    ['this machine itself', 'copy.example', [mRow, { ...ownRow, slot: 'fleet_standby_old' }]],
  ])("a row that names %s leaves the code's own machine", async (_n, machine, addresses) => {
    gone(C);
    gone(E);
    fake.dbs['c-pg'].generation = { generation: 3, machine, since: null };
    write({ addresses });
    const r = await press(true);
    expect(former()).toMatchObject({ machine: 'contabo', host: 'main.invalid' });
    expect(r.text).not.toContain('as this machine last knew it');
  });

  it('a take-over finished after a stop keeps the machine it found', async () => {
    gone(C);
    tmp.peers[E] = recovery(2, 'yundera');
    fake.dbs['c-pg'].fail.raise = 'ERROR:  disk full';
    await press(true);
    expect(stored('c').fleetDbReplica.takeover.former).toEqual({ machine: 'yundera', host: 'c.invalid', port: 15435, cert: CP.cert.trim() });
    expect(JSON.stringify(stored('c').fleetDbReplica)).not.toContain('ownpass');
    delete fake.dbs['c-pg'].fail.raise;
    promoted();
    // The list read meanwhile no longer holds that machine; the take-over keeps it from its own record.
    containerManager.updateInstanceFleetJoin('c', { ...containerManager.getBot('c')!.fleetJoin!, addresses: [mRow] });
    expect((await press()).text).toContain(tail);
    expect(former()).toMatchObject({ machine: 'yundera', host: 'c.invalid', port: 15435 });
    expect(formerCode()?.fp).toBe(fpOf(CP.cert));
  });

  it("no moved main known: the code's own machine with the stored code, as before", async () => {
    gone(C);
    gone(E);
    const code = containerManager.getBot('c')!.fleetJoin!.code;
    const r = await press(true);
    expect(containerManager.getBot('c')!.fleetDb!.formerMain).toMatchObject({ code, machine: 'contabo', host: 'main.invalid', generation: 1 });
    expect(r.text).not.toContain('as this machine last knew it');
  });
});
