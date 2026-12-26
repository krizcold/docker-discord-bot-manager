import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm5-push-'));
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
import { encodeMoveCode } from '../../src/config/joinCode';
import { push } from '../../src/instance/fleetMove';
import { releaseFleetBackupBusy } from '../../src/instance/fleetBackupGuards';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetReplica from '../../src/instance/fleetReplica';
import { resetSwitchState, switchTick, switchView } from '../../src/instance/fleetSwitch';
import { orderPlan } from '../../src/instance/maintenance';
import { fake, fakeJoin, freshDb, h, mainFixture, registryFile, resetHarness, stored, writeRegistry } from './switch-harness';

const NOTHING = '; nothing was changed';
const FILE = 'pre-push-2026-10-28T12-00-00-000Z.dump';
const SUM = 'checksum|"public"."t"|0123456789abcdef0123456789abcdef';
const PUSH_ID = '0123456789abcdef01234567';
const CODE = encodeMoveCode({ ...fakeJoin({ host: 'win.example', port: 5440, machine: 'win.example', db: 'app', app: { user: 'app', password: 'apppw' } }), recv: { user: 'smdb_receive', password: 'recvpw', id: PUSH_ID }, recvMeta: { user: 'smdb_receive_meta', password: 'metapw' } } as any);
const OTHER = encodeMoveCode({ ...fakeJoin({ host: 'win.example', port: 5440, machine: 'win.example', app: { user: 'other', password: 'x' } }), recv: { user: 'smdb_receive', password: 'recvpw', id: PUSH_ID }, recvMeta: { user: 'smdb_receive_meta', password: 'metapw' } } as any);
const PUSH_MARK = { mode: 'push', machine: 'win.example', host: 'win.example', port: 5440, generation: 4, file: FILE, phase: 'pushing', at: '2026-10-28T12:00:00.000Z' };

type Step = 'probe' | 'push' | 'counts' | 'sums' | 'commit';
let answers: Partial<Record<Step, { code: number; stdout: string; stderr: string }>> = {};
const steps: Step[] = [];
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

beforeEach(() => {
  resetHarness();
  releaseFleetBackupBusy('a');
  fake.dbs['a-pg'] = freshDb();
  writeRegistry({ a: mainFixture() });
  steps.length = 0;
  answers = { probe: ok('false\n2|win.example|\n0\n'), push: ok(), counts: ok('count|"public"."t"|3\n'), sums: ok(`${SUM}\n`), commit: ok() };
  fake.run = (args) => {
    const name = args[args.indexOf('--name') + 1];
    const step = name.split('-fleet-move-')[1] as Step;
    steps.push(step);
    h.events.push(`client:${step}`);
    return answers[step] ?? ok();
  };
  const dir = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, FILE), 'PGDMP');
  fs.writeFileSync(path.join(dir, `${FILE}.json`), JSON.stringify({ file: FILE, takenAt: 1, family: 'main', kind: 'safety', inRecovery: false, dataAt: null, dbBytes: 1, counts: { '"public"."t"': 3 }, tables: 1, rows: 3 }));
});
afterAll(() => fs.rmSync(tmp.dir, { recursive: true, force: true }));

const destructive = () => steps.filter(s => s === 'push' || s === 'commit');

