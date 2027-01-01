import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_WAIT_MS } from './wait';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'nm5-restore-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

const pg = vi.hoisted(() => ({
  events: [] as string[],
  sql: [] as string[],
  urls: {} as Record<string, string>,
  live: {} as Record<string, string[] | null>,
  sidecar: true,
  sidecarStarts: [] as boolean[],
  /** The error of a failed start after which the container still runs. */
  lateStart: '',
  ends: {} as { restarting?: boolean; restarts?: number; exit?: number },
  shutdown: false,
  storeCorrupt: false,
  seed: null as unknown,
  exists: '1',
  existsFails: false,
  fenceFails: false,
  liftFails: false,
  dropFails: false,
  dumpCode: 0,
  restoreCode: 0,
  saveFails: false,
  clearFails: false,
  stopFails: {} as Record<string, string>,
  startFails: {} as Record<string, string>,
  stopInOpFails: null as string | null,
  stopInOpNotRunning: false,
  throwLive: null as string | null,
  throwAt: null as string | null,
  restoreGate: null as Promise<void> | null,
  at: {} as Record<string, () => void>,
  hooks: [] as string[],
  noticeAtDrop: undefined as unknown,
  floorAtDrop: null as string | null,
  volumeGone: false,
  showOn: false,
  switchWriteFails: null as string | null,
}));

vi.mock('../../src/config/appCapabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/appCapabilities')>();
  return { ...real, findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }) };
});
vi.mock('../../src/env/manager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/env/manager')>();
  return {
    ...real,
    getEnvVarsWithStatus: (id: string) => ({ vars: { DATABASE_URL: pg.urls[id] ?? '' }, corrupt: pg.storeCorrupt, undecryptable: [], encrypted: [] }),
    getEnvVars: (id: string) => ({ DATABASE_URL: pg.urls[id] ?? '' }),
  };
});
vi.mock('../../src/instance/fleetReplica', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/instance/fleetReplica')>();
  return { ...real, seedView: (inst: any) => (pg.seed && inst.id === 'a' ? pg.seed : real.seedView(inst)) };
});
vi.mock('../../src/instance/appHookClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/instance/appHookClient')>();
  return { ...real, callAppHook: async (inst: any) => { pg.hooks.push(inst.id); return { ok: true, status: 200, body: { success: true } }; } };
});
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  const ev = (name: string) => { pg.events.push(name); pg.at[name]?.(); };
  return {
    ...real,
    deployedComposeExists: () => true,
    isShuttingDown: () => pg.shutdown,
    runningInstanceContainers: async (id: string) => {
      if (pg.throwLive === id) throw new Error(`docker ps crashed for ${id}`);
      return id in pg.live ? pg.live[id] : [];
    },
    startFleetDbSidecar: async () => {
      ev('sidecar-up');
      const ok = pg.sidecarStarts.length > 0 ? pg.sidecarStarts.shift()! : true;
      if (!ok && pg.lateStart) pg.sidecar = true;
      if (!ok) return { success: false, error: pg.lateStart || 'port 5432 is in use' };
      pg.sidecar = true;
      return { success: true };
    },
    stopBot: async (id: string) => {
      ev(`stop:${id}`);
      if (pg.stopFails[id]) return { success: false, error: pg.stopFails[id] };
      pg.live[id] = [];
      return { success: true };
    },
    startBot: async (id: string) => {
      ev(`start:${id}`);
      if (pg.startFails[id]) return { success: false, error: pg.startFails[id] };
      return { success: true };
    },
    stopBotInOp: async (id: string, op: string) => {
      ev(`stopInOp:${id}`);
      if (real.isBotBusy(id) !== op) return { success: false, error: `the stop must run under the '${op}' operation, which is not held` };
      if (pg.stopInOpFails) return { success: false, error: pg.stopInOpFails };
      if (pg.stopInOpNotRunning) return { success: false, error: 'Bot is not running' };
      pg.live[id] = [];
      pg.sidecar = false;
      return { success: true };
    },
    startBotInOp: async (id: string) => { ev(`startInOp:${id}`); return { success: true }; },
    updateInstanceFleetDbSwitch: (botId: string, patch: any) => {
      (globalThis as any).__claimDb?.genEvents.push(`switch:${Object.keys(patch).join(",")}`);
      if (pg.switchWriteFails) throw new Error(pg.switchWriteFails);
      return real.updateInstanceFleetDbSwitch(botId, patch);
    },
    updateInstanceFleetRestoreError: (botId: string, notice: { file: string; text: string } | null, also?: any) => {
      if (notice === null) pg.at.clear?.();
      if (notice && pg.saveFails) throw new Error('ENOSPC: no space left on device');
      if (!notice && pg.clearFails) throw new Error('EACCES: permission denied');
      real.updateInstanceFleetRestoreError(botId, notice as any, also);
      if (notice) pg.at.notice?.();
    },
  };
});

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = require('events') as typeof import('events');
  const { PassThrough } = require('stream') as typeof import('stream');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const fakes = await import('./restore-fake');
  const ev = (name: string) => {
    pg.events.push(name);
    pg.at[name]?.();
    if (pg.throwAt === name) { pg.throwAt = null; throw new Error(`docker crashed at ${name}`); }
  };
  const execFile = vi.fn((_cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (err: Error | null, stdout: string, stderr: string) => void;
    const sql = args.join(' ');
    pg.sql.push(sql);
    const fail = (text: string) => cb(new Error(text), '', `ERROR:  ${text}`);
    if ((args[0] === 'inspect' || sql.startsWith('container inspect')) && args[args.length - 1] === 'bot-a-postgres') return cb(null, fakes.inspectAnswer(args, { running: pg.sidecar, ...pg.ends }), '');
    if (args[0] === 'inspect') return cb(null, 'true\n', '');
    const readOnlyOn = ((globalThis as any).__fenceOwners as Map<string, string> | undefined)?.has('bot-a-postgres') === true;
    if (sql.includes('rolsuper')) return cb(null, 'true\n', '');
    if (sql.includes('ALTER ROLE') && !sql.includes('PGOPTIONS=-c default_transaction_read_only=off') && readOnlyOn) return fail('cannot execute ALTER ROLE in a read-only transaction');
    if (sql.endsWith("SELECT current_setting('default_transaction_read_only')")) return cb(null, readOnlyOn ? 'on\n' : 'off\n', '');
    if (args[0] === 'volume' && args[1] === 'inspect' && pg.volumeGone) return cb(new Error('exit 1'), '', `Error response from daemon: get ${args[2]}: no such volume`);
    if (args[0] === 'stop') {
      pg.events.push(`docker-stop:${args[1]}`);
      for (const id of Object.keys(pg.live)) pg.live[id] = pg.live[id]?.filter(n => n !== args[1]) ?? null;
      return cb(null, '', '');
    }
    if (sql.includes('ALTER SYSTEM SET default_transaction_read_only = on')) {
      if (pg.fenceFails) return fail('could not write auto.conf');
      ev('fence');
      return cb(null, '0\n', '');
    }
    if (sql.includes('ALTER SYSTEM RESET')) {
      ev('lift');
      return pg.liftFails ? fail('could not write auto.conf') : cb(null, '', '');
    }
    if (sql.includes('SHOW default_transaction_read_only')) return cb(null, pg.showOn ? 'on\n' : 'off\n', '');
    if (sql.includes('FROM pg_database WHERE datname')) return pg.existsFails ? fail('the database system is starting up') : cb(null, `${pg.exists}\n`, '');
    if (sql.includes('DROP DATABASE')) {
      const registry = JSON.parse(nodeFs.readFileSync(nodePath.join(tmp.dir, 'instances.json'), 'utf-8'));
      pg.noticeAtDrop = registry.instances.a.fleetRestoreError;
      const floorFile = nodePath.join(tmp.dir, 'backups', 'a', 'fleet-postgres', 'claim-floor.json');
      pg.floorAtDrop = nodeFs.existsSync(floorFile) ? nodeFs.readFileSync(floorFile, 'utf-8') : null;
      ev('drop');
      if (pg.dropFails) return fail('database "app" is being accessed by other users');
    }
    return cb(null, '', '');
  });
  const exec = (_cmd: string, opts: any, cb?: any) => {
    const done = typeof opts === 'function' ? opts : cb;
    done(null, { stdout: '', stderr: '' });
  };
  const spawn = vi.fn((_cmd: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.resume();
    child.kill = () => true;
    const isDump = args.includes('pg_dump');
    ev(isDump ? 'dump' : 'pg_restore');
    const code = isDump ? pg.dumpCode : pg.restoreCode;
    void (async () => {
      if (!isDump && pg.restoreGate) await pg.restoreGate;
      setTimeout(() => {
        child.stdout.end(isDump && !code ? 'dump' : '');
        child.stderr.end(code ? (isDump ? 'pg_dump: error: connection lost' : 'pg_restore: error: out of disk') : '');
        setTimeout(() => child.emit('close', code), 5);
      }, 5);
    })();
    return child;
  });
  const fencedExecFile = fakes.withPromise((await import('./fence-fake')).withFence(fakes.withRestoreFakes(execFile as any)));
  const heldSpawn = (await import('./dump-fake')).withDumpHolder(fakes.withTocFake(spawn as any));
  return { ...real, execFile: fencedExecFile, exec, spawn: heldSpawn, default: { ...real, execFile: fencedExecFile, exec, spawn: heldSpawn } };
});

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import * as fleetBackup from '../../src/instance/fleetBackup';
import * as fleetBackupGuards from '../../src/instance/fleetBackupGuards';
import * as fleetJoin from '../../src/instance/fleetJoin';
import * as maintenance from '../../src/instance/maintenance';
import { fenceOwners } from './fence-fake';
import { claimDb, resetClaimDb, MAINTAINED, OFF, writeDumpMeta } from './restore-fake';
import { COPY_PEM, fakeJoinCode } from './join-fake';

