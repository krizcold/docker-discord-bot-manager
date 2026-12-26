import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pollUntil } from './wait';

const tmp = vi.hoisted(() => {
  const os = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const nodePath = require('path') as typeof import('path');
  const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), 'b21-1r-'));
  process.env.DATA_DIR = dir;
  process.env.DATA_ROOT = nodePath.join(dir, 'DATA');
  return { dir };
});

// The stale-primary re-seed with a fake docker: this database's identity (system id|timeline) and the pasted primary's IDENTIFY_SYSTEM answer.
const pg = vi.hoisted(() => ({
  events: [] as string[],
  local: '7001|2',
  primary: '7001|3|0/3000000|',
  gen: '',
  genArgs: [] as string[],
  volumes: [] as string[],
  seeded: '',
  /** The primary's receive mark read: its stdout, or the stderr it fails with. */
  mark: { out: '0\n' } as { out: string } | { err: string },
  markArgs: [] as string[],
  /** The oid of the primary's bot database and the pushes that finished in it. */
  facts: '16384|',
  factsArgs: [] as string[],
  /** Why the app cannot be decommissioned; null when it can. */
  noCapability: null as string | null,
}));

vi.mock('../../src/config/appCapabilities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/appCapabilities')>();
  return { ...real, findAppCapabilities: () => ({ companionDb: { env: { url: 'DATABASE_URL' } } }) };
});
vi.mock('../../src/env/manager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/env/manager')>();
  return {
    ...real,
    getEnvVarsWithStatus: () => ({ vars: { DATABASE_URL: 'postgres://bot-a-postgres/app' }, corrupt: false, undecryptable: [] }),
    getEnvVars: () => ({ DATABASE_URL: 'postgres://bot-a-postgres/app' }),
  };
});
vi.mock('../../src/docker/containerManager', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/docker/containerManager')>();
  return {
    ...real,
    runningNonSidecarContainers: async () => [],
    runningInstanceContainers: async () => [],
    deployedComposeExists: () => true,
    startFleetDbSidecar: async () => { pg.events.push('sidecar-up'); return { success: true }; },
    retireFleetDbSidecar: async () => { pg.events.push('retire'); return { success: true }; },
    applyFleetDbReplicaService: async () => ({ success: false, error: 'fake apply failure' }),
  };
});
vi.mock('../../src/instance/appHookClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/instance/appHookClient')>()),
  capabilityRefusal: () => pg.noCapability,
}));

vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = require('events') as typeof import('events');
  const { PassThrough } = require('stream') as typeof import('stream');
  const execFile = vi.fn((_cmd: string, args: string[], optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (err: Error | null, stdout: string, stderr: string) => void;
    const sql = args.join(' ');
    if (args[0] === 'inspect') return cb(null, 'true\n', '');
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const name = args[args.length - 1];
      return !pg.volumes.includes(name) && name.includes('-fleet-postgres-replica-data') ? cb(new Error('fail'), '', 'Error: No such volume') : cb(null, '[]', '');
    }
    if (sql.includes('ALTER SYSTEM SET default_transaction_read_only = on')) { pg.events.push('fence'); return cb(null, '0\n', ''); }
    if (sql.includes('ALTER SYSTEM RESET')) { pg.events.push('lift'); return cb(null, '', ''); }
    if (sql.includes('SHOW default_transaction_read_only')) return cb(null, 'off\n', '');
    if (sql.includes('FROM pg_database WHERE datname')) return cb(null, '1\n', '');
    if (sql.includes('pg_control_system()')) return pg.local ? cb(null, `${pg.local}\n`, '') : cb(new Error('down'), '', 'psql: error: connection refused');
    if (sql.includes('to_regclass')) return cb(null, 'f\n', '');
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
    if (isDump) pg.events.push('dump');
    if (args.includes('pg_basebackup')) { pg.events.push('seed'); pg.seeded = args.find(a => a.includes('-fleet-postgres-replica-data'))?.split(':')[0] ?? ''; }
    const identify = args.includes('IDENTIFY_SYSTEM');
    if (identify) pg.events.push('identify');
    const gen = !identify && args.includes('-At') && args.some(a => a.includes('smdb_manager.generation'));
    if (gen) { pg.events.push('generation'); pg.genArgs = args; }
    const mark = args.some(a => a.includes('smdb_manager.receive_mark'));
    if (mark) { pg.events.push('mark'); pg.markArgs = args; }
    const facts = args.some(a => a.includes('current_database()'));
    if (facts) { pg.events.push('facts'); pg.factsArgs = args; }
    const markErr = mark && 'err' in pg.mark ? pg.mark.err : '';
    setTimeout(() => {
      child.stdout.end(isDump ? 'dump' : args.includes('SELECT pg_is_in_recovery()') ? 'f\n' : identify ? `${pg.primary}\n` : gen ? pg.gen : mark && 'out' in pg.mark ? pg.mark.out : facts ? `${pg.facts}\n` : '');
      child.stderr.end(markErr);
      setTimeout(() => child.emit('close', markErr ? 1 : 0), 5);
    }, 5);
    return child;
  });
  const execFileSync = (cmd: string, args: string[], opts: any) => {
    if (cmd === 'docker' && args[0] === 'volume' && args[1] === 'inspect' && args[args.length - 1].includes('-fleet-postgres-replica-data')) {
      const name = args[args.length - 1];
      if (pg.volumes.includes(name)) return '[]';
      throw new Error('Error: No such volume');
    }
    return real.execFileSync(cmd, args, opts);
  };
  const fencedExecFile = (await import('./fence-fake')).withFence(execFile as any);
  const heldSpawn = (await import('./dump-fake')).withDumpHolder(spawn as any);
  return { ...real, execFile: fencedExecFile, execFileSync, exec, spawn: heldSpawn, default: { ...real, execFile: fencedExecFile, execFileSync, exec, spawn: heldSpawn } };
});

import * as fs from 'fs';
import * as path from 'path';
import * as containerManager from '../../src/docker/containerManager';
import { reseedStalePrimary } from '../../src/instance/fleetReplica';
import { certSource } from '../../src/instance/fleetJoin';
import { codeFor, COPY_PEM, fixtureCert } from './join-fake';
import { decodeJoinCode, encodeJoinCode } from '../../src/config/joinCode';

beforeEach(() => { certSource.fetch = fixtureCert; });

const REGISTRY = path.join(tmp.dir, 'instances.json');
const primary = { containerName: 'bot-a-postgres', user: 'app', db: 'app', volume: 'bot-a-pgdata' };

beforeEach(() => {
  pg.events.length = 0;
  pg.local = '7001|2';
  pg.primary = '7001|3|0/3000000|';
  pg.gen = '';
  pg.mark = { out: '0\n' };
  pg.markArgs = [];
  pg.facts = '16384|';
  pg.factsArgs = [];
  pg.noCapability = null;
  pg.volumes = [];
  pg.seeded = '';
  fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {
    a: { id: 'a', displayName: 'a', status: 'stopped', sourceUrl: 'https://example.invalid/fake/app', fleetDb: primary, fleetBackup: { enabled: false, hour: 4, keep: 7 } },
  } }, null, 2));
  fs.mkdirSync(path.join(tmp.dir, 'bots', 'a'), { recursive: true });
});
afterAll(() => { fs.rmSync(tmp.dir, { recursive: true, force: true }); });

const settled = async () => {
  await pollUntil(() => containerManager.getBot('a')?.fleetDbReplicaSeed?.parked, 10);
  return containerManager.getBot('a')!;
};
const pushedTo = (host = 'primary.invalid', over: Record<string, unknown> = {}) => containerManager.updateInstanceFleetDbSwitch('a', { handover: { mode: 'push', phase: 'pushing', machine: 'srv', host, port: 5433, generation: 4, pushId: 'p1', at: 'x', ...over } });