describe('O6 Push', () => {
  it('P1: dump, intent, drop and restore, counts, checksums, commit, done, stop, rejoin', async () => {
    const r = await push('a', CODE);
    expect(r.text).toBe(`The database was pushed to win.example and checked: 1 tables and 3 rows, with the same counts and checksums on both. win.example is the main now (generation 4); choose Running on its State screen, then press Start on its bot screen if the bot is still stopped. This machine now rebuilds itself as a copy of win.example; a dump of its database from before the push is kept with the backups (${FILE}). Once this machine serves as a copy, choose Running on the State screen to start the bot here.`);
    expect(h.events.filter(e => e.startsWith('dump:') || e.startsWith('client:') || e === 'stop-bot:push' || e === 'reseed')).toEqual(['client:probe', 'dump:pre-push-', 'client:create', 'client:meta', 'client:push', 'client:counts', 'client:sums', 'client:cap', 'client:commit', 'client:last', 'client:last-meta', 'stop-bot:push', 'reseed']);
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'done', generation: 4, file: FILE });
    expect(h.reseedCalls[0].opts).toEqual({ dumpDone: true, safetyDump: FILE });
    const commit = fake.calls.find(c => c.args[0] === 'run' && c.args.includes('a-fleet-move-commit'))!;
    expect(commit.input).toContain(`INSERT INTO smdb_manager.received (push_id, from_system_id, from_machine, generation) VALUES ('${PUSH_ID}', '7001', 'main.example', 4) ON CONFLICT (push_id) DO NOTHING`);
    const probe = fake.calls.find(c => c.args[0] === 'run' && c.args.includes('a-fleet-move-probe'))!;
    expect(probe.args[probe.args.length - 1]).toBe(`SELECT count(*) FROM smdb_manager.received WHERE push_id = '${PUSH_ID}'`);
  });
  it.each([
    ['not a move code', 'smdbjoin1.xyz', /^This is not a move code: /],
    ['own address', encodeMoveCode({ ...fakeJoin({ host: 'main.example', port: 5433 }), recv: { user: 'smdb_receive', password: 'p', id: PUSH_ID }, recvMeta: { user: 'smdb_receive_meta', password: 'metapw' } } as any), new RegExp(`^That move code is for this machine's own database${NOTHING}$`)],
    ['owner role differs', OTHER, new RegExp(`^The other machine's database role is other, not app, so the pushed tables would have no owner there${NOTHING}$`)],
  ])('P2: %s', async (_n, code, text) => {
    expect((await push('a', code as string)).text).toMatch(text);
    expect(destructive()).toEqual([]);
  });
  it('P2: an admission refusal (receiving here)', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), receive: { startedAt: 'x', expiresAt: 'y', safetyDump: 'z' } } }) });
    expect((await push('a', CODE)).text).toBe(`This database is waiting to receive a main from another machine; Stop receiving first${NOTHING}`);
  });
  it('P3: held no refuses with "push"', async () => {
    h.proof = { ok: true, state: 'maintenance', enforcement: 'database', botConfirmed: true, held: { state: 'no', guilds: 1, files: 0 } };
    expect((await push('a', CODE)).text).toBe('The bot reports changes it could not save (1 guild(s), 0 file(s)), so the push was refused and nothing was changed: a push now would leave them behind. Choose Maintenance again so the bot tries the save again; the bot\'s log names what it could not save.');
    expect(steps).toEqual([]);
  });
  it('P4: the certificate unreachable', async () => {
    h.cert = { ok: false, kind: 'unreachable', reason: 'x', text: 'win.example:5440 did not answer (x); nothing was changed' };
    expect((await push('a', CODE)).text).toBe('win.example:5440 did not answer (x); nothing was changed');
    expect(steps).toEqual([]);
  });
  it.each([
    ['P5 expired', 'psql: error: FATAL:  password authentication failed for user "smdb_receive"'],
    ['P22 fenced', 'psql: error: FATAL:  pg_hba.conf rejects connection for host "1.2.3.4", user "smdb_receive"'],
  ])('%s: MV-LOGIN', async (_n, stderr) => {
    answers.probe = { code: 2, stdout: '', stderr };
    expect((await push('a', CODE)).text).toMatch(/^win\.example:5440 refused the move code's login \(.*\): the code expired, receiving was stopped, a newer code replaced it, or a lane on that machine holds a write fence on its database\. Check that machine's Database screen, then press Receive again there; nothing was changed\.$/);
    expect(destructive()).toEqual([]);
  });
  it('P6: the target in recovery', async () => {
    answers.probe = ok('true\n');
    expect((await push('a', CODE)).text).toBe(`The database at win.example:5440 follows another database, so it cannot receive a main${NOTHING}`);
  });
  it('P7 and P19: already received, and this machine\'s push mark names a dump on disk: done, stop, rejoin, nothing pushed again', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), handover: PUSH_MARK } }) });
    answers.probe = ok('false\n4|win.example|\n1\n');
    const r = await push('a', CODE);
    expect(r.success).toBe(true);
    expect(destructive()).toEqual([]);
    expect(h.events).not.toContain('dump:pre-push-');
    expect(stored('a').fleetDb.handover.phase).toBe('done');
    expect(h.reseedCalls[0].opts).toEqual({ dumpDone: true, safetyDump: FILE });
  });
  it('P8: the dump fails', async () => {
    h.dump = { success: false, error: 'pg_dump died' };
    expect((await push('a', CODE)).text).toBe('The dump of this database failed (pg_dump died), so nothing was pushed');
    expect(destructive()).toEqual([]);
  });
  it('P9: the intent write throws: the dump kept, nothing pushed', async () => {
    h.failSwitchWrite = 'ENOSPC';
    expect((await push('a', CODE)).text).toBe(`The push could not be recorded (ENOSPC); the dump ${FILE} was kept and nothing was pushed`);
    expect(destructive()).toEqual([]);
  });
  it('P10: the push fails: the mark stays pushing', async () => {
    answers.push = { code: 1, stdout: '', stderr: 'pg_restore: error: could not execute query' };
    expect((await push('a', CODE)).text).toBe("The push to win.example failed (pg_restore: error: could not execute query). The bot's data in this machine's database is unchanged; win.example's database is incomplete, and its bot stays Off. To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main. Otherwise press Cancel the move here, then Stop receiving on win.example, before you choose Running here.");
    expect(stored('a').fleetDb.handover.phase).toBe('pushing');
    expect(steps).not.toContain('commit');
  });
  it('P11: counts differ', async () => {
    answers.counts = ok('count|"public"."t"|2\n');
    expect((await push('a', CODE)).text).toMatch(/^The pushed copy on win\.example does not match this database \(counts: .*\), so win\.example was not made the main\. To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main\. Otherwise press Cancel the move here, then Stop receiving on win\.example, before you choose Running here\.$/);
    expect(steps).not.toContain('commit');
  });
  it('P12: checksums differ', async () => {
    answers.sums = ok('checksum|"public"."t"|ffffffffffffffffffffffffffffffff\n');
    expect((await push('a', CODE)).text).toMatch(/^The pushed copy on win\.example does not match this database \(checksums: .*\), so win\.example was not made the main\./);
    expect(steps).not.toContain('commit');
  });
  it('P13: a checksum read fails', async () => {
    fake.dbs['a-pg'].fail.checksum = 'ERROR:  canceling statement due to statement timeout';
    expect((await push('a', CODE)).text).toMatch(/^The pushed copy on win\.example does not match this database \(the checksums could not be read \(/);
    expect(steps).not.toContain('commit');
  });
  it('P14: the commit fails', async () => {
    answers.commit = { code: 1, stdout: '', stderr: 'ERROR:  could not serialize access' };
    expect((await push('a', CODE)).text).toBe('The data reached win.example and matched, but win.example could not be made the main (ERROR:  could not serialize access). To push again with the same code, leave Receive on there: press Cancel the move here, then Push the main. Otherwise press Cancel the move here, then Stop receiving on win.example, before you choose Running here.');
    expect(stored('a').fleetDb.handover.phase).toBe('pushing');
  });
  it('P16: the app stop fails: S-PUSH + MV-STOPFAIL, and no rejoin', async () => {
    h.stop = { success: false, error: 'compose stop timed out' };
    const r = await push('a', CODE);
    expect(r.text.endsWith(' The bot here did not stop (compose stop timed out); stop it, then press Rejoin as a copy.')).toBe(true);
    expect(h.events).not.toContain('reseed');
    expect(stored('a').fleetDb.handover).toMatchObject({ phase: 'done', rejoinOwed: true });
  });
  const REFUSED = 'Rejoining win.example as a copy did not start: the safety dump folder is full. The manager tries again in 30 minutes, or press Rejoin as a copy.';
  it('P17, NM85: the rejoin refuses: the reply, the record and the Database screen say why and that the manager tries again', async () => {
    h.reseed = { success: false, error: 'the safety dump folder is full' };
    const before = Date.now();
    expect((await push('a', CODE)).text.endsWith(` Once this machine serves as a copy, choose Running on the State screen to start the bot here. ${REFUSED}`)).toBe(true);
    const mark = stored('a').fleetDb.handover;
    expect(mark).toMatchObject({ mode: 'push', phase: 'done', pushId: PUSH_ID, generation: 4, rejoinError: REFUSED });
    expect(mark.rejoinTriedAt).toBeGreaterThanOrEqual(before);
    expect(mark.rejoinTriedAt).toBeLessThanOrEqual(Date.now());
    expect(switchView(containerManager.getBot('a')!).lines).toEqual(["A move is recorded: a push to win.example. If win.example is lost for good, press Cancel the move, which makes this machine the main again.", REFUSED]);
  });
  it('NM85: a rebuild that throws is a failure to start, and the push stays finished in the reply', async () => {
    const spy = vi.spyOn(fleetReplica, 'reseedStalePrimary').mockRejectedValue(new Error('EMFILE'));
    try {
      const r = await push('a', CODE);
      expect(r.success).toBe(true);
      expect(r.text.startsWith('The database was pushed to win.example and checked')).toBe(true);
      expect(stored('a').fleetDb.handover.rejoinError).toBe('Rejoining win.example as a copy did not start: EMFILE. The manager tries again in 30 minutes, or press Rejoin as a copy.');
    } finally {
      spy.mockRestore();
    }
  });
  it('NM85: a failure that cannot be saved promises no further try', async () => {
    h.reseed = { success: false, error: 'the safety dump folder is full' };
    const inner = fleetReplica.reseedStalePrimary;
    const spy = vi.spyOn(fleetReplica, 'reseedStalePrimary').mockImplementation(((...a: Parameters<typeof inner>) => { h.failSwitchWrite = 'disk full'; return inner(...a); }) as typeof inner);
    try {
      expect((await push('a', CODE)).text.endsWith(' Rejoining as a copy did not start: the safety dump folder is full; press Rejoin as a copy.')).toBe(true);
      expect(stored('a').fleetDb.handover.rejoinError).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
  it('NM85: a rebuild that another press started meanwhile is not recorded as one that did not start', async () => {
    const spy = vi.spyOn(fleetReplica, 'reseedStalePrimary').mockImplementation(async () => {
      containerManager.updateInstanceFleetDbReplicaSeed('a', { purpose: 'reseed-stale-primary', phase: 'preparing', startedAt: 1, updatedAt: 1, primaryHost: 'win.example', primaryPort: 5440, slot: 's' });
      return { success: false, error: 'Provisioning is already running' };
    });
    try {
      await push('a', CODE);
      expect(stored('a').fleetDb.handover.phase).toBe('done');
      expect(stored('a').fleetDb.handover.rejoinError).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
  it('NM85: the rebuild the push did not start is started by the switch check 30 minutes later, after it read the receiver', async () => {
    h.reseed = { success: false, error: 'the safety dump folder is full' };
    await push('a', CODE);
    const at = stored('a').fleetDb.handover.rejoinTriedAt;
    h.reseed = { success: true, started: true };
    h.sidecar['a-pg'] = false;
    h.reseedCalls.length = 0;
    h.events.length = 0;
    h.peer = () => ({ kind: 'writable', systemId: '9009', timeline: 1, gen: { generation: 4, machine: 'win.example', since: null }, receiveMark: false, received: true }) as any;
    resetSwitchState();
    await switchTick(at + 30 * 60_000 - 1);
    expect(h.events).toEqual([]);
    await switchTick(at + 30 * 60_000);
    expect(h.events).toEqual(['mint:win.example:replicator', `probe:win.example:${PUSH_ID}`, 'reseed']);
    expect(h.reseedCalls[0].opts).toEqual({});
  });
  it('NM85: the manager stops after the push is recorded as finished and before the rebuild: the restarted manager shows it and starts it', async () => {
    let atCrash: Buffer | null = null;
    const run = fake.run!;
    fake.run = (args, env, input) => {
      if (!atCrash && args.includes('a-fleet-move-last')) atCrash = fs.readFileSync(registryFile());
      return run(args, env, input);
    };
    await push('a', CODE);
    fs.writeFileSync(registryFile(), atCrash!);
    const mark = stored('a').fleetDb.handover;
    expect(mark).toMatchObject({ phase: 'done', rejoinOwed: true });
    expect(mark.rejoinError).toBeUndefined();
    expect(switchView(containerManager.getBot('a')!).lines[1]).toMatch(/^The rebuild of this machine as a copy of win\.example has not started\. /);
    h.sidecar['a-pg'] = false;
    h.reseedCalls.length = 0;
    h.events.length = 0;
    h.peer = () => ({ kind: 'writable', systemId: '9009', timeline: 1, gen: { generation: 4, machine: 'win.example', since: null }, receiveMark: false, received: true }) as any;
    resetSwitchState();
    await switchTick(mark.rejoinTriedAt + 30 * 60_000 - 1);
    expect(h.events).toEqual([]);
    await switchTick(mark.rejoinTriedAt + 30 * 60_000);
    expect(h.events).toEqual(['mint:win.example:replicator', `probe:win.example:${PUSH_ID}`, 'reseed']);
  });
  it('NM85: a new push to the same address takes the error of the earlier rebuild away', async () => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), handover: { ...PUSH_MARK, phase: 'done', rejoinError: REFUSED, rejoinTriedAt: 1 } } }) });
    answers.commit = { code: 1, stdout: '', stderr: 'ERROR:  could not serialize access' };
    await push('a', CODE);
    const mark = stored('a').fleetDb.handover;
    expect(mark.phase).toBe('pushing');
    expect(mark).not.toHaveProperty('rejoinError');
    expect(mark).not.toHaveProperty('rejoinTriedAt');
  });
  it('NM83: the rejoin refusal is logged', async () => {
    h.reseed = { success: false, error: 'the safety dump folder is full' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await push('a', CODE);
      expect(warn.mock.calls.map(c => String(c[0]))).toContainEqual(expect.stringMatching(/^\[Switch\] .+: rejoining as a copy of win\.example did not start: the safety dump folder is full$/));
    } finally {
      warn.mockRestore();
    }
  });
  it('P20: Push while one runs', async () => {
    await containerManager.withExternalBotOp('a', 'push', async () => {
      expect((await push('a', CODE)).text).toBe(`Operation 'push' is running on this bot; wait for it to finish${NOTHING}`);
    });
  });
  it.each([
    ['a notice', { fleetRestoreError: { file: 'old.dump', text: 'x', at: 'y', doubt: false } }, null, /^A restore of old\.dump has not finished cleanly \(its notice is on the Database screen\), so the push was refused and nothing was changed/],
  ])('P21: %s', async (_n, over, _m, text) => {
    writeRegistry({ a: mainFixture(over) });
    expect((await push('a', CODE)).text).toMatch(text);
    expect(steps).toEqual([]);
  });
  it('P21: the read-only layer on', async () => {
    h.fence = { ok: true, on: true, owner: null, persisted: true };
    expect((await push('a', CODE)).text).toMatch(/^The bot's database is READ-ONLY, and .*\. The push was refused and nothing was changed/);
    expect(steps).toEqual([]);
  });
});