const REGISTRY = path.join(tmp.dir, 'instances.json');
const OPS = path.join(tmp.dir, 'active-ops.json');
const DIR = path.join(tmp.dir, 'backups', 'a', 'fleet-postgres');
const FLOOR = path.join(DIR, 'claim-floor.json');
const primary = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };

function writeRegistry(extraA: Record<string, unknown> = MAINTAINED): void {
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {
    a: { id: 'a', displayName: 'a', sanitizedName: 'bot-a', status: 'running', sourceUrl: 'https://example.invalid/fake/app', createdAt: '2026-10-01T00:00:00.000Z', fleetDb: primary, fleetBackup: { enabled: false, hour: 4, keep: 7 }, ...extraA },
    w: { id: 'w', displayName: 'w', status: 'running', sourceUrl: 'https://example.invalid/fake/app' },
  } }, null, 2));
}
const registryA = () => JSON.parse(fs.readFileSync(REGISTRY, 'utf-8')).instances.a;
const floorFile = () => (fs.existsSync(FLOOR) ? JSON.parse(fs.readFileSync(FLOOR, 'utf-8')) : null);

beforeEach(() => {
  Object.assign(pg, {
    sidecar: true, sidecarStarts: [], lateStart: '', ends: {}, shutdown: false, storeCorrupt: false, seed: null, exists: '1', existsFails: false, fenceFails: false,
    liftFails: false, dropFails: false, dumpCode: 0, restoreCode: 0, saveFails: false, clearFails: false, stopFails: {}, startFails: {},
    stopInOpFails: null, stopInOpNotRunning: false, throwLive: null, throwAt: null, restoreGate: null, at: {}, hooks: [], noticeAtDrop: undefined, floorAtDrop: null, volumeGone: false, showOn: false, switchWriteFails: null,
  });
  pg.events.length = 0;
  pg.sql.length = 0;
  pg.urls = { a: 'postgres://app:pw@bot-a-postgres/app', w: 'postgres://app:pw@bot-a-postgres:5432/app?sslmode=no-verify' };
  pg.live = { a: ['bot-a-app'], w: ['bot-w-app'] };
  resetClaimDb({ onRaise: () => pg.events.push('raise') });
  fenceOwners.clear();
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, 'old.dump'), 'dump');
  writeDumpMeta(DIR, 'old.dump');
  fleetBackup.clearClaimFloor('a');
  fleetBackup.dismissFleetRestoreError('a');
  writeRegistry();
  fs.mkdirSync(path.join(tmp.dir, 'bots', 'a'), { recursive: true });
});
afterAll(() => { fs.rmSync(tmp.dir, { recursive: true, force: true }); });

const at = (event: string) => pg.events.indexOf(event);
const restore = (file = 'old.dump') => fleetBackup.restoreFleetBackup('a', file);
const LIVE = { generation: 5, machine: 'old.example', since: '2026-10-20T10:00:00Z' };
const raisedTo = (g: number, machine = 'a') => `VALUES (true, '${machine}', ${g}, now())`;
const notice = () => registryA().fleetDb.switchNotice;

describe('S1, S4, S12, S16, S17: every restore raises the generation (D34)', () => {
  it('S1: an ordinary dump raises to max(live, restored) + 1 with this machine, and records not-owed first', async () => {
    claimDb.generation = LIVE;
    claimDb.restoredGeneration = { generation: 7, machine: 'x', since: null };
    const r = await restore();
    expect(r.success).toBe(true);
    expect(claimDb.genWrites).toHaveLength(1);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(8));
    expect(r.steps?.generation).toBe(8);
    expect(notice()).toEqual({ generation: 8, machine: 'a', since: null, state: 'not-owed' });
    const ev = claimDb.genEvents;
    expect(ev.indexOf('gen-restored')).toBeLessThan(ev.indexOf('switch:switchNotice'));
    expect(ev.indexOf('switch:switchNotice')).toBeLessThan(ev.indexOf('gen-write'));
  });
  it('S4: no live row: the floor counts, and with neither the write is generation 1', async () => {
    claimDb.restoreState = { pending: false, file: 'x.dump', generation: 4, machine: 'f', since: null };
    let r = await restore();
    expect(r.success).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(5));
    resetClaimDb({ onRaise: () => pg.events.push('raise') });
    r = await restore();
    expect(r.success).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(1));
    expect(r.steps?.generation).toBe(1);
  });
  it('S12: a retry over a partial database writes above the floor, not the partial row', async () => {
    claimDb.generation = { generation: 2, machine: 'partial', since: null };
    claimDb.restoreState = { pending: true, file: 'old.dump', generation: 6, machine: 'm', since: null };
    claimDb.restoredGeneration = { generation: 3, machine: 'x', since: null };
    const r = await restore();
    expect(r.success).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(7));
  });
  it('S16: the not-owed record stands at a generation the failed raise never reached; the notice and the fence stay', async () => {
    claimDb.generation = LIVE;
    claimDb.fail = 'genwrite';
    const r = await restore();
    expect(r.success).toBe(false);
    expect(notice()).toMatchObject({ generation: 6, state: 'not-owed' });
    expect(registryA().fleetRestoreError.text).toContain('the generation row could not be written back');
    expect(fenceOwners.has('bot-a-postgres')).toBe(true);
  });
  it('S17: the not-owed write throws: logged, and the raise goes on', async () => {
    claimDb.generation = LIVE;
    pg.switchWriteFails = 'EACCES: permission denied';
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = await restore();
    const logged = [...err.mock.calls, ...warn.mock.calls].map(c => String(c[0]));
    err.mockRestore();
    warn.mockRestore();
    expect(r.success).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(6));
    expect(logged).toContain('[Switch] a: the manager could not record that this restore owes no switch notice (EACCES: permission denied); the bot may post one for generation 6');
  });
});

