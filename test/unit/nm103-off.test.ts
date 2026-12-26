// NM103: State Off of a bot whose own database cannot start: what is recorded and shown, and what the retries do.
// NM148: the same for Maintenance, and for a confirmed Off or Maintenance whose database breaks later.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

type Box = { state: 'running' | 'restarting' | 'stopped'; restarts?: number; exit?: number; oom?: boolean; error?: string; log?: string };
const s = vi.hoisted(() => ({
  /** The database's container; null: it is gone, and its log with it. */
  box: null as any,
  answers: true,
  /** The manager confirmed dbm_admin in this container before. */
  roleCached: false,
  /** What a start of the database brings up. */
  onUp: (() => {}) as () => void,
  dockerSilent: false,
}));

vi.mock('../../src/docker/processStart', async (o) => (await import('./nx5-kit')).processStartMock(await o()));
vi.mock('../../src/instance/switchSql', async (o) => (await import('./nx5-kit')).switchSqlMock(await o()));
vi.mock('../../src/env/manager', async (o) => (await import('./nx5-kit')).envMock(await o()));
vi.mock('../../src/config/appCapabilities', async (o) => (await import('./nx5-kit')).capsMock(await o()));
vi.mock('../../src/docker/containerManager', async () => {
  const { containerManagerMock, h } = await import('./nx5-kit');
  return {
    ...containerManagerMock(),
    stopBotInOp: async (_id: string, op: string) => { h.events.push(`stop:${op}`); h.app = false; put(null); return { success: true }; },
    startFleetDbSidecar: async () => {
      h.events.push('db-up');
      s.onUp();
      return s.answers ? { success: true } : { success: false, error: NOT_READY };
    },
  };
});
vi.mock('../../src/instance/dbLogin', async (o) => (await import('./nx5-kit')).dbLoginMock(await o()));
vi.mock('../../src/instance/appHookClient', async (o) => (await import('./nx5-kit')).appHookMock(await o()));
vi.mock('../../src/instance/fleetReplication', async (o) => (await import('./nx5-kit')).fleetReplicationMock(await o()));

import { MAINTENANCE_TIMING, maintenanceStatus, NO_ADMIN_OFF_REASON, reconcileMaintenance, resetMaintenanceState, runMaintenanceOrder, setMaintenanceListener } from '../../src/instance/maintenance';
import { damageTiming } from '../../src/instance/setAside';
import { CONTAINER, h, k, resetH, resetKit, settledRec, setupBot, wire } from './nx5-kit';

const NOT_READY = 'database did not become ready within 30 seconds';
const RESTARTING = `Error response from daemon: Container ${CONTAINER} is restarting, wait until the container is running`;
const PG_CONTROL = 'PANIC:  could not read file "global/pg_control": read 0 of 296';
/** The server ends before it logs that it starts. */
const LOOP: Box = { state: 'restarting', restarts: 8, exit: 139, log: `2026-12-22 04:00:01 UTC [1] ${PG_CONTROL}\n2026-12-22 04:00:05 UTC [1] ${PG_CONTROL}\n` };
const LATE: Box = { state: 'running', restarts: 0, log: 'LOG:  starting PostgreSQL 16.4\nLOG:  database system was not properly shut down; automatic recovery in progress\n' };
const UP: Box = { state: 'running', restarts: 0, log: 'LOG:  database system is ready to accept connections\n' };

function put(box: Box | null, answers = false): void {
  s.box = box;
  s.answers = answers;
  h.sidecar = !!box && box.state !== 'stopped';
  const down = { ok: false, cls: 'other', error: RESTARTING };
  h.ensure = answers || s.roleCached ? { ok: true } : down;
  h.readFail = answers ? null : RESTARTING;
  h.block = answers ? { ok: true } : down;
}