describe('P15, P18: a push cut after the intent', () => {
  const S_PUSH = `The database was pushed to win.example and checked: 1 tables and 3 rows, with the same counts and checksums on both. win.example is the main now (generation 4); choose Running on its State screen, then press Start on its bot screen if the bot is still stopped. This machine now rebuilds itself as a copy of win.example; a dump of its database from before the push is kept with the backups (${FILE}). Once this machine serves as a copy, choose Running on the State screen to start the bot here.`;
  it('P15: the done write throws: S-PUSH + NOTREC-TAIL, the mark stays pushing, and Push again takes P7', async () => {
    const run = fake.run!;
    fake.run = (args, env, input) => {
      const r = run(args, env, input);
      if (steps.at(-1) === 'commit') h.failSwitchWrite = 'EACCES: permission denied';
      return r;
    };
    const r = await push('a', CODE);
    expect(r.text).toBe(`${S_PUSH.replace(' Once this machine serves as a copy, choose Running on the State screen to start the bot here.', '')} The manager could not record this (EACCES: permission denied); if the rebuild does not start, press Rejoin as a copy. The bot here did not stop (the manager could not record that it stops the bot: EACCES: permission denied); stop it, then press Rejoin as a copy.`);
    expect(h.events).not.toContain('stop-bot:push');
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing' });
    h.failSwitchWrite = null;
    steps.length = 0;
    answers.probe = ok('false\n4|win.example|\n1\n');
    const again = await push('a', CODE);
    expect(again.success).toBe(true);
    expect(destructive()).toEqual([]);
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'done', generation: 4 });
  });

  it.each(['push', 'counts', 'commit'] as const)('P18: a crash at %s: the mark stays pushing; Push again replaces the target again', async (at) => {
    const run = fake.run!;
    let crashed = false;
    let answer: (a: { code: number; stdout: string; stderr: string }) => void = () => undefined;
    fake.run = ((args: string[], env: Record<string, string | undefined>, input: string) => {
      const name = args[args.indexOf('--name') + 1];
      if (!crashed && name.endsWith(`-fleet-move-${at}`)) { crashed = true; return new Promise(r => { answer = r; }); }
      return run(args, env, input);
    }) as typeof run;
    const first = push('a', CODE);
    await vi.waitFor(() => expect(crashed).toBe(true), TEST_WAIT_MS);
    // The manager stops while the client runs: the registry stays as it is now, and the op lock goes with the process.
    const atCrash = fs.readFileSync(registryFile());
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'pushing' });
    answer({ code: 1, stdout: '', stderr: 'killed' });
    await first;
    fs.writeFileSync(registryFile(), atCrash);
    expect(steps).not.toContain('commit');
    steps.length = 0;
    const again = await push('a', CODE);
    expect(again.success).toBe(true);
    expect(steps).toEqual(['probe', 'create', 'meta', 'push', 'counts', 'sums', 'cap', 'commit', 'last', 'last-meta']);
    expect(stored('a').fleetDb.handover).toMatchObject({ mode: 'push', phase: 'done', generation: 4 });
  });
});