describe('NM151: a restore while another main is recorded as the one that replaced this database', () => {
  const W = { machine: 'new.example', host: 'new.example', port: 5434, generation: 9, own: 5, since: null, at: '2026-10-29T10:00:00.000Z', cert: COPY_PEM };
  const SILENT = { kind: 'unreachable', reason: 'connection refused' };
  const accepts = (generation: number, receiveMark: boolean | null = false) => ({ kind: 'writable', systemId: '7', timeline: 1, gen: { generation, machine: 'new.example', since: null }, receiveMark });
  let peer: unknown = SILENT;
  const replacedMain = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    writeRegistry({ ...MAINTAINED, status: 'stopped', fleetLogin: { password: 'ownpass' }, fleetDb: { ...primary, password: 'pw', replacedBy: W, ...over }, ...extra });
    claimDb.generation = LIVE;
  };
  beforeEach(() => {
    peer = SILENT;
    vi.spyOn(fleetJoin, 'mainCertificate').mockResolvedValue({ ok: true, pem: COPY_PEM } as any);
    vi.spyOn(fleetJoin, 'ensureClientImage').mockResolvedValue(null);
    vi.spyOn(fleetJoin, 'peerProbe').mockImplementation((async () => peer) as any);
    replacedMain();
  });
  afterEach(() => vi.restoreAllMocks());
  const go = (replaced?: string, file = 'old.dump') => fleetBackup.restoreFleetBackup('a', file, replaced === undefined ? {} : { replaced });
  const yes = async (file = 'old.dump') => go((await go(undefined, file)).confirm!.text, file);
  const recorded = () => registryA().fleetDb.replacedBy;
  const ASK = (found: string, pushed = '', above = 9) => `new.example (new.example:5434) was recorded here on 2026-10-29 10:00 UTC as the main that replaced this database, with generation 9, and ${found}. Restore old.dump here only if new.example is lost for good: this machine is then the main again, above generation ${above}, with what this dump holds. What the bot saved on new.example that is not in this dump is lost if this machine goes on.${pushed} If new.example comes back, two machines may run the bot until its manager reads this database or you choose Off for the bot there. Restore old.dump?`;
  const SINCE = `. Another machine can have taken over from new.example since, with a higher generation. If one did, answer no and rejoin this machine as a copy with that machine's join code: a restore here makes a second main beside it, without what the bot saved there`;
  const NO_ANSWER = `it could not be read now: new.example did not answer${SINCE}`;

  it('that machine does not answer: one question names it, and nothing ran', async () => {
    expect(await go()).toMatchObject({ success: false, error: 'The dump old.dump was not restored, and nothing was changed: new.example is recorded here as the main that replaced this database', confirm: { kind: 'replaced', text: ASK(NO_ANSWER) } });
    expect(pg.events).toEqual([]);
    expect(claimDb.genEvents).toEqual([]);
    expect(recorded()).toMatchObject({ generation: 9 });
  });
  it('the yes: above the recorded generation, the record cleared after the fence, and a switch notice is owed', async () => {
    let atClear: any;
    pg.at.clear = () => { atClear = { record: recorded(), events: [...claimDb.genEvents] }; };
    const r = await yes();
    expect(r.success, r.error).toBe(true);
    expect(claimDb.genWrites).toHaveLength(1);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(10));
    expect(r.steps).toMatchObject({ generation: 10, replacedEnded: 'new.example' });
    expect(recorded()).toBeUndefined();
    expect(notice()).toBeUndefined();
    // The save that clears the notice ends the record too.
    expect(claimDb.genEvents).not.toContain('switch:replacedBy');
    expect(atClear.record).toMatchObject({ generation: 9 });
    expect(atClear.events).toContain('gen-write');
    expect(atClear.events).not.toContain('state-clear');
    expect(claimDb.genEvents).toContain('state-clear');
  });
  it('this database or the dump above the recorded generation: above that', async () => {
    claimDb.generation = { ...LIVE, generation: 12 };
    expect((await yes()).steps?.generation).toBe(13);
    replacedMain();
    claimDb.dropSeen = false;
    claimDb.restoredGeneration = { generation: 20, machine: 'x', since: null };
    expect((await yes()).steps?.generation).toBe(21);
  });
  it.each([
    ['accepts writes at the recorded generation', accepts(9), 'new.example (new.example:5434) replaced this database as the main and accepts writes now with generation 9'],
    ['accepts writes above it, its receive mark unread', accepts(11, null), 'new.example (new.example:5434) replaced this database as the main and accepts writes now with generation 11'],
    ['runs under a write fence', { kind: 'fenced', systemId: '7', reason: 'rejects' }, 'new.example (new.example:5434) replaced this database as the main, and its database runs there under a write fence (a restore or another step on new.example sets one)'],
  ])('that machine %s: refused, also with a yes to an earlier question', async (_n, answer, found) => {
    const asked = (await go()).confirm!.text;
    peer = answer;
    for (const said of [undefined, asked]) {
      const r = await go(said);
      expect(r).toMatchObject({ success: false, error: `${found}, so a restore here would make a second main; rejoin this machine as a copy instead. If the bot is to go on here all the same, stop the bot on new.example with "Also stop its database" ticked (if it is stopped already, stop its database on new.example), then restore again (nothing was changed)` });
      expect(r.confirm).toBeUndefined();
    }
    expect(pg.events).toEqual([]);
    expect(recorded()).toBeDefined();
  });
  it.each([
    ['is a copy of another main now', { ...accepts(11), kind: 'in-recovery' }, 'new.example is a live copy with generation 11 now, so another database can be the main'],
    ['is below the recorded generation', accepts(2), 'its database accepts writes with generation 2 now, below 9'],
    ['holds a push that did not finish', accepts(9, true), 'its database accepts writes with generation 9 now, but it is receiving a push, or holds one that did not finish'],
  ])('that machine %s: the question says so, and the restore goes above the higher of its generation and the recorded one', async (_n, answer, found) => {
    peer = answer;
    const top = Math.max(9, (answer as { gen: { generation: number } }).gen.generation);
    expect((await go()).confirm?.text).toBe(ASK(`${found}${SINCE}`, '', top));
    expect((await yes()).steps?.generation).toBe(top + 1);
  });
  it('the yes is bound to the question: another answer of that machine, or another record, asks again', async () => {
    const asked = (await go()).confirm!.text;
    peer = accepts(2);
    expect((await go(asked)).confirm?.text).toBe(ASK(`its database accepts writes with generation 2 now, below 9${SINCE}`));
    peer = SILENT;
    replacedMain({ replacedBy: { ...W, machine: 'third.example' } });
    expect((await go(asked)).confirm?.text).toMatch(/^third\.example \(new\.example:5434\) was recorded here/);
    expect(pg.events).toEqual([]);
  });
  it('beside a push into this database that did not finish: the question names the machine that pushed, and the restore goes above every generation and ends both records', async () => {
    replacedMain({ pushBroken: { at: '2026-10-28T09:00:00.000Z', safetyDump: 'pre-receive-x.dump', generation: 1 } });
    claimDb.generation = { ...LIVE, generation: 11 };
    expect((await go()).confirm?.text).toBe(ASK(NO_ANSWER, ' The machine whose push into this database did not finish is not on record here; it ran as the main, so what the bot saved there that is not in this dump is lost here too.'));
    const r = await yes();
    expect(r.success, r.error).toBe(true);
    expect(r.steps?.generation).toBe(12);
    expect(recorded()).toBeUndefined();
    expect(registryA().fleetDb.pushBroken).toBeUndefined();
  });
  it('a push that did not finish with no generation on record, and its database gone: the restore still goes on, above the recorded generation', async () => {
    replacedMain({ pushBroken: { at: '2026-10-28T09:00:00.000Z', safetyDump: 'pre-receive-x.dump' } });
    pg.exists = '0';
    claimDb.generation = null;
    const r = await yes();
    expect(r.success, r.error).toBe(true);
    expect(r.steps?.generation).toBe(10);
    expect(recorded()).toBeUndefined();
  });
  it('the notice and the fence of a restore that failed before: the next one is asked, lifts the fence and ends both', async () => {
    replacedMain({}, { fleetRestoreError: { file: 'prev.dump', text: 'Restore of prev.dump failed: x', at: '2026-10-28T10:00:00.000Z', doubt: true } });
    fenceOwners.set('bot-a-postgres', 'restore:1700000000000');
    expect((await yes()).success).toBe(true);
    expect(fenceOwners.has('bot-a-postgres')).toBe(false);
    expect(registryA().fleetRestoreError).toBeUndefined();
    expect(recorded()).toBeUndefined();
  });

  it('that machine is silent and another one took over from it: refused while that one answers as the main; once it is a copy the restore goes above it', async () => {
    replacedMain({ formerMain: { machine: 'third.example', host: 'third.example', port: 5436, code: fakeJoinCode({ host: 'third.example', port: 5436, machine: 'third.example' }), generation: 4 } });
    let third: unknown = { ...accepts(14), gen: { generation: 14, machine: 'third.example', since: null } };
    vi.mocked(fleetJoin.peerProbe).mockImplementation((async (_i: unknown, code: { host: string }) => (code.host === 'third.example' ? third : SILENT)) as any);
    const r = await go();
    expect(r.error).toBe("third.example (third.example:5436) accepts writes now with generation 14, not below the 9 of new.example, the main recorded here as the one that replaced this database, so a restore here would make a second main; rejoin this machine as a copy with third.example's join code instead. If the bot is to go on here all the same, stop the bot on third.example with \"Also stop its database\" ticked (if it is stopped already, stop its database on third.example), then restore again (nothing was changed)");
    expect(r.confirm).toBeUndefined();
    expect(pg.events).toEqual([]);
    expect(recorded()).toBeDefined();
    third = { ...accepts(14), kind: 'in-recovery' };
    expect((await go()).confirm?.text).toContain(' third.example (third.example:5436) is a live copy with generation 14, above the 9 of new.example, so another database can be the main.');
    expect((await yes()).steps?.generation).toBe(15);
  });

  const STAYS = '. new.example stays recorded as the main that replaced this database, and Running stays refused, until a restore ends without a notice or you dismiss the notice and press Keep this machine as the main';
  it('a restore that fails, or is cut, keeps the record; the next one asks again and goes above', async () => {
    pg.restoreCode = 1;
    expect((await yes()).success).toBe(false);
    expect(recorded()).toMatchObject({ generation: 9 });
    pg.restoreCode = 0;
    pg.exists = '0';
    claimDb.dropSeen = false;
    expect((await go()).confirm?.kind).toBe('replaced');
    const r = await yes();
    expect(r.success, r.error).toBe(true);
    expect(r.steps?.generation).toBe(10);
    expect(recorded()).toBeUndefined();
  });
  it('counts that could not be confirmed: raised, but the record stays, and the answer and the notice name Keep', async () => {
    claimDb.fail = 'counts';
    const r = await yes();
    expect(r.success).toBe(false);
    expect(r.error).toContain(`or dismiss the notice to keep the restored data${STAYS}`);
    expect(registryA().fleetRestoreError.text).toContain(`or dismiss this notice to keep the restored data${STAYS}`);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(10));
    expect(recorded()).toMatchObject({ generation: 9 });
    expect(r.steps?.replacedEnded).toBeUndefined();
    expect(await fleetBackup.dismissRestoreNotice('a', registryA().fleetRestoreError.at)).toEqual({ dismissed: true });
    const { keepRefusal } = await import('../../src/instance/fleetSwitch');
    expect(keepRefusal('a')).toBeNull();
  });
  it.each([['counts that match', null], ['counts that could not be read', 'counts']] as const)('a fence that did not lift, %s: the record stays, and both texts say so', async (_n, fail) => {
    claimDb.fail = fail;
    pg.liftFails = true;
    const r = await yes();
    expect(r.success).toBe(false);
    expect(r.error).toContain(STAYS);
    expect(registryA().fleetRestoreError.text).toContain(STAYS);
    expect(recorded()).toBeDefined();
  });
  it('a notice that could not be cleared: the record stays, and the warning says so', async () => {
    pg.clearFails = true;
    const r = await yes();
    expect(r).toMatchObject({ success: true, warning: `the notice that this restore had not finished could not be cleared (dismiss it on the Database screen)${STAYS}` });
    expect(recorded()).toBeDefined();
  });
  it('the save that ends the record is the one that clears the notice: refused, both stay, and the warning is that of the notice, which names Keep', async () => {
    const asked = (await go()).confirm!.text;
    pg.clearFails = true;
    const r = await go(asked);
    expect(r).toMatchObject({ success: true, warning: `the notice that this restore had not finished could not be cleared (dismiss it on the Database screen)${STAYS}` });
    expect(STAYS).toContain('press Keep this machine as the main');
    expect(r.steps?.replacedEnded).toBeUndefined();
    expect(recorded()).toBeDefined();
    expect(registryA().fleetRestoreError).toMatchObject({ file: 'old.dump' });
    expect(claimDb.genEvents).not.toContain('switch:replacedBy');
  });
  it('a database that no other one replaced asks nothing and reads no other machine', async () => {
    writeRegistry();
    expect((await restore()).success).toBe(true);
    expect(fleetJoin.peerProbe).not.toHaveBeenCalled();
  });
});