const codeOf = (over: Record<string, unknown>) => {
  const d = decodeJoinCode(codeFor('postgresql://replicator:fakepass@primary.invalid:5433/app'));
  if (!d.ok) throw new Error(d.why);
  return encodeJoinCode({ ...d.code, app: { user: 'app', password: 'apppw' }, ...over });
};
const startPushed = (over: Record<string, unknown> = {}) => reseedStalePrimary(containerManager.getBot('a')!, codeOf(over), 'standby.invalid', 5440, true);

describe('NM45: the receiver of a recorded push is another cluster, so its generation is compared before the delete', () => {
  it('a main at the push generation is retired over, after the dump', async () => {
    pg.primary = '9009|1|0/3000000|';
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n1\n';
    pushedTo();
    expect(await startPushed()).toMatchObject({ success: true });
    await settled();
    expect(pg.events.indexOf('dump')).toBeLessThan(pg.events.indexOf('generation'));
    expect(pg.events.indexOf('generation')).toBeLessThan(pg.events.indexOf('retire'));
    expect(pg.genArgs.join(' ')).toContain('pg_is_in_recovery');
    expect(pg.genArgs.join(' ')).toContain("FROM smdb_manager.received WHERE push_id = 'p1'");
  });
  it.each([
    ['below the push', 'false\n3|srv|2026-12-01T00:00:00Z\n0\n', /holds generation 3, below the 4 the push writes, so it did not take over as the main; nothing was destroyed/],
    ['in recovery', 'true\n5|srv|2026-12-01T00:00:00Z\n1\n', /follows another database now, so it is not the main; nothing was destroyed/],
    ['at the generation with no record of the push (a restore there)', 'false\n4|srv|2026-12-01T00:00:00Z\n0\n', /holds generation 4, but no record that the push finished there, so the manager can't confirm that it holds this machine's data; nothing was destroyed/],
    ['the record not read', 'false\n4|srv|2026-12-01T00:00:00Z\n', /could not be read in the database this machine pushed to \(no answer\)/],
    ['no answer', '', /could not be read in the database this machine pushed to \(no answer\), so the manager can't confirm that it took over as the main; nothing was destroyed/],
  ])('%s: refused, nothing retired, the fence lifted', async (_n, gen, text) => {
    pg.gen = gen;
    pushedTo();
    expect(await startPushed()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).not.toContain('retire');
    expect(pg.events).toContain('lift');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(text);
  });
  it.each([
    ['another database', { db: 'other' }, /names the database other and the role app, and this bot's are app and app; nothing was destroyed/],
    ['another role', { app: { user: 'stranger', password: 'apppw' } }, /names the database app and the role stranger, and this bot's are app and app; nothing was destroyed/],
  ])('a code that names %s is refused', async (_n, over, text) => {
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n1\n';
    pushedTo();
    expect(await startPushed(over)).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(text);
  });
  it.each([['no push id', { pushId: undefined }], ['no generation', { generation: undefined }]])('a record with %s is refused', async (_n, over) => {
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n1\n';
    pushedTo('primary.invalid', over);
    expect(await startPushed()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/holds no generation or no push id/);
  });
  it('a push recorded to another address keeps the system id check', async () => {
    pg.primary = '9009|3|0/3000000|';
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n';
    pushedTo('elsewhere.invalid');
    expect(await startPushed()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/is not a copy of this one/);
  });
});

describe('NM85: a rebuild that started takes the recorded failure of an earlier one away', () => {
  const OLD = { phase: 'done', rejoinError: 'did not start: x', rejoinTriedAt: 5 };
  it('once it started, the record holds the push and no reason', async () => {
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n1\n';
    pushedTo('primary.invalid', OLD);
    expect(await startPushed()).toMatchObject({ success: true, started: true });
    const mark = containerManager.getBot('a')!.fleetDb!.handover!;
    expect(mark).toMatchObject({ mode: 'push', phase: 'done', generation: 4, pushId: 'p1', at: 'x' });
    expect(mark).not.toHaveProperty('rejoinError');
    await settled();
  });
  it('once it started, a push whose rebuild was never tried no longer owes one', async () => {
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n1\n';
    pushedTo('primary.invalid', { phase: 'done', rejoinOwed: true, rejoinTriedAt: 5 });
    expect(await startPushed()).toMatchObject({ success: true, started: true });
    const mark = containerManager.getBot('a')!.fleetDb!.handover!;
    await settled();
    expect(mark).toMatchObject({ mode: 'push', phase: 'done' });
    expect(mark).not.toHaveProperty('rejoinOwed');
  });
  it('one that did not start keeps it', async () => {
    pushedTo('primary.invalid', OLD);
    expect((await reseedStalePrimary(containerManager.getBot('a')!, 'nope', 'standby.invalid', 5440, true)).success).toBe(false);
    expect(containerManager.getBot('a')!.fleetDb!.handover!.rejoinError).toBe('did not start: x');
  });
  it('a removal that cannot be saved leaves the rebuild started', async () => {
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n1\n';
    pushedTo('primary.invalid', OLD);
    const spy = vi.spyOn(containerManager, 'updateInstanceFleetDbSwitch').mockImplementation(() => { throw new Error('disk full'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await startPushed()).toMatchObject({ success: true, started: true });
      expect(warn.mock.calls.map(c => String(c[0]))).toContain('[Switch] a: the rebuild as a copy started, but the record that it had not started could not be removed (disk full)');
      await settled();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
  });
});

const start = () => reseedStalePrimary(containerManager.getBot('a')!, codeFor('postgresql://replicator:fakepass@primary.invalid:5433/app'), 'standby.invalid', 5440, true);

describe('R23-J3: the stale-primary re-seed compares the pasted primary with this database before the delete', () => {
  it('a primary that is a copy of this database on a later timeline is retired over', async () => {
    expect(await start()).toMatchObject({ success: true });
    await settled();
    expect(pg.events.indexOf('dump')).toBeLessThan(pg.events.indexOf('identify'));
    expect(pg.events.indexOf('identify')).toBeLessThan(pg.events.indexOf('retire'));
  });

  it('a primary of a different cluster is refused after the dump and nothing is retired', async () => {
    pg.primary = '9009|3|0/3000000|';
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).toContain('dump');
    expect(pg.events).not.toContain('retire');
    expect(pg.events).toContain('lift');
    expect(bot.fleetDbReplicaSeed?.committed).not.toBe(true);
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/the pasted primary's database \(system id 9009\) is not a copy of this one \(system id 7001\)/);
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/; nothing was destroyed\. Paste the join code of the machine that took over, or, to follow the pasted primary, decommission this database and add a live copy with that main's join code$/);
  });

  it('a primary on a lower timeline is refused and nothing is retired', async () => {
    pg.local = '7001|4';
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/on timeline 3, below this database's timeline 4/);
  });

  const LOWER = "the pasted primary is on timeline 3, below this database's timeline 4: this copy was promoted after the two parted and may hold the newer writes; nothing was destroyed. ";
  const FOLLOW = "o follow that main, decommission this database and add a live copy with that main's join code";
  const KEEP = 'o keep this database, press Keep this machine as the main';
  const MAIN = { machine: 'primary', host: 'primary.invalid', port: 5433, generation: 5, at: '2026-12-01T00:00:00Z', cert: COPY_PEM };
  const HANDED = { mode: 'stream', phase: 'stopped', slot: 's', machine: 'primary', host: 'primary.invalid', port: 5433, cert: COPY_PEM, generation: 4, at: 'x' };
  it.each([
    ['nothing recorded', {}, null, `T${FOLLOW}; t${KEEP}`],
    ['a replacement recorded', { replacedBy: { ...MAIN, own: 4, since: null } }, null, `T${FOLLOW}; t${KEEP}`],
    ['a second main recorded, an app without a capability record, which no decommission takes', { mainConflict: MAIN }, 'no record', `T${KEEP}`],
    ['a backup made for a move beside a second main, whose Cancel reads no other machine', { mainConflict: MAIN, handover: { mode: 'file', file: 'x.dump', phase: 'done', at: 'x' } }, null, `T${FOLLOW}; to keep this database, press Cancel the move and then press Keep this machine as the main`],
    ['the same for an app without a capability record: a way is open still', { mainConflict: MAIN, handover: { mode: 'file', file: 'x.dump', phase: 'done', at: 'x' } }, 'no record', 'To keep this database, press Cancel the move and then press Keep this machine as the main'],
    ['a hand-over to another machine than the compared main', { handover: { ...HANDED, machine: 'c', host: 'c.invalid', cert: 'x' } }, null, `T${FOLLOW}; to keep this database, press Cancel the hand-over and then press Keep this machine as the main`],
    ['the main handed over there, so neither Cancel nor Keep is open', { handover: HANDED }, null, `T${FOLLOW}`],
  ])('NM154: refused for the timelines with %s: the refusal names what is open, never the rejoin', async (_n, mark, noCapability, ways) => {
    pg.local = '7001|4';
    pg.noCapability = noCapability;
    containerManager.updateInstanceFleetDbSwitch('a', mark as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    await pollUntil(() => !containerManager.isBotBusy('a'), 10);
    warn.mockRestore();
    expect(pg.events).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toBe(`${LOWER}${ways}`);
    if ((mark as { handover?: unknown }).handover === HANDED) {
      expect(containerManager.getBot('a')!.fleetDb!.handover!.rejoinError).toBe(`Rebuilding this machine as a copy of primary stopped: ${LOWER}${ways}. The manager tries again in 30 minutes.`);
    }
  });

  it('a primary whose identity cannot be read is refused and nothing is retired', async () => {
    pg.primary = '';
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/the pasted primary's identity could not be read/);
  });

  it('a database whose own identity cannot be read is refused and nothing is retired', async () => {
    pg.local = '';
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).not.toContain('retire');
    expect(bot.fleetDbReplicaSeed?.lastError).toMatch(/this database's identity could not be read/);
  });
});

describe('NM169: a source that a push began to fill never replaces this machine\'s database', () => {
  const PUSHED = (received: number) => { pg.primary = '9009|1|0/3000000|'; pg.gen = `false\n4|srv|2026-12-01T00:00:00Z\n${received}\n`; pushedTo(); };
  const MARK = { out: 'c3|c3|16384\n' };
  const STANDS = "the database at primary.invalid:5433 is receiving a push, or holds one that did not finish, so it may not hold the bot's whole data. It can be copied once a push finishes there or a dump is restored there; nothing was destroyed";
  const unread = (why: string) => `whether the database at primary.invalid:5433 holds a push that did not finish could not be read (${why}), so the manager can't confirm that it holds the bot's whole data; nothing was destroyed`;
  it.each([
    ['a pasted code, a push broke off there', MARK, '16999|', STANDS],
    ['a pasted code, a push broke off there after another one finished', MARK, '16999|b1', STANDS],
    ['a pasted code, no answer to the mark read', { out: '' }, '16384|', unread('its answer is not one the manager reads')],
    ['a pasted code, no answer to the facts beside a mark', MARK, '', unread('its answer is not one the manager reads')],
    ['a pasted code, the mark table refused', { err: 'ERROR:  permission denied for table receive_mark\n' }, '16384|', unread('ERROR:  permission denied for table receive_mark')],
  ] as Array<[string, { out: string } | { err: string }, string, string]>)('%s: refused after the dump, nothing retired, the fence lifted', async (_n, mark, facts, text) => {
    pg.mark = mark;
    pg.facts = facts;
    expect(await start()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).toContain('dump');
    expect(pg.events).not.toContain('retire');
    expect(pg.events).toContain('lift');
    expect(bot.fleetDbReplicaSeed?.lastError).toBe(text);
    expect(containerManager.getBot('a')?.fleetDb).toMatchObject(primary);
  });
  it.each([
    ['of that push stands: it finished there, so the mark that its manager has not removed yet stops nothing', { out: 'b1|b1|16384\n' }, 1, true, undefined],
    ['of a later push stands, and the record of that push came back with the later one: refused', MARK, 1, false, STANDS],
    ['of a later push does not read: refused', { err: 'ERROR:  x\n' }, 1, false, unread('ERROR:  x')],
    ['stands and the record of that push is missing: refused', { out: 'b1|b1|16384\n' }, 0, false, undefined],
  ] as Array<[string, { out: string } | { err: string }, number, boolean, string | undefined]>)('the receiver of a recorded push, where the mark %s', async (_n, mark, received, retired, text) => {
    PUSHED(received);
    pg.mark = mark;
    pg.facts = '16999|b1';
    expect(await startPushed()).toMatchObject({ success: true });
    const bot = await settled();
    expect(pg.events).toContain('dump');
    expect(pg.events.includes('retire')).toBe(retired);
    if (text) expect(bot.fleetDbReplicaSeed?.lastError).toBe(text);
  });
  it.each([['it only waits for a push', '16384|'], ['the push of the mark finished', '16999|b1,c3']])('a mark stands and %s: retired over, the facts read on the bot\'s database after the mark', async (_n, facts) => {
    pg.mark = MARK;
    pg.facts = facts;
    expect(await start()).toMatchObject({ success: true });
    await settled();
    expect(pg.events.indexOf('mark')).toBeLessThan(pg.events.indexOf('facts'));
    expect(pg.events.indexOf('facts')).toBeLessThan(pg.events.indexOf('retire'));
    expect(pg.factsArgs.find(a => a.startsWith('postgresql://'))).toMatch(/@primary\.invalid:5433\/app\?/);
  });
  it.each([
    ['the mark table was never made', { err: 'ERROR:  relation "smdb_manager.receive_mark" does not exist\n' }],
    ['the schema was never opened to other logins', { err: 'ERROR:  permission denied for schema smdb_manager\n' }],
  ])('%s: no Receive ever ran there, so the database is retired over', async (_n, mark) => {
    pg.mark = mark;
    expect(await start()).toMatchObject({ success: true });
    await settled();
    expect(pg.events.indexOf('mark')).toBeGreaterThan(pg.events.indexOf('dump'));
    expect(pg.events.indexOf('mark')).toBeLessThan(pg.events.indexOf('retire'));
    expect(pg.markArgs.find(a => a.startsWith('postgresql://'))).toMatch(/@primary\.invalid:5433\/postgres\?/);
  });
});

describe('NM83: a main that was a taken-over copy rejoins as a copy in a new volume after its push', () => {
  const OWN = 'a-fleet-postgres-replica-data';
  const takenOver = (over: Record<string, unknown> = {}) => {
    fs.writeFileSync(REGISTRY, JSON.stringify({ instances: {
      a: { id: 'a', displayName: 'a', sanitizedName: 'a', status: 'stopped', sourceUrl: 'https://example.invalid/fake/app', fleetDb: { containerName: 'a-fleet-postgres-replica', user: 'app', db: 'app', volume: OWN }, fleetBackup: { enabled: false, hour: 4, keep: 7 }, ...over },
    } }, null, 2));
    pg.volumes = [OWN];
    pg.primary = '9009|1|0/3000000|';
    pg.gen = 'false\n4|srv|2026-12-01T00:00:00Z\n1\n';
    pushedTo('primary.invalid', { phase: 'done' });
  };
  const asTheHook = () => reseedStalePrimary(containerManager.getBot('a')!, codeOf({}), undefined, undefined, false, { dumpDone: true, safetyDump: 'pre-push-x.dump' });
  it.each([
    ['its own volume holds the plain copy name', {}],
    ['the volume Remove replica left last is its own', { fleetDbReplicaKept: [{ volume: OWN, removedAt: '2026-12-01T00:00:00Z', held: 'cleared' }] }],
  ])('%s: the re-seed starts without a confirm and seeds a stamped volume after the retire', async (_n, over) => {
    takenOver(over);
    const r = await asTheHook();
    expect(r).toEqual({ success: true, started: true });
    await settled();
    expect(pg.events).toContain('retire');
    expect(pg.events.indexOf('retire')).toBeLessThan(pg.events.indexOf('seed'));
    expect(pg.seeded).toMatch(/^a-fleet-postgres-replica-data-./);
  });
});