const dockerAnswer = (args: string[]) => {
  const bad = (stderr: string) => ({ code: 1, stdout: '', stderr });
  const line = args.join(' ');
  if (s.dockerSilent) return bad('Cannot connect to the Docker daemon');
  if (args[0] !== 'inspect' && args[0] !== 'logs') return { code: 0, stdout: '', stderr: '' };
  if (!s.box) return bad(`Error: No such object: ${CONTAINER}`);
  const b = s.box as Box;
  if (args[0] === 'logs') return { code: 0, stdout: '', stderr: b.log ?? '' };
  if (line.includes('.State.Restarting')) return { code: 0, stdout: `${b.state !== 'stopped'} ${b.state === 'restarting'}\n`, stderr: '' };
  return { code: 0, stdout: `${b.restarts ?? 0}|${b.exit ?? 0}|${b.oom === true}|${b.error ?? ''}\n`, stderr: '' };
};

beforeEach(() => {
  resetMaintenanceState();
  resetH();
  resetKit();
  wire();
  setupBot(settledRec('running'));
  k.other = (args) => dockerAnswer(args);
  Object.assign(s, { roleCached: false, onUp: () => put(LOOP), dockerSilent: false });
  (MAINTENANCE_TIMING as any).ackPollMs = 2;
  (MAINTENANCE_TIMING as any).ackWaitMs = 20;
  MAINTENANCE_TIMING.hookWaitMs = 30;
  MAINTENANCE_TIMING.hookWaitPauseMs = 1;
  MAINTENANCE_TIMING.hookWaitTryMs = 10;
  damageTiming.gapMs = 1;
  setMaintenanceListener(null);
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const rec = () => h.inst.maintenance;
const off = () => runMaintenanceOrder('b1', 'off', 'Gone');
const retry = (to: 'off' | 'maintenance' = 'off') => runMaintenanceOrder('b1', to, '', { retry: true });
const shown = async () => { const { state, settled, lastError, summary } = await maintenanceStatus(JSON.parse(JSON.stringify(h.inst)), null); return { state, settled, lastError, summary }; };
const starts = () => h.events.filter(e => e.startsWith('start:') || e === 'db-up');

const reasonFor = (cause: string) => `the database does not start. ${cause}. The manager can't confirm that the bot's login in it is blocked, and tries to block it once the database runs`;
const DAMAGED = reasonFor(`Its log says: ${PG_CONTROL}. Restore a backup on the Database screen`);
const textOf = (reason: string) => `The bot is stopped, but Off is not confirmed: ${reason}.`;

describe('Off while the container of the database loops', () => {
  it('stops the bot, and names the error of the log and the restore in the answer, the record and the State screen', async () => {
    put(LOOP);
    expect(await off()).toEqual({ settled: false, text: textOf(DAMAGED) });
    expect(h.app).toBe(false);
    expect(rec()).toMatchObject({ state: 'off', settled: false, login: 'unconfirmed', lastError: DAMAGED });
    expect(rec().fleet?.blockedAt).toBeUndefined();
    expect(rec().fleet?.verdict).toBeUndefined();
    expect(await shown()).toEqual({ state: 'off', settled: false, lastError: DAMAGED, summary: `State: Off, not confirmed: ${DAMAGED}` });
  });

  it('a retry starts neither the bot nor the database, and sends no second message', async () => {
    put(LOOP);
    await off();
    const seen: any[] = [];
    setMaintenanceListener((_id, result, notify) => seen.push({ ...result, notify }));
    await reconcileMaintenance();
    await pollUntil(() => seen.length === 1 && !h.lock, 2);
    h.events = [];
    await reconcileMaintenance();
    await reconcileMaintenance();
    expect(starts()).toEqual([]);
    expect(h.app).toBe(false);
    expect(seen.slice(-2)).toEqual([{ settled: false, text: textOf(DAMAGED), notify: false }, { settled: false, text: textOf(DAMAGED), notify: false }]);
  });

  it('a loop that only began at the first try is read by the retry, before its stop removes the log', async () => {
    s.roleCached = true;
    put({ ...LOOP, restarts: 1 });
    expect((await off()).text).not.toContain('does not start');
    expect(h.app).toBe(true);
    put(LOOP);
    expect(await retry()).toEqual({ settled: false, text: textOf(DAMAGED) });
    expect(h.app).toBe(false);
    expect(s.box).toBeNull();
  });

  it('with the role confirmed earlier, the first try ends at the save order and names the cause; the retry stops the bot and keeps it', async () => {
    s.roleCached = true;
    put(LOOP);
    const first = await off();
    const asked = `the manager could not ask the bots to save (it could not read the bot's database login: ${RESTARTING})`;
    const why = `The database does not start. Its log says: ${PG_CONTROL}. Restore a backup on the Database screen`;
    expect(first).toEqual({ settled: false, text: `Off is not confirmed: ${asked}; it tries again in 30 seconds. ${why}.` });
    expect((await shown()).summary).toBe(`State: Off, not confirmed: ${asked}. ${why}`);
    expect(h.app).toBe(true);
    h.events = [];
    expect(await retry()).toEqual({ settled: false, text: textOf(DAMAGED) });
    expect(h.app).toBe(false);
    expect(s.box).toBeNull();
    expect(starts()).toEqual([]);
    expect(await retry()).toEqual({ settled: false, text: textOf(DAMAGED) });
    expect((await shown()).lastError).toBe(DAMAGED);
    expect(starts()).toEqual([]);
  });

  it('NM175: a retry that reached the database shows no old cause when the login cannot be read after its stop', async () => {
    s.roleCached = true;
    put(LOOP);
    await off();
    expect(rec().noStart).toBeDefined();
    expect(h.app).toBe(true);
    put(UP, true);
    h.events = [];
    const r = await retry();
    expect(h.events).toEqual(expect.arrayContaining(['block', 'stop:maintenance']));
    const why = `the manager can't confirm the login is blocked: ${RESTARTING}`;
    expect(r).toEqual({ settled: false, text: `The bot is stopped, but Off is not confirmed: ${why}, so any other process of this bot can still log in to the database. Choose Off again to retry.` });
    expect(rec().noStart).toBeUndefined();
    expect(rec().lastError).toBe(why);
  });

  it('the cause read earlier is not repeated when docker does not say whether the database runs', async () => {
    put(LOOP);
    await off();
    s.dockerSilent = true;
    h.sidecar = null;
    expect((await retry()).text).toContain('docker did not say whether the database runs');
    expect(rec().lastError).toBe('docker did not say whether the database runs, and a retry does not start it');
    s.dockerSilent = false;
    put(null);
    expect(await retry()).toEqual({ settled: false, text: textOf(DAMAGED) });
  });

  it('Off again reads the cause anew', async () => {
    put(LOOP);
    await off();
    put({ ...LOOP, log: 'LOG:  starting PostgreSQL 16.4\nPANIC:  could not write to file "pg_wal/xlogtemp.29": No space left on device\n' });
    const reason = reasonFor('The disk is full; free space on it, then choose Off again');
    expect(await off()).toEqual({ settled: false, text: textOf(reason) });
    expect(rec().lastError).toBe(reason);
  });

  it('an Off that waits only for the missing dbm_admin keeps that reason', async () => {
    put(LOOP);
    h.ensure = { ok: false, cls: 'missing-role', error: (await import('../../src/instance/dbLogin')).NO_ADMIN_ERROR };
    h.app = false;
    await off();
    expect(rec().lastError).toBe(NO_ADMIN_OFF_REASON);
  });
});

describe('Off while the database is stopped and does not come up', () => {
  it('names the error of its log when the start fails', async () => {
    const box: Box = { state: 'stopped', exit: 1, log: 'LOG:  starting PostgreSQL 16.4\nFATAL:  configuration file "/etc/postgresql.conf" contains errors\n' };
    put(box);
    s.onUp = () => put(box);
    const reason = reasonFor('Its log says: FATAL:  configuration file "/etc/postgresql.conf" contains errors. Correct that, then choose Off again');
    expect(await off()).toEqual({ settled: false, text: textOf(reason) });
    expect(h.app).toBe(false);
    expect(rec()).toMatchObject({ settled: false, login: 'unconfirmed', lastError: reason });
    h.events = [];
    expect(await retry()).toEqual({ settled: false, text: textOf(reason) });
    expect(starts()).toEqual([]);
  });

  it('with no cause to read, says that the start failed and does not say that a login is possible', async () => {
    put(null);
    s.onUp = () => put(null);
    expect(await off()).toEqual({ settled: false, text: `The bot is stopped, but Off is not confirmed: the database did not start (${NOT_READY}), so the manager can't confirm that the bot's login in it is blocked, and tries to block it once the database runs. Choose Off again to retry.` });
    expect(await retry()).toEqual({ settled: false, text: "The bot is stopped, but Off is not confirmed: the database is not running, and a retry does not start it, so the manager can't confirm that the bot's login in it is blocked, and tries to block it once the database runs. Choose Off again to start it." });
    expect(rec().noStart).toBeUndefined();
  });

  it('a database without dbm_admin gets no word of a later block, in any later retry or Off, until the role is confirmed', async () => {
    const noAdmin = async () => { h.ensure = { ok: false, cls: 'missing-role', error: (await import('../../src/instance/dbLogin')).NO_ADMIN_ERROR }; };
    put(UP);
    await noAdmin();
    s.onUp = () => put(UP);
    h.app = false;
    await off();
    expect(rec().lastError).toBe(NO_ADMIN_OFF_REASON);
    put(null);
    const down = "The bot is stopped, but Off is not confirmed: the database is not running, and a retry does not start it, so the manager can't confirm that the bot's login in it is blocked. Choose Off again to start it.";
    expect((await retry()).text).toBe(down);
    expect((await retry()).text).toBe(down);
    s.onUp = () => put(null);
    expect((await off()).text).toBe(`The bot is stopped, but Off is not confirmed: the database did not start (${NOT_READY}), so the manager can't confirm that the bot's login in it is blocked. Choose Off again to retry.`);
    put({ ...LOOP, state: 'stopped' });
    expect((await retry()).text).toBe(textOf(DAMAGED.replace(', and tries to block it once the database runs', '')));
    put(UP, true);
    expect((await retry()).settled).toBe(true);
    expect(rec().noAdmin).toBeUndefined();
  });
});

describe('Off while the database answers late', () => {
  it.each([
    ['its first start', LATE],
    ['a start after restarts', { ...LATE, restarts: 3 }],
  ])('%s is not taken for one that cannot start, and the retry blocks the login and settles', async (_n, box) => {
    put(box);
    s.onUp = () => put(box);
    const r = await off();
    expect(r.settled).toBe(false);
    expect(r.text).not.toContain('does not start');
    expect(rec().noStart).toBeUndefined();
    put(UP, true);
    h.events = [];
    expect((await retry()).settled).toBe(true);
    expect(h.events).toContain('block');
    expect(starts()).toEqual([]);
    expect(rec()).toMatchObject({ state: 'off', settled: true, login: 'blocked' });
  });

  const full = 'PANIC:  could not write to file "pg_wal/xlogtemp.29": No space left on device';
  const recovery: Box = { ...LATE, restarts: 2, log: `LOG:  starting PostgreSQL 16.4\n${full}\nLOG:  starting PostgreSQL 16.4\n${full}\n${LATE.log}` };
  const underWay = `the database did not answer. An earlier start ended with: ${full}. When the manager last read its log, a new start was under way, which can take minutes. `;
  const wait = `${underWay}If the database does not come up, choose Off again`;
  const block = "The manager can't confirm that the bot's login in it is blocked, and tries to block it once the database runs";
  const gone = `${underWay}The database is not running now, and a retry does not start it. Choose Off again to start it. ${block}`;

  it.each([[false], [true]])('a recovery after two failed starts is told as a start under way (role confirmed earlier: %s), and as not running once the stop of a retry removed it', async (roleCached) => {
    s.roleCached = roleCached;
    put(recovery);
    s.onUp = () => put(recovery);
    const { text } = await off();
    expect(text).toContain(roleCached ? `it tries again in 30 seconds. T${wait.slice(1)}.` : textOf(`${wait}. ${block}`));
    expect((await shown()).summary).not.toContain('does not start');
    for (let i = 0; i < 2; i++) {
      expect((await retry()).text).toBe(textOf(roleCached ? gone : `${wait}. ${block}`));
      expect(s.box === null).toBe(roleCached);
      expect((await shown()).lastError).toBe(roleCached ? gone : `${wait}. ${block}`);
    }
    expect(h.app).toBe(false);
    put(UP, true);
    expect((await retry()).settled).toBe(true);
    expect(rec()).toMatchObject({ settled: true, login: 'blocked' });
    expect(rec().noStart).toBeUndefined();
  });

  it('a recovery that the stop of the order itself ended, with no container after it, is told as not running', async () => {
    put(recovery);
    s.onUp = () => put(null);
    expect((await off()).text).toBe(textOf(gone));
  });

  it('one that failed before and now runs drops the cause read earlier', async () => {
    put(LOOP);
    await off();
    expect(rec().noStart).toBeDefined();
    put(LATE);
    expect((await retry()).text).not.toContain('does not start');
    expect(rec().noStart).toBeUndefined();
  });
});

describe('after an Off whose database could not start', () => {
  beforeEach(async () => {
    put(LOOP);
    await off();
    h.events = [];
  });

  it('the database runs again: the next check blocks the login, settles, and starts nothing', async () => {
    put(UP, true);
    expect(h.db.canLogin).toBe(true);
    await reconcileMaintenance();
    await pollUntil(() => rec().settled && !h.lock, 2);
    expect(h.events).toContain('block');
    expect(h.db.canLogin).toBe(false);
    expect(starts()).toEqual([]);
    expect(h.app).toBe(false);
    expect(rec()).toMatchObject({ state: 'off', settled: true, login: 'blocked' });
    expect(rec().noStart).toBeUndefined();
    expect((await shown()).summary).toBe('State: Off. The bot is stopped, and its database login is blocked with none of its sessions open.');
  });

  it('NM175: a retry that reached the database, with the bot stopped before, shows no old cause when the login cannot be read after it', async () => {
    expect(rec().noStart).toBeDefined();
    expect(h.app).toBe(false);
    put({ state: 'restarting', restarts: 1 }, true);
    h.end = { get ok() { h.readFail = RESTARTING; return true; } };
    const r = await retry();
    expect(h.events).toContain('block');
    expect(h.events.filter(e => e.startsWith('stop:'))).toEqual([]);
    expect(r.settled).toBe(false);
    expect(r.text).toContain(`the manager can't confirm the login is blocked: ${RESTARTING}`);
    expect(r.text).not.toContain('does not start');
    expect(rec().noStart).toBeUndefined();
  });

  it('a retry that reached the database drops the cause read earlier and asks docker nothing', async () => {
    expect(rec().noStart).toBeDefined();
    put({ ...UP, restarts: 3 }, true);
    s.dockerSilent = true;
    k.scripts.length = 0;
    expect(await retry()).toEqual({ settled: true, text: "The bot is off: it is stopped, and its database keeps running for backups and copies with the bot's login blocked. No bot process held a live shard claim on this database when Off began, so the manager waited for none." });
    expect(rec().noStart).toBeUndefined();
    expect(rec().lastError).toBeUndefined();
    expect(k.scripts.filter(x => x.args[0] === 'inspect' || x.args[0] === 'logs')).toEqual([]);
  });

  it('Running does not start the bot while the database cannot start', async () => {
    const r = await runMaintenanceOrder('b1', 'running', '');
    expect(r.settled).toBe(false);
    expect(h.app).toBe(false);
    expect(h.events).not.toContain('start:maintenance');
    expect(rec()).toMatchObject({ state: 'running', settled: false });
    expect(rec().noStart).toBeUndefined();
    expect(r.text).toContain("Running is not confirmed: the bot's database login could not be restored");
  });

  it('Running opens the login and starts the bot once the database runs', async () => {
    put(UP, true);
    expect((await runMaintenanceOrder('b1', 'running', '')).settled).toBe(true);
    expect(h.events).toEqual(expect.arrayContaining(['open', 'start:maintenance']));
    expect(h.app).toBe(true);
    expect(rec()).toMatchObject({ state: 'running', settled: true, login: 'open' });
  });
});

describe('Maintenance on a database that does not start (NM148)', () => {
  const maint = () => runMaintenanceOrder('b1', 'maintenance', 'Back soon');
  const maintText = (reason: string, hook = ' The bot took the message.') => `Maintenance is not confirmed: ${reason}.${hook}`;

  it('names the error of the log once in the answer, the record and the State screen, and the bot keeps running', async () => {
    put(LOOP);
    const r = await maint();
    expect(r).toEqual({ settled: false, text: maintText(DAMAGED) });
    expect(r.text.split(PG_CONTROL)).toHaveLength(2);
    expect(h.app).toBe(true);
    expect(rec()).toMatchObject({ state: 'maintenance', settled: false, login: 'unconfirmed', lastError: DAMAGED });
    expect(await shown()).toEqual({ state: 'maintenance', settled: false, lastError: DAMAGED, summary: `State: Maintenance, not confirmed: ${DAMAGED}` });
    h.events = [];
    expect(await retry()).toEqual({ settled: false, text: maintText(DAMAGED, '') });
    expect(starts()).toEqual([]);
    put(UP, true);
    expect((await retry()).settled).toBe(true);
    expect(rec()).toMatchObject({ state: 'maintenance', settled: true, login: 'blocked' });
    expect(rec().noStart).toBeUndefined();
  });

  it('with the role confirmed earlier, the first try ends at the save order and names the cause, and so does the retry', async () => {
    s.roleCached = true;
    put(LOOP);
    expect((await maint()).text).toBe(`Maintenance is not confirmed: the manager could not ask the bots to save (it could not read the bot's database login: ${RESTARTING}); it tries again in 30 seconds. The database does not start. Its log says: ${PG_CONTROL}. Restore a backup on the Database screen.`);
    expect(await retry()).toEqual({ settled: false, text: maintText(DAMAGED) });
  });

  it('says to choose Maintenance again when the start fails on something to correct', async () => {
    const box: Box = { state: 'stopped', exit: 1, log: 'LOG:  starting PostgreSQL 16.4\nFATAL:  configuration file "/etc/postgresql.conf" contains errors\n' };
    put(box);
    s.onUp = () => put(box);
    const reason = reasonFor('Its log says: FATAL:  configuration file "/etc/postgresql.conf" contains errors. Correct that, then choose Maintenance again');
    expect(await maint()).toEqual({ settled: false, text: maintText(reason) });
    expect(rec().lastError).toBe(reason);
  });

  it('a start under way is told as that, and as not running once its container is gone', async () => {
    const box: Box = { ...LATE, restarts: 2, log: `LOG:  starting PostgreSQL 16.4\n${PG_CONTROL}\nLOG:  starting PostgreSQL 16.4\n${PG_CONTROL}\n${LATE.log}` };
    put(box);
    expect((await maint()).text).toContain('which can take minutes. If the database does not come up, choose Maintenance again. The manager');
    put(null);
    const { text } = await retry();
    expect(text).toContain('which can take minutes. The database is not running now, and a retry does not start it. Choose Maintenance again to start it. The manager');
    expect(text).not.toContain('Off');
  });

  it('a database that starts, is late, or has no cause to read keeps the text it had', async () => {
    put(LATE);
    const late = `the manager's database role dbm_admin could not be confirmed (${RESTARTING})`;
    expect(await maint()).toEqual({ settled: false, text: `Maintenance is not confirmed: ${late}. The bot took the message. Choose Maintenance again to retry.` });
    expect(rec().lastError).toBe(late);
    put(null);
    s.onUp = () => put(null);
    expect((await maint()).text).toBe(`Maintenance is not confirmed: the database did not start (${NOT_READY}). The bot took the message. Choose Maintenance again to retry.`);
    put(UP, true);
    expect((await maint()).text).toContain('Maintenance is on: the bot took the message, and its database login is blocked with no session open.');
  });

  it.each([[0, 1], [3, damageTiming.tries]])('a running database with %i old restarts that fails for another reason keeps that reason, after %i reads of its log', async (restarts, logReads) => {
    put({ ...UP, restarts }, true);
    h.block = { ok: false, cls: 'other', error: 'permission denied' };
    const why = 'the database login could not be blocked (permission denied)';
    expect(await maint()).toEqual({ settled: false, text: `Maintenance is not confirmed: ${why}. The bot took the message. Choose Maintenance again to retry.` });
    expect(rec().lastError).toBe(why);
    expect(rec().noStart).toBeUndefined();
    expect(k.scripts.filter(x => x.args[0] === 'logs')).toHaveLength(logReads);
  });

  it('one that waits only for the missing dbm_admin keeps that reason', async () => {
    put(LOOP);
    h.ensure = { ok: false, cls: 'missing-role', error: (await import('../../src/instance/dbLogin')).NO_ADMIN_ERROR };
    await maint();
    expect(rec().lastError).toBe(NO_ADMIN_OFF_REASON);
    expect(rec().noStart).toBeUndefined();
  });
});

describe.each([['Off', 'off'], ['Maintenance', 'maintenance']] as const)('a confirmed %s whose database breaks later (NM148)', (name, state) => {
  const summary = async () => (await shown()).summary;
  const cant = (why: string) => `State: ${name}. The manager can't confirm the database login is blocked: ${why}.`;
  const healthy = state === 'off'
    ? 'State: Off. The bot is stopped, and its database login is blocked with none of its sessions open.'
    : "State: Maintenance. The bot's database login is blocked and none of its sessions is open.";
  beforeEach(() => {
    setupBot(settledRec(state));
    h.db = { inRecovery: false, canLogin: false, sessions: 0 };
    put(UP, true);
  });

  it('names the error of the log once, and reads as before once the database answers', async () => {
    expect(await summary()).toBe(healthy);
    expect(k.scripts).toEqual([]);
    put(LOOP);
    expect(await summary()).toBe(cant(`the database does not start. Its log says: ${PG_CONTROL}. Restore a backup on the Database screen`));
    put({ ...LOOP, log: 'PANIC:  could not write to file "pg_wal/xlogtemp.29": No space left on device\n' });
    expect(await summary()).toBe(cant(`the database does not start. The disk is full; free space on it, then choose ${name} again`));
    put(UP, true);
    expect(await summary()).toBe(healthy);
  });

  it('reads the log once for each answer, also while a start is under way', async () => {
    put({ ...LATE, restarts: 2, log: `LOG:  starting PostgreSQL 16.4\n${PG_CONTROL}\nLOG:  starting PostgreSQL 16.4\n${PG_CONTROL}\n${LATE.log}` });
    expect(await summary()).toContain(`An earlier start ended with: ${PG_CONTROL}. When the manager last read its log, a new start was under way`);
    expect(k.scripts.filter(x => x.args[0] === 'logs')).toHaveLength(1);
  });

  it('a database that runs without failed starts, or that docker says nothing of, keeps the error of the read', async () => {
    put(LATE);
    expect(await summary()).toBe(cant(RESTARTING));
    put(LOOP);
    s.dockerSilent = true;
    expect(await summary()).toBe(cant(RESTARTING));
  });
});