describe('S2, S3, S5 to S11, S13 to S15: the rest of the restore lane', () => {
  const MOVED = 'moved-2026-10-30T10-00-00-000Z.dump';
  const withA = (fleet: Record<string, unknown>, extra: Record<string, unknown> = MAINTAINED) => writeRegistry({ ...extra, fleetDb: { ...primary, ...fleet } });
  const PRIOR = { file: 'prev.dump', text: 'Restore of prev.dump failed: the copy was cut' };
  const PENDING = { pending: true, file: 'prev.dump', generation: 4, machine: 'm', since: null };

  it('S2, S7: a moved- file raises above both rows, cuts the addresses and the handover rows, and leaves the notice owed', async () => {
    fs.writeFileSync(path.join(DIR, MOVED), 'dump');
    claimDb.generation = LIVE;
    claimDb.restoredGeneration = { generation: 9, machine: 'other.example', since: null };
    const r = await restore(MOVED);
    expect(r.success).toBe(true);
    expect(r.steps?.generation).toBe(10);
    expect(claimDb.genWrites).toHaveLength(1);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(10));
    expect(claimDb.genWrites[0]).toContain('DELETE FROM smdb_manager.handover;');
    expect(claimDb.genWrites[0]).toContain("EXECUTE format('DELETE FROM smdb_manager.addresses')");
    expect(notice()).toBeUndefined();
    const { noticeDue } = await import('../../src/instance/fleetSwitch');
    expect(noticeDue({ generation: 10, machine: 'a', since: null }, notice(), Date.now(), true)).toBe(true);
  });

  it('S3: the generation read fails: RS-GEN, the fence lifted, the prior notice put back, pending as it was, no drop', async () => {
    withA({}, { ...MAINTAINED, fleetRestoreError: PRIOR });
    claimDb.generation = LIVE;
    claimDb.restoreState = { ...PENDING };
    claimDb.fail = 'gen';
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.error).toBe("Could not read the database's generation before the restore, so the restore was refused; only the database's own settings and its grants to dbm_meta and dbm_work were reset (its connection limit, its template and connection flags, its database-level settings and those grants): ERROR:  connection reset by peer");
    expect(claimDb.dropSeen).toBe(false);
    expect(claimDb.genEvents).not.toContain('state-upsert');
    expect(claimDb.restoreState).toEqual(PENDING);
    expect(fenceOwners.has('bot-a-postgres')).toBe(false);
    expect(registryA().fleetRestoreError).toMatchObject(PRIOR);
  });

  it('S5: the raise fails: RS-GENWRITE through setRestoreError and keepFenced, pending stays', async () => {
    claimDb.generation = LIVE;
    claimDb.fail = 'genwrite';
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^The dump was restored, but the generation row could not be written back \(ERROR: {2}cannot execute INSERT in a read-only transaction\)\. The write fence stays on, the bot stays in maintenance, and the other stopped instances stay stopped \(w\), so nothing writes to a database that may be missing or partial; the database is READ-ONLY and no longer refuses connections; with the bot in Maintenance or Off, restore a dump again: the pre-restore dump .*\.dump holds the database as it was$/);
    expect(registryA().fleetRestoreError.text).toMatch(/^Restore of old\.dump failed: the generation row could not be written back \(ERROR: {2}cannot execute INSERT in a read-only transaction\)\. Bots may take another database of this bot for the main while this one shows the dump's older generation, so the write fence stays on \(the pre-restore dump is pre-restore-.*\.dump\); restore a dump again before the bot relies on it/);
    expect(claimDb.restoreState?.pending).toBe(true);
    expect(claimDb.genEvents).not.toContain('state-clear');
    expect(fenceOwners.has('bot-a-postgres')).toBe(true);
  });

  const HANDOVER = { mode: 'stream', phase: 'waiting', at: '2026-10-29T10:00:00.000Z', slot: 'slot_c', machine: 'copy.example' };
  const RECEIVE = { startedAt: '2026-10-29T10:00:00.000Z', expiresAt: '2026-10-29T11:00:00.000Z', safetyDump: 'pre-receive.dump' };
  const REPLACED = { machine: 'new.example', host: 'new.example', port: 5434, generation: 9, own: 5, since: null, at: '2026-10-29T10:00:00.000Z' };
  it.each([
    ['S6 receive', { receive: RECEIVE }, 'This database is waiting to receive a main pushed from another machine; Stop receiving before restoring a dump (nothing was changed)'],
    ['S9 handover stream, waiting, with an address', { handover: { ...HANDOVER, host: 'copy.example', port: 5434, cert: 'x' } }, 'A move of this database is recorded (a hand-over to copy.example); Cancel it on the Database screen before restoring a dump (nothing was changed)'],
    ['S9 (NM41) handover stream, waiting, no address', { handover: HANDOVER }, "This machine's hand-over of its main database to copy.example did not finish, and copy.example has no address for other machines; a restore is refused while the hand-over is recorded: Hand over again finishes it while copy.example's copy streams from this database, and Cancel the hand-over, the move back (Receive a main here, then Push the main in copy.example's manager) or Run the main here again (if copy.example is lost for good) ends it (nothing was changed)"],
    ['S9 handover push, done', { handover: { ...HANDOVER, mode: 'push', phase: 'done' } }, 'A move of this database is recorded (a push to copy.example); Cancel it on the Database screen before restoring a dump (nothing was changed)'],
    ['S9 handover file', { handover: { mode: 'file', phase: 'done', at: '2026-10-29T10:00:00.000Z', file: 'moved-x.dump' } }, 'A move of this database is recorded (a backup made for a move); Cancel it on the Database screen before restoring a dump (nothing was changed)'],
    ['S9 (NM41) handover stream, stopped, no address', { handover: { ...HANDOVER, phase: 'stopped' } }, "This machine handed its main database to copy.example, which has no address for other machines; a restore is refused while the hand-over is recorded: the move back (Receive a main here, then Push the main in copy.example's manager), a Cancel the hand-over that copy.example's copy receives, or Run the main here again (if copy.example is lost for good) ends it (nothing was changed)"],
    ['S9 (NM41) the same beside a push that did not finish', { handover: { ...HANDOVER, phase: 'stopped' }, pushBroken: { at: '2026-10-29T10:00:00.000Z', safetyDump: 'pre-receive.dump' } }, "This machine handed its main database to copy.example, which has no address for other machines; a restore is refused while the hand-over is recorded: the move back (Receive a main here, then Push the main in copy.example's manager) or Run the main here again (if copy.example is lost for good; it restores the dump pre-receive.dump first) ends it (nothing was changed)"],
    ['S9 (NM41) handover stream, stopped, with an address', { handover: { ...HANDOVER, phase: 'stopped', host: 'copy.example', port: 5434, cert: 'x' } }, 'A move of this database is recorded (a hand-over to copy.example); Cancel it on the Database screen before restoring a dump (nothing was changed)'],
  ])('%s: refused at admission, nothing run', async (_n, fleet, text) => {
    withA(fleet);
    const r = await restore();
    expect(r).toMatchObject({ success: false, error: text });
    expect(pg.events).toEqual([]);
    expect(claimDb.genEvents).toEqual([]);
  });

  it.each(['handover', 'takeover', 'receive', 'push', 'move-out', 'keep-main'])('S11: a switch lane holding %s: NM4 busy text', async (op) => {
    const r = await containerManager.withExternalBotOp('a', op, () => restore());
    expect(r).toMatchObject({ success: false, error: `Operation '${op}' is running on this bot; wait for it before restoring a dump (nothing was changed)` });
    expect(pg.events).toEqual([]);
  });

  it('S8: the restore record upsert fails: RS-STATE, no drop, the fence lifted', async () => {
    claimDb.generation = LIVE;
    claimDb.fail = 'state';
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.error).toBe("The database's generation could not be kept before the drop, so the restore was refused; only the database's own settings and its grants to dbm_meta and dbm_work were reset (its connection limit, its template and connection flags, its database-level settings and those grants): ERROR:  could not write to file");
    expect(claimDb.dropSeen).toBe(false);
    expect(claimDb.genWrites).toEqual([]);
    expect(fenceOwners.has('bot-a-postgres')).toBe(false);
  });

  it('S13: a clean end clears pending; a failed clear is logged and the restore still succeeds', async () => {
    claimDb.generation = LIVE;
    let r = await restore();
    expect(r.success).toBe(true);
    expect(claimDb.genEvents.at(-1)).toBe('state-clear');
    expect(claimDb.restoreState?.pending).toBe(false);
    resetClaimDb({ onRaise: () => pg.events.push('raise'), generation: LIVE, fail: 'clear' });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    r = await restore();
    const logged = err.mock.calls.map(c => String(c[0]));
    err.mockRestore();
    expect(r.success).toBe(true);
    expect(claimDb.restoreState?.pending).toBe(true);
    expect(logged).toContain("[FleetBackup] Could not mark the restore of old.dump finished for a's copies (ERROR:  connection reset by peer); the switch check marks it within a minute");
  });

  it('S14: the notice clear fails: pending stays', async () => {
    claimDb.generation = LIVE;
    pg.clearFails = true;
    const r = await restore();
    expect(r.success).toBe(true);
    expect(claimDb.genEvents).not.toContain('state-clear');
    expect(claimDb.restoreState?.pending).toBe(true);
  });
  it('S14: the lift is not lifted: pending stays while the notice stands', async () => {
    claimDb.generation = LIVE;
    pg.liftFails = true;
    const r = await restore();
    expect(r.success).toBe(false);
    expect(registryA().fleetRestoreError).toBeTruthy();
    expect(claimDb.genEvents).not.toContain('state-clear');
    expect(claimDb.restoreState?.pending).toBe(true);
  });

  it.each([
    ['handover', { handover: { ...HANDOVER, host: 'copy.example', port: 5434, cert: 'x' } }, 'cancel the move, then run a restore again with the bot in Maintenance or Off to retry the lift'],
    ['handover that did not finish, to a copy with no address,', { handover: HANDOVER }, 'cancel the hand-over, move the main back, or press Run the main here again, then run a restore again with the bot in Maintenance or Off to retry the lift'],
    ['handover to a copy with no address', { handover: { ...HANDOVER, phase: 'stopped' } }, 'move the main back, or press Run the main here again, then run a restore again with the bot in Maintenance or Off to retry the lift'],
    ['receive', { receive: RECEIVE }, 'stop receiving, then run a restore again with the bot in Maintenance or Off to retry the lift'],
    ['replacedBy', { replacedBy: REPLACED }, 'running a restore again with the bot in Maintenance or Off retries the lift'],
  ])('S15: a stuck restore fence under a %s mark names RS-STEP', async (_n, fleet, step) => {
    withA(fleet);
    pg.showOn = true;
    fenceOwners.set('bot-a-postgres', 'restore:1700000000000');
    vi.resetModules();
    const fb = await import('../../src/instance/fleetBackup');
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as unknown as typeof setInterval);
    fb.startFleetBackupScheduler();
    spy.mockRestore();
    fb.stopFleetBackupScheduler();
    await vi.waitFor(() => expect(fb.getFleetFenceStuck('a')).not.toBeNull(), TEST_WAIT_MS);
    expect(fb.getFleetFenceStuck('a')).toBe(`The database is READ-ONLY (a write fence was not lifted); whether a restart clears it could not be confirmed (its saved configuration could not be read); it belongs to a restore (started 2023-11-14 22:13 UTC), and ${step}`);
  });
});