describe('P23, P24: the received row of this push id (D41)', () => {
  it.each([
    ['no push mark here', null, 'this machine has no record of making it'],
    ['the dump gone', { ...PUSH_MARK, file: 'pre-push-gone.dump' }, 'the dump this machine made for it, pre-push-gone.dump, is no longer on disk'],
  ])('P23: already received, %s: MV-ELSEWHERE, no dump, no stop, no rejoin', async (_n, mark, why) => {
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), ...(mark ? { handover: mark } : {}) } }) });
    const before = fs.readFileSync(registryFile(), 'utf-8');
    answers.probe = ok('false\n4|win.example|\n1\n');
    const r = await push('a', CODE);
    expect(r.text).toBe(`win.example:5440 already holds the push made with this move code, and ${why}, so nothing was pushed or changed here. If this database should move there, press Receive again on that machine and push with the new move code.`);
    expect(r.success).toBe(false);
    expect(h.events.filter(e => e.startsWith('dump:') || e.startsWith('stop-bot') || e === 'reseed')).toEqual([]);
    expect(destructive()).toEqual([]);
    expect(fs.readFileSync(registryFile(), 'utf-8')).toBe(before);
  });
  it('P24: a target that holds an older push of this database (another push id) is pushed in full', async () => {
    const rows = new Set<string>(['aaaaaaaaaaaaaaaaaaaaaaaa']);
    fake.run = (args, _env, input) => {
      const name = args[args.indexOf('--name') + 1];
      const step = name.split('-fleet-move-')[1] as Step;
      steps.push(step);
      h.events.push(`client:${step}`);
      if (step === 'probe') {
        // The receiver counts the rows the probe asks for: this code's push id, or (the built key) any row of this system id.
        const id = /push_id = '([0-9a-f]+)'/.exec(args[args.length - 1])?.[1];
        return ok(`false\n2|win.example|2026-11-01T00:00:00Z\n${(id ? rows.has(id) : rows.size > 0) ? 1 : 0}\n`);
      }
      if (step === 'commit') rows.add(/VALUES \('([0-9a-f]+)'/.exec(input)![1]);
      return answers[step] ?? ok();
    };
    const r = await push('a', CODE);
    expect(r.success).toBe(true);
    expect(steps).toEqual(['probe', 'create', 'meta', 'push', 'counts', 'sums', 'cap', 'commit', 'last', 'last-meta']);
    expect(h.events).toContain('dump:pre-push-');
    expect(rows.has(PUSH_ID)).toBe(true);
    expect(h.reseedCalls[0].opts).toEqual({ dumpDone: true, safetyDump: FILE });
  });
});