describe('S18 to S20: the copies of a moved- restore, and an unfinished push (D49, D42)', () => {
  const MOVED = 'moved-2026-10-30T11-00-00-000Z.dump';
  const ROW = { host: 'copy.example', port: 5434, slot: 'slot_c', cert: COPY_PEM, machine: 'copy.example' };
  it('S18: a moved- file reads this machine\'s copies before the drop and writes them back after the cut', async () => {
    fs.writeFileSync(path.join(DIR, MOVED), 'dump');
    claimDb.generation = LIVE;
    claimDb.ownCopies = JSON.stringify([ROW]);
    const r = await restore(MOVED);
    expect(r.success).toBe(true);
    expect(claimDb.genEvents.indexOf('own-copies')).toBeGreaterThanOrEqual(0);
    expect(claimDb.genEvents.indexOf('own-copies')).toBeLessThan(claimDb.genEvents.indexOf('state-upsert'));
    const write = claimDb.genWrites[0];
    const cut = write.indexOf("EXECUTE format('DELETE FROM smdb_manager.addresses");
    const back = write.indexOf("INSERT INTO smdb_manager.addresses (host, port, slot, cert, machine) SELECT 'copy.example', 5434, 'slot_c'");
    expect(cut).toBeGreaterThanOrEqual(0);
    expect(back).toBeGreaterThan(cut);
    expect(write.slice(back)).toContain("WHERE EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = 'slot_c') ON CONFLICT (host, port) DO NOTHING;");
  });
  it('S18: an ordinary file reads no copies', async () => {
    claimDb.generation = LIVE;
    expect((await restore()).success).toBe(true);
    expect(claimDb.genEvents).not.toContain('own-copies');
  });
  it('S19: the read fails: logged, and the restore goes on without the rows', async () => {
    fs.writeFileSync(path.join(DIR, MOVED), 'dump');
    claimDb.generation = LIVE;
    claimDb.fail = 'owncopies';
    const seen: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation((m: unknown) => { seen.push(String(m)); });
    const r = await restore(MOVED);
    warn.mockRestore();
    expect(r.success).toBe(true);
    expect(seen).toContain("[Switch] a: this machine's copies could not be read before the restore (ERROR:  connection reset by peer); they register again within an hour");
    expect(claimDb.genWrites[0]).not.toContain('INSERT INTO smdb_manager.addresses (host, port, slot, cert, machine) SELECT');
  });
  it('S20: a restore that ends lifted clears pushBroken', async () => {
    writeRegistry({ ...MAINTAINED, fleetDb: { ...primary, pushBroken: { at: '2026-10-30T09:00:00.000Z', safetyDump: 'pre-receive-x.dump', generation: 1 } } });
    claimDb.generation = LIVE;
    const r = await restore();
    expect(r.success).toBe(true);
    expect(registryA().fleetDb.pushBroken).toBeUndefined();
  });
  const BROKEN = () => writeRegistry({ ...MAINTAINED, fleetDb: { ...primary, pushBroken: { at: '2026-10-30T09:00:00.000Z', safetyDump: 'pre-receive-x.dump', generation: 1 } } });
  it('S23 (D62): after the pushBroken clear is saved, the receive mark is removed with no id, on postgres', async () => {
    BROKEN();
    claimDb.generation = LIVE;
    expect((await restore()).success).toBe(true);
    const ev = claimDb.genEvents;
    expect(ev).toContain('state-clear');
    expect(ev.indexOf('mark-clear')).toBeGreaterThan(ev.indexOf('state-clear'));
    expect(claimDb.markClears).toHaveLength(1);
    expect(claimDb.markClears[0]).toContain("to_regclass('smdb_manager.receive_mark')");
    expect(claimDb.markClears[0]).toContain('-d postgres');
    expect(claimDb.markClears[0]).not.toContain('WHERE');
  });
  it('S23: no pushBroken stood: no removal', async () => {
    claimDb.generation = LIVE;
    expect((await restore()).success).toBe(true);
    expect(claimDb.genEvents).not.toContain('mark-clear');
  });
  it('S23: the save that ends pushBroken with the notice threw: no removal', async () => {
    BROKEN();
    claimDb.generation = LIVE;
    pg.clearFails = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await restore();
    err.mockRestore();
    expect(registryA().fleetDb.pushBroken).toBeDefined();
    expect(claimDb.genEvents).not.toContain('switch:pushBroken');
    expect(claimDb.genEvents).not.toContain('mark-clear');
  });
  it('S23: the removal fails: RS-LOG-MARK, the restore stands', async () => {
    BROKEN();
    claimDb.generation = LIVE;
    claimDb.fail = 'markclear';
    const seen: string[] = [];
    const err = vi.spyOn(console, 'error').mockImplementation((m: unknown) => { seen.push(String(m)); });
    const r = await restore();
    err.mockRestore();
    expect(r.success).toBe(true);
    expect(seen).toContain("[Switch] a: the restore finished, but the mark that tells this database's copies a push did not finish could not be removed (ERROR:  connection reset by peer); the switch check removes it within a minute");
    expect(registryA().fleetDb.pushBroken).toBeUndefined();
  });
});

describe('NM169: a restore after a push that did not finish stays below the machine that kept the main', () => {
  const SAFETY = 'pre-receive-x.dump';
  const MOVED = 'moved-2026-10-30T13-00-00-000Z.dump';
  const PUSHED = { generation: 2, machine: 'win.example', since: '2026-10-30T09:00:00Z' };
  const row = (generation: number) => ({ generation, machine: 'a', since: null });
  /** The push left this machine with the main's generation 2; before it began to receive, this database was at `before`. */
  const broken = (before: number | undefined, over: Record<string, unknown> = {}) => {
    writeRegistry({ ...MAINTAINED, fleetDb: { ...primary, pushBroken: { at: '2026-10-30T09:00:00.000Z', safetyDump: SAFETY, ...(before === undefined ? {} : { generation: before }) }, ...over } });
    claimDb.generation = PUSHED;
    for (const f of [SAFETY, MOVED]) {
      fs.writeFileSync(path.join(DIR, f), 'dump');
      writeDumpMeta(DIR, f);
    }
  };
  const metaOf = (file: string) => JSON.parse(fs.readFileSync(path.join(DIR, `${file}.json`), 'utf-8'));

  it.each([
    ['the pre-receive dump of a database at 1', 1, 1, SAFETY, 1],
    ['the pre-receive dump of a database without a generation row', 0, null, SAFETY, 1],
    ['an older dump, below the generation from before the push', 5, 3, 'old.dump', 5],
  ] as Array<[string, number, number | null, string, number]>)('%s: written at the generation from before the push, not above the pushed one', async (_n, before, restored, file, want) => {
    broken(before);
    claimDb.restoredGeneration = restored === null ? null : row(restored);
    const r = await restore(file);
    expect(r.success, r.error).toBe(true);
    expect(claimDb.genWrites).toHaveLength(1);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(want));
    expect(r.steps?.generation).toBe(want);
    expect(notice()).toEqual({ generation: want, machine: 'a', since: null, state: 'not-owed' });
    expect(claimDb.restoreState?.generation).toBe(want);
    expect(registryA().fleetDb.pushBroken).toBeUndefined();
    expect(claimDb.markClears).toHaveLength(1);
  });

  it('the pushed row does not read: refused before the drop, and the push stays recorded', async () => {
    broken(1);
    claimDb.fail = 'gen';
    const r = await restore(SAFETY);
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/^Could not read the database's generation before the restore, so the restore was refused; /) });
    expect(claimDb.dropSeen).toBe(false);
    expect(claimDb.genEvents).not.toContain('state-upsert');
    expect(registryA().fleetDb.pushBroken).toMatchObject({ generation: 1 });
  });

  it('a push that broke off before the manager\'s tables left no row: the undo goes on, and the record keeps the generation from before the push', async () => {
    broken(5);
    claimDb.generation = null;
    claimDb.restoredGeneration = row(3);
    pg.restoreCode = 1;
    expect((await restore(SAFETY)).success).toBe(false);
    expect(claimDb.restoreState).toMatchObject({ generation: 5, machine: 'a' });
    pg.restoreCode = 0;
    claimDb.dropSeen = false;
    const r = await restore(SAFETY);
    expect(r.success, r.error).toBe(true);
    expect(r.steps?.generation).toBe(5);
  });

  it.each([['left no row', '1'], ['left no database', '0']])('over a push that %s a moved- dump goes above the generation from before the push, not only above its own', async (_n, exists) => {
    broken(5);
    pg.exists = exists;
    claimDb.generation = null;
    claimDb.restoredGeneration = row(3);
    const r = await restore(MOVED);
    expect(r.success, r.error).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(6));
  });

  it('a retry over the database the first try dropped writes the same generation', async () => {
    broken(1);
    claimDb.restoredGeneration = row(1);
    pg.restoreCode = 1;
    expect((await restore(SAFETY)).success).toBe(false);
    expect(registryA().fleetDb.pushBroken).toMatchObject({ generation: 1 });
    pg.restoreCode = 0;
    pg.exists = '0';
    claimDb.dropSeen = false;
    const r = await restore(SAFETY);
    expect(r.success, r.error).toBe(true);
    expect(claimDb.genWrites.map(w => /VALUES \(true, 'a', (\d+), now\(\)\)/.exec(w)?.[1])).toEqual(['1']);
  });

  it('a dump above the generation from before the push is no earlier state of this database, and raises as any restore', async () => {
    broken(1);
    claimDb.restoredGeneration = row(4);
    expect((await restore()).steps?.generation).toBe(5);
  });

  it('such a dump below the pushed generation is raised above itself alone, not above the pushed one', async () => {
    broken(1);
    claimDb.generation = { ...PUSHED, generation: 6 };
    claimDb.restoredGeneration = row(3);
    const r = await restore();
    expect(r.success, r.error).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(4));
    expect(claimDb.restoreState).toMatchObject({ generation: 4, machine: 'a' });
  });

  it('a moved- dump makes this machine the main: above the pushed row too', async () => {
    broken(1);
    claimDb.restoredGeneration = row(1);
    const r = await restore(MOVED);
    expect(r.success, r.error).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(3));
  });

  /** What this machine's own check compares with the other main: the higher of its row and the restore record's floor. */
  const ownAfter = (r: Awaited<ReturnType<typeof restore>>) => Math.max(r.steps?.generation ?? 0, claimDb.restoreState?.generation ?? 0);
  it.each([
    ['a moved- restore', {}, () => restore(MOVED)],
    ['the lane of Run the main here again', { handover: { mode: 'stream', phase: 'stopped', at: '2026-10-29T10:00:00.000Z', slot: 'slot_c', machine: 'win.example', generation: 2 } }, () => containerManager.withExternalBotOp('a', 'run-again', () => fleetBackup.restoreUnderLane('a', SAFETY, 'run-again'))],
  ])('%s that failed first kept the pushed generation as the floor: the undo lowers it, so this machine reads itself at 1', async (_n, db, first) => {
    broken(1, db);
    claimDb.restoredGeneration = row(1);
    pg.restoreCode = 1;
    expect((await first()).success).toBe(false);
    expect(claimDb.restoreState).toMatchObject({ generation: 2, machine: 'win.example' });
    containerManager.updateInstanceFleetDbSwitch('a', { handover: null });
    pg.restoreCode = 0;
    pg.exists = '0';
    claimDb.dropSeen = false;
    const r = await restore(SAFETY);
    expect(r.success, r.error).toBe(true);
    expect(claimDb.restoreState).toMatchObject({ generation: 1, machine: 'a', pending: false });
    expect(ownAfter(r)).toBe(1);
  });

  const KEPT_FLOOR = { pending: false, file: 'x.dump', ...PUSHED };
  it('a floor that could not be lowered: the push stays recorded, the answer says so, and the next restore ends it', async () => {
    broken(1);
    claimDb.restoredGeneration = row(1);
    claimDb.restoreState = { ...KEPT_FLOOR };
    claimDb.fail = 'lower';
    const r = await restore(SAFETY);
    expect(r.success, r.error).toBe(true);
    expect(r.warning).toBe(`the push that did not finish stays recorded (the generation kept with the restore record could not be lowered to 1: ERROR:  connection reset by peer), so Running stays refused: restore ${SAFETY} again`);
    expect(registryA().fleetDb.pushBroken).toMatchObject({ generation: 1 });
    expect(claimDb.markClears).toEqual([]);
    claimDb.fail = null;
    claimDb.dropSeen = false;
    const again = await restore(SAFETY);
    expect(again.success && again.warning).toBeUndefined();
    expect(registryA().fleetDb.pushBroken).toBeUndefined();
    expect(claimDb.restoreState).toMatchObject({ generation: 1 });
  });

  it.each([
    ['the first restore here', null],
    ['after an earlier one that kept the pushed floor', KEPT_FLOOR],
  ])('an undo that failed after it wrote its row (%s) keeps the pushed floor, so a moved- restore after it goes above the pushed generation', async (_n, kept) => {
    broken(1);
    claimDb.restoredGeneration = row(1);
    claimDb.restoreState = kept && { ...kept };
    pg.at.pg_restore = () => { pg.live.w = ['bot-w-app']; };
    const r = await restore(SAFETY);
    expect(r.success).toBe(false);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(1));
    expect(registryA().fleetDb.pushBroken).toMatchObject({ generation: 1 });
    expect(claimDb.restoreState).toMatchObject({ generation: 2 });
    pg.at = {};
    pg.live.w = [];
    claimDb.generation = row(1);
    claimDb.dropSeen = false;
    const moved = await restore(MOVED);
    expect(moved.success, moved.error).toBe(true);
    expect(claimDb.genWrites[1]).toMatch(raisedTo(3));
  });

  describe('the notice of an undo whose counts could not be confirmed', () => {
    const doubtful = async () => {
      broken(1);
      claimDb.restoredGeneration = row(1);
      claimDb.restoreState = { ...KEPT_FLOOR };
      claimDb.fail = 'counts';
      expect((await restore(SAFETY)).success).toBe(false);
      claimDb.fail = null;
      expect(registryA().fleetRestoreError.text).toContain('or dismiss this notice to keep the restored data');
      expect(registryA().fleetDb.pushBroken).toMatchObject({ generation: 1 });
      expect(claimDb.restoreState).toMatchObject({ generation: 2 });
      expect(claimDb.markClears).toEqual([]);
      return registryA().fleetRestoreError.at as string;
    };
    it('dismissed, the restored data is kept and the push ends as after a clean restore: floor, record and mark', async () => {
      const shown = await doubtful();
      expect(await fleetBackup.dismissRestoreNotice('a', 'another time')).toMatchObject({ dismissed: false });
      expect(registryA().fleetDb.pushBroken).toBeDefined();
      expect(await fleetBackup.dismissRestoreNotice('a', shown)).toEqual({ dismissed: true });
      expect(registryA().fleetRestoreError).toBeUndefined();
      expect(registryA().fleetDb.pushBroken).toBeUndefined();
      expect(claimDb.restoreState).toMatchObject({ generation: 1, machine: 'a' });
      expect(claimDb.markClears).toHaveLength(1);
      expect(containerManager.isBotBusy('a')).toBeNull();
    });
    it('the push could not be ended: the notice and the push both stay, and the answer says why', async () => {
      const shown = await doubtful();
      claimDb.fail = 'lower';
      expect(await fleetBackup.dismissRestoreNotice('a', shown)).toEqual({ dismissed: false, error: 'The notice was kept, because the record of the push that did not finish could not be ended (the generation kept with the restore record could not be lowered to 1: ERROR:  connection reset by peer), and Running stays refused while it stands; start the database if it is stopped, then dismiss the notice again' });
      expect(registryA().fleetRestoreError).toBeDefined();
      expect(registryA().fleetDb.pushBroken).toBeDefined();
      expect(claimDb.markClears).toEqual([]);
    });
    it('an operation on the bot: refused, and nothing is ended', async () => {
      const shown = await doubtful();
      const r = await containerManager.withExternalBotOp('a', 'receive', () => fleetBackup.dismissRestoreNotice('a', shown));
      expect(r).toEqual({ dismissed: false, error: "Operation 'receive' is running on this bot; dismiss the restore notice when it ends" });
      expect(registryA().fleetDb.pushBroken).toBeDefined();
    });
    it('the notice of a restore that failed keeps no data: dismissed, the push stays recorded', async () => {
      broken(1);
      pg.restoreCode = 1;
      expect((await restore(SAFETY)).success).toBe(false);
      expect(await fleetBackup.dismissRestoreNotice('a', registryA().fleetRestoreError.at)).toEqual({ dismissed: true });
      expect(registryA().fleetDb.pushBroken).toMatchObject({ generation: 1 });
      expect(claimDb.markClears).toEqual([]);
    });
    it.each([['counts that match', null], ['counts that could not be read', 'counts']] as const)('a fence that did not lift, %s: the notice carries the push to end when it names the dismissal', async (_n, fail) => {
      broken(1);
      claimDb.restoredGeneration = row(1);
      claimDb.fail = fail;
      pg.liftFails = true;
      expect((await restore(SAFETY)).success).toBe(false);
      const { text, pushUndone } = registryA().fleetRestoreError;
      expect(text).toMatch(/dismiss this notice/);
      expect(pushUndone).toBe(1);
      expect(registryA().fleetDb.pushBroken).toBeDefined();
    });
    const STILL = 'the notice of this restore could not be cleared, so the push that did not finish is still recorded and Running stays refused: dismiss the notice on the Database screen, which keeps the restored data and ends the record of that push';
    it.each([
      ['saved in the registry', false, STILL],
      ['held in memory only', true, `${STILL}. The notice is not saved: once the manager restarts, a dismissal no longer ends that record, so restore ${SAFETY} again then`],
    ])('a clean undo whose notice could not be cleared (%s): the answer says so, and the dismissal ends the push and removes the mark', async (_n, unsaved, warning) => {
      broken(1);
      claimDb.restoredGeneration = row(1);
      pg.clearFails = true;
      pg.at.clear = () => { pg.saveFails = unsaved; };
      const r = await restore(SAFETY);
      expect(r).toMatchObject({ success: true, warning });
      expect(registryA().fleetDb.pushBroken).toMatchObject({ generation: 1 });
      expect(claimDb.markClears).toEqual([]);
      const said = `Restore of ${SAFETY} finished, but its notice could not be cleared, so the push that did not finish is still recorded and Running is refused. Dismiss this notice to keep the restored data and end the record of that push`;
      expect(fleetBackup.getFleetRestoreError('a')).toBe(unsaved ? `${said} (this notice is not saved and a manager restart drops it)` : said);
      if (unsaved) expect(registryA().fleetRestoreError).not.toHaveProperty('pushUndone');
      else expect(registryA().fleetRestoreError).toMatchObject({ text: said, doubt: false, pushUndone: 1 });
      Object.assign(pg, { clearFails: false, saveFails: false, at: {} });
      const shown = fleetBackup.fleetBackupStatus(containerManager.getBot('a')!).restoreErrorAt!;
      expect(await fleetBackup.dismissRestoreNotice('a', shown)).toEqual({ dismissed: true });
      expect(registryA().fleetDb.pushBroken).toBeUndefined();
      expect(registryA().fleetRestoreError).toBeUndefined();
      expect(claimDb.restoreState).toMatchObject({ generation: 1, machine: 'a' });
      expect(claimDb.markClears).toHaveLength(1);
    });
    it('without an unfinished push the notice carries nothing to end', async () => {
      claimDb.fail = 'counts';
      expect((await restore()).success).toBe(false);
      expect(registryA().fleetRestoreError).not.toHaveProperty('pushUndone');
      expect(await fleetBackup.dismissRestoreNotice('a', registryA().fleetRestoreError.at)).toEqual({ dismissed: true });
    });
  });

  it('the lane of Run the main here again keeps its rule: above the pushed row', async () => {
    broken(1, { handover: { mode: 'stream', phase: 'stopped', at: '2026-10-29T10:00:00.000Z', slot: 'slot_c', machine: 'win.example', generation: 2 } });
    claimDb.restoredGeneration = row(1);
    const r = await containerManager.withExternalBotOp('a', 'run-again', () => fleetBackup.restoreUnderLane('a', SAFETY, 'run-again'));
    expect(r.success, r.error).toBe(true);
    expect(claimDb.genWrites[0]).toMatch(raisedTo(3));
  });

  it.each([
    ['runs with 0 restarts', {}, '. Press Run the main here again in a few minutes', true],
    ['restarts', { restarting: true, restarts: 3, exit: 1 }, '', undefined],
  ])('NM179: on that lane a database that does not come up in time and %s: only its own button is named', async (_n, ends, tail, saysAgain) => {
    broken(1, { handover: { mode: 'stream', phase: 'stopped', at: '2026-10-29T10:00:00.000Z', slot: 'slot_c', machine: 'win.example', generation: 2 } });
    Object.assign(pg, { sidecar: false, sidecarStarts: [false], lateStart: containerManager.DB_START_LATE, ends });
    const r = await containerManager.withExternalBotOp('a', 'run-again', () => fleetBackup.restoreUnderLane('a', SAFETY, 'run-again'));
    expect(r.error).toBe(`Could not start the database for the restore: ${containerManager.DB_START_LATE}${tail}`);
    expect(r.saysAgain).toBe(saysAgain);
    expect(pg.events).toEqual(['sidecar-up']);
  });

  it('the generation from before the push is not on record: refused with nothing run', async () => {
    broken(undefined);
    const r = await restore(SAFETY);
    expect(r).toMatchObject({ success: false, error: "A push into this database did not finish, and the generation this database had before it is not on record, so the manager can't confirm that a restore leaves this machine below the one that kept the main; press Receive a main again so that machine can push again (nothing was changed)" });
    expect(pg.events).toEqual([]);
  });

  it('the safety dump of such a restore holds the unfinished push, is marked so, and is refused, also once the push is no longer recorded', async () => {
    broken(1);
    claimDb.restoredGeneration = row(1);
    const pre = (await restore(SAFETY)).steps!.preRestoreDump!;
    expect(pre).toMatch(/^pre-restore-/);
    expect(metaOf(pre).unfinishedPush).toBe(true);
    pg.events.length = 0;
    const refused = `The dump ${pre} was taken while this database waited for a push or held one that did not finish, so the manager can't confirm that it holds the bot's whole data and the restore was refused (nothing was changed); restore another dump`;
    expect(registryA().fleetDb.pushBroken).toBeUndefined();
    expect(await restore(pre)).toMatchObject({ success: false, error: refused });
    broken(1);
    expect(await restore(pre)).toMatchObject({ success: false, error: refused });
    expect(pg.events).toEqual([]);
  });

  it.each([
    ['receive stands', { receive: { startedAt: 'x', expiresAt: 'y', safetyDump: SAFETY, pushId: 'p1', dbOid: '1' } }, true],
    ['nothing of a push is recorded', {}, undefined],
  ])('a dump taken while %s: marked %s', async (_n, db, want) => {
    writeRegistry({ ...MAINTAINED, fleetDb: { ...primary, ...db } });
    const d = await fleetBackup.runFleetDump(containerManager.getBot('a')!, 'pre-decommission-');
    expect(d.success, d.error).toBe(true);
    expect(metaOf(d.file!).unfinishedPush).toBe(want);
  });
});