describe('G20: Push and Move out by file while pushBroken stands', () => {
  it('Push and Move out by file: HV-ADMIT\'s push entry, nothing changed', async () => {
    const { moveOutByFile } = await import('../../src/instance/fleetMove');
    writeRegistry({ a: mainFixture({ fleetDb: { ...(mainFixture().fleetDb as object), pushBroken: { at: 'x', safetyDump: 'pre-receive-old.dump' } } }) });
    const text = 'A push into this database did not finish; restore the dump pre-receive-old.dump or receive a push again first; nothing was changed';
    expect((await push('a', CODE)).text).toBe(text);
    expect((await moveOutByFile('a', true)).text).toBe(text);
    expect(steps).toEqual([]);
    expect(h.events.filter(e => e.startsWith('dump:'))).toEqual([]);
  });
});

// Inverted by NM20 R3.6 and S3: the raise runs as smdb_receive_meta under SET ROLE dbm_meta, never as dbm_admin.
describe('P25 (D59): the commit runs as the manager role', () => {
  it('the commit script starts with SET ROLE dbm_meta, before the raise', async () => {
    expect((await push('a', CODE)).success).toBe(true);
    const commit = fake.calls.find(c => c.args[0] === 'run' && c.args.includes('a-fleet-move-commit'))!;
    const script = commit.input;
    expect(commit.args).toContain('-i');
    expect(script.startsWith('SET ROLE dbm_meta;\nBEGIN;')).toBe(true);
    expect(script).not.toContain('dbm_admin');
  });
});