describe('S21, S22 (D59, NM22 3.10): step 7 makes sure the group smdb_copies exists before the drop', () => {
  it('S21: the recreate runs the group ensure as its first -c, in the exempt session, before DROP DATABASE', async () => {
    const r = await restore();
    expect(r.success).toBe(true);
    const args = claimDb.recreateArgs!;
    expect(args).not.toBeNull();
    expect(args.slice(0, 3)).toEqual(['exec', '-e', 'PGOPTIONS=-c default_transaction_read_only=off']);
    const cs = args.flatMap((a, i) => (a === '-c' ? [args[i + 1]] : []));
    expect(cs[0]).toBe("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'smdb_copies') THEN CREATE ROLE smdb_copies NOLOGIN; END IF; END $$;");
    expect(cs[1]).toMatch(/^DROP DATABASE IF EXISTS "app" WITH \(FORCE\)$/);
  });
  it('S22: the ensure fails: ON_ERROR_STOP ends the call before the DROP; the recreate failure keeps the notice and the fence', async () => {
    claimDb.fail = 'ensure';
    const r = await restore();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/could not recreate the database: ERROR: {2}permission denied to create role/);
    expect(claimDb.dropSeen).toBe(false);
    expect(registryA().fleetRestoreError).toMatchObject({ file: 'old.dump' });
  });
});