describe('NM82: the push stops the bot here as a lane, so Running starts it', () => {
  it('a running bot in Maintenance is stopped with the mark, and Running from Maintenance plans a start', async () => {
    const r = await push('a', CODE);
    expect(r.success).toBe(true);
    expect(h.events).toContain('stop-bot:push');
    expect(stored('a').laneStoppedAt).toEqual(expect.any(String));
    const plan = orderPlan({ kind: 'database', to: 'running', fromOff: false, app: false, savedByBot: 'maintenance', hooks: true, laneStopped: stored('a').laneStoppedAt !== undefined });
    expect('steps' in plan && plan.steps).toContain('start');
  });
  it('a stop that did not run leaves no mark', async () => {
    h.stop = { success: false, error: 'Bot is not running' };
    expect((await push('a', CODE)).success).toBe(true);
    expect(h.events).toContain('stop-bot:push');
    expect(stored('a').laneStoppedAt).toBeUndefined();
  });
  it('with the app not running and no mark, the text tells to press Start too', async () => {
    h.app = false;
    const r = await push('a', CODE);
    expect(h.events).not.toContain('stop-bot:push');
    expect(r.text.endsWith(' Once this machine serves as a copy, choose Running on the State screen, then press Start on the bot screen if the bot is still stopped.')).toBe(true);
  });
});
